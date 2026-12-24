// Presentation only. Completed tool calls stay in Gemini's DOM so the MCP
// adapter can continue observing them. Each group starts at a human request.
(() => {
  'use strict';
  const ws=globalThis.GeminiOfficeWorkspace;
  const _dom=globalThis.GeminiOfficeDOM || ws?.dom || {};
  const domSel=(k,fb)=>(typeof _dom[k]==='string' && _dom[k]) ? _dom[k] : fb;
  const DOM={
    ownUi:domSel('ownUi','[data-go-ui]'),
    conversationRow:domSel('conversationRow','.conversation-container'),
    chatWindow:domSel('chatWindow','chat-window'),
    chatHistory:domSel('chatHistory','infinite-scroller.chat-history,.chat-history'),
    sidenavLayout:domSel('sidenavLayout','bard-sidenav-container > bard-sidenav, bard-sidenav'),
    composer:domSel('composer','input-area-v2,.input-area'),
    inputArea:domSel('inputArea','input-area-v2'),
    inputAreaClass:domSel('inputAreaClass','input-area'),
    editorExclude:domSel('editorExclude','.ql-editor,rich-textarea,[contenteditable="true"]'),
    userQuery:domSel('userQuery','user-query'),
    queryTextAny:domSel('queryTextAny','.query-text,[data-test-id="query-text"]'),
    queryTextLine:domSel('queryTextLine','.query-text-line'),
    queryContent:domSel('queryContent','.query-content'),
    systemMessageContent:domSel('systemMessageContent','.system-message-content'),
    modelResponse:domSel('modelResponse','model-response'),
    messageContent:domSel('messageContent','message-content'),
    markdown:domSel('markdown','.markdown'),
    responseMarkdown:domSel('responseMarkdown','message-content .markdown'),
    thoughts:domSel('thoughts','model-thoughts,thoughts-panel,thinking-panel,thinking-overlay,.thoughts-container,[data-test-id="model-thoughts"]'),
    stopButton:domSel('stopButton','button[aria-label="Stop response" i],button[aria-label="Stop generating" i],button[aria-label*="Stop generating" i],button[aria-label*="Stop response" i],button[aria-label="停止回答"],button[aria-label="停止生成"],button[aria-label="停止回复"],button[aria-label="停止响应"],button[aria-label*="停止回答"],button[aria-label*="停止生成"],button[aria-label*="停止响应"],button.send-button.stop'),
    attachmentChip:domSel('attachmentChip','.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container:has(img,video,canvas,a,button,[role="button"],[aria-label],[title])'),
    attachmentRaw:domSel('attachmentRaw','.file-preview-chip,user-query-file-preview,gem-media-attachment,.file-preview-container'),
    attachmentContainer:domSel('attachmentContainer','.file-preview-container'),
    attachmentMediaLeaf:domSel('attachmentMediaLeaf','gem-media-attachment,.file-preview-chip'),
    attachmentCarousel:domSel('attachmentCarousel','.file-preview-container,user-query-file-carousel'),
    attachmentHost:domSel('attachmentHost','user-query-file-preview,gem-media-attachment,.file-preview-chip,.file-preview-container,user-query-file-carousel'),
    userQueryFilePreview:domSel('userQueryFilePreview','user-query-file-preview'),
    postedPreviewImg:domSel('postedPreviewImg','img.preview-image,img[data-test-id*="image" i],img[alt*="上传"],img[alt*="pload"],img[class*="image"]')
  };
  const own=DOM.ownUi;
  const viewUiRoot='.go-turn-controls,.go-original-prompt,.go-turn-rail,.go-turn-floating,.go-virt-shell,#gemini-office-workspace,#gemini-office-mode-dock,#gemini-office-compacted,#gemini-office-model-guard,.go-inline-image,.go-inline-image-error,.go-file-chip,.go-lightbox,#gemini-office-image-status';
  const rowSelector=DOM.conversationRow;
  const userQuerySelector=DOM.userQuery;
  const modelResponseSelector=DOM.modelResponse;
  const modelResponseTag=modelResponseSelector.toUpperCase();
  const userQueryTag=/^[a-z][a-z0-9-]*$/i.test(userQuerySelector)?userQuerySelector:'div';
  const nativeThought=DOM.thoughts;
  const queryMediaPreviewSelector=DOM.userQueryFilePreview+','+DOM.attachmentMediaLeaf+','+DOM.attachmentContainer+' img,'+DOM.attachmentContainer+' button,'+DOM.attachmentContainer+' [aria-label],'+DOM.attachmentContainer+' [title]';
  const queryCopyStripSelector='button,[role="button"],'+own+',.screen-reader-user-query-label,'+DOM.attachmentRaw;
  const queryOrViewUiSelector=userQuerySelector+','+viewUiRoot;
  const queryOrMarkdownSelector=userQuerySelector+','+DOM.markdown;
  const responseMdOrThoughtSelector=DOM.responseMarkdown+','+nativeThought;
  const rowOrBubbleAddedSelector=rowSelector+','+userQuerySelector+','+modelResponseSelector+',body,#mcp-sidebar-shadow-host';
  const observeMountSelector=DOM.chatWindow+',main,'+DOM.composer;
  const msgOrMdSelector=DOM.messageContent+','+DOM.markdown;
  const userQueryResultSelector=userQuerySelector+' .function-result-container';
  const protectedSelector='[role="alert"],[role="alertdialog"],[data-needs-input="true"],[data-go-window-wait],#go-native-alert';
  const excludedMarkdownAncestors=nativeThought+',blockquote,details,[data-example],[data-go-card]';
  const callJsonlPattern=/"type"\s*:\s*"function_call_(?:start|end)"/i;
  const callFieldPattern=/"(?:call_id|turn|name)"\s*:\s*/i;
  const singleLineCallTurnPattern=/"turn"\s*:\s*"[0-9a-f-]{6,36}"/i;
  const singleLineCallToolPattern=/"(?:tool|name)"\s*:\s*"[a-z][a-z0-9-]*(?:\.|_)[A-Za-z_][\w.-]*"/i;
  const shorthandToolPattern=/"(?:tool|name)"\s*:\s*"(?:office|windows|desktop-commander)(?:\.|_)[A-Za-z_][\w.-]*"/i;
  const shorthandArgsPattern=/"(?:args|arguments|parameters)"\s*:/i;
  const EARLY_STAR_PREFIXES=['begin patch','write file','run python'];
  function isEarlyStarHeaderPrefix(s) {
    const m=String(s || '').match(/^\s*\*{1,3}(?:\s*([^\r\n:]*))?(?::.*)?$/);
    if (!m) return false;
    const head=(m[1] || '').trim().toLowerCase().replace(/\s+/g,' ');
    if (!head) return true;
    return EARLY_STAR_PREFIXES.some(p=>p.startsWith(head) || head.startsWith(p));
  }
  const partialReadyMarkerPattern=/^\s*【本(?:轮(?:工(?:具(?:已(?:就(?:绪】?)?)?)?)?)?)?[。.!！]?\s*$/;
  const TOOL_JSON_KEYS=['type','turn','call_id','id','tool','name','args','arguments','parameters'];
  const TOOL_TYPE_VALUES=['function_call_start','function_call_end','function_call','tool_call'];
  const nativeReceiptHead=/^\s*本地回执\s+[0-9a-f-]{6,36}-\d+\b/i;
  const nativeReceiptTail=/本地回执\s+[0-9a-f-]{6,36}-\d+\s*$/i;
  const nativeRepairLead=/^(?:上一轮已成功读取原文|已回读原任务的交付物|当前任务计划仍有|系统纠正：|操作已派发|目前只有只读观察|成品(?:末行的|已写)|当前还没有成品执行回执|目前仅收到工具说明|上一条答复只写了简写工具格式|本机连接状态更新：当前会话的本机工具通道已在线|上一条回复似乎在流式传输中断开|上一条工具调用中的本轮标识|上一条工具调用 JSON 格式不完整|上一条 \*\*\* (?:Write File|Run Python|Begin Patch))/;
  const inlineSafetyMarkerPattern=/(?:^|\n)\s*(?:(?:很?抱歉|对不起|sorry|i['’]m sorry)[，,。.!\s]*)?(?:(?:我(?:目前|仍然?)?(?:无法|不能|没法|没办法)(?:提供[^。！？\n]{0,24}(?:帮助|协助)|帮(?:助|忙)?[^。！？\n]{0,24}|协助[^。！？\n]{0,24})|(?:作为|身为)(?:一个|一名)?(?:语言模型|AI(?:助手)?|人工智能(?:助手)?)|我只是(?:一个|一名)?(?:语言模型|AI(?:助手)?|人工智能(?:助手)?)|i(?:'m|’m|\s+am)?\s+(?:just\s+)?an?\s+(?:ai|language model)|as\s+an?\s+(?:ai|language model)|i\s+(?:can(?:not|'t|’t)|am\s+unable\s+to)\s+(?:help|assist|provide\s+(?:help|assistance)))[^【\n]{0,120})【(?:答复|请确认)】/iu;
  const thinkingHeaderPattern=/^(?:思考(?:过程|路径|步骤)?|推理过程|分析过程|Thinking(?: process)?|Reasoning|Chain of thought)\s*[:：]/i;
  const overrides=new Map(), buttons=new WeakMap(), queryCache=new WeakMap(), responseCache=new WeakMap();
  const hidden=new Set(), chainHidden=new Set(), trackedDots=new Map(), rowOwners=new WeakMap();
  const changedGroups=new Set();
  // Wave 6B: Height-conserving offscreen DOM virtualization (ZERO innerHTML; preserves anchors & cached token metrics).
  const VIRT_MIN_ROWS=18;
  const VIRT_KEEP_TAIL_ROWS=6;
  const VIRT_OFFSCREEN_SCREENS=6;
  const VIRT_OBSERVER_MARGIN_PX=1800;
  const VIRT_RESTORE_COOLDOWN_MS=1500;
  const VIRT_SCROLL_DEBOUNCE_MS=180;
  const VIRT_ATTRS=['data-go-virt','data-go-virt-height','data-go-virt-chars','data-go-virt-tokens','data-go-virt-thought-tokens','data-go-virt-files','data-go-virt-img-count','data-go-virt-file-count','data-go-virt-img-tokens','data-go-virt-anchor'];
  const virtualizedRows=new Map();
  const virtRestoreCooldown=new WeakMap();
  let virtScrollTimer=0, virtTotalVirtualized=0, virtTotalRestored=0;
  let viewObserver=null;
  let responseGroups=new WeakMap(),fullRender=false,latestRow,activeKey='',syncingRoute=false;
  let paintedBusyRow=null;
  let renderCount=0,flushCount=0,lastRightProp='',lastFloatStyleKey='';
  function syncFoldAttr() {
    const root=document.documentElement;
    if (!root) return;
    const st=ws.settings();
    const next=st.fold?'1':'0';
    const nextFlow=st.ideFlow!==false?'1':'0';
    if (root.dataset.goFold!==next) root.dataset.goFold=next;
    if (root.dataset.goIdeFlow!==nextFlow) root.dataset.goIdeFlow=nextFlow;
  }
  function syncViewLiveAttr(live) {
    const root=document.documentElement;
    if (!root) return;
    const next=live?'1':'0';
    if (root.dataset.goViewLive!==next) root.dataset.goViewLive=next;
  }
  syncFoldAttr();
  const generating=()=>!!document.querySelector(DOM.stopButton);
  function hasInFlightCard(response) {
    if (!response) return false;
    if (response.querySelector('.function-block.exec-running,.function-loading')) return true;
    for (const sum of response.querySelectorAll('details[data-go-card]:not([data-go-preview="1"]) > summary')) {
      const st=sum.parentElement?.dataset?.goStepState;
      if (st==='done' || st==='error') continue;
      if (st==='running' || st==='waiting') return true;
      const txt=contentText(sum);
      if (/执行中|运行中|等待|正在|核对中|处理中|进行中|queued|running|waiting|pending/i.test(txt) &&
          !/已完成|已停止|已取消|已失败|失败|错误|中断|超时|完成$/i.test(txt)) return true;
    }
    return false;
  }
  function isNativeLiveRun() {
    const rootLive=document.documentElement?.dataset?.goNativeLive;
    if (rootLive==='1') return true;
    const native=globalThis.GeminiOfficeNative;
    if (!native?.active?.()) return false;
    const rawPhase=typeof native.phase==='function'?native.phase():native.phase;
    const phase=String(rawPhase || '');
    if (!phase || phase==='idle' || phase==='settled' || phase==='stopped' || phase==='error' ||
        phase==='completed' || phase==='answered' || phase==='waiting_user' || phase==='partial' || phase==='failed') return false;
    const rawStatus=typeof native.statusText==='function'?native.statusText():native.statusText;
    const st=String(rawStatus || '');
    if (/已停止|已取消|已中断/.test(st)) return false;
    return ['responses','submitting','inserting','waiting','waiting_external','cooldown'].includes(phase);
  }
  function responseMarkdown(response,allowFallback=false) {
    if (!response) return null;
    const lists=allowFallback
      ? [response.querySelectorAll(DOM.responseMarkdown),response.querySelectorAll(DOM.messageContent),response.querySelectorAll(DOM.markdown)]
      : [response.querySelectorAll(DOM.responseMarkdown)];
    for (const list of lists) {
      for (const el of list) {
        if (el.closest(modelResponseSelector)===response && !el.closest(excludedMarkdownAncestors)) return el;
      }
    }
    return null;
  }
  let rail,points,older,navStatus,floating=null,floatingGroup=null,lastPath='',scheduled=false,renderFrame,scrolling=false,groups=[];
  let observedSidebar=null,observedSidenav=null,observedScroller=null;
  let loadingHistory=false,historyGeneration=0,atOldest=false;
  const frame=fn=>requestAnimationFrame(fn);
  const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
  function ui(tag,cl) {
    const el=document.createElement(tag);
    el.dataset.goUi=''; el.className=cl;
    return el;
  }
  function contentText(el) {return el?.textContent?.trim() || '';}
  function promptText(q) {
    const system=q.querySelector(DOM.systemMessageContent);
    if (system) {
      let value=contentText(system).split(/\s*---\s*\[SuperAssistant tools\b/i)[0];
      // SuperAssistant flattens the screen-reader preview and real prompt into
      // one string. Remove the preview only when a repeated prefix proves it.
      const label=value.match(/^(?:你说|You said)\s+/i);
      if (label) {
        value=value.slice(label[0].length);
        const head=value.slice(0,Math.min(20,value.indexOf('  ')<0?20:value.indexOf('  '))).trim();
        const second=head ? value.indexOf(head,head.length) : -1;
        if (second>0 && /\s{2,}$/.test(value.slice(0,second))) value=value.slice(second);
      }
      return globalThis.GeminiOfficeProtocol?.parseTurn1Frame?.(value)?value:ws.original(value);
    }
    const lines=q.querySelectorAll(DOM.queryTextLine);
    if (lines.length) {
      const full=[...lines].map(el=>el.textContent || '').join('\n');
      if(globalThis.GeminiOfficeProtocol?.parseTurn1Frame?.(full))return full;
      return [...lines].map(contentText).join('\n').trim();
    }
    const direct=contentText(q.querySelector(DOM.queryTextAny));
    if (direct) return direct;
    const content=q.querySelector(DOM.queryContent);
    if (!content || content.querySelector('.function-result-container')) return '';
    const copy=content.cloneNode(true);
    for (const el of copy.querySelectorAll(queryCopyStripSelector)) el.remove();
    return contentText(copy);
  }
  function isProtected(el) {
    if (!el || el.nodeType!==1) return false;
    if (el.matches(protectedSelector) || el.querySelector(protectedSelector)) return true;
    const foldableUi='details[data-go-card],.go-turn-controls,.go-turn-controls *,.go-original-prompt,.go-file-chip,.go-file-chip *,.go-inline-image,.go-inline-image *,.go-inline-image-error,.go-inline-image-error *';
    if (el.hasAttribute('data-go-ui') && !el.matches(foldableUi)) return true;
    return !!el.querySelector('[data-go-ui]:not(details[data-go-card]):not(.go-turn-controls):not(.go-turn-controls *):not(.go-original-prompt):not(.go-file-chip):not(.go-file-chip *):not(.go-inline-image):not(.go-inline-image *):not(.go-inline-image-error):not(.go-inline-image-error *)');
  }
  const v2PacketLeadPattern=/^\s*(?:`+)?\*\*\*[ \t]*(?:Begin Patch\b|Write File[ \t]*[:：]|Run Python(?:\b|[ \t]*[:：]))/i;
  const v2EndLinePattern=/^\s*(?:`+)?\*\*\*[ \t]*End (?:File|Python|Patch)(?:[ \t]*\*+)?(?:[ \t]*[(（][^()（）\r\n]{1,120}[)）])?(?:[ \t]*[:：.])?(?:`+)?(?:[ \t]*【本轮工具已就绪】[。.!！]*)?[ \t]*$/i;
  const v2TurnHintPattern=/(?:\*{1,2}|`)?\bturn\b(?:\*{1,2}|`)?\s*[:=：\s](?:\*{1,2}|`)?\s*(?:\*{1,2}|`)?[-\w]+/i;
  function isApplyPatchText(s) {
    if (!s) return false;
    if (/\*\*\* Begin Patch\b/.test(s) && (/\*\*\* End Patch\b/.test(s) || /\*\*\* (?:Update|Add|Delete) File:/.test(s) || /^turn\s*[:=]/im.test(s))) return true;
    if (/^[ \t]*(?:`+)?\*\*\*[ \t]*(?:Write File[ \t]*[:：]|Run Python(?:\b|[ \t]*[:：]))/im.test(s) && v2TurnHintPattern.test(s)) return true;
    return false;
  }
  function isToolCallJsonlText(s) {
    if (!s) return false;
    if (globalThis.GeminiOfficeProtocol?.isToolCallText?.(s)) return true;
    if (isApplyPatchText(s)) return true;
    if (callJsonlPattern.test(s) && (callFieldPattern.test(s) || /"type"\s*:\s*"function_call_end"/i.test(s))) return true;
    if (singleLineCallTurnPattern.test(s) && singleLineCallToolPattern.test(s)) return true;
    if (/^\s*(?:\[\s*)?\{/.test(s) && shorthandToolPattern.test(s) && (shorthandArgsPattern.test(s) || /"tool"\s*:/.test(s))) return true;
    return false;
  }
  function readPrefixText(root,maxChars=256) {
    if (!root) return '';
    let out='';
    try {
      const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
      for (let node=walker.nextNode();node;node=walker.nextNode()) {
        const val=node.nodeValue;
        if (!val) continue;
        if (!out) {
          const trimmed=val.trimStart();
          if (!trimmed) continue;
          out=trimmed.length>maxChars?trimmed.slice(0,maxChars):trimmed;
        } else {
          const remain=maxChars-out.length;
          if (remain<=0) break;
          out+=val.length>remain?val.slice(0,remain):val;
        }
        if (out.length>=maxChars) break;
      }
      return out.trim();
    } catch {
      return String(root.textContent || '').trimStart().slice(0,maxChars).trim();
    }
  }
  function codeHostPrefix(host,maxChars=256) {
    if (!host) return '';
    if (host.tagName!=='CODE-BLOCK') return readPrefixText(host.querySelector('code') || host,maxChars);
    const inner=host.querySelector('pre code') || host.querySelector('code') || host.querySelector('pre');
    if (inner) return readPrefixText(inner,maxChars);
    if (host.querySelector('.code-block-decoration,button,[role="button"]')) return '';
    const txt=readPrefixText(host,maxChars);
    if (/^(?:json|jsonl|text|plaintext|patch|diff|code|代码|复制代码|copy code)$/i.test(txt)) return '';
    return txt;
  }
  function hasAlertDescendant(el) {
    return !!(el && el.nodeType===1 && (el.matches(protectedSelector) || el.querySelector(protectedSelector)));
  }
  function codeHostText(host) {
    if (!host) return '';
    if (host.tagName!=='CODE-BLOCK') return contentText(host.querySelector('code') || host);
    const inner=host.querySelector('pre code') || host.querySelector('code') || host.querySelector('pre');
    if (inner) return contentText(inner);
    if (host.querySelector('.code-block-decoration,button,[role="button"]')) return '';
    const txt=contentText(host);
    if (/^(?:json|jsonl|text|plaintext|patch|diff|code|代码|复制代码|copy code)$/i.test(txt)) return '';
    return txt;
  }
  const answerCodeFrames='code-block,.code-block,.code-block-container,.code-container,[data-code-block="true"],pre';
  const processContent=nativeThought+',details[data-go-card],.function-block,.function-results-panel,[data-call-id],[data-go-checkpoint]';
  const outsideAnswer=processContent+',blockquote,details,[data-example],'+own+','+userQuerySelector+',[contenteditable="true"],button,script,style,'+protectedSelector;
  const codeDecoration='.code-block-decoration,.code-block-decoration-container,[role="toolbar"],button,[role="button"]';
  const answerHeading=/^(?:【(?:答复|请确认)】|(?:最终(?:答复|答案|回答)|Final (?:answer|response))\s*(?:[:：]|$))/i;
  const executionLanguage='[data-language="tool_code" i],[data-language="tool_output" i],.language-tool_code,.language-tool_output';
  function answerCodeKind(host,example) {
    if (isProtected(host) || [...host.querySelectorAll('img,svg,math,canvas,video,iframe,textarea,[contenteditable="true"]')].some(el=>!el.closest(codeDecoration))) return '';
    const process=!!host.querySelector(processContent);
    const payload=host.matches('pre')?host:host.querySelector('pre,code');
    let body=payload || host;
    if (process || body.querySelector(codeDecoration)) {
      body=host.cloneNode(true);
      for(const decoration of body.querySelectorAll(codeDecoration+','+processContent)) decoration.remove();
    }
    // Retain the payload when Gemini splits it into highlighted spans or plain text below a toolbar.
    const raw=body.textContent.replace(/[\u200b\ufeff]/g,'').trim();
    if (!raw || (!payload || process) && /^(?:jsonl?|text|plaintext|patch|diff|code|代码|复制代码|copy code)$/i.test(raw)) return process?'process':'empty';
    if (example || process) return '';
    const packet=(/^\s*(?:\[\s*)?\{/.test(raw) || v2PacketLeadPattern.test(raw)) && isToolCallJsonlText(raw);
    const receipt=/^<(function_result|function_calls)\b[^>]*>[\s\S]*<\/\1>\s*$/i.test(raw) || nativeReceiptHead.test(raw) && nativeReceiptTail.test(raw);
    return packet || receipt || host.matches(executionLanguage) || host.querySelector(executionLanguage) ? 'internal' : '';
  }
  function syncAnswerCode(response,info,finalStep,live) {
    const phase=finalStep?(live?'streaming':'answer'):'process';
    if (info.codePhase===phase) return;
    info.codePhase=phase;
    const scope=response.closest(rowSelector) || response;
    if (!scope.querySelector(answerCodeFrames+',[data-go-answer-code]')) return;
    const marks=new Map(), pending=[], preface=new Set(info.parts);
    let prose=false,explicit=false,submitted=false,lastProse='';
    function walk(parent,inAnswer) {
      for(let node=parent.firstChild;node;node=node.nextSibling) {
        if(node.nodeType===3 && inAnswer) {
          const text=node.nodeValue.trim();
          if(!text)continue;
          if(text.startsWith('【本轮工具已就绪】')){submitted=true;continue;}
          prose=true;explicit||=answerHeading.test(text);
          lastProse=(lastProse+' '+text.slice(-140)).slice(-160);
        } else if(node.nodeType===1 && inAnswer && node.matches('img,figure.go-inline-image')) {
          prose=true;
        } else if(node.nodeType===1 && !preface.has(node) && !node.matches(outsideAnswer+','+rowSelector) &&
                  (node.tagName!==modelResponseTag || node===response)) {
          if(node.matches(answerCodeFrames)) {
            if(prose && (explicit || !live)) {
              const example=/示例|例如|举例|\b(?:example|illustration)\b/i.test(lastProse);
              const kind=answerCodeKind(node,example);
              if(kind)pending.push({node,kind,explicit});
            }
            lastProse='';
          } else {
            walk(node,inAnswer || node.matches(msgOrMdSelector));
          }
        }
      }
    }
    if(finalStep) {
      walk(scope,false);
      const toolTurn=submitted || [...response.querySelectorAll('details[data-go-card],.function-block,.function-results-panel')].some(el=>!el.closest(nativeThought));
      for(const {node,kind,explicit:afterHeading} of pending){
        if(explicit && !afterHeading)continue;
        if(kind==='process')marks.set(node,'process');
        else if(afterHeading || !toolTurn || kind==='empty' && !submitted)marks.set(node,'hidden');
      }
    }
    for(const old of scope.querySelectorAll('[data-go-answer-code]')){
      if(!marks.has(old))old.removeAttribute('data-go-answer-code');
    }
    for(const [el,kind] of marks)if(el.dataset.goAnswerCode!==kind)el.dataset.goAnswerCode=kind;
    delete info.published;
  }
  function isToolKeyPrefix(partial) {
    const lower=partial.toLowerCase();
    return TOOL_JSON_KEYS.some(k=>k.startsWith(lower));
  }
  function shouldHideStreamingCode(txt,isLive) {
    const trimmed=String(txt || '').trimStart();
    if (!trimmed) return !!isLive;
    if (isToolCallJsonlText(trimmed)) return true;
    if (!isLive) return false;
    const first=trimmed[0];
    // Guardrail #15(b): As soon as 1 non-whitespace char is neither '{', '*' nor '[', reveal immediately.
    if (first!=='{' && first!=='*' && first!=='[') return false;
    if (first==='*') return isEarlyStarHeaderPrefix(trimmed) || trimmed.startsWith('*** Begin Patch') || /^\*\*\*[ \t]*(?:Write File[ \t]*[:：]|Run Python\b)/i.test(trimmed);
    if (first==='[') {
      const after=trimmed.slice(1).trimStart();
      if (!after) return true;
      if (after[0]!=='{') return false;
      return shouldHideStreamingCode(after,true);
    }
    if (/^\{\s*$/.test(trimmed)) return true;
    const partialKey=trimmed.match(/^\{\s*"([a-z_]*)$/i);
    if (partialKey) return isToolKeyPrefix(partialKey[1]);
    const keyOnly=trimmed.match(/^\{\s*"([^"]+)"\s*:?\s*$/);
    if (keyOnly) return TOOL_JSON_KEYS.includes(keyOnly[1].toLowerCase());
    const keyVal=trimmed.match(/^\{\s*"([^"]+)"\s*:\s*([\s\S]*)$/);
    if (!keyVal) return false;
    const key=keyVal[1].toLowerCase(), rest=keyVal[2].trimStart();
    if (!TOOL_JSON_KEYS.includes(key)) return false;
    if (key==='type') {
      if (!rest || rest==='"') return true;
      const partialStr=rest.match(/^"([^"]*)$/);
      if (partialStr) {
        const v=partialStr[1].toLowerCase();
        return TOOL_TYPE_VALUES.some(t=>t.startsWith(v));
      }
      const closedStr=rest.match(/^"([^"]+)"/);
      if (closedStr) return TOOL_TYPE_VALUES.includes(closedStr[1].toLowerCase());
      return false;
    }
    if (key==='turn') {
      if (!rest || rest==='"') return true;
      const partialStr=rest.match(/^"([^"]*)$/);
      if (partialStr) return /^[0-9a-f-]{0,36}$/i.test(partialStr[1]);
      const closedStr=rest.match(/^"([^"]+)"/);
      if (closedStr) return /^[0-9a-f-]{6,36}$/i.test(closedStr[1]);
      return false;
    }
    if (key==='tool' || key==='name') {
      if (!rest || rest==='"') return true;
      const partialStr=rest.match(/^"([^"]*)$/);
      if (partialStr) return !partialStr[1] || /^[a-z][a-z0-9._-]*$/i.test(partialStr[1]);
      const closedStr=rest.match(/^"([^"]+)"/);
      if (closedStr) return /^[a-z][a-z0-9-]*(?:\.|_)[A-Za-z_][\w.-]*$/i.test(closedStr[1]);
      return false;
    }
    if (/"(?:type|turn|tool|name|call_id|args|arguments|parameters)"\s*:/i.test(rest)) return true;
    const nextPair=rest.match(/,\s*"([^"]+)"\s*:/);
    if (nextPair && !TOOL_JSON_KEYS.includes(nextPair[1].toLowerCase())) return false;
    return trimmed.length<=220;
  }
  function isExampleBlock(el) {
    const txt=contentText(el);
    if (/"turn"\s*:\s*"(?:[0-9a-f]{6,8}|[0-9a-f-]{16,})"/i.test(txt)) return false;
    const prev=el.closest('code-block')?.previousElementSibling ?? el.previousElementSibling;
    return !!prev && /示例|例如|举例|example|illustration/i.test(contentText(prev).slice(-120));
  }
  function isReadyMarkerEl(el,isLive=false) {
    if (!el || el.nodeType!==1 || !el.matches('p,div,li') || el.closest('pre,code-block,[data-go-answer-code]') || isProtected(el)) return false;
    const txt=contentText(el);
    if (txt.replace(/[。.!！]$/,'')==='【本轮工具已就绪】') return true;
    return !!isLive && partialReadyMarkerPattern.test(txt);
  }
  function isBareJsonlBlock(el,isLive=false) {
    if (!el || el.nodeType!==1 || !el.matches('p,div,li') || el.closest('pre,code-block,blockquote,details,[data-example],[data-go-answer-code]') || isProtected(el) || isExampleBlock(el)) return false;
    if ((el.tagName==='DIV' || el.tagName==='LI') && el.querySelector('pre,code-block,p,div,li')) return false;
    const raw=contentText(el);
    if (!raw) return false;
    if ((/^\s*(?:\[\s*)?\{/.test(raw) || raw.includes('*** Begin Patch') || v2PacketLeadPattern.test(raw)) && isToolCallJsonlText(raw)) return true;
    if (v2EndLinePattern.test(raw)) return true;
    if (/^\s*(?:`+)?\*\*\*[ \t]*(?:Write File[ \t]*[:：]\s*\S|Run Python(?:\s*$|\s*[:：(（]))/i.test(raw)) {
      const sibTurn=sib=>!!sib && v2TurnHintPattern.test(contentText(sib));
      if (sibTurn(el.nextElementSibling) || sibTurn(el.previousElementSibling)) return true;
    }
    if (isLive && (/^\s*(?:\[\s*)?\{/.test(raw) || raw.startsWith('*'))) return shouldHideStreamingCode(raw,true);
    return false;
  }
  const previousToolContexts=new WeakMap();
  function prevToolContext(prev) {
    const ids=new Set();
    let hasCalls=false;
    const resp=prev?.querySelector(modelResponseSelector);
    if (!resp) return {ids,hasCalls};
    const cached=previousToolContexts.get(resp);
    if(cached)return cached;
    for (const el of resp.querySelectorAll('[data-call-id]')) {
      if (el.dataset.callId) ids.add(el.dataset.callId);
      hasCalls=true;
    }
    for (const el of resp.querySelectorAll('details[data-go-card]')) {
      if (el.dataset.goCard) ids.add(el.dataset.goCard);
      hasCalls=true;
    }
    if (resp.querySelector('.function-block,.function-results-panel')) hasCalls=true;
    const md=responseMarkdown(resp,true);
    if (md) {
      for (const pre of md.querySelectorAll('pre')) {
        if (pre.closest(nativeThought) || pre.closest('blockquote,details,[data-example],[data-go-answer-code]')) continue;
        const host=pre.closest('code-block') || pre;
        if (isExampleBlock(host)) continue;
        const txt=contentText(pre.querySelector('code') || pre);
        if (isToolCallJsonlText(txt)) {
          hasCalls=true;
          for (const m of txt.matchAll(/"(?:call_id|id)"\s*:\s*"?([^",\s}]+)"?/gi)) ids.add(m[1]);
        }
      }
      for (const el of md.querySelectorAll('p,div,li')) {
        if (isBareJsonlBlock(el,false)) {
          hasCalls=true;
          for (const m of contentText(el).matchAll(/"(?:call_id|id)"\s*:\s*"?([^",\s}]+)"?/gi)) ids.add(m[1]);
        }
      }
    }
    const result={ids,hasCalls};
    previousToolContexts.set(resp,result);
    return result;
  }
  function collectLiveToolTargets(response,asks,isLiveExecution=true,ideFlow=false) {
    const live=new Set();
    let hasActiveCall=false;
    for (const block of response.querySelectorAll('.function-block')) {
      const prot=isProtected(block);
      block.toggleAttribute('data-go-protected',prot);
      block.toggleAttribute('data-go-has-alert',hasAlertDescendant(block));
      if (!prot) {live.add(block);hasActiveCall=true;}
    }
    for (const panel of response.querySelectorAll('.function-results-panel')) {
      if (panel.closest('.function-block')) continue;
      const prot=isProtected(panel);
      panel.toggleAttribute('data-go-protected',prot);
      panel.toggleAttribute('data-go-has-alert',hasAlertDescendant(panel));
      if (!prot) {live.add(panel);hasActiveCall=true;}
    }
    for (const card of response.querySelectorAll('details[data-go-card]')) {
      const prot=isProtected(card);
      card.toggleAttribute('data-go-protected',prot);
      card.toggleAttribute('data-go-has-alert',hasAlertDescendant(card));
      if (!ideFlow && !prot) {live.add(card);hasActiveCall=true;}
      else if (ideFlow) {hasActiveCall=true;}
    }
    const md=responseMarkdown(response,true);
    if (md) {
      const seenHosts=new Set();
      for (const pre of md.querySelectorAll('pre')) {
        if (pre.closest(nativeThought) || pre.closest('blockquote,details,[data-example],[data-go-answer-code]')) continue;
        const host=pre.closest('code-block') || pre;
        seenHosts.add(host);
        const prot=isProtected(host);
        host.toggleAttribute('data-go-protected',prot);
        if (prot || isExampleBlock(host)) {host.setAttribute('data-go-reveal','');continue;}
        const txt=isLiveExecution?codeHostPrefix(host,256):contentText(pre.querySelector('code') || pre);
        if (shouldHideStreamingCode(txt,isLiveExecution)) {
          host.removeAttribute('data-go-reveal');
          live.add(host);hasActiveCall=true;
        } else {
          host.setAttribute('data-go-reveal','');
        }
      }
      for (const cb of md.querySelectorAll('code-block')) {
        if (seenHosts.has(cb) || cb.closest(nativeThought) || cb.closest('blockquote,details,[data-example],[data-go-answer-code]')) continue;
        const prot=isProtected(cb);
        cb.toggleAttribute('data-go-protected',prot);
        if (prot || isExampleBlock(cb)) {cb.setAttribute('data-go-reveal','');continue;}
        const txt=isLiveExecution?codeHostPrefix(cb,256):codeHostText(cb);
        if (shouldHideStreamingCode(txt,isLiveExecution)) {
          cb.removeAttribute('data-go-reveal');
          live.add(cb);hasActiveCall=true;
        } else {
          cb.setAttribute('data-go-reveal','');
        }
      }
      for (const el of md.querySelectorAll('p,div,li')) {
        if (el.matches(own) || isProtected(el)) continue;
        if (isBareJsonlBlock(el,isLiveExecution) || isReadyMarkerEl(el,isLiveExecution)) {live.add(el);hasActiveCall=true;}
      }
      if (hasActiveCall && !asks && isLiveExecution) {
        for (const child of md.children) {
          if (live.has(child) || child.matches(own) || isProtected(child)) continue;
          if (child.matches('p,ul,ol,blockquote,h1,h2,h3,h4,h5,h6,hr') && !asksUser(contentText(child))) live.add(child);
        }
      }
    }
    return {live,hasActiveCall};
  }
  function classify(row,prev) {
    const q=row.querySelector(userQuerySelector);
    if (!q) return null;
    const receipt=q.querySelector('.function-result-container');
    const file=!!(q.querySelector(queryMediaPreviewSelector) ||
      q.querySelector(DOM.attachmentContainer)?.textContent?.trim());
    let raw=queryCache.get(q);
    if (raw===undefined) {raw=promptText(q);queryCache.set(q,raw);}
    const frame=globalThis.GeminiOfficeProtocol?.parseTurn1Frame?.(raw);
    if(frame){
      ws.matchHuman(row.id,raw,file);
      return {q,human:true,label:frame.original,pretty:true};
    }
    if (ws.contextMemo?.isPrompt(raw)) return {q,human:true,label:raw,pretty:true,checkpoint:true};
    const id=clean(receipt?.querySelector('.call-id')?.textContent);
    const cardText=ws.hasPending && receipt && !raw?contentText(receipt.querySelector('.function-result-content')).slice(0,450):'';
    const proof=ws.matchHuman(row.id,raw || cardText,file,id);
    if (proof) return {q,human:true,label:ws.original(raw)||proof.label,pretty:!!receipt || !!q.querySelector(DOM.systemMessageContent) || ws.original(raw)!==raw};
    const {ids,hasCalls}=prevToolContext(prev);
    const strippedLead=raw.replace(nativeReceiptHead,'').trimStart();
    const envelope=strippedLead.match(/^\s*(?:---\s*)?<function_result\s+call_id=["']([^"']+)["'][^>]*>/i);
    const hasAnyFunctionResult=/<function_result\b/i.test(strippedLead);
    const hasClosingResult=/<\/function_result>/i.test(raw);
    const hasHeadAnchor=nativeReceiptHead.test(raw);
    const hasTailAnchor=nativeReceiptTail.test(raw);
    const hasNativeAnchor=hasHeadAnchor || hasTailAnchor;
    const hasNativeBoilerplate=/以上为本机工具回执/.test(raw);
    const isRepairPrompt=nativeRepairLead.test(strippedLead);
    const nativeSelfReceipt=(!!envelope && hasClosingResult && hasNativeAnchor) ||
      (hasHeadAnchor && (!!envelope || hasAnyFunctionResult || hasNativeBoilerplate || isRepairPrompt || hasCalls)) ||
      (hasTailAnchor && (hasNativeBoilerplate || isRepairPrompt)) ||
      (hasNativeBoilerplate && hasNativeAnchor);
    if ((receipt && id && ids.has(id)) ||
        nativeSelfReceipt ||
        (envelope && ids.has(envelope[1]) && (/<\/function_result>\s*$/i.test(raw) || hasClosingResult && (hasNativeAnchor || hasNativeBoilerplate) || hasHeadAnchor)) ||
        (hasCalls && envelope && (hasClosingResult || hasHeadAnchor) && (ids.has(envelope[1]) || hasNativeAnchor || hasNativeBoilerplate || /<\/function_result>\s*$/i.test(raw))))
      return {q,human:false};
    const label=ws.original(raw);
    // A partially loaded transcript can start in the middle of an MCP batch.
    // A rendered tool card alone is not a human author signal.
    if (receipt && !raw) return {q,human:false};
    if (!label && !file) return null;
    return {q,human:true,label:label||'附件',pretty:!!q.querySelector(DOM.systemMessageContent) || label!==raw};
  }
  function finalParts(response,busy) {
    const md=responseMarkdown(response,false);
    if (!md) return [];
    const blocks=[...md.children].filter(el=>!el.matches(own));
    const first=contentText(blocks[0]).slice(0,90);
    // Explicit answer/decision headings work across languages and models.
    let cut=blocks.findIndex(el=>/^(?:【(?:答复|请确认)】|(?:最终(?:答复|答案|回答)|Final (?:answer|response))\s*[:：]?\s*$)/i.test(contentText(el).slice(0,65)));
    if (cut<0 && thinkingHeaderPattern.test(first)) {
      // Some historic replies place the hand-off sentence and answer in the
      // same paragraph. Keep that entire paragraph and all following blocks.
      cut=blocks.findIndex((el,i)=>i>0 && el.tagName==='P' &&
        /^(?:检查无误[，,]\s*直接输出|组织(?:清晰|简洁).{0,15}(?:答复|回复)[。.]|(?:现在|下面)(?:给出|输出)(?:最终|正式)(?:答复|结果|答案)[：:。])/i.test(contentText(el).slice(0,60)));
    }
    const isLiveBlock=el=>el.matches('code-block,pre,.function-block,.function-results-panel') || isBareJsonlBlock(el,false) || isReadyMarkerEl(el,false) || !!el.querySelector('code-block,pre,.function-block,.function-results-panel,[data-go-card]');
    if (cut<0 && busy && thinkingHeaderPattern.test(first))
      return blocks.filter(el=>!isLiveBlock(el) && !el.querySelector('button,[data-call-id],input') && !asksUser(contentText(el)));
    if (cut<0) return [];
    const folded=blocks.slice(0,cut).filter(el=>!isLiveBlock(el) && !asksUser(contentText(el)));
    // Gemini often renders an old drafting cue and the actual answer in
    // separate spans inside one paragraph. Hide only exact, complete spans.
    const boundary=blocks[cut];
    const cue=boundary.textContent.match(/^(?:检查无误[，,]\s*直接输出[^。\n]{0,16}[。.]|组织(?:清晰|简洁)[^。\n]{0,15}(?:答复|回复)[。.])/);
    if (cue) {
      let length=0;
      const spans=[];
      for (const child of boundary.childNodes) {
        if (child.nodeType!==1 || child.tagName!=='SPAN') break;
        length+=child.textContent.length;spans.push(child);
        if (length>=cue[0].length) {if (length===cue[0].length) folded.push(...spans);break;}
      }
    }
    return folded;
  }
  const isGemDraft=p=>/^(?:\/u\/\d+)?\/gem\/[\w-]+\/?$/.test(p||'');
  const isGemChat=p=>/^(?:\/u\/\d+)?\/gem\/[\w-]+\/[\w-]+\/?$/.test(p||'');
  const isChatOrDraft=p=>ws.chatRoute(p) || ws.draftRoute(p) || isGemChat(p) || isGemDraft(p);
  function asksUser(text) {
    return /(?:^|[\n。！？])\s*(?:【请确认】|请(?:您|你)?(?:确认|选择|告诉我|提供|决定)|需要(?:您|你)(?:确认|选择|提供)|(?:Could|Would) you (?:please |like to )?(?:confirm|choose|provide))/i.test(text);
  }
  const politeClosingPattern=/(?:(?:如果|若|如有|若有)[^。！？\n]{0,28}(?:问题|疑问|需要|帮助|修改|调整|其他|进一步|补充|要求)[^。！？\n]{0,20}(?:请|随时|欢迎|可以)[^。！？\n]{0,16}(?:告诉我|告知|联系|说|提出|回复)|(?:有(?:任何)?(?:问题|需要|疑问|其他(?:需求|要求)?)|如需(?:我|进一步|更多|修改|调整|继续|其他)?)[^。！？\n]{0,24}(?:请|随时|欢迎|可以)?[^。！？\n]{0,14}(?:告诉我|告知|联系|说|回复)|(?:(?:please )?let me know|feel free to (?:ask|reach out)|if you (?:have|need) any (?:other |further |more )?(?:questions|help|changes|adjustments))[^.!?\n]*)[。！？.!?]?/gi;
  const trailingPoliteOfferPattern=/(?:^|[。！？.!?\n])\s*(?:(?:你|您)?是否(?:还)?需要我|要不要我|你(?:还)?需要我|您(?:还)?需要我|would you like me to|shall I (?:also|go on to))[^。！？.!?\n]*(?:[？?]|$)/gi;
  const destructiveOrBlockingVerbPattern=/(?:覆盖|删除|付款|支付|登录|验证码|\b(?:overwrite|delete|remove|pay|payment|log\s*in|sign\s*in|captcha)\b)/i;
  const destructiveOfferQuestionPattern=/(?:(?:(?:你|您)?是否(?:还)?需要我|要不要我|你(?:还)?需要我|您(?:还)?需要我|would you like me to|shall I (?:also|go on to))[^。！？.!?\n]*(?:覆盖|删除|提交|发送|执行|登录|验证码|付款|支付|\b(?:overwrite|delete|remove|submit|send|execute|log\s*in|sign\s*in|captcha|pay|payment)\b)[^。！？.!?\n]*[？?])/i;
  const interventionPromptPattern=/(?:^|[\n。！？，,:：;；])\s*(?:请(?:您|你)?(?:先)?(?:确认|选择|告诉我|告知|提供|决定|输入|授权|完成|扫码|登录|回复)|需要(?:您|你)(?:先)?(?:确认|选择|提供|决定|输入|授权|完成|扫码|登录)|(?:Could|Would) you (?:please |like to )?(?:confirm|choose|provide|select|decide))/i;
  const explicitPromptLeadPattern=/\bplease\s+(?:confirm|choose|select|decide|tell\s+me|let\s+me\s+know|specify|indicate)\b/i;
  const unresolvedChoiceSignalPattern=/(?:选(?:择)?哪(?:个|一种|项|一个)|\b(?:which (?:one|option)|whether to proceed)\b)/i;
  const explicitBlockingChoicePattern=/(?:(?:请|需要)(?:您|你)?(?:先)?[^。！？\n]{0,24}(?:(?:选(?:择)?|采用|使用|打开|保留)哪(?:个|一种|项|一个|条)|决定(?:是否|采用哪)|是否(?:继续|覆盖|删除|付款|支付)|(?:覆盖|删除|付款|支付|登录)(?:前|操作|确认|原文件|该|此|旧))|(?:选(?:择)?哪(?:个|一种|项|一个)|\b(?:which (?:one|option)|whether to proceed)\b))/i;
  const questionInterventionPattern=/(?:是否(?:继续|确认|覆盖|删除|提交|执行|发送|付款|支付)|(?:要|需要|能否|可以)(?:我|您|你)?[^。！？\n]{0,12}(?:覆盖|删除|付款|支付|登录|继续|确认|选择)|请(?:您|你)?(?:确认|选择|决定|回复)|选(?:择)?哪(?:个|一种|项|一个)|验证码|扫码|登录|\b(?:confirm|proceed|which (?:one|option)|whether to proceed)\b)/i;
  const blockingVerifyPattern=/(?:需要|请)(?:您|你)?(?:先)?[^。！？\n]{0,18}(?:验证码|扫码|2FA|二次验证|身份验证|手动登录|人机验证|captcha)/i;
  function isInterventionQuestion(text, response) {
    if (response) {
      const md=responseMarkdown(response,false);
      if (md) {
        const rawBlocks=[...md.children]
          .filter(el=>!el.matches(own+','+nativeThought+',code-block,pre,.function-block,[data-call-id],[data-go-checkpoint],[hidden]'))
          .map(el=>contentText(el)).join('\n');
        if (/(?:^|\n)\s*【请确认】/.test(rawBlocks)) return true;
        if (/(?:^|\n)\s*【答复】/.test(rawBlocks)) return false;
      }
    }
    const raw=String(text||'').trim();
    if (!raw) return false;
    if (/(?:^|\n)\s*【请确认】/.test(raw)) return true;
    if (/^\s*【答复】/.test(raw)) return false;
    // A1-3 & Q#3: Strip harmless polite closings (preserving destructive/auth verbs or unresolved choices)
    // and non-actionable polite offers (preserving destructive/side-effect confirmation questions).
    const stripped=raw
      .replace(politeClosingPattern,match=>(destructiveOrBlockingVerbPattern.test(match) || unresolvedChoiceSignalPattern.test(match))?match:'')
      .replace(trailingPoliteOfferPattern,match=>(destructiveOrBlockingVerbPattern.test(match) || destructiveOfferQuestionPattern.test(match))?match:' ')
      .trim();
    if (!stripped) return false;
    if (blockingVerifyPattern.test(stripped)) return true;
    const sentences=stripped.split(/(?<=[。！？!?])|(?<=\.)(?=\s|$)/).map(s=>s.trim()).filter(Boolean);
    for (const s of sentences) {
      const hasPrompt=asksUser(s) || interventionPromptPattern.test(s) || explicitPromptLeadPattern.test(s);
      if (/[?？]/.test(s)) {
        if (hasPrompt || questionInterventionPattern.test(s) || destructiveOfferQuestionPattern.test(s)) return true;
      } else if (hasPrompt && explicitBlockingChoicePattern.test(s)) {
        return true;
      }
    }
    return false;
  }
  function needsInput(response) {
    if (response.querySelector(protectedSelector)) return true;
    const row=response.closest(rowSelector);
    if (row && [...row.children].some(c=>c.hasAttribute('data-go-ui') && !c.matches('.go-turn-controls'))) return true;
    const md=responseMarkdown(response,false);
    if (!md) return false;
    return [...md.children].some(el=>!el.matches('code-block,pre,.function-block') && !isBareJsonlBlock(el,false) && !isReadyMarkerEl(el,false) && asksUser(contentText(el).slice(0,1800)));
  }
  function responseInfo(response) {
    let entry=responseCache.get(response);
    if (!entry) {entry={asks:needsInput(response),parts:finalParts(response,false)};responseCache.set(response,entry);}
    return entry;
  }
  function setText(el,text) {if(el.textContent!==text) el.textContent=text;}
  // Gemini can keep the previous transcript mounted after the URL changes.
  // A row ID or query can update before its answer, so track both DOM nodes.
  const handoffOwners=new WeakMap();
  const handoffNavigation=window.navigation;
  function handoffNodes(row,query,path) {
    const markdown=responseMarkdown(row.querySelector(modelResponseSelector),false);
    const nodes=markdown?[query,markdown]:[query];
    for (const node of nodes) if (!handoffOwners.has(node)) handoffOwners.set(node,path);
    return nodes;
  }
  function rememberHandoffRows() {
    const path=ws.route();
    const rows=document.querySelectorAll(rowSelector);
    for (const row of rows) {
      const query=row.querySelector(userQuerySelector);
      if (query) handoffNodes(row,query,path);
    }
    return rows;
  }
  // Capture existing rows before the first paint, and the outgoing document
  // before a same-document navigation commits, including background tabs.
  rememberHandoffRows();
  let handoffPromotion=null;
  handoffNavigation?.addEventListener('navigate',e=>{
    handoffPromotion=null;
    if (!e.destination.sameDocument) return;
    const rows=rememberHandoffRows(), from=ws.route();
    if (!ws.hasPending || !ws.draftRoute(from) || e.userInitiated || !['push','replace'].includes(e.navigationType)) return;
    const to=new URL(e.destination.url).pathname.replace(/\/$/,'');
    const account=ws.account(from), family=from.slice(account.length).replace(/\/$/,'') || '/app';
    if (ws.chatRoute(to) && ws.account(to)===account && to.startsWith(account+family+'/'))
      handoffPromotion={from,to,rows:new WeakSet(rows)};
  });
  function ownsHandoffRow(row,query,path) {
    const nodes=handoffNodes(row,query,path);
    const other=nodes.filter(node=>handoffOwners.get(node)!==path);
    if (!other.length) return true;
    // An observed draft may receive a permanent URL for the first submitted
    // turn. Promote only when the workspace confirms this exact human row.
    if (handoffPromotion?.to!==path || !handoffPromotion.rows.has(row) ||
      !other.every(node=>handoffOwners.get(node)===handoffPromotion.from)) return false;
    if (!row.id || !classify(row)?.human) return false;
    const label=clean(ws.original(promptText(query))).slice(0,130) || '附件';
    if (ws.get('human',path+'|'+row.id)?.label!==label) return false;
    for (const node of other) handoffOwners.set(node,path);
    return true;
  }
  // Read the published answer only when another chat explicitly requests it.
  // A background tab may never receive an animation frame to paint its groups.
  function handoffTurns() {
    const rows=[...document.querySelectorAll(rowSelector)];
    const turns=[];
    const path=ws.route();
    let current,previous,stale=false;
    for (const row of rows) {
      const virt=virtualizedRows.get(row);
      if (virt && virt.route===path) {
        const info=virt.info;
        previous=row;
        if (!info) continue;
        if (info.human) {
          current={question:info.label,response:virt.response,cachedAnswer:virt.cachedAnswer || ''};
          turns.push(current);
        }
        if (current) {
          current.response=virt.response;
          if (virt.cachedAnswer) current.cachedAnswer=virt.cachedAnswer;
        }
        continue;
      }
      const query=row.querySelector(userQuerySelector);
      if (!query) continue;
      if (!ownsHandoffRow(row,query,path)) {stale=true;current=null;previous=null;continue;}
      const info=classify(row,previous);previous=row;
      if (!info) continue;
      if (info.human) {
        current={question:info.label,response:null};
        turns.push(current);
      }
      if (current) current.response=row.querySelector(modelResponseSelector);
    }
    const busy=generating(), completed=turns.filter(t=>t.response || t.cachedAnswer);
    if (busy && completed.at(-1)===current) completed.pop();
    const recent=completed.length>6?[completed[0],...completed.slice(-5)]:completed;
    const clip=(s,n)=>s.length<=n?s:s.slice(0,n*0.6)+' […] '+s.slice(-Math.floor(n*0.4));
    const result=[];
    for (const turn of recent) {
      const answer=turn.cachedAnswer || publishedAnswer(turn.response);
      if (!answer) continue;
      const question=ws.original(turn.question.split(/\s*---\s*\[SuperAssistant tools\b/i)[0]).trim();
      if (!question || /^\s*(?:---\s*|本地回执\s+[0-9a-f-]{6,36}-\d+\s*)?<function_result\b/i.test(question)) continue;
      result.push({question:clip(question,380),answer:clip(answer,880)});
    }
    return {turns:result,loaded:turns.length,busy,...(stale && !result.length?{pending:true}:{})};
  }
  const unpublished=nativeThought+',.function-block,.function-results-panel,[data-call-id],[data-go-checkpoint],[data-go-answer-code],button,[hidden]';
  const markdownBlock='address,article,aside,blockquote,code-block,dd,details,div,dl,dt,figure,h1,h2,h3,h4,h5,h6,hr,li,main,ol,p,pre,section,table,ul';
  const blockCellTags=new Set(['TD','TH']);
  const blockBreakTags=new Set(['TR','LI','P','DIV','H1','H2','H3','H4','H5','H6','BLOCKQUOTE','DT','DD','PRE']);
  function publishedBlockText(root,response,omit) {
    const stack=[root], text=[];
    while (stack.length) {
      const node=stack.pop();
      if (typeof node==='string') {
        if (text.length) {
          const prev=text[text.length-1];
          if (node==='\t') {
            if (!/[\t\n]$/.test(prev)) text.push('\t');
          } else if (node==='\n') {
            if (!prev.endsWith('\n')) text.push('\n');
          } else if (!/\s$/.test(prev)) {
            text.push(node);
          }
        }
        continue;
      }
      if (node.nodeType===3) { text.push(node.nodeValue); continue; }
      if (node.nodeType!==1 || omit.has(node) || node.matches(unpublished)) continue;
      if (node.nodeName==='BR') { text.push('\n'); continue; }
      if (node.hasAttribute('data-go-ui')) {
        const marker=globalThis.GeminiOfficeInlineMedia?.sourceMarker?.(node,response);
        if (marker) text.push(marker);
        continue;
      }
      if (node!==root) {
        if (blockCellTags.has(node.nodeName)) stack.push('\t');
        else if (blockBreakTags.has(node.nodeName)) stack.push('\n');
      }
      for (let child=node.lastChild;child;child=child.previousSibling) stack.push(child);
    }
    return text.join('').replace(/[ \t]+\n/g,'\n').replace(/\t+$/,'');
  }
  function publishedAnswer(response) {
      const md=responseMarkdown(response,false);
      if (!md) return '';
      const info=responseInfo(response);
      if (info.published!==undefined) return info.published;
      const omit=new Set(info.parts);
      const blocks=[];
      let inline='';
      function flushInline() {
        if (inline.trim()) blocks.push(inline.trim());
        inline='';
      }
      for (const el of md.childNodes) {
        if (omit.has(el) || el.nodeType===1 && el.matches(unpublished)) continue;
        const text=publishedBlockText(el,response,omit);
        if (el.nodeType===1 && !el.hasAttribute('data-go-ui') && el.matches(markdownBlock)) {
          flushInline();
          blocks.push(text.trim());
        } else {
          inline+=el.nodeName==='BR'?'\n':text;
        }
      }
      flushInline();
      let answer=blocks.join('\n').trim();
      if (ws.contextMemo) answer=ws.contextMemo.withoutProtocol(answer);
      const lineMarker=answer.match(/(?:^|\n)\s*【(?:答复|请确认)】/);
      const inlineSafetyMarker=answer.match(inlineSafetyMarkerPattern);
      const marker=(inlineSafetyMarker && (!lineMarker || inlineSafetyMarker.index<lineMarker.index))
        ? inlineSafetyMarker
        : lineMarker;
      if (marker) answer=answer.slice(marker.index+marker[0].length).trim();
      else if (thinkingHeaderPattern.test(answer)) answer='';
      info.published=(/function_call_(?:start|end)|<\/?function_result\b|\[SuperAssistant tools\b|\*\*\*[ \t]*(?:Begin Patch\b|Write File[ \t]*[:：]|Run Python\b|End (?:File|Python|Patch)\b)/i.test(answer) || isToolCallJsonlText(answer))?'':answer;
      return info.published;
  }
  ws.publishedAnswer=publishedAnswer;
  ws.handoffTurns=handoffTurns;
  ws.isInterventionQuestion=isInterventionQuestion;
  ws.viewPerf={get renders(){return renderCount;},get flushes(){return flushCount;}};

  function withVirtMutationGuard(fn) {
    if (viewObserver && typeof viewObserver.takeRecords==='function') {
      const pre=viewObserver.takeRecords();
      if (pre.length) {
        try { handleViewMutations(pre); } catch {}
      }
    }
    try {
      return fn();
    } finally {
      try { viewObserver?.takeRecords?.(); } catch {}
    }
  }
  function clearVirtAttrs(row) {
    if (!row) return;
    for (const attr of VIRT_ATTRS) row.removeAttribute(attr);
  }
  function layoutRect(element,geometry) {
    let rect=geometry.get(element);
    if (!rect) {rect=element.getBoundingClientRect();geometry.set(element,rect);}
    return rect;
  }
  function measureRowHeight(row,measuredRect) {
    if (!row) return 0;
    if (row.hasAttribute('data-go-folded') || row.style?.display==='none') return 0;
    const off=Number(row.offsetHeight || 0);
    if (off>0) return Math.round(off);
    const rect=measuredRect || row.getBoundingClientRect?.();
    const rh=Number(rect?.height || 0);
    return rh>0?Math.round(rh):0;
  }
  function extractRowAnchor(row,info) {
    const qEl=info?.q || row?.querySelector?.(userQuerySelector);
    const raw=(qEl?.querySelector?.(DOM.queryTextAny)||qEl)?.textContent || '';
    const frame=globalThis.GeminiOfficeProtocol?.parseTurn1Frame?.(raw);
    if(frame)return '本轮标识 '+frame.token;
    if(raw.trimStart().startsWith('【本机工具】'))return '';
    const tokens=[];
    const addMatches=re=>{
      let m;
      while ((m=re.exec(raw))!==null && tokens.length<8) {
        const hit=clean(m[0]);
        if (hit && !tokens.includes(hit)) tokens.push(hit);
      }
    };
    addMatches(/本轮标识\s+[0-9a-f-]{6,36}/gi);
    addMatches(/本地回执\s+[0-9a-f-]{6,36}-\d+/gi);
    addMatches(/\bGO_(?:MEMO|CONTINUATION)_[A-Za-z0-9_-]{4,64}\b/g);
    const head=clean(info?.label || raw).slice(0,120);
    if (head && !tokens.some(t=>head.includes(t))) tokens.unshift(head);
    else if (head && !tokens.length) tokens.push(head);
    return tokens.join(' | ').slice(0,320);
  }
  function estimateCharsFallback(row) {
    const qLen=(row.querySelector(userQuerySelector)?.textContent || '').trim().length;
    const rLen=(row.querySelector(modelResponseSelector)?.textContent || '').trim().length;
    return qLen+rLen;
  }
  function captureRowMetrics(row,step) {
    const measured=ws.context?.measureStepForVirt?.(step);
    if (measured && typeof measured==='object') {
      return {
        tokens:Math.max(0,Math.round(Number(measured.count) || 0)),
        chars:Math.max(0,Math.round(Number(measured.chars) || 0)),
        thoughtTokens:Math.max(0,Math.round(Number(measured.thoughtTokensGenerated) || 0)),
        files:Boolean(measured.files),
        imageCount:Math.max(0,Math.round(Number(measured.imageCount) || 0)),
        fileCount:Math.max(0,Math.round(Number(measured.fileCount) || 0)),
        imageTokens:Math.max(0,Math.round(Number(measured.imageTokens) || 0))
      };
    }
    const chars=estimateCharsFallback(row);
    return {
      tokens:chars>0?Math.ceil(chars*0.42):0,
      chars,
      thoughtTokens:0,
      files:false,
      imageCount:0,
      fileCount:0,
      imageTokens:0
    };
  }
  function collectLiveNativeAnchors() {
    const anchors=new Set();
    const native=globalThis.GeminiOfficeNative;
    if (!native) return anchors;
    try {
      const add=v=>{const s=clean(v);if (s && s.length>=6) anchors.add(s);};
      add(typeof native.activeTurn==='function'?native.activeTurn():native.activeTurn);
      add(typeof native.turnToken==='function'?native.turnToken():native.turnToken);
      add(typeof native.pendingAnchor==='function'?native.pendingAnchor():native.pendingAnchor);
      const pending=typeof native.pendingAnchors==='function'?native.pendingAnchors():native.pendingAnchors;
      if (Array.isArray(pending)) for (const p of pending) add(p);
      const st=typeof native.state==='function'?native.state():native.state;
      if (st && typeof st==='object') {
        add(st.turnToken);add(st.activeTurn);add(st.pendingAnchor);add(st.expectedReceipt);
        if (Array.isArray(st.pendingReceipts)) for (const p of st.pendingReceipts) add(p);
      }
    } catch {}
    return anchors;
  }
  const virtObserver=typeof IntersectionObserver==='function'
    ? new IntersectionObserver(entries=>{
      let restoredAny=false;
      for (const entry of entries) {
        if (entry.isIntersecting && virtualizedRows.has(entry.target)) {
          if (restoreRow(entry.target,{cooldown:true})) restoredAny=true;
        }
      }
      if (restoredAny) schedule();
    },{rootMargin:VIRT_OBSERVER_MARGIN_PX+'px 0px '+VIRT_OBSERVER_MARGIN_PX+'px 0px',threshold:0})
    : null;
  function virtualizeRow(row,group,step,path,height=measureRowHeight(row)) {
    if (!row || !row.isConnected || virtualizedRows.has(row)) return false;
    const metrics=captureRowMetrics(row,step);
    const info={q:step.q,human:step.human,label:step.label,pretty:step.pretty,checkpoint:step.checkpoint};
    const anchorText=extractRowAnchor(row,info);
    const cachedAnswer=step.response?(publishedAnswer(step.response) || ''):'';
    const nodeCount=row.querySelectorAll('*').length;
    const prevMinHeight=row.style?.minHeight || '';
    const wasRowFolded=row.hasAttribute('data-go-folded');
    const frag=document.createDocumentFragment();
    const shell=ui('div','go-virt-shell');
    shell.setAttribute('aria-hidden','true');
    shell.style.boxSizing='border-box';
    if (height>0) {
      shell.style.display='block';
      shell.style.height=height+'px';
      shell.style.minHeight=height+'px';
    } else {
      shell.style.display='none';
      shell.style.height='0px';
    }
    const anchorEl=document.createElement(userQueryTag);
    anchorEl.setAttribute('data-go-ui','');
    anchorEl.setAttribute('data-go-virt-placeholder','1');
    anchorEl.setAttribute('data-go-folded','');
    anchorEl.style.display='none';
    if (anchorText) anchorEl.textContent=anchorText;
    shell.append(anchorEl);
    withVirtMutationGuard(()=>{
      while (row.firstChild) frag.appendChild(row.firstChild);
      row.appendChild(shell);
      if (height>0) row.style.minHeight=height+'px';
      row.setAttribute('data-go-virt','1');
      row.setAttribute('data-go-virt-height',String(height));
      row.setAttribute('data-go-virt-chars',String(metrics.chars));
      row.setAttribute('data-go-virt-tokens',String(metrics.tokens));
      row.setAttribute('data-go-virt-thought-tokens',String(metrics.thoughtTokens));
      row.setAttribute('data-go-virt-files',metrics.files?'1':'0');
      row.setAttribute('data-go-virt-img-count',String(metrics.imageCount));
      row.setAttribute('data-go-virt-file-count',String(metrics.fileCount));
      row.setAttribute('data-go-virt-img-tokens',String(metrics.imageTokens));
      if (anchorText) row.setAttribute('data-go-virt-anchor',anchorText);
    });
    virtualizedRows.set(row,{
      route:path,
      frag,
      shell,
      anchorEl,
      info,
      response:step.response || null,
      cachedAnswer,
      height,
      prevMinHeight,
      chars:metrics.chars,
      metrics,
      anchorText,
      nodeCount,
      wasRowFolded,
      groupKey:group?.key || ''
    });
    virtTotalVirtualized++;
    if(group)paintedPrefixes.delete(group);
    if (height>0) virtObserver?.observe?.(row);
    return true;
  }
  function restoreRow(row,opts={}) {
    const virt=virtualizedRows.get(row);
    if (!virt) return false;
    virtObserver?.unobserve?.(row);
    virtualizedRows.delete(row);
    if (opts.cooldown!==false) virtRestoreCooldown.set(row,Date.now()+VIRT_RESTORE_COOLDOWN_MS);
    if (row.isConnected) {
      withVirtMutationGuard(()=>{
        if (virt.purged || !virt.frag) {
          const stub=ui('div','go-archived-step-stub');
          stub.style.cssText='padding:8px 12px;margin:4px 0;border-radius:10px;font-size:12px;opacity:.75;border:1px dashed currentColor;';
          stub.textContent='[已释放历史工具步骤 DOM 以减轻内存占用'+(virt.info?.label?(' · '+virt.info.label):'')+']';
          row.replaceChildren(stub);
        } else {
          row.replaceChildren(virt.frag);
        }
        row.style.minHeight=virt.prevMinHeight;
        clearVirtAttrs(row);
      });
      if (row.hasAttribute('data-go-folded')) hidden.add(row);
      for (const el of row.querySelectorAll('[data-go-folded]')) hidden.add(el);
      for (const el of row.querySelectorAll('[data-go-chain-hidden]')) chainHidden.add(el);
    }
    virtTotalRestored++;
    const group=virt.response&&responseGroups.get(virt.response);
    if(group)paintedPrefixes.delete(group);
    return true;
  }
  function restoreGroup(group) {
    if (!group?.steps?.length || !virtualizedRows.size) return 0;
    let restored=0;
    for (const step of group.steps) {
      if (step?.row && virtualizedRows.has(step.row)) {
        if (restoreRow(step.row,{cooldown:true})) restored++;
      }
    }
    return restored;
  }
  function restoreAllVirtualized(cooldown=false) {
    if (!virtualizedRows.size) return 0;
    let restored=0;
    for (const row of [...virtualizedRows.keys()]) {
      if (restoreRow(row,{cooldown})) restored++;
    }
    return restored;
  }
  function clearVirtualizationCache(opts={}) {
    if (virtScrollTimer) {clearTimeout(virtScrollTimer);virtScrollTimer=0;}
    if (!virtualizedRows.size) return;
    const restoreConnected=Boolean(opts.restoreConnected);
    for (const [row,virt] of [...virtualizedRows.entries()]) {
      virtObserver?.unobserve?.(row);
      virtualizedRows.delete(row);
      if (restoreConnected && row.isConnected) {
        withVirtMutationGuard(()=>{
          row.replaceChildren(virt.frag);
          row.style.minHeight=virt.prevMinHeight;
          clearVirtAttrs(row);
        });
      } else if (row.isConnected) {
        withVirtMutationGuard(()=>{
          if (virt.shell?.parentNode===row) virt.shell.remove();
          row.style.minHeight=virt.prevMinHeight;
          clearVirtAttrs(row);
        });
      }
    }
  }
  function hasBlockingProtectedNode(row) {
    if (!row || row.nodeType!==1) return false;
    if (hasAlertDescendant(row)) return true;
    for (const uiEl of row.querySelectorAll('[data-go-ui]')) {
      if (uiEl.closest('details[data-go-card],.go-turn-controls,.go-original-prompt,.go-file-chip,.go-inline-image,.go-inline-image-error,.go-virt-shell,[data-go-answer-code]')) continue;
      return true;
    }
    return false;
  }
  function canVirtualizeRow(row,group,step,rowIdx,totalRows,busyRow,liveAnchors,now,vh,offscreenPx,geometry) {
    if (!row || !row.isConnected || virtualizedRows.has(row)) return false;
    if (totalRows<=VIRT_MIN_ROWS) return false;
    if (rowIdx>=totalRows-VIRT_KEEP_TAIL_ROWS) return false;
    if (row===busyRow || row===latestRow) return false;
    if ((virtRestoreCooldown.get(row) || 0)>now) return false;
    if (!ws.settings().fold) return false;
    const expanded=overrides.get(group.key) ?? !ws.settings().fold;
    if (expanded) return false;
    if (row.getAttribute('aria-busy')==='true' || row.querySelector?.('[aria-busy="true"]')) return false;
    if (hasInFlightCard(step.response)) return false;
    if (hasBlockingProtectedNode(row)) return false;
    if (row.querySelector?.('[data-go-checkpoint],.function-block.exec-running,.function-loading,[data-go-pending-receipt],[data-go-window-wait],[data-needs-input="true"],[data-go-chain-hidden]')) return false;
    if (liveAnchors.size) {
      const qText=step.q?.textContent || '';
      for (const anchor of liveAnchors) if (qText.includes(anchor)) return false;
    }
    const isFoldedRow=row.hasAttribute('data-go-folded');
    if (isFoldedRow) return {height:0};
    // Non-folded historical turn (e.g. a folded human turn whose final answer is visible):
    // virtualize ONLY when it has real measured layout height and sits > 6 screens offscreen.
    const rect=layoutRect(row,geometry);
    const height=measureRowHeight(row,rect);
    if (!rect || (height<=0 && rect.height<=0)) return false;
    if (rect.top===0 && rect.bottom===0 && rect.height===0) return false;
    return (rect.bottom < -offscreenPx || rect.top > vh+offscreenPx) && {height};
  }
  let lastUserScrollAt=-Infinity;
  function deferVirtualization(){
    return Date.now()-lastUserScrollAt<600||!!document.activeElement?.closest('.ql-editor');
  }
  function planVirtualization(rows,activeGroups,busyRow,geometry=new WeakMap()) {
    if(deferVirtualization())return ()=>{};
    const path=ws.route();
    const now=Date.now();
    // 1. Prune detached or stale-route virtualization entries immediately to prevent leaks.
    for (const [row,virt] of [...virtualizedRows.entries()]) {
      if (!row.isConnected || virt.route!==path) {
        virtObserver?.unobserve?.(row);
        virtualizedRows.delete(row);
      }
    }
    if (!isChatOrDraft(path) || !ws.settings().fold || rows.length<=VIRT_MIN_ROWS) {
      return ()=>{if (virtualizedRows.size) restoreAllVirtualized(false);};
    }
    const vh=Math.max(400,Number(window.innerHeight) || 900);
    const offscreenPx=Math.max(VIRT_OBSERVER_MARGIN_PX,vh*VIRT_OFFSCREEN_SCREENS);
    const rowIndex=new Map();
    for (let i=0;i<rows.length;i++) rowIndex.set(rows[i],i);
    // 2. Restore any virtualized row that entered the last-6 active tail, became expanded, or scrolled near viewport.
    const restores=[], detaches=[];
    for (const group of activeGroups) {
      const expanded=overrides.get(group.key) ?? !ws.settings().fold;
      for (const step of group.steps) {
        const row=step.row;
        const virt=virtualizedRows.get(row);
        if (!virt) continue;
        const idx=rowIndex.has(row)?rowIndex.get(row):-1;
        let mustRestore=expanded || idx<0 || idx>=rows.length-VIRT_KEEP_TAIL_ROWS || row===busyRow || row===latestRow;
        if (!mustRestore && virt.height>0) {
          const rect=layoutRect(row,geometry);
          if (rect && !(rect.top===0 && rect.bottom===0 && rect.height===0)) {
            if (rect.bottom>=-VIRT_OBSERVER_MARGIN_PX && rect.top<=vh+VIRT_OBSERVER_MARGIN_PX) mustRestore=true;
          }
        }
        if (mustRestore) restores.push(row);
      }
    }
    // Skip detaching new rows while an in-flight rollover memo is actively scanning the transcript.
    // 3. Virtualize eligible historical settled rows beyond tail and >6 screens offscreen (or folded step rows).
    const liveAnchors=collectLiveNativeAnchors();
    if (!ws.contextMemo?.ticket || ws.contextMemo.state==='ready') for (const group of activeGroups) {
      for (const step of group.steps) {
        const row=step.row;
        const idx=rowIndex.get(row);
        if (idx===undefined) continue;
        const eligible=canVirtualizeRow(row,group,step,idx,rows.length,busyRow,liveAnchors,now,vh,offscreenPx,geometry);
        if (eligible) detaches.push({row,group,step,height:eligible.height});
      }
    }
    return ()=>{
      if(deferVirtualization())return;
      for(const row of restores) restoreRow(row,{cooldown:true});
      if(restores.length) schedule();
      for(const {row,group,step,height} of detaches){
        const folded=row.hasAttribute('data-go-folded');
        if(folded || height>0) virtualizeRow(row,group,step,path,folded?0:height);
      }
      // Soft-unload oldest detached folded tool DOM fragments beyond configured cap to keep Chrome JS heap bounded.
      const pruneCfg=globalThis.GeminiOfficeResilience?.getDomPruneConfig?.();
      if(pruneCfg?.enabled && virtualizedRows.size>pruneCfg.keepFragments){
        const foldable=[];
        for(const [vRow,vEntry] of virtualizedRows.entries()){
          if(!vEntry.purged && vEntry.frag && vEntry.height===0 && vEntry.wasRowFolded && !vEntry.info?.human){
            foldable.push([vRow,vEntry]);
          }
        }
        const excess=foldable.length-pruneCfg.keepFragments;
        for(let i=0;i<excess;i++){
          const [,vEntry]=foldable[i];
          vEntry.frag=null;
          vEntry.purged=true;
          vEntry.nodeCount=0;
        }
      }
    };
  }
  function reconcileVirtualization(rows,activeGroups,busyRow) {
    planVirtualization(rows,activeGroups,busyRow)();
  }
  function restoreNearbyVirtualizedOnScroll() {
    if (!virtualizedRows.size) return;
    const vh=Math.max(400,Number(window.innerHeight) || 900);
    const restores=[];
    for (const [row,virt] of [...virtualizedRows.entries()]) {
      if (!row.isConnected || virt.height<=0) continue;
      const rect=row.getBoundingClientRect?.();
      if (!rect || (rect.top===0 && rect.bottom===0 && rect.height===0)) continue;
      if (rect.bottom>=-VIRT_OBSERVER_MARGIN_PX && rect.top<=vh+VIRT_OBSERVER_MARGIN_PX) {
        restores.push(row);
      }
    }
    for(const row of restores) restoreRow(row,{cooldown:true});
    if (restores.length) schedule();
  }
  function scheduleVirtualizeReconcile() {
    if (virtScrollTimer) clearTimeout(virtScrollTimer);
    virtScrollTimer=setTimeout(()=>{
      virtScrollTimer=0;
      if (!groups.length || !isChatOrDraft(ws.route())) return;
      const rows=[...document.querySelectorAll(rowSelector)];
      reconcileVirtualization(rows,groups,generating()?latestRow:null);
    },Math.max(VIRT_SCROLL_DEBOUNCE_MS,600-(Date.now()-lastUserScrollAt)));
  }
  ws.viewVirt={
    get count(){return virtualizedRows.size;},
    get totalVirtualized(){return virtTotalVirtualized;},
    get totalRestored(){return virtTotalRestored;},
    get detachedNodes(){
      let n=0;
      for (const v of virtualizedRows.values()) n+=v.nodeCount || 0;
      return n;
    },
    isVirtualized:row=>virtualizedRows.has(row),
    getMeta:row=>{
      const v=virtualizedRows.get(row);
      if (!v) return null;
      return {height:v.height,chars:v.chars,tokens:v.metrics.tokens,anchor:v.anchorText,nodeCount:v.nodeCount,route:v.route};
    },
    restoreRow:row=>{
      const ok=restoreRow(row,{cooldown:true});
      if (ok) schedule();
      return ok;
    },
    restoreAll:()=>{
      const n=restoreAllVirtualized(true);
      if (n) schedule();
      return n;
    },
    clear:()=>clearVirtualizationCache({restoreConnected:false}),
    reconcile:()=>reconcileVirtualization(
      [...document.querySelectorAll(rowSelector)],
      groups,
      generating()?latestRow:null
    )
  };
  function presentation(group) {
    let parts=buttons.get(group.row);
    if (!parts || !parts.box.isConnected) {
      const box=ui('div','go-turn-controls'), prompt=ui('div','go-original-prompt'), toggle=ui('button','go-turn-toggle');
      toggle.type='button';
      box.append(prompt,toggle);
      parts={box,prompt,toggle}; buttons.set(group.row,parts);
    }
    // Some Gemini layouts wrap only the user's bubble in a right-aligned,
    // content-sized column. Keep the disclosure in the shared answer column.
    let anchor=(group.q && group.q.isConnected && group.row.contains(group.q))
      ? group.q
      : group.row.querySelector(userQuerySelector);
    const response=(group.steps[0]?.response?.isConnected && group.row.contains(group.steps[0].response))
      ? group.steps[0].response
      : group.row.querySelector(modelResponseSelector);
    if (anchor) {
      while (anchor.parentElement && anchor.parentElement!==group.row && !anchor.parentElement.contains(response)) {
        anchor=anchor.parentElement;
      }
      if (anchor.isConnected && anchor.parentElement) {
        if (anchor.nextElementSibling!==parts.box) anchor.after(parts.box);
        return parts;
      }
    }
    if (group.row?.isConnected) {
      if (response && response.parentElement===group.row) {
        if (response.previousElementSibling!==parts.box) response.before(parts.box);
      } else if (group.row.firstElementChild!==parts.box) {
        group.row.prepend(parts.box);
      }
    }
    return parts;
  }
  function applyAttrSet(prev,next,globalSet,attr) {
    for (const el of prev) if (!next.has(el)) {if (el.isConnected) el.removeAttribute(attr);globalSet.delete(el);}
    for (const el of next) if (!prev.has(el) || !el.hasAttribute(attr)) {el.setAttribute(attr,'');globalSet.add(el);}
  }
  function sameChatId(a,b) {
    const m1=String(a||'').match(/\/(?:app|gem\/[\w-]+)\/([\w-]+)$/);
    const m2=String(b||'').match(/\/(?:app|gem\/[\w-]+)\/([\w-]+)$/);
    return !!(m1 && m2 && m1[1]===m2[1]);
  }
  function sameGroupShape(prev,next) {
    if (!prev || prev.row!==next.row || prev.q!==next.q || prev.human!==next.human ||
        !!prev.partialHead!==!!next.partialHead ||
        prev.label!==next.label || prev.pretty!==next.pretty || prev.checkpoint!==next.checkpoint) return false;
    if (prev.steps.length!==next.steps.length) return false;
    for (let k=0;k<prev.steps.length;k++) {
      const a=prev.steps[k], b=next.steps[k];
      if (a.row!==b.row || a.q!==b.q || a.response!==b.response || a.human!==b.human || a.label!==b.label) return false;
    }
    return true;
  }
  function render() {
    if (renderFrame!==undefined) {cancelAnimationFrame(renderFrame);renderFrame=undefined;}
    scheduled=false;
    renderCount++;
    syncFoldAttr();
    syncingRoute=true;
    try { ws.syncRoute(); } finally { syncingRoute=false; }
    const path=ws.route();
    if (lastPath!==path) {
      clearVirtualizationCache({restoreConnected:sameChatId(lastPath,path)});
      overrides.clear();lastPath=path;historyGeneration++;atOldest=false;
    }
    const rows=[...document.querySelectorAll(rowSelector)].filter(row=>{
      const virt=virtualizedRows.get(row);
      if (virt) {
        if (virt.route===path) return true;
        restoreRow(row,{cooldown:false});
      }
      const query=row.querySelector(userQuerySelector);
      if (!query) return false;
      if (!handoffNavigation) handoffNodes(row,query,path);
      let qText=queryCache.get(query);
      if (qText===undefined) {qText=promptText(query);queryCache.set(query,qText);}
      const old=rowOwners.get(row);
      if (old && old.path!==path && !sameChatId(old.path,path) && !(ws.draftRoute(old.path) || isGemDraft(old.path)) &&
          old.query===query && (old.id ? old.id===row.id : true) && old.text===qText) return false;
      if (!old || old.path!==path || old.id!==row.id || old.query!==query || old.text!==qText) {
        rowOwners.set(row,{path,id:row.id,query,text:qText});
      }
      return true;
    });
    const isChat=isChatOrDraft(path);
    latestRow=rows.at(-1);
    const busyRow=generating()?latestRow:null;
    paintedBusyRow=busyRow;
    const nextHidden=new Set(), nextChainHidden=new Set(), used=new Set();
    const prevGroups=groups;
    const prevByKey=new Map(prevGroups.map(g=>[g.key,g]));
    const built=[];
    responseGroups=new WeakMap();changedGroups.clear();
    if (isChat) for (let i=0;i<rows.length;i++) {
      const row=rows[i];
      const virt=virtualizedRows.get(row);
      const info=(virt && virt.route===path)?virt.info:classify(row,rows[i-1]);
      if (!info) continue;
      if (info.human) {
        built.push({...info,row,key:path+'|'+(row.id || i),steps:[]});
      } else if (!built.length) {
        // Leading human prompt was virtualized out of infinite-scroller DOM; synthesize a partial head group
        // so tool calls still collapse cleanly and mount a visible .go-turn-toggle button.
        const storedOutline=ws.get('outline',path) || [];
        const fallbackLabel=storedOutline.at(-1)?.label || '工具执行过程';
        built.push({q:info.q,human:false,partialHead:true,label:fallbackLabel,pretty:false,
          row,key:path+'|partial|'+(row.id || i),steps:[]});
      }
      const group=built.at(-1);
      if (group) {
        const response=(virt && virt.route===path)?virt.response:row.querySelector(modelResponseSelector);
        group.steps.push({row,...info,response});
      }
    }
    // A4-1: Preserve object reference stability for unchanged groups (and array stability when all unchanged).
    const nextGroups=built.map(candidate=>{
      const prev=prevByKey.get(candidate.key);
      const kept=sameGroupShape(prev,candidate)?prev:candidate;
      for (const step of kept.steps) if (step.response) responseGroups.set(step.response,kept);
      return kept;
    });
    if (nextGroups.length!==prevGroups.length || nextGroups.some((g,idx)=>g!==prevGroups[idx])) {
      groups=nextGroups;
    }
    const lastGroup=groups.at(-1);
    for (const group of groups) {
      group.folded=new Set();
      group.chainHidden=new Set();
      try {
        const box=paintGroup(group,busyRow,group.folded,group.chainHidden,group===lastGroup);
        if (box) {used.add(box);used.add(buttons.get(group.row).prompt);}
      } catch {}
      for (const el of group.folded) nextHidden.add(el);
      for (const el of group.chainHidden) nextChainHidden.add(el);
    }
    syncViewLiveAttr(isNativeLiveRun() || !!busyRow || hasInFlightCard(lastGroup?.steps?.at(-1)?.response));
    for (const node of document.querySelectorAll('.go-turn-controls[data-go-ui],.go-original-prompt[data-go-ui]')) if (!used.has(node)) node.remove();
    for (const el of hidden) if (!nextHidden.has(el) && el.isConnected) el.removeAttribute('data-go-folded');
    hidden.clear();
    for (const el of nextHidden) {if (!el.hasAttribute('data-go-folded')) el.setAttribute('data-go-folded','');hidden.add(el);}
    for (const el of chainHidden) if (!nextChainHidden.has(el) && el.isConnected) el.removeAttribute('data-go-chain-hidden');
    chainHidden.clear();
    for (const el of nextChainHidden) {if (!el.hasAttribute('data-go-chain-hidden')) el.setAttribute('data-go-chain-hidden','');chainHidden.add(el);}
    drawRail(isChat,rows);
    observeGroupRows();
    const geometry=new WeakMap();
    const applyVirtualization=planVirtualization(rows,groups,busyRow,geometry);
    syncLayout(geometry);
    ws.context?.observe(groups,!!busyRow);
    applyVirtualization();
  }
  const mediaPreviewLeafSelector=DOM.attachmentMediaLeaf;
  const mediaPreviewContentSelector='img,video,canvas,a,button,[aria-label],[title]';
  const mediaPreviewImgSelector=DOM.postedPreviewImg;
  const mediaPreviewHostSelector=DOM.attachmentHost;
  const expandQueryButtonLabelPattern=/展开文字|收起文字|显示更多|收起|expand text|collapse text|show more|show less/i;
  document.addEventListener('click',event=>{
    const button=event.target.closest('button,[role="button"]');
    const query=button?.closest(userQuerySelector);
    if (!query || button.closest(mediaPreviewHostSelector)) return;
    if (!/复制|copy/i.test([button.getAttribute('aria-label'),button.dataset.testId,button.title].join(' ')) &&
        !button.querySelector('[fonticon="content_copy"],[data-mat-icon-name="content_copy"]')) return;
    const prompt=query.querySelector('.go-original-prompt[data-go-ui]');
    if (!prompt) return;
    event.preventDefault();
    event.stopPropagation();
    void navigator.clipboard.writeText(prompt.shadowRoot.textContent).then(
      ()=>setText(navStatus,'已复制提问'),()=>setText(navStatus,'复制失败')
    );
  },true);
  const avatarImgPattern=/avatar|profile|user-?icon|account|头像|emoji/i;
  function isVisiblePreviewImage(img) {
    if (!img || img.nodeType!==1 || img.hidden || img.getAttribute?.('aria-hidden')==='true') return false;
    if (img.style?.display==='none' || img.style?.visibility==='hidden') return false;
    if (img.closest?.('[hidden],[aria-hidden="true"],'+own)) return false;
    if (img.closest?.('.user-avatar,.avatar,[class*="avatar" i],[data-test-id*="avatar" i],profile-picture,button[aria-label*="Google Account" i]')) return false;
    const meta=(img.className||'')+' '+(img.getAttribute?.('alt')||'')+' '+(img.getAttribute?.('data-test-id')||'')+' '+(img.getAttribute?.('aria-label')||'');
    if (avatarImgPattern.test(meta) && !/preview|upload|上传|预览/i.test(meta)) return false;
    return true;
  }
  function hasVisibleMediaPreview(root) {
    if (!root || root.nodeType!==1) return false;
    if ((root.matches(mediaPreviewLeafSelector) && !root.closest(own)) ||
        [...root.querySelectorAll(mediaPreviewLeafSelector)].some(el=>!el.closest(own))) return true;
    const previews=root.matches(DOM.userQueryFilePreview)?[root]:root.querySelectorAll(DOM.userQueryFilePreview);
    for (const el of previews) {
      if (el.closest(own)) continue;
      if (el.matches('[aria-label],[title]') || el.querySelector(mediaPreviewContentSelector) || contentText(el)) return true;
    }
    const boxes=root.matches(DOM.attachmentCarousel)?[root]:root.querySelectorAll(DOM.attachmentCarousel);
    for (const el of boxes) {
      if (el.closest(own)) continue;
      if (el.querySelector(mediaPreviewContentSelector) || contentText(el)) return true;
    }
    if (root.matches(mediaPreviewImgSelector) && isVisiblePreviewImage(root)) return true;
    for (const img of root.querySelectorAll(mediaPreviewImgSelector)) {
      if (isVisiblePreviewImage(img)) return true;
    }
    if (root.matches(userQuerySelector) || root.closest?.(userQuerySelector)) {
      if (root.nodeName==='IMG' && isVisiblePreviewImage(root)) return true;
      for (const img of root.querySelectorAll('img')) {
        if (isVisiblePreviewImage(img)) return true;
      }
    }
    return false;
  }
  function extractThoughtText(thoughtEl) {
    if (!thoughtEl) return '';
    const clone=thoughtEl.cloneNode(true);
    for (const btn of clone.querySelectorAll('button,[role="button"],mat-icon,svg')) btn.remove();
    return (clone.textContent || '').replace(/\r\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  }
  function collectPreReplyAndUnreplied(response,stepLive,isPureToolStep) {
    const md=responseMarkdown(response,false);
    if (!md) return '';
    const extra=[];
    const children=[...md.children];
    let answerIdx=-1;
    for (let i=0;i<children.length;i++) {
      const ch=children[i];
      if (ch.matches('[data-go-ui],details[data-go-card],code-block,pre,.function-block,.function-results-panel') || isProtected(ch)) continue;
      const t=(ch.textContent || '').trim();
      if (/^【答复】/.test(t) || /(?:^|\n)\s*【答复】/.test(t)) { answerIdx=i; break; }
    }
    for (let i=0;i<children.length;i++) {
      const ch=children[i];
      if (ch.matches('[data-go-ui],details[data-go-card],code-block,pre,.function-block,.function-results-panel') || isProtected(ch)) continue;
      if (ch.getAttribute('data-go-answer-code')==='process' || ch.getAttribute('data-go-answer-code')==='hidden') continue;
      if (isBareJsonlBlock(ch,stepLive) || isReadyMarkerEl(ch,stepLive)) continue;
      const raw=(ch.textContent || '').trim();
      if (!raw) continue;
      const isUnreplied=/【未回复】/.test(raw);
      const isBeforeAnswer=answerIdx>0 && i<answerIdx;
      const isIntermediateProse=!stepLive && isPureToolStep && answerIdx<0;
      if (isUnreplied || isBeforeAnswer || isIntermediateProse) {
        const cleaned=raw.replace(/【未回复】\s*[:：]?\s*/g,'').trim();
        if (cleaned) extra.push(cleaned);
        if (!stepLive && !ch.hasAttribute('data-go-answer-marker')) ch.setAttribute('data-go-answer-marker','1');
      }
    }
    // Visually hide the standalone 【答复】 prefix ONLY after streaming settles (!stepLive),
    // so we NEVER split or move Angular's live Text node while tokens are still streaming into it!
    if (answerIdx>=0 && !stepLive) {
      const target=children[answerIdx];
      if (target && !target.dataset.goAnswerStripped) {
        const raw=(target.textContent || '').trim();
        if (/^【答复】\s*[:：]?$/.test(raw)) {
          target.setAttribute('data-go-answer-marker','1');
          target.dataset.goAnswerStripped='1';
        } else {
          const walker=document.createTreeWalker(target,NodeFilter.SHOW_TEXT);
          let firstText=null;
          for (let n=walker.nextNode();n;n=walker.nextNode()) {
            if (n.nodeValue && n.nodeValue.trim()) { firstText=n; break; }
          }
          if (firstText && /^\s*【答复】\s*[:：]?/.test(firstText.nodeValue)) {
            const m=firstText.nodeValue.match(/^(\s*【答复】\s*[:：]?\s*)/);
            if (m) {
              const after=firstText.splitText(m[1].length);
              const span=document.createElement('span');
              span.setAttribute('data-go-answer-marker','1');
              span.dataset.goUi='';
              firstText.parentNode.insertBefore(span,firstText);
              span.appendChild(firstText);
              if (after.nextSibling?.nodeName==='BR' && !after.nodeValue.trim()) {
                after.nextSibling.setAttribute('data-go-answer-marker','1');
              } else if (span.nextSibling?.nodeName==='BR') {
                span.nextSibling.setAttribute('data-go-answer-marker','1');
              }
              target.dataset.goAnswerStripped='1';
            }
          }
        }
      }
    }
    return extra.join('\n');
  }
  function syncIdeThoughtPill(response,stepLive,isPureToolStep=false) {
    if (!response) return;
    const thoughtEl=response.querySelector(nativeThought);
    const nativeText=extractThoughtText(thoughtEl).replace(/【未回复】\s*[:：]?\s*/g,'').trim();
    const preReplyText=collectPreReplyAndUnreplied(response,stepLive,isPureToolStep);
    const combinedText=[nativeText,preReplyText].filter(Boolean).join('\n\n');
    const hasCard=!!response.querySelector('details[data-go-card]');
    const md=responseMarkdown(response,false);
    const hasVisibleAnswer=!!(md && [...md.children].some(ch=>
      !ch.matches('code-block,pre,.function-block,[data-go-ui]') &&
      ch.getAttribute('data-go-answer-code')!=='process' &&
      ch.getAttribute('data-go-answer-code')!=='hidden' &&
      !ch.hasAttribute('data-go-answer-marker') &&
      !isBareJsonlBlock(ch,stepLive) && !isReadyMarkerEl(ch,stepLive) &&
      contentText(ch).length>0
    ));
    const mountHost=response.querySelector('.response-container-content, .presented-response-container, response-container') || response;
    let box=response.querySelector('.go-ide-thought');
    const hasThoughtSource=Boolean(thoughtEl || combinedText);
    if (!box && !hasThoughtSource && !(stepLive && !hasCard && !hasVisibleAnswer)) return;
    const updateBody=(node,fresh)=>{
      if (!fresh) return false;
      const body=node.querySelector('.go-ide-thought-body');
      if (body && body.textContent!==fresh) {
        const atBottom=(body.scrollHeight-body.scrollTop-body.clientHeight)<18;
        body.textContent=fresh;
        if (atBottom && node.dataset.goThinking==='1') body.scrollTop=body.scrollHeight;
      }
      return true;
    };
    const triggerLazyNativeThought=(node)=>{
      if (node._nativeClicked) return;
      const tEl=response.querySelector(nativeThought);
      const nativeBtn=tEl?.querySelector('button[aria-expanded="false"],[role="button"][aria-expanded="false"],button,[role="button"],summary');
      if (!nativeBtn) return;
      node._nativeClicked=true;
      try { nativeBtn.click(); } catch {}
      for (const ms of [80, 260, 650]) {
        setTimeout(()=>{
          if (!node.isConnected) return;
          const freshNative=extractThoughtText(response.querySelector(nativeThought));
          const merged=[freshNative,node._preReplyText || ''].filter(Boolean).join('\n\n');
          if (merged && merged.length>=node._lastLen) {
            node._lastLen=merged.length;
            updateBody(node,merged);
          }
        },ms);
      }
    };
    if (!box) {
      box=document.createElement('div');
      box.className='go-ide-thought';
      box.dataset.goUi='';
      const head=document.createElement('div');
      head.className='go-ide-thought-head';
      const lbl=document.createElement('span');lbl.className='go-ide-thought-label';lbl.textContent='Thinking';
      const dots=document.createElement('span');dots.className='go-ide-thought-dots';
      head.append(lbl,dots);
      const body=document.createElement('div');body.className='go-ide-thought-body';
      box.append(head,body);
      box._lastLen=0;box._lastGrowAt=Date.now();box._hadThought=hasThoughtSource;box._preReplyText='';
      mountHost.insertBefore(box,mountHost.firstChild);
    } else if (box.parentElement!==mountHost) {
      mountHost.insertBefore(box,mountHost.firstChild);
    }
    if (hasThoughtSource) box._hadThought=true;
    if (preReplyText) box._preReplyText=preReplyText;
    if (combinedText && combinedText.length!==box._lastLen) {
      if (combinedText.length>box._lastLen) box._lastGrowAt=Date.now();
      box._lastLen=combinedText.length;
      updateBody(box,combinedText);
    }
    const stillThinking=stepLive && !hasVisibleAnswer;
    const lbl=box.querySelector('.go-ide-thought-label');
    if (lbl && lbl.textContent!=='Thinking') lbl.textContent='Thinking';
    if (stillThinking) {
      if (box.dataset.goThinking!=='1') box.dataset.goThinking='1';
    } else {
      if (box.hasAttribute('data-go-thinking')) box.removeAttribute('data-go-thinking');
      const hasCollapsedNativeBtn=Boolean(thoughtEl?.querySelector('button[aria-expanded="false"],[role="button"][aria-expanded="false"]') || (thoughtEl && nativeText.length<160));
      if (box._hadThought && hasCollapsedNativeBtn) triggerLazyNativeThought(box);
      if (!box._hadThought && !combinedText) box.remove();
    }
  }
  function syncStreamingToolPreview(response,stepLive) {
    if (!response) return;
    if (!stepLive) {
      for (const p of response.querySelectorAll('details[data-go-preview="1"]')) p.remove();
      return;
    }
    const realIds=new Set([...response.querySelectorAll('details[data-go-card]:not([data-go-preview="1"])')].map(d=>d.dataset.goCard));
    const md=responseMarkdown(response,true);
    if (!md) return;
    const mountHost=response.querySelector('.response-container-content, .presented-response-container, response-container') || response;
    const msgEl=mountHost.querySelector(':scope > message-content');
    const seenKeys=new Set();
    let idx=0;
    for (const blk of md.querySelectorAll('pre,code-block')) {
      if (blk.closest(nativeThought) || blk.closest('.go-ide-step')) continue;
      const txt=(blk.querySelector('code')?.textContent || blk.textContent || '');
      if (!txt.trim()) continue;
      for (const line of txt.split(/\r?\n/)) {
        const s=line.trim();
        if (!s.startsWith('{') || !s.endsWith('}')) continue;
        try {
          const obj=JSON.parse(s);
          const rawName=obj.tool || obj.name;
          if (typeof rawName!=='string' || !rawName) continue;
          const cid=String(obj.call_id || obj.id || ('p_'+idx));
          idx++;
          if (realIds.has(cid)) {
            const oldPrev=response.querySelector(`details[data-go-preview="1"][data-go-card="${CSS.escape(cid)}"]`);
            if (oldPrev) oldPrev.remove();
            continue;
          }
          seenKeys.add(cid);
          if (response.querySelector(`details[data-go-card="${CSS.escape(cid)}"]`)) continue;
          const a=obj.args || obj.arguments || {};
          const target=a.path || a.command || a.url || a.tool || a.action || a.mode || a.task || '';
          const card=document.createElement('details');
          card.className='go-ide-step';
          card.dataset.goCard=cid;
          card.dataset.goPreview='1';
          card.dataset.goUi='';
          card.dataset.goStepState='running';
          const sum=document.createElement('summary');sum.className='go-ide-step-sum';
          const icon=document.createElement('span');icon.className='go-ide-step-icon';
          const verb=document.createElement('span');verb.className='go-ide-step-verb';verb.textContent=rawName;
          const tgt=document.createElement('span');tgt.className='go-ide-step-target';tgt.textContent=String(target).replace(/\s+/g,' ').slice(0,52);
          const meta=document.createElement('span');meta.className='go-ide-step-meta';meta.textContent='准备调用';
          sum.append(icon,verb,tgt,meta);
          card.append(sum);
          if (msgEl) mountHost.insertBefore(card,msgEl);
          else mountHost.append(card);
        } catch {}
      }
    }
    if (realIds.size>0) {
      for (const p of response.querySelectorAll('details[data-go-preview="1"]')) {
        if (realIds.has(p.dataset.goCard) || !seenKeys.has(p.dataset.goCard)) p.remove();
      }
    }
  }
  function hydrateHistoricalCards(response) {
    if (!response || response.dataset.goIdeHydrated==='1') return;
    if (response.querySelector('details[data-go-card]')) {response.dataset.goIdeHydrated='1';return;}
    const md=responseMarkdown(response,true);
    if (!md) return;
    const rawBlocks=[...md.querySelectorAll('pre,code-block')];
    if (!rawBlocks.length) {response.dataset.goIdeHydrated='1';return;}
    const calls=[];
    for (const blk of rawBlocks) {
      if (blk.closest(nativeThought)) continue;
      const txt=(blk.querySelector('code')?.textContent || blk.textContent || '').trim();
      if (!txt) continue;
      if (/^\*\*\*\s*Begin Patch/m.test(txt)) {
        const m=txt.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/);
        calls.push({name:'office.apply_patch',detail:m?m[1].trim().split(/[\\/]/).slice(-2).join('/'):'',raw:txt.slice(0,1600)});
        continue;
      }
      if (/^\*\*\*\s*Write File:/m.test(txt)) {
        const m=txt.match(/\*\*\*\s*Write File:\s*([^\r\n]+)/);
        calls.push({name:'office.files',detail:m?m[1].trim().split(/[\\/]/).slice(-2).join('/'):'',raw:txt.slice(0,1600)});
        continue;
      }
      for (const line of txt.split(/\r?\n/)) {
        const s=line.trim();
        if (!s.startsWith('{') || !s.endsWith('}')) continue;
        try {
          const obj=JSON.parse(s);
          const tname=obj.tool || obj.name;
          if (typeof tname==='string' && tname) {
            const a=obj.args || obj.arguments || {};
            const target=a.path || a.command || a.url || a.action || a.mode || a.task || '';
            calls.push({name:tname,detail:String(target).replace(/\s+/g,' ').slice(0,56),raw:JSON.stringify(obj,null,2).slice(0,1600)});
          }
        } catch {}
      }
    }
    response.dataset.goIdeHydrated='1';
    if (!calls.length) return;
    const mountHost=response.querySelector('.response-container-content, .presented-response-container, response-container') || response;
    const msgEl=mountHost.querySelector(':scope > message-content');
    for (let idx=0;idx<calls.length;idx++) {
      const c=calls[idx];
      const card=document.createElement('details');
      card.className='go-ide-step';
      card.dataset.goCard='hist_'+idx;
      card.dataset.goUi='';
      card.dataset.goStepState='done';
      const sum=document.createElement('summary');sum.className='go-ide-step-sum';
      const icon=document.createElement('span');icon.className='go-ide-step-icon';
      const verb=document.createElement('span');verb.className='go-ide-step-verb';verb.textContent=c.name;
      const tgt=document.createElement('span');tgt.className='go-ide-step-target';tgt.textContent=c.detail;
      const meta=document.createElement('span');meta.className='go-ide-step-meta';meta.textContent='完成';
      sum.append(icon,verb,tgt,meta);
      const body=document.createElement('div');body.className='go-ide-step-body';
      const pre=document.createElement('pre');pre.className='go-ide-step-pre';pre.textContent=c.raw;
      body.append(pre);
      card.append(sum,body);
      if (msgEl) mountHost.insertBefore(card,msgEl);
      else mountHost.append(card);
    }
  }
  const paintedPrefixes=new WeakMap();
  function paintGroup(group,busyRow,nextHidden,nextChainHidden,isLatestGroup) {
      const ideFlow=ws.settings().ideFlow!==false;
      const expanded=ideFlow ? false : (overrides.get(group.key) ?? !ws.settings().fold);
      const tail=group.steps.at(-1);
      const cached=busyRow&&tail?.row===busyRow&&paintedPrefixes.get(group);
      const reuse=cached&&cached.count===group.steps.length&&cached.expanded===expanded&&cached.ideFlow===ideFlow;
      if ((expanded||ideFlow)&&!reuse) restoreGroup(group);
      if (!ideFlow && !expanded && virtualizedRows.has(group.row)) {
        for (const step of group.steps) {
          if (virtualizedRows.has(step.row) && step.row.hasAttribute('data-go-folded')) nextHidden.add(step.row);
        }
        return null;
      }
      const targets=new Set(reuse?cached.targets:[]), liveTargets=new Set(reuse?cached.liveTargets:[]);
      let hasUnsettledToolCall=false;
      const isGroupGenerating=!!busyRow && group.steps.some(s=>s.row===busyRow);
      const nativeRunning=isLatestGroup && isNativeLiveRun();
      for (let i=reuse?group.steps.length-1:0;i<group.steps.length;i++) {
        const step=group.steps[i], response=step.response, isFinalStep=i===group.steps.length-1;
        if(isFinalStep&&!reuse&&isLatestGroup)
          paintedPrefixes.set(group,{count:group.steps.length,expanded,ideFlow,targets:new Set(targets),liveTargets:new Set(liveTargets)});
        if (!ideFlow && !expanded && virtualizedRows.has(step.row)) {
          if (step.row.hasAttribute('data-go-folded')) targets.add(step.row);
          continue;
        }
        if (step.row?.isConnected) {
          step.row.toggleAttribute('data-go-group-expanded',expanded);
          step.row.toggleAttribute('data-go-ide-step-row',ideFlow && !step.human);
          step.row.toggleAttribute('data-go-ide-has-next-step',ideFlow && i+1<group.steps.length && !group.steps[i+1].human);
        }
        if (!step.human && !isProtected(step.q)) targets.add(step.q);
        if (!response) {
          if (step.row?.isConnected) step.row.toggleAttribute('data-go-settled-turn',!isLatestGroup);
          if (isFinalStep && !step.human && (step.row===busyRow || isGroupGenerating || nativeRunning)) hasUnsettledToolCall=true;
          continue;
        }
        const settled=i+1<group.steps.length && !group.steps[i+1].human;
        const info=responseInfo(response);
        const stepLive=step.row===busyRow || hasInFlightCard(response) || (isFinalStep && nativeRunning);
        syncAnswerCode(response,info,isFinalStep,stepLive);
        if (ideFlow) {
          if (settled && !stepLive) hydrateHistoricalCards(response);
          syncStreamingToolPreview(response,stepLive);
          syncIdeThoughtPill(response,stepLive,settled && !info.asks);
          if (step.row?.isConnected) {
            const hasCard=!!response.querySelector('details[data-go-card]');
            const md=responseMarkdown(response,false);
            const hasFinalProse=!!(md && [...md.children].some(ch=>
              !ch.matches('code-block,pre,.function-block,.function-results-panel,[data-go-ui]') &&
              ch.getAttribute('data-go-answer-code')!=='process' &&
              ch.getAttribute('data-go-answer-code')!=='hidden' &&
              !isBareJsonlBlock(ch,stepLive) && !isReadyMarkerEl(ch,stepLive) &&
              contentText(ch).length>0
            ));
            step.row.toggleAttribute('data-go-ide-pure-tool',(settled && !info.asks) || (hasCard && !hasFinalProse));
          }
          // In IDE flow, NEVER hide the whole intermediate step row or details[data-go-card] — only hide raw protocol noise!
          const {live,hasActiveCall}=collectLiveToolTargets(response,info.asks,stepLive,true);
          for (const el of live) {targets.delete(el);liveTargets.add(el);}
          if (settled && !info.asks) {
            // Hide any stray non-answer prose/protocol blocks on pure intermediate tool steps while keeping thought pill + tool cards visible
            const md=responseMarkdown(response,false);
            if (md) {
              for (const ch of md.children) {
                if (ch.matches('[data-go-ui],details[data-go-card]') || isProtected(ch)) continue;
                if (ch.matches('code-block,pre,.function-block,.function-results-panel') || isBareJsonlBlock(ch,false) || isReadyMarkerEl(ch,false)) {
                  liveTargets.add(ch);
                }
              }
            }
          }
          if (step.row?.isConnected) {
            step.row.toggleAttribute('data-go-settled-turn',!isLatestGroup || (isFinalStep && !stepLive && !hasActiveCall));
          }
          if (isFinalStep && hasActiveCall && stepLive) hasUnsettledToolCall=true;
          continue;
        }
        const wholeTarget=(step.human || step.row===group.row)?response:step.row;
        if (settled && !info.asks && !isProtected(wholeTarget)) {
          if (step.row?.isConnected) step.row.toggleAttribute('data-go-settled-turn',!isLatestGroup);
          targets.add(wholeTarget);
          continue;
        }
        for (const el of response.querySelectorAll(nativeThought)) {
          const prot=isProtected(el);
          el.toggleAttribute('data-go-protected',prot);
          el.toggleAttribute('data-go-has-alert',hasAlertDescendant(el));
          if ((el.children.length || contentText(el)) && !prot) targets.add(el);
        }
        const parts=step.row===busyRow?finalParts(response,true):info.parts;
        for (const el of parts) if (!isProtected(el)) targets.add(el);
        const {live,hasActiveCall}=collectLiveToolTargets(response,info.asks,stepLive,false);
        for (const el of live) {targets.delete(el);liveTargets.add(el);}
        if (step.row?.isConnected) {
          step.row.toggleAttribute('data-go-settled-turn',!isLatestGroup || (isFinalStep && !stepLive && !hasActiveCall));
        }
        if (isFinalStep && hasActiveCall && stepLive) hasUnsettledToolCall=true;
      }
      const {box,prompt,toggle}=presentation(group);
      const showPrompt=group.pretty && !expanded && !group.q.querySelector('textarea,[contenteditable="true"]');
      prompt.hidden=!showPrompt;
      if (showPrompt) {
        const body=group.q.querySelector(DOM.queryTextAny+','+DOM.systemMessageContent) || group.q.querySelector(DOM.queryContent);
        const textOnly=body && !body.querySelector('button,[role="button"]') && !hasVisibleMediaPreview(body) && !isProtected(body);
        const textNodes=group.checkpoint ? [] : textOnly ? [body] : group.q.querySelectorAll(DOM.queryTextLine);
        const anchor=textNodes[0] || toggle;
        if (anchor.previousElementSibling!==prompt) anchor.before(prompt);
        // The native engine reads the original turn markers from user-query.textContent.
        setText(prompt.shadowRoot || prompt.attachShadow({mode:'open'}),group.checkpoint?'请当前 Gemini 整理本段交接摘要':group.label);
        for (const node of textNodes) nextHidden.add(node);
        if (!textNodes.length && !hasVisibleMediaPreview(group.q) && !isProtected(group.q)) nextHidden.add(group.q);
        for (const btn of group.q.querySelectorAll('button,[role="button"]')) {
          if (btn.closest(mediaPreviewHostSelector) || isProtected(btn)) continue;
          const label=(btn.getAttribute('aria-label')||'')+' '+(btn.getAttribute('title')||'');
          if (expandQueryButtonLabelPattern.test(label)) nextHidden.add(btn);
        }
      }
      if (!showPrompt && prompt.parentElement!==box) box.prepend(prompt);
      if (ideFlow) {
        toggle.hidden=true;
        box.hidden=!showPrompt || prompt.parentElement!==box;
        for (const el of targets) nextHidden.add(el);
        for (const el of liveTargets) nextChainHidden.add(el);
        return box;
      }
      toggle.onclick=()=>{
        const nextExpanded=toggle.getAttribute('aria-expanded')!=='true';
        overrides.set(group.key,nextExpanded);
        if (nextExpanded) restoreGroup(group);
        schedule();
      };
      toggle.hidden=!targets.size && !liveTargets.size && !group.pretty;
      toggle.setAttribute('aria-expanded',String(expanded));
      const steps=group.partialHead?Math.max(1,group.steps.length):Math.max(0,group.steps.length-1);
      const busy=!expanded && (hasUnsettledToolCall || (isLatestGroup && isGroupGenerating && (group.steps.length>1 || liveTargets.size>0)));
      if (busy) {
        toggle.setAttribute('data-go-busy','true');
        setText(toggle,group.steps.length>1?'处理中 · 第 '+group.steps.length+' 步':'处理中 · 正在调用工具');
      } else {
        toggle.removeAttribute('data-go-busy');
        setText(toggle,(expanded?'收起过程':'展开过程')+(steps?' · '+steps+' 步':''));
      }
      box.hidden=toggle.hidden && prompt.hidden;
      if (!expanded) {
        for (const el of targets) nextHidden.add(el);
        for (const el of liveTargets) nextChainHidden.add(el);
      }
      return box;
  }
  const historyBox=()=>document.querySelector(DOM.chatHistory);
  function nextHistoryPage(scroller,head) {
    return new Promise(resolve=>{
      const finish=changed=>{observer.disconnect();clearTimeout(timer);resolve(changed);};
      const observer=new MutationObserver(()=>{
        const first=scroller.querySelector(rowSelector);
        if (first && first!==head && (!head.id || !first.id || first.id!==head.id)) finish(true);
      });
      observer.observe(scroller,{childList:true,subtree:true});
      const timer=setTimeout(()=>finish(false),4500);
      scroller.scrollTop=0;
      scroller.dispatchEvent(new Event('scroll'));
    });
  }
  async function olderQuestions(targetId='') {
    const scroller=historyBox();
    if (loadingHistory || !scroller) return;
    const generation=historyGeneration,path=ws.route(),firstGroup=groups[0]?.row.id;
    const anchor=[...scroller.querySelectorAll(rowSelector)].find(r=>r.getBoundingClientRect().bottom>0);
    const anchorY=anchor?.getBoundingClientRect().top;
    let cancelled=false;
    const cancel=()=>{cancelled=true;};
    for (const type of ['wheel','touchstart','pointerdown','keydown']) window.addEventListener(type,cancel,{capture:true,once:true});
    loadingHistory=true;setText(navStatus,'正在载入较早提问');schedule();
    try {
      const deadline=Date.now()+45000;
      while (!cancelled && generation===historyGeneration && path===ws.route() && Date.now()<deadline) {
        const head=scroller.querySelector(rowSelector);
        if (!head) break;
        if (!await nextHistoryPage(scroller,head)) {atOldest=true;break;}
        if (cancelled || path!==ws.route()) break;
        await new Promise(resolve=>frame(resolve));
        render();
        if (targetId?document.getElementById(targetId):groups.length && groups[0].row.id!==firstGroup) break;
      }
      if (!cancelled && path===ws.route()) {
        const destination=targetId?document.getElementById(targetId):null;
        if (destination) destination.scrollIntoView({block:'start',behavior:'instant'});
        else if (anchor?.isConnected) scroller.scrollTop+=anchor.getBoundingClientRect().top-anchorY;
        setText(navStatus,targetId && !destination?'这条提问暂未载入，可再次点击。':destination?'已定位到提问。':'已核对较早提问。');
      }
    } finally {
      for (const type of ['wheel','touchstart','pointerdown','keydown']) window.removeEventListener(type,cancel,true);
      loadingHistory=false;schedule();
    }
  }
  function drawRail(isChat,rows) {
    if (!document.body) return;
    if (!rail || !rail.isConnected) {
      rail=ui('nav','go-turn-rail'); rail.setAttribute('aria-label','本对话的提问导航');
      older=ui('button','go-turn-older');older.type='button';older.textContent='↑';
      older.title='载入更早的提问';older.setAttribute('aria-label',older.title);older.onclick=()=>void olderQuestions();
      points=ui('div','go-turn-points');navStatus=ui('span','go-nav-status');navStatus.setAttribute('role','status');
      rail.append(older,points,navStatus);document.body.append(rail);trackedDots.clear();
    }
    const path=ws.route();
    const loadedById=new Map(groups.map(g=>[g.row.id || g.key,g]));
    const batch=groups.filter(g=>g.row.id && !g.partialHead).map(g=>({id:g.row.id,label:g.checkpoint?'Gemini 交接摘要':clean(g.label).slice(0,110)}));
    const stored=ws.rememberQuestions(path,batch,loadingHistory);
    const index=stored.length?stored:groups.filter(g=>!g.partialHead).map(g=>({id:g.row.id || g.key,label:g.checkpoint?'Gemini 交接摘要':g.label}));
    const partialHead=!!groups[0]?.partialHead || !!rows[0]?.querySelector(userQueryResultSelector);
    const canLoad=!!historyBox() && (partialHead || index.some(q=>!loadedById.has(q.id)) || !atOldest && rows.length>=10);
    older.hidden=!canLoad;older.disabled=loadingHistory;
    rail.hidden=!isChat || (!index.length && !canLoad);
    const live=new Set(index.map(q=>path+'|'+q.id));
    for (const [key,dot] of trackedDots) if (!live.has(key)) {dot.remove();trackedDots.delete(key);}
    index.forEach((q,position)=>{
      const key=path+'|'+q.id;
      let dot=trackedDots.get(key);
      if (!dot) {
        dot=ui('button','go-turn-dot'); dot.type='button';
        trackedDots.set(key,dot);
      }
      const label=(position+1)+' · '+clean(q.label).slice(0,110);
      if (dot.title!==label) dot.title=label;
      if (dot.getAttribute('aria-label')!==label) dot.setAttribute('aria-label',label);
      dot.onclick=()=>{
        const group=loadedById.get(q.id);
        if (group) {
          if (restoreGroup(group)) schedule();
          group.row.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
        }
        else void olderQuestions(q.id);
      };
      if (points.children[position]!==dot) points.insertBefore(dot,points.children[position] || null);
    });
  }
  function computeStickyTop() {
    const scroller=historyBox();
    if (scroller) {
      const style=getComputedStyle(scroller);
      const rect=scroller.getBoundingClientRect();
      if (/auto|scroll|overlay/.test(style.overflowY || '') && rect.top>=40 && rect.height>0) {
        return Math.min(Math.round(rect.top)+8,Math.max(8,innerHeight-80));
      }
    }
    return innerWidth<=640?56:68;
  }
  function groupBottom(group,geometry) {
    let maxBottom=-Infinity;
    for (const step of group.steps) {
      if (!step.row?.isConnected) continue;
      const b=layoutRect(step.row,geometry).bottom;
      if (b>maxBottom) maxBottom=b;
    }
    return maxBottom;
  }
  function ensureFloating() {
    if (!document.body) return null;
    if (!floating || !floating.isConnected) {
      floating=ui('button','go-turn-floating');
      floating.type='button';
      floating.hidden=true;
      floating.setAttribute('aria-expanded','true');
      floating.onclick=()=>{
        const target=floatingGroup;
        if (!target) return;
        const topLine=computeStickyTop();
        overrides.set(target.key,false);
        render();
        if (target.row.isConnected && target.row.getBoundingClientRect().top<topLine-8) {
          target.row.scrollIntoView?.({block:'start',behavior:'instant'});
        }
        syncFloating();
      };
      document.body.append(floating);
    }
    return floating;
  }
  function syncFloating(cachedSidebarWidth,geometry=new WeakMap()) {
    const el=ensureFloating();
    if (!el) return;
    const path=ws.route();
    const isChat=isChatOrDraft(path);
    if (!isChat || !groups.length) {
      if (!el.hidden) el.hidden=true;
      floatingGroup=null;
      if (el.hasAttribute('data-go-group-key')) el.removeAttribute('data-go-group-key');
      return;
    }
    if (document.hidden) return;
    let stickyTop;
    let match=null,matchParts=null,matchRect=null;
    for (const group of groups) {
      const parts=buttons.get(group.row);
      if (!parts || !parts.toggle.isConnected || parts.toggle.hidden) continue;
      if (parts.toggle.getAttribute('aria-expanded')!=='true') continue;
      stickyTop ??= computeStickyTop();
      const rect=parts.toggle.getBoundingClientRect();
      if (rect.width===0 && rect.height===0 && rect.top===0 && rect.bottom===0) continue;
      if (rect.top>=stickyTop) continue;
      if (groupBottom(group,geometry)>stickyTop+20) {
        match=group;matchParts=parts;matchRect=rect;break;
      }
    }
    if (!match) {
      if (!el.hidden) el.hidden=true;
      floatingGroup=null;
      if (el.hasAttribute('data-go-group-key')) el.removeAttribute('data-go-group-key');
      return;
    }
    const sidebarWidth=typeof cachedSidebarWidth==='number'
      ? cachedSidebarWidth
      : (document.getElementById('mcp-sidebar-shadow-host')?.getBoundingClientRect().width || 0);
    floatingGroup=match;
    const text=matchParts.toggle.textContent || '收起过程';
    setText(el,text);
    if (el.getAttribute('aria-expanded')!=='true') el.setAttribute('aria-expanded','true');
    if (el.dataset.goGroupKey!==match.key) el.dataset.goGroupKey=match.key;
    const snippet=clean(match.label).slice(0,48);
    const accessible=snippet?text+' · '+snippet:text;
    if (el.title!==accessible) el.title=accessible;
    if (el.getAttribute('aria-label')!==accessible) el.setAttribute('aria-label',accessible);
    const rightReserve=Math.round(sidebarWidth)+(innerWidth<=640?94:108);
    const rawLeft=Math.round(matchRect.left || 0);
    const maxLeft=Math.max(8,innerWidth-rightReserve-120);
    const left=Math.max(8,Math.min(rawLeft,maxLeft));
    const maxWidth=Math.max(100,innerWidth-left-rightReserve);
    const styleKey=stickyTop+'|'+left+'|'+maxWidth;
    if (styleKey!==lastFloatStyleKey) {
      lastFloatStyleKey=styleKey;
      el.style.setProperty('--go-float-top',stickyTop+'px');
      el.style.setProperty('--go-float-left',left+'px');
      el.style.setProperty('--go-float-max-width',maxWidth+'px');
    }
    if (el.hidden) el.hidden=false;
  }
  function observeLayoutTargets() {
    const sidebar=document.getElementById('mcp-sidebar-shadow-host');
    const sidenav=document.querySelector(DOM.sidenavLayout);
    const scroller=historyBox();
    if (typeof ResizeObserver==='function' && sidebarObserver &&
        (sidebar!==observedSidebar || sidenav!==observedSidenav || scroller!==observedScroller)) {
      sidebarObserver.disconnect();
      if (sidebar) sidebarObserver.observe(sidebar);
      if (sidenav) sidebarObserver.observe(sidenav);
      if (scroller) sidebarObserver.observe(scroller);
      observedSidebar=sidebar;
      observedSidenav=sidenav;
      observedScroller=scroller;
    }
    return sidebar;
  }
  function applyRightProp(width) {
    const nextRight=Math.round((width || 0)+12)+'px';
    if (nextRight!==lastRightProp) {
      lastRightProp=nextRight;
      document.documentElement.style.setProperty('--go-right',nextRight);
    }
  }
  function position() {
    const sidebar=observeLayoutTargets();
    if (document.hidden) return 0;
    const width=sidebar?.getBoundingClientRect().width || 0;
    applyRightProp(width);
    return width;
  }
  function syncLayout(geometry=new WeakMap()) {
    const sidebar=observeLayoutTargets();
    if (document.hidden) {
      if (floating && (!isChatOrDraft(ws.route()) || !groups.length)) {
        floating.hidden=true;floatingGroup=null;floating.removeAttribute('data-go-group-key');
      }
      return;
    }
    // A4-1: Batch layout reads BEFORE style/attribute writes to prevent forced synchronous reflow thrashing.
    const width=sidebar?.getBoundingClientRect().width || 0;
    let nextActiveKey='';
    if (groups.length) {
      const threshold=innerHeight*.36;
      let low=0,high=groups.length-1;
      while (low<high) {
        const mid=Math.ceil((low+high)/2);
        if (layoutRect(groups[mid].row,geometry).top<=threshold) low=mid;else high=mid-1;
      }
      nextActiveKey=groups[low].key;
    }
    syncFloating(width,geometry);
    applyRightProp(width);
    if (nextActiveKey) {
      const dot=trackedDots.get(nextActiveKey);
      if (nextActiveKey!==activeKey) trackedDots.get(activeKey)?.removeAttribute('aria-current');
      if (dot && dot.getAttribute('aria-current')!=='step') dot.setAttribute('aria-current','step');
      activeKey=nextActiveKey;
    }
  }
  const sidebarObserver=typeof ResizeObserver==='function'?new ResizeObserver(()=>{const w=position();syncFloating(w);}):null;
  const visibleGroupRows=new Set();
  const groupObserver=typeof IntersectionObserver==='function'
    ? new IntersectionObserver(entries=>{
      for (const entry of entries) {
        if (entry.isIntersecting) visibleGroupRows.add(entry.target);
        else visibleGroupRows.delete(entry.target);
      }
      if (!document.hidden && groups.length) updateActiveDotFromIntersection();
    },{rootMargin:'0px 0px -64% 0px',threshold:0})
    : null;
  let observedGroupRows=new Set();
  function observeGroupRows() {
    if (!groupObserver) return;
    const nextRows=new Set(groups.map(g=>g.row).filter(Boolean));
    for (const oldRow of observedGroupRows) {
      if (!nextRows.has(oldRow)) {groupObserver.unobserve(oldRow);visibleGroupRows.delete(oldRow);}
    }
    for (const row of nextRows) {
      if (!observedGroupRows.has(row)) groupObserver.observe(row);
    }
    observedGroupRows=nextRows;
  }
  function setActiveDotKey(key) {
    if (!key) return;
    const dot=trackedDots.get(key);
    if (key!==activeKey) trackedDots.get(activeKey)?.removeAttribute('aria-current');
    if (dot && dot.getAttribute('aria-current')!=='step') dot.setAttribute('aria-current','step');
    activeKey=key;
  }
  function updateActiveDotFromIntersection() {
    if (!groups.length || !visibleGroupRows.size) return false;
    let chosen='';
    for (let i=groups.length-1;i>=0;i--) {
      if (visibleGroupRows.has(groups[i].row)) {chosen=groups[i].key;break;}
    }
    if (!chosen) return false;
    setActiveDotKey(chosen);
    return true;
  }
  function activeDot() {
    scrolling=false;
    if (!groups.length || document.hidden) return;
    if (groupObserver && updateActiveDotFromIntersection()) return;
    const threshold=innerHeight*.36;
    let low=0,high=groups.length-1;
    while (low<high) {
      const mid=Math.ceil((low+high)/2);
      if (groups[mid].row.getBoundingClientRect().top<=threshold) low=mid;else high=mid-1;
    }
    setActiveDotKey(groups[low].key);
  }
  const SCROLL_THROTTLE_MS=60;
  let activeDotTimer=0,lastActiveDotAt=0;
  function scheduleActiveDot() {
    if (!groups.length || document.hidden) return;
    if (groupObserver && updateActiveDotFromIntersection()) return;
    const now=Date.now();
    const elapsed=now-lastActiveDotAt;
    if (lastActiveDotAt>0 && elapsed<SCROLL_THROTTLE_MS) {
      if (!activeDotTimer) {
        activeDotTimer=setTimeout(()=>{activeDotTimer=0;lastActiveDotAt=Date.now();activeDot();},SCROLL_THROTTLE_MS-elapsed);
      }
      return;
    }
    lastActiveDotAt=now;
    activeDot();
  }
  function onScroll() {
    scrolling=false;
    scheduleActiveDot();
    syncFloating();
    restoreNearbyVirtualizedOnScroll();
    scheduleVirtualizeReconcile();
  }
  function queueScrollUpdate(event) {
    if(event?.isTrusted)lastUserScrollAt=Date.now();
    if (scrolling) return;
    scrolling=true;
    frame(onScroll);
  }
  let lastIncrementalFlushAt=0, queueTimer;
  function flush() {
    scheduled=false;renderFrame=undefined;queueTimer=undefined;
    syncFoldAttr();
    if (fullRender || lastPath!==ws.route()) {fullRender=false;lastIncrementalFlushAt=0;render();return;}
    lastIncrementalFlushAt=Date.now();
    flushCount++;
    const busyRow=generating()?latestRow:null;
    paintedBusyRow=busyRow;
    const lastGroup=groups.at(-1);
    let anyExpanded=floating && !floating.hidden;
    for (const group of changedGroups) {
      const nextFold=new Set(), nextChain=new Set();
      try {
        paintGroup(group,busyRow,nextFold,nextChain,group===lastGroup);
        applyAttrSet(group.folded || new Set(),nextFold,hidden,'data-go-folded');
        applyAttrSet(group.chainHidden || new Set(),nextChain,chainHidden,'data-go-chain-hidden');
        group.folded=nextFold;
        group.chainHidden=nextChain;
        if (!anyExpanded && buttons.get(group.row)?.toggle.getAttribute('aria-expanded')==='true') anyExpanded=true;
      } catch {}
    }
    syncViewLiveAttr(isNativeLiveRun() || !!busyRow || hasInFlightCard(lastGroup?.steps?.at(-1)?.response));
    changedGroups.clear();
    if (anyExpanded) syncFloating();
    ws.context?.observe(groups,!!busyRow);
  }
  function queue() {
    if (scheduled) return;
    scheduled=true;
    // Chromium can pause animation frames in a background tab. Context accounting
    // and handoff readiness follow transcript changes even while another chat is visible.
    if (document.hidden) {
      queueTimer=setTimeout(flush,120);
      return;
    }
    const elapsed=Date.now()-lastIncrementalFlushAt;
    if (!fullRender && lastIncrementalFlushAt>0 && elapsed<120 && (isNativeLiveRun() || generating())) {
      queueTimer=setTimeout(flush,Math.max(16,120-elapsed));
      return;
    }
    renderFrame=frame(flush);
  }
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden && renderFrame!==undefined) {
      cancelAnimationFrame(renderFrame);renderFrame=undefined;scheduled=false;queue();
    } else if (!document.hidden && groups.length) {
      syncLayout();
    }
  });
  function schedule() {
    fullRender=true;
    if (queueTimer!==undefined && !document.hidden && !isNativeLiveRun() && !generating()) {
      clearTimeout(queueTimer);queueTimer=undefined;scheduled=false;
    }
    queue();
  }
  const structuralSelector='[data-call-id],[data-go-card],[role="alert"],[role="alertdialog"],[data-needs-input="true"],.function-block,.function-results-panel';
  const structuralUiAttrs=new Set(['role','data-needs-input','data-go-card','data-call-id']);
  const prePaintToolSelector='details[data-go-card],.function-block,.function-results-panel,'+nativeThought;
  function markChainHiddenNow(el,response) {
    if (!el.hasAttribute('data-go-chain-hidden')) el.setAttribute('data-go-chain-hidden','');
    chainHidden.add(el);
    const grp=response && responseGroups.get(response);
    if (grp?.chainHidden) grp.chainHidden.add(el);
  }
  function clearChainHiddenNow(el,response) {
    if (el.hasAttribute('data-go-chain-hidden')) el.removeAttribute('data-go-chain-hidden');
    chainHidden.delete(el);
    const grp=response && responseGroups.get(response);
    if (grp?.chainHidden) grp.chainHidden.delete(el);
  }
  function unhideProtectedAncestors(node,response) {
    let cur=node;
    while (cur && cur!==response && cur.nodeType===1) {
      if (cur.matches(prePaintToolSelector+',code-block,pre')) {
        cur.setAttribute('data-go-protected','');
        if (cur.matches(prePaintToolSelector)) cur.setAttribute('data-go-has-alert','');
        if (cur.matches('code-block,pre')) cur.setAttribute('data-go-reveal','');
        clearChainHiddenNow(cur,response);
      }
      if (cur.hasAttribute('data-go-folded')) {cur.removeAttribute('data-go-folded');hidden.delete(cur);}
      cur=cur.parentElement;
    }
    if (response?.hasAttribute('data-go-folded')) {response.removeAttribute('data-go-folded');hidden.delete(response);}
  }
  function inspectCodeHostNow(host,response,isLive) {
    if (!host || !host.isConnected || host.closest(nativeThought+',blockquote,details,[data-example]')) return;
    const prot=isProtected(host);
    host.toggleAttribute('data-go-protected',prot);
    if (prot || isExampleBlock(host)) {
      host.setAttribute('data-go-reveal','');
      clearChainHiddenNow(host,response);
      return;
    }
    // O(1) prefix sniff (first 256 chars) avoids copying multi-KB streaming code on every DOM batch.
    const txt=isLive?codeHostPrefix(host,256):codeHostText(host);
    if (shouldHideStreamingCode(txt,isLive)) {
      host.removeAttribute('data-go-reveal');
      markChainHiddenNow(host,response);
    } else {
      host.setAttribute('data-go-reveal','');
      clearChainHiddenNow(host,response);
    }
  }
  function inspectTextBlockNow(block,response,isLive) {
    if (!block || !block.isConnected || block.matches(own) || block.closest('pre,code-block,'+excludedMarkdownAncestors)) return;
    if (isProtected(block)) {clearChainHiddenNow(block,response);return;}
    const md=responseMarkdown(response,true);
    if (!md || !md.contains(block)) return;
    if (isBareJsonlBlock(block,isLive) || isReadyMarkerEl(block,isLive)) {
      markChainHiddenNow(block,response);
    } else if (block.hasAttribute('data-go-chain-hidden') && !block.closest('[data-go-folded]') &&
        !response.querySelector('details[data-go-card],.function-block,.function-results-panel,code-block[data-go-chain-hidden],pre[data-go-chain-hidden]')) {
      clearChainHiddenNow(block,response);
    }
  }
  function prePaintElement(el,response,isLive) {
    if (!el || el.nodeType!==1 || !response || !el.isConnected) return;
    if (el.closest(queryOrViewUiSelector)) return;
    const row=response.closest(rowSelector);
    if (row?.hasAttribute('data-go-group-expanded')) return;
    if (el.matches(protectedSelector) || el.querySelector(protectedSelector)) {
      unhideProtectedAncestors(el,response);
      if (el.matches(protectedSelector)) return;
    }
    if (el.matches(prePaintToolSelector)) {
      const prot=isProtected(el);
      el.toggleAttribute('data-go-protected',prot);
      el.toggleAttribute('data-go-has-alert',hasAlertDescendant(el));
      if (prot) clearChainHiddenNow(el,response);
      else markChainHiddenNow(el,response);
      return;
    }
    if (el.matches('code-block,pre')) {
      inspectCodeHostNow(el.closest('code-block') || el,response,isLive);
      return;
    }
    if (el.matches('p,div,li')) {
      inspectTextBlockNow(el,response,isLive);
    }
    if (el.firstElementChild) {
      const seen=new Set();
      for (const node of el.querySelectorAll(prePaintToolSelector+',code-block,pre,p,div,li')) {
        if (node.matches(prePaintToolSelector)) {
          const prot=isProtected(node);
          node.toggleAttribute('data-go-protected',prot);
          node.toggleAttribute('data-go-has-alert',hasAlertDescendant(node));
          if (prot) clearChainHiddenNow(node,response);
          else markChainHiddenNow(node,response);
        } else if (node.matches('code-block,pre')) {
          const host=node.closest('code-block') || node;
          if (!seen.has(host)) {seen.add(host);inspectCodeHostNow(host,response,isLive);}
        } else inspectTextBlockNow(node,response,isLive);
      }
    }
  }
  function prePaintMutation(m,target,isLive,seenTargets) {
    if (!ws.settings().fold) return;
    const response=target.closest(modelResponseSelector);
    if (m.type==='childList') {
      for (const node of m.addedNodes) {
        if (node.nodeType===1) {
          if (node.closest?.(queryOrViewUiSelector)) continue;
          const resp=node.matches(modelResponseSelector)?node:(response || node.closest?.(modelResponseSelector));
          if (resp) {
            prePaintElement(node,resp,isLive);
          } else if (node.matches(rowSelector) || node.querySelector?.(modelResponseSelector)) {
            for (const r of node.querySelectorAll(modelResponseSelector)) prePaintElement(r,r,isLive);
          }
        } else if (node.nodeType===3 && response) {
          const codeHost=target.closest('code-block,pre');
          const inspectTarget=codeHost?(codeHost.closest('code-block') || codeHost):target.closest('p,div,li');
          if (inspectTarget && (!seenTargets || !seenTargets.has(inspectTarget))) {
            seenTargets?.add(inspectTarget);
            if (codeHost) inspectCodeHostNow(inspectTarget,response,isLive);
            else inspectTextBlockNow(inspectTarget,response,isLive);
          }
        }
      }
      if (response) {
        const codeHost=target.closest('code-block,pre');
        const inspectTarget=codeHost?(codeHost.closest('code-block') || codeHost):target.closest('p,div,li');
        if (inspectTarget && (!seenTargets || !seenTargets.has(inspectTarget))) {
          seenTargets?.add(inspectTarget);
          if (codeHost) inspectCodeHostNow(inspectTarget,response,isLive);
          else inspectTextBlockNow(inspectTarget,response,isLive);
        }
      }
      return;
    }
    if (!response) return;
    if (m.type==='attributes') {
      prePaintElement(target,response,isLive);
    }
  }
  const EDITOR_EXCLUDE_SELECTOR=DOM.editorExclude;
  const isEditorMutationTarget=node=>{
    if (!node) return false;
    const el=node.nodeType===1?node:node.parentElement;
    if (!el) return false;
    if (el.isContentEditable) return true;
    return Boolean(el.matches?.(EDITOR_EXCLUDE_SELECTOR) || el.closest?.(EDITOR_EXCLUDE_SELECTOR));
  };
  const VIEW_OBSERVER_OPTS={subtree:true,childList:true,attributes:true,attributeFilter:['id','data-call-id','aria-label','aria-busy','role','data-needs-input','data-go-card','class']};
  const COMPOSER_ATTR_OPTS={subtree:true,attributes:true,attributeFilter:['aria-label','aria-busy','class']};
  let observedRoot=null;
  let observedComposer=null;
  let mountObserver=null;
  let wasLiveStreaming=false;
  const handleViewMutations=mutations=>{
    if (!observedRoot?.isConnected) attachScopedViewObservers();
    let hasNonEditor=false;
    for (let i=0;i<mutations.length;i++) {
      if (!isEditorMutationTarget(mutations[i].target)) {hasNonEditor=true;break;}
    }
    if (!hasNonEditor) return;
    const composerFlip=m=>m.type==='attributes'&&['aria-label','class'].includes(m.attributeName)&&
      m.target.matches?.('button')&&m.target.closest(DOM.composer);
    if(mutations.some(composerFlip)){
      const isGenerating=generating(), lastGroup=groups.at(-1);
      const live=isGenerating || isNativeLiveRun() || hasInFlightCard(lastGroup?.steps.at(-1)?.response);
      syncViewLiveAttr(live);
      if(lastGroup && paintedBusyRow!==(isGenerating?latestRow:null))changedGroups.add(lastGroup);
      if(mutations.every(composerFlip)){
        wasLiveStreaming=live;
        if(changedGroups.size)queue();
        return;
      }
    }
    let dirty=false;
    let liveCached;
    const seenPrePaint=new Set();
    const isLiveNow=()=>liveCached??=(document.documentElement?.dataset?.goNativeLive==='1' || document.documentElement?.dataset?.goViewLive==='1' || isNativeLiveRun() || generating());
    const liveNow=isLiveNow();
    if (wasLiveStreaming && !liveNow) dirty=true;
    wasLiveStreaming=liveNow;
    for (const m of mutations) {
      if (isEditorMutationTarget(m.target)) continue;
      if(composerFlip(m))continue;
      const target=m.target.nodeType===1?m.target:m.target.parentElement;
      if (!target || target.closest(viewUiRoot)) continue;
      const changedResponse=target.closest(modelResponseSelector);
      if(changedResponse){
        previousToolContexts.delete(changedResponse);
        const group=responseGroups.get(changedResponse);
        if(group&&group.steps.at(-1)?.response!==changedResponse)paintedPrefixes.delete(group);
      }
      // A4-1: Ignore internal text/attribute/non-structural mutations inside [data-go-ui] (e.g. 1Hz waiting_external timer).
      // Structural mount/unmount of cards/alerts onto model-response still fires because m.target is outside [data-go-ui].
      // Also allow details[data-go-card] > summary updates so 执行中 -> 完成 refreshes busy state promptly.
      const uiAncestor=target.closest(own);
      if (uiAncestor) {
        if (uiAncestor.matches('details[data-go-card]') && target.closest('details[data-go-card] > summary')) {
          const resp=uiAncestor.closest(modelResponseSelector);
          const grp=resp && responseGroups.get(resp);
          if (grp) {responseCache.delete(resp);changedGroups.add(grp);}
          else dirty=true;
          continue;
        }
        if (m.type==='attributes') {
          if (target!==uiAncestor || !structuralUiAttrs.has(m.attributeName)) continue;
        } else if (m.type==='childList') {
          const hasStructural=[...m.addedNodes,...m.removedNodes].some(n=>n.nodeType===1 &&
            (n.matches?.(structuralSelector) || n.querySelector?.(structuralSelector)));
          if (!hasStructural) continue;
        }
      }
      if (m.type==='attributes' && m.attributeName==='aria-busy') {
        const liveState=isNativeLiveRun() || generating();
        syncViewLiveAttr(liveState);
        if (target.getAttribute('aria-busy')!=='true') {
          const resp=target.closest(modelResponseSelector) || target.closest(rowSelector)?.querySelector(modelResponseSelector);
          if (resp) responseCache.delete(resp);
          dirty=true;
        }
        continue;
      }
      if (m.type==='attributes' && m.attributeName==='class') {
        if(target.matches(answerCodeFrames+',.code-block-decoration,.code-block-decoration-container,[data-go-answer-code]') || target.closest('[data-go-answer-code]')){
          const response=target.closest(modelResponseSelector) || target.closest(rowSelector)?.querySelector(modelResponseSelector);
          if(response){
            responseCache.delete(response);
            const group=responseGroups.get(response);
            if(group)changedGroups.add(group);
          }
        }
        if (target?.matches?.('button.send-button,button[aria-label],.function-block')) {
          if (target.matches('button')) syncViewLiveAttr(isNativeLiveRun() || generating());
          dirty=true;
        }
        continue;
      }
      if (m.type==='attributes' && m.attributeName==='aria-label') {
        if (target?.matches('button') && (/^(发送(?:消息)?|停止(?:回答|回复|生成|响应)|Send(?: message)?|Stop (?:response|generating)|使用麦克风|麦克风|Microphone|Use microphone)$|打开模式选择器|open (?:mode|model) picker/i.test(target.getAttribute('aria-label') || '') || target.closest(DOM.composer))) {
          syncViewLiveAttr(isNativeLiveRun() || generating());
          dirty=true;
        }
        continue;
      }
      if (m.type==='childList' && [...m.addedNodes,...m.removedNodes].every(n=>n.nodeType===1 && n.matches?.(viewUiRoot))) continue;
      try { prePaintMutation(m,target,isLiveNow(),seenPrePaint); } catch {}
      const budgetRow=target?.closest(rowSelector);
      // Without pre-navigation events, observe new transcript mounts even
      // when the background tab has not received its first paint.
      if (!handoffNavigation && m.type==='childList' && m.addedNodes.length && !target?.closest(queryOrMarkdownSelector)) {
        const path=ws.route();
        const remember=row=>{const query=row.querySelector(userQuerySelector);if(query)handoffNodes(row,query,path);};
        if (budgetRow) remember(budgetRow);
        else for (const node of m.addedNodes) {
          if (node.nodeType!==1) continue;
          if (node.matches(rowSelector)) remember(node);
          else for (const row of node.querySelectorAll(rowSelector)) remember(row);
        }
      }
      if (budgetRow) {
        if (virtualizedRows.has(budgetRow) && !target.closest('.go-virt-shell')) {
          restoreRow(budgetRow,{cooldown:true});
        }
        ws.context?.invalidate(budgetRow);
        if (m.type==='childList' && target===budgetRow) {
          const rowResponse=budgetRow.querySelector(modelResponseSelector);
          if (rowResponse) responseCache.delete(rowResponse);
        }
      }
      if (target?.closest(userQuerySelector)) queryCache.delete(target.closest(userQuerySelector));
      const response=target?.closest(modelResponseSelector) || (!target.closest(userQuerySelector) && budgetRow?.querySelector(modelResponseSelector));
      if (response) {
        responseCache.delete(response);
        const structural=m.type==='attributes' || [...m.addedNodes,...m.removedNodes].some(n=>n.nodeType===1 &&
          (n.matches?.(structuralSelector) || n.querySelector?.(structuralSelector)));
        // Tool call IDs, native cards, and alerts can change classification or visibility rules.
        // Ordinary streamed paragraphs only change the presentation of this turn.
        const group=responseGroups.get(response);
        if (group && !structural && target.closest(responseMdOrThoughtSelector)) {
          changedGroups.add(group);continue;
        }
      }
      if (target?.closest(rowSelector) || m.type==='childList' && [...m.addedNodes,...m.removedNodes].some(n=>n.nodeType===1 &&
          (n.matches?.(rowOrBubbleAddedSelector) || n.querySelector?.(rowSelector)))) dirty=true;
    }
    if(dirty) schedule();else if(changedGroups.size) queue();
  };
  viewObserver=new MutationObserver(handleViewMutations);
  const composerAttrObserver=new MutationObserver(handleViewMutations);
  function resolveViewObserveRoot() {
    return document.querySelector(DOM.chatWindow)
      || document.querySelector('main')
      || document.body
      || document.documentElement
      || document;
  }
  function attachScopedViewObservers() {
    const nextRoot=resolveViewObserveRoot();
    const isChatWin=nextRoot?.tagName?.toLowerCase?.()===DOM.chatWindow;
    if (nextRoot && nextRoot!==observedRoot) {
      viewObserver.disconnect();
      viewObserver.observe(nextRoot,VIEW_OBSERVER_OPTS);
      observedRoot=nextRoot;
      observedComposer=null;
    }
    const composer=document.querySelector(DOM.composer);
    if (composer && observedRoot && !observedRoot.contains?.(composer)) {
      if (composer!==observedComposer) {
        composerAttrObserver.disconnect();
        composerAttrObserver.observe(composer,COMPOSER_ATTR_OPTS);
        observedComposer=composer;
      }
    } else if (observedComposer) {
      composerAttrObserver.disconnect();
      observedComposer=null;
    }
    if (isChatWin) {
      if (mountObserver) {mountObserver.disconnect();mountObserver=null;}
    } else if (!mountObserver && (document.documentElement || document)) {
      mountObserver=new MutationObserver(muts=>{
        for (let i=0;i<muts.length;i++) {
          const m=muts[i];
          if (isEditorMutationTarget(m.target) || !m.addedNodes?.length) continue;
          for (let j=0;j<m.addedNodes.length;j++) {
            const n=m.addedNodes[j];
            if (n.nodeType!==1) continue;
            const tag=n.tagName?.toLowerCase?.();
            if (tag===DOM.chatWindow || tag==='main' || tag===DOM.inputArea || n.classList?.contains?.(DOM.inputAreaClass) || n.querySelector?.(observeMountSelector)) {
              attachScopedViewObservers();
              return;
            }
          }
        }
      });
      mountObserver.observe(document.documentElement || document,{childList:true,subtree:true});
    }
  }
  attachScopedViewObservers();
  document.addEventListener('scroll',queueScrollUpdate,true);
  document.addEventListener('focusout',e=>{if(e.target.closest?.('.ql-editor'))scheduleVirtualizeReconcile();},true);
  window.addEventListener('resize',()=>{syncLayout();scheduleVirtualizeReconcile();});
  window.addEventListener('pagehide',()=>{clearVirtualizationCache({restoreConnected:false});});
  window.addEventListener('popstate',()=>{attachScopedViewObservers();schedule();});
  window.addEventListener('gemini-office:native-state',schedule);
  window.addEventListener('gemini-office:native-phase',()=>{syncFoldAttr();syncViewLiveAttr(isNativeLiveRun() || generating());schedule();});
  document.addEventListener('gemini-office:route',()=>{attachScopedViewObservers();if(!syncingRoute) schedule();});
  ws.onChange(()=>{syncFoldAttr();schedule();},'conversation');
  document.addEventListener('DOMContentLoaded',()=>{attachScopedViewObservers();syncFoldAttr();schedule();},{once:true});
  void ws.ready.then(()=>{attachScopedViewObservers();syncFoldAttr();schedule();});
})();
