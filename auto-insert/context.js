// Estimate the text Gemini's page exposes and build bounded, source-linked notes.
// Instructions and tool receipts count towards the meter, but aren't copied as instructions.
(() => {
  'use strict';
  const __extId=chrome.runtime?.id || '';
  if (__extId && document.documentElement) {
    const __owner=document.documentElement.dataset.goOwnerExtId || '';
    if (__owner && __owner!==__extId) {
      console.warn('[GeminiOffice] Duplicate extension instance blocked in context:',__extId,'owner:',__owner);
      return;
    }
    if (!__owner) document.documentElement.dataset.goOwnerExtId=__extId;
  }
  const ws=globalThis.GeminiOfficeWorkspace;
  const _dom=globalThis.GeminiOfficeDOM || ws?.dom || {};
  const domSel=(k,fb)=>(typeof _dom[k]==='string' && _dom[k]) ? _dom[k] : fb;
  const DOM={
    editor:domSel('editor','.ql-editor[contenteditable="true"]'),
    qlEditor:domSel('qlEditor','.ql-editor'),
    composer:domSel('composer','input-area-v2,.input-area'),
    conversationRow:domSel('conversationRow','.conversation-container'),
    userQuery:domSel('userQuery','user-query'),
    queryBodyAny:domSel('queryBodyAny','.system-message-content,.query-content,.function-result-content,.query-text'),
    modelResponse:domSel('modelResponse','model-response'),
    responseMarkdown:domSel('responseMarkdown','message-content .markdown'),
    thoughts:domSel('thoughts','model-thoughts,thoughts-panel,thinking-panel,thinking-overlay,.thoughts-container,[data-test-id="model-thoughts"]'),
    attachmentLeaf:domSel('attachmentLeaf','.file-preview-chip,user-query-file-preview,gem-media-attachment'),
    attachmentRaw:domSel('attachmentRaw','.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container'),
    attachmentContainer:domSel('attachmentContainer','.file-preview-container'),
    attachmentChip:domSel('attachmentChip','.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container'),
    attachmentDraftInComposer:domSel('attachmentDraftInComposer','.input-area user-query-file-preview,.input-area .file-preview-chip'),
    modeMenuButton:domSel('modeMenuButton','button[data-test-id="bard-mode-menu-button"],[data-test-id="bard-mode-menu-button"] button,[data-test-id="bard-mode-menu-button"]'),
    modePickerAnchor:domSel('modePickerAnchor','bard-mode-switcher,model-picker,input-area-v2,.input-area,header,top-bar-actions,[class*="mode-switcher" i],[class*="model-picker" i]'),
    stopButton:domSel('stopButton','button[aria-label="Stop response" i],button[aria-label="Stop generating" i],button[aria-label*="Stop generating" i],button[aria-label*="Stop response" i],button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="停止回复"],button[aria-label="停止响应"],button[aria-label*="停止回答"],button[aria-label*="停止生成"],button[aria-label*="停止响应"],button.send-button.stop'),
    ownUi:domSel('ownUi','[data-go-ui]')
  };
  const queryAttachmentImgSelector=DOM.attachmentRaw.split(',').map(s=>s.trim()+' img').join(',')+',img[data-test-id*="image" i],img.preview-image';
  const queryRawFileSelector=DOM.attachmentLeaf+','+DOM.attachmentContainer+' img,'+DOM.attachmentContainer+' button,'+DOM.attachmentContainer+' [aria-label],'+DOM.attachmentContainer+' [title]';
  const levels=[24000,96000,128000,256000,320000,500000,768000,800000,900000,1000000];
  // Calibrated to Gemini Web's practical safe window (~100K proactive rollover @ 78% of 128K,
  // ~83K silent pre-compact @ 65%, 128K hard limit) to avoid >105K web refusal/compression cliffs.
  // Users can still explicitly override to 256K-1M in Settings (explicitLimit:true).
  const defaultLimit=128000;
  const nativeDefaultLimit=128000;
  const MODEL_TIER_LIMITS=Object.freeze({standard:defaultLimit,pro:defaultLimit,pro1m:defaultLimit});
  const legacyDefaultLimits=new Set([96000,320000,500000,800000,1000000]);
  const readyLabel='当前 Gemini 的交接摘要已核对';
  const busy=DOM.stopButton+',.exec-running,.function-loading';
  const key='go-context-options-v1', savedPrefix='go-context-lineage:', evidencePrefix='go-ctx-ev:', tokenMeterPrefix='go-token-meter:';
  const TOKEN_METER_MAX_ROUTES=24, TOKEN_METER_MAX_STEPS=240, TOKEN_METER_MAX_GROUPS=120;
  // Wave 4C: expanded lossless handoff budgets (noteText <= 20K, L1 <= 9K incl. Handle Table <= 2.8K,
  // intent <= 6K, pinnedSpills <= 64, CODING_CAPSULE <= 12KB, SUMMARY <= 8KB).
  const MAX_NOTE_CHARS=20000, MAX_HANDLE_TABLE_CHARS=2800, MAX_L1_CHARS=9000, MAX_STORED_NOTES_CHARS=22000, HARD_STORED_NOTES_CHARS=24000;
  const MAX_GOAL_CHARS=6000, MAX_PINNED_SPILLS=64, CODING_CAPSULE_MAX_BYTES=12000, SUMMARY_MAX_BYTES=8000;
  const IMAGE_ATTACHMENT_TOKENS=1000, FILE_ATTACHMENT_TOKENS=2000, MAX_FILE_ATTACHMENT_TOKENS=80000;
  // Wave 1 (Arbitration 3): zero out historical <model-thoughts> phantom inflation; track generated thought tokens separately.
  const THOUGHT_TOKEN_WEIGHT=0, MAX_THOUGHT_TOKENS_PER_TURN=16000;
  const DISK_CAPSULE_RETRY_TIMEOUTS=[2500,4000];
  const PTY_STALE_TTL_MS=20*60*1000, REPL_STALE_TTL_MS=10*60*1000;
  const memoTimeoutMs=()=>Number(ws.contextMemo?.MEMO_STALL_TIMEOUT_MS) || 35000;
  const MAX_CONSOLIDATED_MODEL=26, MODEL_CHAR_BUDGET=3800;
  const PRECOMPACT_RATIO=0.65, PRECOMPACT_ROUNDS=28, MAX_EVIDENCE_GROUPS=600;
  const PROACTIVE_ROLLOVER_RATIO=0.78, LOW_RATIO_ROLLOVER_THRESHOLD=0.50, MID_RATIO_ROLLOVER_THRESHOLD=0.65;
  const ROLLOVER_LOW_RATIO_ROUNDS=28, ROLLOVER_MID_RATIO_ROUNDS=22, ROLLOVER_BASE_ROUNDS=25;
  const ROLLOVER_CUA_ROUNDS=18, ROLLOVER_UPLOADED_IMAGES=12, ROLLOVER_WEB_FAULTS=2;
  // Wave 5 (Contract K/M): smart cache-aware idle opportunity rollover (>=0.60, or >=0.50 when new prompt is a multi-step task
  // rather than a short follow-up) + dead_weight_ratio awareness for the hot-cache elastic window (0.65-0.80).
  const IDLE_OPPORTUNITY_GAP_SEC=300, IDLE_OPPORTUNITY_MIN_RATIO=0.60, IDLE_OPPORTUNITY_MULTISTEP_RATIO=0.50;
  const DEAD_WEIGHT_ELASTIC_MIN_RATIO=0.65, DEAD_WEIGHT_ELASTIC_MAX_RATIO=0.80;
  const DEAD_WEIGHT_CLEAN_MAX=0.15, DEAD_WEIGHT_SLOPE_START=0.30, DEAD_WEIGHT_SLOPE_SPAN=0.30;
  // Wave 6B (Arbitration G): 5-dimensional absolute token cost rollover for auto-calibrated 800K-1M models
  // (keeps 500K standard tier & user explicitLimit overrides 100% compatible with legacy 0.65-0.80 ratio semantics).
  const ABSOLUTE_COST_TIER_MIN_LIMIT=800000;
  const ABS_ROLLOVER_LOW_TOKENS=220000, ABS_ROLLOVER_MID_TOKENS=340000;
  const ABS_ROLLOVER_LOW_ROUNDS=30, ABS_ROLLOVER_MID_ROUNDS=24, ABS_ROLLOVER_HIGH_ROUNDS=20;
  const liveRolloverCaps=()=>globalThis.GeminiOfficeResilience?.getRolloverCaps?.() || {
    lowRatioRounds:ROLLOVER_LOW_RATIO_ROUNDS,
    midRatioRounds:ROLLOVER_MID_RATIO_ROUNDS,
    baseRounds:ROLLOVER_BASE_ROUNDS,
    cuaRounds:ROLLOVER_CUA_ROUNDS,
    absLowRounds:ABS_ROLLOVER_LOW_ROUNDS,
    absMidRounds:ABS_ROLLOVER_MID_ROUNDS,
    absHighRounds:ABS_ROLLOVER_HIGH_ROUNDS,
    uploadedImages:ROLLOVER_UPLOADED_IMAGES,
    webFaults:ROLLOVER_WEB_FAULTS
  };
  const ABS_HOT_SOFT_TOKENS=380000;
  const ABS_DEAD_WEIGHT_MIN_TOKENS=260000, ABS_DEAD_WEIGHT_MAX_TOKENS=320000;
  const ABS_HARD_GUARD_TOKENS=480000;
  const ABS_IDLE_OPPORTUNITY_MIN_TOKENS=180000;
  const ABS_PRECOMPACT_TOKENS=300000;
  const MAX_INLINE_PROMPT_CHARS=131072, MAX_INLINE_RECEIPT_CHARS=72000;
  const EVIDENCE_IDB_TTL_MS=7*24*3600000, EVIDENCE_IDB_MAX_ROUTES=24;
  const thoughtAllSelector=DOM.thoughts;
  const excludedMdSelector=thoughtAllSelector+',blockquote,details,[data-example],[data-go-card]';
  const uiSkipSelector=DOM.ownUi+',[data-go-card],[data-go-checkpoint],'+thoughtAllSelector;
  const appChatRoute=p=>/^(?:\/u\/\d+)?(?:\/app\/[\w-]+|\/gem\/[\w-]+\/[\w-]+)\/?$/.test(String(p || ''));
  const accountPrefixFor=p=>{
    const raw=String(p || location.pathname || '').split(/[?#]/,1)[0];
    const m=raw.match(/^(\/u\/\d+)(?=\/|$)/);
    return m?m[1]:'';
  };
  const blankFamilyFor=p=>{
    const raw=String(p || location.pathname || '').split(/[?#]/,1)[0];
    const m=raw.match(/^((?:\/u\/\d+)?(?:\/app|\/gem\/[^/?#]+))(?:\/[^/?#]+)?\/?$/);
    if (m) return m[1];
    return accountPrefixFor(raw)+'/app';
  };
  let guestAccountPromise=null;
  async function resolveAccount(allowGuest=false) {
    const signed=await ws.history?.identity?.();
    if (signed) return signed;
    if (!allowGuest) return '';
    if (!guestAccountPromise) {
      guestAccountPromise=(async()=>{
        let raw='';
        try {
          raw=localStorage.getItem('go-guest-account-uuid') || '';
          if (!raw) {
            raw=crypto.randomUUID();
            localStorage.setItem('go-guest-account-uuid',raw);
          }
        } catch {
          raw='guest-session';
        }
        const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('gemini-office-guest:'+raw));
        return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
      })();
    }
    return guestAccountPromise;
  }
  const isNativeActive=()=>!!globalThis.GeminiOfficeNative?.active?.();
  const clip=(s,n)=>s.length<=n?s:s.slice(0,Math.ceil(n*.65))+' […] '+s.slice(-Math.floor(n*.32));
  const clean=s=>String(s || '').replace(/[\t ]+/g,' ').trim();
  const compactLine=s=>clean(s).replace(/\s+/g,' ');
  const stripContinuePrefix=s=>String(s || '').replace(/^(?:继续执行未完成任务[：:]\s*)+/,'').trim();
  const facts=/限制|必须|禁止|不要|改为|改成|更正|撤销|保留|决定|采用|口径|截至|目标|只(?:用|读|处理)|需求|constraint|instead|must|do not|correction/i;
  const correctionAnchorRe=/改为|改成|改按|改用|更正|修正|纠正|撤销|废除|取消|禁止|不要|别再|勿|只看|只用|只处理|仅限|必须保留|口径|instead|must not|do not|correction/i;
  const progress=/已(?:完成|生成|验证|核对|保存)|成品|任务号|job_id|\.xlsx?\b|\.docx?\b|待(?:办|处理|确认)|下一步|尚未|失败|缺少|verified|remaining|pending/i;
  const savedFileProseRe=/(?:已(?:保存|生成|导出|输出|写入)|成品)[^\n]{0,40}\.(?:xlsx?|docx?|pptx?|pdf|csv)\b|\.(?:xlsx?|docx?|pptx?|pdf|csv)\b[^\n]{0,20}(?:已(?:保存|生成|导出|输出|写入)|成品)/i;
  const mutatingActionRe=/^(?:write|edit|patch|create|save|deliver|delete|remove|trash|move|rename|copy|act|click|type|submit|upload|download|exec|run|send|post|put)/i;
  const trivialPromptRe=/^(?:继续|好的|好|行|ok|okay|yes|嗯|收到|明白|可以|继续执行|请继续|继续吧|接着做|开始吧|好[，,]?继续|好的[，,]?继续|请继续执行|确认上轮结果|确认|知道了|同意|没问题)[。.!！~～]*$/i;
  const boilerplateAnswerRe=/^(?:好的|收到|明白|已收到|已核对本轮记录|已核对|已完成|继续分页|已更新[^。]{0,20}计划)[。.!！~～]*$/i;
  const cache=new WeakMap(), listeners=new Set();
  let groups=[], route='', timer, userOptions={auto:true,semantic:true,limit:defaultLimit}, hasExplicitLimit=false;
  let lastStreamPersistAt=null,streamPersistPending=false,measuringStream=false;
  let total=0, thoughtTokensGenerated=0, hasFiles=false, hasNamedAttachments=false, prior=null;
  let fileGroups=new Set(), namedFileGroups=new Set();
  let highest=new Map(), stepHighest=new Map(), stepThoughtGenerated=new Map(), rowStableKeys=new WeakMap(), nodeKeyRows=new Map(), rowKeySeq=0;
  let hydratedGroupKeys=new Set(), hydratedRemainingSlots=0, hydratedBaselinePending=0;
  let meterAccount='', meterBaseline=0, meterPersistTimer=null, meterJournalTimer=null, meterJournalLastAt=0, meterJournalLastPhase='', meterJournalLastRunId='';
  const TOKEN_JOURNAL_MIN_INTERVAL_MS=15000;
  let owners=new WeakMap(), dirty=new Set(), revision=0, preparedNotes=null;
  let evidenceByGroup=new Map(), evidenceSeq=0, knownFileMeta=new Map();
  let loadedPrior='', loadedPriorGuest=false, lastSignal='', pending=null, quietUntil=0, lastCheckpoint='', checkpointTask=null, wakeTimer, retryId='';
  let notice='', noticeNotes=null, priorRead, noticeKey='', early=false, preDue=false;
  let precompactCompletedRoute='', precompactCache=null;
  const arrival=location.hash.match(/^#office-(continue|restore)=([a-f0-9-]{36})$/);
  let resuming=!!arrival;
  const tabRoute=()=>ws.route();
  const earlyKey=path=>'go-early-memo:'+path;
  const precompactCacheKey=path=>'go-precompact-memo:'+path;
  function readPrecompactCache(forRoute) {
    if (!forRoute) return null;
    try {
      const raw=sessionStorage.getItem(precompactCacheKey(forRoute));
      if (!raw) return null;
      const parsed=JSON.parse(raw);
      if (parsed && parsed.route===forRoute && Array.isArray(parsed.items)) return parsed;
    } catch {}
    return null;
  }
  function writePrecompactCache(entry) {
    if (!entry?.route) return;
    try {sessionStorage.setItem(precompactCacheKey(entry.route),JSON.stringify(entry));} catch {}
  }
  function resolveContextLimitForModel(modelName,opts={}) {
    const explicit=Number(opts?.explicitLimit);
    if (Number.isFinite(explicit) && levels.includes(explicit)) return explicit;
    const tiers={
      standard:Number.isFinite(Number(opts?.tierLimits?.standard))?Number(opts.tierLimits.standard):MODEL_TIER_LIMITS.standard,
      pro:Number.isFinite(Number(opts?.tierLimits?.pro))?Number(opts.tierLimits.pro):MODEL_TIER_LIMITS.pro,
      pro1m:Number.isFinite(Number(opts?.tierLimits?.pro1m))?Number(opts.tierLimits.pro1m):MODEL_TIER_LIMITS.pro1m
    };
    const fallback=opts?.native?nativeDefaultLimit:tiers.standard;
    const raw=clean(String(modelName ?? '')).normalize('NFKC');
    if (!raw) return fallback;
    if (/\b(?:1m|1000k|ultra)\b|\b(?:2\.5|3(?:\.\d+)?)\s*pro\b|\bpro\b[^\n]{0,16}\b1m\b|深度研究|deep\s*research/i.test(raw)) {
      return Math.max(24000,Math.min(1000000,Math.round(tiers.pro1m)));
    }
    if (/\b(?:pro|thinking|deep\s*think|2\.5|3(?:\.\d+)?)\b|深度思考|思考|专业|高级/i.test(raw)) {
      return Math.max(24000,Math.min(1000000,Math.round(tiers.pro)));
    }
    return fallback;
  }
  const currentLimit=()=>hasExplicitLimit?userOptions.limit:resolveContextLimitForModel(mode(),{native:isNativeActive()});
  const notify=()=>{for (const fn of listeners) fn();};

  function responseMarkdownBlocks(response) {
    if (ws.contextMemo?.responseMarkdownBlocks) return ws.contextMemo.responseMarkdownBlocks(response);
    if (!response) return [];
    const blocks=[];
    for (const el of response.querySelectorAll(DOM.responseMarkdown)) {
      const owner=el.closest?.(DOM.modelResponse);
      if (owner && owner!==response) continue;
      if (el.closest?.(excludedMdSelector)) continue;
      if (blocks.some(prev=>prev.contains(el))) continue;
      blocks.push(el);
    }
    return blocks;
  }

  function responseMarkdown(response) {
    return responseMarkdownBlocks(response)[0] || null;
  }

  function cleanNodeText(root) {
    if (!root) return '';
    if (!root.querySelector?.(uiSkipSelector)) return root.textContent || '';
    const parts=[];
    const walk=node=>{
      if (!node) return;
      if (node.nodeType===3) {if (node.nodeValue) parts.push(node.nodeValue);return;}
      if (node.nodeType!==1) return;
      if (node.matches?.(uiSkipSelector)) return;
      for (let c=node.firstChild;c;c=c.nextSibling) walk(c);
    };
    walk(root);
    return parts.join('');
  }

  function readyMode() {
    const button=document.getElementById('gemini-office-mode-switch');
    if (!button?.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return null;
    const native=globalThis.GeminiOfficeNative;
    const state=document.documentElement.dataset.goNativeState;
    if (button.dataset.goNativeModeSwitch==='1') {
      if (button.dataset.mode==='chat' && native?.toolMode===false && state==='off') return {toolProvider:'native',pageMode:'chat',toolCount:0};
      if (button.dataset.mode==='tool' && native?.toolMode===true && native.toolCount>0 && (state==='ready' || state==='cached')) {
        return {toolProvider:'native',pageMode:'tools',toolCount:state==='ready'?native.toolCount:0};
      }
    } else {
      const enabled=button.dataset.mode==='tools' && document.querySelector('button[aria-label="MCP Settings - Active"]');
      const disabled=button.dataset.mode==='chat' && document.querySelector('button[aria-label="MCP Settings - Inactive"]');
      if (enabled || disabled) return {toolProvider:'compat',pageMode:enabled?'tools':'chat',toolCount:0};
    }
    return null;
  }
  let announcedFlags, announcing=false, optionsLoaded=false, readyRetryAt=0;
  async function announcePage() {
    if (!optionsLoaded || announcing || Date.now()<readyRetryAt || !document.getElementById('gemini-office-workspace') || !document.querySelector(DOM.editor)) return;
    const mode=readyMode();
    if (!mode) return;
    const effective=currentLimit(), route=tabRoute();
    const automation=globalThis.geminiOfficeAutoOptions?.() || null, signature=JSON.stringify([route,mode,automation,userOptions,effective]);
    if (announcedFlags===signature) return;
    announcing=true;
    const report={type:'go-context:ui-ready',route,...mode,automation,contextLimit:effective,contextAuto:userOptions.auto,contextSemantic:userOptions.semantic};
    try {
      let result=await chrome.runtime.sendMessage(report);
      // Cached catalogs and the compatibility adapter need one live read on the installer's challenge tab.
      if (result?.needsCatalog) {
        const catalog=await chrome.runtime.sendMessage({type:'gemini-office:native',op:'catalog',route});
        const current=readyMode();
        if (!catalog?.ok || !Array.isArray(catalog.tools) || !catalog.tools.length || route!==tabRoute() ||
            current?.pageMode!=='tools' || current.toolProvider!==mode.toolProvider) return;
        result=await chrome.runtime.sendMessage({...report,toolCount:catalog.tools.length});
      }
      if (result?.ok) announcedFlags=signature;
    } catch {} finally {
      readyRetryAt=announcedFlags===signature?0:Date.now()+1500;
      announcing=false;
    }
  }
  [600,2200,7000,18000].forEach(ms=>setTimeout(announcePage,ms));
  const readOptions=o=>{
    const validLimit=!!(o && levels.includes(o.limit));
    const isLegacyUnmarked=validLimit && o.explicitLimit!==true && legacyDefaultLimits.has(o.limit);
    hasExplicitLimit=validLimit && !isLegacyUnmarked && o.explicitLimit!==false;
    return {
      auto:o?.auto!==false,
      semantic:true,
      limit:hasExplicitLimit?o.limit:defaultLimit,
      explicitLimit:hasExplicitLimit
    };
  };
  const message=(type,data)=>chrome.runtime.sendMessage({type:'go-context:'+type,...data});
  function drawNotice() {
    if (!document.body) return;
    const n=noticeNotes || prior;
    const old=n?.sources?.filter(p=>p!==ws.route() && ws.chatRoute(p)) || [];
    const label=notice || (old.length?'已压缩对话':'');
    let box=document.getElementById('gemini-office-compacted');
    if (!label) {box?.remove();noticeKey='';return;}
    const anchor=document.querySelector(DOM.conversationRow) || document.querySelector(DOM.composer);
    if (!anchor?.parentElement) return;
    const stamp=[label,old.join('|'),n?.model?.length || 0,n?.goal || ''].join('|');
    if (!box) {box=document.createElement('details');box.id='gemini-office-compacted';box.dataset.goUi='';noticeKey='';}
    if (box.nextElementSibling!==anchor) anchor.before(box);
    if (noticeKey===stamp) return;
    noticeKey=stamp;
    const summary=document.createElement('summary');summary.textContent=label;
    box.replaceChildren(summary);
    if (n?.goal) {const p=document.createElement('p');p.textContent=n.goal;box.append(p);}
    if (n?.model?.length) {const list=document.createElement('ul');for(const item of n.model) {
      const li=document.createElement('li');li.textContent=item.point;
      li.title=Array.isArray(item.quotes) && item.quotes.length?item.quotes.join(' | '):(item.quote || '');
      list.append(li);
    }box.append(list);}
    for (const p of old.slice(-3)) {const a=document.createElement('a');a.href=location.origin+p;a.textContent=old.length===1?'查看原对话':'查看原对话 '+(old.indexOf(p)+1);box.append(a);}
  }
  function show(label,n=null) {notice=label;noticeNotes=n;drawNotice();}
  function estimate(text) {
    if (!text) return 0;
    // Wave 1 (Arbitration 3): 3-slope calibration: CJK/non-ASCII ~0.75, JSON/code punctuation {}[]":,\ ~0.55, plain ASCII ~0.27.
    let ascii=0,jsonPunct=0,other=0;
    for (const char of text) {
      const code=char.charCodeAt(0);
      if (code>=128) other++;
      else if (code===123 || code===125 || code===91 || code===93 || code===34 || code===58 || code===44 || code===92) jsonPunct++;
      else ascii++;
    }
    return Math.ceil(ascii*0.27+jsonPunct*0.55+other*0.75);
  }
  function estimateRawThoughtTokens(responseEl) {
    if (!responseEl?.querySelectorAll) return 0;
    const nodes=[...responseEl.querySelectorAll(thoughtAllSelector)];
    if (!nodes.length) return 0;
    const topLevel=nodes.filter(el=>{
      const owner=el.closest?.(DOM.modelResponse);
      if (owner && owner!==responseEl) return false;
      return !nodes.some(other=>other!==el && other.contains(el));
    });
    let raw=0;
    for (const el of topLevel) {
      const txt=String(el.textContent || '').trim();
      if (txt) raw+=estimate(txt);
    }
    return raw;
  }
  function estimateThoughtTokens(responseEl) {
    const raw=estimateRawThoughtTokens(responseEl);
    if (raw<=0 || !(THOUGHT_TOKEN_WEIGHT>0)) return 0;
    return Math.min(MAX_THOUGHT_TOKENS_PER_TURN,Math.max(1,Math.round(raw*THOUGHT_TOKEN_WEIGHT)));
  }
  function isHiddenOutsideFold(el) {
    if (!el) return true;
    if (el.hidden || el.getAttribute?.('aria-hidden')==='true') return true;
    if (el.closest?.('[hidden],[data-go-ui],[aria-hidden="true"]')) return true;
    const foldHost=el.closest?.('[data-go-folded],[data-go-chain-hidden]');
    if (foldHost) {
      for (let cur=el; cur && cur!==foldHost; cur=cur.parentElement) {
        if (cur.hidden || cur.getAttribute?.('aria-hidden')==='true') return true;
        if (cur.style?.display==='none' || cur.style?.visibility==='hidden') return true;
      }
      return false;
    }
    if (el.style?.display==='none' || el.style?.visibility==='hidden') return true;
    return el.checkVisibility?.({visibilityProperty:true})===false;
  }
  function visibleImageElements(qEl) {
    if (!qEl) return [];
    const imgs=qEl.querySelectorAll(queryAttachmentImgSelector);
    const visible=[];
    for (const img of imgs) {
      if (isHiddenOutsideFold(img)) continue;
      visible.push(img);
    }
    return visible;
  }
  function countVisibleImageAttachments(qEl) {
    return visibleImageElements(qEl).length;
  }
  function estimateImageTokens(img,qEl=null) {
    let w=Number(img?.naturalWidth || img?.getAttribute?.('width') || img?.dataset?.width || img?.width || 0) || 0;
    let h=Number(img?.naturalHeight || img?.getAttribute?.('height') || img?.dataset?.height || img?.height || 0) || 0;
    const hintText=[
      img?.dataset?.imageSize,
      img?.getAttribute?.('alt'),
      img?.getAttribute?.('title'),
      img?.getAttribute?.('aria-label'),
      img?.getAttribute?.('src')?.slice?.(0,160),
      img?.closest?.(DOM.attachmentRaw)?.getAttribute?.('title')
    ].filter(Boolean).join(' ');
    if (!(w>0 && h>0)) {
      const dm=hintText.match(/\b(\d{2,5})\s*[x×]\s*(\d{2,5})\b/i);
      if (dm) {w=Number(dm[1]) || 0;h=Number(dm[2]) || 0;}
    }
    const isCua=Boolean(
      img?.dataset?.cua==='1' ||
      img?.dataset?.kind==='screenshot' ||
      /gemini-screen-|screenshot|desktop[-_ ]?capture|cua[-_ ]?screen/i.test(hintText) ||
      (qEl && isNativeDeliveredImageReceipt(qEl))
    );
    // Keep 1x1 placeholder / unknown-dimension generic images at legacy 1000-token baseline.
    if (w<=16 || h<=16) return isCua?1290:IMAGE_ATTACHMENT_TOKENS;
    const maxDim=Math.max(w,h);
    const area=w*h;
    if (w<=384 && h<=384) return 258;
    if (maxDim<=1024 && area<=1048576) {
      if (isCua) return 774;
      return maxDim<=768?516:774;
    }
    if (maxDim<=1920 && area<=2304000) {
      if (isCua) return area>=1500000?1548:1290;
      return area>=1500000?1290:1032;
    }
    return isCua?2580:2064;
  }
  function estimateVisibleImageTokens(qEl) {
    const imgs=visibleImageElements(qEl);
    let tokens=0;
    for (const img of imgs) tokens+=estimateImageTokens(img,qEl);
    return {imageCount:imgs.length,imageTokens:tokens};
  }
  const TEXT_EXT_RE=/\.(?:txt|md|markdown|csv|tsv|json|jsonl|xml|html?|ya?ml|py|js|mjs|cjs|ts|tsx|jsx|css|scss|sql|log|ini|cfg|conf|sh|ps1|bat|cmd|java|go|rs|c|cpp|h|hpp|cs)$/i;
  const FILE_NAME_RE=/[^\s\\/:"*?<>|()[\]{}，。；,;]+\.[A-Za-z][A-Za-z0-9]{1,7}/;
  function parseSizeHints(text) {
    const s=String(text || '');
    if (!s) return null;
    let pages=0, bytes=0, chars=0;
    const pm=s.match(/(\d{1,5})\s*(?:页|pages?\b)/i);
    if (pm) pages=Number(pm[1]) || 0;
    const bm=s.match(/(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|Bytes?|B)\b/i);
    if (bm) {
      const n=Number(bm[1]) || 0;
      const u=bm[2].toUpperCase();
      const mult=u==='TB'?1099511627776:u==='GB'?1073741824:u==='MB'?1048576:u==='KB'?1024:1;
      bytes=Math.round(n*mult);
    }
    const cm=s.match(/(\d{3,8})\s*(?:字符|字|chars?\b)/i);
    if (cm) chars=Number(cm[1]) || 0;
    return (pages || bytes || chars)?{pages,bytes,chars}:null;
  }
  function recordKnownFileMeta(nameOrPath,meta) {
    if (!nameOrPath || !meta || typeof meta!=='object') return false;
    const base=String(nameOrPath).replace(/\s*\[sha256:[0-9a-f]+\]$/i,'').trim().split(/[\\/]/).pop()?.toLowerCase() || '';
    if (!base || base.length>200) return false;
    const pages=Number(meta.pages || meta.page_count || meta.total_pages) || 0;
    const chars=Number(meta.chars || meta.total_chars) || 0;
    const bytes=Number(meta.bytes || meta.size || meta.file_size || meta.size_bytes) || 0;
    const rows=Number(meta.rows || meta.data_rows || meta.total_rows) || 0;
    if (!(pages>0 || chars>0 || bytes>0 || rows>0)) return false;
    const prev=knownFileMeta.get(base) || {};
    const next={
      pages:Math.max(prev.pages || 0,pages),
      chars:Math.max(prev.chars || 0,chars),
      bytes:Math.max(prev.bytes || 0,bytes),
      rows:Math.max(prev.rows || 0,rows)
    };
    const changed=next.pages!==prev.pages || next.chars!==prev.chars || next.bytes!==prev.bytes || next.rows!==prev.rows;
    knownFileMeta.set(base,next);
    if (knownFileMeta.size>128) knownFileMeta.delete(knownFileMeta.keys().next().value);
    return changed;
  }
  function recordKnownFileMetaFromReceipt(value) {
    if (!value || typeof value!=='object') return false;
    let changed=false;
    if (typeof value.path==='string') changed=recordKnownFileMeta(value.path,value) || changed;
    if (typeof value.filename==='string') changed=recordKnownFileMeta(value.filename,value) || changed;
    for (const list of [value.results,value.files,value.entries,Array.isArray(value.verified_readback)?value.verified_readback:(value.verified_readback?[value.verified_readback]:[])]) {
      if (!Array.isArray(list)) continue;
      for (const item of list.slice(0,24)) {
        if (item && typeof item==='object') {
          const p=item.path || item.name || item.filename;
          if (typeof p==='string') changed=recordKnownFileMeta(p,item) || changed;
        }
      }
    }
    return changed;
  }
  function estimateFileAttachmentTokens(chip) {
    const labelText=[
      chip?.getAttribute?.('title'),
      chip?.getAttribute?.('aria-label'),
      chip?.querySelector?.('[title]')?.getAttribute?.('title'),
      chip?.querySelector?.('[aria-label]')?.getAttribute?.('aria-label'),
      chip?.textContent
    ].filter(Boolean).join(' ');
    const fileMatch=labelText.match(FILE_NAME_RE);
    const fileName=fileMatch?fileMatch[0]:'';
    const fromKnown=fileName?knownFileMeta.get(fileName.toLowerCase()):null;
    const parsed=parseSizeHints(labelText);
    const attrPages=Number(chip?.getAttribute?.('data-pages') || chip?.dataset?.pages) || 0;
    const attrBytes=Number(chip?.getAttribute?.('data-bytes') || chip?.getAttribute?.('data-size') || chip?.getAttribute?.('data-file-size') || chip?.dataset?.bytes || chip?.dataset?.size) || 0;
    const attrChars=Number(chip?.getAttribute?.('data-chars') || chip?.dataset?.chars) || 0;
    const pages=Math.max(attrPages,parsed?.pages || 0,fromKnown?.pages || 0);
    const chars=Math.max(attrChars,parsed?.chars || 0,fromKnown?.chars || 0);
    const bytes=Math.max(attrBytes,parsed?.bytes || 0,fromKnown?.bytes || 0);
    const rows=fromKnown?.rows || 0;
    let est=FILE_ATTACHMENT_TOKENS;
    if (pages>0) est=Math.max(est,Math.round(pages*1000));
    if (chars>0) est=Math.max(est,Math.ceil(chars/3.2));
    if (bytes>0) {
      const divisor=TEXT_EXT_RE.test(fileName || labelText)?3.5:24;
      est=Math.max(est,Math.ceil(bytes/divisor));
    }
    if (rows>0) est=Math.max(est,Math.round(rows*14));
    return Math.min(MAX_FILE_ATTACHMENT_TOKENS,Math.max(FILE_ATTACHMENT_TOKENS,est));
  }
  function visibleFileAttachmentChips(qEl) {
    if (!qEl) return [];
    if (isNativeDeliveredImageReceipt(qEl) || globalThis.geminiOfficeImageReceipts?.deliveredOnly?.(qEl)) return [];
    const all=[...qEl.querySelectorAll(DOM.attachmentRaw)];
    if (!all.length) return [];
    const leaves=all.filter(el=>!all.some(other=>other!==el && el.contains(other)));
    const visible=[];
    for (const chip of leaves) {
      if (isHiddenOutsideFold(chip)) continue;
      if (chip.querySelector?.('img')) continue;
      const hasMeta=!!(chip.getAttribute?.('title')?.trim() || chip.getAttribute?.('aria-label')?.trim() ||
        chip.querySelector?.('[title],[aria-label],button,svg,canvas,video') || chip.textContent?.trim());
      if (!hasMeta) continue;
      visible.push(chip);
    }
    return visible;
  }
  function countVisibleFileAttachments(qEl) {
    return visibleFileAttachmentChips(qEl).length;
  }
  function extractQueryAttachments(qEl) {
    const refs=[];
    if (!qEl) return refs;
    const nodes=qEl.querySelectorAll(DOM.attachmentChip);
    for (const node of nodes) {
      const labels=[
        node.getAttribute?.('title'),
        node.getAttribute?.('aria-label'),
        node.querySelector?.('img')?.getAttribute?.('alt'),
        node.querySelector?.('[title]')?.getAttribute?.('title'),
        node.querySelector?.('[aria-label]')?.getAttribute?.('aria-label'),
        node.textContent
      ].map(s=>compactLine(s || '')).filter(s=>s && s.length<=200 && !/^(?:remove|移除|删除|关闭|预览|image|图片)$/i.test(s));
      if (labels[0]) refs.push(labels[0]);
    }
    return [...new Set(refs)].slice(0,6);
  }
  function isNativeDeliveredImageReceipt(qEl) {
    const t=qEl?.textContent || '';
    return t.includes('<function_result') && /本地回执 [0-9a-f-]{6,36}-\d+/i.test(t) && t.includes('附件 gemini-screen-');
  }
  function readVirtualizedRowSize(row) {
    if (!row || row.dataset?.goVirt!=='1') return null;
    const rawTokens=row.dataset.goVirtTokens;
    const rawChars=row.dataset.goVirtChars;
    const parsedTokens=rawTokens!==undefined && rawTokens!==''?Number(rawTokens):NaN;
    const parsedChars=rawChars!==undefined && rawChars!==''?Number(rawChars):NaN;
    const count=Number.isFinite(parsedTokens) && parsedTokens>=0
      ? Math.round(parsedTokens)
      : (Number.isFinite(parsedChars) && parsedChars>0 ? Math.ceil(parsedChars*0.42) : 0);
    const chars=Number.isFinite(parsedChars) && parsedChars>=0 ? Math.round(parsedChars) : 0;
    const thoughtTokensGenerated=Math.max(0,Math.round(Number(row.dataset.goVirtThoughtTokens) || 0));
    const imageCount=Math.max(0,Math.round(Number(row.dataset.goVirtImgCount) || 0));
    const fileCount=Math.max(0,Math.round(Number(row.dataset.goVirtFileCount) || 0));
    const imageTokens=Math.max(0,Math.round(Number(row.dataset.goVirtImgTokens) || 0));
    const files=row.dataset.goVirtFiles==='1';
    return {count,chars,files,attachmentRefs:[],imageCount,fileCount,thoughtTokens:0,thoughtTokensGenerated,imageTokens,virtualized:true};
  }
  function rowSize(step) {
    const hit=cache.get(step.row);
    if (hit) return hit;
    const virtHit=readVirtualizedRowSize(step.row);
    if (virtHit) {
      cache.set(step.row,virtHit);
      return virtHit;
    }
    const q=step.q?.querySelector(DOM.queryBodyAny) || step.q;
    const mdBlocks=responseMarkdownBlocks(step.response);
    const qText=cleanNodeText(q);
    let chars=qText.length;
    let count=estimate(qText);
    for (const md of mdBlocks) {
      const mdText=cleanNodeText(md);
      chars+=mdText.length;
      count+=estimate(mdText);
    }
    for (const panel of step.response?.querySelectorAll('.function-results-panel,.function-block') || []) {
      if (!mdBlocks.some(md=>md.contains(panel)) && !panel.parentElement?.closest('.function-block,.function-results-panel')) {
        const panelText=cleanNodeText(panel);
        chars+=panelText.length;
        count+=estimate(panelText);
      }
    }
    const stepThoughtRaw=estimateRawThoughtTokens(step.response);
    const thoughtTokens=THOUGHT_TOKEN_WEIGHT>0 && stepThoughtRaw>0
      ? Math.min(MAX_THOUGHT_TOKENS_PER_TURN,Math.max(1,Math.round(stepThoughtRaw*THOUGHT_TOKEN_WEIGHT)))
      : 0;
    if (thoughtTokens>0) count+=thoughtTokens;
    const {imageCount,imageTokens}=estimateVisibleImageTokens(step.q);
    if (imageTokens>0) count+=imageTokens;
    const fileChips=visibleFileAttachmentChips(step.q);
    const fileCount=fileChips.length;
    for (const chip of fileChips) count+=estimateFileAttachmentTokens(chip);
    const rawFiles=!!(step.q?.querySelector(queryRawFileSelector) ||
      step.q?.querySelector(DOM.attachmentContainer)?.textContent.trim());
    const delivered=!!globalThis.geminiOfficeImageReceipts?.deliveredOnly?.(step.q) || isNativeDeliveredImageReceipt(step.q);
    const files=rawFiles && !delivered;
    const attachmentRefs=files?extractQueryAttachments(step.q):[];
    const result={count,chars,files,attachmentRefs,imageCount,fileCount,thoughtTokens,thoughtTokensGenerated:stepThoughtRaw,imageTokens};
    cache.set(step.row,result);return result;
  }
  function measureStepForVirt(step) {
    if (!step?.row) return null;
    const size=rowSize(step);
    return {
      count:Math.max(0,Math.round(Number(size?.count) || 0)),
      chars:Math.max(0,Math.round(Number(size?.chars) || 0)),
      thoughtTokensGenerated:Math.max(0,Math.round(Number(size?.thoughtTokensGenerated) || 0)),
      files:Boolean(size?.files),
      imageCount:Math.max(0,Math.round(Number(size?.imageCount) || 0)),
      fileCount:Math.max(0,Math.round(Number(size?.fileCount) || 0)),
      imageTokens:Math.max(0,Math.round(Number(size?.imageTokens) || 0))
    };
  }

  function migrateNodeKeyToRowKey(oldKey,rowKey) {
    nodeKeyRows.delete(oldKey);
    if (!oldKey || oldKey===rowKey) return false;
    if (stepThoughtGenerated.has(oldKey)) {
      const oldThought=stepThoughtGenerated.get(oldKey) || 0;
      stepThoughtGenerated.delete(oldKey);
      if (!stepThoughtGenerated.has(rowKey)) {
        stepThoughtGenerated.set(rowKey,oldThought);
      } else {
        const existingThought=stepThoughtGenerated.get(rowKey) || 0;
        thoughtTokensGenerated=Math.max(0,thoughtTokensGenerated-Math.min(oldThought,existingThought));
        stepThoughtGenerated.set(rowKey,Math.max(oldThought,existingThought));
      }
    }
    if (!stepHighest.has(oldKey)) return false;
    const oldVal=stepHighest.get(oldKey) || 0;
    stepHighest.delete(oldKey);
    if (!stepHighest.has(rowKey)) {
      stepHighest.set(rowKey,oldVal);
    } else {
      const existing=stepHighest.get(rowKey) || 0;
      total=Math.max(0,total-Math.min(oldVal,existing));
      stepHighest.set(rowKey,Math.max(oldVal,existing));
    }
    return true;
  }
  function stepQuerySig(step) {
    return clean(step?.q?.textContent || '').slice(0,160);
  }
  function stableStepKey(g,step,idx) {
    if (step?.row) {
      const prevKey=rowStableKeys.get(step.row);
      if (step.row.id) {
        const rowKey=route+'|row:'+step.row.id;
        // P1-22: Migrate stepHighest peak from temporary node:N key to row:<id> without double-counting total.
        if (prevKey && prevKey!==rowKey) {
          migrateNodeKeyToRowKey(prevKey,rowKey);
        } else if (!prevKey && nodeKeyRows.size) {
          // Angular DOM remount: an optimistic connected no-id row was detached and replaced by a new id'd row.
          const curSig=stepQuerySig(step);
          const curGroupKey=g?.key || '';
          let matchedNodeKey='';
          for (const [nk,meta] of nodeKeyRows) {
            const sameSlot=Boolean(curGroupKey) && meta.groupKey===curGroupKey && meta.idx===idx;
            const remounted=meta.wasConnected && meta.row?.isConnected===false;
            if (!sameSlot && !remounted) continue;
            const sigMatch=sameSlot ||
              (curSig && meta.sig && (meta.sig===curSig || curSig.startsWith(meta.sig.slice(0,48)) || meta.sig.startsWith(curSig.slice(0,48)))) ||
              (!curSig && !meta.sig);
            if (sigMatch) {matchedNodeKey=nk;break;}
          }
          if (matchedNodeKey) migrateNodeKeyToRowKey(matchedNodeKey,rowKey);
        }
        rowStableKeys.set(step.row,rowKey);
        return rowKey;
      }
      if (prevKey) {
        if (!nodeKeyRows.has(prevKey)) {
          nodeKeyRows.set(prevKey,{row:step.row,wasConnected:step.row.isConnected===true,groupKey:g?.key || '',idx,sig:stepQuerySig(step)});
        }
        return prevKey;
      }
      const nodeKey=route+'|node:'+(++rowKeySeq);
      rowStableKeys.set(step.row,nodeKey);
      nodeKeyRows.set(nodeKey,{row:step.row,wasConnected:step.row.isConnected===true,groupKey:g?.key || '',idx,sig:stepQuerySig(step)});
      return nodeKey;
    }
    const baseKey=String(g?.key || '').replace('|partial|','|');
    return baseKey+'|s:'+idx;
  }

  function isSignalReceiptObj(value) {
    if (!value || typeof value!=='object') return false;
    if (value.ok===false || (typeof value.error==='string' && value.error.trim()) ||
        value.status==='error' || value.status==='failed') return true;
    if (value.verified===false) return true;
    if (value.verified===true && typeof value.path==='string' && value.path) return true;
    if (Array.isArray(value.files) && value.files.length) return true;
    if (typeof value.成品路径==='string' && value.成品路径) return true;
    if (Array.isArray(value.steps) || value.cleared===true) return true;
    if (typeof value.action==='string' && mutatingActionRe.test(value.action)) return true;
    if (typeof value.job_id==='string' && value.job_id) return true;
    if (typeof value.request_id==='string' && value.request_id) return true;
    if (typeof value.mutation_id==='string' && value.mutation_id) return true;
    return false;
  }

  function isErrorOrUnverifiedReceiptObj(value) {
    if (!value || typeof value!=='object') return false;
    return value.ok===false || (typeof value.error==='string' && value.error.trim()) ||
      value.status==='error' || value.status==='failed' || value.verified===false;
  }

  // Full-session evidence index: sessionStorage keeps a bounded 48KB quick-restore copy, while the complete
  // per-route index lives in memory and IndexedDB, so mid-chat turns are never starved out of verification.
  const EVIDENCE_DB='GeminiOfficeContextEvidenceV1';
  let evidenceDbPromise=null, evidenceIdbTimer=null, sessionRestoredKeys=new Set();
  let evidenceHydrationPromise=null, evidenceHydratingRoute='', evidenceHydratedRoute='', lastIdbPruneAt=0;
  function evidenceDb() {
    if (typeof indexedDB==='undefined' || !indexedDB?.open) return Promise.resolve(null);
    if(evidenceDbPromise)return evidenceDbPromise;
    let ready;
    const opening=evidenceDbPromise=new Promise(resolve=>{ready=resolve;});
    const reset=()=>{if(evidenceDbPromise===opening)evidenceDbPromise=null;};
    const failed=()=>{reset();ready(null);};
    try {
      const req=indexedDB.open(EVIDENCE_DB,1);
      req.onupgradeneeded=()=>{try {req.result.createObjectStore('routes',{keyPath:'route'});} catch {}};
      req.onsuccess=()=>{
        const db=req.result;
        if(evidenceDbPromise!==opening){db.close();return;}
        db.onclose=reset;
        db.onversionchange=()=>{reset();db.close();};
        ready(db);
      };
      req.onerror=req.onblocked=failed;
    } catch {failed();}
    return opening;
  }
  // P2-05: Bound GeminiOfficeContextEvidenceV1 by TTL (7d) and max route count (24) so IDB never grows unbounded.
  async function pruneEvidenceIdb(dbArg=null,now=Date.now(),keepRoute='') {
    const db=dbArg || await evidenceDb();
    if (!db) return 0;
    let all=[];
    try {
      all=await new Promise(res=>{
        const store=db.transaction('routes','readonly').objectStore('routes');
        if (typeof store.getAll==='function') {
          const r=store.getAll();
          r.onsuccess=()=>res(Array.isArray(r.result)?r.result:[]);
          r.onerror=()=>res([]);
          return;
        }
        if (typeof store.openCursor==='function') {
          const rows=[];
          const r=store.openCursor();
          r.onsuccess=()=>{
            const cur=r.result;
            if (cur) {rows.push(cur.value);cur.continue();}
            else res(rows);
          };
          r.onerror=()=>res(rows);
          return;
        }
        res([]);
      });
    } catch {return 0;}
    const toDelete=[];
    const live=[];
    for (const rec of all) {
      const rKey=rec?.route;
      if (!rKey) continue;
      const ts=Number(rec.savedAt) || 0;
      const expired=!ts || now-ts>EVIDENCE_IDB_TTL_MS;
      if (expired && rKey!==keepRoute) toDelete.push(rKey);
      else live.push({route:rKey,savedAt:ts});
    }
    if (live.length>EVIDENCE_IDB_MAX_ROUTES) {
      const evictable=live.filter(x=>x.route!==keepRoute).sort((a,b)=>a.savedAt-b.savedAt);
      const excess=live.length-EVIDENCE_IDB_MAX_ROUTES;
      for (const item of evictable.slice(0,excess)) toDelete.push(item.route);
    }
    if (!toDelete.length) return 0;
    try {
      await new Promise(res=>{
        const tx=db.transaction('routes','readwrite');
        const store=tx.objectStore('routes');
        for (const k of toDelete) {try {store.delete(k);} catch {}}
        tx.oncomplete=()=>res();
        tx.onerror=tx.onabort=()=>res();
        // Mock IDBs without tx.oncomplete resolve asynchronously on microtask.
        if (typeof tx.oncomplete!=='function' && !('oncomplete' in tx)) res();
        else setTimeout(res,25);
      });
    } catch {}
    return toDelete.length;
  }
  function persistEvidenceIdb() {
    clearTimeout(evidenceIdbTimer);
    const forRoute=route;
    evidenceIdbTimer=setTimeout(async()=>{
      if (forRoute!==route || !ws.chatRoute(forRoute) || !evidenceByGroup.size) return;
      const db=await evidenceDb();
      if (!db || forRoute!==route) return;
      const now=Date.now();
      try {
        const entries=[...evidenceByGroup.entries()].map(([k,v])=>({key:k,order:v.order,highTrustTexts:v.highTrustTexts,texts:v.texts}));
        db.transaction('routes','readwrite').objectStore('routes').put({route:forRoute,savedAt:now,entries});
        if (!lastIdbPruneAt || now-lastIdbPruneAt>=10*60000) {
          lastIdbPruneAt=now;
          void pruneEvidenceIdb(db,now,forRoute).catch(()=>{});
        }
      } catch {}
    },700);
  }
  async function hydrateEvidenceIdb(forRoute) {
    const db=await evidenceDb();
    if (!db || forRoute!==route) return 0;
    let rec=null;
    try {
      rec=await new Promise(res=>{
        const r=db.transaction('routes','readonly').objectStore('routes').get(forRoute);
        r.onsuccess=()=>res(r.result);r.onerror=()=>res(null);
      });
    } catch {return 0;}
    if (forRoute!==route) return 0;
    const now=Date.now();
    if (rec && Number.isFinite(rec.savedAt) && now-rec.savedAt>EVIDENCE_IDB_TTL_MS) {
      try {db.transaction('routes','readwrite').objectStore('routes').delete(forRoute);} catch {}
      return 0;
    }
    if (!Array.isArray(rec?.entries)) return 0;
    let added=0;
    for (const item of rec.entries) {
      if (!item?.key) continue;
      // Fresh in-page records win; trimmed sessionStorage copies are upgraded to the full IndexedDB copy.
      if (evidenceByGroup.has(item.key) && !sessionRestoredKeys.has(item.key)) continue;
      const order=Number(item.order) || ++evidenceSeq;
      if (order>evidenceSeq) evidenceSeq=order;
      evidenceByGroup.set(item.key,{order,
        highTrustTexts:Array.isArray(item.highTrustTexts)?item.highTrustTexts:[],
        texts:Array.isArray(item.texts)?item.texts:[]});
      sessionRestoredKeys.delete(item.key);
      added++;
    }
    if (added) {
      evidenceByGroup=new Map([...evidenceByGroup.entries()].sort((a,b)=>a[1].order-b[1].order));
      revision++;preparedNotes=null;
    }
    return added;
  }
  function isEvidenceHydrated(forRoute=route) {
    if (!ws.chatRoute(forRoute)) return true;
    if (typeof indexedDB==='undefined' || !indexedDB?.open) return true;
    return evidenceHydratedRoute===forRoute;
  }
  function ensureEvidenceHydrated(forRoute=route) {
    if (!forRoute || !ws.chatRoute(forRoute)) return Promise.resolve(0);
    if (typeof indexedDB==='undefined' || !indexedDB?.open) {
      if (forRoute===route) evidenceHydratedRoute=forRoute;
      return Promise.resolve(0);
    }
    if (evidenceHydratedRoute===forRoute) return Promise.resolve(0);
    if (evidenceHydrationPromise && evidenceHydratingRoute===forRoute) return evidenceHydrationPromise;
    evidenceHydratingRoute=forRoute;
    let timerId=null;
    const job=Promise.race([
      hydrateEvidenceIdb(forRoute).catch(()=>0),
      new Promise(res=>{timerId=setTimeout(()=>res(0),3000);})
    ]).finally(()=>{
      clearTimeout(timerId);
      if (evidenceHydratingRoute===forRoute) {evidenceHydrationPromise=null;evidenceHydratingRoute='';}
      if (route===forRoute) {
        evidenceHydratedRoute=forRoute;
        if (ws.contextMemo?.ticket) wake(0);
      }
    });
    evidenceHydrationPromise=job;
    return job;
  }

  function restoreEvidenceCache(forRoute) {
    evidenceByGroup=new Map();
    evidenceSeq=0;
    sessionRestoredKeys=new Set();
    evidenceHydrationPromise=null;
    evidenceHydratingRoute='';
    evidenceHydratedRoute='';
    if (!ws.chatRoute(forRoute)) return;
    if (typeof indexedDB==='undefined' || !indexedDB?.open) {
      evidenceHydratedRoute=forRoute;
    } else {
      void ensureEvidenceHydrated(forRoute).catch(()=>{});
    }
    try {
      const raw=sessionStorage.getItem(evidencePrefix+forRoute);
      if (!raw) return;
      const saved=JSON.parse(raw);
      if (!Array.isArray(saved)) return;
      for (const item of saved) {
        if (!item?.key) continue;
        const order=Number(item.order) || ++evidenceSeq;
        if (order>evidenceSeq) evidenceSeq=order;
        evidenceByGroup.set(item.key,{
          order,
          highTrustTexts:Array.isArray(item.highTrustTexts)?item.highTrustTexts:[],
          texts:Array.isArray(item.texts)?item.texts:[]
        });
        sessionRestoredKeys.add(item.key);
      }
    } catch {}
  }

  function trimEvidenceEntries(rawEntries,maxBytes=48000) {
    let entries=rawEntries.map(e=>({
      key:e.key,
      order:e.order,
      highTrustTexts:[...(e.highTrustTexts || [])],
      texts:[...(e.texts || [])]
    }));
    // Non-overlapping head + tail cap only when length exceeds 48 (fixes <=48 duplication bug).
    if (entries.length>48) {
      const head=entries.slice(0,12);
      const tail=entries.slice(Math.max(12,entries.length-36));
      entries=head.concat(tail);
    }
    let encoded=JSON.stringify(entries);
    if (encoded.length<=maxBytes) return encoded;
    // Drop middle entries while preserving first 2 anchor turns and newest tail turns.
    while (encoded.length>maxBytes && entries.length>4) {
      entries.splice(2,1);
      encoded=JSON.stringify(entries);
    }
    if (encoded.length<=maxBytes) return encoded;
    // Progressively shrink string lengths inside remaining entries so storage write never skips silently.
    for (const strCap of [1200,600,300,140]) {
      entries=entries.map(e=>({
        ...e,
        highTrustTexts:e.highTrustTexts.slice(0,4).map(t=>t.length>strCap?t.slice(0,strCap):t),
        texts:e.texts.slice(0,3).map(t=>t.length>strCap?t.slice(0,strCap):t)
      }));
      encoded=JSON.stringify(entries);
      if (encoded.length<=maxBytes) return encoded;
    }
    while (encoded.length>maxBytes && entries.length>1) {
      entries.shift();
      encoded=JSON.stringify(entries);
    }
    return encoded;
  }

  function persistEvidenceCache() {
    if (!ws.chatRoute(route) || !evidenceByGroup.size) return;
    try {
      const entries=[...evidenceByGroup.entries()].map(([k,v])=>({key:k,order:v.order,highTrustTexts:v.highTrustTexts,texts:v.texts}));
      const encoded=trimEvidenceEntries(entries,48000);
      if (encoded.length<=56000) sessionStorage.setItem(evidencePrefix+route,encoded);
    } catch {}
    persistEvidenceIdb();
  }

  function recordGroupEvidence(g,steps) {
    if (!g?.key) return;
    if (ws.contextMemo?.isPrompt?.(g.label)) return;
    // Preserve already-recorded evidence when offscreen DOM virtualization has detached all steps in this group.
    if (Array.isArray(steps) && steps.length && steps.every(s=>s?.row?.dataset?.goVirt==='1') && evidenceByGroup.has(g.key)) {
      return false;
    }
    const existing=evidenceByGroup.get(g.key);
    const order=existing?existing.order:++evidenceSeq;
    const highTrustTexts=[], texts=[], seenHigh=new Set(), seenText=new Set();
    let totalBudget=6800;
    const push=(arr,seen,text,cap)=>{
      const s=compactLine(text);
      if (!s || totalBudget<=0 || cap<=0) return 0;
      const piece=s.slice(0,Math.min(cap,totalBudget));
      if (!piece || seen.has(piece)) return 0;
      seen.add(piece);
      arr.push(piece);
      totalBudget-=piece.length;
      return piece.length;
    };

    // 1. Always reserve budget for the human prompt first (up to 1200 chars).
    const label=ws.original(g.label || '');
    if (label) push(highTrustTexts,seenHigh,label,1200);

    // 2. Always reserve budget for the final publishedAnswer (or final step's prose) so multi-step tool groups never lose it.
    let answerBudget=2200;
    let finalAnswerStep=null;
    for (let i=steps.length-1;i>=0;i--) {
      const resp=steps[i]?.response;
      if (!resp) continue;
      const ans=ws.publishedAnswer?.(resp);
      if (ans) {
        finalAnswerStep=steps[i];
        answerBudget-=push(texts,seenText,ans,answerBudget);
        if (answerBudget>120 && resp.querySelector?.('table,td,th,li') && ws.contextMemo?.extractIntermediateProse) {
          const delim=ws.contextMemo.extractIntermediateProse(resp);
          if (delim) answerBudget-=push(texts,seenText,delim,answerBudget);
        }
        break;
      }
    }
    if (!finalAnswerStep && steps.length && ws.contextMemo?.extractIntermediateProse) {
      for (let i=steps.length-1;i>=0;i--) {
        const prose=ws.contextMemo.extractIntermediateProse(steps[i]?.response);
        if (prose) {answerBudget-=push(texts,seenText,prose,answerBudget);break;}
      }
    }

    // 3. Reserve budget for error / mutating / artifact-producing receipts across ALL steps (newest first).
    let signalBudget=2400;
    const routineReceipts=[];
    const extractStepReceipts=step=>ws.contextMemo?.extractReceiptEvidence
      ? ws.contextMemo.extractReceiptEvidence(step.q)
      : extractReceiptPayloads(step.q);
    let fileMetaUpdated=false;
    for (let i=steps.length-1;i>=0;i--) {
      const step=steps[i];
      const rawList=extractReceiptPayloads(step.q);
      let hasSignal=false;
      for (const raw of rawList) {
        const parsed=parseReceiptJson(raw);
        if (parsed && typeof parsed==='object') {
          if (recordKnownFileMetaFromReceipt(parsed)) fileMetaUpdated=true;
          if (isSignalReceiptObj(parsed)) hasSignal=true;
        }
      }
      const evList=extractStepReceipts(step);
      if (hasSignal) {
        for (const r of evList) {
          if (signalBudget<=0 || totalBudget<=0) break;
          signalBudget-=push(highTrustTexts,seenHigh,r,Math.min(1200,signalBudget));
        }
      } else if (evList.length) {
        routineReceipts.push({idx:i,evList});
      }
    }

    // 4. Backfill remaining budget with routine receipts (newest + earliest) and earlier intermediate prose.
    if (totalBudget>0 && routineReceipts.length) {
      const orderedRoutine=routineReceipts.length>2
        ? [routineReceipts[0],routineReceipts.at(-1),...routineReceipts.slice(1,-1)]
        : routineReceipts;
      for (const item of orderedRoutine) {
        for (const r of item.evList) {
          if (totalBudget<=0) break;
          push(highTrustTexts,seenHigh,r,Math.min(900,totalBudget));
        }
        if (totalBudget<=0) break;
      }
    }
    if (totalBudget>0 && ws.contextMemo?.extractIntermediateProse) {
      for (let i=steps.length-1;i>=0;i--) {
        if (steps[i]===finalAnswerStep || totalBudget<=0) continue;
        const prose=ws.contextMemo.extractIntermediateProse(steps[i]?.response);
        if (prose) push(texts,seenText,prose,Math.min(800,totalBudget));
      }
    }

    if (!highTrustTexts.length && !texts.length) return fileMetaUpdated;
    evidenceByGroup.set(g.key,{order,highTrustTexts,texts});
    sessionRestoredKeys.delete(g.key);
    if (evidenceByGroup.size>MAX_EVIDENCE_GROUPS) {
      const keys=[...evidenceByGroup.keys()];
      const keep=new Set([...keys.slice(0,40),...keys.slice(-(MAX_EVIDENCE_GROUPS-40))]);
      for (const k of keys) if (!keep.has(k)) evidenceByGroup.delete(k);
    }
    return fileMetaUpdated;
  }

  function cachedEvidence(forRoute,excludeKeys,memoKey='') {
    if (forRoute!==route || !evidenceByGroup.size) return [];
    const cutoff=memoKey && evidenceByGroup.has(memoKey)?evidenceByGroup.get(memoKey).order:Infinity;
    const out=[];
    for (const [k,entry] of evidenceByGroup) {
      if (excludeKeys?.has(k) || entry.order>=cutoff) continue;
      out.push(entry);
    }
    return out;
  }

  function tokenMeterStorageKey(acct,forRoute) {
    return tokenMeterPrefix+(acct || 'local')+'|'+forRoute;
  }
  function applyRestoredTokenMeter(record,forRoute) {
    if (!record || record.v!==1 || record.route!==forRoute || route!==forRoute) return false;
    let changed=false;
    const ephemeralNodeKeyRe=/\|node:\d+$/;
    let skippedNodeTotal=0;
    if (Array.isArray(record.stepHighest)) {
      for (const entry of record.stepHighest) {
        if (!Array.isArray(entry) || typeof entry[0]!=='string') continue;
        const sk=entry[0], cnt=Number(entry[1]);
        if (!Number.isFinite(cnt) || cnt<=0) continue;
        if (ephemeralNodeKeyRe.test(sk)) {
          skippedNodeTotal+=cnt;
          continue;
        }
        const prev=stepHighest.get(sk) || 0;
        if (!stepHighest.has(sk)) {
          stepHighest.set(sk,cnt);
          total+=cnt;
          changed=true;
        } else if (cnt>prev) {
          stepHighest.set(sk,cnt);
          total+=cnt-prev;
          changed=true;
        }
      }
    }
    if (Array.isArray(record.highest)) {
      for (const entry of record.highest) {
        if (!Array.isArray(entry) || typeof entry[0]!=='string') continue;
        const gk=entry[0], units=Number(entry[1]);
        if (!Number.isFinite(units) || units<=0) continue;
        if (!highest.has(gk)) {
          highest.set(gk,units);
          changed=true;
        }
      }
    }
    let currentStepSum=0;
    for (const v of stepHighest.values()) currentStepSum+=v;
    const rawSavedTotal=Number.isFinite(Number(record.total))?Math.max(0,Math.round(Number(record.total))):0;
    const savedTotal=Math.max(0,rawSavedTotal-skippedNodeTotal);
    if ((record.overflowed===true || (!record.stepHighest?.length && savedTotal>0)) && savedTotal>0) {
      const gap=Math.max(0,savedTotal-currentStepSum);
      if (gap>meterBaseline) {
        total+=gap-meterBaseline;
        meterBaseline=gap;
        changed=true;
      }
      if (record.fromStepLessHydration && gap>0) {
        hydratedBaselinePending=Math.max(hydratedBaselinePending,gap);
        const savedGroups=Math.max(
          Number.isSafeInteger(record.groupCount)?record.groupCount:0,
          Array.isArray(record.highest)?record.highest.length:0
        );
        const unmeasuredSlots=Math.max(0,savedGroups-stepHighest.size);
        hydratedRemainingSlots=Math.max(hydratedRemainingSlots,unmeasuredSlots || savedGroups || 1);
        if (Array.isArray(record.highest)) {
          for (const entry of record.highest) {
            if (Array.isArray(entry) && typeof entry[0]==='string' && !entry[0].startsWith('hydrated:')) {
              hydratedGroupKeys.add(entry[0]);
            }
          }
        }
      }
    }
    if (changed) {
      const limitNow=currentLimit();
      const signature=[route,total,highest.size,hasFiles,hasNamedAttachments,userOptions.auto,limitNow,early,ws.contextMemo?.state,ws.contextMemo?.ticket?.id,canRetry()].join('|');
      if (signature!==lastSignal) {lastSignal=signature;notify();}
    }
    return changed;
  }
  function restoreTokenMeterSync(forRoute) {
    if (!ws.chatRoute(forRoute)) return false;
    try {
      const raw=sessionStorage.getItem(tokenMeterPrefix+forRoute);
      if (!raw) return false;
      return applyRestoredTokenMeter(JSON.parse(raw),forRoute);
    } catch { return false; }
  }
  async function restoreTokenMeter(forRoute=route) {
    if (!ws.chatRoute(forRoute) || !chrome.storage?.local?.get) return false;
    try {
      const acct=(await ws.history?.identity?.().catch(()=>'')) || (await resolveAccount(true).catch(()=>'')) || '';
      if (route!==forRoute) return false;
      meterAccount=acct;
      const keys=acct?[tokenMeterStorageKey(acct,forRoute),tokenMeterStorageKey('local',forRoute)]:[tokenMeterStorageKey('local',forRoute)];
      const saved=await chrome.storage.local.get(keys);
      if (route!==forRoute) return false;
      const candidates=keys.map(k=>saved?.[k]).filter(r=>r && r.v===1 && r.route===forRoute);
      if (!candidates.length) return false;
      candidates.sort((a,b)=>(Number(b.updatedAt)||0)-(Number(a.updatedAt)||0));
      return applyRestoredTokenMeter(candidates[0],forRoute);
    } catch { return false; }
  }
  async function writeTokenMeterNow(snapRoute) {
    if (!ws.chatRoute(snapRoute) || route!==snapRoute || total<=0) return;
    const stepEntries=[...stepHighest.entries()];
    const record={
      v:1,
      route:snapRoute,
      account:meterAccount || '',
      total,
      overflowed:stepEntries.length>TOKEN_METER_MAX_STEPS,
      highest:[...highest.entries()].slice(-TOKEN_METER_MAX_GROUPS),
      stepHighest:stepEntries.slice(-TOKEN_METER_MAX_STEPS),
      updatedAt:Date.now()
    };
    try {sessionStorage.setItem(tokenMeterPrefix+snapRoute,JSON.stringify(record));} catch {}
    if (!chrome.storage?.local?.set) return;
    try {
      const acct=meterAccount || (await ws.history?.identity?.().catch(()=>'')) || '';
      if (acct && !meterAccount) meterAccount=acct;
      const storageKey=tokenMeterStorageKey(acct,snapRoute);
      await chrome.storage.local.set({[storageKey]:{...record,account:acct}});
      if (typeof chrome.storage.local.getKeys==='function') {
        const allKeys=(await chrome.storage.local.getKeys()).filter(k=>k.startsWith(tokenMeterPrefix));
        if (allKeys.length>TOKEN_METER_MAX_ROUTES) {
          const entries=await chrome.storage.local.get(allKeys);
          const stale=allKeys.filter(k=>k!==storageKey)
            .sort((a,b)=>(Number(entries[a]?.updatedAt)||0)-(Number(entries[b]?.updatedAt)||0))
            .slice(0,allKeys.length-TOKEN_METER_MAX_ROUTES);
          if (stale.length) await chrome.storage.local.remove(stale).catch(()=>{});
        }
      }
    } catch {}
  }
  function scheduleRunLedger(snapRoute,immediate=false) {
    if (!ws.chatRoute(snapRoute) || total<=0) return;
    const CLOSED_RUN_PHASES=new Set(['completed','answered','closed','failed','stopped','cancelled','partial','waiting_user']);
    const canSyncRunLedger=(nat,expectedRoute,expectedRunId)=>{
      if (!nat || !expectedRunId || nat.runId!==expectedRunId) return false;
      if (nat.stopped===true || nat.isObserver===true) return false;
      if (nat.phase && CLOSED_RUN_PHASES.has(String(nat.phase))) return false;
      const ownerRoute=typeof nat.route==='string'?nat.route:'';
      if (!ownerRoute || ownerRoute!==expectedRoute) return false;
      return true;
    };
    const sendRunLedgerNow=(expectedRoute,expectedRunId)=>{
      const liveNative=globalThis.GeminiOfficeNative;
      if (route!==expectedRoute || !canSyncRunLedger(liveNative,expectedRoute,expectedRunId)) return;
      if (!chrome.runtime?.id || !chrome.runtime?.sendMessage) return;
      meterJournalLastAt=Date.now();
      meterJournalLastPhase=String(liveNative?.phase || '');
      meterJournalLastRunId=expectedRunId;
      void chrome.runtime.sendMessage({
        type:'gemini-office:native',op:'run_journal',action:'upsert',
        run_id:expectedRunId,chat_route:expectedRoute,
        token_ledger:tokenLedgerSnapshot(expectedRoute)
      }).catch(()=>{});
    };
    const nativeApi=globalThis.GeminiOfficeNative;
    const activeRunId=nativeApi?.runId;
    if (immediate) {
      clearTimeout(meterJournalTimer);meterJournalTimer=null;
      if (canSyncRunLedger(nativeApi,snapRoute,activeRunId)) {
        sendRunLedgerNow(snapRoute,activeRunId);
      }
      return;
    }
    if (canSyncRunLedger(nativeApi,snapRoute,activeRunId) && chrome.runtime?.id && chrome.runtime?.sendMessage) {
      if (meterJournalLastRunId && meterJournalLastRunId!==activeRunId) {
        clearTimeout(meterJournalTimer);meterJournalTimer=null;
        meterJournalLastAt=0;
        meterJournalLastPhase='';
        meterJournalLastRunId='';
      }
      const curPhase=String(nativeApi?.phase || '');
      const phaseChanged=Boolean(meterJournalLastRunId===activeRunId && meterJournalLastPhase && curPhase && curPhase!==meterJournalLastPhase);
      if (phaseChanged) {
        clearTimeout(meterJournalTimer);meterJournalTimer=null;
        sendRunLedgerNow(snapRoute,activeRunId);
      } else {
        if (!meterJournalLastRunId) {
          meterJournalLastRunId=activeRunId;
          meterJournalLastPhase=curPhase;
        } else if (!meterJournalLastPhase && curPhase) {
          meterJournalLastPhase=curPhase;
        }
        if (!meterJournalTimer) {
          const elapsed=meterJournalLastAt ? Math.max(0,Date.now()-meterJournalLastAt) : -1;
          const delayMs=elapsed<0
            ? TOKEN_JOURNAL_MIN_INTERVAL_MS
            : Math.max(2000,TOKEN_JOURNAL_MIN_INTERVAL_MS-elapsed);
          const timer=setTimeout(()=>{
            if(meterJournalTimer!==timer)return;
            meterJournalTimer=null;
            sendRunLedgerNow(snapRoute,activeRunId);
          },delayMs);
          meterJournalTimer=timer;
        }
      }
    }
  }
  function persistTokenMeter(immediate=false) {
    const snapRoute=route;
    if (!ws.chatRoute(snapRoute) || total<=0) return Promise.resolve();
    scheduleRunLedger(snapRoute,immediate);
    if (immediate) {
      clearTimeout(meterPersistTimer);meterPersistTimer=null;
      return writeTokenMeterNow(snapRoute);
    }
    const streaming=Boolean(typeof document!=='undefined' && document.querySelector?.(busy));
    if (streaming) {
      if (!meterPersistTimer) {
        meterPersistTimer=setTimeout(()=>{
          meterPersistTimer=null;
          void writeTokenMeterNow(snapRoute);
        },2500);
      }
    } else {
      try {
        const stepEntries=[...stepHighest.entries()];
        sessionStorage.setItem(tokenMeterPrefix+snapRoute,JSON.stringify({
          v:1,route:snapRoute,account:meterAccount || '',total,
          overflowed:stepEntries.length>TOKEN_METER_MAX_STEPS,
          highest:[...highest.entries()].slice(-TOKEN_METER_MAX_GROUPS),
          stepHighest:stepEntries.slice(-TOKEN_METER_MAX_STEPS),
          updatedAt:Date.now()
        }));
      } catch {}
      clearTimeout(meterPersistTimer);
      meterPersistTimer=setTimeout(()=>{
        meterPersistTimer=null;
        void writeTokenMeterNow(snapRoute);
      },250);
    }
    return Promise.resolve();
  }
  function tokenLedgerSnapshot(forRoute=route) {
    const snapRoute=forRoute || route;
    const stepEntries=[...stepHighest.entries()];
    const maxLedgerSteps=128;
    const turnEntries=[...highest.entries()].slice(-TOKEN_METER_MAX_GROUPS);
    const turns=turnEntries.map(([key,tokens],idx)=>({
      turn:idx+1,
      key:String(key).slice(0,80),
      tokens:Math.max(0,Math.round(Number(tokens) || 0))
    }));
    const stepFingerprints=stepEntries.slice(-maxLedgerSteps).map(([k,v])=>[String(k).slice(0,120),Math.max(0,Math.round(Number(v) || 0))]);
    return {
      total:Math.max(0,Math.round(total || 0)),
      turns,
      turn_count:highest.size,
      group_count:highest.size,
      step_highest:stepFingerprints,
      limit:currentLimit(),
      route:snapRoute,
      overflowed:stepEntries.length>maxLedgerSteps,
      updated_at:Date.now()
    };
  }
  function hydrateTokenLedger(ledger,forRoute=route) {
    if (!ledger || typeof ledger!=='object' || !ws.chatRoute(forRoute) || route!==forRoute) return false;
    const savedTotal=Math.max(0,Math.round(Number(ledger.total ?? ledger.tokens) || 0));
    const turnArr=Array.isArray(ledger.turns)?ledger.turns:[];
    const highestEntries=[];
    for (let i=0;i<turnArr.length;i++) {
      const entry=turnArr[i];
      if (typeof entry==='number' && Number.isFinite(entry) && entry>0) {
        highestEntries.push(['hydrated:'+(i+1),Math.round(entry)]);
      } else if (entry && typeof entry==='object') {
        const k=typeof entry.key==='string' && entry.key.trim()?entry.key.trim().slice(0,80):('hydrated:'+(entry.turn || (i+1)));
        const tok=Math.max(0,Math.round(Number(entry.tokens ?? entry.total ?? entry.count) || 0));
        if (tok>0) highestEntries.push([k,tok]);
      }
    }
    const rawStepList=Array.isArray(ledger.step_highest)?ledger.step_highest:(Array.isArray(ledger.row_fingerprints)?ledger.row_fingerprints:[]);
    const stepEntries=[];
    for (const entry of rawStepList) {
      if (Array.isArray(entry) && typeof entry[0]==='string' && entry[0].trim()) {
        const tok=Math.max(0,Math.round(Number(entry[1]) || 0));
        if (tok>0) stepEntries.push([entry[0].trim().slice(0,120),tok]);
      } else if (entry && typeof entry==='object' && typeof entry.key==='string' && entry.key.trim()) {
        const tok=Math.max(0,Math.round(Number(entry.tokens ?? entry.count) || 0));
        if (tok>0) stepEntries.push([entry.key.trim().slice(0,120),tok]);
      }
    }
    const intTurns=Number.isSafeInteger(ledger.group_count)?ledger.group_count
      :(Number.isSafeInteger(ledger.turn_count)?ledger.turn_count:(Number.isSafeInteger(ledger.turns)?ledger.turns:0));
    if (!highestEntries.length && intTurns>0 && savedTotal>0) {
      const perTurn=Math.max(1,Math.round(savedTotal/intTurns));
      for (let i=0;i<Math.min(intTurns,TOKEN_METER_MAX_GROUPS);i++) highestEntries.push(['hydrated:'+(i+1),perTurn]);
    }
    if (!savedTotal && !highestEntries.length && !stepEntries.length) return false;
    const hasStepFingerprints=stepEntries.length>0;
    const isOverflowed=hasStepFingerprints ? Boolean(ledger.overflowed) : true;
    return applyRestoredTokenMeter({
      v:1,
      route:forRoute,
      total:savedTotal,
      overflowed:isOverflowed,
      fromStepLessHydration:!hasStepFingerprints,
      groupCount:Math.max(intTurns || 0,highestEntries.length),
      highest:highestEntries,
      stepHighest:stepEntries,
      updatedAt:Number(ledger.updated_at || Date.now())
    },forRoute);
  }
  function buildInlineCompactFallback(fullNotes,maxChars=1900) {
    if (!fullNotes || typeof fullNotes!=='object') return null;
    const fb={};
    if (typeof fullNotes.goal==='string' && fullNotes.goal.trim()) fb.goal=clip(compactLine(fullNotes.goal),200);
    if (typeof fullNotes.outputRoot==='string' && fullNotes.outputRoot.trim()) fb.outputRoot=clip(compactLine(fullNotes.outputRoot),180);
    const plan=compactPlan(fullNotes.plan || null);
    if (plan?.steps?.length) {
      fb.plan={
        ...(plan.explanation?{explanation:clip(compactLine(plan.explanation),120)}:{}),
        ...(Number.isInteger(plan.completedCount)?{completedCount:plan.completedCount}:{}),
        ...(Number.isInteger(plan.totalCount)?{totalCount:plan.totalCount}:{}),
        ...(Number.isInteger(plan.hiddenPendingCount) && plan.hiddenPendingCount>0?{hiddenPendingCount:plan.hiddenPendingCount}:{}),
        steps:plan.steps.filter(s=>!s.summary).slice(0,5).map(s=>({
          ...(s.id?{id:clip(String(s.id),24)}:{}),
          step:clip(compactLine(s.step),90),
          status:s.status || 'pending'
        }))
      };
    }
    const wm=sanitizeWorkingMemory(fullNotes.workingMemory || fullNotes.working_memory);
    if (wm) {
      const compactWm={};
      for (const k of ['constraints','decisions','dead_ends','key_findings']) {
        if (wm[k]?.length) compactWm[k]=wm[k].slice(-3).map(x=>clip(x,90));
      }
      if (Object.keys(compactWm).length) fb.workingMemory=compactWm;
    }
    const cc=sanitizeCodingCapsule(fullNotes.codingCapsule || fullNotes.coding_capsule);
    if (cc) fb.codingCapsule=cc;
    const capIdx=sanitizeCapsuleIndex(fullNotes.capsuleIndex || fullNotes.capsule_index || cc?.capsule_index);
    if (capIdx.length) fb.capsuleIndex=capIdx.slice(-4);
    const muts=sanitizeIssuedMutations(fullNotes.issuedMutations);
    if (muts) fb.issuedMutations=Object.fromEntries(Object.entries(muts).slice(-6));
    if (Array.isArray(fullNotes.openErrors) && fullNotes.openErrors.length) {
      fb.openErrors=fullNotes.openErrors.slice(0,3).map(e=>typeof e==='string'?clip(e,90):({
        ...(e?.key?{key:clip(String(e.key),60)}:{}),
        err:clip(compactLine(e?.err || ''),90),
        ...(e?.target?{target:clip(String(e.target),80)}:{})
      }));
    }
    if (Array.isArray(fullNotes.verifiedArtifacts) && fullNotes.verifiedArtifacts.length) {
      fb.verifiedArtifacts=fullNotes.verifiedArtifacts.slice(-6).map(a=>clip(String(a),120));
    }
    if (Array.isArray(fullNotes.ptySessions) && fullNotes.ptySessions.length) {
      fb.ptySessions=fullNotes.ptySessions.filter(p=>p?.session_id && p.closed!==true).slice(-4).map(p=>({
        session_id:clip(String(p.session_id),48),
        cwd:clip(String(p.cwd || ''),90),
        alive:p.alive!==false && p.stale!==true,
        ...(p.stale===true?{stale:true}:{})
      }));
    }
    if (Array.isArray(fullNotes.overrides) && fullNotes.overrides.length) {
      fb.overrides=fullNotes.overrides.slice(-4).map(o=>({
        ...(o?.t!==undefined?{t:o.t}:{}),
        text:clip(compactLine(o?.text || ''),70)
      })).filter(o=>o.text);
    }
    const grant=sanitizeGrant(fullNotes.grant);
    if (grant) fb.grant=grant;
    if (Array.isArray(fullNotes.pinnedSpills) && fullNotes.pinnedSpills.length) {
      fb.pinnedSpills=fullNotes.pinnedSpills.slice(-4).map(s=>clip(String(s),64));
    }
    if (fullNotes.activeSkills?.refs?.length) {
      fb.activeSkills={refs:fullNotes.activeSkills.refs.slice(0,6),names:(fullNotes.activeSkills.names || []).slice(0,6)};
    }
    if (Array.isArray(fullNotes.model) && fullNotes.model.length) {
      const rank={constraint:0,next:1,decision:2,dead_end:3,fact:4};
      const picked=[...fullNotes.model].filter(m=>m?.point)
        .sort((a,b)=>(rank[a.slot]??5)-(rank[b.slot]??5))
        .slice(0,4)
        .map(m=>({...(m.slot?{slot:m.slot}:{}),point:clip(compactLine(m.point),90)}));
      if (picked.length) fb.model=picked;
    }
    const dropOrder=['model','pinnedSpills','capsuleIndex','activeSkills','verifiedArtifacts','overrides','ptySessions','grant','workingMemory','outputRoot'];
    for (const field of dropOrder) {
      if (JSON.stringify(fb).length<=maxChars) break;
      delete fb[field];
    }
    if (JSON.stringify(fb).length>maxChars && fb.codingCapsule) {
      const slimCc={};
      if (fb.codingCapsule.git_state) slimCc.git_state={branch:fb.codingCapsule.git_state.branch,dirty:fb.codingCapsule.git_state.dirty};
      if (fb.codingCapsule.edited_files?.length) {
        slimCc.edited_files=fb.codingCapsule.edited_files.slice(-4).map(e=>formatEditedFileEntry(e,compactLine)).filter(Boolean);
      }
      if (fb.codingCapsule.last_test_cmd) slimCc.last_test_cmd=fb.codingCapsule.last_test_cmd;
      const rv=fb.codingCapsule.py_repl_vars || fb.codingCapsule.repl_vars;
      if (typeof rv==='string' && rv.trim()) slimCc.repl_vars=clip(rv,120);
      else if (Array.isArray(rv) && rv.length) slimCc.repl_vars=rv.slice(-6);
      else if (rv && typeof rv==='object') slimCc.repl_vars=Object.keys(rv).slice(0,6);
      if (fb.codingCapsule.repl_stale===true) slimCc.repl_stale=true;
      fb.codingCapsule=slimCc;
    }
    if (JSON.stringify(fb).length>maxChars && fb.plan?.steps?.length>2) {
      fb.plan={...fb.plan,steps:fb.plan.steps.slice(0,2)};
    }
    if (JSON.stringify(fb).length>maxChars && fb.issuedMutations) {
      fb.issuedMutations=Object.fromEntries(Object.entries(fb.issuedMutations).slice(-3));
    }
    return Object.keys(fb).length?fb:null;
  }
  function makeCapsulePointer(fullNotes,capsuleRef,fallbackProof=false) {
    const refObj={capsule_id:capsuleRef.capsule_id,run_id:capsuleRef.run_id};
    const pointer={
      version:1,
      pointerOnly:true,
      capsuleRef:refObj,
      capsule_ref:refObj,
      capsule_id:capsuleRef.capsule_id,
      ...(fullNotes?.runId || capsuleRef.run_id?{runId:clip(String(fullNotes?.runId || capsuleRef.run_id),80)}:{}),
      ...(fullNotes?.taskId?{taskId:clip(String(fullNotes.taskId),120)}:{}),
      ...(Number.isFinite(fullNotes?.sourceTokenCount)?{sourceTokenCount:Math.max(0,Math.round(fullNotes.sourceTokenCount))}:{}),
      sources:Array.isArray(fullNotes?.sources)?fullNotes.sources.filter(Boolean).slice(-3):[],
      ...(typeof fullNotes?.goal==='string' && fullNotes.goal?{goal:clip(compactLine(fullNotes.goal),240)}:{}),
      ...(fullNotes?.goalInPrompt===true?{goalInPrompt:true}:{}),
      ...(fallbackProof || fullNotes?.fallback===true?{fallback:true}:{}),
      ...(fullNotes?.anchor?{anchor:clip(compactLine(fullNotes.anchor),180)}:{}),
      ...(fullNotes?.proof && typeof fullNotes.proof==='object'?{proof:{...fullNotes.proof}}:{})
    };
    if (pointer.proof && !pointer.fallback && Array.isArray(fullNotes?.model) && fullNotes.model.length) {
      const m=fullNotes.model.find(x=>x?.point && (x.quote || x.quotes?.length || x.ref?.length)) || fullNotes.model[0];
      if (m?.point) {
        const q=typeof m.quote==='string' && m.quote?clip(m.quote,60):(Array.isArray(m.quotes)&&m.quotes[0]?clip(String(m.quotes[0]),60):'');
        const r=!q && Array.isArray(m.ref) && m.ref[0]?[clip(String(m.ref[0]),60)]:null;
        pointer.model=[{
          ...(m.slot?{slot:m.slot}:{}),
          ...(m.id?{id:m.id}:{}),
          point:clip(m.point,80),
          ...(q?{quote:q}:{}),
          ...(r?{ref:r}:{})
        }];
      }
    }
    const baseLen=JSON.stringify(pointer).length;
    const inlineBudget=Math.max(400,Math.min(1900,3500-baseLen));
    const inlineFallback=buildInlineCompactFallback(fullNotes,inlineBudget);
    if (inlineFallback) {
      pointer.inlineFallback=inlineFallback;
      if (JSON.stringify(pointer).length>3600) {
        const tighter=buildInlineCompactFallback(fullNotes,Math.max(300,3400-baseLen));
        if (tighter && (baseLen+JSON.stringify(tighter).length+20)<=3600) pointer.inlineFallback=tighter;
        else delete pointer.inlineFallback;
      }
    }
    return pointer;
  }
  async function stageWithDiskCapsule(rawNotes,{runId='',token='',fallbackProof=false}={}) {
    const cleanRunId=typeof runId==='string' && runId.trim()?runId.trim():(typeof rawNotes?.runId==='string' && rawNotes.runId.trim()?rawNotes.runId.trim():'');
    const capsuleRunId=cleanRunId || ('chat_'+String(token || crypto.randomUUID()).replaceAll('-','').slice(0,16));
    let diskCapsuleRef=null;
    const savedCap=await saveDiskCapsule(capsuleRunId,rawNotes);
    if (savedCap?.ok && savedCap.capsule_id) {
      diskCapsuleRef={capsule_id:savedCap.capsule_id,run_id:capsuleRunId};
    }
    const stagedNotes=diskCapsuleRef
      ? makeCapsulePointer(rawNotes,diskCapsuleRef,fallbackProof)
      : boundNotesPayload(rawNotes);
    return {stagedNotes,diskCapsuleRef,capsuleRunId};
  }
  async function saveDiskCapsule(runId,capsule) {
    if (!runId || !capsule || !chrome.runtime?.sendMessage) return null;
    let timerId=null;
    try {
      const res=await Promise.race([
        chrome.runtime.sendMessage({type:'gemini-office:native',op:'run_journal',action:'capsule_save',run_id:runId,capsule}),
        new Promise(r=>{timerId=setTimeout(()=>r(null),2500);})
      ]);
      if (timerId) clearTimeout(timerId);
      return res?.ok && (res.capsule_id || res.id) ? {ok:true,capsule_id:res.capsule_id || res.id,run_id:runId} : null;
    } catch {
      if (timerId) clearTimeout(timerId);
      return null;
    }
  }
  async function loadDiskCapsule(runId,capsuleId,opts={}) {
    if (!runId || !capsuleId || !chrome.runtime?.sendMessage) return null;
    const timeouts=Array.isArray(opts?.timeouts) && opts.timeouts.length ? opts.timeouts : DISK_CAPSULE_RETRY_TIMEOUTS;
    const retryDelayMs=Number.isFinite(Number(opts?.retryDelayMs)) ? Math.max(0,Number(opts.retryDelayMs)) : 120;
    for (let attempt=0;attempt<timeouts.length;attempt++) {
      const ms=Math.max(50,Number(timeouts[attempt]) || 2500);
      let timerId=null;
      try {
        const res=await Promise.race([
          chrome.runtime.sendMessage({type:'gemini-office:native',op:'run_journal',action:'capsule_load',run_id:runId,capsule_id:capsuleId}),
          new Promise(r=>{timerId=setTimeout(()=>r(null),ms);})
        ]);
        if (timerId) clearTimeout(timerId);
        if (res?.ok && res.capsule && typeof res.capsule==='object') {
          return {...res,attempt:attempt+1};
        }
      } catch {
        if (timerId) clearTimeout(timerId);
      }
      if (attempt+1<timeouts.length && retryDelayMs>0) {
        await new Promise(r=>setTimeout(r,retryDelayMs));
      }
    }
    return null;
  }
  async function hydratePointerCapsule(record,opts={}) {
    if (!record || typeof record!=='object') return record;
    const capObj=record.capsuleRef || record.capsule_ref || opts.capsuleRef || opts.capsule_ref || null;
    const capId=capObj?.capsule_id || record.capsule_id || opts.capsuleId || '';
    const capRunId=capObj?.run_id || capObj?.runId || opts.capsuleRunId || opts.runId || record.runId || '';
    if (!capId || !capRunId) return record;
    const loadedCap=await loadDiskCapsule(capRunId,capId,opts);
    if (loadedCap?.ok && loadedCap.capsule && typeof loadedCap.capsule==='object') {
      const ref={capsule_id:capId,run_id:capRunId};
      const hydrated={...record,...loadedCap.capsule,capsuleRef:ref,capsule_ref:ref};
      delete hydrated.pointerOnly;
      delete hydrated.inlineFallback;
      return hydrated;
    }
    if (record.inlineFallback && typeof record.inlineFallback==='object') {
      const ref={capsule_id:capId,run_id:capRunId};
      const degraded={
        ...record,
        ...record.inlineFallback,
        capsuleRef:ref,
        capsule_ref:ref,
        capsuleDegraded:true,
        capsuleLoadFailed:true
      };
      delete degraded.pointerOnly;
      delete degraded.inlineFallback;
      return degraded;
    }
    return record;
  }

  function reset() {
    if (route===tabRoute()) return;
    if(streamPersistPending)flushMeasuredContext(true);
    lastStreamPersistAt=null;
    measuringStream=false;
    const landing=resuming && (!route || ws.draftRoute(route) && ws.chatRoute(tabRoute()));
    route=tabRoute();fileGroups=new Set();namedFileGroups=new Set();highest=new Map();stepHighest=new Map();stepThoughtGenerated=new Map();rowStableKeys=new WeakMap();nodeKeyRows=new Map();rowKeySeq=0;knownFileMeta=new Map();
    hydratedGroupKeys=new Set();hydratedRemainingSlots=0;hydratedBaselinePending=0;
    meterBaseline=0;clearTimeout(meterPersistTimer);meterPersistTimer=null;clearTimeout(meterJournalTimer);meterJournalTimer=null;meterJournalLastAt=0;meterJournalLastPhase='';meterJournalLastRunId='';
    owners=new WeakMap();dirty.clear();revision++;preparedNotes=null;
    restoreEvidenceCache(route);
    groups=[];prior=null;loadedPrior='';loadedPriorGuest=false;total=0;thoughtTokensGenerated=0;hasFiles=false;hasNamedAttachments=false;pending=null;quietUntil=0;lastCheckpoint='';priorRead=null;
    if (ws.chatRoute(route)) {
      restoreTokenMeterSync(route);
      void restoreTokenMeter(route);
    }
    if (!landing) {notice='';noticeNotes=null;} noticeKey='';
    early=!!route && sessionStorage.getItem(earlyKey(route))==='1';
    preDue=false;
    precompactCompletedRoute='';
    precompactCache=readPrecompactCache(route);
    retryId='';ws.contextMemo?.bind(null);clearTimeout(wakeTimer);wakeTimer=null;
  }
  async function loadPrior(account,isGuest=false) {
    const path=route, stamp=account+'|'+path;
    if (loadedPrior===stamp) return;
    const k=savedPrefix+stamp;
    let record=(await chrome.storage.local.get(k))[k];
    const currentAccount=isGuest?(await resolveAccount(true)):(await ws.history?.identity?.());
    if (route!==path || currentAccount!==account || loadedPrior===stamp) return;
    if (record?.version===1 && !record.sources?.includes(path)) {
      const capId=record.capsuleRef?.capsule_id || record.capsule_id || '';
      const capRunId=record.capsuleRef?.run_id || record.runId || '';
      if (record.pointerOnly && capId && capRunId) {
        const hydrated=await hydratePointerCapsule(record);
        if (route!==path) return;
        record=hydrated;
      }
      prior=record;
    } else {
      prior=null;
    }
    loadedPrior=stamp;
    loadedPriorGuest=!!isGuest;
    drawNotice();
    if (prior && ws.contextMemo?.ticket) wake(0);
  }
  async function savePrior(account,path,notes) {
    if (!ws.chatRoute(path) || !account || !notes) return;
    const prefix=savedPrefix+account+'|', k=prefix+path;
    const capRef=notes.capsuleRef?.capsule_id && notes.capsuleRef?.run_id ? notes.capsuleRef : null;
    const storedBody=capRef ? makeCapsulePointer(notes,capRef,!!notes.fallback) : boundNotesPayload(notes);
    const record={...storedBody,savedAt:Date.now()};
    const previous=await chrome.storage.local.get(k);
    await chrome.storage.local.set({[k]:record});
    if (!previous[k] && chrome.storage.local.getKeys) {
      const keys=(await chrome.storage.local.getKeys()).filter(x=>x.startsWith(prefix));
      if (keys.length>32) {
        const all=await chrome.storage.local.get(keys);
        await chrome.storage.local.remove(keys.filter(x=>x!==k).sort((a,b)=>(all[a]?.savedAt || 0)-(all[b]?.savedAt || 0)).slice(0,keys.length-32));
      }
    }
    if (route===path) {
      prior=notes;
      loadedPrior=account+'|'+path;
      loadedPriorGuest=!(await ws.history?.identity?.());
      drawNotice();
    }
  }
  const atLimit=()=>userOptions.auto && total>=currentLimit();
  // Wave 1 (Arbitration 3) + Wave 3 (SC1-14) + Wave 5 (Contract K/M four-dimensional cache-aware rollover):
  // low (<0.50) -> 80 rounds, mid (0.50-0.65) -> 55 rounds, high (>=0.65) -> 35 rounds, CUA -> 30 rounds;
  // precompact rounds dynamically derived as Math.max(12, roundCap - 7); default proactive hard ratio stays 0.78.
  // Idle opportunity rollover triggers ONLY at a natural quiet boundary (0 in-flight tools, idle_gap_sec >= 300)
  // when ratio >= 0.60, OR ratio >= 0.50 and the new prompt is a multi-step task rather than a short follow-up.
  // dead_weight_ratio (superseded reads + archived spills) drives the hot-cache elastic window (0.65-0.80).
  const SHORT_FOLLOWUP_RE=/^(?:继续|接着|再看看|顺便|还有|刚才|上面|这里|那个|那|对|好|是的|嗯|谢谢|解释一下|为什么|怎么改|具体|展开|确认一下|再确认|补充一下|ok|yes|sure|thanks|continue|why|how|what about|elaborate|explain)\b/i;
  const NEW_TASK_EXPLICIT_RE=/^(?:新任务|换个任务|接下来做|下面开始|开始新任务|new task\b|start a new task\b)/i;
  const MULTI_STEP_SIGNAL_RE=/先.{1,24}(?:再|然后|接着)|(?:分步|逐步|依次|逐个|逐条|批量|全面|全链路|从头|重构|深度审计|全面排查|系统梳理|迁移并|排查并|修复并|修改并|分析并生成|读取并汇总|对比.{1,20}并|生成.{1,16}(?:报告|报表|xlsx|docx|汇总))|\b(?:step\s*by\s*step|refactor|migrate|audit all|end[- ]to[- ]end|first\b.{1,30}\bthen\b|implement and verify)\b/i;
  function isMultiStepTaskPrompt(prompt) {
    const text=String(prompt || '').trim();
    if (!text) return false;
    if (NEW_TASK_EXPLICIT_RE.test(text)) return true;
    const listItems=text.match(/(?:^|\n)\s*(?:\d+[.、)）]|[-*•])\s+\S/gm);
    if (listItems && listItems.length>=2) return true;
    if (MULTI_STEP_SIGNAL_RE.test(text)) return true;
    if (text.length<=60 && SHORT_FOLLOWUP_RE.test(text)) return false;
    if (text.length<=45) return false;
    if (text.length>=120 && !SHORT_FOLLOWUP_RE.test(text)) return true;
    return false;
  }
  function isShortFollowUpPrompt(prompt) {
    const text=String(prompt || '').trim();
    if (!text) return false;
    if (NEW_TASK_EXPLICIT_RE.test(text)) return false;
    if (isMultiStepTaskPrompt(text)) return false;
    if (trivialPromptRe.test(text)) return true;
    if (text.length<=60 && SHORT_FOLLOWUP_RE.test(text)) return true;
    if (text.length<=24 && /[?？]$/.test(text)) return true;
    return false;
  }
  function evaluateRolloverSchedule(info={}) {
    const hasExplicitLimitArg=Number.isFinite(Number(info?.limit)) && Number(info.limit)>0;
    const lim=hasExplicitLimitArg ? Number(info.limit) : currentLimit();
    const isExplicitLimit=typeof info?.explicitLimit==='boolean'
      ? info.explicitLimit
      : (typeof info?.explicit_limit==='boolean'
          ? info.explicit_limit
          : (hasExplicitLimit && (!hasExplicitLimitArg || Number(info.limit)===userOptions.limit)));
    const hasExplicitRatio=info?.ratio!==undefined && info?.ratio!==null && info?.ratio!=='' && Number.isFinite(Number(info.ratio)) && Number(info.ratio)>=0;
    const hasExplicitTotal=info?.total!==undefined && info?.total!==null && info?.total!=='' && Number.isFinite(Number(info.total)) && Number(info.total)>=0;
    const rawTotal=hasExplicitTotal
      ? Number(info.total)
      : (hasExplicitRatio && lim>0 ? Math.round(Number(info.ratio)*lim) : total);
    const ratio=hasExplicitRatio ? Number(info.ratio) : (lim>0 ? rawTotal/lim : 0);
    const validMeter=hasExplicitRatio
      ? (Number(info.ratio)>0 || (hasExplicitTotal && Number(info.total)>0))
      : (lim>0 && rawTotal>0);
    const rounds=Math.max(0,Number(info?.rounds) || 0);
    const webFaults=Math.max(0,Number(info?.webFaults) || 0);
    const uploadedImages=Math.max(0,Number(info?.uploadedImages) || 0);
    const cuaActive=info?.cuaActive===true;
    // Wave 6B (Arbitration G): prefer true_idle_gap_sec when present, falling back to idle_gap_sec.
    const rawTrueIdle=info?.trueIdleGapSec ?? info?.true_idle_gap_sec;
    const hasTrueIdle=rawTrueIdle!==null && rawTrueIdle!==undefined && rawTrueIdle!=='' && Number.isFinite(Number(rawTrueIdle)) && Number(rawTrueIdle)>=0;
    const fallbackIdle=info?.idleGapSec ?? info?.idle_gap_sec;
    const idleGapSec=Math.max(0,Number(hasTrueIdle ? rawTrueIdle : fallbackIdle) || 0);
    const inFlightTools=Math.max(0,Number(info?.inFlightTools ?? info?.in_flight_tools) || 0);
    const naturalBoundary=info?.naturalBoundary===true || info?.natural_boundary===true;
    const activeToolLoop=info?.activeToolLoop===true || info?.active_tool_loop===true || inFlightTools>0;
    const isMultiStepTask=typeof info?.isMultiStepTask==='boolean'
      ? info.isMultiStepTask
      : (typeof info?.is_multi_step_task==='boolean' ? info.is_multi_step_task : isMultiStepTaskPrompt(info?.prompt));
    const isShortFollowUp=typeof info?.isShortFollowUp==='boolean'
      ? info.isShortFollowUp
      : (typeof info?.is_short_follow_up==='boolean' ? info.is_short_follow_up : isShortFollowUpPrompt(info?.prompt));
    const explicitDw=info?.deadWeightRatio ?? info?.dead_weight_ratio;
    const dwTokens=info?.deadWeightTokens ?? info?.dead_weight_tokens;
    const rawDeadWeight=(explicitDw!==null && explicitDw!==undefined && explicitDw!=='')
      ? Number(explicitDw)
      : ((dwTokens!==null && dwTokens!==undefined && Number.isFinite(Number(dwTokens)) && rawTotal>0)
          ? (Number(dwTokens)/rawTotal)
          : NaN);
    const hasDeadWeight=Number.isFinite(rawDeadWeight) && rawDeadWeight>=0;
    const deadWeightRatio=hasDeadWeight ? Math.max(0,Math.min(1,rawDeadWeight)) : null;

    // Auto-calibrated 800K-1M models switch to Arbitration G 5-dimensional absolute token cost rollover;
    // 500K standard tier & user-pinned explicitLimit retain 100% legacy 0.65-0.80 ratio semantics.
    const caps=liveRolloverCaps();
    const useAbsoluteTokenCost=!isExplicitLimit && lim>=ABSOLUTE_COST_TIER_MIN_LIMIT;
    if (useAbsoluteTokenCost) {
      const lowRatio=!validMeter || rawTotal<ABS_ROLLOVER_LOW_TOKENS;
      const midRatio=validMeter && !lowRatio && rawTotal<ABS_ROLLOVER_MID_TOKENS;
      const baseRoundCap=lowRatio ? caps.absLowRounds : (midRatio ? caps.absMidRounds : caps.absHighRounds);
      const roundCap=cuaActive ? Math.min(baseRoundCap,caps.cuaRounds) : baseRoundCap;
      const precompactRounds=Math.max(10,roundCap-6);
      const deadWeightTokenCap=(hasDeadWeight && deadWeightRatio>=DEAD_WEIGHT_SLOPE_START)
        ? Math.round(ABS_DEAD_WEIGHT_MAX_TOKENS-Math.min(1,(deadWeightRatio-DEAD_WEIGHT_SLOPE_START)/DEAD_WEIGHT_SLOPE_SPAN)*(ABS_DEAD_WEIGHT_MAX_TOKENS-ABS_DEAD_WEIGHT_MIN_TOKENS))
        : ABS_HOT_SOFT_TOKENS;
      const effectiveTokenCap=activeToolLoop
        ? ABS_HARD_GUARD_TOKENS
        : (hasDeadWeight && deadWeightRatio>=DEAD_WEIGHT_SLOPE_START ? deadWeightTokenCap : ABS_HOT_SOFT_TOKENS);
      const effectiveProactiveRatio=lim>0 ? Number((effectiveTokenCap/lim).toFixed(4)) : PROACTIVE_ROLLOVER_RATIO;
      const byHardTokenGuard=validMeter && rawTotal>=ABS_HARD_GUARD_TOKENS;
      const bySoftTokenCap=Boolean(
        validMeter &&
        !byHardTokenGuard &&
        !activeToolLoop &&
        rawTotal>=ABS_HOT_SOFT_TOKENS
      );
      const byDeadWeightElastic=Boolean(
        validMeter &&
        hasDeadWeight &&
        deadWeightRatio>=DEAD_WEIGHT_SLOPE_START &&
        !byHardTokenGuard &&
        !bySoftTokenCap &&
        !activeToolLoop &&
        rawTotal>=deadWeightTokenCap
      );
      const byRounds=rounds>=roundCap;
      const byImages=uploadedImages>=caps.uploadedImages;
      const byWebFaults=webFaults>=caps.webFaults;
      const byIdleOpportunity=Boolean(
        validMeter &&
        rawTotal>=ABS_IDLE_OPPORTUNITY_MIN_TOKENS &&
        idleGapSec>=IDLE_OPPORTUNITY_GAP_SEC &&
        naturalBoundary &&
        !activeToolLoop &&
        !isShortFollowUp
      );
      const shouldRollover=byHardTokenGuard || bySoftTokenCap || byDeadWeightElastic || byRounds || byImages || byWebFaults || byIdleOpportunity;
      const hotCacheProtected=Boolean(
        validMeter &&
        rawTotal>=ABS_IDLE_OPPORTUNITY_MIN_TOKENS &&
        rawTotal<effectiveTokenCap &&
        idleGapSec<IDLE_OPPORTUNITY_GAP_SEC &&
        !shouldRollover
      );
      const reason=byHardTokenGuard ? 'hard_token_guard'
        : byWebFaults ? 'web_faults'
        : byImages ? 'uploaded_images'
        : byRounds ? 'round_cap'
        : bySoftTokenCap ? 'hot_cache_soft_cap'
        : byDeadWeightElastic ? 'dead_weight_elastic'
        : byIdleOpportunity ? 'idle_cache_opportunity'
        : '';
      return {
        shouldRollover,
        reason,
        useAbsoluteTokenCost:true,
        byHardTokenGuard,
        bySoftTokenCap,
        byIdleOpportunity,
        byDeadWeightElastic,
        effectiveTokenCap,
        deadWeightTokenCap,
        idleGapSec,
        usedTrueIdleGap:hasTrueIdle,
        isMultiStepTask,
        isShortFollowUp,
        deadWeightRatio,
        effectiveProactiveRatio,
        hotCacheProtected,
        total:rawTotal,
        limit:lim,
        ratio,
        validMeter,
        lowRatio,
        midRatio,
        roundCap,
        precompactRounds,
        proactiveRatio:PROACTIVE_ROLLOVER_RATIO
      };
    }

    const effectiveProactiveRatio=(()=>{
      if (!hasDeadWeight) return PROACTIVE_ROLLOVER_RATIO;
      if (deadWeightRatio<=DEAD_WEIGHT_CLEAN_MAX && idleGapSec<IDLE_OPPORTUNITY_GAP_SEC) {
        return DEAD_WEIGHT_ELASTIC_MAX_RATIO;
      }
      if (deadWeightRatio>=DEAD_WEIGHT_SLOPE_START) {
        const t=Math.min(1,(deadWeightRatio-DEAD_WEIGHT_SLOPE_START)/DEAD_WEIGHT_SLOPE_SPAN);
        return Number((PROACTIVE_ROLLOVER_RATIO-t*(PROACTIVE_ROLLOVER_RATIO-DEAD_WEIGHT_ELASTIC_MIN_RATIO)).toFixed(4));
      }
      return PROACTIVE_ROLLOVER_RATIO;
    })();
    const lowRatio=validMeter && ratio<LOW_RATIO_ROLLOVER_THRESHOLD;
    const midRatio=validMeter && !lowRatio && ratio<MID_RATIO_ROLLOVER_THRESHOLD;
    const baseRoundCap=lowRatio ? caps.lowRatioRounds : (midRatio ? caps.midRatioRounds : caps.baseRounds);
    const roundCap=cuaActive ? Math.min(baseRoundCap,caps.cuaRounds) : baseRoundCap;
    const precompactRounds=Math.max(10,roundCap-6);
    const byRatio=validMeter && ratio>=Math.max(PROACTIVE_ROLLOVER_RATIO,effectiveProactiveRatio);
    const byDeadWeightElastic=Boolean(
      validMeter &&
      hasDeadWeight &&
      !byRatio &&
      !activeToolLoop &&
      ratio>=DEAD_WEIGHT_ELASTIC_MIN_RATIO &&
      ratio>=effectiveProactiveRatio
    );
    const byRounds=rounds>=roundCap;
    const byImages=uploadedImages>=caps.uploadedImages;
    const byWebFaults=webFaults>=caps.webFaults;
    const meetsIdleRatio=ratio>=IDLE_OPPORTUNITY_MIN_RATIO || (ratio>=IDLE_OPPORTUNITY_MULTISTEP_RATIO && isMultiStepTask);
    const byIdleOpportunity=Boolean(
      validMeter &&
      meetsIdleRatio &&
      idleGapSec>=IDLE_OPPORTUNITY_GAP_SEC &&
      naturalBoundary &&
      !activeToolLoop
    );
    const hotCacheProtected=Boolean(
      validMeter &&
      ratio>=IDLE_OPPORTUNITY_MULTISTEP_RATIO &&
      ratio<effectiveProactiveRatio &&
      idleGapSec<IDLE_OPPORTUNITY_GAP_SEC &&
      !byRatio && !byDeadWeightElastic && !byRounds && !byImages && !byWebFaults
    );
    return {
      shouldRollover:byRatio || byDeadWeightElastic || byRounds || byImages || byWebFaults || byIdleOpportunity,
      reason:byRatio ? 'context_ratio' : byWebFaults ? 'web_faults' : byImages ? 'uploaded_images' : byRounds ? 'round_cap' : byDeadWeightElastic ? 'dead_weight_elastic' : byIdleOpportunity ? 'idle_cache_opportunity' : '',
      useAbsoluteTokenCost:false,
      byHardTokenGuard:false,
      bySoftTokenCap:false,
      byIdleOpportunity,
      byDeadWeightElastic,
      effectiveTokenCap:lim>0 ? Math.round(lim*effectiveProactiveRatio) : 0,
      idleGapSec,
      usedTrueIdleGap:hasTrueIdle,
      isMultiStepTask,
      isShortFollowUp,
      deadWeightRatio,
      effectiveProactiveRatio,
      hotCacheProtected,
      total:rawTotal,
      limit:lim,
      ratio,
      validMeter,
      lowRatio,
      midRatio,
      roundCap,
      precompactRounds,
      proactiveRatio:PROACTIVE_ROLLOVER_RATIO
    };
  }
  const preCompactDue=()=>{
    if (!userOptions.auto || (precompactCompletedRoute && precompactCompletedRoute===route)) return false;
    if (preDue) return true;
    if (!isNativeActive()) return false;
    const lim=currentLimit();
    if (!hasExplicitLimit && lim>=ABSOLUTE_COST_TIER_MIN_LIMIT) return total>=ABS_PRECOMPACT_TOKENS;
    return total>=lim*PRECOMPACT_RATIO;
  };
  const legacyUnnamedFileBlock=()=>!isNativeActive() && !early && hasFiles && !hasNamedAttachments;
  const wanted=()=>optionsLoaded && appChatRoute(route) && (atLimit() || early) && groups.length && !legacyUnnamedFileBlock();
  const wantedMemo=()=>wanted() || (optionsLoaded && appChatRoute(route) && groups.length && !legacyUnnamedFileBlock() && preCompactDue());
  const canCheckpoint=()=>wanted() && !pending && !resuming && Date.now()>=quietUntil;
  const canMemo=()=>wantedMemo() && !pending && !resuming && Date.now()>=quietUntil;
  function preCompact(info={}) {
    const ratio=Number(info?.ratio) || 0, rounds=Number(info?.rounds) || 0;
    const sched=evaluateRolloverSchedule(info);
    const preRounds=Number.isFinite(Number(info?.precompactRounds)) && Number(info.precompactRounds)>0
      ? Number(info.precompactRounds)
      : (sched.precompactRounds || PRECOMPACT_ROUNDS);
    const byTokenPressure=sched.useAbsoluteTokenCost
      ? (sched.validMeter && sched.total>=ABS_PRECOMPACT_TOKENS)
      : (ratio>=PRECOMPACT_RATIO);
    if (!userOptions.auto || !(byTokenPressure || rounds>=preRounds)) return false;
    if (precompactCompletedRoute && precompactCompletedRoute===route && !info?.force) return false;
    const wasDue=preDue;
    preDue=true;
    // Active tool runs use auto-harvested RunJournal coding_capsule + office.plan working_memory
    // instead of polluting live chat with a synthetic GO_MEMO_ prompt unless user explicitly triggers /compact.
    if (info?.toolRun===true && !early) return true;
    if (info?.wakeNow) {
      checkpoint();
    } else if (!wasDue) {
      wake(0);
    }
    return true;
  }
  function preCompactStatus() {
    const memo=ws.contextMemo;
    const matched=!!(memo?.ticket && memo.matches?.(route,mode()));
    const ready=matched && memo.state==='ready';
    const cached=!ready && precompactCache && precompactCache.route===route;
    return {
      ready:ready || !!cached,
      fallback:ready?!!memo.fallback:(cached?!!precompactCache.fallback:false),
      degraded:ready?!!memo.degraded:(cached?!!precompactCache.degraded:false),
      state:matched?(memo.state || ''):(cached?'cached':''),
      ticketId:matched?(memo.ticket?.id || ''):(cached?(precompactCache.ticketId || ''):''),
      attempt:matched?(memo.ticket?.attempt || 1):0,
      itemCount:ready?(memo.items?.length || 0):(cached?(precompactCache.items?.length || 0):0)
    };
  }
  function commitPreCompact() {
    const memo=ws.contextMemo;
    const matched=!!(memo?.ticket && memo.matches?.(route,mode()) && memo.state==='ready');
    if (matched) {
      const items=Array.isArray(memo.items)?memo.items.map(i=>({...i})):[];
      precompactCache={
        route,mode:mode(),items,fallback:!!memo.fallback,degraded:!!memo.degraded,
        ticketId:memo.ticket?.id || '',capturedAt:Date.now()
      };
      writePrecompactCache(precompactCache);
    }
    precompactCompletedRoute=route;
    preDue=false;
    preparedNotes=null;
    return precompactCache;
  }
  function finishPreCompactFallback(reason='timeout') {
    const memo=ws.contextMemo;
    let usedTicketFallback=false;
    if (memo?.ticket && memo.matches?.(route,mode())) {
      usedTicketFallback=!!memo.useFallback?.(memo.ticket.id);
    }
    precompactCache={
      route,mode:mode(),items:[],fallback:true,degraded:true,
      ticketId:memo?.ticket?.id || '',reason:String(reason || 'timeout'),capturedAt:Date.now()
    };
    writePrecompactCache(precompactCache);
    precompactCompletedRoute=route;
    preDue=false;
    preparedNotes=null;
    lastCheckpoint='';
    return {fallback:true,usedTicketFallback,ticketId:precompactCache.ticketId};
  }
  // Coverage hints consumed by the context-memo settled-stream gate.
  function coverage() {
    const snap=preparedNotes?.base || null;
    const plan=snap?.plan || compactPlan(globalThis.GeminiOfficeNative?.getCarryover?.()?.plan || prior?.plan || null);
    const planOpen=!!plan?.steps?.some(s=>!s.summary && s.status!=='completed') || (plan?.hiddenPendingCount || 0)>0;
    let overrides=0;
    try {overrides=collectOverrides().length;} catch {}
    return {planOpen,overrides};
  }
  const currentProof=()=>ws.contextMemo?.state==='ready' && ws.contextMemo.matches(route,mode())?ws.contextMemo.ticket:null;
  const canRetry=()=>{const memo=ws.contextMemo;return !!(memo?.ticket && memo.matches(route,mode()) &&
    (memo.fallback===true || (memo.state!=='ready' && (memo.state==='unverified' || Date.now()-memo.ticket.time>memoTimeoutMs()))));};
  const canAskModelNow=()=>(isNativeActive() || globalThis.GeminiOfficeNative?.ownsPage?.()) && globalThis.GeminiOfficeNative?.canAskModel
    ? globalThis.GeminiOfficeNative.canAskModel()
    : !!ws.canAskModel?.();
  const askModelNow=(prompt,valid)=>(isNativeActive() || globalThis.GeminiOfficeNative?.ownsPage?.()) && globalThis.GeminiOfficeNative?.askModel
    ? globalThis.GeminiOfficeNative.askModel(prompt,valid)
    : ws.askModel?.(prompt,valid);
  function wake(delay) {
    if (!wakeTimer) wakeTimer=setTimeout(()=>{wakeTimer=null;measure();},delay);
  }

  // ---- Shared Layer 1 extractors ----
  const baseWithParent=raw=>{
    const rawPath=String(raw || '').replace(/\s*\[sha256:[0-9a-f]+\]$/i,'').trim();
    const parts=rawPath.split(/[\\/]/).filter(Boolean);
    // P1-19: keep the parent folder so same-named files in different folders don't collide.
    return parts.length>1?parts.slice(-2).join('/'):(parts[0] || '');
  };
  // USER_OVERRIDES: chronological mid-chat corrections tagged with their turn number (T<n>).
  function collectOverrides() {
    const out=[], seen=new Set();
    const scan=(rawText,turn)=>{
      const q=compactLine(ws.original(rawText || ''));
      if (!q || ws.contextMemo?.isPrompt?.(q)) return;
      for (const seg of q.split(/[\n。！？；;]+/)) {
        const line=compactLine(seg);
        if (!line || line.length<4 || !correctionAnchorRe.test(line)) continue;
        const piece=clip(line,68);
        const k=piece.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({t:turn,text:piece});
      }
    };
    const mountedKeys=new Set(groups.map(g=>g.key));
    const cached=cachedEvidence(route,mountedKeys).slice().sort((a,b)=>a.order-b.order);
    let lastTurn=0;
    for (const entry of cached) {
      lastTurn=Math.max(lastTurn,entry.order || 0);
      if (entry.highTrustTexts?.[0]) scan(entry.highTrustTexts[0],entry.order || lastTurn);
    }
    for (const g of groups) {
      const ord=evidenceByGroup.get(g.key)?.order || ++lastTurn;
      lastTurn=Math.max(lastTurn,ord);
      scan(g.label || '',ord);
    }
    out.sort((a,b)=>a.t-b.t);
    return out;
  }
  // OPEN_ERRORS (P1-19): newest-first unresolved errors; an error is pruned once a later success lands on the
  // same (tool, target). Prior-segment open errors are carried forward under the same rule.
  function collectOpenErrors(priorErrors=[]) {
    const events=[];
    const keyOf=val=>{
      const tool=String(val.tool || val.name || val.action || '').toLowerCase().slice(0,40);
      const target=String(val.path || val.target || val.session_id || val.job_id || val.url || val.spill_id || '').toLowerCase().slice(0,200);
      return target || tool?tool+'|'+target:'';
    };
    const scanPayload=raw=>{
      const val=parseReceiptJson(raw);
      if (val && typeof val==='object') {
        const key=keyOf(val);
        if (isErrorOrUnverifiedReceiptObj(val)) {
          const msg=typeof val.error==='string' && val.error.trim()?val.error
            :typeof val.message==='string' && val.message.trim()?val.message
            :val.verified===false?'未验证 '+(val.path || ''):'失败';
          events.push({key,err:clip(compactLine(msg),110),target:String(val.path || val.target || val.session_id || '').slice(0,160)});
        } else if (key) events.push({key,err:null});
        return;
      }
      const em=String(raw || '').match(/(?:"error"|error)\s*[:=]\s*"?([^"\n,}]{4,90})/i);
      if (em) events.push({key:'',err:clip(compactLine(em[1]),110),target:''});
    };
    for (const e of Array.isArray(priorErrors)?priorErrors:[]) {
      if (e && typeof e==='object' && e.err) events.push({key:String(e.key || ''),err:String(e.err),target:String(e.target || '')});
      else if (typeof e==='string' && e) events.push({key:'',err:e,target:''});
    }
    const mountedKeys=new Set(groups.map(g=>g.key));
    for (const entry of cachedEvidence(route,mountedKeys).slice().sort((a,b)=>a.order-b.order)) {
      for (const ht of (entry.highTrustTexts || []).slice(1)) scanPayload(ht);
    }
    for (const g of groups) {
      if (ws.contextMemo?.isPrompt?.(g.label)) continue;
      for (const s of g.steps) for (const raw of extractReceiptPayloads(s.q)) scanPayload(raw);
    }
    const open=new Map();
    let seq=0;
    for (const e of events) {
      seq++;
      if (e.err) {
        const k=e.key || 'msg:'+e.err.toLowerCase();
        open.delete(k);
        open.set(k,{key:e.key,err:e.err,target:e.target,seq});
      } else if (e.key) open.delete(e.key);
    }
    const out=[], seenMsg=new Set();
    for (const v of [...open.values()].sort((a,b)=>b.seq-a.seq)) {
      const mk=v.err.toLowerCase();
      if (seenMsg.has(mk)) continue;
      seenMsg.add(mk);
      out.push({key:v.key,err:v.err,...(v.target?{target:v.target}:{})});
      if (out.length>=5) break;
    }
    return out;
  }

  // ---- Sanitizers for P1-19 persistence & Conflict-1 zero-screenshot handle table ----
  const IMAGE_FIELD_RE=/^(?:_?image|images|screenshot|screenshots|base64|image_data|image_receipt_ids|data_url|png|jpeg|webp)$/i;
  const stripInlineImageData=s=>String(s || '')
    .replace(/\[\[GEMINI_OFFICE_MEDIA_V1[^\r\n]*/g,'')
    .replace(/\[\[GEMINI_OFFICE_IMAGE_V1\s+\{[\s\S]*?\}\s*\]\]/g,'')
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi,'')
    .trim();
  function sanitizeGrant(g) {
    if (!g || typeof g!=='object' || Array.isArray(g)) return null;
    const paths=Array.isArray(g.paths)?[...new Set(g.paths.filter(p=>typeof p==='string' && p.trim()))].slice(0,24):[];
    const urls=Array.isArray(g.urls)?[...new Set(g.urls.filter(u=>typeof u==='string' && u.trim()))].slice(0,16):[];
    const outputs=Array.isArray(g.outputs)?g.outputs.filter(o=>o && typeof o.path==='string' && o.path.trim()).slice(0,16).map(o=>({
      path:o.path,
      ...(typeof o.text_equals==='string'?{text_equals:o.text_equals.slice(0,200)}:{})
    })):[];
    const out={};
    if (paths.length) out.paths=paths;
    if (urls.length) out.urls=urls;
    if (outputs.length) out.outputs=outputs;
    if (typeof g.explicitOnly==='string' && g.explicitOnly.trim()) out.explicitOnly=clip(compactLine(g.explicitOnly),160);
    if (g.readOnlyPrompt===true) out.readOnlyPrompt=true;
    if (g.localImageOnly===true) out.localImageOnly=true;
    if (g.windowObservation===true) out.windowObservation=true;
    if (g.webSubject===true) out.webSubject=true;
    if (g.codingTask===true) out.codingTask=true;
    if (g.reviewOnly===true) out.reviewOnly=true;
    if (g.projectOnly===true) out.projectOnly=true;
    if (g.businessGoal===true) out.businessGoal=true;
    if (g.artifactGoal===true) out.artifactGoal=true;
    if (g.explainOnly===true) out.explainOnly=true;
    if (g.answerLastLine===true) out.answerLastLine=true;
    const businessSources=Array.isArray(g.businessSources)
      ? [...new Set(g.businessSources.filter(s=>typeof s==='string' && s.trim()).map(s=>clip(compactLine(s),120)))].slice(0,12)
      : [];
    if (businessSources.length) out.businessSources=businessSources;
    if (typeof g.targetProject==='string' && g.targetProject.trim()) out.targetProject=g.targetProject;
    if (typeof g.screenWindow==='string' && g.screenWindow.trim()) out.screenWindow=clip(compactLine(g.screenWindow),120);
    if (typeof g.screenName==='string' && g.screenName.trim()) out.screenName=clip(compactLine(g.screenName),120);
    if (typeof g.readPath==='string' && g.readPath.trim()) out.readPath=g.readPath;
    return Object.keys(out).length?out:null;
  }
  function sanitizeWorkingMemory(wm) {
    if (!wm || typeof wm!=='object' || Array.isArray(wm)) return null;
    const out={};
    for (const k of ['constraints','decisions','dead_ends','key_findings']) {
      if (!Array.isArray(wm[k])) continue;
      const items=[...new Set(wm[k].filter(x=>typeof x==='string' && x.trim()).map(x=>clip(compactLine(stripInlineImageData(x)),160)).filter(Boolean))].slice(-8);
      if (items.length) out[k]=items;
    }
    return Object.keys(out).length?out:null;
  }
  function formatEditedFileEntry(entry,safeFn=compactLine) {
    if (typeof entry==='string') return safeFn(entry);
    if (!entry || typeof entry!=='object' || typeof entry.path!=='string' || !entry.path.trim()) return '';
    const p=safeFn(entry.path);
    if (!p) return '';
    const lr=typeof entry.lines==='string' && entry.lines.trim()?safeFn(entry.lines):'';
    return lr?`${p}(${lr})`:p;
  }
  function sanitizeReplVarsValue(raw) {
    if (typeof raw==='string' && raw.trim()) return clip(compactLine(stripInlineImageData(raw)),280);
    if (Array.isArray(raw)) {
      const vars=[...new Set(raw.filter(v=>typeof v==='string' && v.trim()).map(v=>clip(compactLine(v),64)))].slice(-16);
      return vars.length?vars:null;
    }
    if (raw && typeof raw==='object' && !Array.isArray(raw)) {
      const entries=Object.entries(raw).slice(0,16).map(([k,v])=>[clip(compactLine(k),48),clip(compactLine(String(v)),64)]).filter(([k])=>k);
      return entries.length?Object.fromEntries(entries):null;
    }
    return null;
  }
  function sanitizeReadFiles(list,maxItems=24) {
    if (!Array.isArray(list)) return [];
    const byPath=new Map();
    for (const raw of list) {
      if (typeof raw==='string' && raw.trim()) {
        const p=clip(compactLine(raw).replaceAll('\\','/'),120);
        const k=p.toLowerCase();
        const prev=byPath.get(k) || {};
        byPath.delete(k);
        byPath.set(k,{...prev,path:p,status:prev.dirty?'STALE':(prev.status || 'unchanged'),dirty:Boolean(prev.dirty)});
        continue;
      }
      if (!raw || typeof raw!=='object' || Array.isArray(raw) || typeof raw.path!=='string' || !raw.path.trim()) continue;
      const p=clip(compactLine(raw.path).replaceAll('\\','/'),120);
      const k=p.toLowerCase();
      const prev=byPath.get(k) || {};
      const rawSha=typeof (raw.sha256 ?? raw.sha ?? raw.hash)==='string'?String(raw.sha256 ?? raw.sha ?? raw.hash).trim():'';
      const sha=/^[a-f0-9]{6,64}$/i.test(rawSha)?rawSha.slice(0,16).toLowerCase():(prev.sha256 || '');
      const lines=typeof raw.lines==='string' && raw.lines.trim()?clip(compactLine(raw.lines),24):(prev.lines || '');
      const mtimeMs=Number.isFinite(Number(raw.mtime_ms ?? raw.mtimeMs)) && Number(raw.mtime_ms ?? raw.mtimeMs)>0
        ? Math.round(Number(raw.mtime_ms ?? raw.mtimeMs))
        : (prev.mtime_ms || 0);
      const rawStatus=typeof raw.status==='string'?raw.status.trim().toLowerCase():'';
      let dirty=raw.dirty===true || raw.stale===true || rawStatus==='stale' || rawStatus==='dirty';
      if (raw.dirty===false || raw.stale===false || rawStatus==='unchanged' || rawStatus==='fresh') dirty=false;
      else if (raw.dirty===undefined && raw.stale===undefined && !rawStatus && prev.dirty===true) dirty=true;
      const diffHunk=typeof (raw.diff_hunk ?? raw.diffHunk)==='string'
        ? clip(compactLine(stripInlineImageData(raw.diff_hunk ?? raw.diffHunk)),140)
        : (dirty && prev.diff_hunk ? prev.diff_hunk : '');
      const round=Number.isInteger(raw.round) && raw.round>0 ? raw.round : (prev.round || 0);
      byPath.delete(k);
      byPath.set(k,{
        path:p,
        ...(lines?{lines}:{}),
        ...(sha?{sha256:sha}:{}),
        ...(mtimeMs?{mtime_ms:mtimeMs}:{}),
        status:dirty?'STALE':'unchanged',
        dirty,
        ...(dirty && diffHunk?{diff_hunk:diffHunk}:{}),
        ...(round?{round}:{})
      });
    }
    const items=[...byPath.values()];
    if (items.length<=maxItems) return items;
    const dirtyItems=items.filter(x=>x.dirty);
    const cleanItems=items.filter(x=>!x.dirty);
    const keepDirty=dirtyItems.slice(-Math.min(dirtyItems.length,Math.max(2,Math.ceil(maxItems/2))));
    const keepClean=cleanItems.slice(-Math.max(0,maxItems-keepDirty.length));
    const keepSet=new Set([...keepDirty,...keepClean]);
    return items.filter(x=>keepSet.has(x)).slice(-maxItems);
  }
  function sanitizeCapsuleIndex(list,maxItems=8) {
    if (!Array.isArray(list)) return [];
    const byId=new Map();
    for (const raw of list) {
      if (typeof raw==='string' && raw.trim()) {
        const cid=clip(compactLine(raw),64);
        if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cid)) continue;
        const prev=byId.get(cid) || {};
        byId.delete(cid);
        byId.set(cid,{capsule_id:cid,...(prev.run_id?{run_id:prev.run_id}:{}),...(prev.topic?{topic:prev.topic}:{})});
        continue;
      }
      if (!raw || typeof raw!=='object' || Array.isArray(raw)) continue;
      const cid=clip(compactLine(String(raw.capsule_id ?? raw.capsuleId ?? raw.id ?? '')),64);
      if (!cid || !/^[a-zA-Z0-9._-]{1,64}$/.test(cid)) continue;
      const prev=byId.get(cid) || {};
      const rid=clip(compactLine(String(raw.run_id ?? raw.runId ?? prev.run_id ?? '')),80);
      const topic=clip(compactLine(stripInlineImageData(raw.topic ?? raw.summary ?? raw.goal ?? prev.topic ?? '')),96);
      const round=Number.isInteger(raw.round) && raw.round>0 ? raw.round : (prev.round || 0);
      const savedAt=Number.isFinite(Number(raw.saved_at ?? raw.savedAt)) && Number(raw.saved_at ?? raw.savedAt)>0
        ? Math.round(Number(raw.saved_at ?? raw.savedAt))
        : (prev.saved_at || 0);
      byId.delete(cid);
      byId.set(cid,{
        capsule_id:cid,
        ...(rid?{run_id:rid}:{}),
        ...(topic?{topic}:{}),
        ...(round?{round}:{}),
        ...(savedAt?{saved_at:savedAt}:{})
      });
    }
    return [...byId.values()].slice(-maxItems);
  }
  function sanitizeCodingCapsule(cc) {
    if (!cc || typeof cc!=='object' || Array.isArray(cc)) return null;
    const out={};
    if (cc.git_state && typeof cc.git_state==='object' && !Array.isArray(cc.git_state)) {
      const gs={};
      if (typeof cc.git_state.branch==='string' && cc.git_state.branch.trim()) gs.branch=clip(compactLine(cc.git_state.branch),64);
      if (typeof cc.git_state.dirty==='boolean') gs.dirty=cc.git_state.dirty;
      if (typeof cc.git_state.head==='string' && cc.git_state.head.trim()) gs.head=clip(compactLine(cc.git_state.head),40);
      if (typeof cc.git_state.status==='string' && cc.git_state.status.trim()) gs.status=clip(compactLine(cc.git_state.status),160);
      if (Array.isArray(cc.git_state.changed_files)) {
        const files=cc.git_state.changed_files.filter(f=>typeof f==='string' && f.trim()).map(f=>clip(compactLine(f),120)).slice(0,24);
        if (files.length) gs.changed_files=files;
      }
      if (Object.keys(gs).length) out.git_state=gs;
    }
    if (Array.isArray(cc.last_checks)) {
      const checks=cc.last_checks.slice(-8).map(c=>{
        if (typeof c==='string') return clip(compactLine(c),160);
        if (!c || typeof c!=='object') return null;
        const item={};
        if (typeof c.cmd==='string' && c.cmd.trim()) item.cmd=clip(compactLine(c.cmd),100);
        if (typeof c.target==='string' && c.target.trim()) item.target=clip(compactLine(c.target),100);
        if (Number.isInteger(c.exit_code)) item.exit_code=c.exit_code;
        if (typeof c.ok==='boolean') item.ok=c.ok;
        if (typeof c.summary==='string' && c.summary.trim()) item.summary=clip(compactLine(c.summary),160);
        if (Array.isArray(c.failing_tests) && c.failing_tests.length) item.failing_tests=c.failing_tests.map(x=>clip(compactLine(String(x)),80)).slice(0,8);
        return Object.keys(item).length?item:null;
      }).filter(Boolean);
      if (checks.length) out.last_checks=checks;
    }
    if (Array.isArray(cc.dev_servers)) {
      const ds=cc.dev_servers.slice(-6).map(d=>{
        if (typeof d==='string') return clip(compactLine(d),100);
        if (!d || typeof d!=='object') return null;
        const item={};
        if (typeof d.url==='string' && d.url.trim()) item.url=clip(compactLine(d.url),100);
        if (Number.isInteger(d.port) && d.port>0) item.port=d.port;
        if (typeof d.session_id==='string' && d.session_id.trim()) item.session_id=clip(compactLine(d.session_id),48);
        if (typeof d.cmd==='string' && d.cmd.trim()) item.cmd=clip(compactLine(d.cmd),64);
        if (typeof d.cwd==='string' && d.cwd.trim()) item.cwd=clip(compactLine(d.cwd),100);
        return Object.keys(item).length?item:null;
      }).filter(Boolean);
      if (ds.length) out.dev_servers=ds;
    }
    if (Array.isArray(cc.checkpoints)) {
      const cps=cc.checkpoints.slice(-10).map(cp=>{
        if (typeof cp==='string') return clip(compactLine(cp),80);
        if (!cp || typeof cp!=='object') return null;
        const id=cp.checkpoint_id || cp.id;
        if (typeof id!=='string' || !id.trim()) return null;
        return {
          checkpoint_id:clip(compactLine(id),64),
          ...(Array.isArray(cp.files) && cp.files.length?{files:cp.files.map(f=>clip(compactLine(String(f)),80)).slice(0,8)}:{})
        };
      }).filter(Boolean);
      if (cps.length) out.checkpoints=cps;
    }
    const pyVars=sanitizeReplVarsValue(cc.py_repl_vars);
    if (pyVars) out.py_repl_vars=pyVars;
    const replVars=sanitizeReplVarsValue(cc.repl_vars);
    if (replVars) out.repl_vars=replVars;
    if (Array.isArray(cc.edited_files)) {
      const byPath=new Map();
      for (const f of cc.edited_files) {
        if (typeof f==='string' && f.trim()) {
          const p=clip(compactLine(f),120);
          const k=p.replaceAll('\\','/').toLowerCase();
          byPath.delete(k);
          byPath.set(k,p);
        } else if (f && typeof f==='object' && !Array.isArray(f) && typeof f.path==='string' && f.path.trim()) {
          const p=clip(compactLine(f.path),120);
          const k=p.replaceAll('\\','/').toLowerCase();
          const item={
            path:p,
            ...(typeof f.lines==='string' && f.lines.trim()?{lines:clip(compactLine(f.lines),32)}:{}),
            ...(typeof f.op==='string' && f.op.trim()?{op:clip(compactLine(f.op),24)}:{})
          };
          byPath.delete(k);
          byPath.set(k,item);
        }
      }
      const files=[...byPath.values()].slice(-32);
      if (files.length) out.edited_files=files;
    }
    if (typeof cc.last_test_cmd==='string' && cc.last_test_cmd.trim()) {
      out.last_test_cmd=clip(compactLine(cc.last_test_cmd),200);
    } else if (cc.last_test_cmd && typeof cc.last_test_cmd==='object' && !Array.isArray(cc.last_test_cmd)) {
      const item={};
      if (typeof cc.last_test_cmd.cmd==='string' && cc.last_test_cmd.cmd.trim()) item.cmd=clip(compactLine(cc.last_test_cmd.cmd),160);
      if (Number.isInteger(cc.last_test_cmd.exit_code)) item.exit_code=cc.last_test_cmd.exit_code;
      if (typeof cc.last_test_cmd.ok==='boolean') item.ok=cc.last_test_cmd.ok;
      if (typeof cc.last_test_cmd.summary==='string' && cc.last_test_cmd.summary.trim()) item.summary=clip(compactLine(cc.last_test_cmd.summary),160);
      if (Object.keys(item).length) out.last_test_cmd=item;
    }
    if (Array.isArray(cc.open_symbols)) {
      const syms=[...new Set(cc.open_symbols.map(s=>{
        if (typeof s==='string' && s.trim()) return clip(compactLine(s),80);
        if (s && typeof s==='object' && !Array.isArray(s)) {
          const nm=String(s.name || s.symbol || s.id || '').trim();
          const fp=String(s.path || s.file || '').trim();
          const ln=Number.isInteger(s.line)?`@${s.line}`:'';
          if (nm) return clip(compactLine((fp?`${fp}:`:'')+nm+ln),80);
        }
        return '';
      }).filter(Boolean))].slice(-32);
      if (syms.length) out.open_symbols=syms;
    }
    if (typeof cc.repl_stale==='boolean') out.repl_stale=cc.repl_stale;
    if (typeof cc.pty_stale==='boolean') out.pty_stale=cc.pty_stale;
    const replTs=Number(cc.py_repl_updated_at || cc.repl_updated_at || 0);
    if (Number.isFinite(replTs) && replTs>0) out.py_repl_updated_at=replTs;
    const readFiles=sanitizeReadFiles(cc.read_files || cc.readFiles,24);
    if (readFiles.length) out.read_files=readFiles;
    const capIdx=sanitizeCapsuleIndex(cc.capsule_index || cc.capsuleIndex,12);
    if (capIdx.length) out.capsule_index=capIdx;
    if (!Object.keys(out).length) return null;
    const encBytes=obj=>new TextEncoder().encode(JSON.stringify(obj)).length;
    if (encBytes(out)>CODING_CAPSULE_MAX_BYTES) {
      for (const arrKey of ['read_files','capsule_index','open_symbols','edited_files','last_checks','dev_servers','checkpoints']) {
        while (Array.isArray(out[arrKey]) && out[arrKey].length>1 && encBytes(out)>CODING_CAPSULE_MAX_BYTES) {
          out[arrKey].shift();
        }
        if (encBytes(out)<=CODING_CAPSULE_MAX_BYTES) break;
      }
      if (encBytes(out)>CODING_CAPSULE_MAX_BYTES && Array.isArray(out.git_state?.changed_files)) {
        while (out.git_state.changed_files.length>1 && encBytes(out)>CODING_CAPSULE_MAX_BYTES) {
          out.git_state.changed_files.pop();
        }
      }
      for (const dropKey of ['capsule_index','read_files','dev_servers','checkpoints','open_symbols','repl_vars','py_repl_vars','last_checks']) {
        if (encBytes(out)<=CODING_CAPSULE_MAX_BYTES) break;
        if (dropKey in out) delete out[dropKey];
      }
    }
    return Object.keys(out).length?out:null;
  }
  function sanitizeWindowAnchors(list) {
    if (!Array.isArray(list)) return [];
    const byKey=new Map();
    for (const raw of list) {
      if (!raw) continue;
      if (typeof raw==='string') {
        const cleanStr=clip(compactLine(stripInlineImageData(raw)),120);
        if (!cleanStr) continue;
        byKey.delete('str:'+cleanStr.toLowerCase());
        byKey.set('str:'+cleanStr.toLowerCase(),cleanStr);
        continue;
      }
      if (typeof raw!=='object' || Array.isArray(raw)) continue;
      const hwnd=Number.isSafeInteger(raw.hwnd)?raw.hwnd:(typeof raw.hwnd==='string' && /^\d+$/.test(raw.hwnd.trim())?Number(raw.hwnd.trim()):null);
      const process=clip(compactLine(stripInlineImageData(raw.process || raw.app || '')),48);
      const title=clip(compactLine(stripInlineImageData(raw.title || '')),80);
      const anchor=clip(compactLine(stripInlineImageData(raw.anchor || raw.view || raw.url || '')),80);
      if (hwnd===null && !process && !title && !anchor) continue;
      const entry={
        ...(hwnd!==null?{hwnd}:{}),
        ...(process?{process}:{}),
        ...(title?{title}:{}),
        ...(anchor?{anchor}:{})
      };
      const k=hwnd!==null?'hwnd:'+hwnd:('win:'+(process+'|'+title).toLowerCase());
      byKey.delete(k);
      byKey.set(k,entry);
    }
    return [...byKey.values()].slice(-8);
  }
  function sanitizeWorkTabIds(list) {
    if (!Array.isArray(list)) return [];
    const byKey=new Map();
    for (const raw of list) {
      if (raw===null || raw===undefined) continue;
      if (typeof raw==='number' && Number.isSafeInteger(raw)) {
        const k='tab:'+raw;
        byKey.delete(k);byKey.set(k,raw);
        continue;
      }
      if (typeof raw==='string' && raw.trim()) {
        const s=clip(compactLine(stripInlineImageData(raw)),48);
        if (!s) continue;
        const num=/^-?\d+$/.test(s)?Number(s):s;
        const k='tab:'+String(num);
        byKey.delete(k);byKey.set(k,num);
        continue;
      }
      if (typeof raw==='object' && !Array.isArray(raw)) {
        const id=raw.tab_id ?? raw.id;
        if (id===null || id===undefined || id==='') continue;
        const cleanId=typeof id==='number' && Number.isSafeInteger(id)?id:clip(compactLine(String(id)),48);
        const title=clip(compactLine(stripInlineImageData(raw.title || '')),64);
        const anchor=clip(compactLine(stripInlineImageData(raw.anchor || raw.url || raw.view || '')),80);
        const k='tab:'+String(cleanId);
        byKey.delete(k);
        byKey.set(k,(title || anchor)?{tab_id:cleanId,...(title?{title}:{}),...(anchor?{anchor}:{})}:cleanId);
      }
    }
    return [...byKey.values()].slice(-8);
  }
  function sanitizeIssuedMutations(obj) {
    if (!obj || typeof obj!=='object' || Array.isArray(obj)) return null;
    obj=globalThis.GeminiOfficeProtocol?.mergeMutations({},obj,16)||obj;
    const entries=[];
    for (const [k,v] of Object.entries(obj)) {
      const cleanK=clip(compactLine(k),160);
      if (!cleanK || v===undefined || v===null) continue;
      if (typeof v==='string') {
        const cleanV=clip(compactLine(stripInlineImageData(v)),120);
        if (cleanV) entries.push([cleanK,cleanV]);
      } else if (typeof v==='object' && !Array.isArray(v)) {
        const compact={};
        for (const [fk,fv] of Object.entries(v)) {
          if (IMAGE_FIELD_RE.test(fk)) continue;
          if (['string','number','boolean'].includes(typeof fv)) {
            compact[fk]=typeof fv==='string'?clip(compactLine(stripInlineImageData(fv)),80):fv;
          }
        }
        if (Object.keys(compact).length) entries.push([cleanK,compact]);
      }
    }
    if (!entries.length) return null;
    return Object.fromEntries(entries.slice(-16));
  }
  function canonicalArtifactKey(raw,outRoot='') {
    let p=String(raw || '').replace(/\s*\[sha256:[0-9a-f]+\]$/i,'').trim().replaceAll('\\','/').replace(/\/+$/,'');
    if (!p) return '';
    const rk=String(outRoot || '').trim().replaceAll('\\','/').replace(/\/+$/,'');
    if (rk && !/^[A-Za-z]:\//.test(p) && !p.startsWith('/')) return (rk+'/'+p).toLowerCase();
    return p.toLowerCase();
  }
  function extractJournalFallbackHandles(summaryText) {
    const out={spills:[],windows:[],workTabs:[]};
    const raw=String(summaryText || '').trim();
    if (!raw || !/^#{1,2}\s+Active Handles/m.test(raw)) return out;
    let inHandles=false;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line=rawLine.trim();
      if (!line) continue;
      if (line.startsWith('## ')) {inHandles=line.slice(3).trim().toLowerCase().startsWith('active handles');continue;}
      if (line.startsWith('# ')) {inHandles=false;continue;}
      if (!inHandles) continue;
      const body=line.replace(/^-\s*/,'');
      if (/^spills\s*:/i.test(body)) {
        for (const s of body.replace(/^spills\s*:\s*/i,'').split(/[,，、;；]+/).map(x=>x.trim()).filter(Boolean)) out.spills.push(s);
      } else if (/^windows\s*:/i.test(body)) {
        for (const w of body.replace(/^windows\s*:\s*/i,'').split(/[;；]+/).map(x=>x.trim()).filter(Boolean)) out.windows.push(w);
      } else if (/^work_tabs\s*:/i.test(body)) {
        for (const t of body.replace(/^work_tabs\s*:\s*/i,'').split(/[,，、;；\s]+/).map(x=>x.trim()).filter(Boolean)) out.workTabs.push(t);
      }
    }
    return out;
  }
  // Single deduplicated Handle Table (<= 1.8K): A*=artifacts, S*=spills, P*=active PTYs, W*=windows/tabs (zero screenshots).
  function buildHandleTable(n,opts={}) {
    const maxChars=Number.isFinite(opts.maxChars)?Math.max(160,opts.maxChars):MAX_HANDLE_TABLE_CHARS;
    const foldInactive=opts.foldInactive || false;
    const safe=s=>escapeBoundaries(compactLine(stripInlineImageData(s)));
    const outRoot=typeof n?.outputRoot==='string'?n.outputRoot.trim():'';
    const rootNorm=outRoot.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase();
    const rel=p=>{
      const s=String(p || '').trim();
      const sNorm=s.replaceAll('\\','/');
      if (rootNorm && sNorm.toLowerCase().startsWith(rootNorm+'/')) return s.slice(rootNorm.length+1);
      return s;
    };

    // 1. A*: unify verifiedArtifacts + pinnedArtifacts + outputReceipts + readbacks (strict single entry per path).
    const artMap=new Map();
    const rbByCanon=new Map();
    if (n?.readbacks && typeof n.readbacks==='object' && !Array.isArray(n.readbacks)) {
      for (const [k,v] of Object.entries(n.readbacks)) {
        const ck=canonicalArtifactKey(k,outRoot);
        if (ck && typeof v==='string' && v.trim()) rbByCanon.set(ck,v.trim());
      }
    }
    const putArt=(rawPath,sha='',extra={})=>{
      const cleanPath=String(rawPath || '').replace(/\s*\[sha256:[0-9a-f]+\]$/i,'').trim();
      if (!cleanPath) return;
      const ck=canonicalArtifactKey(cleanPath,outRoot);
      if (!ck) return;
      const old=artMap.get(ck) || {path:cleanPath,sha8:'',rb:'',verified:false,missing:false};
      const s8=typeof sha==='string' && /^[0-9a-f]{8,}$/i.test(sha)?sha.slice(0,8).toLowerCase():'';
      const bestPath=cleanPath.length>=old.path.length?cleanPath:old.path;
      const rb=extra.rb || old.rb || rbByCanon.get(ck) || '';
      const merged={
        path:bestPath,
        sha8:s8 || old.sha8,
        rb,
        verified:Boolean(old.verified || extra.verified || s8 || rb),
        missing:extra.missing===true || (old.missing && extra.missing!==false)
      };
      artMap.delete(ck);
      artMap.set(ck,merged);
    };
    for (const a of Array.isArray(n?.pinnedArtifacts)?n.pinnedArtifacts:[]) {
      const s=typeof a==='string'?a:(a?.path || '');
      putArt(s,(s.match(/\[sha256:([0-9a-f]+)\]$/i) || [])[1] || a?.sha256 || '',{verified:false});
    }
    for (const a of Array.isArray(n?.verifiedArtifacts)?n.verifiedArtifacts:[]) {
      const s=typeof a==='string'?a:(a?.path || '');
      putArt(s,(s.match(/\[sha256:([0-9a-f]+)\]$/i) || [])[1] || a?.sha256 || '',{verified:true});
    }
    if (n?.outputReceipts && typeof n.outputReceipts==='object' && !Array.isArray(n.outputReceipts)) {
      for (const v of Object.values(n.outputReceipts)) {
        if (v?.path) putArt(v.path,v.sha256 || '',{rb:typeof v.rb==='string'?v.rb:'',verified:v.exists!==false,missing:v.exists===false});
      }
    }
    for (const [ck,rb] of rbByCanon.entries()) {
      if (!artMap.has(ck)) putArt(ck,'',{rb,verified:true});
    }

    const artifacts=[...artMap.values()].slice(-12).map((a,idx)=>{
      const id='A'+(idx+1);
      const dispPath=safe(rel(a.path));
      const shaPart=a.sha8 || '-';
      const rbPart=a.missing?'missing':(a.rb?'rb_ok('+safe(a.rb)+')':(a.verified?'rb_ok':'pinned'));
      return {id,kind:'A',key:canonicalArtifactKey(a.path,outRoot),path:a.path,display:dispPath,sha8:shaPart,rb:rbPart,
        line:`${id}=${dispPath}|${shaPart}|${rbPart}`};
    });

    // 2. S*: pinnedSpills + spillMeta (plus journalSummary fallback only when pinnedSpills empty).
    const jFallback=extractJournalFallbackHandles(n?.journalSummary);
    const sm=n?.spillMeta && typeof n.spillMeta==='object' && !Array.isArray(n.spillMeta)?n.spillMeta:{};
    const rawSpills=Array.isArray(n?.pinnedSpills) && n.pinnedSpills.length?n.pinnedSpills:jFallback.spills;
    const seenSpill=new Set(), spills=[];
    for (const rawId of rawSpills) {
      const sid=safe(String(rawId || ''));
      if (!sid || seenSpill.has(sid)) continue;
      seenSpill.add(sid);
      const m=sm[sid] && typeof sm[sid]==='object'?sm[sid]:{};
      const tool=safe(m.tool || '-') || '-';
      const bytesVal=Number.isFinite(Number(m.bytes)) && Number(m.bytes)>0?String(Math.round(Number(m.bytes)))
        :(Number.isFinite(Number(m.chars)) && Number(m.chars)>0?String(Math.round(Number(m.chars))):'0');
      const summary=clip(safe(m.summary || m.target || '-'),52) || '-';
      const id='S'+(spills.length+1);
      spills.push({id,kind:'S',spillId:sid,line:`${id}=${sid}|${tool}|${bytesVal}|${summary}`});
      if (spills.length>=MAX_PINNED_SPILLS) break;
    }

    // 3. P*: PTY sessions (exclude closed===true; keep alive idle ConPTYs; annotate stale sessions for on-demand rebuild).
    const seenPty=new Set(), ptys=[];
    for (const p of Array.isArray(n?.ptySessions)?n.ptySessions:[]) {
      if (!p || p.closed===true) continue;
      const pid=safe(typeof p==='string'?p:(p.session_id || ''));
      if (!pid || seenPty.has(pid)) continue;
      seenPty.add(pid);
      const cwd=clip(safe(p.cwd || '-'),64) || '-';
      const isStale=typeof p==='object' && (p.stale===true || p.alive===false || p.exited===true || /^(?:stale|exited|dead|terminated)$/i.test(String(p.status || '')));
      const stateTag=isStale?'stale(按需重建)':'alive';
      const id='P'+(ptys.length+1);
      ptys.push({id,kind:'P',sessionId:pid,line:`${id}=${pid}|${cwd}|${stateTag}`});
      if (ptys.length>=6) break;
    }

    // 4. W*: windowAnchors + workTabIds (zero screenshots; fallback to journalSummary only if both empty).
    const rawWins=sanitizeWindowAnchors(Array.isArray(n?.windowAnchors) && n.windowAnchors.length?n.windowAnchors:jFallback.windows);
    const rawTabs=sanitizeWorkTabIds(Array.isArray(n?.workTabIds) && n.workTabIds.length?n.workTabIds:jFallback.workTabs);
    const seenWin=new Set(), windows=[];
    for (const w of rawWins) {
      let hwndOrProc='', title='', anchor='active';
      if (typeof w==='string') {
        const m=w.match(/^([^(（]+)[(（]([^)）]+)[)）]$/);
        if (m) {hwndOrProc=safe(m[1]);title=clip(safe(m[2]),42);}
        else {hwndOrProc='win';title=clip(safe(w),42);}
      } else {
        hwndOrProc=w.hwnd!==undefined?String(w.hwnd):safe(w.process || 'win');
        title=clip(safe(w.process && w.hwnd!==undefined?(w.process+':'+(w.title || '')):w.title || w.process || '-'),48);
        anchor=clip(safe(w.anchor || 'active'),42) || 'active';
      }
      const dedupKey=('w:'+hwndOrProc+'|'+title).toLowerCase();
      if (seenWin.has(dedupKey)) continue;
      seenWin.add(dedupKey);
      const id='W'+(windows.length+1);
      windows.push({id,kind:'W',line:`${id}=${hwndOrProc}|${title || '-'}|${anchor}`});
    }
    for (const t of rawTabs) {
      const tabId=typeof t==='object'?String(t.tab_id):String(t);
      const title=typeof t==='object' && t.title?clip(safe(t.title),40):'work_tab';
      const anchor=typeof t==='object' && t.anchor?clip(safe(t.anchor),40):'active';
      const dedupKey='tab:'+tabId.toLowerCase();
      if (seenWin.has(dedupKey)) continue;
      seenWin.add(dedupKey);
      const id='W'+(windows.length+1);
      windows.push({id,kind:'W',line:`${id}=tab:${safe(tabId)}|${title}|${anchor}`});
    }

    const emittedArtifactKeys=new Set(artifacts.map(a=>a.key).filter(Boolean));
    let aLines=artifacts.map(x=>x.line);
    let pLines=ptys.map(x=>x.line);
    let sLines=spills.map(x=>x.line);
    let wLines=windows.map(x=>x.line);

    const foldList=(list,prefix,mode)=>{
      if (!list.length) return list;
      if (mode==='all') return [`${prefix}_folded=${list.length}`];
      if (mode==='partial' && list.length>1) return [list[list.length-1],`${prefix}_folded=+${list.length-1}`];
      return list;
    };
    if (foldInactive==='partial' || foldInactive===true) {
      sLines=foldList(sLines,'S','partial');
      wLines=foldList(wLines,'W','partial');
    } else if (foldInactive==='all') {
      sLines=foldList(sLines,'S','all');
      wLines=foldList(wLines,'W','all');
    }

    const joinAll=()=>[...aLines,...pLines,...sLines,...wLines].join(' ; ');
    if (joinAll().length>maxChars) {
      sLines=foldList(sLines,'S','partial');
      wLines=foldList(wLines,'W','partial');
    }
    if (joinAll().length>maxChars) {
      sLines=foldList(sLines,'S','all');
      wLines=foldList(wLines,'W','all');
    }
    if (joinAll().length>maxChars && aLines.length) {
      // Tighten long readback digests first before dropping oldest artifacts.
      aLines=artifacts.map(a=>`${a.id}=${clip(a.display,72)}|${a.sha8}|${a.rb.startsWith('rb_ok(')?'rb_ok':a.rb}`);
    }
    while (joinAll().length>maxChars && aLines.length>1) aLines.shift();
    while (joinAll().length>maxChars && pLines.length>1) pLines.shift();
    let text=joinAll();
    if (text.length>maxChars) text=clip(text,maxChars);

    return {
      artifacts,spills,ptys,windows,
      lines:[...aLines,...pLines,...sLines,...wLines],
      text,
      emittedArtifactKeys,
      hasArtifacts:artifacts.length>0,
      hasSpills:spills.length>0,
      hasPtys:ptys.length>0,
      hasWindows:rawWins.length>0,
      hasWorkTabs:rawTabs.length>0
    };
  }

  function formatGrantLine(g,safe,rel) {
    const cleanG=sanitizeGrant(g);
    if (!cleanG) return '';
    const parts=[];
    if (cleanG.explicitOnly) parts.push('工具限:'+safe(cleanG.explicitOnly));
    if (cleanG.readOnlyPrompt) parts.push('只读');
    if (cleanG.localImageOnly) parts.push('不传图');
    if (cleanG.windowObservation) parts.push('仅观察窗');
    if (cleanG.codingTask) parts.push('代码任务');
    if (cleanG.reviewOnly) parts.push('仅审查');
    if (cleanG.projectOnly) parts.push('仅项目内');
    if (cleanG.businessGoal) parts.push('业务目标');
    if (cleanG.artifactGoal) parts.push('成品交付');
    if (cleanG.explainOnly) parts.push('仅解释');
    if (cleanG.answerLastLine) parts.push('末行作答');
    if (cleanG.businessSources?.length) parts.push('数据源:'+cleanG.businessSources.slice(0,4).map(safe).join(','));
    if (cleanG.targetProject) parts.push('目标:'+safe(cleanG.targetProject));
    if (cleanG.paths?.length) parts.push('路径:'+cleanG.paths.slice(0,6).map(p=>safe(rel?rel(p):p)).join(','));
    if (cleanG.outputs?.length) parts.push('须产:'+cleanG.outputs.slice(0,6).map(o=>safe(o.path)).join(','));
    if (cleanG.urls?.length) parts.push('网址:'+cleanG.urls.slice(0,4).map(safe).join(','));
    if (cleanG.screenWindow) parts.push('窗:'+safe(cleanG.screenWindow));
    if (cleanG.screenName) parts.push('截屏名:'+safe(cleanG.screenName));
    return clip(parts.join('；'),460);
  }

  function buildLocalMemoContext() {
    const snap=collectNotes(null).base;
    const sections=[];
    const locked=[];
    const ht=buildHandleTable(snap,{maxChars:1000});
    if (snap.runId) locked.push('run_id:'+snap.runId);
    if (snap.outputRoot) locked.push('输出目录:'+clip(snap.outputRoot,60));
    const grantStr=formatGrantLine(snap.grant,s=>compactLine(s));
    if (grantStr) locked.push('授权:'+clip(grantStr,140));
    if (snap.plan?.steps?.length) {
      const done=Number.isInteger(snap.plan.completedCount)?snap.plan.completedCount:snap.plan.steps.filter(s=>s.status==='completed').length;
      const all=Number.isInteger(snap.plan.totalCount)?snap.plan.totalCount:snap.plan.steps.length;
      const openStep=snap.plan.steps.find(s=>!s.summary && s.status==='in_progress') ||
        snap.plan.steps.find(s=>!s.summary && s.status==='pending');
      locked.push('计划:'+done+'/'+all+'步'+(openStep?'(当前:'+clip(compactLine(openStep.step),64)+')':''));
    }
    if (prior?.model?.length) {
      const ids=prior.model.map(i=>i?.id).filter(Boolean).slice(0,12);
      locked.push('上段交接:'+prior.model.length+'条'+(ids.length?'(ID '+ids.join(',')+'，修订须 supersedes)':''));
    }
    if (locked.length) sections.push('【本机已锁定(勿重复)】'+locked.join('；'));
    if (ht.text) sections.push('【Handle Table(引用请用A1/S1/P1/W1短句柄)】'+ht.text);

    const overrides=collectOverrides();
    if (overrides.length) {
      const picked=overrides.length>6?[overrides[0],...overrides.slice(-5)]:overrides;
      sections.push('【用户纠偏锚点(须核实进constraints)】'+picked.map(o=>'T'+o.t+':'+o.text).join(' | '));
    }
    const errors=collectOpenErrors(prior?.openErrors);
    if (errors.length) sections.push('【未解决报错·最新优先/工具报错(须提炼进dead_ends)】'+errors.map(e=>clip(e.err,74)).join(' | '));

    const modifiedNames=[];
    const pushBase=(list,raw,max)=>{
      const base=baseWithParent(raw);
      if (base && !list.includes(base) && list.length<max) list.push(base);
    };
    const artifactCanon=ht.emittedArtifactKeys;
    for (const g of groups) {
      if (ws.contextMemo?.isPrompt?.(g.label)) continue;
      for (const s of g.steps) for (const raw of extractReceiptPayloads(s.q)) {
        const val=parseReceiptJson(raw);
        if (!val || typeof val!=='object') continue;
        for (const f of Array.isArray(val.files)?val.files.slice(0,4):[]) if (f?.path && !artifactCanon.has(canonicalArtifactKey(f.path,snap.outputRoot))) pushBase(modifiedNames,f.path,6);
        if ((val.verified===true || (typeof val.action==='string' && mutatingActionRe.test(val.action))) && typeof val.path==='string' && !artifactCanon.has(canonicalArtifactKey(val.path,snap.outputRoot))) pushBase(modifiedNames,val.path,6);
        if (typeof val.成品路径==='string' && !artifactCanon.has(canonicalArtifactKey(val.成品路径,snap.outputRoot))) pushBase(modifiedNames,val.成品路径,6);
      }
    }
    if (modifiedNames.length) sections.push('【已改/新建文件】'+modifiedNames.join('、'));
    return clip(sections.join(' '),1700);
  }

  async function syncOptionsSnapshot() {
    const refresh=async()=>{
      const saved=await chrome.storage.local.get(key);
      if (saved && Object.hasOwn(saved,key)) userOptions=readOptions(saved[key]);
    };
    try {
      if (globalThis.navigator?.locks?.request) {
        await navigator.locks.request(key,{mode:'shared'},refresh);
      } else {
        await refresh();
      }
    } catch {}
  }
  function checkpoint() {
    if (!canMemo() || checkpointTask) return;
    const memo=ws.contextMemo;
    if (!memo) return;
    // Reserve live-chat synthetic L2 memo prompts strictly for pure non-tool Chat Mode
    // rollovers or explicit user /compact (planEarly). Active tool runs rely on RunJournal
    // auto-harvested coding_capsule + office.plan working_memory instead.
    const allowMemo=typeof memo.canRunForContext==='function'
      ? memo.canRunForContext({toolRunActive:isNativeActive(),explicitCompact:early})
      : (!isNativeActive() || early);
    if (!allowMemo) return;
    if (document.querySelector(busy)) {wake(400);return;}
    const path=route, selected=mode();
    const current=()=>ws.route()===path && canMemo() && mode()===selected && !document.querySelector(busy);
    const ticket=memo.matches(path,selected)?memo.ticket:null;
    if (currentProof() && retryId!==ticket.id) {
      const stamp=ticket.id+'|'+revision+'|'+loadedPrior;
      if (stamp!==lastCheckpoint) {
        lastCheckpoint=stamp;
        show(memo.fallback?'模型摘要未通过核验，已改用本机保底摘要':readyLabel,notes());
        try {globalThis.GeminiOfficeNative?.onPreCompactUpdate?.();} catch {}
      }
      return;
    }
    lastCheckpoint='';
    let replace='';
    if (ticket) {
      if (!isEvidenceHydrated(path)) {
        void ensureEvidenceHydrated(path).then(()=>{if (route===path) wake(0);});
        return;
      }
      const timeoutMs=memoTimeoutMs();
      const rejected=memo.state==='unverified' && Date.now()-memo.seenAt>=2400;
      const stalled=(memo.state==='posted' || memo.state==='waiting') && Date.now()-ticket.time>=timeoutMs;
      const retry=retryId===ticket.id || memo.state==='outdated' || (rejected || stalled) && ticket.attempt<2;
      // Attempt-2 also failed / timed out: never lock the chat — degrade to the deterministic host summary.
      if (!retry && ticket.attempt>=2 && (rejected || stalled || memo.state==='unverified' && Date.now()-ticket.time>timeoutMs) && memo.useFallback?.(ticket.id)) {
        preparedNotes=null;lastCheckpoint='';
        try {globalThis.GeminiOfficeNative?.onPreCompactUpdate?.();} catch {}
        wake(0);return;
      }
      if (!retry) {
        const overdue=Date.now()-ticket.time>timeoutMs;
        show(rejected || overdue?'模型摘要尚未核对，可在上下文面板重试':'正在等待当前 Gemini 的交接摘要');
        if (!rejected && (!overdue || memo.state==='posted' && !stalled)) wake(memo.state==='unverified'?2500:5000);
        return;
      }
      replace=ticket.id;
    }
    if (!canAskModelNow()) {
      show('本轮发送完成后，请当前 Gemini 整理交接');wake(1200);return;
    }
    checkpointTask=(async()=>{
      const account=await ws.history?.identity?.();
      await syncOptionsSnapshot();
      await ensureEvidenceHydrated(path);
      if (!account) {
        if (globalThis.GeminiOfficeNative?.phase==='precompact_pause') {
          finishPreCompactFallback('guest_mode');
          try {globalThis.GeminiOfficeNative?.onPreCompactUpdate?.();} catch {}
        }
        return;
      }
      if (!current()) {if (current()) wake(1200);return;}
      await loadPrior(account,false);
      if (await ws.history.identity()!==account || !current() || !canAskModelNow()) return;
      const scope={account,source:path,mode:selected};
      const reply=await message('memo-acquire',{...scope,replace,repair:!!replace && (memo.state==='unverified' || memo.state==='posted')});
      if (!reply?.ticket) {wake(1800);return;}
      const {ticket:next,created}=reply;
      let sent=false;
      try {
        if (!current()) return;
        retryId='';memo.bind(next);
        if (created) {
          if (await ws.history.identity()!==account || !current()) return;
          sent=await askModelNow(memo.prompt(next,buildLocalMemoContext()),current);
        }
      } finally {
        if (created && !sent) {
          await message('memo-release',{...scope,id:next.id});
          if (memo.ticket?.id===next.id) memo.bind(null);
        }
      }
    })().catch(()=>wake(2000)).finally(()=>{
      checkpointTask=null;
      wake(80);
    });
  }
  function flushMeasuredContext(settled){
    persistEvidenceCache();
    if(total>0)void persistTokenMeter(settled);
    streamPersistPending=false;
    lastStreamPersistAt=Date.now();
  }
  function measure() {
    reset();
    announcePage();
    if (ws.contextMemo?.ticket) {
      const settled=!document.querySelector(busy);
      // P1-20: Await IndexedDB hydration before finalizing any anchor verification after page reload.
      if (settled && !isEvidenceHydrated(route)) {
        const forRoute=route;
        void ensureEvidenceHydrated(forRoute).then(()=>{if (route===forRoute) wake(0);});
      } else {
        const prevState=ws.contextMemo.state;
        ws.contextMemo.inspect(groups,route,mode(),revision,prior,settled);
        if (ws.contextMemo.state==='ready' && (prevState!=='ready' || globalThis.GeminiOfficeNative?.phase==='precompact_pause')) {
          try {globalThis.GeminiOfficeNative?.onPreCompactUpdate?.();} catch {}
        }
      }
    }
    if (ws.chatRoute(route) && (!loadedPrior || loadedPriorGuest) && !priorRead) {
      const path=route;
      priorRead=(async()=>{
        const signed=await ws.history?.identity?.();
        if (path!==route) return;
        if (signed) {
          if (loadedPrior!==signed+'|'+path) await loadPrior(signed,false);
          return;
        }
        const guest=await resolveAccount(true);
        if (path!==route || !guest || loadedPrior===guest+'|'+path) return;
        await loadPrior(guest,true);
      })().catch(()=>{}).finally(()=>{if(path===route) priorRead=null;});
    }
    let sawDirty=false, fileMetaRefreshed=false;
    for (const g of dirty) {
      sawDirty=true;
      let units=0, files=false, namedFiles=false, hadUnseenStep=false, absorbedGroup=false;
      const canAbsorbGroup=hydratedBaselinePending>0 && (hydratedGroupKeys.has(g.key) || hydratedRemainingSlots>0);
      const steps=g.steps;
      for (let idx=0;idx<steps.length;idx++) {
        const step=steps[idx];
        const size=rowSize(step);
        units+=size.count;
        const sk=stableStepKey(g,step,idx);
        const unseen=!stepHighest.has(sk);
        if (unseen) hadUnseenStep=true;
        const prevStep=stepHighest.get(sk) || 0;
        let delta=size.count-prevStep;
        if (unseen && canAbsorbGroup && hydratedBaselinePending>0 && delta>0) {
          const absorbed=Math.min(delta,hydratedBaselinePending,meterBaseline);
          if (absorbed>0) {
            hydratedBaselinePending-=absorbed;
            meterBaseline-=absorbed;
            delta-=absorbed;
            absorbedGroup=true;
          }
        }
        total+=delta;
        stepHighest.set(sk,size.count);
        const prevThought=stepThoughtGenerated.get(sk) || 0;
        const nextThought=size.thoughtTokensGenerated || 0;
        if (nextThought!==prevThought) {
          thoughtTokensGenerated=Math.max(0,thoughtTokensGenerated+(nextThought-prevThought));
          stepThoughtGenerated.set(sk,nextThought);
        }
        if (size.files) {
          files=true;
          if (size.attachmentRefs?.length) namedFiles=true;
        }
      }
      if (absorbedGroup) {
        hydratedGroupKeys.delete(g.key);
        if (hydratedRemainingSlots>0) hydratedRemainingSlots--;
      }
      if (recordGroupEvidence(g,steps)) fileMetaRefreshed=true;
      if (files) fileGroups.add(g.key);else fileGroups.delete(g.key);
      if (namedFiles) namedFileGroups.add(g.key);else namedFileGroups.delete(g.key);
      if (!g.partialHead || hadUnseenStep) highest.set(g.key,units);
    }
    if (sawDirty && nodeKeyRows.size) {
      for (const [nk,meta] of [...nodeKeyRows.entries()]) {
        if (meta?.row?.id) {
          const rowKey=route+'|row:'+meta.row.id;
          migrateNodeKeyToRowKey(nk,rowKey);
          rowStableKeys.set(meta.row,rowKey);
        }
      }
    }
    if (sawDirty && hydratedRemainingSlots>0) hydratedRemainingSlots=0;
    if (fileMetaRefreshed && fileGroups.size) {
      for (const g of groups) {
        if (!fileGroups.has(g.key)) continue;
        let units=0;
        for (let idx=0;idx<g.steps.length;idx++) {
          const step=g.steps[idx];
          cache.delete(step.row);
          const size=rowSize(step);
          units+=size.count;
          const sk=stableStepKey(g,step,idx);
          const prevStep=stepHighest.get(sk) || 0;
          total+=size.count-prevStep;
          stepHighest.set(sk,size.count);
        }
        highest.set(g.key,units);
      }
    }
    if (sawDirty || streamPersistPending) {
      if(measuringStream && lastStreamPersistAt!==null && Date.now()-lastStreamPersistAt<2000){
        streamPersistPending=true;
        scheduleRunLedger(route);
      }
      else flushMeasuredContext(!measuringStream && streamPersistPending);
    }
    hasFiles=fileGroups.size>0;
    hasNamedAttachments=namedFileGroups.size>0;
    dirty.clear();
    const limitNow=currentLimit();
    const signature=[route,total,highest.size,hasFiles,hasNamedAttachments,userOptions.auto,limitNow,early,ws.contextMemo?.state,ws.contextMemo?.ticket?.id,canRetry()].join('|');
    if (signature!==lastSignal) {lastSignal=signature;notify();}
    if (!wantedMemo() && !pending && !resuming && (notice===readyLabel || /当前 Gemini|模型摘要|保底摘要/.test(notice))) show('');else drawNotice();
    checkpoint();
  }
  function observe(next,streaming=false) {
    reset();
    if(measuringStream&&!streaming)streamPersistPending=true;
    measuringStream=streaming;
    if (next!==groups) {
      // A4-1: Diff against previous group references so unchanged groups are never spuriously dirty-marked.
      const prevSet=new Set(groups);
      let changed=next.length!==groups.length;
      groups=next;
      for (const g of groups) {
        if (!prevSet.has(g)) {
          changed=true;
          dirty.add(g);
          for (const step of g.steps) owners.set(step.row,g);
        }
      }
      if (changed) revision++;
    }
    if (!streaming) {clearTimeout(timer);timer=null;measure();return;}
    if (!timer) timer=setTimeout(()=>{timer=null;measure();},300);
  }
  document.addEventListener('gemini-office:image-proof',()=>{
    for (const group of groups) {
      dirty.add(group);
      for (const step of group.steps) cache.delete(step.row);
    }
    wake(0);
  });
  window.addEventListener('gemini-office:native-ready',()=>wake(0));
  function invalidate(row) {
    cache.delete(row);
    const group=owners.get(row);
    if (group) {dirty.add(group);revision++;}
  }
  function extractReceiptPayloads(qEl) {
    const out=[];
    if (!qEl) return out;
    const legacy=[...qEl.querySelectorAll('.function-result-content')];
    if (legacy.length) {
      for (const node of legacy) {
        const text=node.textContent;
        if (text && text.length<=200000) out.push(text);
      }
      return out;
    }
    const raw=qEl.textContent || '';
    if (!raw.includes('<function_result')) return out;
    const re=/<function_result\b[^>]*>([\s\S]*?)<\/function_result>/gi;
    let m;
    while ((m=re.exec(raw))!==null) {
      const body=m[1].trim();
      if (!body || body.length>200000) continue;
      out.push(body);
    }
    return out;
  }
  function parseReceiptJson(text) {
    const trimmed=String(text || '').trim();
    if (!trimmed) return null;
    try {return JSON.parse(trimmed);} catch {}
    // Native receipts may append image attachment labels on subsequent lines after the JSON payload.
    const firstLine=trimmed.split('\n')[0]?.trim();
    if (firstLine && firstLine.startsWith('{') && firstLine.endsWith('}')) {
      try {return JSON.parse(firstLine);} catch {}
    }
    return null;
  }

  function compactPlan(plan,maxOpen=16) {
    if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return null;
    const limitOpen=Math.max(1,Number.isInteger(maxOpen)?maxOpen:16);
    const hasPreDone=Number.isInteger(plan.completedCount);
    const hasPreSkipped=Number.isInteger(plan.skippedCount);
    const hasPreHidden=Number.isInteger(plan.hiddenPendingCount);
    let doneCount=hasPreDone && plan.completedCount>0?plan.completedCount:0;
    let skippedCount=hasPreSkipped && plan.skippedCount>0?plan.skippedCount:0;
    let extraPending=hasPreHidden && plan.hiddenPendingCount>0?plan.hiddenPendingCount:0;
    const completedIds=new Set(Array.isArray(plan.completedIds)?plan.completedIds.filter(x=>typeof x==='string' && x.trim()).map(x=>x.trim().slice(0,48)):[]);
    const OPEN_STATUSES=new Set(['in_progress','pending','waiting','blocked','failed']);
    const cleanStrList=(arr,maxItems,maxChars)=>{
      if (!Array.isArray(arr) || !arr.length) return [];
      return [...new Set(arr.filter(x=>typeof x==='string' && x.trim()).map(x=>clip(compactLine(x),maxChars)).filter(Boolean))].slice(0,maxItems);
    };
    const openSteps=[];
    let singleDoneLabel='';
    for (const st of plan.steps) {
      if (!st || typeof st.step!=='string') continue;
      const doneSumMatch=st.step.match(/^已完成 (\d+) 步(?:（([^）]+)）)?/);
      const skipSumMatch=st.step.match(/已跳过 (\d+) 步/);
      const hiddenSumMatch=st.step.match(/^另有 (\d+) 步待办已折叠$/);
      if (st.summary || doneSumMatch || hiddenSumMatch || (/^已跳过 \d+ 步/.test(st.step))) {
        if (doneSumMatch && !hasPreDone) {
          doneCount+=Number(doneSumMatch[1]) || 0;
          if (doneCount===1 && doneSumMatch[2]) singleDoneLabel=clip(compactLine(doneSumMatch[2]),80);
        }
        if (skipSumMatch && !hasPreSkipped) skippedCount+=Number(skipSumMatch[1]) || 0;
        if (hiddenSumMatch && !hasPreHidden) extraPending+=Number(hiddenSumMatch[1]) || 0;
        continue;
      }
      const status=String(st.status || 'pending').toLowerCase();
      const stepId=typeof st.id==='string' && st.id.trim()?st.id.trim().slice(0,48):'';
      if (status==='completed' || status==='done') {
        doneCount++;
        if (stepId) completedIds.add(stepId);
        if (doneCount===1) singleDoneLabel=clip(compactLine(st.step),80);
        else singleDoneLabel='';
      } else if (status==='skipped' || status==='cancelled' || status==='canceled') {
        skippedCount++;
        if (stepId) completedIds.add(stepId);
      } else {
        const deps=cleanStrList(st.depends_on,8,48);
        const outputs=cleanStrList(st.outputs,8,120);
        const checks=cleanStrList(st.checks,8,120);
        const note=typeof st.note==='string' && st.note.trim()?clip(compactLine(st.note),160):'';
        openSteps.push({
          ...(stepId?{id:stepId}:{}),
          step:clip(compactLine(st.step),120),
          status:OPEN_STATUSES.has(status)?status:'pending',
          ...(deps.length?{depends_on:deps}:{}),
          ...(outputs.length?{outputs}:{}),
          ...(checks.length?{checks}:{}),
          ...(st.optional===true?{optional:true}:{}),
          ...(note?{note}:{})
        });
      }
    }
    const kept=openSteps.slice(0,limitOpen);
    const active=openSteps.find(step=>step.status==='in_progress');
    if (active && !kept.includes(active)) kept[kept.length-1]=active;
    const critical=openSteps.find(step=>(step.status==='failed' || step.status==='blocked') && !kept.includes(step));
    if (critical && kept.length>=2) {
      const replaceIdx=kept.findLastIndex(s=>s!==active && s.status==='pending');
      if (replaceIdx>=0) kept[replaceIdx]=critical;
    }
    const hiddenPending=extraPending+Math.max(0,openSteps.length-kept.length);
    const totalCount=doneCount+skippedCount+openSteps.length+extraPending;
    if (!totalCount) return null;
    const explanation=clip(compactLine(plan.explanation || ''),160);
    const wm=sanitizeWorkingMemory(plan.working_memory || plan.memory);
    const steps=[];
    if (doneCount>0 || skippedCount>0) {
      const summaryParts=[];
      if (doneCount>0) summaryParts.push(doneCount===1 && singleDoneLabel?`已完成 1 步（${singleDoneLabel}）`:`已完成 ${doneCount} 步`);
      if (skippedCount>0) summaryParts.push(`已跳过 ${skippedCount} 步`);
      steps.push({step:summaryParts.join('，'),status:'completed',summary:true});
    }
    steps.push(...kept);
    if (hiddenPending>0) {
      steps.push({step:`另有 ${hiddenPending} 步待办已折叠`,status:'pending',summary:true});
    }
    return {
      ...(explanation?{explanation}:{}),
      ...(typeof plan.format==='string' && plan.format.trim()?{format:plan.format.trim().slice(0,32)}:{}),
      requiresReload:true,...(plan.revision?{revision:plan.revision}:{}),
      completedCount:doneCount,
      ...(completedIds.size?{completedIds:[...completedIds].slice(-32)}:{}),
      ...(skippedCount?{skippedCount}:{}),
      ...(hiddenPending?{hiddenPendingCount:hiddenPending}:{}),
      totalCount,
      ...(wm?{working_memory:wm}:{}),
      steps
    };
  }

  function addArtifact(map,rawPath,sha256='') {
    const cleanPath=clip(compactLine(rawPath),240);
    if (!cleanPath) return;
    const keyPath=cleanPath.replace(/\s*\[sha256:[0-9a-f]+\]$/i,'').toLowerCase();
    const hash=typeof sha256==='string' && /^[0-9a-f]{8,}$/i.test(sha256)?sha256.slice(0,8).toLowerCase():'';
    const label=hash && !/\[sha256:/i.test(cleanPath)?`${cleanPath} [sha256:${hash}]`:cleanPath;
    if (map.has(keyPath)) map.delete(keyPath);
    map.set(keyPath,label);
  }

  const artifactKey=p=>clip(compactLine(p),240).replace(/\s*\[sha256:[0-9a-f]+\]$/i,'').toLowerCase();
  // Layer 1 readback digest: "2表/120行/B=350,C=12.5" parsed from verified_readback (sheets / rows / totals).
  function readbackDigest(rb) {
    if (!rb || typeof rb!=='object') return '';
    const parts=[];
    if (Array.isArray(rb.sheets) && rb.sheets.length) {
      parts.push(rb.sheets.length+'表');
      parts.push(rb.sheets.reduce((n,s)=>n+(Number(s?.data_rows) || 0),0)+'行');
      const totals=Object.entries(rb.sheets[0]?.numeric_totals || {}).slice(0,3).map(([k,v])=>k+'='+String(v).slice(0,18));
      if (totals.length) parts.push(totals.join(','));
      if (rb.complete===false) parts.push('未完整');
    } else if (Number.isFinite(rb.data_rows)) parts.push(rb.data_rows+'行');
    else if (Number.isFinite(rb.page_count)) parts.push(rb.page_count+'页');
    else if (Number.isFinite(rb.paragraph_count)) parts.push(rb.paragraph_count+'段');
    else if (Number.isFinite(rb.line_count)) parts.push(rb.line_count+'行');
    return parts.join('/').slice(0,90);
  }

  function normTokensForOverlap(s) {
    const norm=compactLine(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
    const grams=new Set();
    if (norm.length<=2) {if (norm) grams.add(norm);return grams;}
    for (let i=0;i<norm.length-1;i++) grams.add(norm.slice(i,i+2));
    return grams;
  }

  function overlapRatio(aSet,bSet) {
    if (!aSet.size || !bSet.size) return 0;
    let hit=0;
    for (const g of aSet) if (bSet.has(g)) hit++;
    return hit/Math.min(aSet.size,bSet.size);
  }

  function extractSubjectPrefix(point) {
    const m=compactLine(point).normalize('NFKC').match(/^([\p{L}\p{N}_/ -]{2,16})[：:]/u);
    return m?m[1].trim().toLowerCase():'';
  }

  function extractSupersededPhrases(curItems) {
    const phrases=[];
    const pushPhrase=raw=>{
      let p=compactLine(raw).normalize('NFKC').toLowerCase().replace(/^["'“”‘’`「」【】]+|["'“”‘’`「」【】]+$/g,'');
      if (p.length<2) return;
      phrases.push(p);
      // Also record core without leading modal/verb filler so "原按毛额" supersedes "按毛额计算" and "毛额口径".
      const stripped=p.replace(/^(?:原(?:先|来|本)?|旧(?:的)?|按|用|使用|采用|输出|格式|为|成|以)\s*/,'').trim();
      if (stripped.length>=2 && stripped!==p) phrases.push(stripped);
    };
    for (const item of curItems) {
      if (item.slot && item.slot!=='constraints' && item.slot!=='decisions') continue;
      const pt=compactLine(item?.point || '').normalize('NFKC');
      if (!pt) continue;
      for (const m of pt.matchAll(/原\s*([^→\->=>；;，,。]{2,40}?)\s*(?:→|->|=>|改为|改成|改按|改用|替换为)/g)) pushPhrase(m[1]);
      for (const m of pt.matchAll(/(?:^|[：:;；，,\s])([^→\->=>；;，,。\s:：]{2,30}?)\s*(?:→|->|=>)\s*改(?:为|成|按|用)?/g)) pushPhrase(m[1]);
      for (const m of pt.matchAll(/由\s*([^改→；;，,。]{2,30}?)\s*改(?:为|成|按|用)/g)) pushPhrase(m[1]);
      for (const m of pt.matchAll(/(?:不再|撤销|废除|取消|替代|覆盖)\s*([^；;，,。]{2,30})/g)) pushPhrase(m[1]);
    }
    return [...new Set(phrases)];
  }

  function consolidateModel(memo,priorModel) {
    const cur=Array.isArray(memo)?memo:[];
    const prev=Array.isArray(priorModel)?priorModel:[];
    const budgeted=list=>{
      const out=[];let used=0;
      for (const item of list) {
        if (!item?.point || out.length>=MAX_CONSOLIDATED_MODEL) continue;
        const len=String(item.point).length;
        if (used+len>MODEL_CHAR_BUDGET) continue;
        used+=len;out.push(item);
      }
      return assignModelIds(out);
    };
    if (!cur.length) return budgeted(prev.filter(item=>item && item.slot!=='next'));
    if (!prev.length) return budgeted(cur);

    // Explicit supersedes:["C1"] (preferred) — fall back to phrase heuristics when the model omits it.
    const explicitSuperseded=new Set();
    for (const item of cur) for (const id of Array.isArray(item?.supersedes)?item.supersedes:[]) if (typeof id==='string' && id) explicitSuperseded.add(id.trim().toUpperCase());
    const supersededPhrases=extractSupersededPhrases(cur);
    const curBySlot=new Map();
    for (const item of cur) {
      if (!item?.point) continue;
      const s=item.slot || 'legacy';
      if (!curBySlot.has(s)) curBySlot.set(s,[]);
      curBySlot.get(s).push({point:compactLine(item.point).normalize('NFKC').toLowerCase(),grams:normTokensForOverlap(item.point)});
    }

    const isPriorSuperseded=priorItem=>{
      const normPt=compactLine(priorItem?.point || '').normalize('NFKC').toLowerCase();
      if (!normPt) return true;
      if (priorItem.id && explicitSuperseded.has(String(priorItem.id).toUpperCase())) return true;
      // The fragile 2-char subject-prefix rule is gone: "输出：禁止改表头" is no longer deleted by "输出：增加汇总页".
      const priorGrams=normTokensForOverlap(normPt);
      for (const phrase of supersededPhrases) {
        if (normPt.includes(phrase)) return true;
        const pGrams=normTokensForOverlap(phrase);
        if (pGrams.size>=2 && overlapRatio(pGrams,priorGrams)>=0.75) return true;
      }
      const sameSlotCur=curBySlot.get(priorItem.slot || 'legacy') || [];
      for (const c of sameSlotCur) {
        if (c.point===normPt || overlapRatio(priorGrams,c.grams)>=0.78) return true;
      }
      return false;
    };

    const out=[], seen=new Set();
    let used=0;
    const keyOf=item=>compactLine(item?.point || '').normalize('NFKC').toLowerCase();
    const push=(item,cap=MAX_CONSOLIDATED_MODEL)=>{
      if (!item?.point || out.length>=cap) return false;
      const k=keyOf(item);
      if (!k || seen.has(k)) return false;
      const len=String(item.point).length;
      if (used+len>MODEL_CHAR_BUDGET) return false;
      seen.add(k);used+=len;
      out.push(item);
      return true;
    };

    // 1. Current segment's critical active state first (constraints -> next -> dead_ends -> decisions).
    for (const slot of ['constraints','next','dead_ends','decisions']) {
      for (const item of cur) if (item.slot===slot) push(item);
    }
    // 2. Still-active prior constraints are ALWAYS reserved room (never zeroed), so Seg1 hard rules survive
    //    multi-cycle rollovers even when the current segment produced many constraints.
    const activePriorConstraints=prev.filter(item=>item?.slot==='constraints' && !isPriorSuperseded(item));
    const curConstraintsCount=out.filter(i=>i.slot==='constraints').length;
    const reservePriorC=Math.min(curConstraintsCount<3?4:3,activePriorConstraints.length);
    const reservedChars=activePriorConstraints.slice(0,reservePriorC).reduce((n,i)=>n+String(i.point).length,0);

    // 3. Current facts & legacy items (respecting the prior-constraint reservation).
    const deferredCurFacts=[];
    const curFactsCap=Math.max(out.length,MAX_CONSOLIDATED_MODEL-reservePriorC);
    for (const item of cur) {
      if (item.slot==='facts' || !item.slot || item.slot==='legacy') {
        if (used+String(item.point || '').length>MODEL_CHAR_BUDGET-reservedChars || !push(item,curFactsCap)) deferredCurFacts.push(item);
      }
    }
    // 4. Non-superseded prior constraints (never resurrecting revoked constraints).
    for (const item of activePriorConstraints) push(item);
    // 5. Deferred current facts before older non-constraint prior items.
    for (const item of deferredCurFacts) push(item);
    // 6. Non-stale, non-superseded prior dead_ends/decisions/facts/legacy (prior `next` is always dropped).
    for (const slot of ['dead_ends','decisions','facts']) {
      for (const item of prev) if (item.slot===slot && !isPriorSuperseded(item)) push(item);
    }
    for (const item of prev) if ((!item.slot || item.slot==='legacy') && !isPriorSuperseded(item)) push(item);
    return assignModelIds(out.slice(0,MAX_CONSOLIDATED_MODEL));
  }

  // Stable per-item IDs so the next segment can supersede explicitly. Existing IDs are kept; collisions
  // (e.g. the model restarting at C1) are re-numbered instead of silently replacing a prior item.
  function assignModelIds(list) {
    const prefixOf={constraints:'C',facts:'F',dead_ends:'D',decisions:'K',next:'N'};
    const taken=new Set(), out=[];
    const fresh=p=>{let i=1;while (taken.has(p+i)) i++;taken.add(p+i);return p+i;};
    for (const item of list) {
      const id=typeof item?.id==='string'?item.id.trim().toUpperCase():'';
      if (id && /^[A-Z]{0,3}\d{1,3}$/.test(id) && !taken.has(id)) {taken.add(id);out.push(item.id===id?item:{...item,id});}
      else out.push(null);
    }
    return out.map((v,i)=>v || {...list[i],id:fresh(prefixOf[list[i]?.slot] || 'L')});
  }

  function boundNotesPayload(n) {
    if (!n) return n;
    let copy={...n};
    if (copy.plan) copy.plan=compactPlan(copy.plan);
    const len=()=>JSON.stringify(copy).length;
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;

    // Soft-trim lowest-priority fields first toward <= 22KB.
    copy={...copy,relevant:[]};
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (Array.isArray(copy.recent) && copy.recent.length>1) copy={...copy,recent:copy.recent.slice(-1)};
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (Array.isArray(copy.results) && copy.results.length>4) copy={...copy,results:copy.results.slice(-4)};
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (Array.isArray(copy.attachments) && copy.attachments.length>5) copy={...copy,attachments:copy.attachments.slice(-5)};
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (Array.isArray(copy.decisions) && copy.decisions.length>4) copy={...copy,decisions:copy.decisions.slice(-4)};
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    // Preserve hiddenPendingCount and summary:true via compactPlan instead of raw steps.slice(0,8)!
    if (copy.plan?.steps?.length>8) {
      copy={...copy,plan:compactPlan(copy.plan,6)};
    }
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (typeof copy.journalSummary==='string' && copy.journalSummary.length>600) {
      copy={...copy,journalSummary:clip(copy.journalSummary,600)};
    }
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (copy.outputReceipts && typeof copy.outputReceipts==='object') {
      const entries=Object.entries(copy.outputReceipts);
      if (entries.length>8) copy={...copy,outputReceipts:Object.fromEntries(entries.slice(-8))};
    }
    if (len()<=MAX_STORED_NOTES_CHARS) return copy;
    if (Array.isArray(copy.model)) {
      copy={...copy,model:copy.model.map(item=>({
        ...(item.slot?{slot:item.slot}:{}),
        ...(item.id?{id:item.id}:{}),
        point:clip(item.point,200),
        quote:clip(item.quote,180),
        ...(Array.isArray(item.ref)?{ref:item.ref.slice(0,3).map(r=>clip(String(r),80))}:{})
      }))};
    }
    if (len()<=HARD_STORED_NOTES_CHARS) return copy;

    // Hard fallback trim guaranteed <= 24KB (safely below 26KB context-background stage cap),
    // always preserving version, proof, sources, and at least one valid-quote model entry.
    if (Array.isArray(copy.pinnedSpills) && copy.pinnedSpills.length>4) copy={...copy,pinnedSpills:copy.pinnedSpills.slice(-4)};
    if (Array.isArray(copy.pinnedArtifacts) && copy.pinnedArtifacts.length>6) copy={...copy,pinnedArtifacts:copy.pinnedArtifacts.slice(-6)};
    if (Array.isArray(copy.verifiedArtifacts) && copy.verifiedArtifacts.length>8) copy={...copy,verifiedArtifacts:copy.verifiedArtifacts.slice(-8)};
    if (Array.isArray(copy.ptySessions) && copy.ptySessions.length>2) copy={...copy,ptySessions:copy.ptySessions.slice(-2)};
    if (len()<=HARD_STORED_NOTES_CHARS) return copy;

    copy={...copy,recent:[],decisions:[],results:Array.isArray(copy.results)?copy.results.slice(-2):[],attachments:Array.isArray(copy.attachments)?copy.attachments.slice(-3):[]};
    if (typeof copy.journalSummary==='string' && copy.journalSummary.length>300) copy={...copy,journalSummary:clip(copy.journalSummary,300)};
    if (copy.plan?.steps?.length>5) copy={...copy,plan:compactPlan(copy.plan,3)};
    if (len()<=HARD_STORED_NOTES_CHARS) return copy;

    if (Array.isArray(copy.model)) {
      copy={...copy,model:copy.model.map(item=>({
        ...(item.slot?{slot:item.slot}:{}),
        ...(item.id?{id:item.id}:{}),
        point:clip(item.point,140),
        quote:clip(item.quote,100)
      }))};
    }
    if (len()<=HARD_STORED_NOTES_CHARS) return copy;

    // Display-only evidence can yield space to live tool state.
    for (const field of ['readbacks','attachments','results','journalSummary']) {
      if (field in copy) {
        const nextCopy={...copy};
        delete nextCopy[field];
        copy=nextCopy;
        if (len()<=HARD_STORED_NOTES_CHARS) return copy;
      }
    }
    while (Array.isArray(copy.verifiedArtifacts) && copy.verifiedArtifacts.length && len()>HARD_STORED_NOTES_CHARS) {
      copy={...copy,verifiedArtifacts:copy.verifiedArtifacts.slice(1)};
    }
    while (Array.isArray(copy.model) && copy.model.length>1 && len()>HARD_STORED_NOTES_CHARS) {
      // Drop lowest-priority non-constraint/non-next items first.
      const dropIdx=copy.model.findLastIndex(i=>i.slot!=='constraints' && i.slot!=='next');
      const idx=dropIdx>=0?dropIdx:copy.model.length-1;
      copy={...copy,model:copy.model.filter((_,i)=>i!==idx)};
    }
    if (Array.isArray(copy.model) && copy.model.length===1 && len()>HARD_STORED_NOTES_CHARS) {
      const m=copy.model[0];
      copy={...copy,model:[{...(m.slot?{slot:m.slot}:{}),point:String(m.point || '').slice(0,80),quote:String(m.quote || '').slice(0,60)}]};
    }
    // Wave 6B: also gracefully trim oversized spillMeta / outputReceipts / codingCapsule / goal if still above HARD_STORED_NOTES_CHARS.
    if (len()>HARD_STORED_NOTES_CHARS && copy.spillMeta && typeof copy.spillMeta==='object') {
      const nextCopy={...copy};
      delete nextCopy.spillMeta;
      copy=nextCopy;
    }
    if (len()>HARD_STORED_NOTES_CHARS && copy.outputReceipts && typeof copy.outputReceipts==='object') {
      const entries=Object.entries(copy.outputReceipts).slice(-4).map(([k,v])=>[k,v && typeof v==='object'?{path:v.path || k,sha256:String(v.sha256 || '').slice(0,16),exists:v.exists!==false}:v]);
      copy={...copy,outputReceipts:Object.fromEntries(entries)};
      if (len()>HARD_STORED_NOTES_CHARS) {
        const nextCopy={...copy};
        delete nextCopy.outputReceipts;
        copy=nextCopy;
      }
    }
    if (len()>HARD_STORED_NOTES_CHARS && copy.codingCapsule && typeof copy.codingCapsule==='object') {
      const cc=copy.codingCapsule;
      copy={...copy,codingCapsule:{
        ...(cc.git_state?{git_state:{branch:cc.git_state.branch,dirty:cc.git_state.dirty}}:{}),
        ...(Array.isArray(cc.edited_files)?{edited_files:cc.edited_files.slice(-6)}:{}),
        ...(cc.last_test_cmd?{last_test_cmd:cc.last_test_cmd}:{})
      }};
    }
    if (len()>HARD_STORED_NOTES_CHARS && typeof copy.goal==='string' && copy.goal.length>600) {
      copy={...copy,goal:clip(copy.goal,600)};
    }
    return copy;
  }

  function isRoutineReceiptLine(line) {
    const s=String(line || '').trim();
    if (!s.startsWith('本机回执 ')) return false;
    const obj=parseReceiptJson(s.slice(5));
    if (!obj || typeof obj!=='object') return false;
    return !isSignalReceiptObj(obj);
  }

  function collectNotes(memo,opts={}) {
    const decisions=new Set(prior?.decisions || []);
    const allResults=new Set(prior?.results || []);
    const signalResults=new Set();
    const recent=[...(prior?.recent || [])], history=[];
    const attachments=new Set(prior?.attachments || []);
    const artifactMap=new Map();
    const readbacks={...(prior?.readbacks && typeof prior.readbacks==='object'?prior.readbacks:{})};
    for (const a of prior?.verifiedArtifacts || []) addArtifact(artifactMap,a);
    let activePlan=compactPlan(prior?.plan || null);
    const ptyMap=new Map();
    for (const entry of prior?.ptySessions || []) if (entry?.session_id && entry.closed!==true) ptyMap.set(entry.session_id,entry);
    const windowAnchorList=[...sanitizeWindowAnchors(prior?.windowAnchors)];
    const workTabList=[...sanitizeWorkTabIds(prior?.workTabIds)];
    const mutationMap={...(sanitizeIssuedMutations(prior?.issuedMutations) || {})};
    const put=(items,v,max)=>{v=clip(compactLine(v),max);if(v) items.add(v);};

    // Preserve only high-signal prior results (errors, unverified, active watches, explicit saved files) for model mode.
    for (const r of prior?.results || []) {
      const s=compactLine(r);
      if (!s) continue;
      if (s.startsWith('活跃等待 ') || savedFileProseRe.test(s) || /error|失败|异常|未验证/i.test(s)) {
        signalResults.add(s);
      } else if (s.startsWith('本机回执 ') && !isRoutineReceiptLine(s)) {
        signalResults.add(s);
      }
    }

    const known=ws.get('outline',route) || [];
    for (const item of known) if (!ws.contextMemo?.isPrompt(item.label) && facts.test(item.label || '')) put(decisions,item.label,260);
    for (const g of groups) {
      const q=ws.original(g.label || '');
      if (!q || ws.contextMemo?.isPrompt(q)) continue;
      const answer=ws.publishedAnswer?.(g.steps.at(-1)?.response) || '';
      for (const line of q.split(/[\n。！？]+/)) if (facts.test(line)) put(decisions,line,300);
      for (const line of answer.split(/[\n。！？]+/)) {
        if (progress.test(line)) put(allResults,line,380);
        // When model memo is active, skip loose closing prose; only retain explicit saved-file deliverables.
        if (savedFileProseRe.test(line)) put(signalResults,line,260);
      }
      for (const m of q.matchAll(/[A-Za-z]:[\\/][^<>:"|?*\r\n《》“”，；。]{1,220}/g)) put(attachments,'提及路径 '+m[0],240);
      for (const s of g.steps) {
        const size=rowSize(s);
        if (size.files) {
          if (size.attachmentRefs?.length) {
            for (const ref of size.attachmentRefs) put(attachments,'附件 '+ref,200);
          } else {
            put(attachments,'含用户上传附件（原文件保留在原对话）',120);
          }
        }
        for (const text of extractReceiptPayloads(s.q)) {
          const value=parseReceiptJson(text);
          if (!value || typeof value!=='object') continue;
          const record={};
          for (const field of ['job_id','phase','verified','path','folder','next_offset','error','session_id','spill_id','cwd','action','request_id'])
            if (['boolean','number','string'].includes(typeof value[field])) record[field]=clip(String(value[field]),200);
          let coveredByArtifact=false;
          for (const file of Array.isArray(value.files)?value.files.slice(0,6):[]) {
            if (file?.path) {addArtifact(artifactMap,file.path,file.sha256 || '');coveredByArtifact=true;}
          }
          if (value.verified===true && typeof value.path==='string' && value.path) {
            addArtifact(artifactMap,value.path,value.sha256 || '');coveredByArtifact=true;
          }
          if (typeof value.成品路径==='string' && value.成品路径) {
            addArtifact(artifactMap,value.成品路径,value.sha256 || '');coveredByArtifact=true;
          }
          const rbList=Array.isArray(value.verified_readback)?value.verified_readback:(value.verified_readback?.path?[value.verified_readback]:[]);
          for (const rb of rbList.slice(0,8)) {
            const sha=rb?.sha256 || rb?.same_as_sha256;
            if (!rb?.path || !sha) continue;
            addArtifact(artifactMap,rb.path,sha);coveredByArtifact=true;
            const digest=readbackDigest(rb) || readbackDigest(rbList.find(x=>x?.sha256===sha && x!==rb));
            if (digest) readbacks[artifactKey(rb.path)]=digest;
          }
          // P1-23: Only remove PTY session when explicitly closed===true; preserve alive idle ConPTY sessions across rollovers.
          if (typeof value.session_id==='string' && value.session_id) {
            if (value.closed===true) {
              ptyMap.delete(value.session_id);
            } else {
              const prevPty=ptyMap.get(value.session_id) || {};
              const deadSignal=value.alive===false || value.exited===true || value.stale===true ||
                (value.exit_code!==undefined && value.exit_code!==null) ||
                /^(?:stale|exited|dead|terminated)$/i.test(String(value.status || ''));
              const ts=Number(value.updated_at || value.updatedAt || value.lastSeenAt || prevPty.lastSeenAt || Date.now());
              ptyMap.set(value.session_id,{
                session_id:value.session_id,
                cwd:clip(String(value.cwd || prevPty.cwd || ''),180),
                alive:!deadSignal,
                ...(deadSignal?{stale:true}:{}),
                ...(typeof value.running==='boolean'?{running:value.running}:{}),
                ...(Number.isFinite(ts) && ts>0?{lastSeenAt:ts}:{})
              });
            }
          }
          // P1-19 & Conflict 1: Capture sanitized window/tab handles & issued mutations from DOM receipts (never screenshots).
          if (Number.isSafeInteger(value.hwnd) && value.hwnd>0) {
            windowAnchorList.push({
              hwnd:value.hwnd,
              process:value.process || value.app || '',
              title:value.title || value.window_title || '',
              anchor:value.anchor || value.view || ''
            });
          }
          if (value.tab_id!==undefined && value.tab_id!==null && value.tab_id!=='') {
            workTabList.push(value.title || value.url
              ? {tab_id:value.tab_id,title:value.title || '',anchor:value.anchor || value.url || ''}
              : value.tab_id);
          }
          if (typeof value.request_id==='string' && value.request_id && value.ok!==false &&
              ((typeof value.action==='string' && mutatingActionRe.test(value.action)) || value.verified===true || value.delivered===true)) {
            const mKey=clip((value.tool || value.action || 'mut')+':'+value.request_id,64);
            mutationMap[mKey]=clip(String(value.phase || value.status || 'done'),60);
          }
          if (Array.isArray(value.steps) && value.steps.every(st=>typeof st?.step==='string')) {
            activePlan=compactPlan({
              explanation:value.explanation || '',
              format:value.format || '',
              working_memory:value.working_memory || value.memory || null,
              steps:value.steps
            });
          } else if (value.cleared===true && (value.action==='clear' || value.plan===null || 'chat_key' in value)) {
            activePlan=null;
          }
          if (Object.keys(record).length) {
            const line='本机回执 '+JSON.stringify(record);
            put(allResults,line,380);
            // When model memo is active, keep only error, unverified, or mutating receipts not already in verifiedArtifacts.
            if (isErrorOrUnverifiedReceiptObj(value) || (isSignalReceiptObj(value) && !coveredByArtifact && !Array.isArray(value.steps) && value.cleared!==true)) {
              put(signalResults,line,320);
            }
          }
        }
      }
      const pair={问:clip(compactLine(q),240),答:clip(compactLine(answer),420)};
      if (recent.at(-1)?.问!==pair.问 || recent.at(-1)?.答!==pair.答) recent.push(pair);
      if (answer) history.push({q,answer,pair});
    }
    const nativeCarry=globalThis.GeminiOfficeNative?.getCarryover?.();
    if (nativeCarry?.plan?.steps?.length) activePlan=compactPlan(nativeCarry.plan);
    if (Array.isArray(nativeCarry?.ptySessions)) {
      for (const s of nativeCarry.ptySessions) {
        if (!s?.session_id) continue;
        if (s.closed===true) ptyMap.delete(s.session_id);
        else {
          const deadSignal=s.alive===false || s.exited===true || s.stale===true ||
            (s.exit_code!==undefined && s.exit_code!==null) ||
            /^(?:stale|exited|dead|terminated)$/i.test(String(s.status || ''));
          const ts=Number(s.updated_at || s.updatedAt || s.lastSeenAt || 0);
          ptyMap.set(s.session_id,{
            session_id:s.session_id,
            cwd:clip(String(s.cwd || ''),180),
            alive:!deadSignal,
            ...(deadSignal?{stale:true}:{}),
            ...(typeof s.running==='boolean'?{running:s.running}:{}),
            ...(Number.isFinite(ts) && ts>0?{lastSeenAt:ts}:{})
          });
        }
      }
    }
    if (Array.isArray(nativeCarry?.pinnedArtifacts) && nativeCarry.pinnedArtifacts.length) {
      for (const a of nativeCarry.pinnedArtifacts) addArtifact(artifactMap,typeof a==='string'?a:(a?.path || ''),a?.sha256 || '');
    }
    if (Array.isArray(nativeCarry?.windowAnchors) && nativeCarry.windowAnchors.length) {
      windowAnchorList.push(...nativeCarry.windowAnchors);
    }
    if (Array.isArray(nativeCarry?.workTabIds) && nativeCarry.workTabIds.length) {
      workTabList.push(...nativeCarry.workTabIds);
    }
    if (nativeCarry?.issuedMutations && typeof nativeCarry.issuedMutations==='object' && !Array.isArray(nativeCarry.issuedMutations)) {
      Object.assign(mutationMap,sanitizeIssuedMutations(nativeCarry.issuedMutations) || {});
    }
    const links=[...new Set([...(prior?.sources || []),route])];
    const hasCurrentMemo=Array.isArray(memo) && memo.length>0;
    const model=consolidateModel(memo,prior?.model);
    const hasPriorModel=!hasCurrentMemo && model.length>0;
    const ordered=[...decisions];
    const substantive=p=>!trivialPromptRe.test(compactLine(p?.问 || '')) && !boilerplateAnswerRe.test(compactLine(p?.答 || '')) && compactLine(p?.答 || '').length>24;
    const slimRecent=opts.fallback
      ? recent.filter(substantive).slice(-2).map(p=>({问:clip(p.问,200),答:clip(p.答,360)}))
      : hasCurrentMemo
      ? recent.slice(-1).map(p=>({问:clip(p.问,180),答:clip(p.答,280)}))
      : recent.slice(-3);

    // Deduplicate explicit saved-file prose in signalResults against verifiedArtifacts basenames.
    const verifiedBases=new Set([...artifactMap.keys()].map(p=>p.split(/[\\/]/).pop()));
    const filteredSignal=[...signalResults].filter(line=>{
      if (savedFileProseRe.test(line)) {
        for (const b of verifiedBases) if (b && line.toLowerCase().includes(b)) return false;
      }
      return true;
    });

    const rawGoal=stripContinuePrefix(prior?.goal) || stripContinuePrefix(known[0]?.label || groups[0]?.label || '');
    const base={
      version:1,
      model,
      ...(hasPriorModel?{priorModelOnly:true}:{}),
      goal:clip(compactLine(rawGoal),MAX_GOAL_CHARS),
      decisions:hasCurrentMemo?[]:[...new Set([...ordered.slice(0,2),...ordered.slice(-9)])],
      results:hasCurrentMemo?filteredSignal.slice(-4):[...allResults].slice(-8),
      recent:slimRecent,
      relevant:[],
      sources:[...new Set([links[0],...links.slice(-3)])].filter(Boolean)
    };
    const verifiedArtifacts=[...artifactMap.values()].slice(-16);
    if (verifiedArtifacts.length) base.verifiedArtifacts=verifiedArtifacts;
    const attList=[...attachments].slice(-10);
    if (attList.length) base.attachments=attList;
    if (activePlan?.steps?.length) base.plan=activePlan;
    const livePty=[...ptyMap.values()].slice(-4);
    if (livePty.length) base.ptySessions=livePty;
    const pinnedArts=Array.isArray(nativeCarry?.pinnedArtifacts) && nativeCarry.pinnedArtifacts.length
      ? nativeCarry.pinnedArtifacts.filter(x=>typeof x==='string' && x).slice(-12)
      : (Array.isArray(prior?.pinnedArtifacts)?prior.pinnedArtifacts.slice(-12):[]);
    if (pinnedArts.length) base.pinnedArtifacts=pinnedArts;
    const pinnedSpills=Array.isArray(nativeCarry?.pinnedSpills) && nativeCarry.pinnedSpills.length
      ? nativeCarry.pinnedSpills.filter(x=>typeof x==='string' && x).slice(-MAX_PINNED_SPILLS)
      : (Array.isArray(prior?.pinnedSpills)?prior.pinnedSpills.slice(-MAX_PINNED_SPILLS):[]);
    if (pinnedSpills.length) base.pinnedSpills=pinnedSpills;
    const outReceipts=nativeCarry?.outputReceipts && typeof nativeCarry.outputReceipts==='object' && !Array.isArray(nativeCarry.outputReceipts) && Object.keys(nativeCarry.outputReceipts).length
      ? Object.fromEntries(Object.entries(nativeCarry.outputReceipts).slice(-24))
      : (prior?.outputReceipts && typeof prior.outputReceipts==='object' && Object.keys(prior.outputReceipts).length?prior.outputReceipts:null);
    if (outReceipts) base.outputReceipts=outReceipts;
    for(const field of ['pendingEffects','explicitCheckReceipts']){
      const records=nativeCarry?.[field]??prior?.[field];
      if(records&&typeof records==='object')base[field]=records;
    }
    const toolState=nativeCarry?.runId?nativeCarry:prior;
    for(const field of ['onlyToolHelp','helpFollowup','onlyObservations','scopedWindowIds']){
      const value=toolState?.[field];
      if(typeof value==='boolean')base[field]=value;
    }
    if (Number.isSafeInteger(toolState?.lookupFollowupAt)) base.lookupFollowupAt=toolState.lookupFollowupAt;
    const outRoot=(typeof nativeCarry?.outputRoot==='string' && nativeCarry.outputRoot)?clip(nativeCarry.outputRoot,260):(prior?.outputRoot || '');
    if (outRoot) base.outputRoot=outRoot;
    const jSummaryRaw=nativeCarry?.summary_md || nativeCarry?.journalSummary || nativeCarry?.summary || prior?.journalSummary || '';
    if (typeof jSummaryRaw==='string' && jSummaryRaw.trim()) base.journalSummary=clip(jSummaryRaw.trim(),SUMMARY_MAX_BYTES);
    // ---- Layer 1 deterministic ledger fields ----
    const runId=(typeof nativeCarry?.runId==='string' && nativeCarry.runId) || prior?.runId || '';
    if (runId) base.runId=clip(String(runId),80);
    for (const v of Object.values(outReceipts || {})) if (v?.path && typeof v.rb==='string' && v.rb) readbacks[artifactKey(v.path)]=v.rb.slice(0,90);
    const rbEntries=Object.entries(readbacks).slice(-16);
    if (rbEntries.length) base.readbacks=Object.fromEntries(rbEntries);
    const rawSpillMeta=nativeCarry?.spillMeta && typeof nativeCarry.spillMeta==='object'?nativeCarry.spillMeta:(prior?.spillMeta || null);
    if (rawSpillMeta && base.pinnedSpills?.length) {
      const sm={};
      for (const id of base.pinnedSpills) if (rawSpillMeta[id] && typeof rawSpillMeta[id]==='object') sm[id]=rawSpillMeta[id];
      if (Object.keys(sm).length) base.spillMeta=sm;
    }
    const openErrors=collectOpenErrors(prior?.openErrors);
    if (openErrors.length) base.openErrors=openErrors;
    // P1-19: Persist grant, windowAnchors, workTabIds, and issuedMutations into the handoff ticket (zero screenshots).
    const carriedGrant=sanitizeGrant(nativeCarry?.grant) || sanitizeGrant(prior?.grant);
    if (carriedGrant) base.grant=carriedGrant;
    const carriedWorkingMem=sanitizeWorkingMemory(nativeCarry?.workingMemory || nativeCarry?.working_memory || activePlan?.working_memory || prior?.workingMemory || prior?.working_memory);
    if (carriedWorkingMem) base.workingMemory=carriedWorkingMem;
    const carriedCodingCapsule=sanitizeCodingCapsule(nativeCarry?.codingCapsule || nativeCarry?.coding_capsule || prior?.codingCapsule || prior?.coding_capsule);
    if (carriedCodingCapsule) base.codingCapsule=carriedCodingCapsule;
    const priorCapSeed=prior?.capsuleRef?.capsule_id
      ? [{capsule_id:prior.capsuleRef.capsule_id,run_id:prior.capsuleRef.run_id || prior.runId || '',topic:prior.goal || prior.anchor || '',saved_at:prior.savedAt || 0}]
      : [];
    const carriedCapIdx=sanitizeCapsuleIndex([
      ...(Array.isArray(prior?.capsuleIndex)?prior.capsuleIndex:[]),
      ...priorCapSeed,
      ...(Array.isArray(nativeCarry?.capsuleIndex)?nativeCarry.capsuleIndex:[]),
      ...(Array.isArray(nativeCarry?.capsule_index)?nativeCarry.capsule_index:[]),
      ...(Array.isArray(carriedCodingCapsule?.capsule_index)?carriedCodingCapsule.capsule_index:[])
    ],8);
    if (carriedCapIdx.length) base.capsuleIndex=carriedCapIdx;
    const cleanWindows=sanitizeWindowAnchors(windowAnchorList);
    if (cleanWindows.length) base.windowAnchors=cleanWindows;
    const cleanWorkTabs=sanitizeWorkTabIds(workTabList);
    if (cleanWorkTabs.length) base.workTabIds=cleanWorkTabs;
    const cleanMutations=sanitizeIssuedMutations(mutationMap);
    if (cleanMutations) base.issuedMutations=cleanMutations;
    const priorOverrides=Array.isArray(prior?.overrides)?prior.overrides.filter(o=>o?.text).map(o=>({t:o.t,text:o.text,p:true})):[];
    const curOverrides=collectOverrides();
    const allOverrides=[...priorOverrides.filter(o=>!curOverrides.some(c=>c.text===o.text)),...curOverrides];
    if (allOverrides.length) base.overrides=allOverrides.length>8?[allOverrides[0],...allOverrides.slice(-7)]:allOverrides;
    if (opts.fallback) base.fallback=true;
    return {base:opts.unbounded?base:boundNotesPayload(base),rawBase:base,history,revision,prior,memo,hasCurrentMemo};
  }
  function notes(query='',opts={}) {
    const memoReady=ws.contextMemo?.state==='ready' && (!ws.contextMemo.matches || ws.contextMemo.matches(route,mode()));
    const liveItems=(ws.contextMemo?.items?.length && (!ws.contextMemo.matches || !ws.contextMemo.ticket || ws.contextMemo.matches(route,mode())))
      ? ws.contextMemo.items : null;
    const cachedPre=(!liveItems && precompactCache && precompactCache.route===route && Array.isArray(precompactCache.items) && precompactCache.items.length)
      ? precompactCache.items : null;
    const memo=liveItems || cachedPre;
    const fb=(memoReady && !!(ws.contextMemo?.fallback || ws.contextMemo?.degraded)) ||
      (!memo && precompactCache?.route===route && !!precompactCache.fallback);
    if (!preparedNotes || preparedNotes.revision!==revision || preparedNotes.prior!==prior || preparedNotes.memo!==memo || preparedNotes.fb!==fb)
      preparedNotes={...collectNotes(memo,{fallback:fb}),fb};
    const {base,rawBase,history,hasCurrentMemo}=preparedNotes;
    const targetBase=opts?.unbounded?(rawBase || base):base;
    // Skip noisy 2-gram fallback retrieval ONLY when the current segment has a fresh verified model memo.
    if (!query || hasCurrentMemo) return targetBase;
    // Only retrieval keywords are bounded. The user's complete next message is delivered.
    const sample=clip(query,2000).toLowerCase(), words=new Set((sample.match(/[a-z0-9_.-]{2,}/g) || []).slice(0,64));
    for (const m of sample.matchAll(/(?=([\u3400-\u9fff]{2}))/g)) {words.add(m[1]);if(words.size>=96) break;}
    if (!words.size) return targetBase;
    const relevant=[];
    for (const {q,answer,pair} of history) {
      if (targetBase.recent.includes(pair)) continue;
      const contents=(q+'\n'+answer).toLowerCase();
      let score=0;
      for (const word of words) if (contents.includes(word)) score+=word.length;
      if (score) relevant.push({score,pair});
    }
    const merged={...targetBase,relevant:relevant.sort((a,b)=>b.score-a.score).slice(0,2).map(r=>r.pair)};
    return opts?.unbounded?merged:boundNotesPayload(merged);
  }

  function escapeBoundaries(text) {
    return String(text || '')
      .replaceAll('【本地工作上下文】','［本地工作上下文］')
      .replaceAll('【工作上下文结束】','［工作上下文结束］')
      .replaceAll('【本机工具】','［本机工具］')
      .replaceAll('【本机工具结束】','［本机工具结束］')
      .replace(/<\/?function_result\b/gi,m=>m.replace('<','＜'))
      .replace(/(?:END_)?GO_MEMO_[a-f0-9]{24}/gi,'[memo]');
  }

  function formatJournalSummaryLines(summaryText,safe,ctx={}) {
    const raw=String(summaryText || '').trim();
    if (!raw) return [];
    // Structured RunJournal markdown parser: strip sections already owned by L1/Handle Table.
    const hasMdHeaders=/^#{1,2}\s+(?:Run Capsule|Active Handles|Issued Mutations|Recent Progress|Recent Faults|Plan)/m.test(raw);
    if (!hasMdHeaders) {
      return ['- 运行日志摘要：'+clip(safe(raw),600)];
    }
    const out=[];
    let section='';
    const mutations=[], faults=[], progressList=[];
    let watermark='', watches='';
    for (const rawLine of raw.split(/\r?\n/)) {
      const line=rawLine.trim();
      if (!line) continue;
      if (line.startsWith('## ')) {section=line.slice(3).trim().toLowerCase();continue;}
      if (line.startsWith('# ')) {section='header';continue;}
      if (section==='header' || !section) {
        const wm=line.match(/^\-\s*\*\*Watermark\*\*\s*[:：]\s*(.+)$/i);
        if (wm) watermark=wm[1].trim();
        continue;
      }
      if (section.startsWith('active handles')) {
        const body=line.replace(/^-\s*/,'');
        // artifacts / spills / pty / windows / work_tabs are owned by HANDLE_TABLE (zero overlap).
        if (/^watches\s*:/i.test(body) && !ctx.hasWatches) watches=body.replace(/^watches\s*:\s*/i,'').trim();
        continue;
      }
      if (section.startsWith('issued mutations')) {
        const body=line.replace(/^-\s*/,'').replace(/`/g,'').trim();
        if (body) mutations.push(safe(body));
        continue;
      }
      if (section.startsWith('recent faults')) {
        const body=line.replace(/^-\s*/,'').trim();
        if (body && !(ctx.openErrorsLower || []).some(e=>e.includes(body.toLowerCase()) || body.toLowerCase().includes(e))) {
          faults.push(safe(body));
        }
        continue;
      }
      if (section.startsWith('recent progress')) {
        const body=line.replace(/^-\s*/,'').trim();
        if (body) progressList.push(safe(body));
      }
    }
    if (mutations.length && !ctx.hasMutations) out.push('- MUTATIONS 已发幂等写操作（勿重做）：'+clip(mutations.slice(-6).join('；'),360));
    if (watches) out.push('- WATCHES '+clip(safe(watches),160));
    if (watermark) out.push('- 进度水位：'+clip(safe(watermark),200));
    if (faults.length) out.push('- 近期故障：'+clip(faults.slice(-4).join('；'),320));
    if (progressList.length && !ctx.hasModel) out.push('- 近期进展：'+clip(progressList.slice(-6).join('；'),500));
    return out;
  }

  function isTrivialRecentPair(q,a,hasModel,modelPoints) {
    if (!hasModel) return false;
    if (!q && !a) return true;
    const qClean=compactLine(q), aClean=compactLine(a);
    const qTrivial=!qClean || trivialPromptRe.test(qClean);
    const aTrivial=!aClean || boilerplateAnswerRe.test(aClean) || aClean.length<=24;
    if (qTrivial && (aTrivial || modelPoints.length>0)) {
      // Suppress trivial "继续"/"好的" when model summary already covers state (unless answer holds substantial new detail).
      if (aTrivial) return true;
      // Check if answer is largely repetitive boilerplate or already covered by model points.
      const aNorm=aClean.toLowerCase();
      if (/^已核对本轮记录/.test(aClean) || modelPoints.some(p=>p.length>=6 && aNorm.includes(p.slice(0,18)))) return true;
      if (qClean.length<=6 && /^(?:继续|好的|好|ok|okay|收到|明白)/i.test(qClean)) return true;
    }
    return false;
  }

  function noteText(n) {
    const fallbackMode=n?.fallback===true;
    const header=(fallbackMode
      ?'[本机保底摘要] 模型摘要未通过核验，以下为本机确定性账本、用户纠偏与最近问答。'
      :'原对话交接摘要（L1=本机确定性账本+句柄表，L2=已核验语义增量）。')+
      '裁决：最新用户要求>已核验回执>摘要>旧计划；已完成勿重做，回执不明先查状态。';
    const safe=s=>escapeBoundaries(compactLine(stripInlineImageData(s)));
    const modelItems=Array.isArray(n?.model)?n.model:[];
    const hasModel=modelItems.length>0;
    const hasCurrentModel=hasModel && n?.priorModelOnly!==true;

    // ---- Layer 2: verified semantic delta (NEVER emit verbatim quote/quotes/ref into the new chat) ----
    // Separate constraints (protected), decisions (Tier-3 #2), dead_ends (Tier-3 #3), facts (Tier-3 #1), next (protected).
    const constraints=[], decisionsList=[], deadEnds=[], factsList=[], nextItems=[], modelPointsLower=[];
    for (const item of modelItems) {
      const pt=safe(item?.point || '');
      if (!pt) continue;
      modelPointsLower.push(pt.toLowerCase());
      const tag=typeof item?.id==='string' && /^[A-Za-z]{0,3}\d{1,3}$/.test(item.id)?item.id+' ':'';
      const entry={tag,pt};
      if (item.slot==='constraints') constraints.push(entry);
      else if (item.slot==='decisions') decisionsList.push(entry);
      else if (item.slot==='dead_ends') deadEnds.push(entry);
      else if (item.slot==='next') nextItems.push(entry);
      else factsList.push(entry);
    }
    if (!hasCurrentModel && Array.isArray(n?.decisions)) {
      for (const d of n.decisions) {const s=safe(d);if (s) constraints.push({tag:'',pt:s});}
    }

    // ---- Layer 1: host deterministic ledger + single deduplicated Handle Table (<= 2.6K, Handle Table <= 1.8K) ----
    const outRoot=typeof n?.outputRoot==='string'?n.outputRoot.trim():'';
    const rootNorm=outRoot.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase();
    const rel=p=>{
      const s=String(p || '').trim();
      const sNorm=s.replaceAll('\\','/');
      if (rootNorm && sNorm.toLowerCase().startsWith(rootNorm+'/')) return s.slice(rootNorm.length+1);
      return s;
    };
    const sourceUrls=(n?.sources || []).filter(Boolean).slice(-2).map(p=>'https://gemini.google.com'+p);
    const metaParts=[];
    if (n?.runId) metaParts.push('run_id='+safe(n.runId));
    if (outRoot) metaParts.push('输出目录：'+safe(outRoot));
    if (sourceUrls.length) metaParts.push('原对话：'+sourceUrls.join(' , '));
    let metaLine=metaParts.length?('- META '+clip(metaParts.join('；'),420)):'';

    // Protected L1 field: GRANT (never dropped in degradation).
    const grantBody=formatGrantLine(n?.grant,safe,rel);
    const grantLine=grantBody?('- GRANT '+grantBody):'';

    // Full active PLAN state (Wave 1: preserve ALL open steps up to 20; never truncate to 1+2 steps / 180 chars).
    let planLine='';
    const plan=compactPlan(n?.plan || null,20);
    if (plan?.steps?.length) {
      const done=Number.isInteger(plan.completedCount)?plan.completedCount:0;
      const all=Number.isInteger(plan.totalCount)?plan.totalCount:plan.steps.length;
      const open=plan.steps.filter(s=>!s.summary && s.status!=='completed');
      const curStep=open.find(s=>s.status==='in_progress') || open[0];
      const fmtStep=s=>{
        const tag=s.status==='blocked'?'[阻塞]':s.status==='failed'?'[失败]':s.status==='waiting'?'[等待]':'';
        return (s.id?s.id+':':'')+tag+safe(s.step);
      };
      const following=open.filter(s=>s!==curStep).slice(0,19);
      const hidden=(plan.hiddenPendingCount || 0)+Math.max(0,open.length-(curStep?1:0)-following.length);
      planLine='- PLAN '+clip('当前任务计划 '+done+'/'+all+(plan.explanation?'（'+safe(plan.explanation)+'）':'')+
        (curStep?'；进行中：'+fmtStep(curStep):'')+
        (following.length?'；后续：'+following.map(fmtStep).join(' → '):'')+
        (hidden>0?'；另 '+hidden+' 步（可用 office.plan{action:"get"} 查看全部）':''),3200);
    }

    // Auto-harvested working_memory & coding_capsule lines (protected L1 ledger entries; WORKING_MEMORY floor >= 400 chars).
    const wmObj=sanitizeWorkingMemory(n?.workingMemory || n?.working_memory || plan?.working_memory);
    let workingMemLine='';
    if (wmObj) {
      const wmParts=[];
      if (wmObj.constraints?.length) wmParts.push('约束:'+wmObj.constraints.slice(-6).map(safe).join('；'));
      if (wmObj.decisions?.length) wmParts.push('决策:'+wmObj.decisions.slice(-6).map(safe).join('；'));
      if (wmObj.dead_ends?.length) wmParts.push('避坑:'+wmObj.dead_ends.slice(-6).map(safe).join('；'));
      if (wmObj.key_findings?.length) wmParts.push('发现:'+wmObj.key_findings.slice(-6).map(safe).join('；'));
      if (wmParts.length) workingMemLine='- WORKING_MEMORY '+clip(wmParts.join(' | '),1800);
    }
    const ccObj=sanitizeCodingCapsule(n?.codingCapsule || n?.coding_capsule);
    let codingCapsuleLine='';
    if (ccObj) {
      const ccParts=[];
      if (ccObj.git_state) {
        const g=ccObj.git_state;
        ccParts.push('git:'+(g.branch || 'HEAD')+(g.dirty?'*':'')+(g.changed_files?.length?'('+g.changed_files.slice(0,12).map(safe).join(',')+')':''));
      }
      if (ccObj.edited_files?.length) {
        const renderedEdits=ccObj.edited_files.slice(-24).map(e=>formatEditedFileEntry(e,safe)).filter(Boolean);
        if (renderedEdits.length) ccParts.push('edited:'+renderedEdits.join(','));
      }
      if (ccObj.last_test_cmd) {
        const tc=ccObj.last_test_cmd;
        ccParts.push('test:'+(typeof tc==='string'?safe(tc):(safe(tc.cmd || 'test')+(Number.isInteger(tc.exit_code)?'(exit='+tc.exit_code+')':''))));
      }
      if (ccObj.last_checks?.length) {
        const last=ccObj.last_checks.at(-1);
        ccParts.push('check:'+(typeof last==='string'?safe(last):(safe(last.cmd || last.target || 'check')+(Number.isInteger(last.exit_code)?'(exit='+last.exit_code+')':''))));
      }
      if (ccObj.open_symbols?.length) {
        ccParts.push('symbols:'+ccObj.open_symbols.slice(-24).map(safe).join(','));
      }
      if (ccObj.dev_servers?.length) {
        ccParts.push('dev:'+ccObj.dev_servers.slice(-4).map(d=>typeof d==='string'?safe(d):safe(d.url || (d.port?':'+d.port:'') || d.session_id || '')).filter(Boolean).join(','));
      }
      if (ccObj.checkpoints?.length) {
        ccParts.push('cp:'+ccObj.checkpoints.slice(-6).map(c=>typeof c==='string'?safe(c):safe(c.checkpoint_id)).filter(Boolean).join(','));
      }
      const replRaw=ccObj.py_repl_vars || ccObj.repl_vars;
      if (replRaw) {
        if (typeof replRaw==='string') {
          const txt=clip(safe(replRaw),280);
          if (txt) ccParts.push((ccObj.repl_stale?'py_vars[stale,按需重建]:':'py_vars:')+txt);
          else if (ccObj.repl_stale) ccParts.push('py_repl:stale(按需重建)');
        } else {
          const vars=Array.isArray(replRaw)?replRaw:Object.keys(replRaw);
          if (vars.length) {
            ccParts.push((ccObj.repl_stale?'py_vars[stale,按需重建]:':'py_vars:')+vars.slice(0,16).map(safe).join(','));
          } else if (ccObj.repl_stale) {
            ccParts.push('py_repl:stale(按需重建)');
          }
        }
      } else if (ccObj.repl_stale) {
        ccParts.push('py_repl:stale(按需重建)');
      }
      if (ccParts.length) codingCapsuleLine='- CODING_CAPSULE '+clip(ccParts.join(' | '),2800);
    }

    // Wave 3 (SC1-10 & SC1-09): compact READ_FILES dirty tracker + CAPSULE_INDEX offline recall hint.
    let readFilesLine='';
    const readFilesList=sanitizeReadFiles(n?.readFiles || n?.read_files || ccObj?.read_files,24);
    if (readFilesList.length) {
      const rfParts=readFilesList.map(rf=>{
        const pathTxt=safe(rel(rf.path));
        const linesTxt=rf.lines?':'+safe(rf.lines):'';
        const shaTxt=rf.sha256?'#'+rf.sha256.slice(0,8):'';
        const stateTag=rf.dirty?'STALE':'unchanged';
        const hunkTxt=rf.dirty && rf.diff_hunk?`{${clip(safe(rf.diff_hunk),72)}}`:'';
        return `${pathTxt}${linesTxt}${shaTxt}[${stateTag}]${hunkTxt}`;
      }).filter(Boolean);
      if (rfParts.length) readFilesLine='- READ_FILES '+clip(rfParts.join(', '),1400);
    }
    let capsuleIndexLine='';
    const capSeed=n?.capsuleRef?.capsule_id
      ? [{capsule_id:n.capsuleRef.capsule_id,run_id:n.capsuleRef.run_id || n.runId || '',topic:n.goal || n.anchor || '',saved_at:n.savedAt || 0}]
      : [];
    const capIdxList=sanitizeCapsuleIndex([
      ...(Array.isArray(n?.capsuleIndex)?n.capsuleIndex:[]),
      ...(Array.isArray(n?.capsule_index)?n.capsule_index:[]),
      ...(Array.isArray(ccObj?.capsule_index)?ccObj.capsule_index:[]),
      ...capSeed
    ],8);
    if (capIdxList.length) {
      const ciParts=capIdxList.map(ci=>{
        const topic=ci.topic?`(${clip(safe(ci.topic),40)})`:'';
        const rTag=ci.round?`r${ci.round}:`:'';
        return `${safe(ci.capsule_id)}${topic?`[${rTag}${topic.slice(1,-1)}]`:(rTag?`[${rTag.slice(0,-1)}]`:'')}`;
      }).filter(Boolean);
      if (ciParts.length) {
        capsuleIndexLine='- CAPSULE_INDEX '+clip(ciParts.join(', ')+' — 可按需调 office.project_context{action:"search_capsules"} 召回历史阶段',640);
      }
    }

    // Single deduplicated Handle Table (A*/P*/S*/W*, <= 2.8K, zero cross-slot path duplication, zero screenshots).
    let htOpts={maxChars:MAX_HANDLE_TABLE_CHARS,foldInactive:false};
    let ht=buildHandleTable(n,htOpts);
    const emittedArtifactKeys=ht.emittedArtifactKeys;

    const watches=(n?.results || []).map(r=>String(r || '')).filter(r=>r.startsWith('活跃等待 ')).map(r=>safe(r.slice(5)));
    let watchesLine=watches.length?('- WATCHES '+clip(watches.slice(-4).join('、'),180)):'';

    let mutationsLine='';
    let hasMutations=false;
    if (n?.issuedMutations && typeof n.issuedMutations==='object' && !Array.isArray(n.issuedMutations)) {
      const entries=Object.entries(n.issuedMutations).slice(-12).map(([k,v])=>`${safe(k)}=${clip(safe(typeof v==='string'?v:(v?.status || JSON.stringify(v))),60)}`);
      if (entries.length) {hasMutations=true;mutationsLine='- MUTATIONS '+clip('已发幂等写操作（勿重做）：'+entries.join('；'),640);}
    }

    // Protected L1 field: OPEN_ERRORS (newest-first, never dropped in degradation).
    const errs=[], seenErr=new Set();
    const addErr=s=>{const t=clip(safe(s),110);const k=t.toLowerCase();if (t && !seenErr.has(k) && errs.length<5) {seenErr.add(k);errs.push(t);}};
    for (const e of Array.isArray(n?.openErrors)?n.openErrors:[]) addErr(typeof e==='string'?e:(e?.err || '')+(e?.target?' @'+baseWithParent(e.target):''));
    const otherResults=[];
    for (const r of n?.results || []) {
      const s=safe(r);
      if (!s || s.startsWith('活跃等待 ')) continue;
      if (s.startsWith('成品路径 ') && emittedArtifactKeys.has(canonicalArtifactKey(s.slice(5).trim(),outRoot))) continue;
      if (s.startsWith('已验证成品 ') && emittedArtifactKeys.has(canonicalArtifactKey(s.slice(6).trim(),outRoot))) continue;
      if (s.startsWith('已验成品：') && emittedArtifactKeys.has(canonicalArtifactKey(s.slice(5).trim(),outRoot))) continue;
      if (hasCurrentModel && isRoutineReceiptLine(s)) continue;
      const obj=s.startsWith('本机回执 ')?parseReceiptJson(String(r).trim().slice(5)):null;
      if (obj && isErrorOrUnverifiedReceiptObj(obj)) {addErr((obj.error || obj.message || '未验证')+(obj.path?' @'+baseWithParent(obj.path):''));continue;}
      if (obj && typeof obj.path==='string' && emittedArtifactKeys.has(canonicalArtifactKey(obj.path,outRoot))) continue;
      otherResults.push(s);
    }
    const openErrorsLine=errs.length?('- OPEN_ERRORS(最新优先) '+clip(errs.join(' | '),480)):'';

    const overrides=(Array.isArray(n?.overrides)?n.overrides:[]).filter(o=>o?.text)
      .map(o=>(o.p?'前段':'')+'T'+(o.t ?? '?')+': '+safe(o.text));
    const renderOverrides=limit=>{
      if (!overrides.length) return '';
      const kept=[clip(overrides.at(-1),limit)];
      let length=kept[0].length;
      for (let i=overrides.length-2;i>=0 && length+overrides[i].length+1<=limit;i--) {
        kept.unshift(overrides[i]);length+=overrides[i].length+1;
      }
      return '- USER_OVERRIDES '+kept.join('；');
    };
    let overridesLine=renderOverrides(fallbackMode?760:460);

    let attachLine='';
    if (Array.isArray(n?.attachments) && n.attachments.length) {
      const atts=n.attachments.map(safe).filter(a=>{
        if (!a) return false;
        if (a.startsWith('提及路径 ')) {
          const ck=canonicalArtifactKey(a.slice(5).trim(),outRoot);
          if (ck && (emittedArtifactKeys.has(ck) || (rootNorm && ck===rootNorm))) return false;
        }
        return true;
      });
      if (atts.length) attachLine='- ATTACH '+clip('原对话附件与文件路径：'+atts.join('；'),360);
    }
    let receiptsLine=otherResults.length?('- RECEIPTS '+clip(otherResults.slice(-6).join('；'),460)):'';

    let journalLines=typeof n?.journalSummary==='string' && n.journalSummary.trim()
      ? formatJournalSummaryLines(n.journalSummary,safe,{
          hasSpills:ht.hasSpills,hasMutations,hasWindows:ht.hasWindows,hasWorkTabs:ht.hasWorkTabs,
          hasWatches:watches.length>0,hasModel:hasCurrentModel,openErrorsLower:errs.map(e=>e.toLowerCase())
        })
      : [];

    let recentLines=[];
    for (const pair of n?.recent || []) {
      const q=safe(pair?.问 || ''), a=safe(pair?.答 || '');
      if (!fallbackMode && isTrivialRecentPair(q,a,hasCurrentModel,modelPointsLower)) continue;
      if (q || a) recentLines.push(`- 问：${q}${a?' | 答：'+a:''}`);
    }
    if (!hasCurrentModel && Array.isArray(n?.relevant)) {
      for (const pair of n.relevant) {
        const q=safe(pair?.问 || ''), a=safe(pair?.答 || '');
        if (q || a) recentLines.push(`- 相关旧问：${q}${a?' | 答：'+a:''}`);
      }
    }

    // Protected goal (omitted only when Path B continuation prompt already restates it verbatim).
    const goalLines=n?.goal && n?.goalInPrompt!==true?['- '+safe(n.goal)]:[];

    // Mutable copies for Tier-3 graceful tightening (facts -> decisions -> dead_ends).
    const fmtEntry=(e,cap)=>'- '+e.tag+(cap && e.pt.length>cap?clip(e.pt,cap):e.pt);
    let factCap=0, decCap=0, deadCap=0;
    let factItems=[...factsList], decItems=[...decisionsList], deadItems=[...deadEnds];

    const buildL1Lines=()=>{
      const lines=[];
      if (metaLine) lines.push(metaLine);
      if (grantLine) lines.push(grantLine);
      if (planLine) lines.push(planLine);
      if (workingMemLine) lines.push(workingMemLine);
      if (codingCapsuleLine) lines.push(codingCapsuleLine);
      if (readFilesLine) lines.push(readFilesLine);
      if (capsuleIndexLine) lines.push(capsuleIndexLine);
      if (ht.text) lines.push('- HANDLE_TABLE '+ht.text);
      if (watchesLine) lines.push(watchesLine);
      if (mutationsLine) lines.push(mutationsLine);
      if (openErrorsLine) lines.push(openErrorsLine);
      if (overridesLine) lines.push(overridesLine);
      if (attachLine) lines.push(attachLine);
      if (receiptsLine) lines.push(receiptsLine);
      for (const jl of journalLines) lines.push(jl);
      return lines;
    };

    const enforceL1Budget=()=>{
      const l1Len=()=>'[L1 本机硬账本]'.length+buildL1Lines().reduce((acc,l)=>acc+1+l.length,0);
      if (l1Len()<=MAX_L1_CHARS) return;
      // Tiered L1 floor protection (Wave 1):
      // NEVER drop GRANT, OPEN_ERRORS, PLAN (ACTIVE_PLAN), WORKING_MEMORY (>=400 chars), CODING_CAPSULE, or MUTATIONS!
      // Stage 1: Shed historical / archival / redundant explanations first.
      if (journalLines.length) journalLines=[];
      if (l1Len()<=MAX_L1_CHARS) return;
      if (receiptsLine) receiptsLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      if (attachLine) attachLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      if (metaLine.length>240) metaLine=clip(metaLine,240);
      if (l1Len()<=MAX_L1_CHARS) return;
      // Stage 2: Fold inactive handles & tighten non-floor memory lines.
      htOpts={...htOpts,foldInactive:'partial'};
      ht=buildHandleTable(n,htOpts);
      if (l1Len()<=MAX_L1_CHARS) return;
      if (workingMemLine.length>600) workingMemLine=clip(workingMemLine,600);
      if (readFilesLine.length>320) readFilesLine=clip(readFilesLine,320);
      if (capsuleIndexLine.length>240) capsuleIndexLine=clip(capsuleIndexLine,240);
      if (overridesLine.length>360) overridesLine=renderOverrides(340);
      if (l1Len()<=MAX_L1_CHARS) return;
      htOpts={...htOpts,foldInactive:'all'};
      ht=buildHandleTable(n,htOpts);
      if (l1Len()<=MAX_L1_CHARS) return;
      if (watchesLine) watchesLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      // Stage 3: Shrink remaining non-floor lines & handle table before touching floor lines.
      if (workingMemLine.length>480) workingMemLine=clip(workingMemLine,480);
      if (readFilesLine.length>200) readFilesLine=clip(readFilesLine,200);
      if (capsuleIndexLine.length>160) capsuleIndexLine=clip(capsuleIndexLine,160);
      if (overridesLine.length>240) overridesLine=renderOverrides(220);
      if (metaLine.length>160) metaLine=clip(metaLine,160);
      if (l1Len()<=MAX_L1_CHARS) return;
      const nonHt=l1Len()-(ht.text?('- HANDLE_TABLE '+ht.text).length+1:0);
      const room=Math.max(240,MAX_L1_CHARS-nonHt-16);
      if (ht.text && ht.text.length>room) {
        htOpts={maxChars:room,foldInactive:'all'};
        ht=buildHandleTable(n,htOpts);
      }
      if (l1Len()<=MAX_L1_CHARS) return;
      // Stage 4: Compact protected floor lines to guaranteed non-empty floors (NEVER drop WORKING_MEMORY; floor >= 400 chars!).
      if (planLine.length>2000) planLine=clip(planLine,2000);
      if (codingCapsuleLine.length>1400) codingCapsuleLine=clip(codingCapsuleLine,1400);
      if (mutationsLine.length>600) mutationsLine=clip(mutationsLine,600);
      if (workingMemLine.length>400) workingMemLine=clip(workingMemLine,400);
      if (l1Len()<=MAX_L1_CHARS) return;
      if (capsuleIndexLine) capsuleIndexLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      if (readFilesLine) readFilesLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      if (overridesLine) overridesLine=renderOverrides(120);
      if (l1Len()<=MAX_L1_CHARS) return;
      if (metaLine) metaLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      if (overridesLine) overridesLine='';
      if (l1Len()<=MAX_L1_CHARS) return;
      if (ht.text && ht.text.length>200) {
        htOpts={maxChars:200,foldInactive:'all'};
        ht=buildHandleTable(n,htOpts);
      }
      if (l1Len()<=MAX_L1_CHARS) return;
      // Extreme floor tightening: keep all protected prefixes + substantial payload non-empty (no 180-char plan truncation, WORKING_MEMORY floor >= 400).
      if (planLine.length>1200) planLine=clip(planLine,1200);
      if (codingCapsuleLine.length>800) codingCapsuleLine=clip(codingCapsuleLine,800);
      if (mutationsLine.length>400) mutationsLine=clip(mutationsLine,400);
    };

    const renderFull=()=>{
      const sections=[
        {title:'[目标]',lines:goalLines},
        {title:'[L1 本机硬账本]',lines:buildL1Lines()},
        {title:'[生效约束]',lines:constraints.map(e=>fmtEntry(e,0))},
        {title:'[避坑/死胡同]',lines:deadItems.map(e=>fmtEntry(e,deadCap))},
        {title:'[关键决策]',lines:decItems.map(e=>fmtEntry(e,decCap))},
        {title:'[已核实事实]',lines:factItems.map(e=>fmtEntry(e,factCap))},
        {title:'[下一步]',lines:nextItems.map(e=>fmtEntry(e,0))},
        {title:'[最近问答]',lines:recentLines}
      ].filter(s=>s.lines.length>0);
      return [header,...sections.map(s=>s.title+'\n'+s.lines.join('\n'))].join('\n\n');
    };

    enforceL1Budget();
    let out=renderFull();
    if (out.length<=MAX_NOTE_CHARS) return out;

    // ---- 3-Tier Graceful Degradation (strictly <= 6,800; NEVER crops goal / grant / constraints / openErrors / next) ----
    // Tier 1: Trim archived journalSummary (and non-fallback auxiliary receipts/attach/recent).
    if (journalLines.length) {
      journalLines=journalLines.map(l=>clip(l,160)).slice(0,2);
      out=renderFull();
      if (out.length>MAX_NOTE_CHARS) {journalLines=[];out=renderFull();}
    }
    if (out.length>MAX_NOTE_CHARS && receiptsLine) {receiptsLine='';out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && attachLine) {attachLine='';out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && !fallbackMode && recentLines.length) {recentLines=[];out=renderFull();}
    if (out.length<=MAX_NOTE_CHARS) return out;

    // Tier 2: Fold only older inactive S*/W* handles while preserving the active newest S*/W* and all P* handles.
    if (htOpts.foldInactive!=='partial' && htOpts.foldInactive!=='all') {
      htOpts={...htOpts,foldInactive:'partial'};
      ht=buildHandleTable(n,htOpts);
      out=renderFull();
    }
    if (out.length<=MAX_NOTE_CHARS) return out;

    // Tier 3: Tighten per-item length strictly in order: facts -> decisions -> dead_ends.
    for (const cap of [120,80,56,36]) {
      if (out.length<=MAX_NOTE_CHARS) break;
      if (factItems.length) {factCap=cap;out=renderFull();}
    }
    for (const cap of [120,80,56,36]) {
      if (out.length<=MAX_NOTE_CHARS) break;
      if (decItems.length) {decCap=cap;out=renderFull();}
    }
    for (const cap of [120,80,56,36]) {
      if (out.length<=MAX_NOTE_CHARS) break;
      if (deadItems.length) {deadCap=cap;out=renderFull();}
    }
    // If still over budget, drop trailing items strictly in order: facts -> decisions -> dead_ends.
    while (out.length>MAX_NOTE_CHARS && factItems.length) {factItems.pop();out=renderFull();}
    while (out.length>MAX_NOTE_CHARS && decItems.length) {decItems.pop();out=renderFull();}
    while (out.length>MAX_NOTE_CHARS && deadItems.length) {deadItems.pop();out=renderFull();}

    // Secondary non-protected fallbacks (NEVER drop goal / grant / constraints / openErrors / next / PLAN / WORKING_MEMORY>=400 / CODING_CAPSULE / MUTATIONS).
    if (out.length>MAX_NOTE_CHARS && recentLines.length) {
      recentLines=recentLines.slice(-1).map(l=>clip(l,220));
      out=renderFull();
      if (out.length>MAX_NOTE_CHARS) {recentLines=[];out=renderFull();}
    }
    if (out.length>MAX_NOTE_CHARS && watchesLine) {watchesLine='';out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && overridesLine) {overridesLine=renderOverrides(200);out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && workingMemLine.length>400) {workingMemLine=clip(workingMemLine,400);out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && metaLine.length>160) {metaLine=clip(metaLine,160);out=renderFull();}
    for (const hCap of [1800,1200,700,320]) {
      if (out.length<=MAX_NOTE_CHARS) break;
      if (ht.text.length>hCap) {
        htOpts={maxChars:hCap,foldInactive:'all'};
        ht=buildHandleTable(n,htOpts);
        out=renderFull();
      }
    }
    if (out.length>MAX_NOTE_CHARS && planLine.length>1200) {planLine=clip(planLine,1200);out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && codingCapsuleLine.length>800) {codingCapsuleLine=clip(codingCapsuleLine,800);out=renderFull();}
    if (out.length>MAX_NOTE_CHARS && mutationsLine.length>400) {mutationsLine=clip(mutationsLine,400);out=renderFull();}
    if (out.length>MAX_NOTE_CHARS) out=out.slice(0,MAX_NOTE_CHARS).trimEnd();
    return out;
  }

  // Wave 6B (C-07): Expanded Gemini model picker detection (supports bard-mode-menu-button, 切换模型, model picker aria-label,
  // and Gemini 2.5 Pro / Gemini 3 / Thinking / Pro / Ultra button labels while excluding own UI & chat transcript content).
  const MODEL_PICKER_EXCLUDE_ANCESTOR=DOM.ownUi+',#gemini-office-workspace,#gemini-office-mode-dock,#gemini-office-compacted,#gemini-office-model-guard,'+DOM.conversationRow+','+DOM.userQuery+','+DOM.modelResponse+',[role="menu"],[role="listbox"]';
  const MODEL_PICKER_ICON_SKIP='mat-icon,.material-icons,.material-symbols-outlined,.google-symbols,svg,[aria-hidden="true"]';
  const MODEL_PICKER_ICON_NOISE_RE=/\b(?:keyboard_arrow_down|expand_more|arrow_drop_down|chevron_down|unfold_more|check|done)\b|[▾▼⌄]/gi;
  const MODEL_PICKER_PRIMARY_ARIA_RE=/打开模式选择器|open (?:mode|model) picker/i;
  const MODEL_PICKER_EXPANDED_ARIA_RE=/切换模型|选择模型|模型选择器|模式选择器|(?:open|switch|select|choose|change)\s+(?:the\s+)?(?:model|mode)|\b(?:model|mode)\s*(?:picker|selector|menu|switcher)\b/i;
  const MODEL_PICKER_NON_PICKER_ARIA_RE=/thought|thinking\s+process|feedback|thumb|copy|share|report|listen|tts|volume|mic|microphone|upload|attach|send|stop|menu\s+bar|main\s+menu|navigation|settings|help|account|profile/i;
  const MODEL_PICKER_TEXT_RE=/^(?:(?:Gemini\s*)?(?:\d+(?:\.\d+)?\s*)?(?:Auto|Helium|Hydrogen|Neon|Carbon|Flash(?:\s*Lite)?|Fast|Thinking|Pro|Ultra|Deep\s*Think)(?:\s*(?:Experimental|Preview|1M|\d+(?:\.\d+)?))?|Gemini\s*\d+(?:\.\d+)?|自动|快速|思考|专业(?:版)?|深度思考|深度研究)$/i;
  const MODEL_PICKER_CONTAINS_RE=/\b(?:Gemini\s*\d+|Auto|Helium|Hydrogen|Neon|Carbon|Flash|Fast|Thinking|Pro|Ultra|Everyday help|Deeper analysis|Code & complex work)\b|深度思考/i;
  function buttonModelText(btn,separator=' ') {
    const parts=[];
    const walk=node=>{
      if (node.nodeType===3) { parts.push(node.nodeValue); return; }
      if (node.nodeType!==1 || node.matches(MODEL_PICKER_ICON_SKIP)) return;
      for (const child of node.childNodes) walk(child);
    };
    walk(btn);
    return clean(parts.join(separator).replace(MODEL_PICKER_ICON_NOISE_RE,' '));
  }
  function isModePickerCandidate(b) {
    if (!b || b.nodeType!==1 || b.isConnected===false) return false;
    if (b.hidden || b.getAttribute?.('aria-hidden')==='true') return false;
    if (b.closest?.(MODEL_PICKER_EXCLUDE_ANCESTOR)) return false;
    if (b.matches?.('[role="menuitem"],[role="menuitemradio"],[role="option"]')) return false;
    if (b.checkVisibility?.()===false) return false;
    return true;
  }
  function modeButton() {
    const ariaButtons=[...document.querySelectorAll('button[aria-label],[role="button"][aria-label]')].filter(isModePickerCandidate);
    const primary=ariaButtons.find(b=>MODEL_PICKER_PRIMARY_ARIA_RE.test(b.getAttribute('aria-label') || ''));
    if (primary) return primary;
    const testIdBtn=[...document.querySelectorAll(DOM.modeMenuButton)].find(isModePickerCandidate);
    if (testIdBtn) return testIdBtn.querySelector('button') || testIdBtn;
    const expandedAria=ariaButtons.find(b=>MODEL_PICKER_EXPANDED_ARIA_RE.test(b.getAttribute('aria-label') || ''));
    if (expandedAria) return expandedAria;
    const looseModelAria=ariaButtons.find(b=>{
      const lbl=String(b.getAttribute('aria-label') || '');
      if (!/切换模型|model/i.test(lbl)) return false;
      if (MODEL_PICKER_NON_PICKER_ARIA_RE.test(lbl)) return false;
      return true;
    });
    if (looseModelAria) return looseModelAria;
    const allButtons=[...document.querySelectorAll('button,[role="button"]')].filter(isModePickerCandidate);
    const containerTextBtn=allButtons.find(b=>{
      if (!b.matches('[aria-haspopup],[data-test-id*="mode" i],[data-test-id*="model" i],.mat-mdc-menu-trigger') && !b.closest(DOM.modePickerAnchor)) return false;
      const txt=buttonModelText(b);
      return txt.length<=48 && (MODEL_PICKER_TEXT_RE.test(txt) || MODEL_PICKER_CONTAINS_RE.test(txt));
    });
    return containerTextBtn || null;
  }
  const mode=()=>{
    const button=modeButton();
    if (!button) return '';
    const label=String(button.getAttribute?.('aria-label') || '');
    const fromQuotes=label.match(/[“"]([^”"]+)[”"]/u)?.[1];
    if (fromQuotes) return clean(fromQuotes);
    const fromCurrent=label.match(/(?:当前(?:模式|模型)[为是：:]?|current (?:mode|model)(?: is|:)?)\s*(.+?)[.。]?$/i)?.[1];
    if (fromCurrent) return clean(fromCurrent);
    const fromSwitch=label.match(/(?:切换模型|选择模型|switch model|select model)\s*[:：\-—(（]\s*([^)）]+)[)）]?/i)?.[1];
    if (fromSwitch) return clean(fromSwitch);
    const txt=buttonModelText(button).replace(/\s+(?:new|新)$/i,'');
    if (txt) return txt;
    if (label && label.length<=48 && MODEL_PICKER_CONTAINS_RE.test(label)) return clean(label);
    return '';
  };
  function normalizeModeKey(name) {
    // The active pill includes the thinking level (e.g. “Neon 高”); menu choices omit it.
    return clean(String(name ?? '')).normalize('NFKC').toLowerCase().replace(/^gemini\s+/,'')
      .replace(/^((?:\d+(?:\.\d+)?\s+)?(?:neon|carbon))\s+(?:高|中|低|high|medium|low)$/,'$1').trim();
  }
  function stripModeLeadingVersion(core) {
    const m=/^(\d+(?:\.\d+)?)\s+(.+)$/.exec(core || '');
    return m ? {ver:m[1],base:m[2].trim()} : {ver:'',base:(core || '').trim()};
  }
  function modesMatch(currentMode,wantedMode) {
    const cur=clean(String(currentMode ?? '')).normalize('NFKC').toLowerCase();
    const want=clean(String(wantedMode ?? '')).normalize('NFKC').toLowerCase();
    if (!cur || !want) return false;
    if (cur===want) return true;
    const curCore=normalizeModeKey(cur);
    const wantCore=normalizeModeKey(want);
    if (curCore && curCore===wantCore) return true;
    // Gemini 4 UI displays "4 Neon" in menu but "Neon" on the active pill button; match when one side omits version.
    const curParts=stripModeLeadingVersion(curCore);
    const wantParts=stripModeLeadingVersion(wantCore);
    if (curParts.base && curParts.base===wantParts.base && (!curParts.ver || !wantParts.ver)) return true;
    return false;
  }
  function isProtectedHighTierMode(modelName) {
    const raw=clean(String(modelName ?? '')).normalize('NFKC');
    if (!raw) return false;
    if (/\b(?:1m|1000k|ultra|pro|thinking|deep\s*think)\b|深度思考|深度研究|思考|专业|高级/i.test(raw)) return true;
    if (/\b(?:2\.5|3(?:\.\d+)?)\b/i.test(raw) && !/\b(?:flash|fast|mini|lite)\b/i.test(raw)) return true;
    return false;
  }
  // F-10: Event-driven MutationObserver + native-event + SW-wake readiness helper (defeats background timer throttling, leak-proof cleanup).
  function waitForCondition(checkFn,{
    timeoutMs=18000,
    fallbackPollMs=400,
    observeRoot=null,
    observeAttributes=true,
    events=[],
    guard=null,
    useSwWake=true
  }={}) {
    return new Promise(resolve=>{
      let settled=false;
      let observer=null;
      let timeoutTimer=null;
      let fallbackTimer=null;
      let swPort=null;
      let evaluating=false;
      let recheckQueued=false;
      const listeners=[];
      const cleanup=()=>{
        if (observer) {try{observer.disconnect();}catch{} observer=null;}
        if (timeoutTimer!=null) {clearTimeout(timeoutTimer);timeoutTimer=null;}
        if (fallbackTimer!=null) {clearInterval(fallbackTimer);fallbackTimer=null;}
        for (const [target,type,fn] of listeners) {
          try{target.removeEventListener(type,fn);}catch{}
        }
        listeners.length=0;
        if (swPort) {
          try{swPort.postMessage?.({type:'run_wake_stop'});}catch{}
          try{swPort.disconnect?.();}catch{}
          swPort=null;
        }
      };
      const finish=val=>{
        if (settled) return;
        settled=true;
        cleanup();
        resolve(val);
      };
      const evaluate=()=>{
        if (settled) return;
        if (typeof guard==='function' && !guard()) {finish(false);return;}
        if (evaluating) {recheckQueued=true;return;}
        evaluating=true;
        try {
          const res=checkFn();
          if (res && typeof res.then==='function') {
            res.then(v=>{
              evaluating=false;
              if (settled) return;
              if (v) {finish(v);return;}
              if (typeof guard==='function' && !guard()) {finish(false);return;}
              if (recheckQueued) {recheckQueued=false;evaluate();}
            },()=>{
              evaluating=false;
              if (settled) return;
              if (recheckQueued) {recheckQueued=false;evaluate();}
            });
            return;
          }
          evaluating=false;
          if (res) {finish(res);return;}
        } catch {
          evaluating=false;
        }
        if (!settled && recheckQueued) {recheckQueued=false;evaluate();}
      };
      evaluate();
      if (settled) return;
      const root=observeRoot || document.documentElement || document.body || document;
      if (typeof MutationObserver==='function' && root) {
        try {
          observer=new MutationObserver(()=>evaluate());
          observer.observe(root,{
            subtree:true,
            childList:true,
            characterData:true,
            ...(observeAttributes?{attributes:true,attributeFilter:['aria-label','aria-disabled','disabled','data-go-native-state','data-go-native-tools','class']}:{})
          });
        } catch {observer=null;}
      }
      for (const evSpec of events) {
        const target=evSpec && typeof evSpec==='object' && evSpec.target?evSpec.target:window;
        const type=typeof evSpec==='string'?evSpec:evSpec?.type;
        if (!target?.addEventListener || !type) continue;
        const fn=()=>evaluate();
        try {target.addEventListener(type,fn);listeners.push([target,type,fn]);} catch {}
      }
      if (useSwWake && document.hidden && chrome.runtime?.connect) {
        try {
          swPort=chrome.runtime.connect({name:'go-native-tab'});
          swPort.onMessage?.addListener?.(msg=>{
            if (msg?.type==='gemini-office:run-wake' || msg?.type==='gemini-office:sw-ping') evaluate();
          });
          swPort.onDisconnect?.addListener?.(()=>{swPort=null;});
          swPort.postMessage?.({type:'run_wake_start',phase:'responses'});
        } catch {swPort=null;}
      }
      if (fallbackPollMs>0 && timeoutMs>0) {
        fallbackTimer=setInterval(evaluate,fallbackPollMs);
      }
      timeoutTimer=setTimeout(()=>{
        if (!settled) {
          try {
            const finalVal=typeof guard==='function' && !guard()?false:checkFn();
            if (finalVal && typeof finalVal.then==='function') {
              finalVal.then(v=>finish(v || false),()=>finish(false));
              return;
            }
            finish(finalVal || false);
          } catch {finish(false);}
        }
      },Math.max(0,timeoutMs));
    });
  }
  const SELECT_MODE_MAX_ATTEMPTS=3;
  let selecting;
  async function selectMode(wantedMode,opts) {
    return !wantedMode || Boolean(await selectModeLabels(wantedMode,opts));
  }
  async function selectModeLabels(wantedMode,opts={}) {
    while (selecting) await selecting;
    const matchesWanted=row=>modesMatch(row.value,wantedMode) || modesMatch(row.title,wantedMode);
    const maxAttempts=Math.max(1,Math.min(5,Number(opts?.maxAttempts) || SELECT_MODE_MAX_ATTEMPTS));
    const retryDelayMs=Number.isFinite(Number(opts?.retryDelayMs))?Math.max(0,Number(opts.retryDelayMs)):200;
    const buttonWaitMs=Number.isFinite(Number(opts?.buttonWaitMs))?Math.max(0,Number(opts.buttonWaitMs)):600;
    const menuTimeoutMs=Number.isFinite(Number(opts?.menuTimeoutMs))?Math.max(50,Number(opts.menuTimeoutMs)):1400;
    const confirmTimeoutMs=Number.isFinite(Number(opts?.confirmTimeoutMs))?Math.max(50,Number(opts.confirmTimeoutMs)):800;
    const guard=typeof opts?.guard==='function'?opts.guard:null;
    selecting=(async()=>{
      for (let attempt=1;attempt<=maxAttempts;attempt++) {
        if (guard && !guard()) return false;
        if (modesMatch(mode(),wantedMode)) return [wantedMode];
        let button=modeButton();
        if ((!button || button.disabled) && buttonWaitMs>0) {
          await waitForCondition(()=>{
            const b=modeButton();
            return Boolean(b && !b.disabled);
          },{timeoutMs:buttonWaitMs,fallbackPollMs:75,guard,useSwWake:false});
          if (modesMatch(mode(),wantedMode)) return [wantedMode];
          button=modeButton();
        }
        if (!button || button.disabled) {
          if (attempt<maxAttempts && retryDelayMs>0) await pause(retryDelayMs);
          continue;
        }
        const menu=await readModelMenu(button,menuTimeoutMs,guard,matchesWanted);
        const exact=menu.rows.filter(row=>row.value===wantedMode || row.title===wantedMode);
        const matches=exact.length ? exact : menu.rows.filter(matchesWanted);
        if (matches.length!==1 || matches[0].disabled || (guard && !guard())) {
          menu.close();
          if (menu.rows.length) return false;
          if (attempt<maxAttempts && retryDelayMs>0) await pause(retryDelayMs);
          continue;
        }
        const choice=matches[0];
        choice.element.click();
        const switched=await waitForCondition(()=>{
          const active=mode();
          return modesMatch(active,choice.value) || modesMatch(active,choice.title);
        },{timeoutMs:confirmTimeoutMs,fallbackPollMs:60,guard,useSwWake:false});
        if (switched) return [choice.value,choice.title];
        if (attempt<maxAttempts && retryDelayMs>0) await pause(retryDelayMs);
      }
      return modesMatch(mode(),wantedMode) && [wantedMode];
    })();
    try{return await selecting;}finally{selecting=null;}
  }
  const MODEL_MENU='[role="menu"],[role="listbox"],.mat-mdc-menu-panel,.cdk-overlay-pane,bard-mode-menu,[data-test-id="bard-mode-menu"]';
  const MODEL_OPTION='.bard-mode-list-button,[data-test-id*="mode-option"],[data-test-id*="model-option"]';
  const MENU_ROW=MODEL_OPTION+',button,[role="menuitemradio"],[role="menuitem"],[role="option"],.mat-mdc-menu-item';
  function parseModeRow(element) {
    const aria=clean(element.getAttribute('aria-label'));
    const parts=(buttonModelText(element,'\n') || aria).split(/\n/).map(clean)
      .filter(s=>s && !/^(?:new|新|lock|lock_outline|check|done)$/i.test(s));
    const heading=parts.join(' ').replace(/\s+New$/i,'').match(/^(Auto|Everyday help|Deeper analysis|Code & complex work)\s+(.+)$/i);
    const title=heading?.[1] || parts[0];
    if (!title || /^(?:thinking\s*level|思考(?:深度|级别|等级)|more\s*options|更多)/i.test(title)) return null;
    const subtitle=heading?.[2] || parts.slice(1).join(' ');
    const useSubtitle=!MODEL_PICKER_TEXT_RE.test(title) && (heading || MODEL_PICKER_TEXT_RE.test(subtitle));
    const value=useSubtitle ? subtitle : MODEL_PICKER_TEXT_RE.test(aria) ? aria : title;
    const icons=[...element.querySelectorAll('mat-icon,.material-icons,.material-symbols-outlined,.google-symbols,[fonticon],[data-mat-icon-name],[aria-label="Locked" i],[aria-label="已锁定"]')]
      .filter(icon=>icon.checkVisibility({visibilityProperty:true,opacityProperty:true}))
      .map(icon=>icon.matches('[aria-label="Locked" i],[aria-label="已锁定"]') ? 'lock' :
        icon.getAttribute('fonticon') || icon.getAttribute('data-mat-icon-name') || icon.textContent.trim());
    const selected=element.matches('[aria-checked=true],[aria-selected=true]') || icons.some(s=>/^(?:check|done)(?:_|$)/i.test(s));
    const disabled=element.matches(':disabled,[aria-disabled=true],.mat-mdc-menu-item-disabled') || icons.some(s=>/^lock(?!_open)(?:_|$)/i.test(s));
    return {element,value,label:value===title ? title : value+' · '+title,title,subtitle,selected,disabled};
  }
  function visibleModelRows(button) {
    const linked=button.getAttribute('aria-controls') || button.getAttribute('aria-owns');
    const menus=linked ? linked.split(/\s+/).map(id=>document.getElementById(id)) : [...document.querySelectorAll(MODEL_MENU)];
    if (!linked) {
      for (const option of document.querySelectorAll(MODEL_OPTION)) {
        if (!option.closest(MODEL_MENU) && !menus.includes(option.parentElement)) menus.push(option.parentElement);
      }
    }
    for (const menu of menus) {
      if (!menu?.checkVisibility({visibilityProperty:true}) || menu.closest(DOM.ownUi+','+DOM.conversationRow+',[aria-hidden=true]')) continue;
      const rows=[...menu.querySelectorAll(MENU_ROW)].filter(el=>el.checkVisibility({visibilityProperty:true}) &&
        !el.matches('[aria-haspopup=menu],.mat-mdc-menu-item-submenu-trigger') && !el.parentElement.closest(MENU_ROW) &&
        (linked || !menu.matches(MODEL_MENU) || el.closest(MODEL_MENU)===menu)).map(parseModeRow).filter(Boolean);
      const models=rows.filter(row=>row.element.matches(MODEL_OPTION) || MODEL_PICKER_TEXT_RE.test(row.value) || row.value!==row.title);
      if (!linked && models.length<2 && !models.some(row=>row.element.matches(MODEL_OPTION))) continue;
      const choices=rows.filter(row=>models.includes(row) || row.element.matches('[role="menuitemradio"],[role="option"]'));
      if (choices.length) return choices;
    }
    return [];
  }
  async function readModelMenu(button,timeoutMs,guard,matchesWanted) {
    const visible=button.getAttribute('aria-expanded')==='false' ? [] : visibleModelRows(button);
    const opened=!visible.length && button.getAttribute('aria-expanded')!=='true';
    if (opened) button.click();
    const rows=await waitForCondition(()=>{
      const found=visibleModelRows(button);
      return (matchesWanted ? found.some(matchesWanted) : found.length) && found;
    },{timeoutMs,fallbackPollMs:60,guard,useSwWake:false}) || visibleModelRows(button);
    return {rows,opened,close(){
      if (opened && (button.getAttribute('aria-expanded')==='true' || rows[0]?.element.isConnected)) button.click();
    }};
  }
  async function listWebModels() {
    const current=mode();
    const button=modeButton();
    if (button && !button.disabled && !selecting) {
      const menu=await readModelMenu(button,1400);
      if (menu.rows.length) await pause(250);
      const rows=visibleModelRows(button);
      menu.close();
      if (rows.length) {
        const models=[...new Map(rows.map(({element,...model})=>[model.value.toLowerCase(),model])).values()];
        return {ok:true,source:menu.opened?'live_probe':'dom_open',current,models};
      }
    }
    return {ok:true,source:'current_only',current,models:current ? [{value:current,label:current,title:current,subtitle:'',selected:true,disabled:false}] : []};
  }
  function eligible() {
    measure();
    return !!(canCheckpoint() && currentProof() && !document.querySelector(busy));
  }
  function planEarly() {
    measure();
    if (!appChatRoute(route) || !groups.length || pending) return;
    early=!early;
    if (early) sessionStorage.setItem(earlyKey(route),'1');else sessionStorage.removeItem(earlyKey(route));
    measure();notify();
  }
  function retryMemo() {
    const memo=ws.contextMemo;
    if (!wantedMemo() || !memo?.matches(route,mode()) || document.querySelector(busy)) return;
    if (memo.fallback===true || memo.state==='unverified' || Date.now()-memo.ticket.time>memoTimeoutMs()) {
      retryId=memo.ticket.id;checkpoint();
    }
  }
  async function annotateRuntimeLiveness(rawNotes,opts={}) {
    if (!rawNotes || typeof rawNotes!=='object') return rawNotes;
    const now=Number.isFinite(Number(opts?.now))?Number(opts.now):Date.now();
    const ptys=Array.isArray(rawNotes.ptySessions)?rawNotes.ptySessions.filter(p=>p && p.closed!==true):[];
    const cc=rawNotes.codingCapsule && typeof rawNotes.codingCapsule==='object'?rawNotes.codingCapsule:null;
    const hasRepl=Boolean(cc && (cc.py_repl_vars || cc.repl_vars || cc.repl_stale!==undefined || cc.py_repl_alive!==undefined));
    if (!ptys.length && !hasRepl) return rawNotes;
    let probe=null;
    const probeFn=typeof opts?.checkLiveness==='function'?opts.checkLiveness
      :(typeof globalThis.GeminiOfficeNative?.checkLiveness==='function'?globalThis.GeminiOfficeNative.checkLiveness:null);
    if (probeFn) {
      let tid=null;
      try {
        probe=await Promise.race([
          Promise.resolve().then(()=>probeFn({
            ptySessionIds:ptys.map(p=>typeof p==='string'?p:p.session_id).filter(Boolean),
            hasPyRepl:hasRepl
          })),
          new Promise(r=>{tid=setTimeout(()=>r(null),Math.max(100,Number(opts?.probeTimeoutMs) || 800));})
        ]);
      } catch { probe=null; } finally { if (tid) clearTimeout(tid); }
    }
    const staleProbeSet=new Set(Array.isArray(probe?.stalePtyIds)?probe.stalePtyIds.map(String):[]);
    const ptyProbeMap=probe?.pty && typeof probe.pty==='object'?probe.pty:null;
    let anyStalePty=false;
    if (ptys.length) {
      rawNotes.ptySessions=ptys.map(item=>{
        const p=typeof item==='string'?{session_id:item,cwd:'',alive:true}:{...item};
        const sid=String(p.session_id || '');
        const explicitDead=p.alive===false || p.exited===true || p.stale===true ||
          (p.exit_code!==undefined && p.exit_code!==null) ||
          /^(?:stale|exited|dead|terminated)$/i.test(String(p.status || ''));
        const probeDead=(ptyProbeMap && Object.hasOwn(ptyProbeMap,sid) && ptyProbeMap[sid]===false) || staleProbeSet.has(sid);
        const probeAlive=ptyProbeMap && Object.hasOwn(ptyProbeMap,sid) && ptyProbeMap[sid]===true;
        const lastTs=Number(p.lastSeenAt || p.updated_at || p.updatedAt || 0);
        const ttlExpired=!probeAlive && Number.isFinite(lastTs) && lastTs>0 && (now-lastTs)>PTY_STALE_TTL_MS && p.running!==true;
        if (explicitDead || probeDead || ttlExpired) {
          anyStalePty=true;
          return {...p,alive:false,stale:true,status:'stale'};
        }
        return {...p,alive:true};
      });
    }
    if (cc && hasRepl) {
      const explicitReplDead=cc.repl_stale===true || cc.py_repl_alive===false ||
        /^(?:stale|exited|dead|reset)$/i.test(String(cc.py_repl_status || ''));
      const probeReplDead=probe?.py_repl===false || probe?.repl_alive===false;
      const probeReplAlive=probe?.py_repl===true || probe?.repl_alive===true;
      const replTs=Number(cc.py_repl_updated_at || cc.repl_updated_at || 0);
      const replExpired=!probeReplAlive && Number.isFinite(replTs) && replTs>0 && (now-replTs)>REPL_STALE_TTL_MS;
      if (explicitReplDead || probeReplDead || replExpired) {
        rawNotes.codingCapsule={...cc,repl_stale:true,...(anyStalePty?{pty_stale:true}:{})};
      } else if (anyStalePty) {
        rawNotes.codingCapsule={...cc,pty_stale:true};
      }
    } else if (cc && anyStalePty) {
      rawNotes.codingCapsule={...cc,pty_stale:true};
    }
    return rawNotes;
  }
  function extractFirstSpillId(text) {
    const m=String(text || '').match(/"(?:receipt_spill_id|spill_id)"\s*:\s*"([A-Za-z0-9_-]{6,64})"/);
    return m?m[1]:'';
  }
  function clipCarryPreview(text,maxChars,footerNote) {
    const raw=String(text || '');
    const note=footerNote?('\n'+footerNote):'';
    const budget=Math.max(1024,maxChars-note.length-32);
    if (raw.length<=budget) return raw+note;
    const headLen=Math.ceil(budget*0.65);
    const tailLen=Math.max(256,budget-headLen);
    return raw.slice(0,headLen)+'\n[… 已折叠 '+(raw.length-headLen-tailLen)+' 字符 …]\n'+raw.slice(-tailLen)+note;
  }
  function prepareTieredCarryPayload({prompt='',receipt='',original='',promptFile='',receiptSpillId='',diskCapsuleRef=null}={}) {
    const rawPrompt=String(prompt || '');
    const rawReceipt=String(receipt || '');
    const rawOriginal=String(original || (rawReceipt?'':rawPrompt));
    const pFile=typeof promptFile==='string'?promptFile.trim().slice(0,512):'';
    const rSpill=typeof receiptSpillId==='string' && receiptSpillId.trim()
      ? receiptSpillId.trim().slice(0,96)
      : extractFirstSpillId(rawReceipt);
    let stagedPrompt=rawPrompt, promptTruncated=false;
    if (rawPrompt.length>MAX_INLINE_PROMPT_CHARS) {
      promptTruncated=true;
      const refHint=pFile
        ? ('[超长用户输入已转磁盘文件指针：'+pFile+'（共 '+rawPrompt.length+' 字符），请用 office.files 分段读取完整原文]')
        : (diskCapsuleRef?.capsule_id
            ? ('[超长用户输入已存入磁盘胶囊 '+diskCapsuleRef.capsule_id+'（共 '+rawPrompt.length+' 字符），以下为头尾预览]')
            : ('[超长用户输入已分级裁剪预览（原文共 '+rawPrompt.length+' 字符）]'));
      stagedPrompt=clipCarryPreview(rawPrompt,32768,refHint);
    }
    let stagedOriginal=rawOriginal, originalTruncated=false;
    if (rawOriginal.length>MAX_INLINE_PROMPT_CHARS) {
      originalTruncated=true;
      stagedOriginal=clipCarryPreview(rawOriginal,32768,pFile?('[原输入文件：'+pFile+']'):'');
    }
    let stagedReceipt=rawReceipt, receiptTruncated=false;
    if (rawReceipt.length>MAX_INLINE_RECEIPT_CHARS) {
      receiptTruncated=true;
      const spillHint=rSpill
        ? ('[超大回执已分级承载（原长 '+rawReceipt.length+' 字符），完整内容请用 office.read_spill 读取 spill_id='+rSpill+']')
        : (diskCapsuleRef?.capsule_id
            ? ('[超大回执已存入磁盘胶囊 '+diskCapsuleRef.capsule_id+'（原长 '+rawReceipt.length+' 字符），以下为头尾预览]')
            : ('[超大回执已分级裁剪预览（原长 '+rawReceipt.length+' 字符）]'));
      stagedReceipt=clipCarryPreview(rawReceipt,32768,spillHint);
    }
    return {
      prompt:stagedPrompt,
      receipt:stagedReceipt,
      original:stagedOriginal,
      ...(pFile?{prompt_file:pFile}:{}),
      ...(promptTruncated?{prompt_truncated:true,prompt_chars:rawPrompt.length}:{}),
      ...(originalTruncated?{original_truncated:true,original_chars:rawOriginal.length}:{}),
      ...(rSpill?{receipt_spill_id:rSpill}:{}),
      ...(receiptTruncated?{receipt_truncated:true,receipt_chars:rawReceipt.length}:{})
    };
  }
  async function transfer(intent,valid) {
    if (pending) return 'pending';
    const path=route, proof=currentProof(), token=crypto.randomUUID(), account=await ws.history?.identity?.();
    const proven=()=>proof && currentProof()?.id===proof.id && proof.account===account && wanted() && !document.querySelector(busy);
    if (!account || !valid() || ws.route()!==path || !proven()) return 'fallback';
    await loadPrior(account,false);
    if (!valid() || ws.route()!==path) return 'cancelled';
    if (!proven()) return 'fallback';
    if (pending) return 'pending';
    pending=token;
    let navigating=false;
    try {
      const fallbackProof=!!(ws.contextMemo?.fallback && ws.contextMemo.ticket?.id===proof.id);
      const sourceTokenCount=Math.max(0,Math.round(total || 0));
      preparedNotes=null; // Take a fresh tool snapshot at the handoff, even if the DOM has not changed.
      const baseNote=notes(intent.prompt,{unbounded:true});
      const existingRunId=(typeof baseNote.runId==='string' && baseNote.runId.trim()) || (typeof globalThis.GeminiOfficeNative?.runId==='string' && globalThis.GeminiOfficeNative.runId.trim()) || '';
      const taskId=existingRunId || prior?.taskId || ('task_'+path.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,48));
      const rawPromptStr=String(intent?.prompt || '');
      const rawReceiptStr=String(intent?.receipt || '');
      const rawOriginalStr=String(intent?.original ?? (rawReceiptStr?'':rawPromptStr));
      const rawNotes={
        ...baseNote,
        version:1,
        ...(existingRunId?{runId:existingRunId}:{}),
        taskId,
        sourceTokenCount,
        activeSkills:ws.skillsForContinuation?.(intent.prompt,true),
        ...(fallbackProof?{fallback:true}:{}),
        ...(fallbackProof && !baseNote.goal && rawPromptStr.trim()?{anchor:clip(compactLine(rawPromptStr),200)}:{}),
        ...(rawPromptStr.length>MAX_INLINE_PROMPT_CHARS && !(intent?.prompt_file || intent?.promptFile)?{_handoffPrompt:rawPromptStr}:{}),
        ...(rawReceiptStr.length>MAX_INLINE_RECEIPT_CHARS?{_handoffReceipt:rawReceiptStr}:{}),
        proof:{id:proof.id,source:path,mode:proof.mode,...(fallbackProof?{fallback:true}:{})}
      };
      await annotateRuntimeLiveness(rawNotes);
      const {stagedNotes,diskCapsuleRef,capsuleRunId}=await stageWithDiskCapsule(rawNotes,{
        runId:existingRunId,token,fallbackProof
      });
      const carryPayload=prepareTieredCarryPayload({
        prompt:rawPromptStr,
        receipt:rawReceiptStr,
        original:rawOriginalStr,
        promptFile:intent?.prompt_file || intent?.promptFile || '',
        receiptSpillId:intent?.receipt_spill_id || intent?.spill_id || '',
        diskCapsuleRef
      });
      show('正在压缩对话',rawNotes);
      const reply=await message('stage',{
        token,account,source:path,targetFamily:blankFamilyFor(path),mode:proof.mode,project:ws.projectId(),
        notes:stagedNotes,
        ...(existingRunId?{runId:existingRunId}:{}),
        ...(diskCapsuleRef?{capsule_id:diskCapsuleRef.capsule_id,capsuleRunId,capsule_ref:diskCapsuleRef}:{}),
        taskId,sourceTokenCount,
        ...intent,
        ...carryPayload,sameTabNavigation:true
      });
      if (!reply?.ok) {if(reply?.spent) ws.contextMemo.bind(null);quietUntil=Date.now()+15000;show('');wake(15050);return 'fallback';}
      if (!valid() || ws.route()!==path || !proven() || await ws.history.identity()!==account) {
        await message('abort',{token});show('');return 'cancelled';
      }
      // Assign preserves the previous segment on the browser Back stack.
      sessionStorage.setItem('go-carry-token:'+path,token);
      location.assign(location.origin+blankFamilyFor(path)+'#office-continue='+token);
      navigating=true;return 'navigating';
    } catch {await message('abort',{token}).catch(()=>{});show('');return 'fallback';}
    finally {if(!navigating && pending===token) pending=null;}
  }
  // Deterministic RunJournal-backed rollover for ultra-long native autonomous tasks.
  // Bypasses context-memo verbatim-quote stalls and works on /app/, /gem/, and guest sessions.
  async function transferJournal(intent,valid) {
    if (pending) return 'pending';
    const path=ws.route();
    if (!appChatRoute(path)) return 'fallback';
    const token=crypto.randomUUID();
    const signed=await ws.history?.identity?.();
    const account=signed || await resolveAccount(true);
    if (!account || !valid?.() || ws.route()!==path) return 'fallback';
    await loadPrior(account,!signed).catch(()=>{});
    if (!valid?.() || ws.route()!==path) return 'cancelled';
    if (pending) return 'pending';
    pending=token;
    let navigating=false;
    try {
      const sourceTokenCount=Math.max(0,Math.round(total || 0));
      preparedNotes=null;
      const baseNotes=notes(intent.prompt || '',{unbounded:true});
      const artMap=new Map();
      for (const a of baseNotes.verifiedArtifacts || []) addArtifact(artMap,a);
      for (const a of Array.isArray(intent.journal?.pinnedArtifacts)?intent.journal.pinnedArtifacts:[]) addArtifact(artMap,typeof a==='string'?a:(a?.path || ''),a?.sha256 || '');
      const compactedPlan=compactPlan(intent.journal?.plan || baseNotes.plan || null,20);
      const pinnedArts=Array.isArray(intent.journal?.pinnedArtifacts)?intent.journal.pinnedArtifacts.filter(x=>typeof x==='string' && x).slice(-12):(baseNotes.pinnedArtifacts || []);
      const pinnedSpills=Array.isArray(intent.journal?.pinnedSpills)?intent.journal.pinnedSpills.filter(x=>typeof x==='string' && x).slice(-MAX_PINNED_SPILLS):(baseNotes.pinnedSpills || []);
      const outReceipts=intent.journal?.outputReceipts && typeof intent.journal.outputReceipts==='object' && !Array.isArray(intent.journal.outputReceipts)
        ? Object.fromEntries(Object.entries(intent.journal.outputReceipts).slice(-24))
        : (baseNotes.outputReceipts || null);
      const outRoot=typeof intent.journal?.outputRoot==='string' && intent.journal.outputRoot?clip(intent.journal.outputRoot,260):(baseNotes.outputRoot || '');
      const rawSummary=typeof intent.journal?.summary_md==='string' && intent.journal.summary_md.trim()
        ? intent.journal.summary_md
        : (typeof intent.journal?.summary==='string' && intent.journal.summary.trim()?intent.journal.summary:(baseNotes.journalSummary || ''));
      const jSummary=rawSummary.trim()?clip(rawSummary.trim(),SUMMARY_MAX_BYTES):'';
      const cleanGoal=clip(compactLine(
        stripContinuePrefix(intent.journal?.intent) || stripContinuePrefix(baseNotes.goal) || stripContinuePrefix(intent.prompt)
      ),MAX_GOAL_CHARS);
      const cleanPrompt=stripContinuePrefix(intent.prompt)
        ? ('继续执行未完成任务：'+stripContinuePrefix(intent.prompt))
        : (intent.prompt || '继续执行未完成任务');
      // Dedup: the continuation prompt already carries the cleaned intent, so [目标] is not repeated verbatim.
      const goalInPrompt=!!cleanGoal && compactLine(cleanPrompt).includes(cleanGoal);
      const jSpillMeta=intent.journal?.spillMeta && typeof intent.journal.spillMeta==='object'?intent.journal.spillMeta:(baseNotes.spillMeta || null);
      const spillMeta={};
      if (jSpillMeta) for (const id of pinnedSpills) if (jSpillMeta[id] && typeof jSpillMeta[id]==='object') spillMeta[id]=jSpillMeta[id];
      const carriedGrant=sanitizeGrant(intent.journal?.grant) || sanitizeGrant(baseNotes.grant);
      const carriedWorkingMem=sanitizeWorkingMemory(intent.journal?.workingMemory || intent.journal?.working_memory || compactedPlan?.working_memory || baseNotes.workingMemory);
      const carriedCodingCapsule=sanitizeCodingCapsule(intent.journal?.codingCapsule || intent.journal?.coding_capsule || baseNotes.codingCapsule);
      const carriedCapsuleIndex=sanitizeCapsuleIndex([
        ...(Array.isArray(baseNotes.capsuleIndex)?baseNotes.capsuleIndex:[]),
        ...(Array.isArray(intent.journal?.capsuleIndex)?intent.journal.capsuleIndex:[]),
        ...(Array.isArray(intent.journal?.capsule_index)?intent.journal.capsule_index:[]),
        ...(Array.isArray(carriedCodingCapsule?.capsule_index)?carriedCodingCapsule.capsule_index:[])
      ],8);
      const mergedWindows=sanitizeWindowAnchors([...(baseNotes.windowAnchors || []),...(Array.isArray(intent.journal?.windowAnchors)?intent.journal.windowAnchors:[])]);
      const mergedTabs=sanitizeWorkTabIds([...(baseNotes.workTabIds || []),...(Array.isArray(intent.journal?.workTabIds)?intent.journal.workTabIds:[])]);
      const mergedMutations=sanitizeIssuedMutations({...(baseNotes.issuedMutations || {}),...(intent.journal?.issuedMutations && typeof intent.journal.issuedMutations==='object' && !Array.isArray(intent.journal.issuedMutations)?intent.journal.issuedMutations:{})});
      const mergedPtys=(intent.journal?.ptySessions || baseNotes.ptySessions || []).filter(p=>p?.session_id && p.closed!==true).slice(-4);
      const taskId=intent.runId || prior?.taskId || ('task_'+path.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,48));
      const journalActiveSkills=intent.journal?.activeSkills?.refs?.length
        ? intent.journal.activeSkills
        : ws.skillsForContinuation?.(intent.prompt,true);
      const rawReceiptStr=String(intent.receipt || '');
      const rawOriginalStr=String(intent.original || cleanPrompt);
      const rawJournalNotes={
        ...baseNotes,
        version:1,
        taskId,
        sourceTokenCount,
        activeSkills:journalActiveSkills,
        goal:cleanGoal,
        goalInPrompt,
        ...(carriedGrant?{grant:carriedGrant}:{}),
        ...(carriedWorkingMem?{workingMemory:carriedWorkingMem}:{}),
        ...(carriedCodingCapsule?{codingCapsule:carriedCodingCapsule}:{}),
        ...(carriedCapsuleIndex.length?{capsuleIndex:carriedCapsuleIndex}:{}),
        ...(Object.keys(spillMeta).length?{spillMeta}:{}),
        ...(compactedPlan?{plan:compactedPlan}:{plan:null}),
        pendingEffects:intent.journal?.pendingEffects??baseNotes.pendingEffects??{},
        explicitCheckReceipts:intent.journal?.explicitCheckReceipts??baseNotes.explicitCheckReceipts??{},
        onlyToolHelp:(intent.journal?.onlyToolHelp??baseNotes.onlyToolHelp)===true,
        helpFollowup:(intent.journal?.helpFollowup??baseNotes.helpFollowup)===true,
        onlyObservations:(intent.journal?.onlyObservations??baseNotes.onlyObservations)===true,
        scopedWindowIds:(intent.journal?.scopedWindowIds??baseNotes.scopedWindowIds)===true,
        lookupFollowupAt:intent.journal && Object.hasOwn(intent.journal,'lookupFollowupAt')
          ? intent.journal.lookupFollowupAt : baseNotes.lookupFollowupAt,
        ptySessions:mergedPtys,
        runId:intent.runId || '',
        ...(artMap.size?{verifiedArtifacts:[...artMap.values()].slice(-16)}:{}),
        ...(pinnedArts.length?{pinnedArtifacts:pinnedArts}:{}),
        ...(pinnedSpills.length?{pinnedSpills}:{}),
        ...(outReceipts && Object.keys(outReceipts).length?{outputReceipts:outReceipts}:{}),
        ...(outRoot?{outputRoot:outRoot}:{}),
        ...(jSummary?{journalSummary:jSummary}:{}),
        ...(mergedMutations?{issuedMutations:mergedMutations}:{}),
        ...(mergedWindows.length?{windowAnchors:mergedWindows}:{}),
        ...(mergedTabs.length?{workTabIds:mergedTabs}:{}),
        ...(cleanPrompt.length>MAX_INLINE_PROMPT_CHARS && !(intent?.prompt_file || intent?.promptFile)?{_handoffPrompt:cleanPrompt}:{}),
        ...(rawReceiptStr.length>MAX_INLINE_RECEIPT_CHARS?{_handoffReceipt:rawReceiptStr}:{}),
        // Do NOT push duplicate '已验证成品 '+a into results (already carried in verifiedArtifacts).
        results:[
          ...(baseNotes.results || []),
          ...(Array.isArray(intent.journal?.activeWatches)?intent.journal.activeWatches.slice(-4).map(w=>'活跃等待 '+String(w)):[])
        ].slice(-12)
      };
      await annotateRuntimeLiveness(rawJournalNotes);
      const {stagedNotes,diskCapsuleRef,capsuleRunId}=await stageWithDiskCapsule(rawJournalNotes,{
        runId:intent.runId || '',token,fallbackProof:false
      });
      const carryPayload=prepareTieredCarryPayload({
        prompt:cleanPrompt,
        receipt:rawReceiptStr,
        original:rawOriginalStr,
        promptFile:intent?.prompt_file || intent?.promptFile || '',
        receiptSpillId:intent?.receipt_spill_id || intent?.spill_id || '',
        diskCapsuleRef
      });
      show('正在自动接续至新对话',rawJournalNotes);
      const reply=await message('stage',{
        token,account,source:path,targetFamily:blankFamilyFor(path),mode:mode() || '',project:ws.projectId() || '',
        notes:stagedNotes,journalRollover:true,runId:intent.runId,
        ...(diskCapsuleRef?{capsule_id:diskCapsuleRef.capsule_id,capsuleRunId,capsule_ref:diskCapsuleRef}:{}),
        taskId,sourceTokenCount,
        ...carryPayload,
        tools:intent.tools!==false,sameTabNavigation:true
      });
      if (!reply?.ok) {show('');return 'fallback';}
      if (!valid?.() || ws.route()!==path) {
        await message('abort',{token});show('');return 'cancelled';
      }
      sessionStorage.setItem('go-carry-token:'+path,token);
      location.assign(location.origin+blankFamilyFor(path)+'#office-continue='+token);
      navigating=true;return 'navigating';
    } catch {await message('abort',{token}).catch(()=>{});show('');return 'fallback';}
    finally {if(!navigating && pending===token) pending=null;}
  }
  const pause=ms=>new Promise(r=>setTimeout(r,ms));
  const box=()=>document.querySelector(DOM.editor);
  const draftChanged=()=>!!box()?.textContent.trim() || !!document.querySelector(DOM.attachmentDraftInComposer);
  function clearMark() {
    if (arrival && location.hash===arrival[0]) history.replaceState(history.state,'',location.pathname+location.search);
  }
  // Wave 6B (C-07): Zero-innerHTML high-tier model guard banner preventing silent fallback to Flash on rollover.
  function removeModelGuardBanner() {
    document.getElementById('gemini-office-model-guard')?.remove();
  }
  function mountModelGuardBanner({wantedMode,currentMode,onResume,onForce,onBack}) {
    removeModelGuardBanner();
    if (!document.body) return null;
    const banner=document.createElement('div');
    banner.id='gemini-office-model-guard';
    banner.className='go-inline-banner';
    banner.dataset.goUi='';
    banner.dataset.goModelGuard='1';
    banner.dataset.wantedMode=String(wantedMode || '');
    banner.setAttribute('role','alert');
    banner.style.cssText='box-sizing:border-box;width:min(100%,760px);margin:12px auto;padding:12px 16px;border-radius:14px;border:1px solid var(--go-warn,#b06000);background:var(--go-warn-soft,#fef7e0);color:var(--go-ink,#1f1f1f);display:flex;flex-direction:column;gap:8px;z-index:9997;position:relative;';

    const title=document.createElement('strong');
    title.dataset.goModelGuardTitle='1';
    title.textContent='已暂停自动续发（防模型降级保护）';

    const desc=document.createElement('div');
    desc.dataset.goModelGuardMsg='1';
    desc.textContent='原对话使用「'+wantedMode+'」，换窗后重试 3 次仍未匹配（当前：'+(currentMode || '未识别 / 可能为 Flash')+'）。请先切换回「'+wantedMode+'」，再点击下方按钮一键续发。';

    const actions=document.createElement('div');
    actions.style.cssText='display:flex;align-items:center;gap:8px;flex-wrap:wrap;';

    const resumeBtn=document.createElement('button');
    resumeBtn.type='button';
    resumeBtn.dataset.goModelResume='1';
    resumeBtn.textContent='已切回「'+wantedMode+'」，一键续发';
    resumeBtn.style.cssText='border:0;border-radius:999px;padding:6px 14px;background:var(--go-accent-solid,#4285F4);color:#fff;font:500 12.5px/1.4 var(--go-font,system-ui,sans-serif);cursor:pointer;';

    const forceBtn=document.createElement('button');
    forceBtn.type='button';
    forceBtn.dataset.goModelForce='1';
    forceBtn.textContent='仍以当前模型继续';
    forceBtn.style.cssText='border:1px solid var(--go-edge,#dde3ea);border-radius:999px;padding:5px 12px;background:transparent;color:inherit;font:500 12px/1.4 var(--go-font,system-ui,sans-serif);cursor:pointer;';

    const backBtn=document.createElement('button');
    backBtn.type='button';
    backBtn.dataset.goModelBack='1';
    backBtn.textContent='返回原对话';
    backBtn.style.cssText='border:0;border-radius:999px;padding:5px 10px;background:transparent;color:var(--go-muted,#444746);font:500 12px/1.4 var(--go-font,system-ui,sans-serif);cursor:pointer;';

    resumeBtn.addEventListener('click',()=>{if (typeof onResume==='function') void onResume({banner,desc,resumeBtn});});
    forceBtn.addEventListener('click',()=>{if (typeof onForce==='function') void onForce({banner,desc,forceBtn});});
    backBtn.addEventListener('click',()=>{if (typeof onBack==='function') void onBack({banner,desc,backBtn});});

    actions.append(resumeBtn,forceBtn,backBtn);
    banner.append(title,desc,actions);
    const anchor=document.getElementById('gemini-office-compacted') || document.querySelector(DOM.conversationRow) || document.querySelector(DOM.composer);
    if (anchor?.parentElement) anchor.before(banner);
    else document.body.prepend(banner);
    return {banner,desc,resumeBtn,forceBtn,backBtn};
  }
  async function resume() {
    if (!arrival) return;
    const [,action,token]=arrival, info=await message('source',{token});
    if (!info?.source || !ws.chatRoute(info.source)) return;
    const source=info.source, here=ws.route();
    if (action==='continue'?!ws.draftRoute(here):here!==source) return;
    let touched=false,account='';
    const editing=e=>{
      if (!e.isTrusted || !e.target.closest?.(DOM.qlEditor)) return;
      if (e.type!=='keydown' || e.key?.length===1 || ['Backspace','Delete','Enter','Process'].includes(e.key)) touched=true;
    };
    const editEvents=['beforeinput','keydown','paste','cut','drop','compositionstart'];
    for (const type of editEvents) window.addEventListener(type,editing,true);
    const native=globalThis.GeminiOfficeNative;
    const underLock=fn=>native?.withComposerLock?native.withComposerLock('context-resume',fn):fn(null);
    const stay=()=>ws.route()===here && !touched && !['interrupting','paused_user'].includes(native?.phase);
    const back=async(reason='新一段尚未就绪',unclaim=false)=>{
      removeModelGuardBanner();
      const returned=await message('return',{token,reason,...(unclaim?{account,unclaim:true}:{})});
      if (!returned?.source) {show('发送状态待核对');return;}
      const target=location.origin+source+'#office-restore='+token;
      if (stay() && !draftChanged()) {location.replace(target);return;}
      show('接续已暂停，当前草稿已保留');
      const marker=document.getElementById('gemini-office-compacted');
      if (marker) {const a=document.createElement('a');a.href=target;a.textContent='回到上一段并恢复待发消息';marker.append(a);}
    };
    try {
      show('正在压缩对话');
      await ws.ready;
      if (globalThis.GeminiOfficeNative?.ready) {
        await Promise.race([globalThis.GeminiOfficeNative.ready.catch(()=>{}),pause(3000)]);
      }
      // F-10: Use MutationObserver + native events + hidden-tab SW wake instead of throttled setTimeout polling.
      await waitForCondition(async()=>{
        if (!stay()) return false;
        account=await resolveAccount(!!info.journalRollover);
        return Boolean(account && box() && (ws.acceptContinuation || globalThis.GeminiOfficeNative?.acceptContinuation));
      },{
        timeoutMs:18000,
        fallbackPollMs:400,
        guard:()=>stay(),
        events:['gemini-office:native-ready','gemini-office:native-state',{target:document,type:'visibilitychange'}]
      });
      if (action==='restore') {
        if (!account || !stay()) {show('待发消息保留在原账号');return;}
        const recovery=await message('recover',{token,account});
        if (typeof recovery?.original!=='string') {show('待发消息保留在原账号');return;}
        quietUntil=Date.now()+30000;
        const restoreFn=(isNativeActive() || globalThis.GeminiOfficeNative?.ownsPage?.()) && globalThis.GeminiOfficeNative?.restoreContinuation
          ? globalThis.GeminiOfficeNative.restoreContinuation
          : ws.restoreContinuation;
        const restored=await underLock(lock=>stay()&&restoreFn?.(recovery.original,stay,recovery.quickReceipt,lock));
        if (restored) {await message('finish',{token,account});clearMark();show('压缩已延后 · '+(recovery.reason || '已回到原对话'));}
        else show('当前草稿已保留，原消息待恢复');
        return;
      }
      const showUncertain=async notes=>{
        await message('uncertain',{token,account}).catch(()=>{});
        show('发送状态待核对',notes);
        const marker=document.getElementById('gemini-office-compacted');
        if(!marker || marker.querySelector('[data-go-abandon]'))return;
        const button=document.createElement('button');button.type='button';button.dataset.goAbandon='1';
        button.textContent='放弃此次续接并解锁原对话';
        button.addEventListener('click',async()=>{
          if((await message('abandon',{token,account}))?.ok){clearMark();button.remove();show('已放弃此次续接');}
        });
        marker.open=true;marker.append(button);
      };
      if (info.phase==='sending') {await showUncertain();return;}
      if (!account || !stay()) {await back(!account?'账号尚未就绪':'输入框已变化');return;}
      const pickup=await message('pickup',{token,account}), t=pickup?.ticket;
      if (!t) {await back('未能核对接续账号');return;}
      const capObj=t.notes?.capsuleRef || t.notes?.capsule_ref || t.capsule_ref || t.capsuleRef || null;
      const capId=capObj?.capsule_id || t.notes?.capsule_id || t.capsule_id || '';
      const capRunId=capObj?.run_id || capObj?.runId || t.capsuleRunId || t.runId || t.notes?.runId || '';
      if (capId && capRunId && t.notes && typeof t.notes==='object') {
        t.notes=await hydratePointerCapsule(t.notes,{capsuleId:capId,capsuleRunId:capRunId});
      }
      if (t.prompt_truncated && !t.prompt_file && typeof t.notes?._handoffPrompt==='string' && t.notes._handoffPrompt.trim()) {
        t.prompt=t.notes._handoffPrompt;
      }
      if (t.receipt_truncated && typeof t.notes?._handoffReceipt==='string' && t.notes._handoffReceipt) {
        t.receipt=t.notes._handoffReceipt;
      }
      if (t.notes && typeof t.notes==='object') {
        if ('_handoffPrompt' in t.notes) delete t.notes._handoffPrompt;
        if ('_handoffReceipt' in t.notes) delete t.notes._handoffReceipt;
      }
      if (t.prompt_file && !t.prompt.includes(t.prompt_file)) {
        t.prompt=t.prompt+'\n[完整用户输入文件指针：'+t.prompt_file+']';
      }
      if (t.receipt_spill_id && t.receipt && !t.receipt.includes(t.receipt_spill_id)) {
        t.receipt=t.receipt+'\n[完整回执 spill_id='+t.receipt_spill_id+']';
      }
      const fresh=()=>stay() && !document.querySelector(DOM.userQuery) && (!draftChanged() || box()?.textContent.trim()===t.prompt.trim());
      if (!fresh() || (t.project && !ws.get('project',t.project))) {await back();return;}
      show('正在压缩对话',t.notes);
      if (ws.projectId()!==t.project) await ws.selectProject(t.project);
      if (!fresh() || await resolveAccount(!!t.journalRollover)!==account) {await back();return;}
      let modeDriftWarning=false;
      let userForceCurrentMode=false;
      let modeGuardBlocked=null;
      const strictHighTierModel=Boolean(t.mode && isProtectedHighTierMode(t.mode));
      const readyForMode=async owned=>{
        const deadline=Date.now()+55000;
        const modeDeadline=Date.now()+4500;
        const officeReady=()=>!t.tools || !!document.querySelector('button[aria-label="MCP Settings - Active"]') || isNativeActive();
        const readyEvents=['gemini-office:native-ready','gemini-office:native-state',{target:document,type:'visibilitychange'}];
        if (t.mode && !mode()) {
          const remainMode=Math.max(0,modeDeadline-Date.now());
          if (remainMode>0) {
            await waitForCondition(()=>Boolean(mode()) && officeReady(),{
              timeoutMs:remainMode,
              fallbackPollMs:350,
              guard:owned,
              events:readyEvents
            });
          }
        }
        if (owned() && !officeReady()) {
          const remainOffice=Math.max(0,deadline-Date.now());
          if (remainOffice>0) {
            await waitForCondition(()=>officeReady(),{
              timeoutMs:remainOffice,
              fallbackPollMs:450,
              guard:owned,
              events:readyEvents
            });
          }
        }
        if (!owned()) return '输入框已变化';
        modeGuardBlocked=null;
        if (t.mode && !userForceCurrentMode && !await selectMode(t.mode,{maxAttempts:SELECT_MODE_MAX_ATTEMPTS,guard:owned})) {
          if (strictHighTierModel) {
            modeGuardBlocked={wanted:t.mode,current:mode() || ''};
            try {console.warn('[GeminiOffice] Strict model guard blocked rollover to prevent silent Flash downgrade: wanted='+t.mode+', current='+(modeGuardBlocked.current || 'unknown'));} catch {}
            return '未匹配目标模型「'+t.mode+'」，已暂停自动发送';
          }
          modeDriftWarning=true;
          try {console.warn('[GeminiOffice] Non-fatal model picker drift: could not restore mode '+t.mode+', continuing rollover.');} catch {}
        }
        return officeReady()?'':'办公工具尚未就绪';
      };
      const claim=async()=>stay() && ws.projectId()===t.project && (!t.mode || userForceCurrentMode || modeDriftWarning || modesMatch(mode(),t.mode)) &&
        await resolveAccount(!!t.journalRollover)===account && !!(await message('claim',{token,account}))?.ok;
      // Avoid hydration race: when rolling over a tool turn and no MCP SuperAssistant is mounted,
      // wait briefly for GeminiOfficeNative.discover() before choosing acceptFn so native auto-enable
      // isn't misrouted to legacy auto-insert.js.
      if (t.tools && !isNativeActive() && !document.querySelector('button[aria-label="MCP Settings - Active"]') &&
          globalThis.GeminiOfficeNative?.discover) {
        await Promise.race([globalThis.GeminiOfficeNative.discover().catch(()=>{}),pause(3000)]);
        if (!fresh()) {await back('输入框已变化');return;}
      }
      const acceptFn=(isNativeActive() || t.journalRollover || globalThis.GeminiOfficeNative?.ownsPage?.()) && globalThis.GeminiOfficeNative?.acceptContinuation
        ? globalThis.GeminiOfficeNative.acceptContinuation
        : ws.acceptContinuation;
      const carryMeta={
        project:t.project,notes:t.notes,journalRollover:!!t.journalRollover,runId:t.runId || '',sourceRoute:source,
        ...(t.prompt_file?{promptFile:t.prompt_file}:{}),
        ...(t.receipt_spill_id?{receiptSpillId:t.receipt_spill_id}:{})
      };
      let result=null;
      for (let guardLoop=0;guardLoop<10;guardLoop++) {
        modeGuardBlocked=null;
        try{result=await underLock(lock=>fresh()&&acceptFn(t.prompt,noteText(t.notes),t.tools,t.receipt,claim,readyForMode,stay,{...carryMeta,composerLock:lock}));}
        catch{await showUncertain(t.notes);return;}
        if (!modeGuardBlocked || result?.ok) break;
        // Strict high-tier model guard engaged: halt auto-submission and present one-click resume banner.
        show('请切换回「'+t.mode+'」后一键续发',t.notes);
        let actionChoice;
        try{actionChoice=await new Promise(resolveChoice=>{
          let done=false;
          const finishChoice=val=>{
            if (done) return;
            done=true;
            window.removeEventListener('popstate',onRouteLeave);
            document.removeEventListener('gemini-office:route',onRouteLeave);
            resolveChoice(val);
          };
          const onRouteLeave=()=>{if (ws.route()!==here) finishChoice('leave');};
          window.addEventListener('popstate',onRouteLeave);
          document.addEventListener('gemini-office:route',onRouteLeave);
          const uiBanner=mountModelGuardBanner({
            wantedMode:t.mode,
            currentMode:modeGuardBlocked.current || mode(),
            onResume:async({desc})=>{
              if (modesMatch(mode(),t.mode) || await selectMode(t.mode,{maxAttempts:1,menuTimeoutMs:900,confirmTimeoutMs:600,guard:stay})) {
                removeModelGuardBanner();
                finishChoice('resume');
                return;
              }
              desc.textContent='当前模型仍为「'+(mode() || '未识别 / 可能为 Flash')+'」，尚未切回「'+t.mode+'」。请先在顶部切换模型后重试，或点击「仍以当前模型继续」。';
            },
            onForce:()=>{
              removeModelGuardBanner();
              finishChoice('force');
            },
            onBack:()=>{
              removeModelGuardBanner();
              finishChoice('back');
            }
          });
          if (!uiBanner) finishChoice('back');
        });}finally{removeModelGuardBanner();}
        if(actionChoice==='leave'||(['resume','force'].includes(actionChoice)&&!stay())){
          await message('abort',{token,account}).catch(()=>{});return;
        }
        if (actionChoice==='resume') {
          continue;
        }
        if (actionChoice==='force') {
          userForceCurrentMode=true;
          continue;
        }
        if (actionChoice==='back') {
          await back('已取消降级发送，返回原对话',false);
          return;
        }
        return;
      }
      removeModelGuardBanner();
      const draftFamily=blankFamilyFor(here);
      const promoted=()=>ws.chatRoute(ws.route())&&blankFamilyFor(ws.route())===draftFamily;
      if(result?.ok&&ws.route()===here){
        await waitForCondition(promoted,{timeoutMs:10000,fallbackPollMs:200,
          guard:()=>!touched&&(ws.route()===here||promoted())&&!['interrupting','paused_user'].includes(native?.phase),
          events:['gemini-office:route',{target:window,type:'popstate'}]});
      }
      const landedRoute=ws.route();
      if (result?.ok && promoted() && await resolveAccount(!!t.journalRollover)===account && ws.route()===landedRoute) {
        if (t.runId && chrome.runtime?.sendMessage) {
          void chrome.runtime.sendMessage({
            type:'gemini-office:native',op:'run_journal',action:'rebind_route',
            run_id:t.runId,previous_route:source,new_route:landedRoute
          }).catch(()=>{});
        }
        if (chrome.runtime?.id && chrome.runtime?.sendMessage) {
          const segTaskId=t.taskId || t.runId || t.notes?.taskId || t.notes?.runId || ('task_'+source.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,48));
          const segTokenCount=Number.isFinite(t.sourceTokenCount)
            ? t.sourceTokenCount
            : (Number.isFinite(t.notes?.sourceTokenCount)?t.notes.sourceTokenCount:(total || 0));
          const segCapsuleId=capId || t.capsule_id || t.notes?.capsuleRef?.capsule_id || t.notes?.capsule_ref?.capsule_id || '';
          void chrome.runtime.sendMessage({
            type:'gemini-office:native',op:'workspace_registry',action:'record_segment',
            task_id:segTaskId,
            run_id:t.runId || capRunId || '',
            chat_route:landedRoute,
            source_route:source,
            project_id:t.project || '',
            token_count:segTokenCount,
            ...(segCapsuleId?{capsule_id:segCapsuleId}:{}),
            ...(t.notes?.goal?{title:clip(compactLine(t.notes.goal),160)}:{})
          }).catch(()=>{});
        }
        await savePrior(account,landedRoute,t.notes);
        await message('finish',{token,account,delivered:true});sessionStorage.removeItem(earlyKey(source));clearMark();show('已压缩对话',t.notes);
      } else if (result?.dispatched===false) await back(result.reason,true);
      else await showUncertain(t.notes);
    } finally {for (const type of editEvents) window.removeEventListener(type,editing,true);}
  }
  async function settings(update) {
    // Merge under the same origin lock when two open panels edit different switches.
    const save=async()=>{
      const saved=await chrome.storage.local.get(key);
      const merged={...saved[key],...update};
      if (update && Object.hasOwn(update,'limit')) {
        if (levels.includes(update.limit)) {
          merged.explicitLimit=true;
        } else if (update.limit===null || update.limit==='auto') {
          delete merged.limit;
          merged.explicitLimit=false;
        }
      }
      const value=readOptions(merged);
      await chrome.storage.local.set({[key]:value});
      userOptions=value;measure();notify();
    };
    return navigator.locks.request(key,save);
  }
  chrome.storage.local.get(key).then(v=>{
    const raw=v[key];
    userOptions=readOptions(raw);
    if (raw && raw.explicitLimit!==true && legacyDefaultLimits.has(raw.limit) && chrome.storage?.local?.set) {
      void chrome.storage.local.set({[key]:userOptions}).catch(()=>{});
    }
    optionsLoaded=true;measure();notify();
  }).catch(()=>{});
  chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local' && changes[key]) {userOptions=readOptions(changes[key].newValue);measure();notify();}});
  async function wasDelivered(path) {
    const token=sessionStorage.getItem('go-carry-token:'+path);
    const account=(await ws.history?.identity?.()) || (await resolveAccount(true));
    if (!token || !account) return false;
    const receipt=await message('delivered',{source:path,token,account});
    if (receipt?.ok) sessionStorage.removeItem('go-carry-token:'+path);
    return !!receipt?.ok;
  }
  ws.context={observe,invalidate,eligible,transfer,transferJournal,wasDelivered,settings,planEarly,retryMemo,preCompact,preCompactStatus,commitPreCompact,finishPreCompactFallback,evaluateRolloverSchedule,coverage,levels,onChange:fn=>listeners.add(fn),
    get state(){
      const detectedModel=mode();
      const calibratedLimit=resolveContextLimitForModel(detectedModel,{native:isNativeActive()});
      const limit=currentLimit();
      const ratio=limit>0?(total/limit):0;
      const useAbsCost=!hasExplicitLimit && limit>=ABSOLUTE_COST_TIER_MIN_LIMIT;
      const proactiveRollover=userOptions.auto && limit>0 && total>0 && (useAbsCost?(total>=ABS_HOT_SOFT_TOKENS):(ratio>=PROACTIVE_ROLLOVER_RATIO));
      return {...userOptions,limit,calibratedLimit,model:detectedModel,explicitLimit:hasExplicitLimit,total,thoughtTokensGenerated,ratio,turns:highest.size,files:hasFiles,early,preCompact:preCompactDue(),proactiveRollover,canRetry:canRetry()};
    },
    notes,noteText,buildHandleTable,estimate,estimateThoughtTokens,estimateRawThoughtTokens,estimateImageTokens,measureStepForVirt,cachedEvidence,compactPlan,consolidateModel,boundNotesPayload,buildLocalMemoContext,trimEvidenceEntries,resolveAccount,
    resolveContextLimitForModel,MODEL_TIER_LIMITS,legacyDefaultLimits,
    modeButton,mode,selectMode,selectModeLabels,listWebModels,modesMatch,isProtectedHighTierMode,prepareTieredCarryPayload,
    accountPrefixFor,blankFamilyFor,restoreTokenMeter,flushTokenMeter:()=>persistTokenMeter(true),tokenLedgerSnapshot,hydrateTokenLedger,
    saveDiskCapsule,loadDiskCapsule,makeCapsulePointer,buildInlineCompactFallback,hydratePointerCapsule,annotateRuntimeLiveness,
    DISK_CAPSULE_RETRY_TIMEOUTS,THOUGHT_TOKEN_WEIGHT,MAX_NOTE_CHARS,MAX_L1_CHARS,MAX_HANDLE_TABLE_CHARS,
    MAX_GOAL_CHARS,MAX_PINNED_SPILLS,CODING_CAPSULE_MAX_BYTES,SUMMARY_MAX_BYTES,
    PROACTIVE_ROLLOVER_RATIO,ROLLOVER_LOW_RATIO_ROUNDS,ROLLOVER_MID_RATIO_ROUNDS,ROLLOVER_BASE_ROUNDS,
    IDLE_OPPORTUNITY_GAP_SEC,IDLE_OPPORTUNITY_MIN_RATIO,IDLE_OPPORTUNITY_MULTISTEP_RATIO,
    DEAD_WEIGHT_ELASTIC_MIN_RATIO,DEAD_WEIGHT_ELASTIC_MAX_RATIO,isMultiStepTaskPrompt,isShortFollowUpPrompt,
    ABSOLUTE_COST_TIER_MIN_LIMIT,ABS_ROLLOVER_LOW_TOKENS,ABS_ROLLOVER_MID_TOKENS,
    ABS_ROLLOVER_LOW_ROUNDS,ABS_ROLLOVER_MID_ROUNDS,ABS_ROLLOVER_HIGH_ROUNDS,
    ABS_HOT_SOFT_TOKENS,ABS_DEAD_WEIGHT_MIN_TOKENS,ABS_DEAD_WEIGHT_MAX_TOKENS,
    ABS_HARD_GUARD_TOKENS,ABS_IDLE_OPPORTUNITY_MIN_TOKENS,ABS_PRECOMPACT_TOKENS,
    MAX_INLINE_PROMPT_CHARS,MAX_INLINE_RECEIPT_CHARS,
    sanitizeGrant,sanitizeWorkingMemory,sanitizeCodingCapsule,sanitizeReadFiles,sanitizeCapsuleIndex,waitForCondition,
    collectOverrides,collectOpenErrors,readbackDigest,hydrateEvidenceIdb,pruneEvidenceIdb,ensureEvidenceHydrated,isEvidenceHydrated,responseMarkdownBlocks};
  if (arrival) void resume().catch(()=>show('接续状态待核对')).finally(()=>{resuming=false;});
  window.addEventListener('pageshow',e=>{if(e.persisted){pending=null;quietUntil=Date.now()+10000;show('');}});
})();
