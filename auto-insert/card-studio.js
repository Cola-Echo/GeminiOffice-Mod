// Standalone Local SillyTavern Character Card & Worldbook Studio (card-studio.js)
// Strictly isolated from Gemini Web: uses local Python compiler + user's own custom OpenAI-compatible API.
// Zero raw HTML injection, zero emojis.
(() => {
  'use strict';

  const CHUNK_SIZE_BYTES = 512 * 1024; // 512KB per upload slice (< 1MB Native Messaging frame limit)

  const CLICHE_CATEGORIES = Object.freeze([
    { id: 'voice', label: '嗓音/声线/尾音类' },
    { id: 'neg_pos', label: '不是…而是…句式' },
    { id: 'degree_adv', label: '空洞程度副词' },
    { id: 'body_cliche', label: '眼神与生理套话' },
    { id: 'em_dash', label: '高频破折号（——）' },
    { id: 'custom', label: '自定义禁词' }
  ]);

  const VENDOR_PRESETS = Object.freeze([
    { id: 'deepseek', label: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { id: 'siliconflow', label: '硅基流动', base_url: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-72B-Instruct' },
    { id: 'openrouter', label: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-3.7-sonnet' },
    { id: 'ollama', label: '本地 Ollama', base_url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
    { id: 'custom', label: '自定义中转', base_url: 'https://api.openai.com/v1', model: 'gpt-4o' }
  ]);

  const ST_PLACEHOLDER_IDENTIFIERS = new Set([
    'chatHistory', 'worldInfoBefore', 'worldInfoAfter', 'charDescription',
    'charPersonality', 'scenario', 'personaDescription', 'dialogueExamples'
  ]);

  const LORE_STRATEGIES = Object.freeze([
    ['auto', '自动'],
    ['hybrid', '蓝绿混合'],
    ['green_modular', '绿灯模块化'],
    ['blue_only', '纯常驻蓝灯']
  ]);

  const VAR_DIALECTS = Object.freeze([
    ['auto', '自动'],
    ['immersive', '沉浸文学'],
    ['statusbar', '折叠状态栏'],
    ['mvu_zod', 'MVU (Zod)'],
    ['mvu_initvar', 'MVU (InitVar)'],
    ['native_st_var', '酒馆原生变量']
  ]);

  const DIALECT_LABELS = Object.freeze(Object.fromEntries(VAR_DIALECTS));

  const CONTENT_FORMATS = Object.freeze([
    ['auto', '自动（保留原卡结构）'],
    ['xml_yaml', 'XML + YAML 档案'],
    ['xml_prose', 'XML 散文分段'],
    ['markdown', 'Markdown 章节'],
    ['worldbook_first', '全世界书驱动'],
    ['ejs_dynamic', 'EJS 动态阶段'],
    ['plist_alichat', 'PList + Ali:Chat']
  ]);

  const CONTENT_FORMATS_COMPACT = Object.freeze([
    ['auto', '自动'],
    ['xml_yaml', 'XML+YAML'],
    ['xml_prose', 'XML散文'],
    ['markdown', 'Markdown'],
    ['worldbook_first', '世界书驱动'],
    ['ejs_dynamic', 'EJS动态'],
    ['plist_alichat', 'PList']
  ]);

  const NSFW_MODES = Object.freeze([
    ['auto', '自动'],
    ['none', '纯清水 SFW'],
    ['single_profile', '单条私密档案'],
    ['dual_layer', '双层档案+指南'],
    ['modular_green', '绿灯模块化']
  ]);

  const NSFW_REGISTERS = Object.freeze([
    ['auto', '自动'],
    ['restrained', '克制留白'],
    ['natural', '自然直白'],
    ['intense', '浓烈细腻']
  ]);

  const DETAIL_LEVELS = Object.freeze([
    ['auto', '自动'],
    ['surgical', '极简局部'],
    ['balanced', '均衡适中'],
    ['rich_deep', '精品高密度']
  ]);

  const RICHNESS_MODULES = Object.freeze([
    ['online_phone', '线上手机'],
    ['secret_peek', '日记/搜索彩蛋'],
    ['ensemble_pov', '群像侧面'],
    ['route_matrix', '开场路线指南'],
    ['model_patch', '模型防崩补丁']
  ]);

  const RICHNESS_MODULE_IDS = new Set(RICHNESS_MODULES.map(([id]) => id));

  function currentContentFormat(thread = state.thread) {
    return CONTENT_FORMATS.some(([k]) => k === thread?.contentFormat) ? thread.contentFormat : 'auto';
  }

  function currentNsfwMode(thread = state.thread) {
    return NSFW_MODES.some(([k]) => k === thread?.nsfwMode) ? thread.nsfwMode : 'auto';
  }

  function currentNsfwRegister(thread = state.thread) {
    return NSFW_REGISTERS.some(([k]) => k === thread?.nsfwRegister) ? thread.nsfwRegister : 'auto';
  }

  function currentDetailLevel(thread = state.thread) {
    return DETAIL_LEVELS.some(([k]) => k === thread?.detailLevel) ? thread.detailLevel : 'auto';
  }

  function currentRichnessModules(thread = state.thread) {
    const raw = Array.isArray(thread?.richnessModules) ? thread.richnessModules : [];
    return [...new Set(raw.filter(id => RICHNESS_MODULE_IDS.has(id)))];
  }

  function craftActiveCount(thread = state.thread) {
    const nm = currentNsfwMode(thread) !== 'auto' ? 1 : 0;
    const nr = currentNsfwRegister(thread) !== 'auto' ? 1 : 0;
    return nm + nr + currentRichnessModules(thread).length;
  }

  const SELECTIVE_LOGICS = Object.freeze([
    ['AND_ANY', 'AND_ANY（任一次级词）'],
    ['AND_ALL', 'AND_ALL（全部次级词）'],
    ['NOT_ANY', 'NOT_ANY（不含任一次级词）'],
    ['NOT_ALL', 'NOT_ALL（不含全部次级词）']
  ]);

  const POSITION_MODES = Object.freeze([
    ['before_char', '角色设定前 (before_char · 利好缓存)'],
    ['after_char', '角色设定后 (after_char)'],
    ['before_an', '作者注释前 (before_an)'],
    ['after_an', '作者注释后 (after_an)'],
    ['at_depth', '指定聊天深度 (@D)'],
    ['before_em', '对话样例前 (before_em)'],
    ['after_em', '对话样例后 (after_em)'],
    ['outlet', 'Outlet 宏插槽 (outlet)']
  ]);

  const LORE_META_KEYS = [
    'keys', 'secondary_keys', 'selective', 'selective_logic', 'constant', 'enabled',
    'position_mode', 'depth', 'role', 'insertion_order', 'sticky', 'cooldown', 'delay',
    'group', 'prevent_recursion', 'exclude_recursion', 'case_sensitive', 'match_whole_words',
    'delay_until_recursion', 'use_regex', 'probability', 'use_probability'
  ];

  const MVU_ENTRY_RE = /^\s*\[(?:initvar|mvu)\b/i;
  function isMvuEntry(entry) {
    return Boolean(entry && (MVU_ENTRY_RE.test(String(entry.comment || '')) || /<initvar\b/i.test(String(entry.content || ''))));
  }

  function makeSelect(options, value, onChange, cls = '') {
    const sel = el('select', '', cls);
    for (const [val, lbl] of options) {
      const opt = el('option', lbl);
      opt.value = val;
      sel.append(opt);
    }
    if (value !== undefined && value !== null) sel.value = String(value);
    if (typeof onChange === 'function') sel.onchange = () => onChange(sel.value, sel);
    return sel;
  }

  function genId(prefix = 'id') {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  }

  function canonicalValue(val) {
    if (Array.isArray(val)) return val.map(canonicalValue);
    if (val && typeof val === 'object') {
      const out = {};
      for (const k of Object.keys(val).sort()) {
        if (val[k] !== undefined) out[k] = canonicalValue(val[k]);
      }
      return out;
    }
    return val;
  }

  function canonicalJson(val) {
    return JSON.stringify(canonicalValue(val ?? null));
  }

  function ensureCardExtensions(card) {
    if (!card.extra_extensions || typeof card.extra_extensions !== 'object' || Array.isArray(card.extra_extensions)) {
      card.extra_extensions = {};
    }
    return card.extra_extensions;
  }

  function getTavernHelperContainer(card) {
    const roots = [card?.extra_extensions, card?.extensions];
    for (const ext of roots) {
      if (!ext || typeof ext !== 'object' || Array.isArray(ext)) continue;
      const key = ext.tavern_helper !== undefined ? 'tavern_helper' : ext.TavernHelper !== undefined ? 'TavernHelper' : '';
      if (!key) continue;
      const raw = ext[key];
      if (Array.isArray(raw)) {
        const tuple = raw.find(item => Array.isArray(item) && item[0] === 'scripts');
        return { shape: 'tuples', key, raw, scripts: Array.isArray(tuple?.[1]) ? tuple[1] : [] };
      }
      if (raw && typeof raw === 'object') {
        return { shape: 'dict', key, raw, scripts: Array.isArray(raw.scripts) ? raw.scripts : [] };
      }
    }
    return { shape: 'missing', key: 'tavern_helper', raw: null, scripts: [] };
  }

  function getTavernHelperScripts(card) {
    return getTavernHelperContainer(card).scripts;
  }

  function setTavernHelperScripts(card, scripts) {
    const list = Array.isArray(scripts) ? scripts : [];
    const ext = ensureCardExtensions(card);
    const { shape, key, raw } = getTavernHelperContainer(card);
    if (shape === 'tuples') {
      const next = raw.map(item => (Array.isArray(item) && item[0] === 'scripts' ? ['scripts', list] : item));
      if (!raw.some(item => Array.isArray(item) && item[0] === 'scripts')) next.push(['scripts', list]);
      ext[key] = next;
      return list;
    }
    if (shape === 'dict') {
      ext[key] = { ...raw, scripts: list };
      return list;
    }
    ext[key] = { scripts: list, variables: {} };
    return list;
  }

  function normalizeRegexDraft(raw = {}, idx = 0) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const placement = Array.isArray(src.placement) && src.placement.length
      ? src.placement.map(n => Number(n)).filter(n => Number.isFinite(n))
      : [2];
    return {
      ...src,
      id: String(src.id || genId('regex')),
      scriptName: String(src.scriptName || `局部正则 ${idx + 1}`).trim(),
      findRegex: String(src.findRegex || ''),
      replaceString: String(src.replaceString || ''),
      trimStrings: Array.isArray(src.trimStrings) ? src.trimStrings.map(String) : [],
      placement: placement.length ? placement : [2],
      disabled: Boolean(src.disabled),
      markdownOnly: src.markdownOnly !== undefined ? Boolean(src.markdownOnly) : true,
      promptOnly: Boolean(src.promptOnly),
      runOnEdit: src.runOnEdit !== undefined ? Boolean(src.runOnEdit) : true,
      substituteRegex: Number(src.substituteRegex || 0) || 0,
      minDepth: normNullableInt(src.minDepth),
      maxDepth: normNullableInt(src.maxDepth)
    };
  }

  function normNullableInt(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'string' && !val.trim()) return null;
    const num = Number(val);
    return Number.isFinite(num) ? Math.trunc(num) : null;
  }

  function normalizeScriptDraft(raw = {}, idx = 0) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      ...src,
      id: String(src.id || genId('script')),
      name: String(src.name || `酒馆助手脚本 ${idx + 1}`).trim(),
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : true,
      content: String(src.content || ''),
      info: String(src.info || ''),
      button: src.button && typeof src.button === 'object' ? src.button : { enabled: false, buttons: [] },
      data: src.data && typeof src.data === 'object' ? src.data : {}
    };
  }

  function currentLoreStrategy(thread = state.thread) {
    return LORE_STRATEGIES.some(([k]) => k === thread?.loreStrategy) ? thread.loreStrategy : 'auto';
  }

  function currentVarDialect(thread = state.thread) {
    return VAR_DIALECTS.some(([k]) => k === thread?.varDialect) ? thread.varDialect : 'auto';
  }

  function parsePlacementList(str) {
    const nums = String(str || '')
      .split(/[,，\s]+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isFinite(n));
    return nums.length ? nums : [2];
  }

  function normalizeSelectiveLogic(val) {
    const map = ['AND_ANY', 'NOT_ALL', 'NOT_ANY', 'AND_ALL'];
    if (typeof val === 'number' && map[val]) return map[val];
    const s = String(val ?? '').trim().toUpperCase();
    if (/^[0-3]$/.test(s)) return map[Number(s)];
    return map.includes(s) ? s : 'AND_ANY';
  }

  function normalizeRoleValue(val) {
    const map = ['system', 'user', 'assistant'];
    if (typeof val === 'number' && map[val]) return map[val];
    const s = String(val ?? '').trim().toLowerCase();
    if (/^[0-2]$/.test(s)) return map[Number(s)];
    return map.includes(s) ? s : 'system';
  }

  function normalizeLoreMetaCompare(obj, keys) {
    const out = {};
    for (const k of keys) {
      const raw = obj?.[k];
      if (k === 'keys' || k === 'secondary_keys') {
        out[k] = Array.isArray(raw) ? raw.map(s => String(s).trim()).filter(Boolean) : parseCommaList(raw);
      } else if (k === 'enabled') {
        out[k] = raw === undefined || raw === null ? true : Boolean(raw);
      } else if (['constant', 'selective', 'prevent_recursion', 'exclude_recursion', 'case_sensitive', 'match_whole_words', 'delay_until_recursion', 'use_regex', 'use_probability'].includes(k)) {
        out[k] = Boolean(raw);
      } else if (k === 'selective_logic') {
        out[k] = normalizeSelectiveLogic(raw);
      } else if (k === 'role') {
        out[k] = normalizeRoleValue(raw);
      } else if (k === 'depth') {
        out[k] = raw === undefined || raw === null || raw === '' ? 4 : Number(raw) || 0;
      } else if (k === 'insertion_order' || k === 'probability') {
        out[k] = raw === undefined || raw === null || raw === '' ? 100 : Number(raw) || 0;
      } else if (['sticky', 'cooldown', 'delay'].includes(k)) {
        out[k] = Number(raw) || 0;
      } else if (k === 'position_mode') {
        out[k] = String(raw || 'after_char');
      } else if (k === 'group') {
        out[k] = String(raw || '').trim();
      } else {
        out[k] = raw ?? null;
      }
    }
    return out;
  }

  function pickKeys(obj, keys) {
    const out = {};
    for (const k of keys) {
      if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
      else out[k] = undefined;
    }
    return out;
  }

  function applyLoreMeta(entry, meta) {
    if (!entry || !meta || typeof meta !== 'object') return;
    for (const [k, v] of Object.entries(meta)) {
      if (v === undefined) continue;
      if (k === 'keys' || k === 'secondary_keys') {
        entry[k] = Array.isArray(v) ? v.map(String).filter(Boolean) : parseCommaList(v);
      } else if (['depth', 'insertion_order', 'sticky', 'cooldown', 'delay', 'probability'].includes(k)) {
        entry[k] = Number(v) || 0;
      } else if (['enabled', 'constant', 'selective', 'prevent_recursion', 'exclude_recursion', 'case_sensitive', 'match_whole_words', 'delay_until_recursion', 'use_regex', 'use_probability'].includes(k)) {
        entry[k] = Boolean(v);
      } else {
        entry[k] = v;
      }
    }
  }

  const urlQuery = new URLSearchParams(location.search);

  const state = {
    theme: localStorage.getItem('go-card-studio-theme') || '',
    activeTab: 'review',
    revision: 0,
    thread: null,
    agentUndo: null,
    projectRootHint: urlQuery.get('project_root') || '',
    sourceDir: urlQuery.get('source_dir') || '',
    outputDir: '',
    studioWorkspace: '',
    dirty: false,
    projects: [],
    profiles: [],
    prefs: {
      selected_profile_id: '',
      user_system_prefix: '',
      user_prefix_enabled: true,
      user_prefix_label: '',
      custom_cliche_terms: [],
      enabled_cliche_categories: CLICHE_CATEGORIES.map(c => c.id),
      default_output_dir: ''
    },
    card: null,
    avatarPreview: '',
    pendingAvatarPath: '',
    charxAssetCount: 0,
    validation: null,
    lastPackedArtifacts: null,

    // UI transient state
    apiDrawerOpen: false,
    editingProfileId: '',
    selectedGreetingIdx: 0, // 0 = first_mes, 1..N = alternate_greetings[idx-1]
    selectedLoreIdx: 0,
    loreFilter: 'all',
    loreQuery: '',
    simMessagesText: '',
    simNegativeText: '',
    simRecursive: true,
    simResult: null,
    simDraftPreview: null,
    extDrawerOpen: false,
    craftDrawerOpen: false,

    // Cliche Scanner state
    clicheHits: [],
    clicheChecked: new Set(),
    clicheReplacements: new Map(), // hit_id -> string
    clicheUndoStack: [], // Array<{ cardJson: string, label: string }>
    clicheScannedOnce: false
  };

  // DOM helpers (strict DOM element construction)
  function el(tag, text = '', cls = '') {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== '' && text !== null && text !== undefined) node.textContent = String(text);
    return node;
  }

  function makeBtn(label, onClick, cls = 'cs-btn') {
    const b = el('button', label, cls);
    b.type = 'button';
    b.onclick = async e => {
      e?.preventDefault?.();
      if (b.disabled) return;
      b.disabled = true;
      try {
        await onClick(b);
      } catch (err) {
        showNotice(String(err?.message || err || '操作失败'), 'error');
      } finally {
        b.disabled = false;
      }
    };
    return b;
  }

  function makeCheck(label, checked, onChange) {
    const wrap = el('label', '', 'cs-check');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = Boolean(checked);
    box.onchange = () => onChange(box.checked);
    wrap.append(box, el('span', label));
    return [wrap, box];
  }

  function makeField(label, control, hintText = '') {
    const wrap = el('div', '', 'cs-field');
    const head = el('div', '', 'cs-field-label');
    head.append(el('span', label));
    if (hintText) head.append(el('span', hintText, 'cs-field-hint'));
    wrap.append(head, control);
    return wrap;
  }

  function estimateTokensLocal(text) {
    if (!text?.trim()) return 0;
    const ideographs = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
    const rest = text.replace(ideographs, ' ');
    const cjk = text.match(ideographs)?.length || 0;
    const words = rest.match(/[A-Za-z0-9_]+/g)?.length || 0;
    return Math.max(1, Math.round(cjk * 0.72 + words * 1.28 + [...rest.replace(/[A-Za-z0-9_\s]/g, '')].length * 0.55));
  }

  function parseCommaList(str) {
    return String(str || '')
      .split(/[,，\n]+/)
      .map(s => s.trim())
      .filter(Boolean);
  }

  // RPC Bridge to relay-background.js -> executor-server.mjs
  async function studioRpc(op, payload = {}) {
    if (!chrome?.runtime?.sendMessage) {
      throw Error('浏览器扩展通信不可用，请确认从扩展内部打开此页面。');
    }
    const res = await chrome.runtime.sendMessage({
      type: 'gemini-office:card-studio-rpc',
      op,
      ...payload
    });
    if (!res || typeof res !== 'object') {
      throw Error('本机服务未响应，请确认 GeminiOffice 后台助手已启动。');
    }
    return res;
  }

  async function callSkill(action, params = {}) {
    const res = await studioRpc('card_studio_skill', {
      skill_params: {
        action,
        ...(state.projectRootHint ? { project_root: state.projectRootHint } : {}),
        ...params
      }
    });
    if (res.ok === false) {
      if (res.validation && typeof res.validation === 'object') {
        state.validation = res.validation;
        renderSidebarMeterOnly();
      }
      const baseMsg = res.error || `制卡引擎执行 ${action} 失败`;
      const vErrs = Array.isArray(res.validation?.errors)
        ? res.validation.errors.map(e => String(e || '').trim()).filter(e => e && !baseMsg.includes(e))
        : [];
      throw Error(vErrs.length ? `${baseMsg}：${vErrs.join('；')}` : baseMsg);
    }
    return res;
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const step = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += step) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
    }
    return btoa(parts.join(''));
  }

  async function uploadFileChunked(file, onProgress = null) {
    const buf = await file.arrayBuffer();
    if (!buf.byteLength) throw Error('所选文件为空');
    const totalChunks = Math.ceil(buf.byteLength / CHUNK_SIZE_BYTES);
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(8)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    const uploadId = `up_${Date.now()}_${rand}`;

    let lastRes = null;
    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * CHUNK_SIZE_BYTES;
      const end = Math.min(buf.byteLength, start + CHUNK_SIZE_BYTES);
      const b64 = arrayBufferToBase64(buf.slice(start, end));
      if (typeof onProgress === 'function') {
        onProgress(idx + 1, totalChunks);
      }
      lastRes = await studioRpc('card_studio_upload_chunk', {
        upload_id: uploadId,
        filename: file.name || 'card.bin',
        chunk_index: idx,
        total_chunks: totalChunks,
        data_b64: b64
      });
      if (!lastRes?.ok) {
        throw Error(lastRes?.error || '文件分片上传失败');
      }
    }
    if (!lastRes?.staged_path) throw Error('分片合并未返回暂存路径');
    return lastRes.staged_path;
  }

  // Notice Banner
  let noticeTimer = 0;
  function showNotice(msg, kind = 'info', durationMs = 6500) {
    const box = document.getElementById('cs-notice');
    if (!box) return;
    clearTimeout(noticeTimer);
    box.hidden = false;
    box.className = 'cs-notice' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
    const closeBtn = makeBtn('关闭', () => { box.hidden = true; }, 'cs-btn cs-btn-sm');
    box.replaceChildren(el('span', msg), closeBtn);
    if (durationMs > 0) {
      noticeTimer = setTimeout(() => { box.hidden = true; }, durationMs);
    }
  }

  // Modal Dialog Helper
  function openModal(titleText, buildBody, buildFooter) {
    const backdrop = document.getElementById('cs-modal-backdrop');
    if (!backdrop) return () => {};
    const close = () => {
      backdrop.hidden = true;
      backdrop.replaceChildren();
    };
    const modal = el('div', '', 'cs-modal');
    const head = el('div', '', 'cs-modal-head');
    head.append(el('strong', titleText), makeBtn('关闭', close, 'cs-btn cs-btn-sm'));
    const body = el('div', '', 'cs-modal-body');
    const foot = el('div', '', 'cs-modal-foot');
    buildBody(body, close);
    buildFooter(foot, close);
    modal.append(head, body, foot);
    backdrop.replaceChildren(modal);
    backdrop.hidden = false;
    backdrop.onclick = e => { if (e.target === backdrop) close(); };
    return close;
  }

  function applyTheme(nextTheme) {
    state.theme = nextTheme;
    if (nextTheme === 'light' || nextTheme === 'dark') {
      document.documentElement.dataset.theme = nextTheme;
      localStorage.setItem('go-card-studio-theme', nextTheme);
    } else {
      delete document.documentElement.dataset.theme;
      localStorage.removeItem('go-card-studio-theme');
    }
  }

  function markDirty() {
    state.agentUndo = null;
    state.simResult = null;
    state.revision++;
    state.dirty = true;
    recomputeLiveTokens();
    renderTopbar();
    renderSidebarMeterOnly();
  }

  function recomputeLiveTokens() {
    if (!state.card) return;
    const c = state.card;
    const entries = Array.isArray(c.lorebook_entries) ? c.lorebook_entries : [];
    const enabled = entries.filter(e => e.enabled !== false);
    const constEntries = enabled.filter(e => e.constant);
    const trigEntries = enabled.filter(e => !e.constant);
    const constTokens = constEntries.reduce((acc, e) => acc + estimateTokensLocal(e.content), 0);
    const trigPool = trigEntries.reduce((acc, e) => acc + estimateTokensLocal(e.content), 0);
    const descTokens = estimateTokensLocal(c.description);
    const basePersona = descTokens
      + estimateTokensLocal(c.personality)
      + estimateTokensLocal(c.scenario)
      + estimateTokensLocal(c.system_prompt)
      + estimateTokensLocal(c.post_history_instructions)
      + estimateTokensLocal(c.depth_prompt?.prompt || '');
    if (!state.validation) state.validation = { valid: true, errors: [], warnings: [], token_report: {} };
    state.validation.token_report = {
      ...(state.validation.token_report || {}),
      permanent_total_tokens: basePersona + constTokens,
      description_tokens: descTokens,
      base_persona_tokens: basePersona,
      constant_lorebook_tokens: constTokens,
      lorebook_entries_total: entries.length,
      lorebook_entries_constant: constEntries.length,
      lorebook_entries_triggered: trigEntries.length,
      triggered_lorebook_tokens_pool: trigPool
    };
  }

  // Project Lifecycle Actions
  async function refreshProjectList() {
    const res = await callSkill('list_projects');
    state.projects = Array.isArray(res.projects) ? res.projects : [];
    if (res.studio_workspace) state.studioWorkspace = res.studio_workspace;
    renderSidebar();
  }

  const threads = new Map();
  const savingThreads = new Map();
  const workspace = document.getElementById('cs-workspace');
  function stepView(view) {
    workspace.dataset.view = view;
    for (const btn of document.querySelectorAll('.cs-views button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === view));
    }
  }

  function storeThread(thread = state.thread) {
    clearTimeout(savingThreads.get(thread));
    savingThreads.delete(thread);
    return chrome.storage.local.set({ [thread.key]: thread }).catch(err => {
      showNotice(`对话暂未保存到浏览器：${err.message}`, 'error', 0);
    });
  }

  function scheduleThreadSave(thread) {
    clearTimeout(savingThreads.get(thread));
    savingThreads.set(thread, setTimeout(() => storeThread(thread), 300));
  }
  window.addEventListener('pagehide', () => savingThreads.forEach((_, t) => storeThread(t)));

  async function projectThread(sourceDir, card) {
    const key = 'go-card-agent:' + sourceDir.toLowerCase();
    if (threads.has(key)) return threads.get(key);
    const saved = (await chrome.storage.local.get(key))[key];
    const thread = saved || {
      key, chat: [], draft: '', changes: [], mode: 'edit', excluded: [], pinned: [], structure: 0,
      greeting: card.alternate_greetings?.length && card.first_mes.trim().length < 24 ? 'alt:1' : 'first_mes'
    };
    if (thread.starting && !thread.run_id) thread.draft ||= thread.lastPrompt;
    thread.starting = false;
    threads.set(key, thread);
    if (thread.run_id) void followRun(thread);
    return thread;
  }

  let loadingProject = 0;
  async function loadProjectFromSource({ sourceDir = '', inputPath = '' } = {}) {
    if (state.dirty && !confirm('当前编辑尚未保存。放弃编辑并切换工程？')) return false;
    const ticket = ++loadingProject;
    const res = await callSkill('load_project', sourceDir ? { source_dir:sourceDir } : { input_path:inputPath });
    const thread = await projectThread(res.source_dir, res.card);
    if (ticket !== loadingProject) return false;
    if (thread.greeting !== 'first_mes' && entryIndex(thread.greeting) >= (res.card.alternate_greetings || []).length) thread.greeting = 'first_mes';
    state.sourceDir = res.source_dir;
    state.outputDir = res.output_dir;
    state.thread = thread;
    state.card = res.card;
    state.avatarPreview = res.avatar_preview || '';
    state.pendingAvatarPath = '';
    state.charxAssetCount = res.charx_asset_count;
    state.validation = res.validation;
    state.dirty = false;
    state.selectedGreetingIdx = thread.greeting === 'first_mes' ? 0 : entryIndex(thread.greeting) + 1;
    state.selectedLoreIdx = 0;
    state.activeTab = 'review';
    state.agentUndo = null;
    state.lastPackedArtifacts = null;
    state.simResult = null;
    state.simMessagesText = '';
    state.simNegativeText = '';
    state.simDraftPreview = null;
    state.loreFilter = 'all';
    state.loreQuery = '';
    state.clicheHits = [];
    state.clicheChecked.clear();
    state.clicheReplacements.clear();
    state.clicheUndoStack = [];
    state.clicheScannedOnce = false;
    stepView('agent');
    renderAll();
    await refreshProjectList();
    return ticket === loadingProject;
  }

  async function saveCurrentProject(silent = false) {
    if (!state.card) throw Error('请先新建或打开工程。');
    const card = state.card;
    const revision = state.revision;
    const res = await callSkill('save_project', {
      card, source_dir: state.sourceDir,
      ...(state.pendingAvatarPath ? {avatar_path:state.pendingAvatarPath} : {})
    });
    if (state.card !== card || revision !== state.revision) throw Error('保存期间编辑内容发生变化。请再次保存最新内容。');
    state.outputDir = res.output_dir;
    if (res.avatar_preview) state.avatarPreview = res.avatar_preview;
    state.pendingAvatarPath = '';
    state.validation = res.validation;
    state.dirty = false;
    renderTopbar();
    await refreshProjectList();
    if (!silent) showNotice('已保存当前工程，待审提案未写入。', 'ok');
    return res;
  }

  function openPackDialog() {
    if (state.card.kind === 'worldbook') {
      openModal('导出独立世界书', body => {
        body.append(el('p', '保存当前编辑并导出世界书 JSON，未采纳的提案将保留在工作台。'));
      }, (foot, close) => foot.append(makeBtn('保存并导出', async () => {
        await saveCurrentProject(true);
        const result = await callSkill('pack_worldbook', { source_dir:state.sourceDir });
        close();
        showNotice('已导出至 ' + result.output_path,'ok');
      }, 'cs-btn cs-btn-primary')));
      return;
    }
    let fmtPng = true;
    let fmtCharx = state.charxAssetCount > 0;
    let fmtJson = true;
    let fmtWb = false;
    const outInput = el('input');
    outInput.type = 'text';
    outInput.value = state.prefs.default_output_dir || state.outputDir || '';
    outInput.placeholder = '留空则输出到当前工程的 dist/ 目录';

    openModal('合并打包角色卡与世界书', body => {
      body.append(el('p', '导出会先保存已采纳的编辑。未采纳提案、对话记录和试演内容留在工作台。', 'cs-card-sub'));
      const checksWrap = el('div', '', 'cs-grid-2');
      checksWrap.append(
        makeCheck('PNG 角色卡 (.png · V2+V3 双块兼容)', fmtPng, v => { fmtPng = v; })[0],
        makeCheck('CHARX 多资产包 (.charx · 无损保留差分立绘)', fmtCharx, v => { fmtCharx = v; })[0],
        makeCheck('CCv3 纯数据卡 (.card.json)', fmtJson, v => { fmtJson = v; })[0],
        makeCheck('独立酒馆世界书 (.worldbook.json)', fmtWb, v => { fmtWb = v; })[0]
      );
      body.append(checksWrap, makeField('输出目录（可选）', outInput));
    }, (foot, close) => {
      foot.append(
        makeBtn('取消', close),
        makeBtn('立即编译打包', async () => {
          const formats = [];
          if (fmtPng) formats.push('png');
          if (fmtCharx) formats.push('charx');
          if (fmtJson) formats.push('json');
          if (fmtWb) formats.push('worldbook');
          if (!formats.length) throw Error('请至少勾选一种导出格式');
          await saveCurrentProject(true);
          const customDir = outInput.value.trim();
          const res = await callSkill('pack', {
            source_dir: state.sourceDir,
            formats,
            ...(customDir ? { output_dir: customDir } : {})
          });
          state.outputDir = res.output_dir || state.outputDir;
          state.lastPackedArtifacts = res.artifacts || {};
          state.validation = res.validation || state.validation;
          close();
          renderTopbar();
          renderSidebar();
          const filesList = Object.values(state.lastPackedArtifacts).join(' | ');
          showNotice(`打包完成：${filesList}`, 'ok', 10000);
        }, 'cs-btn cs-btn-primary')
      );
    });
  }

  function openNewCardDialog() {
    const nameIn = el('input');
    nameIn.type = 'text';
    nameIn.value = '新角色';
    const styleSel = makeSelect([
      ['immersive', '沉浸文学正剧卡（推荐）'],
      ['statusbar', '轻量折叠状态栏卡'],
      ['mvu_zod', 'MVU 数值变量卡（Zod）'],
      ['mvu_initvar', 'MVU 数值变量卡（InitVar）'],
      ['native_st_var', '酒馆原生变量卡（getvar/setvar）']
    ], 'immersive');
    const loreSel = makeSelect([
      ['auto', '自动（默认蓝灯，按需升级）'],
      ['hybrid', '蓝绿混合（主干蓝灯 + 按需绿灯）'],
      ['green_modular', '绿灯模块化（场景/NPC 按需触发）'],
      ['blue_only', '纯常驻蓝灯']
    ], 'auto');
    const formatSel = makeSelect(CONTENT_FORMATS, 'auto');
    const nsfwModeSel = makeSelect(NSFW_MODES, 'auto');
    const nsfwRegSel = makeSelect(NSFW_REGISTERS, 'auto');
    const detailSel = makeSelect(DETAIL_LEVELS, 'auto');
    const selectedModules = new Set();

    const conceptIn = el('textarea');
    conceptIn.rows = 4;
    conceptIn.placeholder = '例如，写一位经营深夜修表铺的房东，和老租客关系微妙。留空只建模板。';
    openModal('新建角色卡', body => {
      const adv = el('details', '', 'cs-new-advanced');
      adv.append(el('summary', 'NSFW、篇幅与丰富度模块（可选）'));
      const advBody = el('div', '', 'cs-meta-body');
      const advGrid = el('div', '', 'cs-grid-3');
      advGrid.append(
        makeField('NSFW 模式', nsfwModeSel),
        makeField('描写尺度', nsfwRegSel),
        makeField('篇幅密度', detailSel)
      );
      const modChecks = el('div', '', 'cs-richness-checks');
      for (const [id, label] of RICHNESS_MODULES) {
        modChecks.append(makeCheck(label, false, v => {
          if (v) selectedModules.add(id);
          else selectedModules.delete(id);
        })[0]);
      }
      advBody.append(advGrid, makeField('丰富度模块', modChecks));
      adv.append(advBody);

      body.append(
        makeField('角色名', nameIn),
        makeField('卡片格式', styleSel),
        makeField('世界书策略', loreSel),
        makeField('内容格式', formatSel),
        adv,
        makeField('给 Agent 的创作要求（可选）', conceptIn),
        el('p', '默认「沉浸文学 + 自动」仅建主设定与常驻蓝灯；如需全世界书驱动、EJS 动态阶段或丰富度模块，可在此或对话栏随时切换。', 'cs-card-sub')
      );
    }, (foot, close) => {
      foot.append(makeBtn('取消', close), makeBtn('创建工程', async () => {
        const name = nameIn.value.trim() || '未命名角色';
        const created = await callSkill('init', {
          name,
          style: styleSel.value,
          lore_strategy: loreSel.value,
          content_format: formatSel.value
        });
        if (!await loadProjectFromSource({ sourceDir: created.source_dir })) return;
        state.thread.loreStrategy = loreSel.value;
        state.thread.varDialect = styleSel.value === 'immersive' ? 'auto' : styleSel.value;
        state.thread.contentFormat = formatSel.value;
        state.thread.nsfwMode = nsfwModeSel.value;
        state.thread.nsfwRegister = nsfwRegSel.value;
        state.thread.detailLevel = detailSel.value;
        state.thread.richnessModules = [...selectedModules];
        await storeThread();
        close();
        if (conceptIn.value.trim()) {
          state.thread.draft = `请为「${name}」起草完整角色卡。${conceptIn.value.trim()}`;
          await storeThread();
        }
        renderAgent();
        document.getElementById('cs-composer').focus();
      }, 'cs-btn cs-btn-primary'));
    });
  }

  function openTool(tab) {
    state.activeTab = tab;
    stepView('editor');
    renderTabs();
    renderActivePanel();
    document.getElementById('cs-panel').scrollTop = 0;
  }

  function renderTopbar() {
    const bar = document.getElementById('cs-topbar');
    const left = el('div', '', 'cs-topbar-left');
    left.append(el('span', '', 'cs-emblem'), el('strong', '制卡 Agent', 'cs-brand'));
    const meta = el('div', '', 'cs-active-meta');
    const current = el('span', state.card?.name || '选择工程', 'cs-active-title');
    current.title = state.sourceDir;
    meta.append(current);
    if (state.card) meta.append(el('span', state.dirty ? '未保存' : '已保存', 'cs-badge ' + (state.dirty ? 'cs-badge-amber' : 'cs-badge-green')));
    left.append(meta);
    const views = el('div', '', 'cs-views');
    for (const [v, label] of [['projects','工程'], ['agent','对话'], ['editor','编辑']]) {
      const b = makeBtn(label, () => stepView(v), 'cs-btn cs-btn-sm');
      b.dataset.view = v;
      b.setAttribute('aria-pressed',String(workspace.dataset.view === v));
      views.append(b);
    }
    const right = el('div', '', 'cs-topbar-right');
    const theme = makeBtn(state.theme === 'dark' ? '浅色' : state.theme === 'light' ? '跟随系统' : '深色', () => {
      applyTheme(state.theme === '' ? 'dark' : state.theme === 'dark' ? 'light' : '');
      renderTopbar();
    }, 'cs-btn cs-theme');
    const save = makeBtn('保存', () => saveCurrentProject());
    save.title = '保存源码 (Ctrl+S)';
    const pack = makeBtn('导出', openPackDialog, 'cs-btn cs-btn-primary');
    save.disabled = pack.disabled = !state.card;
    right.append(theme, makeBtn('模型设置', () => openTool('settings')), save, pack);
    bar.replaceChildren(left, views, right);
  }

  let sidebarMeterSlot = null;

  function renderSidebarMeterOnly() {
    if (!sidebarMeterSlot) return;
    sidebarMeterSlot.replaceChildren();
    if (!state.card) {
      sidebarMeterSlot.append(el('div', '加载或新建角色卡后显示实时常驻预算与世界书体检。', 'cs-card-sub'));
      return;
    }
    const rep = state.validation?.token_report || {};
    const perm = Number(rep.permanent_total_tokens) || 0;
    const refBudget = 20000;
    const pct = Math.min(100, Math.round((perm / refBudget) * 100));
    const box = el('div', '', 'cs-meter-box');

    const topRow = el('div', '', 'cs-meter-row');
    topRow.append(
      el('strong', `常驻 ${perm.toLocaleString()} tok`),
      el('span', perm <= refBudget ? '建议内' : '大型卡',
        perm <= refBudget ? 'cs-badge cs-badge-green' : 'cs-badge cs-badge-blue')
    );
    const track = el('div', '', 'cs-meter-bar-track');
    const fill = el('div', '', 'cs-meter-bar-fill' + (perm > refBudget ? ' is-warn' : ''));
    fill.style.width = `${pct}%`;
    track.append(fill);

    const hintLine = el('div', '预估用量 · 20,000 tok 供参考', 'cs-field-hint');
    const detail1 = el('div', '', 'cs-meter-row');
    detail1.append(el('span', `人设基底 ${rep.base_persona_tokens || 0}`), el('span', `常驻蓝灯 ${rep.constant_lorebook_tokens || 0}`));
    const detail2 = el('div', '', 'cs-meter-row');
    detail2.append(
      el('span', `按需绿灯 ${rep.lorebook_entries_triggered || 0} 条`),
      el('span', `按需池 ${rep.triggered_lorebook_tokens_pool || 0} tok`)
    );
    box.append(topRow, track, hintLine, detail1);
    if (rep.lorebook_entries_triggered) box.append(detail2);

    const errs = Array.isArray(state.validation?.errors) ? state.validation.errors : [];
    const warns = Array.isArray(state.validation?.warnings) ? state.validation.warnings : [];
    const advisories = Array.isArray(state.validation?.advisories) ? state.validation.advisories : [];
    if (errs.length || warns.length || advisories.length) {
      const det = el('details');
      det.append(el('summary', `结构与质检提示 (${errs.length} 错误 · ${warns.length + advisories.length} 建议)`, 'cs-field-hint'));
      const ul = el('ul', '', 'cs-card-sub');
      ul.style.paddingLeft = '16px';
      for (const e of errs) {
        const li = el('li', `[错误] ${e}`);
        li.style.color = 'var(--cs-danger)';
        ul.append(li);
      }
      for (const w of [...warns, ...advisories].slice(0, 10)) {
        ul.append(el('li', w));
      }
      det.append(ul);
      box.append(det);
    }
    sidebarMeterSlot.append(box);
  }

  function renderSidebar() {
    const side = document.getElementById('cs-sidebar');
    if (!side) return;
    side.replaceChildren();

    // 1. Actions & Drag-and-Drop Card Unpack
    const importBlock = el('div', '', 'cs-side-block');
    const head1 = el('div', '', 'cs-side-heading');
    head1.append(el('span', '本地工程'));
    importBlock.append(head1);

    const newBtn = makeBtn('+ 新建角色卡工程', () => openNewCardDialog(), 'cs-btn cs-btn-primary');
    newBtn.style.width = '100%';
    importBlock.append(newBtn);

    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = '.png,.charx,.json';
    fileInput.hidden = true;

    const dropzone = el('div', '点击或拖入 .png / .charx / .json 角色卡自动解包编辑', 'cs-dropzone');
    const handleCardFile = async file => {
      if (!file) return;
      dropzone.textContent = `正在分片导入 ${file.name}…`;
      try {
        const stagedPath = await uploadFileChunked(file, (cur, total) => {
          dropzone.textContent = `正在导入 ${file.name} (${cur}/${total})…`;
        });
        if (!await loadProjectFromSource({ inputPath: stagedPath })) return;
        showNotice(`已成功解包并载入：${state.card?.name || file.name}`, 'ok');
      } finally {
        dropzone.textContent = '点击或拖入 .png / .charx / .json 角色卡自动解包编辑';
      }
    };
    dropzone.onclick = () => fileInput.click();
    fileInput.onchange = () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (f) handleCardFile(f).catch(err => showNotice(err.message, 'error'));
    };
    dropzone.ondragover = e => { e.preventDefault(); dropzone.classList.add('is-dragover'); };
    dropzone.ondragleave = () => dropzone.classList.remove('is-dragover');
    dropzone.ondrop = e => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      const f = e.dataTransfer?.files?.[0];
      if (f) handleCardFile(f).catch(err => showNotice(err.message, 'error'));
    };

    const pathRow = el('div', '', 'cs-row');
    pathRow.style.flexWrap = 'nowrap';
    const pathIn = el('input');
    pathIn.type = 'text';
    pathIn.placeholder = '输入本机卡路径或工程目录…';
    const loadPathBtn = makeBtn('载入', async () => {
      const p = pathIn.value.trim();
      if (!p) throw Error('请输入本机角色卡文件或源码目录路径');
      if (!await loadProjectFromSource({ inputPath: p })) return;
      pathIn.value = '';
      showNotice(`已载入本地工程：${state.card?.name || p}`, 'ok');
    }, 'cs-btn cs-btn-sm');
    pathRow.append(pathIn, loadPathBtn);

    importBlock.append(fileInput, dropzone, pathRow);
    side.append(importBlock);

    // Recent local projects
    const projBlock = el('div', '', 'cs-side-block');
    const head2 = el('div', '', 'cs-side-heading');
    head2.append(
      el('span', `最近角色卡工程 (${state.projects.length})`),
      makeBtn('刷新', () => refreshProjectList(), 'cs-btn cs-btn-sm')
    );
    projBlock.append(head2);

    if (!state.projects.length) {
      projBlock.append(el('div', '拖入角色卡或选择本地目录，开始第一个工程。', 'cs-card-sub'));
    } else {
      const ul = el('ul', '', 'cs-project-list');
      for (const proj of state.projects) {
        const isCurrent = state.sourceDir && proj.source_dir.toLowerCase() === state.sourceDir.toLowerCase();
        const li = el('li', '', 'cs-project-item' + (isCurrent ? ' is-active' : ''));
        li.append(el('div', proj.name || '未命名角色', 'cs-project-name'));
        const metaRow = el('div', '', 'cs-project-meta');
        metaRow.append(
          el('span', `词条 ${proj.lorebook_count || 0} · 开场 ${proj.greetings_count || 1}`),
          el('span', proj.has_avatar ? '含封面' : '无封面')
        );
        li.append(metaRow);
        const parts = proj.source_dir.split(/[\\/]/);
        const folder = parts.slice(-3,parts.at(-1) === 'src' ? -1 : undefined).join(' / ');
        li.append(el('div',folder,'cs-project-folder'));
        li.title = proj.source_dir;
        li.onclick = () => {
          loadProjectFromSource({ sourceDir: proj.source_dir }).catch(err => showNotice(err.message, 'error'));
        };
        ul.append(li);
      }
      projBlock.append(ul);
    }
    side.append(projBlock);
    if (state.card) {
      const location = el('div','','cs-side-block');
      const path = state.lastPackedArtifacts?.png || state.lastPackedArtifacts?.charx || state.lastPackedArtifacts?.card_json || state.outputDir;
      location.append(makeBtn('打开成品目录',async () => {
        const r = await studioRpc('open_local_file',{path,mode:/\.(png|charx|json)$/i.test(path) ? 'reveal':'open'});
        if (!r.ok) throw Error(r.error || '无法打开成品目录');
      },'cs-btn cs-btn-sm'));
      side.append(location);
    }

    // 3. Live Token Budget & Validation Meter
    const meterBlock = el('div', '', 'cs-side-block');
    const head3 = el('div', '', 'cs-side-heading');
    head3.append(el('span', 'Token 预算与体检'));
    sidebarMeterSlot = el('div');
    meterBlock.append(head3, sidebarMeterSlot);
    side.append(meterBlock);
    side.append(el('div', 'MIT 开源 · 交流反馈 QQ 群：1072453049', 'cs-field-hint'));
    renderSidebarMeterOnly();
  }

  // Tabs Navigation
  function renderTabs() {
    const nav = document.getElementById('cs-tabs');
    if (!nav) return;
    const count = state.thread?.changes.length;
    const defs = [
      {id:'review', label:count ? `提案 (${count})` : '原稿与提案'},
      ...(state.card?.kind === 'worldbook' ? [] : [{id:'persona', label:'人设与开场'}]),
      {id:'lorebook', label:'世界书'}, {id:'cliche', label:'去八股'}, {id:'settings', label:'模型'}
    ];
    nav.replaceChildren(...defs.map(d => {
      const b = el('button', d.label, 'cs-tab-btn' + (state.activeTab === d.id ? ' is-active' : ''));
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(state.activeTab === d.id));
      b.onclick = () => {
        openTool(d.id);
      };
      return b;
    }));
  }

  function renderEmptyPrompt(container) {
    const card = el('div', '', 'cs-card');
    card.append(
      el('h3', '角色卡与提案', 'cs-card-title'),
      el('p', '打开工程后，在此查看原稿、编辑设定和审阅 Agent 的建议。', 'cs-card-sub'),
      el('div', '', 'cs-row')
    );
    card.lastChild.style.marginTop = '12px';
    card.lastChild.append(makeBtn('+ 立即新建角色卡', () => openNewCardDialog(), 'cs-btn cs-btn-primary'));
    container.append(card);
  }

  // =========================================================================
  // Local API profiles and author presets
  // =========================================================================
  function openSillyTavernPresetPickerModal(filename, promptsList, onApplyText) {
    const candidates = promptsList.filter(p =>
      p && typeof p === 'object' &&
      typeof p.content === 'string' &&
      p.content.trim().length > 0 &&
      !p.marker &&
      !ST_PLACEHOLDER_IDENTIFIERS.has(String(p.identifier || ''))
    );
    if (!candidates.length) {
      showNotice('该 JSON 预设中未检测到含正文的提示词条目。', 'error');
      return;
    }
    const selected = new Set();
    candidates.forEach((p, idx) => {
      if (p.enabled !== false) selected.add(idx);
    });

    openModal(`从酒馆预设导入前置提示词 · ${filename}`, body => {
      body.append(el('p', '已识别为 SillyTavern OpenAI 聊天预设格式。请勾选您需要注入到自定义 API 请求头部的前置/破限提示词模块（仅保存在本机 state/ 目录）：', 'cs-card-sub'));
      const listWrap = el('div', '', 'cs-lore-list');
      listWrap.style.maxHeight = '380px';
      candidates.forEach((p, idx) => {
        const item = el('div', '', 'cs-lore-item');
        const row = el('div', '', 'cs-row');
        row.style.justifyContent = 'space-between';
        const title = `${p.name || p.identifier || `模块 #${idx + 1}`} [${p.role || 'system'}]`;
        const [chkWrap] = makeCheck(title, selected.has(idx), v => {
          if (v) selected.add(idx);
          else selected.delete(idx);
        });
        row.append(chkWrap, el('span', `${p.content.trim().length} 字`, 'cs-badge'));
        const snippet = el('div', p.content.trim().replace(/\s+/g, ' ').slice(0, 110) + (p.content.trim().length > 110 ? '…' : ''), 'cs-card-sub');
        item.append(row, snippet);
        listWrap.append(item);
      });
      body.append(listWrap);
    }, (foot, close) => {
      foot.append(
        makeBtn('取消', close),
        makeBtn('导入已勾选模块', () => {
          const blocks = [];
          candidates.forEach((p, idx) => {
            if (selected.has(idx)) blocks.push(p.content.trim());
          });
          if (!blocks.length) throw Error('请至少勾选一个提示词模块');
          onApplyText(blocks.join('\n\n'), `${filename} (${blocks.length} 个模块)`);
          close();
        }, 'cs-btn cs-btn-primary')
      );
    });
  }

  function renderApiDrawer(host) {
    const drawer = el('div', '', 'cs-drawer');
    const existing = state.profiles.find(p => p.id === state.editingProfileId) || null;

    const head = el('div', '', 'cs-card-head');
    head.append(
      el('strong', existing ? `编辑自定义 API：${existing.name}` : '新增自定义 OpenAI 兼容 API'),
      makeBtn('收起', () => { state.apiDrawerOpen = false; renderActivePanel(); }, 'cs-btn cs-btn-sm')
    );
    drawer.append(head);

    const presetRow = el('div', '', 'cs-row');
    presetRow.style.marginBottom = '10px';
    presetRow.append(el('span', '一键填入厂商模板：', 'cs-field-hint'));

    const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = existing?.name || ''; nameIn.placeholder = '例如 DeepSeek / 自建酒馆反代';
    const urlIn = el('input'); urlIn.type = 'text'; urlIn.value = existing?.base_url || 'https://api.deepseek.com/v1';
    const keyIn = el('input'); keyIn.type = 'password';
    keyIn.placeholder = existing?.has_api_key ? `已加密保存 (${existing.api_key_masked || '****'})，留空保持不变` : 'sk-... (使用 Windows DPAPI 本机加密存储)';
    const modelIn = el('input'); modelIn.type = 'text'; modelIn.value = existing?.model || 'deepseek-chat';
    const tempIn = el('input'); tempIn.type = 'number'; tempIn.step = '0.05'; tempIn.min = '0'; tempIn.max = '2';
    tempIn.value = String(existing?.temperature ?? 0.65);
    const maxTokIn = el('input'); maxTokIn.type = 'number'; maxTokIn.value = String(existing?.max_tokens || 4096);

    for (const vp of VENDOR_PRESETS) {
      presetRow.append(makeBtn(vp.label, () => {
        if (!nameIn.value.trim() || VENDOR_PRESETS.some(x => x.label === nameIn.value.trim())) nameIn.value = vp.label;
        urlIn.value = vp.base_url;
        modelIn.value = vp.model;
      }, 'cs-btn cs-btn-sm'));
    }
    drawer.append(presetRow);

    const modelSelectSlot = el('div');
    const modelRow = el('div', '', 'cs-row');
    modelRow.style.flexWrap = 'nowrap';
    modelRow.append(modelIn, makeBtn('拉取模型列表', async () => {
      const res = await studioRpc('subagent_list_api_models', {
        id: existing?.id || '',
        base_url: urlIn.value.trim(),
        api_key: keyIn.value.trim()
      });
      if (!res?.ok) throw Error(res?.error || '拉取模型列表失败');
      const sel = el('select');
      sel.append(el('option', `-- 从已拉取的 ${res.models.length} 个模型中选择 --`));
      for (const m of res.models) {
        const opt = el('option', m);
        opt.value = m;
        sel.append(opt);
      }
      sel.onchange = () => { if (sel.value && !sel.value.startsWith('--')) modelIn.value = sel.value; };
      modelSelectSlot.replaceChildren(sel);
      showNotice(`已拉取 ${res.models.length} 个可用模型。`, 'ok');
    }, 'cs-btn cs-btn-sm'));

    const grid = el('div', '', 'cs-grid-2');
    grid.append(
      makeField('配置名称', nameIn),
      makeField('接口地址 (Base URL)', urlIn),
      makeField('API 密钥 (DPAPI 本机加密)', keyIn),
      makeField('模型名称 (Model)', modelRow),
      makeField('采样温度 (Temperature)', tempIn),
      makeField('最大输出 Tokens', maxTokIn)
    );
    drawer.append(grid, modelSelectSlot);

    const actRow = el('div', '', 'cs-row');
    actRow.style.marginTop = '12px';
    actRow.append(
      makeBtn('测试连通性', async () => {
        const r = await studioRpc('subagent_test_profile', {
          id: existing?.id || '',
          base_url: urlIn.value.trim(),
          model: modelIn.value.trim(),
          api_key: keyIn.value.trim()
        });
        if (!r?.ok) throw Error(r?.error || '连接测试未通过');
        showNotice(`连接成功 (${r.elapsed_ms}ms) · 模型返回：${r.reply || 'OK'}`, 'ok');
      }),
      makeBtn('保存并设为工坊当前模型', async () => {
        const saved = await studioRpc('subagent_upsert_profile', {
          ...(existing ? { id: existing.id } : {}),
          name: nameIn.value.trim() || modelIn.value.trim(),
          base_url: urlIn.value.trim(),
          model: modelIn.value.trim(),
          ...(keyIn.value.trim() ? { api_key: keyIn.value.trim() } : {}),
          temperature: Number(tempIn.value),
          max_tokens: Number(maxTokIn.value) || 4096,
          enabled: true
        });
        if (!saved?.ok) throw Error(saved?.error || '保存 API 配置失败');
        state.profiles = saved.config?.profiles || state.profiles;
        const profId = saved.profile?.id || '';
        const prefRes = await studioRpc('card_studio_save_prefs', { selected_profile_id: profId });
        if (!prefRes.ok) throw Error(prefRes.error);
        state.prefs = prefRes.prefs;
        state.apiDrawerOpen = false;
        renderAll();
        showNotice(`已保存并选用自定义 API：${saved.profile?.name}`, 'ok');
      }, 'cs-btn cs-btn-primary')
    );
    if (existing) {
      actRow.append(makeBtn('删除此配置', async () => {
        if (!confirm(`确定删除 API 配置「${existing.name}」吗？`)) return;
        const r = await studioRpc('subagent_delete_profile', { id: existing.id });
        if (!r.ok) throw Error(r.error);
        state.profiles = r.profiles;
        const id = state.profiles.find(p => p.enabled !== false)?.id || '';
        const result = await studioRpc('card_studio_save_prefs', {selected_profile_id:id});
        if (!result.ok) throw Error(result.error);
        state.prefs = result.prefs;
        state.editingProfileId = '';
        state.apiDrawerOpen = false;
        renderAll();
        showNotice('已删除该 API 配置。', 'ok');
      }, 'cs-btn cs-btn-danger'));
    }
    drawer.append(actRow);
    host.append(drawer);
  }

  const modes = { edit:'写卡', ask:'分析', play:'试演' };
  const entryIndex = target => Number(target.split(':')[1]) - 1;

  function renderRun(thread, status) {
    if (thread !== state.thread) return;
    const box = document.getElementById('cs-progress');
    if (!box) return;
    box.hidden = false;
    box.replaceChildren(el('span', '', 'cs-spinner'), el('span', status.stage + ' · ' + Math.floor(status.elapsed_ms / 1000) + 's'));
    if (status.steps.length) box.append(el('small', status.steps.at(-1)));
  }

  function changeDedupeKey(c) {
    if (!c) return '';
    if (c.target === 'add_regex') return String(c.regex?.scriptName || c.title || '');
    if (c.target === 'add_script') return String(c.script?.name || c.title || '');
    if (c.target === 'mvu_bundle') return String(c.dialect || c.title || '');
    if (c.target.startsWith('add_')) return String(c.title || '');
    return '';
  }

  function renderPlayExtras(host, msg) {
    if (!msg || msg.mode !== 'play' || msg.role !== 'assistant') return;
    const act = msg.activated;
    if (act && typeof act === 'object') {
      const direct = Array.isArray(act.direct) ? act.direct : [];
      const rec = Array.isArray(act.recursion) ? act.recursion : [];
      if (direct.length || rec.length || Number(act.triggered_tokens) > 0) {
        const row = el('div', '', 'cs-row cs-vars-badges');
        row.append(el('span', `命中绿灯 ${direct.length + rec.length} 条${act.triggered_tokens ? ` · +${act.triggered_tokens} tok` : ''}`, 'cs-badge cs-badge-green'));
        for (const t of direct) row.append(el('span', `直接：${t}`, 'cs-badge cs-badge-green'));
        for (const t of rec) row.append(el('span', `递归：${t}`, 'cs-badge cs-badge-amber'));
        host.append(row);
      }
    }
    const vp = msg.var_preview;
    if (vp && typeof vp === 'object' && (vp.status_bar || vp.raw_block || vp.next_vars !== undefined)) {
      const det = el('details', '', 'cs-vars-preview');
      const dLabel = DIALECT_LABELS[vp.dialect] || vp.dialect || '变量';
      det.append(el('summary', `变量/状态预览 · ${dLabel}`));
      const inner = el('div', '', 'cs-vars-body');
      if (vp.status_bar) inner.append(el('div', vp.status_bar, 'cs-vars-status'));
      if (vp.raw_block) inner.append(el('pre', vp.raw_block, 'cs-vars-pre'));
      if (vp.next_vars !== undefined && vp.next_vars !== null) {
        inner.append(el('pre', JSON.stringify(vp.next_vars, null, 2), 'cs-vars-pre'));
      }
      det.append(inner);
      host.append(det);
    }
  }

  async function followRun(thread) {
    const id = thread.run_id;
    try {
      while (thread.run_id === id) {
        const status = await studioRpc('card_studio_agent_status', {run_id:id});
        if (thread.run_id !== id) return;
        if (!status.ok || status.error) throw Error(status.error);
        if (status.done) {
          const result = status.result;
          const mode = thread.runningMode;
          const msgObj = {
            role:'assistant', content:result.answer, mode, model:result.model,
            steps:status.steps, sources:result.sources, export:result.export, elapsed:status.elapsed_ms,
            count:(result.changes || []).length, scope:thread.scope
          };
          if (mode === 'play') {
            if (result.activated) msgObj.activated = result.activated;
            if (result.var_preview) {
              msgObj.var_preview = result.var_preview;
              if (result.var_preview.next_vars !== undefined) {
                if (!thread.playVars || typeof thread.playVars !== 'object') thread.playVars = {};
                thread.playVars[thread.scope] = result.var_preview.next_vars;
              }
            }
          }
          thread.chat.push(msgObj);
          const prevChanges = [...thread.changes];
          for (const change of (result.changes || [])) {
            const dk = changeDedupeKey(change);
            const old = prevChanges.find(x => !x.local && x.scope === thread.scope && x.target === change.target
              && changeDedupeKey(x) === dk);
            if (old && old.selected && !old.edited && thread.changes.includes(old)) {
              thread.changes.splice(thread.changes.indexOf(old),1);
            }
            const entryId = change.target.startsWith('lore:') ? thread.loreIds?.[entryIndex(change.target)] : undefined;
            const regexId = change.target.startsWith('regex:') ? thread.regexIds?.[entryIndex(change.target)] : undefined;
            const scriptId = change.target.startsWith('script:') ? thread.scriptIds?.[entryIndex(change.target)] : undefined;
            thread.changes.push({
              ...change,
              ...(entryId !== undefined ? { entryId } : {}),
              ...(regexId !== undefined ? { regexId } : {}),
              ...(scriptId !== undefined ? { scriptId } : {}),
              selected:!old?.edited, scope:thread.scope, structure:thread.runningStructure
            });
          }
          if (thread === state.thread && ((result.changes || []).length || mode === 'play') && state.activeTab === 'review') {
            document.getElementById('cs-panel').scrollTop = 0;
          }
          return;
        }
        renderRun(thread, status);
        await new Promise(resolve => setTimeout(resolve, 800));
      }
    } catch (err) {
      thread.chat.push({role:'error',content:err.message,mode:thread.runningMode});
      if (!thread.draft) thread.draft = thread.lastPrompt;
    } finally {
      if (thread.run_id === id) {
        thread.run_id = '';
        delete thread.loreIds;
        delete thread.regexIds;
        delete thread.scriptIds;
        await storeThread(thread);
        if (thread === state.thread) {
          renderAgent();
          renderTabs();
          if (state.activeTab === 'review') renderActivePanel();
        }
      }
    }
  }

  function currentScope(thread) {
    const enabled = state.card.lorebook_entries.filter(entry => entry.enabled).map(entry => entry.id);
    return JSON.stringify([thread.greeting,thread.excluded,thread.pinned,enabled,thread.structure]);
  }

  async function sendTurn() {
    const t = state.thread;
    const message = t.draft.trim();
    if (t.run_id || t.starting || !message) return;
    const profile = state.profiles.find(p => p.id === state.prefs.selected_profile_id && p.enabled !== false);
    if (!profile) {
      openTool('settings');
      throw Error('先选择一个可用的自定义模型。你的草稿已保留。');
    }
    const scope = currentScope(t);
    const mode = t.mode;
    const history = t.chat.filter(m => m.scope === scope && (m.mode === 'play') === (mode === 'play'))
      .slice(-16).map(({role, content}) => ({role,content}));
    const pending = mode === 'edit' ? t.changes.filter(c => !c.local && c.scope === scope && c.selected)
      .map(({target,title,text,partial,before,meta,regex,script,depthPrompt,bundle,dialect,hasTextChange,hasMetaChange}) => ({
        target, title, text, find:partial ? before : undefined,
        ...(meta !== undefined ? { meta } : {}),
        ...(regex !== undefined ? { regex } : {}),
        ...(script !== undefined ? { script } : {}),
        ...(depthPrompt !== undefined ? { depthPrompt } : {}),
        ...(bundle !== undefined ? { bundle } : {}),
        ...(dialect !== undefined ? { dialect } : {}),
        ...(hasTextChange !== undefined ? { hasTextChange } : {}),
        ...(hasMetaChange !== undefined ? { hasMetaChange } : {})
      })) : [];
    t.loreIds = state.card.lorebook_entries.map(entry => entry.id);
    t.regexIds = (Array.isArray(state.card.regex_scripts) ? state.card.regex_scripts : []).map(r => r?.id ?? '');
    t.scriptIds = getTavernHelperScripts(state.card).map(s => s?.id ?? '');
    const indices = ids => t.loreIds.flatMap((id, i) => ids.includes(id) ? [i] : []);
    t.starting = true;
    t.lastPrompt = message;
    t.runningMode = mode;
    t.runningStructure = t.structure;
    t.scope = scope;
    t.chat.push({role:'user',content:message,mode,scope});
    t.draft = '';
    renderAgent();
    try {
      const res = await studioRpc('card_studio_generate', {
        profile_id:profile.id, card:state.card, message, mode, history, pending,
        greeting:t.greeting, excluded:indices(t.excluded), pinned:indices(t.pinned),
        lore_strategy:currentLoreStrategy(t),
        var_dialect:currentVarDialect(t),
        content_format:currentContentFormat(t),
        nsfw_mode:currentNsfwMode(t),
        nsfw_register:currentNsfwRegister(t),
        detail_level:currentDetailLevel(t),
        richness_modules:currentRichnessModules(t),
        ...(mode === 'play' && t.playVars?.[scope] !== undefined ? { play_vars: t.playVars[scope] } : {})
      });
      if (!res.ok) throw Error(res.error);
      t.run_id = res.run_id;
    } catch (err) {
      delete t.loreIds;
      delete t.regexIds;
      delete t.scriptIds;
      t.chat.push({role:'error',content:err.message,mode});
      if (!t.draft) t.draft = message;
    } finally {
      t.starting = false;
      await storeThread(t);
      if (state.thread === t) renderAgent();
    }
    if (t.run_id) void followRun(t);
  }

  function selectSources() {
    const t = state.thread;
    const card = state.card;
    const exclude = new Set(t.excluded);
    const pin = new Set(t.pinned);
    const opening = el('select');
    if (card.kind !== 'worldbook') {
      [card.first_mes, ...card.alternate_greetings].forEach((text,i) => {
        const name = i ? '差分开场 ' + i : '主开场';
        const opt = el('option', `${name} · ${text.replace(/\s+/g,' ').slice(0,43)}`);
        opt.value = i ? 'alt:'+i : 'first_mes';
        opening.append(opt);
      });
      opening.value = t.greeting;
    }
    const loreSel = makeSelect(LORE_STRATEGIES, currentLoreStrategy(t));
    const dialectSel = makeSelect(VAR_DIALECTS, currentVarDialect(t));
    const formatSel = makeSelect(CONTENT_FORMATS, currentContentFormat(t));
    const detailSel = makeSelect(DETAIL_LEVELS, currentDetailLevel(t));
    const nsfwModeSel = makeSelect(NSFW_MODES, currentNsfwMode(t));
    const nsfwRegSel = makeSelect(NSFW_REGISTERS, currentNsfwRegister(t));
    const selectedModules = new Set(currentRichnessModules(t));
    const materialSelects = [];
    const routeBadge = el('span', '', 'cs-badge');
    const clearPresetBtn = el('button', '清除本开场预设', 'cs-btn cs-btn-sm cs-ghost');
    clearPresetBtn.type = 'button';

    const syncRouteBadge = () => {
      const preset = card.kind !== 'worldbook' ? t.routePresets?.[opening.value] : null;
      if (preset && (Array.isArray(preset.pinned) || Array.isArray(preset.excluded))) {
        const pn = Array.isArray(preset.pinned) ? preset.pinned.length : 0;
        const ex = Array.isArray(preset.excluded) ? preset.excluded.length : 0;
        routeBadge.textContent = `已绑定路线预设 · ${pn} 必读 / ${ex} 排除`;
        routeBadge.className = 'cs-badge cs-badge-blue';
        clearPresetBtn.hidden = false;
      } else {
        routeBadge.textContent = '未绑定路线预设';
        routeBadge.className = 'cs-badge';
        clearPresetBtn.hidden = true;
      }
    };

    const applyPresetForOpening = () => {
      const preset = t.routePresets?.[opening.value];
      if (preset) {
        exclude.clear();
        pin.clear();
        for (const id of (preset.excluded || [])) exclude.add(id);
        for (const id of (preset.pinned || [])) pin.add(id);
        for (const { entry, choice } of materialSelects) {
          if (entry.enabled === false) continue;
          choice.value = exclude.has(entry.id) ? 'exclude' : pin.has(entry.id) ? 'pin' : 'auto';
        }
      }
      syncRouteBadge();
    };

    if (card.kind !== 'worldbook') {
      opening.onchange = applyPresetForOpening;
    }

    openModal('选择本轮素材', body => {
      body.append(el('p', t.mode === 'play'
        ? '试演模式只读取主设定、当前开场、常驻蓝灯、指定必读词条以及本轮命中的按需绿灯词条；排除条目和普通已关闭路线不进入试演。'
        : '主设定与当前开场完整读取。其他开场和已启用词条可按编号查阅，长卡可指定必读。排除的条目和普通已关闭路线不进入本轮材料。', 'cs-card-sub'));
      if (card.kind !== 'worldbook') body.append(makeField('当前开场与试演起点',opening));
      for (const [index,entry] of card.lorebook_entries.entries()) {
        const item = el('div','','cs-material');
        const title = el('div');
        const kindLabel = isMvuEntry(entry) ? 'MVU 初始化' : entry.constant ? '蓝灯' : '按需绿灯';
        title.append(el('strong',entry.comment || `词条 ${index+1}`),el('div',`${kindLabel} · ${entry.content.length} 字`,'cs-card-sub'));
        const choice = el('select');
        for (const [value,label] of [['auto','自动'],['pin','必读'],['exclude','排除']]) {
          const option = el('option',label);
          option.value = value;
          choice.append(option);
        }
        choice.value = entry.enabled === false || exclude.has(entry.id) ? 'exclude' : pin.has(entry.id) ? 'pin' : 'auto';
        choice.disabled = entry.enabled === false;
        choice.onchange = () => {
          exclude.delete(entry.id);
          pin.delete(entry.id);
          if (choice.value === 'exclude') exclude.add(entry.id);
          if (choice.value === 'pin') pin.add(entry.id);
        };
        materialSelects.push({ entry, choice });
        item.append(title,choice);
        body.append(item);
      }
      const stratBox = el('div', '', 'cs-strategy-modal');
      stratBox.append(makeField('世界书策略', loreSel));
      if (card.kind !== 'worldbook') stratBox.append(makeField('变量/MVU 体系', dialectSel));
      stratBox.append(makeField('内容格式', formatSel), makeField('篇幅密度', detailSel));
      if (card.kind !== 'worldbook') {
        stratBox.append(makeField('NSFW 模式', nsfwModeSel), makeField('描写尺度', nsfwRegSel));
      }
      const modField = el('div', '', 'cs-strategy-span');
      const modChecks = el('div', '', 'cs-richness-checks');
      for (const [id, label] of RICHNESS_MODULES) {
        modChecks.append(makeCheck(label, selectedModules.has(id), v => {
          if (v) selectedModules.add(id);
          else selectedModules.delete(id);
        })[0]);
      }
      modField.append(makeField('丰富度模块', modChecks));
      stratBox.append(modField);

      if (card.kind !== 'worldbook') {
        const presetBox = el('div', '', 'cs-route-preset cs-strategy-span');
        const presetHead = el('div', '', 'cs-row');
        presetHead.append(el('strong', '当前开场路线绑定（选开词条预设）'), routeBadge);
        const savePresetBtn = makeBtn('保存当前必读/排除为本开场路线', async () => {
          if (!t.routePresets || typeof t.routePresets !== 'object') t.routePresets = {};
          const key = opening.value || 'first_mes';
          t.routePresets[key] = {
            pinned: [...pin].sort((a, b) => a - b),
            excluded: [...exclude].sort((a, b) => a - b)
          };
          syncRouteBadge();
          await storeThread(t);
          showNotice('已绑定当前开场的必读/排除词条预设。', 'ok');
        }, 'cs-btn cs-btn-sm');
        clearPresetBtn.onclick = async () => {
          if (t.routePresets) delete t.routePresets[opening.value || 'first_mes'];
          syncRouteBadge();
          await storeThread(t);
        };
        const presetActions = el('div', '', 'cs-row');
        presetActions.append(savePresetBtn, clearPresetBtn);
        presetBox.append(presetHead, presetActions);
        stratBox.append(presetBox);
        syncRouteBadge();
      }
      body.append(stratBox);
    }, (foot,close) => foot.append(makeBtn('应用到此工程', async () => {
      t.greeting = opening.value || 'first_mes';
      state.selectedGreetingIdx = t.greeting === 'first_mes' ? 0 : entryIndex(t.greeting)+1;
      t.excluded = [...exclude].sort((a,b) => a-b);
      t.pinned = [...pin].sort((a,b) => a-b);
      t.loreStrategy = loreSel.value;
      t.contentFormat = formatSel.value;
      t.detailLevel = detailSel.value;
      t.richnessModules = [...selectedModules];
      if (card.kind !== 'worldbook') {
        t.varDialect = dialectSel.value;
        t.nsfwMode = nsfwModeSel.value;
        t.nsfwRegister = nsfwRegSel.value;
      }
      await storeThread(t);
      close();
      renderAgent();
      if (['review','persona'].includes(state.activeTab)) renderActivePanel();
    },'cs-btn cs-btn-primary')));
  }

  function renderAgent() {
    const host = document.getElementById('cs-agent');
    const t = state.thread;
    const head = el('div','','cs-chat-head');
    const identity = el('div');
    identity.append(el('strong',state.card?.name || '开始创作','cs-chat-title'),
      el('div', state.card?.kind === 'worldbook' ? '独立世界书' : '本地工程 · 自定义 API','cs-card-sub'));
    head.append(identity);
    const scroll = el('div','','cs-feed');
    scroll.setAttribute('role','log');
    host.replaceChildren(head,scroll);
    if (!t) {
      const empty = el('div','','cs-welcome');
      empty.append(el('div','','cs-mark'), el('h2','从一个人物开始'),
        el('p','新建一张卡，或导入已有工程。Agent 会读取你选择的素材，提出可以逐条修改的草稿。'),
        makeBtn('新建角色卡',openNewCardDialog,'cs-btn cs-btn-primary'),
        makeBtn('打开已有工程',()=>stepView('projects'),'cs-btn cs-mobile-import'));
      scroll.append(empty);
      return;
    }
    const running = Boolean(t.run_id || t.starting);
    const clear = makeBtn('清空对话',async () => {
      if (!confirm('清空此工程的对话记录？待审稿和卡片保留。')) return;
      t.chat = [];
      t.lastPrompt = '';
      await storeThread(t);
      renderAgent();
      if (state.activeTab === 'review') renderActivePanel();
    },'cs-btn cs-btn-sm cs-ghost');
    clear.disabled = running || !t.chat.length;
    head.append(clear);
    const choose = (mode,text) => {
      t.mode = mode;
      t.draft = text;
      scheduleThreadSave(t);
      renderAgent();
      const area = document.getElementById('cs-composer');
      area.focus();
      area.setSelectionRange(text.length,text.length);
    };
    if (!t.chat.length) {
      const welcome = el('div','','cs-welcome');
      welcome.append(el('div','','cs-mark'), el('h2','这次想怎么写？'),
        el('p','可以先聊思路，也可以直接交代修改。提案可以逐条预览、修改和采纳。'));
      const tasks = state.card.kind === 'worldbook' ? [
        ['ask','检查设定冲突','检查已启用的世界书，找出互相矛盾或重复的设定，列出依据。'],
        ['edit','精简常驻设定','请检查常驻条目并逐条精简重复内容，保留原有世界观。'],
        ['edit','设计绿灯词条','请先查阅 worldbook-ccv3 规范，为当前世界书补充或重构按需绿灯词条（复合条件、防递归），并用 simulate 验证无日常误触。']
      ] : [
        ['edit','完善人物','根据卡内经历完善人物的日常目标、误解和冲突修复，给出有原文依据的局部修改。'],
        ['edit','亲密关系','结合成年角色的性格，补充亲密偏好、主动与拒绝、事后及次日变化。沿用当前开场的关系阶段。'],
        ['edit','设计绿灯世界书','请先查阅 worldbook-ccv3 规范，将适合按需触发的场景、NPC 与阶段设定设计为绿灯词条（复合条件 + 防递归），并用 simulate 验证无日常误触。'],
        ['edit','配置 MVU/状态栏','请先查阅 mvu-frontend-regex 规范，结合本卡设定设计轻量 MVU 变量或折叠状态栏套件，用 mvu_bundle 一次性提交。'],
        ['edit','双层 NSFW 私密档案','请先查阅 nsfw-intimate-format 规范，针对明确成年角色与当前开场关系阶段，设计双层私密档案（character_intimate_profile + nsfw_writing_guide），保持零油腻八股并先给出待审提案。'],
        ['edit','手机与日记彩蛋模块','请先查阅 card-and-worldbook-formats 规范，为当前角色设计线上手机人设、私密日记/搜索记录彩蛋及按需绿灯词条，并配合 simulate 验证零日常误触。'],
        ['edit','另写开场','查阅已有开场，新增一条不同矛盾和接话方式的差分开场。'],
        ['ask','检查全卡','检查当前卡的设定冲突、重复行为和八股，列出具体原文与改进方向。'],
        ['play','试演一轮','沿当前开场接戏。我的回应是：']
      ];
      const examples = el('div','','cs-suggestions');
      for (const [mode,title,prompt] of tasks) examples.append(makeBtn(title,()=>choose(mode,prompt),'cs-btn cs-shortcut'));
      welcome.append(examples);
      scroll.append(welcome);
    }
    for (const msg of t.chat) {
      const item = el('article','','cs-message is-' + msg.role);
      const by = msg.role === 'user' ? '你' : msg.role === 'error' ? '未完成' : msg.model;
      item.append(el('div', `${by}  ·  ${modes[msg.mode]}`,'cs-msg-info'),el('div',msg.content,'cs-msg-text'));
      renderPlayExtras(item, msg);
      if (msg.steps) {
        const details = el('details','','cs-trace');
        details.append(el('summary',`${msg.sources.length} 项原文 · ${(msg.elapsed/1000).toFixed(1)} 秒${msg.count ? ' · 提出 ' + msg.count + ' 项修改' : ''}`));
        for (const line of msg.steps) details.append(el('div',line));
        details.append(el('div',msg.sources.join(' / ')));
        item.append(details);
      }
      if (msg.export) item.append(makeBtn('检查格式并导出',openPackDialog,'cs-btn cs-btn-sm'));
      scroll.append(item);
    }
    const footer = el('div','','cs-compose-wrap');
    const progress = el('div','正在整理本轮素材…','cs-progress');
    progress.id = 'cs-progress';
    progress.hidden = !running;
    progress.setAttribute('role','status');
    const row = el('div','','cs-compose-controls');
    const selector = el('div','','cs-modes');
    for (const [mode,label] of Object.entries(modes)) {
      if (mode === 'play' && state.card.kind === 'worldbook') continue;
      const button = makeBtn(label, () => choose(mode,t.draft),'cs-mode');
      button.setAttribute('aria-pressed',String(t.mode===mode));
      button.disabled = running;
      selector.append(button);
    }
    const route = t.greeting === 'first_mes' ? '主开场' : '差分 ' + (entryIndex(t.greeting)+1);
    const sources = makeBtn(state.card.kind === 'worldbook' ? '选取素材' : route + ' · 素材',selectSources,'cs-btn cs-ghost cs-btn-sm');
    sources.title = '选取素材与试演开场';
    sources.disabled = running;
    row.append(selector,sources);
    const stratBar = el('div', '', 'cs-strategy-bar');
    const loreQuick = makeSelect(LORE_STRATEGIES, currentLoreStrategy(t), v => {
      t.loreStrategy = v;
      scheduleThreadSave(t);
    }, 'cs-mini-select');
    loreQuick.setAttribute('aria-label', '世界书策略');
    loreQuick.disabled = running;
    const loreWrap = el('label', '', 'cs-mini-field');
    loreWrap.append(el('span', '策略'), loreQuick);
    stratBar.append(loreWrap);
    if (state.card.kind !== 'worldbook') {
      const dialectQuick = makeSelect(VAR_DIALECTS, currentVarDialect(t), v => {
        t.varDialect = v;
        scheduleThreadSave(t);
      }, 'cs-mini-select');
      dialectQuick.setAttribute('aria-label', '变量/MVU 体系');
      dialectQuick.disabled = running;
      const dialectWrap = el('label', '', 'cs-mini-field');
      dialectWrap.append(el('span', '变量'), dialectQuick);
      stratBar.append(dialectWrap);
    }
    const fmtQuick = makeSelect(CONTENT_FORMATS_COMPACT, currentContentFormat(t), v => {
      t.contentFormat = v;
      scheduleThreadSave(t);
    }, 'cs-mini-select');
    fmtQuick.setAttribute('aria-label', '内容格式');
    fmtQuick.disabled = running;
    const fmtWrap = el('label', '', 'cs-mini-field');
    fmtWrap.append(el('span', '格式'), fmtQuick);
    stratBar.append(fmtWrap);

    const detailQuick = makeSelect(DETAIL_LEVELS, currentDetailLevel(t), v => {
      t.detailLevel = v;
      scheduleThreadSave(t);
    }, 'cs-mini-select');
    detailQuick.setAttribute('aria-label', '篇幅密度');
    detailQuick.disabled = running;
    const detailWrap = el('label', '', 'cs-mini-field');
    detailWrap.append(el('span', '篇幅'), detailQuick);
    stratBar.append(detailWrap);

    const craftDet = el('details', '', 'cs-craft-drawer');
    craftDet.open = Boolean(state.craftDrawerOpen);
    craftDet.ontoggle = () => { state.craftDrawerOpen = craftDet.open; };
    const craftSum = el('summary', '', 'cs-craft-summary');
    const activeN = craftActiveCount(t);
    craftSum.append(el('span', 'NSFW与丰富度'));
    const countBadge = el('span', activeN ? String(activeN) : '', 'cs-badge cs-badge-blue');
    countBadge.hidden = activeN === 0;
    craftSum.append(countBadge);
    const refreshCraftBadge = () => {
      const n = craftActiveCount(t);
      countBadge.textContent = n ? String(n) : '';
      countBadge.hidden = n === 0;
    };
    const craftBody = el('div', '', 'cs-craft-body');
    if (state.card.kind !== 'worldbook') {
      const nsfwRow = el('div', '', 'cs-craft-selects');
      const nsfwModeQuick = makeSelect(NSFW_MODES, currentNsfwMode(t), v => {
        t.nsfwMode = v;
        refreshCraftBadge();
        scheduleThreadSave(t);
      }, 'cs-mini-select');
      nsfwModeQuick.setAttribute('aria-label', 'NSFW 模式');
      nsfwModeQuick.disabled = running;
      const nsfwRegQuick = makeSelect(NSFW_REGISTERS, currentNsfwRegister(t), v => {
        t.nsfwRegister = v;
        refreshCraftBadge();
        scheduleThreadSave(t);
      }, 'cs-mini-select');
      nsfwRegQuick.setAttribute('aria-label', '描写尺度');
      nsfwRegQuick.disabled = running;
      const nmWrap = el('label', '', 'cs-mini-field');
      nmWrap.append(el('span', 'NSFW'), nsfwModeQuick);
      const nrWrap = el('label', '', 'cs-mini-field');
      nrWrap.append(el('span', '尺度'), nsfwRegQuick);
      nsfwRow.append(nmWrap, nrWrap);
      craftBody.append(nsfwRow);
    }
    const chipRow = el('div', '', 'cs-craft-chips');
    const activeMods = new Set(currentRichnessModules(t));
    for (const [id, label] of RICHNESS_MODULES) {
      const chip = el('button', label, 'cs-tag-chip cs-craft-chip' + (activeMods.has(id) ? ' is-selected' : ''));
      chip.type = 'button';
      chip.disabled = running;
      chip.setAttribute('aria-pressed', String(activeMods.has(id)));
      chip.onclick = () => {
        if (activeMods.has(id)) activeMods.delete(id);
        else activeMods.add(id);
        t.richnessModules = [...activeMods];
        const on = activeMods.has(id);
        chip.classList.toggle('is-selected', on);
        chip.setAttribute('aria-pressed', String(on));
        refreshCraftBadge();
        scheduleThreadSave(t);
      };
      chipRow.append(chip);
    }
    craftBody.append(chipRow);
    craftDet.append(craftSum, craftBody);

    const activeScope = currentScope(t);
    if (t.playVars && Object.prototype.hasOwnProperty.call(t.playVars, activeScope)) {
      const resetPlay = makeBtn('重置试演状态', async () => {
        delete t.playVars[activeScope];
        await storeThread(t);
        renderAgent();
        if (state.activeTab === 'review') renderActivePanel();
        showNotice('已重置当前素材组的试演变量状态。', 'ok');
      }, 'cs-btn cs-btn-sm cs-ghost');
      resetPlay.disabled = running;
      stratBar.append(resetPlay);
    }
    const area = el('textarea');
    area.id = 'cs-composer';
    area.rows = 3;
    area.setAttribute('aria-label','发给制卡 Agent');
    area.value = t.draft;
    area.placeholder = {edit:'描述想改什么，例如“只改最后一句，让他少说点”',ask:'提问或检查设定，这一轮只分析',play:'输入你的台词或动作，试演不会改卡'}[t.mode];
    area.oninput = () => { t.draft = area.value; scheduleThreadSave(t); };
    const sendBar = el('div','','cs-compose-controls');
    const profile = state.profiles.find(p => p.id === state.prefs.selected_profile_id && p.enabled !== false);
    const cfg = makeBtn(profile?.model || '配置自定义 API', () => openTool('settings'),'cs-model');
    cfg.title = profile?.name || '选择模型';
    const go = running ? makeBtn('停止',async () => {
      const res = await studioRpc('card_studio_agent_cancel',{run_id:t.run_id});
      if (!res.ok) throw Error(res.error);
    },'cs-btn cs-btn-danger') : makeBtn('发送',sendTurn,'cs-btn cs-btn-primary');
    go.disabled = Boolean(t.starting);
    go.title = 'Enter 发送，Shift + Enter 换行';
    area.onkeydown = e => {
      if (e.isComposing || e.key !== 'Enter' || e.shiftKey || running) return;
      e.preventDefault();
      go.click();
    };
    sendBar.append(cfg,go);
    const composer = el('div','','cs-composer');
    composer.append(row,stratBar,craftDet,area,sendBar);
    if (t.changes.length) footer.append(makeBtn(`审阅 ${t.changes.length} 项修改`,()=>openTool('review'),'cs-review-link'));
    footer.append(progress,composer);
    host.append(footer);
    if (t.chat.length) scroll.scrollTop = scroll.scrollHeight;
  }

  function renderSettings(panel) {
    const apiCard = el('div', '', 'cs-card');
    const apiHead = el('div', '', 'cs-card-head');
    const apiTitleWrap = el('div');
    apiTitleWrap.append(
      el('h3', '模型与写作预设', 'cs-card-title'),
      el('p', '对话和选取的素材只发送至所选 API。可导入你自己的酒馆写作预设。', 'cs-card-sub')
    );
    apiHead.append(apiTitleWrap);
    apiCard.append(apiHead);

    const enabledProfiles = state.profiles.filter(p => p.enabled !== false);
    const profSel = el('select');
    profSel.style.maxWidth = '340px';
    if (!enabledProfiles.length) {
      profSel.append(el('option', '-- 尚未配置自定义 API（请点击右侧新增） --'));
    } else {
      for (const p of enabledProfiles) {
        const opt = el('option', `${p.name} (${p.model})`);
        opt.value = p.id;
        profSel.append(opt);
      }
      profSel.value = state.prefs.selected_profile_id;
    }
    profSel.onchange = async () => {
      const result = await studioRpc('card_studio_save_prefs', { selected_profile_id: profSel.value });
      if (!result.ok) return showNotice(result.error, 'error');
      state.prefs = result.prefs;
      state.apiDrawerOpen = false;
      renderActivePanel();
      renderAgent();
    };

    const apiBar = el('div', '', 'cs-row');
    apiBar.append(
      profSel,
      makeBtn('编辑当前 API', () => {
        state.editingProfileId = state.prefs.selected_profile_id || enabledProfiles[0]?.id || '';
        state.apiDrawerOpen = true;
        renderActivePanel();
      }),
      makeBtn('+ 新增自定义 API', () => {
        state.editingProfileId = '';
        state.apiDrawerOpen = true;
        renderActivePanel();
      }, enabledProfiles.length ? 'cs-btn' : 'cs-btn cs-btn-primary')
    );
    if (enabledProfiles.length) {
      apiBar.append(makeBtn('测试当前模型', async () => {
        const r = await studioRpc('subagent_test_profile', { id: profSel.value });
        if (!r?.ok) throw Error(r?.error || '连接失败');
        showNotice(`自定义 API 连通正常 (${r.elapsed_ms}ms · ${r.model})`, 'ok');
      }));
    }
    apiCard.append(apiBar);

    if (state.apiDrawerOpen) {
      renderApiDrawer(apiCard);
    }


    const prefixDet = el('details', '', 'cs-drawer');
    prefixDet.style.marginTop = '14px';
    const hasPrefix = Boolean(state.prefs.user_system_prefix && state.prefs.user_system_prefix.trim());
    const sumText = hasPrefix
      ? `写作预设 · ${state.prefs.user_prefix_enabled ? '已启用' : '已暂停'} · ${state.prefs.user_prefix_label || '已导入'}`
      : '导入写作预设（可选）';
    const sumNode = el('summary', sumText);
    sumNode.style.cursor = 'pointer';
    sumNode.style.fontWeight = '600';
    prefixDet.append(sumNode);

    const prefixBody = el('div');
    prefixBody.style.marginTop = '10px';
    const prefixArea = el('textarea');
    prefixArea.rows = 5;
    prefixArea.value = state.prefs.user_system_prefix || '';
    prefixArea.placeholder = '粘贴文风要求或从文件导入预设。';

    const presetFileIn = el('input');
    presetFileIn.type = 'file';
    presetFileIn.accept = '.json,.txt,.md';
    presetFileIn.hidden = true;
    presetFileIn.onchange = async () => {
      const f = presetFileIn.files?.[0];
      presetFileIn.value = '';
      if (!f) return;
      try {
        const rawText = await f.text();
        if (/\.json$/i.test(f.name)) {
          const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
          if (Array.isArray(parsed?.prompts)) {
            openSillyTavernPresetPickerModal(f.name, parsed.prompts, async (joined, label) => {
              prefixArea.value = joined;
              const saved = await studioRpc('card_studio_save_prefs', {
                user_system_prefix: joined,
                user_prefix_enabled: true,
                user_prefix_label: label
              });
              if (saved?.prefs) state.prefs = saved.prefs;
              renderActivePanel();
              showNotice(`已从酒馆预设导入：${label}`, 'ok');
            });
            return;
          }
          // Support cardbot-preset.json or generic system_prompt json
          const extracted = [parsed?.system_prompt, parsed?.jailbreak, parsed?.pre_history, parsed?.prefix, parsed?.content]
            .filter(s => typeof s === 'string' && s.trim())
            .join('\n\n');
          if (!extracted) throw Error('未在该 JSON 中识别出 prompts 数组或 system_prompt 字段');
          prefixArea.value = extracted;
        } else {
          prefixArea.value = rawText.trim();
        }
        const saved = await studioRpc('card_studio_save_prefs', {
          user_system_prefix: prefixArea.value,
          user_prefix_enabled: true,
          user_prefix_label: f.name
        });
        if (saved?.prefs) state.prefs = saved.prefs;
        renderActivePanel();
        showNotice(`已导入本地前置预设：${f.name}`, 'ok');
      } catch (err) {
        showNotice(`导入预设失败：${err.message}`, 'error');
      }
    };

    const [enablePreWrap] = makeCheck('生成时在 system 头部注入上述前置预设', state.prefs.user_prefix_enabled !== false, async v => {
      const saved = await studioRpc('card_studio_save_prefs', { user_prefix_enabled: v });
      if (saved?.prefs) state.prefs = saved.prefs;
      renderActivePanel();
    });

    const preActions = el('div', '', 'cs-row');
    preActions.style.marginTop = '8px';
    preActions.append(
      enablePreWrap,
      makeBtn('从文件导入预设 (.json / .txt)', () => presetFileIn.click(), 'cs-btn cs-btn-sm'),
      makeBtn('保存前置预设', async () => {
        const saved = await studioRpc('card_studio_save_prefs', {
          user_system_prefix: prefixArea.value,
          user_prefix_label: prefixArea.value.trim() ? (state.prefs.user_prefix_label || '手动编辑预设') : ''
        });
        if (saved?.prefs) state.prefs = saved.prefs;
        renderActivePanel();
        showNotice('前置预设已保存在本机 state/ 目录。', 'ok');
      }, 'cs-btn cs-btn-sm cs-btn-primary'),
      makeBtn('清空', async () => {
        prefixArea.value = '';
        const saved = await studioRpc('card_studio_save_prefs', { user_system_prefix: '', user_prefix_label: '' });
        if (saved?.prefs) state.prefs = saved.prefs;
        renderActivePanel();
        showNotice('已清空本地前置预设。', 'ok');
      }, 'cs-btn cs-btn-sm')
    );
    prefixBody.append(presetFileIn, prefixArea, preActions);
    prefixDet.append(prefixBody);
    apiCard.append(prefixDet);
    panel.append(apiCard);
  }

  function newLoreEntry(entries, comment, content, meta = {}) {
    const isConst = meta.constant !== undefined ? Boolean(meta.constant) : true;
    const base = {
      id: Math.max(-1, ...entries.map(e => Number(e.id) || 0)) + 1,
      display_index: Math.max(-1, ...entries.map(e => Number(e.display_index) || 0)) + 1,
      comment,
      content,
      enabled: meta.enabled !== undefined ? Boolean(meta.enabled) : true,
      constant: isConst,
      keys: [],
      secondary_keys: [],
      selective: !isConst,
      selective_logic: 'AND_ANY',
      position_mode: 'after_char',
      role: 'system',
      depth: 4,
      insertion_order: isConst ? 120 : 100,
      sticky: 0,
      cooldown: 0,
      delay: 0,
      group: '',
      exclude_recursion: true,
      prevent_recursion: true,
      case_sensitive: false,
      match_whole_words: false,
      delay_until_recursion: false,
      use_regex: false,
      probability: 100,
      use_probability: false
    };
    applyLoreMeta(base, meta);
    if (base.comment === undefined) base.comment = comment;
    if (base.content === undefined) base.content = content;
    return base;
  }

  function newBlue(entries, comment, content) {
    return newLoreEntry(entries, comment, content, { constant: true, selective: false });
  }

  function isStructuredProposal(c) {
    if (!c) return false;
    return Boolean(
      c.meta || c.hasMetaChange || c.regex || c.script || c.depthPrompt || c.bundle
      || ['add_green', 'add_lore', 'depth_prompt', 'add_regex', 'add_script', 'mvu_bundle'].includes(c.target)
      || String(c.target || '').startsWith('regex:')
      || String(c.target || '').startsWith('script:')
    );
  }

  function proposalBadgeInfo(change) {
    const t = String(change.target || '');
    if (t === 'mvu_bundle') return [`MVU 套件 · ${DIALECT_LABELS[change.dialect] || change.dialect || '通用'}`, 'cs-badge-green'];
    if (t === 'add_green' || (t === 'add_lore' && change.meta?.constant === false)) return ['绿灯', 'cs-badge-green'];
    if (t === 'add_blue' || change.local === 'blue' || (t === 'add_lore' && change.meta?.constant !== false)) return ['常驻蓝灯', 'cs-badge-blue'];
    if (t === 'depth_prompt') return ['深度提示', 'cs-badge-blue'];
    if (t === 'add_regex' || t.startsWith('regex:')) return ['局部正则', 'cs-badge-blue'];
    if (t === 'add_script' || t.startsWith('script:')) return ['酒馆助手脚本', 'cs-badge-amber'];
    if (t.startsWith('lore:') && change.hasMetaChange) return ['触发配置', 'cs-badge-amber'];
    if (change.local === 'description') return ['追加至主设定', 'cs-badge-blue'];
    if (t === 'add_greeting') return ['新增开场', 'cs-badge-blue'];
    return ['', ''];
  }

  function ensureDraftRegexList(draft) {
    if (!Array.isArray(draft.regex_scripts)) draft.regex_scripts = [];
    return draft.regex_scripts;
  }

  function buildDraft(changes) {
    const draft = structuredClone(state.card);
    const used = new Set();
    for (const change of changes) {
      const { target, text, title, before } = change;
      const tStr = String(target || '');
      const hasMeta = Boolean(change.hasMetaChange && change.meta && typeof change.meta === 'object');
      const hasText = change.hasTextChange !== undefined
        ? Boolean(change.hasTextChange)
        : !((tStr.startsWith('lore:') && hasMeta && text === before));

      if (tStr === 'add_blue') {
        if (!String(text || '').trim()) throw Error(`${title} 的候选稿为空。`);
        draft.lorebook_entries.push(newLoreEntry(draft.lorebook_entries, title, text, { ...(change.meta || {}), constant: true }));
        continue;
      }
      if (tStr === 'add_green') {
        if (!String(text || '').trim()) throw Error(`${title} 的候选稿为空。`);
        draft.lorebook_entries.push(newLoreEntry(draft.lorebook_entries, title, text, { ...(change.meta || {}), constant: false }));
        continue;
      }
      if (tStr === 'add_lore') {
        if (!String(text || '').trim()) throw Error(`${title} 的候选稿为空。`);
        draft.lorebook_entries.push(newLoreEntry(draft.lorebook_entries, title, text, change.meta || {}));
        continue;
      }
      if (tStr === 'add_greeting') {
        if (!String(text || '').trim()) throw Error(`${title} 的候选稿为空。`);
        draft.alternate_greetings.push(text);
        continue;
      }
      if (tStr === 'depth_prompt') {
        if (used.has('depth_prompt')) throw Error(`${title} 有多个版本，请只勾选一个。`);
        used.add('depth_prompt');
        const cur = draft.depth_prompt && typeof draft.depth_prompt === 'object'
          ? draft.depth_prompt : { prompt: '', depth: 4, role: 'system' };
        if (change.depthPromptBefore && typeof change.depthPromptBefore === 'object') {
          const keys = Object.keys(change.depthPromptBefore);
          if (canonicalJson(pickKeys(cur, keys)) !== canonicalJson(change.depthPromptBefore)) {
            throw Error(`${title} 原深度提示已改变，请重新生成或核对该项。`);
          }
        }
        const nextDp = change.depthPrompt && typeof change.depthPrompt === 'object'
          ? { ...cur, ...change.depthPrompt }
          : { ...cur, prompt: text };
        if (typeof text === 'string' && (!change.depthPrompt || change.depthPrompt.prompt === undefined)) {
          nextDp.prompt = text;
        }
        draft.depth_prompt = nextDp;
        continue;
      }
      if (tStr === 'add_regex') {
        const list = ensureDraftRegexList(draft);
        const rx = normalizeRegexDraft(change.regex || { scriptName: title }, list.length);
        list.push(rx);
        continue;
      }
      if (tStr.startsWith('regex:')) {
        const list = ensureDraftRegexList(draft);
        const key = change.regexId !== undefined
          ? list.findIndex(r => r?.id === change.regexId)
          : entryIndex(tStr);
        if (key < 0 || !list[key]) throw Error(`${title} 对应的局部正则已移除。`);
        if (used.has('regex:' + key)) throw Error(`${title} 有多个版本，请只勾选一个。`);
        used.add('regex:' + key);
        const cur = list[key];
        if (change.regexBefore && typeof change.regexBefore === 'object') {
          const keys = Object.keys(change.regexBefore);
          if (canonicalJson(pickKeys(cur, keys)) !== canonicalJson(change.regexBefore)) {
            throw Error(`${title} 原正则已改变，请重新生成或核对该项。`);
          }
        }
        list[key] = normalizeRegexDraft({ ...cur, ...(change.regex || {}), id: cur.id }, key);
        continue;
      }
      if (tStr === 'add_script') {
        const scripts = [...getTavernHelperScripts(draft)];
        const sc = normalizeScriptDraft(change.script || { name: title, content: text }, scripts.length);
        scripts.push(sc);
        setTavernHelperScripts(draft, scripts);
        continue;
      }
      if (tStr.startsWith('script:')) {
        const scripts = [...getTavernHelperScripts(draft)];
        const key = change.scriptId !== undefined
          ? scripts.findIndex(s => s?.id === change.scriptId)
          : entryIndex(tStr);
        if (key < 0 || !scripts[key]) throw Error(`${title} 对应的酒馆助手脚本已移除。`);
        if (used.has('script:' + key)) throw Error(`${title} 有多个版本，请只勾选一个。`);
        used.add('script:' + key);
        const cur = scripts[key];
        if (change.scriptBefore && typeof change.scriptBefore === 'object') {
          const keys = Object.keys(change.scriptBefore);
          if (canonicalJson(pickKeys(cur, keys)) !== canonicalJson(change.scriptBefore)) {
            throw Error(`${title} 原脚本已改变，请重新生成或核对该项。`);
          }
        }
        scripts[key] = normalizeScriptDraft({ ...cur, ...(change.script || {}), id: cur.id }, key);
        setTavernHelperScripts(draft, scripts);
        continue;
      }
      if (tStr === 'mvu_bundle') {
        if (used.has('mvu_bundle')) throw Error('同时勾选了多个 MVU 套件，请只勾选一个。');
        used.add('mvu_bundle');
        const bundle = change.bundle && typeof change.bundle === 'object' ? change.bundle : {};
        if (Array.isArray(bundle.lore_entries)) {
          for (const rawItem of bundle.lore_entries) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const cmt = String(rawItem.comment || rawItem.title || 'MVU 词条').trim();
            const existingIdx = draft.lorebook_entries.findIndex(e => String(e.comment || '').trim() === cmt && (isMvuEntry(e) || isMvuEntry(rawItem)));
            if (existingIdx >= 0) {
              const targetEntry = draft.lorebook_entries[existingIdx];
              if (rawItem.content !== undefined) targetEntry.content = String(rawItem.content);
              applyLoreMeta(targetEntry, rawItem);
            } else {
              draft.lorebook_entries.push(newLoreEntry(draft.lorebook_entries, cmt, String(rawItem.content || ''), rawItem));
            }
          }
        }
        if (bundle.depth_prompt && typeof bundle.depth_prompt === 'object') {
          const curDp = draft.depth_prompt && typeof draft.depth_prompt === 'object'
            ? draft.depth_prompt : { prompt: '', depth: 4, role: 'system' };
          draft.depth_prompt = { ...curDp, ...bundle.depth_prompt };
        }
        if (Array.isArray(bundle.regex_scripts)) {
          const list = ensureDraftRegexList(draft);
          for (const rawRx of bundle.regex_scripts) {
            if (!rawRx || typeof rawRx !== 'object') continue;
            const rxName = String(rawRx.scriptName || '').trim();
            const existingIdx = rxName ? list.findIndex(r => String(r?.scriptName || '').trim() === rxName) : -1;
            if (existingIdx >= 0) {
              list[existingIdx] = normalizeRegexDraft({ ...list[existingIdx], ...rawRx, id: list[existingIdx].id }, existingIdx);
            } else {
              list.push(normalizeRegexDraft(rawRx, list.length));
            }
          }
        }
        if (Array.isArray(bundle.tavern_helper_scripts)) {
          const scripts = [...getTavernHelperScripts(draft)];
          for (const rawSc of bundle.tavern_helper_scripts) {
            if (!rawSc || typeof rawSc !== 'object') continue;
            const scName = String(rawSc.name || '').trim();
            const existingIdx = scName ? scripts.findIndex(s => String(s?.name || '').trim() === scName) : -1;
            if (existingIdx >= 0) {
              scripts[existingIdx] = normalizeScriptDraft({ ...scripts[existingIdx], ...rawSc, id: scripts[existingIdx].id }, existingIdx);
            } else {
              scripts.push(normalizeScriptDraft(rawSc, scripts.length));
            }
          }
          setTavernHelperScripts(draft, scripts);
        }
        continue;
      }

      if (hasText && !hasMeta && !String(text || '').trim() && !(tStr === 'description' && change.allowEmpty === true)) throw Error(`${title} 的候选稿为空。`);
      const type = tStr.startsWith('lore:') ? 'lorebook' : tStr.startsWith('alt:') ? 'alt_greeting' : 'field';
      const key = type === 'lorebook' ? draft.lorebook_entries.findIndex(e => e.id === change.entryId)
        : type === 'field' ? tStr : entryIndex(tStr);
      if (type === 'lorebook') {
        if (key < 0 || !draft.lorebook_entries[key]) throw Error(`${title} 已移除。`);
        if (change.local && !draft.lorebook_entries[key].enabled) throw Error(`${title} 已移除或停用。`);
      }
      if ((type === 'alt_greeting' || tStr === 'first_mes') && change.structure !== state.thread.structure) {
        throw Error('开场顺序已变动，请重新核对开场。');
      }
      const field = type + ':' + key;
      if (used.has(field)) throw Error(`${title} 有多个版本，请只勾选一个。`);
      used.add(field);
      const original = readTargetText(draft, type, key);
      const normOrig = original.replace(/\r\n/g, '\n');
      const normBefore = String(before ?? '').replace(/\r\n/g, '\n');
      const exactMatch = original === before;
      const normMatch = !exactMatch && normOrig === normBefore;
      const uniqueRaw = change.partial && before && original.includes(before) && original.indexOf(before) === original.lastIndexOf(before);
      const uniqueNorm = !uniqueRaw && change.partial && normBefore && normOrig.includes(normBefore) && normOrig.indexOf(normBefore) === normOrig.lastIndexOf(normBefore);
      if ((hasText || change.local) && !exactMatch && !normMatch && !uniqueRaw && !uniqueNorm) {
        throw Error(`${title} 原文已经改变，请重新生成或核对该项。`);
      }
      if (type === 'lorebook' && hasMeta && change.metaBefore && typeof change.metaBefore === 'object') {
        const entry = draft.lorebook_entries[key];
        const mKeys = Object.keys(change.metaBefore);
        if (canonicalJson(normalizeLoreMetaCompare(entry, mKeys)) !== canonicalJson(normalizeLoreMetaCompare(change.metaBefore, mKeys))) {
          throw Error(`${title} 的触发配置已改变，请重新生成或核对该项。`);
        }
      }
      if (change.local) {
        const entry = draft.lorebook_entries[key];
        if (entry.constant || !entry.enabled || entry.comment !== title) throw Error('这条旧设置已更改，请重新预览。');
        if (change.local === 'description') {
          draft.description = [draft.description, text].filter(Boolean).join('\n\n');
          entry.enabled = false;
          continue;
        }
        Object.assign(entry, {
          constant:true,keys:[],secondary_keys:[],triggers:[],selective:false,selective_logic:'AND_ANY',
          use_regex:false,vectorized:false,probability:100,use_probability:false,character_filter:null,
          sticky:0,cooldown:0,delay:0,group:'',group_override:false,group_weight:100,use_group_scoring:false,
          delay_until_recursion:false,exclude_recursion:true,prevent_recursion:true
        });
      }
      if (hasText || change.local) {
        const nextVal = change.partial
          ? (uniqueRaw
            ? original.replace(before, () => text)
            : normOrig.replace(normBefore, () => String(text ?? '').replace(/\r\n/g, '\n')))
          : text;
        writeTargetText(draft, type, key, nextVal);
      }
      if (type === 'lorebook' && hasMeta) {
        applyLoreMeta(draft.lorebook_entries[key], change.meta);
      }
    }
    return draft;
  }

  function changeSnapshotEqual(live, snap) {
    if (!live || !snap) return false;
    if (live.text !== snap.text) return false;
    for (const k of ['meta', 'regex', 'depthPrompt', 'script', 'bundle']) {
      if (canonicalJson(live[k]) !== canonicalJson(snap[k])) return false;
    }
    return true;
  }

  async function applyProposals(changes) {
    if (!changes.length) throw Error('请先勾选要采纳的提案。');
    const t = state.thread;
    const revision = state.revision;
    const saved = {card:state.card, changes:structuredClone(changes), validation:state.validation};
    const draft = buildDraft([...changes].sort((a,b) => Number(Boolean(a.local))-Number(Boolean(b.local))));
    const report = await studioRpc('card_studio_skill',{skill_params:{action:'validate', card:draft}});
    if (report.error) throw Error(report.error);
    if (state.thread !== t || revision !== state.revision || changes.some((c,i) => !t.changes.includes(c) || !changeSnapshotEqual(c, saved.changes[i]))) {
      throw Error('工程、原稿或候选稿已改变，请重新审阅。');
    }
    state.card = draft;
    t.changes = t.changes.filter(c => !changes.includes(c));
    state.validation = report;
    state.clicheHits = [];
    state.clicheScannedOnce = false;
    state.clicheUndoStack = [];
    markDirty();
    state.agentUndo = saved;
    renderAll();
    await storeThread(t);
    showNotice(`已采纳 ${changes.length} 项，尚未保存。${report.errors.length ? '请查看左侧校验提示。' : ''}`,'ok');
  }

  function queueMigration(index, destination) {
    const item = state.card.lorebook_entries[index];
    const target = 'lore:' + (index+1);
    const t = state.thread;
    const queued = t.changes.find(c=>c.local && c.entryId === item.id);
    t.changes = t.changes.filter(c => c !== queued);
    t.changes.unshift({target,entryId:item.id,local:destination,title:item.comment,before:item.content,
      text:queued?.edited ? queued.text : item.content, edited:queued?.edited, selected:true,
      reason: destination === 'description' ? '内容追加到主设定，同时停用原条目并保留触发配置。' : '保留词条编号与插入位置，清除关键词、概率、时效、分组及角色限制，关闭递归。'});
    void storeThread(t);
    renderAgent();
    openTool('review');
  }

  function renderMetaSummaryText(meta) {
    if (!meta || typeof meta !== 'object') return '';
    const parts = [];
    if (meta.constant !== undefined) parts.push(meta.constant ? '常驻蓝灯' : '按需绿灯');
    if (meta.enabled === false) parts.push('停用');
    if (Array.isArray(meta.keys) && meta.keys.length) parts.push(`主词: ${meta.keys.join(', ')}`);
    if (Array.isArray(meta.secondary_keys) && meta.secondary_keys.length) parts.push(`次词(${meta.selective_logic || 'AND_ANY'}): ${meta.secondary_keys.join(', ')}`);
    if (meta.position_mode) parts.push(`位置: ${meta.position_mode}`);
    if (meta.sticky) parts.push(`sticky=${meta.sticky}`);
    if (meta.cooldown) parts.push(`cooldown=${meta.cooldown}`);
    if (meta.delay) parts.push(`delay=${meta.delay}`);
    if (meta.group) parts.push(`group=${meta.group}`);
    return parts.join(' · ');
  }

  function appendMetaEditor(box, change, t) {
    const meta = change.meta && typeof change.meta === 'object' ? change.meta : (change.meta = {});
    const isMetaOnly = Boolean(change.hasMetaChange && change.hasTextChange === false);
    if (isMetaOnly) {
      const sumLine = renderMetaSummaryText(meta);
      if (sumLine) box.append(el('div', sumLine, 'cs-meta-summary'));
    }
    const det = el('details', '', 'cs-meta-edit');
    det.append(el('summary', '编辑触发与调度参数（keys / logic / 位置 / 递归）'));
    const body = el('div', '', 'cs-meta-body');

    const keysIn = el('input'); keysIn.type = 'text'; keysIn.value = (meta.keys || []).join(', ');
    keysIn.placeholder = '普通词或 /正则/i，逗号分隔';
    keysIn.oninput = () => { change.edited = true; meta.keys = parseCommaList(keysIn.value); scheduleThreadSave(t); };

    const secIn = el('input'); secIn.type = 'text'; secIn.value = (meta.secondary_keys || []).join(', ');
    secIn.placeholder = '次级过滤词，逗号分隔';
    secIn.oninput = () => {
      change.edited = true;
      meta.secondary_keys = parseCommaList(secIn.value);
      if (meta.secondary_keys.length && meta.selective === undefined) meta.selective = true;
      scheduleThreadSave(t);
    };

    const logicSel = makeSelect(SELECTIVE_LOGICS, meta.selective_logic || 'AND_ANY', v => {
      change.edited = true; meta.selective_logic = v; scheduleThreadSave(t);
    });

    const g1 = el('div', '', 'cs-grid-3');
    g1.append(makeField('主触发词 (keys)', keysIn), makeField('次级词 (secondary_keys)', secIn), makeField('逻辑 (selective_logic)', logicSel));

    const posSel = makeSelect(POSITION_MODES, meta.position_mode || 'after_char', v => {
      change.edited = true; meta.position_mode = v; scheduleThreadSave(t);
    });
    const depthIn = el('input'); depthIn.type = 'number'; depthIn.min = '0'; depthIn.max = '32'; depthIn.value = String(meta.depth ?? 4);
    depthIn.oninput = () => { change.edited = true; meta.depth = Number(depthIn.value) || 0; scheduleThreadSave(t); };
    const roleSel = makeSelect([['system', 'system'], ['user', 'user'], ['assistant', 'assistant']], meta.role || 'system', v => {
      change.edited = true; meta.role = v; scheduleThreadSave(t);
    });
    const orderIn = el('input'); orderIn.type = 'number'; orderIn.value = String(meta.insertion_order ?? 100);
    orderIn.oninput = () => { change.edited = true; meta.insertion_order = Number(orderIn.value) || 0; scheduleThreadSave(t); };
    const g2 = el('div', '', 'cs-grid-4');
    g2.append(makeField('位置', posSel), makeField('深度', depthIn), makeField('角色', roleSel), makeField('顺序', orderIn));

    const stickyIn = el('input'); stickyIn.type = 'number'; stickyIn.min = '0'; stickyIn.value = String(meta.sticky ?? 0);
    stickyIn.oninput = () => { change.edited = true; meta.sticky = Number(stickyIn.value) || 0; scheduleThreadSave(t); };
    const coolIn = el('input'); coolIn.type = 'number'; coolIn.min = '0'; coolIn.value = String(meta.cooldown ?? 0);
    coolIn.oninput = () => { change.edited = true; meta.cooldown = Number(coolIn.value) || 0; scheduleThreadSave(t); };
    const delayIn = el('input'); delayIn.type = 'number'; delayIn.min = '0'; delayIn.value = String(meta.delay ?? 0);
    delayIn.oninput = () => { change.edited = true; meta.delay = Number(delayIn.value) || 0; scheduleThreadSave(t); };
    const groupIn = el('input'); groupIn.type = 'text'; groupIn.value = meta.group || '';
    groupIn.oninput = () => { change.edited = true; meta.group = groupIn.value.trim(); scheduleThreadSave(t); };
    const g3 = el('div', '', 'cs-grid-4');
    g3.append(makeField('Sticky', stickyIn), makeField('Cooldown', coolIn), makeField('Delay', delayIn), makeField('Group', groupIn));

    const checks = el('div', '', 'cs-row');
    checks.append(
      makeCheck('常驻蓝灯 (constant)', Boolean(meta.constant), v => { change.edited = true; meta.constant = v; scheduleThreadSave(t); })[0],
      makeCheck('启用', meta.enabled !== false, v => { change.edited = true; meta.enabled = v; scheduleThreadSave(t); })[0],
      makeCheck('防递归拉起 (prevent)', meta.prevent_recursion !== false, v => { change.edited = true; meta.prevent_recursion = v; scheduleThreadSave(t); })[0],
      makeCheck('禁被递归 (exclude)', meta.exclude_recursion !== false, v => { change.edited = true; meta.exclude_recursion = v; scheduleThreadSave(t); })[0],
      makeCheck('组合过滤 (selective)', Boolean(meta.selective), v => { change.edited = true; meta.selective = v; scheduleThreadSave(t); })[0],
      makeCheck('全词匹配', Boolean(meta.match_whole_words), v => { change.edited = true; meta.match_whole_words = v; scheduleThreadSave(t); })[0]
    );

    const simJump = makeBtn('送入模拟器测试', () => {
      const baseEntry = change.target.startsWith('lore:')
        ? state.card.lorebook_entries.find(e => e.id === change.entryId)
        : null;
      const previewEntry = newLoreEntry(
        state.card.lorebook_entries,
        change.title || baseEntry?.comment || '草案词条',
        change.hasTextChange === false && baseEntry ? baseEntry.content : (change.text || baseEntry?.content || ''),
        { ...(baseEntry || {}), ...meta }
      );
      if (baseEntry) previewEntry.id = baseEntry.id;
      state.simResult = null;
      state.simDraftPreview = { entry: previewEntry, replaceId: baseEntry ? baseEntry.id : null, label: change.title || previewEntry.comment };
      if (!state.simMessagesText.trim() && Array.isArray(previewEntry.keys) && previewEntry.keys.length) {
        const sampleKey = previewEntry.keys.find(k => k && !String(k).startsWith('/')) || '';
        if (sampleKey) state.simMessagesText = sampleKey;
      }
      openTool('lorebook');
      setTimeout(() => document.getElementById('cs-simulator-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 40);
    }, 'cs-btn cs-btn-sm');

    body.append(g1, g2, g3, checks, simJump);
    det.append(body);
    box.append(det);
  }

  function appendStructuredEditor(box, change, t, syncTextArea) {
    const target = String(change.target || '');
    if (change.meta || change.hasMetaChange || target === 'add_green' || target === 'add_blue' || target === 'add_lore') {
      if (target !== 'add_blue' || change.meta) appendMetaEditor(box, change, t);
      return;
    }
    if (target === 'depth_prompt') {
      const dp = change.depthPrompt && typeof change.depthPrompt === 'object'
        ? change.depthPrompt : (change.depthPrompt = { prompt: change.text || '', depth: 4, role: 'system' });
      const det = el('details', '', 'cs-meta-edit');
      det.append(el('summary', `编辑深度提示参数（depth=${dp.depth ?? 4} · role=${dp.role || 'system'}）`));
      const body = el('div', '', 'cs-meta-body');
      const dIn = el('input'); dIn.type = 'number'; dIn.min = '0'; dIn.max = '32'; dIn.value = String(dp.depth ?? 4);
      dIn.oninput = () => { change.edited = true; dp.depth = Number(dIn.value) || 0; scheduleThreadSave(t); };
      const rSel = makeSelect([['system', 'system'], ['user', 'user'], ['assistant', 'assistant']], dp.role || 'system', v => {
        change.edited = true; dp.role = v; scheduleThreadSave(t);
      });
      const g = el('div', '', 'cs-grid-2');
      g.append(makeField('插入深度 (depth)', dIn), makeField('角色 (role)', rSel));
      body.append(g);
      det.append(body);
      box.append(det);
      return;
    }
    if (target === 'add_regex' || target.startsWith('regex:')) {
      const rx = change.regex && typeof change.regex === 'object'
        ? change.regex : (change.regex = normalizeRegexDraft({ scriptName: change.title }));
      const sum = `${rx.scriptName || change.title} · find: ${rx.findRegex || '(空)'}`;
      box.append(el('div', sum, 'cs-meta-summary'));
      const det = el('details', '', 'cs-meta-edit');
      det.append(el('summary', '编辑正则配置（scriptName / findRegex / replaceString / placement）'));
      const body = el('div', '', 'cs-meta-body');
      const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = rx.scriptName || '';
      nameIn.oninput = () => { change.edited = true; rx.scriptName = nameIn.value; scheduleThreadSave(t); };
      const placeIn = el('input'); placeIn.type = 'text'; placeIn.value = (Array.isArray(rx.placement) ? rx.placement : [2]).join(', ');
      placeIn.oninput = () => { change.edited = true; rx.placement = parsePlacementList(placeIn.value); scheduleThreadSave(t); };
      const findIn = el('input'); findIn.type = 'text'; findIn.value = rx.findRegex || '';
      findIn.oninput = () => { change.edited = true; rx.findRegex = findIn.value; scheduleThreadSave(t); };
      const repIn = el('textarea'); repIn.rows = 4; repIn.className = 'cs-mono'; repIn.value = rx.replaceString || '';
      repIn.oninput = () => { change.edited = true; rx.replaceString = repIn.value; change.text = repIn.value; if (syncTextArea) syncTextArea(repIn.value); scheduleThreadSave(t); };
      const g = el('div', '', 'cs-grid-2');
      g.append(makeField('脚本名 (scriptName)', nameIn), makeField('作用位置 (placement)', placeIn));
      const checks = el('div', '', 'cs-row');
      checks.append(
        makeCheck('停用 (disabled)', Boolean(rx.disabled), v => { change.edited = true; rx.disabled = v; scheduleThreadSave(t); })[0],
        makeCheck('仅前端渲染 (markdownOnly)', rx.markdownOnly !== false, v => { change.edited = true; rx.markdownOnly = v; scheduleThreadSave(t); })[0],
        makeCheck('仅提示词 (promptOnly)', Boolean(rx.promptOnly), v => { change.edited = true; rx.promptOnly = v; scheduleThreadSave(t); })[0],
        makeCheck('编辑时运行 (runOnEdit)', rx.runOnEdit !== false, v => { change.edited = true; rx.runOnEdit = v; scheduleThreadSave(t); })[0]
      );
      body.append(g, makeField('匹配正则 (findRegex)', findIn), makeField('替换模板 (replaceString)', repIn), checks);
      det.append(body);
      box.append(det);
      return;
    }
    if (target === 'add_script' || target.startsWith('script:')) {
      const sc = change.script && typeof change.script === 'object'
        ? change.script : (change.script = normalizeScriptDraft({ name: change.title, content: change.text }));
      box.append(el('div', `${sc.name || change.title} · ${sc.enabled === false ? '停用' : '启用'} · ${(sc.content || '').length} 字符`, 'cs-meta-summary'));
      const det = el('details', '', 'cs-meta-edit');
      det.append(el('summary', '编辑酒馆助手脚本配置（name / info / content）'));
      const body = el('div', '', 'cs-meta-body');
      const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = sc.name || '';
      nameIn.oninput = () => { change.edited = true; sc.name = nameIn.value; scheduleThreadSave(t); };
      const infoIn = el('input'); infoIn.type = 'text'; infoIn.value = sc.info || '';
      infoIn.oninput = () => { change.edited = true; sc.info = infoIn.value; scheduleThreadSave(t); };
      const enChk = makeCheck('启用脚本', sc.enabled !== false, v => { change.edited = true; sc.enabled = v; scheduleThreadSave(t); })[0];
      const codeIn = el('textarea'); codeIn.rows = 7; codeIn.className = 'cs-mono'; codeIn.value = sc.content || '';
      codeIn.oninput = () => { change.edited = true; sc.content = codeIn.value; change.text = codeIn.value; if (syncTextArea) syncTextArea(codeIn.value); scheduleThreadSave(t); };
      const g = el('div', '', 'cs-grid-2');
      g.append(makeField('脚本名 (name)', nameIn), makeField('说明 (info)', infoIn));
      body.append(g, enChk, makeField('脚本正文 (content)', codeIn));
      det.append(body);
      box.append(det);
      return;
    }
    if (target === 'mvu_bundle') {
      const b = change.bundle && typeof change.bundle === 'object' ? change.bundle : {};
      const counts = [];
      if (Array.isArray(b.lore_entries) && b.lore_entries.length) counts.push(`${b.lore_entries.length} 条词条`);
      if (b.depth_prompt) counts.push('深度提示');
      if (Array.isArray(b.regex_scripts) && b.regex_scripts.length) counts.push(`${b.regex_scripts.length} 条正则`);
      if (Array.isArray(b.tavern_helper_scripts) && b.tavern_helper_scripts.length) counts.push(`${b.tavern_helper_scripts.length} 个脚本`);
      box.append(el('div', counts.length ? `包含：${counts.join(' · ')}（一键采纳 / 一键撤销）` : '空套件', 'cs-meta-summary'));
      const det = el('details', '', 'cs-meta-edit');
      det.append(el('summary', '查看套件内容预览（JSON 与组件清单）'));
      const body = el('div', '', 'cs-meta-body');
      if (Array.isArray(b.lore_entries) && b.lore_entries.length) {
        const ul = el('div', '', 'cs-meta-list');
        for (const item of b.lore_entries) {
          ul.append(el('div', `[词条] ${item.comment || '未命名'} · ${item.constant ? '蓝灯' : isMvuEntry(item) ? 'MVU 初始化' : '绿灯'} · ${(item.content || '').length} 字`, 'cs-card-sub'));
        }
        body.append(ul);
      }
      if (b.depth_prompt) {
        body.append(el('div', `[深度提示] depth=${b.depth_prompt.depth ?? 4} · role=${b.depth_prompt.role || 'system'}`, 'cs-card-sub'));
      }
      if (Array.isArray(b.regex_scripts) && b.regex_scripts.length) {
        for (const rx of b.regex_scripts) {
          body.append(el('div', `[正则] ${rx.scriptName || '未命名'} · ${rx.findRegex || ''}`, 'cs-card-sub'));
        }
      }
      if (Array.isArray(b.tavern_helper_scripts) && b.tavern_helper_scripts.length) {
        for (const sc of b.tavern_helper_scripts) {
          body.append(el('div', `[脚本] ${sc.name || '未命名'} · ${(sc.content || '').length} 字符`, 'cs-card-sub'));
        }
      }
      body.append(el('pre', JSON.stringify(b, null, 2), 'cs-vars-pre'));
      det.append(body);
      box.append(det);
    }
  }

  function renderReview(panel) {
    const t = state.thread;
    if (!t) return renderEmptyPrompt(panel);
    const card = state.card;
    const changes = t.changes;
    const top = el('div','','cs-review-head');
    top.append(el('strong',changes.length ? `待审修改 · ${changes.length}` : '当前原稿','cs-chat-title'));
    if (state.agentUndo) top.append(makeBtn('撤销采纳',async () => {
      const snapshot = state.agentUndo;
      state.card = snapshot.card;
      state.validation = snapshot.validation;
      t.changes.unshift(...snapshot.changes);
      markDirty();
      renderAll();
      await storeThread(t);
    },'cs-btn cs-btn-sm'));
    panel.append(top);
    if (changes.length) {
      const actions = el('div','','cs-row cs-batch');
      actions.append(makeBtn('采纳勾选',()=>applyProposals(changes.filter(c=>c.selected)),'cs-btn cs-btn-primary cs-btn-sm'),
        makeBtn(changes.every(c=>c.selected) ? '取消全选' : '全选',()=>{
          const selected = !changes.every(c=>c.selected);
          changes.forEach(c=>{c.selected=selected;});
          scheduleThreadSave(t);
          renderActivePanel();
        },'cs-btn cs-btn-sm'),el('span','采纳后可撤销，保存后才写入文件','cs-card-sub'));
      panel.append(actions);
    }
    for (const change of changes) {
      const box = el('section','','cs-change');
      const row = el('div','','cs-review-head');
      const [label] = makeCheck(change.title,change.selected,value => {
        change.selected = value;
        scheduleThreadSave(t);
      });
      const discard = makeBtn('忽略',()=> {
        t.changes.splice(t.changes.indexOf(change),1);
        scheduleThreadSave(t);
        renderAll();
      },'cs-btn cs-btn-sm cs-ghost');
      const [badgeText, badgeCls] = proposalBadgeInfo(change);
      const headRight = el('div', '', 'cs-row');
      if (badgeText) headRight.append(el('span', badgeText, `cs-badge ${badgeCls}`));
      headRight.append(discard);
      row.append(label, headRight);
      const action = change.local === 'description' ? '追加至主设定'
        : change.local === 'blue' || change.target === 'add_blue' ? '常驻蓝灯'
        : change.target === 'add_green' ? '按需绿灯'
        : change.target === 'add_greeting' ? '新增开场'
        : change.target === 'depth_prompt' ? '深度提示词'
        : change.target === 'mvu_bundle' ? '套件说明'
        : '修改后';
      box.append(row,el('p',change.reason || '','cs-card-sub'));
      if (change.scope && change.scope !== currentScope(t)) {
        box.append(el('p','此提案来自另一组开场或素材。','cs-badge cs-badge-amber'));
      }
      if (change.before && !(change.hasMetaChange && change.hasTextChange === false)) {
        const old = el('details','','cs-old');
        old.open = change.before.length < 480;
        old.append(el('summary',`${change.local ? '原按需词条' : '原文'} · ${change.before.length} 字`),el('div',change.before));
        box.append(old);
      }
      const structured = isStructuredProposal(change);
      const metaOnly = Boolean(change.target.startsWith('lore:') && change.hasMetaChange && change.hasTextChange === false);
      const isBundle = change.target === 'mvu_bundle';
      const isRegexOrScript = change.target === 'add_regex' || change.target.startsWith('regex:') || change.target === 'add_script' || change.target.startsWith('script:');
      const meter = el('small','','cs-card-sub');
      const update = () => {
        if (metaOnly || isBundle || isRegexOrScript) {
          meter.textContent = metaOnly ? '仅修改触发配置' : isBundle ? '原子套件变更' : '结构化脚本变更';
          return;
        }
        const delta = estimateTokensLocal(change.text) - (change.local ? 0 : estimateTokensLocal(change.before));
        meter.textContent = `约 ${delta>=0 ? '+' : ''}${delta} tok${change.local ? ' 常驻' : ''}`;
      };
      let edit = null;
      if (!metaOnly && !isBundle && !isRegexOrScript) {
        edit = el('textarea');
        edit.rows = Math.max(3, Math.min(12,Math.ceil(String(change.text || '').length/31)));
        edit.value = change.text || '';
        edit.oninput = () => {
          change.edited = true;
          change.text = edit.value;
          if (change.target === 'depth_prompt' && change.depthPrompt) change.depthPrompt.prompt = edit.value;
          update();
          scheduleThreadSave(t);
        };
        box.append(makeField(action,edit));
      }
      if (structured) {
        appendStructuredEditor(box, change, t, edit ? val => { edit.value = val; update(); } : null);
      }
      update();
      const bottom = el('div','','cs-review-head');
      bottom.append(meter,makeBtn('采纳此项',()=>applyProposals([change]),'cs-btn cs-btn-sm'));
      box.append(bottom);
      panel.append(box);
    }
    const scene = t.chat.findLast(msg=>msg.mode === 'play' && msg.role === 'assistant' && msg.scope === currentScope(t));
    if (scene) {
      const play = el('article','','cs-card cs-performance');
      play.append(el('strong','本轮试演'),el('p',scene.content,'cs-msg-text'));
      renderPlayExtras(play, scene);
      play.append(el('span','仅在本工程的试演对话中保留','cs-card-sub'));
      panel.append(play);
    }
    const entries = card.lorebook_entries;
    const blue = entries.filter(e => e.constant && e.enabled !== false);
    const green = entries.filter(e => !e.constant && e.enabled !== false);
    const mvuInit = entries.filter(e => e.enabled === false && isMvuEntry(e));
    const overview = el('div','','cs-original');
    const intro = el('div','','cs-row');
    if (state.avatarPreview) {
      const img = el('img');
      img.src = state.avatarPreview;
      img.alt = '';
      intro.append(img);
    }
    const title = el('div');
    const countParts = [`${blue.length} 条常驻`];
    if (green.length) countParts.push(`${green.length} 条按需绿灯`);
    if (mvuInit.length) countParts.push(`${mvuInit.length} 条 MVU 初始化`);
    if (card.kind !== 'worldbook') countParts.push(`${1 + card.alternate_greetings.length} 个开场`);
    title.append(el('strong',card.name),el('div',countParts.join(' · '),'cs-card-sub'));
    intro.append(title);
    overview.append(intro);
    const section = (label,text,expanded=false) => {
      const detail = el('details','','cs-preview');
      detail.open = expanded && !changes.length && !scene;
      detail.append(el('summary',label),el('div',text || '尚未填写','cs-preview-copy'));
      overview.append(detail);
    };
    if (card.kind !== 'worldbook') {
      const descPreview = String(card.description || '').trim()
        ? card.description
        : entries.length > 0 ? '全世界书驱动架构（主设定已模块化放入世界书）' : '';
      section('主设定', descPreview, true);
      if (card.personality) section('性格',card.personality);
      if (card.scenario) section('背景与关系',card.scenario);
      const greet = t.greeting === 'first_mes';
      section(greet ? '主开场' : `差分开场 ${entryIndex(t.greeting)+1}`,greet ? card.first_mes : card.alternate_greetings[entryIndex(t.greeting)]);
      if (card.mes_example) section('对白样例',card.mes_example);
    }
    for (const e of blue) section(e.comment,e.content);
    if (green.length) {
      overview.append(el('h4','按需绿灯词条'),el('p','按关键词按需触发，默认保留；如需改为常驻或并入主设定可逐条预览。','cs-card-sub'));
      entries.forEach((entry,i) => {
        if (entry.constant || entry.enabled === false) return;
        section(entry.comment,entry.content);
        const row = el('div','','cs-row');
        row.append(makeBtn('预览转常驻',()=>queueMigration(i,'blue'),'cs-btn cs-btn-sm'));
        if (card.kind !== 'worldbook') row.append(makeBtn('预览并入主设定',()=>queueMigration(i,'description'),'cs-btn cs-btn-sm'));
        overview.append(row);
      });
    }
    panel.append(overview);
  }

  function renderPersonaTab(panel) {
    if (!state.card) {
      renderEmptyPrompt(panel);
      return;
    }
    const c = state.card;

    // Hero Card: Cover + Core Metadata
    const heroCard = el('div', '', 'cs-card');
    const heroGrid = el('div', '', 'cs-persona-hero');

    const coverCol = el('div', '', 'cs-side-block');
    const frame = el('div', '', 'cs-cover-frame');
    if (state.avatarPreview) {
      const img = el('img');
      img.src = state.avatarPreview;
      img.alt = c.name || '封面预览';
      frame.append(img);
    } else {
      frame.append(el('span', '暂无封面\n打包时自动生成几何封面或点击下方上传'));
    }

    const covIn = el('input');
    covIn.type = 'file';
    covIn.accept = 'image/png,image/jpeg,image/webp';
    covIn.hidden = true;
    covIn.onchange = async () => {
      const f = covIn.files?.[0];
      covIn.value = '';
      if (!f) return;
      try {
        const staged = await uploadFileChunked(f);
        state.pendingAvatarPath = staged;
        await saveCurrentProject(true);
        renderAll();
        showNotice('封面图已更新并无损写入工程 assets/avatar.png。', 'ok');
      } catch (err) {
        showNotice(`更换封面失败：${err.message}`, 'error');
      }
    };
    const changeCovBtn = makeBtn('更换封面图', () => covIn.click(), 'cs-btn cs-btn-sm');
    changeCovBtn.style.width = '100%';
    coverCol.append(frame, covIn, changeCovBtn);
    if (state.charxAssetCount > 0) {
      coverCol.append(el('span', `无损保留 ${state.charxAssetCount} 项 CHARX 资产`, 'cs-badge cs-badge-blue'));
    }

    const metaCol = el('div', '', 'cs-side-block');
    const g3 = el('div', '', 'cs-grid-3');
    const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = c.name || '';
    nameIn.oninput = () => { c.name = nameIn.value; markDirty(); };
    const creatorIn = el('input'); creatorIn.type = 'text'; creatorIn.value = c.creator || '';
    creatorIn.oninput = () => { c.creator = creatorIn.value; markDirty(); };
    const verIn = el('input'); verIn.type = 'text'; verIn.value = c.character_version || '1.0.0';
    verIn.oninput = () => { c.character_version = verIn.value; markDirty(); };
    g3.append(
      makeField('角色名称 (name)', nameIn),
      makeField('作者署名 (creator)', creatorIn),
      makeField('卡片版本 (version)', verIn)
    );

    const tagsIn = el('input'); tagsIn.type = 'text'; tagsIn.value = (c.tags || []).join(', ');
    tagsIn.oninput = () => { c.tags = parseCommaList(tagsIn.value); markDirty(); };

    const dpObj = c.depth_prompt && typeof c.depth_prompt === 'object'
      ? c.depth_prompt
      : (c.depth_prompt = { prompt: '', depth: 4, role: 'system' });
    const dpIn = el('textarea'); dpIn.rows = 2; dpIn.value = dpObj.prompt || '';
    dpIn.oninput = () => { dpObj.prompt = dpIn.value; markDirty(); };

    const dpMetaGrid = el('div', '', 'cs-grid-2');
    const dpDepthIn = el('input'); dpDepthIn.type = 'number'; dpDepthIn.min = '0'; dpDepthIn.max = '32';
    dpDepthIn.value = String(dpObj.depth ?? 4);
    dpDepthIn.oninput = () => { dpObj.depth = Number(dpDepthIn.value) || 0; markDirty(); };
    const dpRoleSel = el('select');
    for (const r of ['system', 'user', 'assistant']) {
      const o = el('option', r); o.value = r; dpRoleSel.append(o);
    }
    dpRoleSel.value = dpObj.role || 'system';
    dpRoleSel.onchange = () => { dpObj.role = dpRoleSel.value; markDirty(); };
    dpMetaGrid.append(makeField('深度指令插入深度 (depth)', dpDepthIn), makeField('深度指令角色 (role)', dpRoleSel));

    metaCol.append(g3, makeField('标签 (tags，逗号分隔)', tagsIn), makeField('防抢戏深度提示词 (depth_prompt · 紧贴最新对话层)', dpIn), dpMetaGrid);
    heroGrid.append(coverCol, metaCol);
    heroCard.append(heroGrid);
    panel.append(heroCard);

    // Description & Scenario Card
    const descCard = el('div', '', 'cs-card');
    const descHint = el('span', `${estimateTokensLocal(c.description)} tokens`, 'cs-field-hint');
    const descArea = el('textarea');
    descArea.rows = 13;
    descArea.value = c.description || '';
    descArea.oninput = () => {
      c.description = descArea.value;
      descHint.textContent = `${estimateTokensLocal(c.description)} tokens`;
      markDirty();
    };
    const descField = el('div', '', 'cs-field');
    const descLbl = el('div', '', 'cs-field-label');
    descLbl.append(el('span', '角色核心设定 (description.md · 推荐 <info><character> YAML 结构化档案，全卡常驻建议 2w tok 以内不设限)'), descHint);
    descField.append(descLbl, descArea);

    const subGrid = el('div', '', 'cs-grid-2');
    subGrid.style.marginTop = '12px';
    const scenArea = el('textarea'); scenArea.rows = 4; scenArea.value = c.scenario || '';
    scenArea.oninput = () => { c.scenario = scenArea.value; markDirty(); };
    const exArea = el('textarea'); exArea.rows = 4; exArea.value = c.mes_example || '';
    exArea.oninput = () => { c.mes_example = exArea.value; markDirty(); };
    subGrid.append(
      makeField('舞台情境 (scenario.md)', scenArea),
      makeField('对话语感样本 (mes_example.md · 每段以 <START> 开头)', exArea)
    );
    descCard.append(descField, subGrid);
    for (const [key,label] of [['personality','性格'],['creator_notes','作者备注'],['system_prompt','角色提示'],['post_history_instructions','历史后置指令']]) {
      const area = el('textarea');
      area.value = c[key] || '';
      area.rows = 3;
      area.oninput = () => { c[key] = area.value; markDirty(); };
      descCard.append(makeField(label,area));
    }
    panel.append(descCard);

    // Multi-Greeting Editor Card
    const greetCard = el('div', '', 'cs-card');
    const alts = Array.isArray(c.alternate_greetings) ? c.alternate_greetings : (c.alternate_greetings = []);
    if (state.selectedGreetingIdx > alts.length) state.selectedGreetingIdx = 0;

    const gHead = el('div', '', 'cs-card-head');
    gHead.append(
      el('h3', `多开场白工作台（共 ${1 + alts.length} 段）`, 'cs-card-title'),
      makeBtn('+ 新增差分开场白', () => {
        alts.push('');
        state.selectedGreetingIdx = alts.length;
        markDirty();
        renderActivePanel();
      }, 'cs-btn cs-btn-sm cs-btn-primary')
    );
    greetCard.append(gHead);

    const pillBar = el('div', '', 'cs-row');
    pillBar.style.marginBottom = '10px';
    const totalGreets = 1 + alts.length;
    for (let i = 0; i < totalGreets; i++) {
      const chipRoute = i ? 'alt:' + i : 'first_mes';
      const label = i === 0 ? '主开场白 #1' : `差分开场白 #${i}`;
      const isMat = state.thread?.greeting === chipRoute;
      const chip = el('button', label, 'cs-tag-chip' + (state.selectedGreetingIdx === i ? ' is-selected' : '') + (isMat ? ' is-current-material' : ''));
      chip.type = 'button';
      if (isMat) chip.title = '当前 Agent 素材';
      chip.onclick = () => {
        state.selectedGreetingIdx = i;
        renderActivePanel();
      };
      pillBar.append(chip);
    }
    greetCard.append(pillBar);

    const curText = state.selectedGreetingIdx === 0 ? (c.first_mes || '') : (alts[state.selectedGreetingIdx - 1] || '');
    const routeId = state.selectedGreetingIdx ? 'alt:' + state.selectedGreetingIdx : 'first_mes';
    const curMatLabel = state.thread.greeting === 'first_mes' ? '主开场白 #1' : '差分开场白 #' + (entryIndex(state.thread.greeting) + 1);
    const useOpening = makeBtn('用作当前开场', async () => {
      state.thread.greeting = routeId;
      await storeThread();
      renderAgent();
      renderActivePanel();
    }, 'cs-btn cs-btn-sm');
    pillBar.append(el('span', '当前素材 · ' + curMatLabel, 'cs-badge cs-badge-blue'));
    if (state.thread.greeting !== routeId) pillBar.append(useOpening);
    const gTokSpan = el('span', `${curText.length} 字 · 约 ${estimateTokensLocal(curText)} tokens`, 'cs-field-hint');
    const gArea = el('textarea');
    gArea.rows = 11;
    gArea.value = curText;
    gArea.placeholder = '编写具有五感场景、进行时具体动作与开放式互动结尾钩子的开场白（严禁替 {{user}} 说话或做决定）…';
    gArea.oninput = () => {
      if (state.selectedGreetingIdx === 0) c.first_mes = gArea.value;
      else alts[state.selectedGreetingIdx - 1] = gArea.value;
      gTokSpan.textContent = `${gArea.value.length} 字 · 约 ${estimateTokensLocal(gArea.value)} tokens`;
      markDirty();
    };

    const gField = el('div', '', 'cs-field');
    const gLbl = el('div', '', 'cs-field-label');
    gLbl.append(
      el('span', state.selectedGreetingIdx === 0 ? '主开场白 (greetings/00_first_mes.md)' : `差分开场白 #${state.selectedGreetingIdx}`),
      gTokSpan
    );
    gField.append(gLbl, gArea);
    greetCard.append(gField);

    if (state.selectedGreetingIdx > 0) {
      const gAct = el('div', '', 'cs-row');
      gAct.style.marginTop = '8px';
      gAct.append(
        makeBtn('与主开场白互换', () => {
          const idx = state.selectedGreetingIdx - 1;
          const prevMain = c.first_mes || '';
          c.first_mes = alts[idx] || '';
          alts[idx] = prevMain;
          const t = state.thread;
          const alt = 'alt:' + (idx+1);
          t.greeting = t.greeting === 'first_mes' ? alt : t.greeting === alt ? 'first_mes' : t.greeting;
          if (t.routePresets && typeof t.routePresets === 'object') {
            const hasFirst = Object.prototype.hasOwnProperty.call(t.routePresets, 'first_mes');
            const hasAlt = Object.prototype.hasOwnProperty.call(t.routePresets, alt);
            const firstPreset = t.routePresets.first_mes;
            const altPreset = t.routePresets[alt];
            if (hasAlt) t.routePresets.first_mes = altPreset;
            else delete t.routePresets.first_mes;
            if (hasFirst) t.routePresets[alt] = firstPreset;
            else delete t.routePresets[alt];
          }
          t.structure++;
          void storeThread();
          renderAgent();
          state.selectedGreetingIdx = 0;
          markDirty();
          renderActivePanel();
        }, 'cs-btn cs-btn-sm'),
        makeBtn('删除此差分开场白', () => {
          const t = state.thread;
          const delIdx = state.selectedGreetingIdx;
          const current = t.greeting === 'first_mes' ? 0 : entryIndex(t.greeting) + 1;
          if (current === delIdx) t.greeting = 'first_mes';
          if (current > delIdx) t.greeting = 'alt:' + (current - 1);
          if (t.routePresets && typeof t.routePresets === 'object') {
            const nextPresets = {};
            for (const [key, val] of Object.entries(t.routePresets)) {
              if (key === 'first_mes') {
                nextPresets.first_mes = val;
              } else if (key.startsWith('alt:')) {
                const k = entryIndex(key) + 1;
                if (k === delIdx) continue;
                nextPresets[k > delIdx ? 'alt:' + (k - 1) : key] = val;
              } else {
                nextPresets[key] = val;
              }
            }
            t.routePresets = nextPresets;
          }
          t.structure++;
          void storeThread();
          alts.splice(delIdx - 1, 1);
          renderAgent();
          state.selectedGreetingIdx = Math.max(0, delIdx - 1);
          markDirty();
          renderActivePanel();
        }, 'cs-btn cs-btn-sm cs-btn-danger')
      );
      greetCard.append(gAct);
    }
    panel.append(greetCard);
  }

  // =========================================================================
  // TAB 3: 世界书与触发模拟 (Visual Lorebook + External Merge + Sandbox)
  // =========================================================================
  function openExternalWorldbookMergeModal() {
    const wbFileIn = el('input');
    wbFileIn.type = 'file';
    wbFileIn.accept = '.json';
    wbFileIn.hidden = true;
    document.body.append(wbFileIn);
    wbFileIn.onchange = async () => {
      const f = wbFileIn.files?.[0];
      wbFileIn.remove();
      if (!f) return;
      try {
        const text = await f.text();
        const wbData = JSON.parse(text.replace(/^\uFEFF/, ''));
        const preview = await callSkill('merge_worldbook', {
          worldbook_data: wbData,
          preview_only: true
        });
        const entries = Array.isArray(preview.entries) ? preview.entries : [];
        if (!entries.length) {
          showNotice('该 JSON 文件中未识别出有效的世界书条目。', 'error');
          return;
        }
        const selected = new Set(entries.map((_, idx) => idx));
        openModal(`导入外部世界书合并 · ${f.name} (共 ${entries.length} 条)`, body => {
          body.append(el('p', '勾选需要并入当前角色卡的世界书条目（自动去重并无损保留 sticky / cooldown / group 等高级调度属性）：', 'cs-card-sub'));
          const listWrap = el('div', '', 'cs-lore-list');
          listWrap.style.maxHeight = '400px';
          entries.forEach((ent, idx) => {
            const row = el('div', '', 'cs-lore-item');
            const top = el('div', '', 'cs-row');
            top.style.justifyContent = 'space-between';
            const [chk] = makeCheck(ent.comment || `条目 #${idx + 1}`, true, v => {
              if (v) selected.add(idx);
              else selected.delete(idx);
            });
            const badge = el('span', ent.constant ? '常驻蓝灯' : '按需绿灯', ent.constant ? 'cs-badge cs-badge-blue' : 'cs-badge cs-badge-green');
            top.append(chk, badge);
            const keysStr = Array.isArray(ent.keys) && ent.keys.length ? `触发词：${ent.keys.slice(0, 6).join(', ')}` : '无触发词';
            row.append(top, el('div', `${keysStr} · ${estimateTokensLocal(ent.content)} tok`, 'cs-card-sub'));
            listWrap.append(row);
          });
          body.append(listWrap);
        }, (foot, close) => {
          foot.append(
            makeBtn('取消', close),
            makeBtn('合并已勾选词条', async () => {
              if (!selected.size) throw Error('请至少勾选一条世界书');
              const merged = await callSkill('merge_worldbook', {
                card: state.card,
                worldbook_data: wbData,
                selected_indices: [...selected]
              });
              state.card = merged.card;
              state.validation = merged.validation || state.validation;
              markDirty();
              close();
              renderTabs();
              renderActivePanel();
              showNotice(`成功合并 ${merged.added_count} 条世界书词条（当前共 ${merged.total_entries} 条）。`, 'ok');
            }, 'cs-btn cs-btn-primary')
          );
        });
      } catch (err) {
        showNotice(`解析外部世界书失败：${err.message}`, 'error');
      }
    };
    wbFileIn.click();
  }

  function renderSimBadgeText(item) {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return String(item ?? '');
    const title = item.comment || item.title || item.entry_comment || item.name || '词条';
    const parts = [];
    if (item.hop !== undefined) parts.push(`第 ${item.hop} 跳`);
    if (item.group) parts.push(`组:${item.group}`);
    if (item.winner) parts.push(`胜出:${item.winner}`);
    if (item.delay !== undefined) parts.push(`delay=${item.delay}`);
    if (Array.isArray(item.matched_keys) && item.matched_keys.length) parts.push(`词:${item.matched_keys.slice(0, 3).join(',')}`);
    if (item.message) parts.push(`句:${String(item.message).slice(0, 14)}`);
    if (item.tokens !== undefined) parts.push(`${item.tokens} tok`);
    return parts.length ? `${title} (${parts.join(' · ')})` : title;
  }

  function renderRegexAndScriptsPanel(panel) {
    const card = state.card;
    if (!card || card.kind === 'worldbook') return;
    const rxList = Array.isArray(card.regex_scripts) ? card.regex_scripts : (card.regex_scripts = []);
    const thInfo = getTavernHelperContainer(card);
    const scList = [...thInfo.scripts];
    const shapeLabel = thInfo.shape === 'tuples' ? 'tuple-list 无损' : thInfo.shape === 'dict' ? 'dict 无损' : '新建 dict';

    const det = el('details', '', 'cs-card cs-ext-panel');
    det.open = Boolean(state.extDrawerOpen);
    det.ontoggle = () => { state.extDrawerOpen = det.open; };
    const summary = el('summary', '', 'cs-ext-summary');
    summary.append(
      el('strong', '正则美化与酒馆助手脚本（状态栏 / MVU）'),
      el('span', `正则 ${rxList.length} · 脚本 ${scList.length} · ${shapeLabel}`, 'cs-badge')
    );
    det.append(summary);

    const inner = el('div', '', 'cs-ext-body');

    // Regex scripts section
    const rxHead = el('div', '', 'cs-card-head');
    rxHead.append(
      el('h4', `局部正则脚本 (${rxList.length})`, 'cs-card-title'),
      makeBtn('+ 新增正则', () => {
        rxList.push(normalizeRegexDraft({ scriptName: `局部正则 ${rxList.length + 1}` }, rxList.length));
        state.extDrawerOpen = true;
        markDirty();
        renderActivePanel();
      }, 'cs-btn cs-btn-sm')
    );
    inner.append(rxHead);

    if (!rxList.length) {
      inner.append(el('p', '暂无局部正则脚本。可用于美化状态栏、隐藏 <UpdateVariable> 块或格式化标签。', 'cs-card-sub'));
    } else {
      rxList.forEach((rx, idx) => {
        const box = el('div', '', 'cs-ext-item');
        const top = el('div', '', 'cs-card-head');
        const [enWrap] = makeCheck(rx.scriptName || `局部正则 ${idx + 1}`, !rx.disabled, v => {
          rx.disabled = !v;
          markDirty();
        });
        top.append(enWrap, makeBtn('删除', () => {
          rxList.splice(idx, 1);
          state.extDrawerOpen = true;
          markDirty();
          renderActivePanel();
        }, 'cs-btn cs-btn-sm cs-btn-danger'));
        const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = rx.scriptName || '';
        nameIn.oninput = () => { rx.scriptName = nameIn.value; markDirty(); };
        const placeIn = el('input'); placeIn.type = 'text'; placeIn.value = (Array.isArray(rx.placement) ? rx.placement : [2]).join(', ');
        placeIn.placeholder = '1=用户, 2=AI';
        placeIn.oninput = () => { rx.placement = parsePlacementList(placeIn.value); markDirty(); };
        const findIn = el('input'); findIn.type = 'text'; findIn.value = rx.findRegex || '';
        findIn.placeholder = '/<st_bar>([\\s\\S]*?)<\\/st_bar>/g';
        findIn.oninput = () => { rx.findRegex = findIn.value; markDirty(); };
        const repIn = el('textarea'); repIn.rows = 3; repIn.className = 'cs-mono'; repIn.value = rx.replaceString || '';
        repIn.oninput = () => { rx.replaceString = repIn.value; markDirty(); };
        const g = el('div', '', 'cs-grid-2');
        g.append(makeField('脚本名称', nameIn), makeField('placement', placeIn));
        const flags = el('div', '', 'cs-row');
        flags.append(
          makeCheck('markdownOnly', rx.markdownOnly !== false, v => { rx.markdownOnly = v; markDirty(); })[0],
          makeCheck('promptOnly', Boolean(rx.promptOnly), v => { rx.promptOnly = v; markDirty(); })[0],
          makeCheck('runOnEdit', rx.runOnEdit !== false, v => { rx.runOnEdit = v; markDirty(); })[0]
        );
        box.append(top, g, makeField('findRegex', findIn), makeField('replaceString', repIn), flags);
        inner.append(box);
      });
    }

    // Tavern Helper scripts section
    const scHead = el('div', '', 'cs-card-head');
    scHead.style.marginTop = '16px';
    scHead.append(
      el('h4', `酒馆助手脚本 (${scList.length} · ${shapeLabel})`, 'cs-card-title'),
      makeBtn('+ 新增脚本', () => {
        const next = [...getTavernHelperScripts(card), normalizeScriptDraft({ name: `酒馆助手脚本 ${scList.length + 1}` }, scList.length)];
        setTavernHelperScripts(card, next);
        state.extDrawerOpen = true;
        markDirty();
        renderActivePanel();
      }, 'cs-btn cs-btn-sm')
    );
    inner.append(scHead);

    if (!scList.length) {
      inner.append(el('p', '暂无 tavern_helper 脚本。可用于 MVU Zod Schema 注册、按钮事件或前端初始化。', 'cs-card-sub'));
    } else {
      scList.forEach((sc, idx) => {
        const box = el('div', '', 'cs-ext-item');
        const sync = () => setTavernHelperScripts(card, scList);
        const top = el('div', '', 'cs-card-head');
        const [enWrap] = makeCheck(sc.name || `酒馆助手脚本 ${idx + 1}`, sc.enabled !== false, v => {
          sc.enabled = v;
          sync();
          markDirty();
        });
        top.append(enWrap, makeBtn('删除', () => {
          scList.splice(idx, 1);
          sync();
          state.extDrawerOpen = true;
          markDirty();
          renderActivePanel();
        }, 'cs-btn cs-btn-sm cs-btn-danger'));
        const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = sc.name || '';
        nameIn.oninput = () => { sc.name = nameIn.value; sync(); markDirty(); };
        const infoIn = el('input'); infoIn.type = 'text'; infoIn.value = sc.info || '';
        infoIn.oninput = () => { sc.info = infoIn.value; sync(); markDirty(); };
        const contentIn = el('textarea'); contentIn.rows = 6; contentIn.className = 'cs-mono'; contentIn.value = sc.content || '';
        contentIn.oninput = () => { sc.content = contentIn.value; sync(); markDirty(); };
        const g = el('div', '', 'cs-grid-2');
        g.append(makeField('脚本名 (name)', nameIn), makeField('说明 (info)', infoIn));
        box.append(top, g, makeField('脚本正文 (content)', contentIn));
        inner.append(box);
      });
    }

    det.append(inner);
    panel.append(det);
  }

  function renderLorebookTab(panel) {
    if (!state.card) {
      renderEmptyPrompt(panel);
      return;
    }
    const entries = Array.isArray(state.card.lorebook_entries)
      ? state.card.lorebook_entries
      : (state.card.lorebook_entries = []);

    const mainCard = el('div', '', 'cs-card');
    const head = el('div', '', 'cs-card-head');
    head.append(
      el('h3', `世界书可视化编排（共 ${entries.length} 条）`, 'cs-card-title'),
      el('div', '', 'cs-row')
    );
    head.lastChild.append(
      makeBtn('+ 新增常驻词条', () => {
        entries.push(newBlue(entries,`新设定 ${entries.length+1}`,''));
        state.loreQuery = '';
        state.selectedLoreIdx = entries.length - 1;
        state.loreFilter = 'all';
        markDirty();
        renderTabs();
        renderActivePanel();
      }, 'cs-btn cs-btn-sm cs-btn-primary'),
      makeBtn('+ 新增绿灯词条', () => {
        entries.push(newLoreEntry(entries, `新绿灯词条 ${entries.length + 1}`, '', {
          constant: false,
          selective: true,
          selective_logic: 'AND_ANY',
          keys: [],
          secondary_keys: [],
          exclude_recursion: true,
          prevent_recursion: true
        }));
        state.loreQuery = '';
        state.selectedLoreIdx = entries.length - 1;
        state.loreFilter = 'all';
        markDirty();
        renderTabs();
        renderActivePanel();
      }, 'cs-btn cs-btn-sm'),
      makeBtn('导入外部世界书合并 (.json)', () => openExternalWorldbookMergeModal(), 'cs-btn cs-btn-sm'),
      makeBtn('单独导出世界书', async () => {
        await saveCurrentProject(true);
        const res = await callSkill('pack_worldbook', { source_dir: state.sourceDir });
        showNotice(`世界书已独立导出至：${res.output_path}`, 'ok');
      }, 'cs-btn cs-btn-sm')
    );
    mainCard.append(head);

    // Filter Bar
    const hasGreenNonMvu = entries.some(e => !e.constant && !isMvuEntry(e));
    const hasMvuEntries = entries.some(isMvuEntry);
    const filterRow = el('div', '', 'cs-row');
    filterRow.style.marginBottom = '12px';
    for (const [fid, flbl] of [
      ['all', '全部'],
      ['constant', '常驻蓝灯'],
      ...(hasGreenNonMvu ? [['triggered', '按需绿灯']] : []),
      ...(hasMvuEntries ? [['mvu', 'MVU / 变量']] : [])
    ]) {
      const chip = el('button', flbl, 'cs-tag-chip' + (state.loreFilter === fid ? ' is-selected' : ''));
      chip.type = 'button';
      chip.onclick = () => { state.loreFilter = fid; renderActivePanel(); };
      filterRow.append(chip);
    }
    const qIn = el('input');
    qIn.type = 'search';
    qIn.placeholder = '按标题、触发词或正文筛选…';
    qIn.style.maxWidth = '240px';
    qIn.value = state.loreQuery;
    qIn.oninput = () => {
      state.loreQuery = qIn.value;
      const query = qIn.value.trim().toLowerCase();
      for (const item of listCol.querySelectorAll('.cs-lore-item')) {
        const entry = entries[item.dataset.index];
        item.hidden = ![entry.comment,...(entry.keys || []),...(entry.secondary_keys || []),entry.content].join(' ').toLowerCase().includes(query);
      }
      empty.hidden = Boolean(listCol.querySelector('.cs-lore-item:not([hidden])'));
    };
    filterRow.append(qIn);
    mainCard.append(filterRow);

    const visibleIndices = [];
    entries.forEach((e, idx) => {
      if (state.loreFilter === 'constant' && !e.constant) return;
      if (state.loreFilter === 'triggered' && (e.constant || isMvuEntry(e))) return;
      if (state.loreFilter === 'mvu' && !isMvuEntry(e)) return;
      visibleIndices.push(idx);
    });

    if (state.selectedLoreIdx >= entries.length) state.selectedLoreIdx = Math.max(0, entries.length - 1);

    const split = el('div', '', 'cs-lore-split');
    const listCol = el('div', '', 'cs-lore-list');
    const empty = el('div', '当前筛选条件下无词条。', 'cs-card-sub');
    listCol.append(empty);
    for (const idx of visibleIndices) {
        const e = entries[idx];
        const mvu = isMvuEntry(e);
        const item = el('div', '', 'cs-lore-item'
          + (idx === state.selectedLoreIdx ? ' is-active' : '')
          + (e.enabled === false ? ' is-disabled' : ''));
        const r1 = el('div', '', 'cs-row');
        r1.style.justifyContent = 'space-between';
        const badgeText = mvu ? (e.enabled === false ? 'MVU 初始化' : 'MVU') : !e.enabled ? '已停用' : e.constant ? '蓝灯' : '按需绿灯';
        const badgeCls = mvu ? 'cs-badge cs-badge-amber' : !e.enabled ? 'cs-badge' : e.constant ? 'cs-badge cs-badge-blue' : 'cs-badge cs-badge-green';
        r1.append(
          el('strong', e.comment || `未命名词条 #${idx + 1}`),
          el('span', badgeText, badgeCls)
        );
        const keysPreview = mvu && e.enabled === false ? '变量初始模板（默认停用）' : !e.enabled ? '不参与创作' : e.constant ? '每轮常驻注入' : ((e.keys || []).slice(0, 4).join(', ') || '未设触发词');
        const r2 = el('div', `${keysPreview} · ${estimateTokensLocal(e.content)} tok`, 'cs-card-sub');
        item.append(r1, r2);
        item.onclick = () => {
          state.selectedLoreIdx = idx;
          renderActivePanel();
        };
        item.dataset.index = idx;
        listCol.append(item);
    }
    qIn.oninput();

    const detailCol = el('div');
    const selEntry = entries[state.selectedLoreIdx];
    if (!selEntry) {
      detailCol.append(el('div', '点击右上角「+ 新增常驻词条」「+ 新增绿灯词条」或导入外部世界书开始编辑。', 'cs-card-sub'));
    } else {
      const box = el('div', '', 'cs-drawer');
      box.style.marginTop = '0';

      const topBar = el('div', '', 'cs-row');
      topBar.style.justifyContent = 'space-between';
      topBar.style.marginBottom = '10px';
      const toggles = el('div', '', 'cs-row');
      toggles.append(
        makeCheck('启用该词条', selEntry.enabled !== false, v => {
          selEntry.enabled = v;
          markDirty();
          renderActivePanel();
        })[0],
        makeCheck('常驻蓝灯 (constant)', Boolean(selEntry.constant), v => {
          selEntry.constant = v;
          if (!v && selEntry.selective === undefined) selEntry.selective = true;
          markDirty();
          renderActivePanel();
        })[0]
      );
      if (!selEntry.constant && selEntry.enabled !== false) {
        toggles.append(makeBtn('预览转常驻',()=>queueMigration(state.selectedLoreIdx,'blue'),'cs-btn cs-btn-sm'));
        if (state.card.kind !== 'worldbook') toggles.append(makeBtn('预览并入主设定',()=>queueMigration(state.selectedLoreIdx,'description'),'cs-btn cs-btn-sm'));
      }
      topBar.append(
        toggles,
        makeBtn('删除此词条', () => {
          const t = state.thread;
          t.excluded = t.excluded.filter(id=>id !== selEntry.id);
          t.pinned = t.pinned.filter(id=>id !== selEntry.id);
          if (t.routePresets && typeof t.routePresets === 'object') {
            for (const preset of Object.values(t.routePresets)) {
              if (!preset || typeof preset !== 'object') continue;
              if (Array.isArray(preset.pinned)) preset.pinned = preset.pinned.filter(id => id !== selEntry.id);
              if (Array.isArray(preset.excluded)) preset.excluded = preset.excluded.filter(id => id !== selEntry.id);
            }
          }
          entries.splice(state.selectedLoreIdx, 1);
          void storeThread();
          state.loreFilter = 'all';
          state.selectedLoreIdx = Math.max(0, state.selectedLoreIdx - 1);
          markDirty();
          renderTabs();
          renderActivePanel();
        }, 'cs-btn cs-btn-sm cs-btn-danger')
      );
      box.append(topBar);

      const g2 = el('div', '', 'cs-grid-2');
      const titleIn = el('input'); titleIn.type = 'text'; titleIn.value = selEntry.comment || '';
      titleIn.oninput = () => { selEntry.comment = titleIn.value; markDirty(); };
      const orderIn = el('input'); orderIn.type = 'number'; orderIn.value = String(selEntry.insertion_order ?? 100);
      orderIn.oninput = () => { selEntry.insertion_order = Number(orderIn.value) || 0; markDirty(); };
      g2.append(makeField('词条标题备注 (comment)', titleIn), makeField('插入顺序权重 (insertion_order)', orderIn));
      box.append(g2);

      const keysGrid = el('div', '', 'cs-grid-3');
      keysGrid.style.marginTop = '10px';
      const keysIn = el('input'); keysIn.type = 'text'; keysIn.value = (selEntry.keys || []).join(', ');
      keysIn.placeholder = '支持普通词或 /正则/i，逗号分隔';
      keysIn.oninput = () => { selEntry.keys = parseCommaList(keysIn.value); markDirty(); };
      const secKeysIn = el('input'); secKeysIn.type = 'text'; secKeysIn.value = (selEntry.secondary_keys || []).join(', ');
      secKeysIn.placeholder = '可选：次级组合过滤词';
      secKeysIn.oninput = () => {
        selEntry.secondary_keys = parseCommaList(secKeysIn.value);
        selEntry.selective = selEntry.secondary_keys.length > 0;
        markDirty();
      };
      const logicSel = makeSelect(SELECTIVE_LOGICS, selEntry.selective_logic || 'AND_ANY', v => {
        selEntry.selective_logic = v;
        markDirty();
      });
      keysGrid.append(
        makeField('主触发词 (keys)', keysIn),
        makeField('次级过滤词 (secondary_keys)', secKeysIn),
        makeField('次级逻辑 (selective_logic)', logicSel)
      );
      if (!selEntry.constant) box.append(keysGrid);

      const posGrid = el('div', '', 'cs-grid-3');
      posGrid.style.marginTop = '10px';
      const posSel = makeSelect(POSITION_MODES, selEntry.position_mode || 'after_char', v => {
        selEntry.position_mode = v;
        markDirty();
      });

      const depthIn = el('input'); depthIn.type = 'number'; depthIn.min = '0'; depthIn.max = '32';
      depthIn.value = String(selEntry.depth ?? 4);
      depthIn.oninput = () => { selEntry.depth = Number(depthIn.value) || 0; markDirty(); };

      const roleSel = makeSelect([['system', 'system'], ['user', 'user'], ['assistant', 'assistant']], selEntry.role || 'system', v => {
        selEntry.role = v;
        markDirty();
      });
      posGrid.append(makeField('插入位置 (position)', posSel), makeField('深度 (depth)', depthIn), makeField('角色 (role)', roleSel));
      box.append(posGrid);

      // Advanced ST World Info Scheduling
      const advDet = el('details');
      advDet.style.marginTop = '10px';
      advDet.append(el('summary', '高级调度参数（Sticky 持续 / Cooldown 冷却 / Delay 延迟 / Group 互斥组 / 递归控制）', 'cs-field-hint'));
      const advGrid = el('div', '', 'cs-grid-4');
      advGrid.style.marginTop = '8px';
      const stickyIn = el('input'); stickyIn.type = 'number'; stickyIn.min = '0'; stickyIn.value = String(selEntry.sticky ?? 0);
      stickyIn.oninput = () => { selEntry.sticky = Number(stickyIn.value) || 0; markDirty(); };
      const coolIn = el('input'); coolIn.type = 'number'; coolIn.min = '0'; coolIn.value = String(selEntry.cooldown ?? 0);
      coolIn.oninput = () => { selEntry.cooldown = Number(coolIn.value) || 0; markDirty(); };
      const delayIn = el('input'); delayIn.type = 'number'; delayIn.min = '0'; delayIn.value = String(selEntry.delay ?? 0);
      delayIn.oninput = () => { selEntry.delay = Number(delayIn.value) || 0; markDirty(); };
      const groupIn = el('input'); groupIn.type = 'text'; groupIn.value = selEntry.group || '';
      groupIn.oninput = () => { selEntry.group = groupIn.value.trim(); markDirty(); };
      advGrid.append(
        makeField('Sticky 持续轮数', stickyIn),
        makeField('Cooldown 冷却轮数', coolIn),
        makeField('Delay 延迟轮数', delayIn),
        makeField('Inclusion Group 互斥组', groupIn)
      );
      const recChecks = el('div', '', 'cs-row');
      recChecks.style.marginTop = '8px';
      recChecks.append(
        makeCheck('防止本词条递归拉起其他词条 (prevent_recursion)', Boolean(selEntry.prevent_recursion), v => { selEntry.prevent_recursion = v; markDirty(); })[0],
        makeCheck('禁止被其他词条递归唤醒 (exclude_recursion)', Boolean(selEntry.exclude_recursion), v => { selEntry.exclude_recursion = v; markDirty(); })[0],
        makeCheck('大小写敏感', Boolean(selEntry.case_sensitive), v => { selEntry.case_sensitive = v; markDirty(); })[0],
        makeCheck('全词匹配', Boolean(selEntry.match_whole_words), v => { selEntry.match_whole_words = v; markDirty(); })[0]
      );
      advDet.append(advGrid, recChecks);
      box.append(advDet);

      const tokHint = el('span', `${estimateTokensLocal(selEntry.content)} tokens`, 'cs-field-hint');
      const contentIn = el('textarea');
      contentIn.rows = 10;
      contentIn.value = selEntry.content || '';
      contentIn.oninput = () => {
        selEntry.content = contentIn.value;
        tokHint.textContent = `${estimateTokensLocal(selEntry.content)} tokens`;
        markDirty();
      };
      const cField = el('div', '', 'cs-field');
      cField.style.marginTop = '10px';
      const cLbl = el('div', '', 'cs-field-label');
      cLbl.append(el('span', '词条正文 (content)'), tokHint);
      cField.append(cLbl, contentIn);
      box.append(cField);

      detailCol.append(box);
    }

    split.append(listCol, detailCol);
    mainCard.append(split);
    panel.append(mainCard);

    if (entries.length > 0 || state.simDraftPreview) {
      const simCard = el('div', '', 'cs-card');
      simCard.id = 'cs-simulator-card';
      simCard.append(
        el('h3', '触发与防误触模拟器', 'cs-card-title'),
        el('p', '测试关键词、次级逻辑、正则、互斥组、延迟与递归命中。可选填入日常对话检查是否误触。', 'cs-card-sub')
      );
      if (state.simDraftPreview) {
        const draftRow = el('div', '', 'cs-row');
        draftRow.style.marginTop = '8px';
        draftRow.append(
          el('span', `当前模拟叠加待审草案：${state.simDraftPreview.label}`, 'cs-badge cs-badge-amber'),
          makeBtn('移除草案预览', () => { state.simDraftPreview = null; state.simResult = null; renderActivePanel(); }, 'cs-btn cs-btn-sm cs-ghost')
        );
        simCard.append(draftRow);
      }
      const simArea = el('textarea');
      simArea.rows = 3;
      simArea.value = state.simMessagesText;
      simArea.placeholder = '正向触发测试句（每行一句），例如：她推开旧修表铺的木门，问他怀表还修不修。';
      simArea.oninput = () => { state.simMessagesText = simArea.value; };

      const negArea = el('textarea');
      negArea.rows = 2;
      negArea.value = state.simNegativeText;
      negArea.placeholder = '可选：日常防误触测试句（每行一句），例如：清晨我下楼买了豆浆，今天天气不错。';
      negArea.oninput = () => { state.simNegativeText = negArea.value; };

      const simGrid = el('div', '', 'cs-grid-2');
      simGrid.style.marginTop = '10px';
      simGrid.append(
        makeField('正向测试对话', simArea),
        makeField('日常防误触测试句 (negative_messages)', negArea)
      );

      const simBar = el('div', '', 'cs-row');
      simBar.style.marginTop = '8px';
      simBar.append(
        makeCheck('开启递归扫描模拟 (recursive_scanning)', state.simRecursive, v => { state.simRecursive = v; })[0],
        makeBtn('运行触发模拟', async () => {
          const msgs = state.simMessagesText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          const negMsgs = state.simNegativeText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          if (!msgs.length && !negMsgs.length) throw Error('请输入至少一句测试对话或防误触测试句');
          let simCardObj = state.card;
          if (state.simDraftPreview?.entry) {
            simCardObj = structuredClone(state.card);
            const { entry, replaceId } = state.simDraftPreview;
            if (replaceId !== null && replaceId !== undefined) {
              const idx = simCardObj.lorebook_entries.findIndex(e => e.id === replaceId);
              if (idx >= 0) simCardObj.lorebook_entries[idx] = structuredClone(entry);
              else simCardObj.lorebook_entries.push(structuredClone(entry));
            } else {
              simCardObj.lorebook_entries.push(structuredClone(entry));
            }
          }
          state.simResult = await callSkill('simulate', {
            card: simCardObj,
            messages: msgs,
            ...(negMsgs.length ? { negative_messages: negMsgs } : {}),
            recursive: state.simRecursive
          });
          renderActivePanel();
        }, 'cs-btn cs-btn-sm cs-btn-primary')
      );
      simCard.append(simGrid, simBar);

      if (state.simResult) {
        const sr = state.simResult;
        const sum = sr.token_summary || {};
        const resBox = el('div', '', 'cs-drawer');
        resBox.append(el('strong', `预计上下文用量 ${sum.total_prompt_context_tokens || 0} tokens（人设 ${sum.base_persona_tokens || 0} + 常驻蓝灯 ${sum.constant_lorebook_tokens || 0} + 本轮触发绿灯 ${sum.triggered_lorebook_tokens || 0}）`));
        const rowWrap = el('div', '', 'cs-row');
        rowWrap.style.marginTop = '8px';
        const direct = sr.direct_triggered || [];
        const rec = sr.recursion_triggered || [];
        const suppressed = sr.suppressed_by_group || [];
        const delayed = sr.delayed_skipped || [];
        const falseHits = sr.false_triggers || [];
        if (!direct.length && !rec.length && !suppressed.length && !delayed.length && !falseHits.length) {
          rowWrap.append(el('span', '本轮未命中任何按需绿灯词条。', 'cs-card-sub'));
        }
        for (const h of direct) {
          rowWrap.append(el('span', `直接命中：${renderSimBadgeText(h)}`, 'cs-badge cs-badge-green'));
        }
        for (const h of rec) {
          rowWrap.append(el('span', `递归命中：${renderSimBadgeText(h)}`, 'cs-badge cs-badge-amber'));
        }
        for (const h of suppressed) {
          rowWrap.append(el('span', `互斥组抑制：${renderSimBadgeText(h)}`, 'cs-badge cs-badge-blue'));
        }
        for (const h of delayed) {
          rowWrap.append(el('span', `延迟跳过：${renderSimBadgeText(h)}`, 'cs-badge'));
        }
        for (const h of falseHits) {
          rowWrap.append(el('span', `日常误触：${renderSimBadgeText(h)}`, 'cs-badge cs-badge-danger'));
        }
        if (state.simNegativeText.trim() && !falseHits.length) {
          rowWrap.append(el('span', '防误触通过：0 条误触', 'cs-badge cs-badge-green'));
        }
        resBox.append(rowWrap);
        simCard.append(resBox);
      }
      panel.append(simCard);
    }

    renderRegexAndScriptsPanel(panel);
  }

  // =========================================================================
  // TAB 4: 八股扫描与手动替换 (Locate-Only, Checkboxes, Per-Hit Edit, Batch & Undo)
  // =========================================================================
  async function runInteractiveClicheScan() {
    if (!state.card) {
      showNotice('请先加载或创建一张角色卡。', 'error');
      return;
    }
    const currentCard = state.card;
    const res = await callSkill('scan_cliches', {
      card: state.card,
      categories: state.prefs.enabled_cliche_categories,
      custom_terms: state.prefs.custom_cliche_terms
    });
    if (state.card !== currentCard) return;
    state.clicheHits = Array.isArray(res.hits) ? res.hits : [];
    state.clicheChecked = new Set(state.clicheHits.map(h => h.hit_id));
    state.clicheReplacements = new Map();
    for (const h of state.clicheHits) {
      state.clicheReplacements.set(h.hit_id, h.suggested_replacement ?? '');
    }
    state.clicheScannedOnce = true;
    renderTabs();
    renderActivePanel();
  }

  function readTargetText(card, targetType, targetKey) {
    if (targetType === 'field') return String(card[targetKey] || '');
    if (targetType === 'alt_greeting') return String(card.alternate_greetings?.[Number(targetKey)] || '');
    if (targetType === 'lorebook') return String(card.lorebook_entries?.[Number(targetKey)]?.content || '');
    return '';
  }

  function writeTargetText(card, targetType, targetKey, nextVal) {
    if (targetType === 'field') {
      card[targetKey] = nextVal;
    } else if (targetType === 'alt_greeting') {
      if (Array.isArray(card.alternate_greetings) && card.alternate_greetings[Number(targetKey)] !== undefined) {
        card.alternate_greetings[Number(targetKey)] = nextVal;
      }
    } else if (targetType === 'lorebook') {
      if (Array.isArray(card.lorebook_entries) && card.lorebook_entries[Number(targetKey)]) {
        card.lorebook_entries[Number(targetKey)].content = nextVal;
      }
    }
  }

  async function applySelectedClicheReplacements(hitsToApply, actionLabel = '批量替换') {
    if (!state.card || !hitsToApply.length) return;
    // Save snapshot onto undo stack BEFORE mutating any text
    state.clicheUndoStack.push({
      cardJson: JSON.stringify(state.card),
      label: `${actionLabel} (${hitsToApply.length} 处)`
    });

    // Group by target (target_type + target_key) and sort by start offset DESCENDING so offsets never shift!
    const grouped = new Map();
    for (const h of hitsToApply) {
      const gk = `${h.target_type}::${h.target_key}`;
      if (!grouped.has(gk)) grouped.set(gk, []);
      grouped.get(gk).push(h);
    }

    let appliedCount = 0;
    for (const [, groupHits] of grouped.entries()) {
      groupHits.sort((a, b) => b.start - a.start);
      const sample = groupHits[0];
      let text = readTargetText(state.card, sample.target_type, sample.target_key);
      let lastAppliedStart = Infinity;
      for (const h of groupHits) {
        if (h.end > lastAppliedStart) continue; // guard overlapping span
        if (text.slice(h.start, h.end) !== h.matched_text) continue;
        const rep = state.clicheReplacements.has(h.hit_id)
          ? state.clicheReplacements.get(h.hit_id)
          : (h.suggested_replacement ?? '');
        text = text.slice(0, h.start) + rep + text.slice(h.end);
        lastAppliedStart = h.start;
        appliedCount++;
      }
      writeTargetText(state.card, sample.target_type, sample.target_key, text);
    }

    markDirty();
    await runInteractiveClicheScan();
    showNotice(`已按您的设置替换 ${appliedCount} 处（尚未写盘前可随时撤回；满意后点击右上角「保存源码」落盘）。`, 'ok');
  }

  async function undoLastClicheReplacement() {
    const snap = state.clicheUndoStack.pop();
    if (!snap) return;
    state.card = JSON.parse(snap.cardJson);
    markDirty();
    await runInteractiveClicheScan();
    showNotice(`已撤回：${snap.label}`, 'ok');
  }

  function renderClicheTab(panel) {
    if (!state.card) {
      renderEmptyPrompt(panel);
      return;
    }

    const ruleCard = el('div', '', 'cs-card');
    ruleCard.append(
      el('h3', '去八股雷达（只定位不乱改 · 自由勾选与手动输入替换）', 'cs-card-title'),
      el('p', '扫描范围覆盖：主设定、全部主/差分开场白、对话样本与全部世界书词条。引擎仅负责精准标出位置与上下文，改哪些、怎么改完全由您决定。', 'cs-card-sub')
    );

    const catRow = el('div', '', 'cs-row');
    catRow.style.margin = '12px 0';
    const enabledSet = new Set(state.prefs.enabled_cliche_categories || []);
    for (const cat of CLICHE_CATEGORIES) {
      const [chk] = makeCheck(cat.label, enabledSet.has(cat.id), async v => {
        if (v) enabledSet.add(cat.id);
        else enabledSet.delete(cat.id);
        state.prefs.enabled_cliche_categories = [...enabledSet];
        await studioRpc('card_studio_save_prefs', { enabled_cliche_categories: state.prefs.enabled_cliche_categories });
      });
      catRow.append(chk);
    }
    ruleCard.append(catRow);

    const customRow = el('div', '', 'cs-row');
    customRow.style.flexWrap = 'nowrap';
    const customIn = el('input');
    customIn.type = 'text';
    customIn.value = (state.prefs.custom_cliche_terms || []).join(', ');
    customIn.placeholder = '自定义个人禁词（逗号分隔，支持 /正则/i，例如：薄唇, 似笑非笑, 修长手指）…';
    const scanBtn = makeBtn('扫描全卡', async () => {
      const terms = parseCommaList(customIn.value);
      state.prefs.custom_cliche_terms = terms;
      await studioRpc('card_studio_save_prefs', { custom_cliche_terms: terms });
      await runInteractiveClicheScan();
    }, 'cs-btn cs-btn-primary');
    customRow.append(customIn, scanBtn);
    ruleCard.append(makeField('自定义附加禁词库（自动持久化保存在本机）', customRow));
    panel.append(ruleCard);

    if (!state.clicheScannedOnce) {
      const hintCard = el('div', '', 'cs-card');
      hintCard.append(el('p', '点击上方「扫描全卡」即可列出当前角色卡中的所有八股命中项。', 'cs-card-sub'));
      panel.append(hintCard);
      return;
    }

    const resCard = el('div', '', 'cs-card');
    const batchBar = el('div', '', 'cs-card-head');
    const checkedHits = state.clicheHits.filter(h => state.clicheChecked.has(h.hit_id));
    batchBar.append(
      el('h3', state.clicheHits.length
        ? `扫描结果：共发现 ${state.clicheHits.length} 处疑似八股（已勾选 ${checkedHits.length} 处）`
        : '扫描通过：未发现任何命中八股的词句！', 'cs-card-title')
    );

    const batchBtns = el('div', '', 'cs-row');
    if (state.clicheUndoStack.length > 0) {
      batchBtns.append(makeBtn(`撤回上次替换 (${state.clicheUndoStack.length})`, () => undoLastClicheReplacement(), 'cs-btn cs-btn-sm'));
    }
    if (state.clicheHits.length > 0) {
      batchBtns.append(
        makeBtn('全选', () => {
          state.clicheChecked = new Set(state.clicheHits.map(h => h.hit_id));
          renderActivePanel();
        }, 'cs-btn cs-btn-sm'),
        makeBtn('取消全选', () => {
          state.clicheChecked.clear();
          renderActivePanel();
        }, 'cs-btn cs-btn-sm'),
        makeBtn('已勾选全部设为空(直接删词)', () => {
          for (const h of state.clicheHits) {
            if (state.clicheChecked.has(h.hit_id)) state.clicheReplacements.set(h.hit_id, '');
          }
          renderActivePanel();
        }, 'cs-btn cs-btn-sm'),
        makeBtn(`全部应用已勾选 (${checkedHits.length})`, async () => {
          if (!checkedHits.length) throw Error('请先勾选至少一处需要替换的命中项');
          await applySelectedClicheReplacements(checkedHits, '批量应用勾选替换');
        }, 'cs-btn cs-btn-sm cs-btn-primary')
      );
    }
    batchBar.append(batchBtns);
    resCard.append(batchBar);

    if (state.clicheHits.length > 0) {
      const listEl = el('div', '', 'cs-hit-list');
      for (const hit of state.clicheHits) {
        const row = el('div', '', 'cs-hit-row');

        const chk = el('input');
        chk.type = 'checkbox';
        chk.checked = state.clicheChecked.has(hit.hit_id);
        chk.onchange = () => {
          if (chk.checked) state.clicheChecked.add(hit.hit_id);
          else state.clicheChecked.delete(hit.hit_id);
          renderActivePanel();
        };

        const infoCol = el('div');
        const metaLine = el('div', '', 'cs-row');
        metaLine.style.marginBottom = '4px';
        metaLine.append(
          el('span', hit.target_label, 'cs-badge'),
          el('span', `${hit.category_label} · ${hit.rule_name}`, hit.category === 'voice' ? 'cs-badge cs-badge-danger' : 'cs-badge cs-badge-amber')
        );
        const ctxLine = el('div', '', 'cs-hit-context');
        ctxLine.append(
          document.createTextNode(hit.context_before || ''),
          el('mark', hit.matched_text, 'cs-hit-mark'),
          document.createTextNode(hit.context_after || '')
        );
        infoCol.append(metaLine, ctxLine);

        const repIn = el('input');
        repIn.type = 'text';
        repIn.value = state.clicheReplacements.get(hit.hit_id) ?? '';
        repIn.placeholder = '留空即直接删除该词，或手动输入替换文本…';
        repIn.oninput = () => {
          state.clicheReplacements.set(hit.hit_id, repIn.value);
        };

        const singleBtn = makeBtn('应用此项', () => applySelectedClicheReplacements([hit], `单项替换「${hit.matched_text.slice(0, 10)}」`), 'cs-btn cs-btn-sm');

        row.append(chk, infoCol, repIn, singleBtn);
        listEl.append(row);
      }
      resCard.append(listEl);
    }
    panel.append(resCard);
  }

  function renderActivePanel() {
    const panel = document.getElementById('cs-panel');
    if (!panel) return;
    if (state.activeTab === 'persona' && state.card?.kind === 'worldbook') state.activeTab = 'review';
    panel.replaceChildren();
    const renderers = {review:renderReview, settings:renderSettings, persona:renderPersonaTab, lorebook:renderLorebookTab, cliche:renderClicheTab};
    renderers[state.activeTab](panel);
  }

  function renderAll() {
    renderTopbar();
    renderSidebar();
    renderAgent();
    renderTabs();
    renderActivePanel();
  }

  // Global Keyboard Shortcut: Ctrl+S / Cmd+S to save project
  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (state.card) {
        saveCurrentProject(false).catch(err => showNotice(err.message, 'error'));
      }
    }
  });

  window.addEventListener('beforeunload', e => {
    if (state.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  async function bootstrap() {
    applyTheme(state.theme);
    renderAll();
    try {
      const prefRes = await studioRpc('card_studio_get_prefs');
      if (prefRes?.ok) {
        state.prefs = { ...state.prefs, ...(prefRes.prefs || {}) };
        state.profiles = Array.isArray(prefRes.profiles) ? prefRes.profiles : [];
        if (prefRes.studio_workspace) state.studioWorkspace = prefRes.studio_workspace;
        if (!state.profiles.some(p => p.id === state.prefs.selected_profile_id && p.enabled !== false)) {
          state.prefs.selected_profile_id = state.profiles.find(p => p.enabled !== false)?.id || '';
        }
      }
      await refreshProjectList();

      if (state.sourceDir) {
        await loadProjectFromSource({ sourceDir: state.sourceDir });
      } else if (state.projects.length > 0) {
        await loadProjectFromSource({ sourceDir: state.projects[0].source_dir });
      } else {
        renderAll();
      }
    } catch (err) {
      renderAll();
      showNotice(`初始化连接提示：${String(err?.message || err)}`, 'error', 12000);
    }
  }

  void bootstrap();
})();
