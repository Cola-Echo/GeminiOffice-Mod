// Gemini Office shared browser DOM kernel (Wave 2 Slice 2C).
// Zero-dependency, CSP/TrustedTypes-safe (no eval, no innerHTML, no inline style attributes; CSSOM only).
// Loadable as: MV3 service worker importScripts, content script (isolated world) via chrome.scripting files,
// Node ESM side-effect import (work-browser.mjs) and Playwright page.evaluate(kernel.<pageFn>, arg).
//
// Every "page function" below is SELF-CONTAINED (no references to outer scope) so it can be serialized by
// chrome.scripting.executeScript({func}) and Playwright evaluate(fn) without losing behaviour.
(function(root,factory){
  const kernel=factory();
  if (typeof module==='object' && module && module.exports) module.exports=kernel;
  if (root) {
    const prev=root.GeminiOfficeDomKernel;
    if (!prev || prev.version!==kernel.version) {
      try {Object.defineProperty(root,'GeminiOfficeDomKernel',{value:kernel,configurable:true,writable:true,enumerable:false});}
      catch {root.GeminiOfficeDomKernel=kernel;}
    }
  }
})(typeof globalThis!=='undefined'?globalThis:(typeof self!=='undefined'?self:this),function(){
  'use strict';
  const VERSION='2c.1';
  const SOM_OVERLAY_ID='__go_som_overlay__';
  const PRIVACY_MASK_ID='__go_privacy_mask__';
  const DIALOG_BRIDGE_KEY='__goDialogBridge__';
  const DEFAULT_IRREVERSIBLE_SUBMIT_HINT=/(?:确认|立即|最终)提交|提交(?:订单|审批|申请|表单|单据|支付|付款|发布|报销|采购|工单|审核|财务)|确认发送|立即发送|发送(?:消息|邮件|通知|短信|红包|给)?(?=$|[\s!！])|发红包|发布|审批通过|批准|同意并提交|(?:立即|确认|提交|完成|执行)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|永久删除|彻底删除|永久注销|注销(?!登录)|销户|销毁|清空(?:全部|所有|数据)|卸载|格式化|\b(?:place\s+order|submit\s+(?:order|payment|form|approval|request|application)|confirm\s+(?:payment|transfer|order|checkout|submit|send)|pay\s+now|wire\s+transfer|send(?:\s+(?:message|email|mail|now|payment|money|funds))?(?=$|[\s!.,])|publish|approve|permanently\s+delete|close\s+account|revoke|uninstall|factory\s+reset)\b/i;

  // ---------------------------------------------------------------------------------------------
  // (a) Rich-editor adapter: ProseMirror / Quill 2 / Slate / Lexical / Monaco / CodeMirror 5+6
  // ---------------------------------------------------------------------------------------------
  function detectRichEditor(el) {
    if (!el || el.nodeType!==1) return null;
    const up=(node,test)=>{
      for (let cur=node,depth=0;cur && depth<40;depth++) {
        if (cur.nodeType===1 && test(cur)) return cur;
        cur=cur.parentElement || (cur.getRootNode && cur.getRootNode()!==cur ? cur.getRootNode().host : null) || null;
      }
      return null;
    };
    const has=(node,cls)=>Boolean(node && node.classList && node.classList.contains(cls));
    const attr=(node,name)=>node && node.getAttribute ? node.getAttribute(name) : null;
    const monaco=up(el,n=>has(n,'monaco-editor'));
    if (monaco) {
      const input=monaco.querySelector && (monaco.querySelector('textarea.inputarea') || monaco.querySelector('textarea'));
      return {kind:'monaco',root:monaco,input:input || el};
    }
    const cm6=up(el,n=>has(n,'cm-editor'));
    if (cm6) return {kind:'codemirror6',root:cm6,input:(cm6.querySelector && cm6.querySelector('.cm-content')) || el};
    const cm5=up(el,n=>has(n,'CodeMirror'));
    if (cm5) return {kind:'codemirror5',root:cm5,input:(cm5.querySelector && cm5.querySelector('textarea')) || el};
    const dom=(typeof globalThis!=='undefined' && globalThis.GeminiOfficeDOM) || null;
    const qlEditorClass=(dom && typeof dom.qlEditorClass==='string' && dom.qlEditorClass) || 'ql-editor';
    const qlContainerClass=(dom && typeof dom.qlContainer==='string' && dom.qlContainer.replace(/^\./,'')) || 'ql-container';
    const quill=up(el,n=>has(n,qlEditorClass));
    if (quill) return {kind:'quill',root:quill,container:up(quill,n=>has(n,qlContainerClass)) || quill.parentElement,input:quill};
    const lexical=up(el,n=>attr(n,'data-lexical-editor')==='true');
    if (lexical) return {kind:'lexical',root:lexical,input:lexical};
    const slate=up(el,n=>attr(n,'data-slate-editor')==='true');
    if (slate) return {kind:'slate',root:slate,input:slate};
    const pm=up(el,n=>has(n,'ProseMirror'));
    if (pm) return {kind:'prosemirror',root:pm,input:pm};
    return null;
  }

  // Serializable variant (string|null) for Playwright/executeScript callers that cannot receive DOM nodes.
  function richEditorKind(el) {
    if (!el || el.nodeType!==1) return null;
    const dom=(typeof globalThis!=='undefined' && globalThis.GeminiOfficeDOM) || null;
    const qlEditorClass=(dom && typeof dom.qlEditorClass==='string' && dom.qlEditorClass) || 'ql-editor';
    for (let cur=el,depth=0;cur && depth<40;depth++) {
      if (cur.nodeType===1) {
        const cl=cur.classList;
        if (cl && cl.contains('monaco-editor')) return 'monaco';
        if (cl && cl.contains('cm-editor')) return 'codemirror6';
        if (cl && cl.contains('CodeMirror')) return 'codemirror5';
        if (cl && cl.contains(qlEditorClass)) return 'quill';
        const ga=cur.getAttribute ? n=>cur.getAttribute(n) : ()=>null;
        if (ga('data-lexical-editor')==='true') return 'lexical';
        if (ga('data-slate-editor')==='true') return 'slate';
        if (cl && cl.contains('ProseMirror')) return 'prosemirror';
      }
      cur=cur.parentElement || (cur.getRootNode && cur.getRootNode()!==cur ? cur.getRootNode().host : null) || null;
    }
    return null;
  }

  function readRichText(el) {
    if (!el || el.nodeType!==1) return null;
    const up=(node,test)=>{
      for (let cur=node,depth=0;cur && depth<40;depth++) {
        if (cur.nodeType===1 && test(cur)) return cur;
        cur=cur.parentElement || (cur.getRootNode && cur.getRootNode()!==cur ? cur.getRootNode().host : null) || null;
      }
      return null;
    };
    const has=(node,cls)=>Boolean(node && node.classList && node.classList.contains(cls));
    const clean=s=>String(s==null?'':s).replace(/[\u200b\ufeff]/g,'').replace(/\u00a0/g,' ').replace(/\r\n?/g,'\n');
    const text=n=>clean(n ? (n.innerText!=null && n.innerText!=='' ? n.innerText : n.textContent) : '');
    const monaco=up(el,n=>has(n,'monaco-editor'));
    if (monaco) {
      try {
        const eds=globalThis.monaco && globalThis.monaco.editor && typeof globalThis.monaco.editor.getEditors==='function' ? globalThis.monaco.editor.getEditors() : [];
        for (const ed of eds) {
          const dom=ed.getDomNode && ed.getDomNode();
          if (dom && (dom===monaco || dom.contains(monaco) || monaco.contains(dom))) return clean(ed.getValue());
        }
      } catch {}
      const lines=monaco.querySelectorAll ? [...monaco.querySelectorAll('.view-line')] : [];
      return lines.map(text).join('\n');
    }
    const cm6=up(el,n=>has(n,'cm-editor'));
    if (cm6) {
      const content=cm6.querySelector && cm6.querySelector('.cm-content');
      try {
        const view=(content && content.cmView && content.cmView.view) || (cm6.cmView && cm6.cmView.view);
        if (view && view.state && view.state.doc) return clean(view.state.doc.toString());
      } catch {}
      const lines=cm6.querySelectorAll ? [...cm6.querySelectorAll('.cm-line')] : [];
      return lines.length ? lines.map(text).join('\n') : text(content);
    }
    const cm5=up(el,n=>has(n,'CodeMirror'));
    if (cm5) {
      try {if (cm5.CodeMirror && typeof cm5.CodeMirror.getValue==='function') return clean(cm5.CodeMirror.getValue());} catch {}
      const lines=cm5.querySelectorAll ? [...cm5.querySelectorAll('.CodeMirror-line')] : [];
      return lines.map(text).join('\n');
    }
    const dom=(typeof globalThis!=='undefined' && globalThis.GeminiOfficeDOM) || null;
    const qlEditorClass=(dom && typeof dom.qlEditorClass==='string' && dom.qlEditorClass) || 'ql-editor';
    const qlContainerClass=(dom && typeof dom.qlContainer==='string' && dom.qlContainer.replace(/^\./,'')) || 'ql-container';
    const quill=up(el,n=>has(n,qlEditorClass));
    if (quill) {
      try {
        const container=up(quill,n=>has(n,qlContainerClass)) || quill.parentElement;
        const q=(container && container.__quill) || quill.__quill || (globalThis.Quill && typeof globalThis.Quill.find==='function' ? globalThis.Quill.find(container) : null);
        if (q && typeof q.getText==='function') return clean(q.getText()).replace(/\n$/,'');
      } catch {}
      const blocks=quill.children ? [...quill.children] : [];
      return blocks.length ? blocks.map(text).join('\n') : text(quill);
    }
    const block=up(el,n=>n.getAttribute && (n.getAttribute('data-lexical-editor')==='true' || n.getAttribute('data-slate-editor')==='true')) ||
      up(el,n=>has(n,'ProseMirror'));
    if (block) {
      const kids=block.children ? [...block.children] : [];
      if (kids.length>1 && kids.every(k=>/^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE|UL|OL)$/.test(k.tagName))) return kids.map(text).join('\n');
      return text(block);
    }
    return text(el);
  }

  async function setRichText(el,opts) {
    const value=String(opts && opts.value!=null ? opts.value : '');
    const append=Boolean(opts && opts.append===true);
    const timeoutMs=Math.min(Math.max(50,Number(opts && opts.timeout_ms) || 400),2000);
    const clean=s=>String(s==null?'':s).replace(/[\u200b\ufeff]/g,'').replace(/\u00a0/g,' ').replace(/\r\n?/g,'\n');
    const norm=s=>clean(s).replace(/[ \t]+\n/g,'\n').replace(/\n+$/,'');
    const up=(node,test)=>{
      for (let cur=node,depth=0;cur && depth<40;depth++) {
        if (cur.nodeType===1 && test(cur)) return cur;
        cur=cur.parentElement || (cur.getRootNode && cur.getRootNode()!==cur ? cur.getRootNode().host : null) || null;
      }
      return null;
    };
    const has=(node,cls)=>Boolean(node && node.classList && node.classList.contains(cls));
    const attr=(node,name)=>node && node.getAttribute ? node.getAttribute(name) : null;
    const text=n=>clean(n ? (n.innerText!=null && n.innerText!=='' ? n.innerText : n.textContent) : '');
    if (!el || el.nodeType!==1) return {ok:false,dispatched:false,error:'not_element'};
    let kind=null,rootEl=null,input=el,container=null;
    const monacoEl=up(el,n=>has(n,'monaco-editor'));
    const cm6El=!monacoEl && up(el,n=>has(n,'cm-editor'));
    const cm5El=!monacoEl && !cm6El && up(el,n=>has(n,'CodeMirror'));
    const dom=(typeof globalThis!=='undefined' && globalThis.GeminiOfficeDOM) || null;
    const qlEditorClass=(dom && typeof dom.qlEditorClass==='string' && dom.qlEditorClass) || 'ql-editor';
    const qlContainerClass=(dom && typeof dom.qlContainer==='string' && dom.qlContainer.replace(/^\./,'')) || 'ql-container';
    const quillEl=!monacoEl && !cm6El && !cm5El && up(el,n=>has(n,qlEditorClass));
    if (monacoEl) {kind='monaco';rootEl=monacoEl;input=monacoEl.querySelector('textarea.inputarea') || monacoEl.querySelector('textarea') || el;}
    else if (cm6El) {kind='codemirror6';rootEl=cm6El;input=cm6El.querySelector('.cm-content') || el;}
    else if (cm5El) {kind='codemirror5';rootEl=cm5El;input=cm5El.querySelector('textarea') || el;}
    else if (quillEl) {kind='quill';rootEl=quillEl;container=up(quillEl,n=>has(n,qlContainerClass)) || quillEl.parentElement;input=quillEl;}
    else {
      const lex=up(el,n=>attr(n,'data-lexical-editor')==='true');
      const sl=!lex && up(el,n=>attr(n,'data-slate-editor')==='true');
      const pm=!lex && !sl && up(el,n=>has(n,'ProseMirror'));
      if (lex) {kind='lexical';rootEl=lex;}
      else if (sl) {kind='slate';rootEl=sl;}
      else if (pm) {kind='prosemirror';rootEl=pm;}
      input=rootEl || el;
    }
    if (!kind) return {ok:false,dispatched:false,error:'not_rich_editor'};
    const findMonaco=()=>{
      try {
        const eds=globalThis.monaco && globalThis.monaco.editor && typeof globalThis.monaco.editor.getEditors==='function' ? globalThis.monaco.editor.getEditors() : [];
        for (const ed of eds) {
          const dom=ed.getDomNode && ed.getDomNode();
          if (dom && (dom===rootEl || dom.contains(rootEl) || rootEl.contains(dom))) return ed;
        }
      } catch {}
      return null;
    };
    const cmView=()=>{
      try {
        const content=rootEl.querySelector('.cm-content');
        return (content && content.cmView && content.cmView.view) || (rootEl.cmView && rootEl.cmView.view) || null;
      } catch {return null;}
    };
    const quillApi=()=>{
      try {
        return (container && container.__quill) || rootEl.__quill ||
          (globalThis.Quill && typeof globalThis.Quill.find==='function' ? globalThis.Quill.find(container) : null) || null;
      } catch {return null;}
    };
    const read=()=>{
      try {
        if (kind==='monaco') {
          const ed=findMonaco();
          if (ed) return clean(ed.getValue());
          return [...rootEl.querySelectorAll('.view-line')].map(text).join('\n');
        }
        if (kind==='codemirror6') {
          const v=cmView();
          if (v && v.state && v.state.doc) return clean(v.state.doc.toString());
          const lines=[...rootEl.querySelectorAll('.cm-line')];
          return lines.length ? lines.map(text).join('\n') : text(input);
        }
        if (kind==='codemirror5') {
          if (rootEl.CodeMirror && typeof rootEl.CodeMirror.getValue==='function') return clean(rootEl.CodeMirror.getValue());
          return [...rootEl.querySelectorAll('.CodeMirror-line')].map(text).join('\n');
        }
        if (kind==='quill') {
          const q=quillApi();
          if (q && typeof q.getText==='function') return clean(q.getText()).replace(/\n$/,'');
          const blocks=[...rootEl.children];
          return blocks.length ? blocks.map(text).join('\n') : text(rootEl);
        }
        const kids=[...(rootEl.children || [])];
        if (kids.length>1 && kids.every(k=>/^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE|UL|OL)$/.test(k.tagName))) return kids.map(text).join('\n');
        return text(rootEl);
      } catch {return '';}
    };
    const prior=read();
    const expected=append ? prior+value : value;
    const settle=async()=>{
      const until=Date.now()+timeoutMs;
      for (;;) {
        await new Promise(r=>setTimeout(r,16));
        if (norm(read())===norm(expected) || Date.now()>=until) return;
      }
    };
    const done=(via,dispatched=true)=>{
      const got=read();
      const ok=norm(got)===norm(expected);
      return {ok,kind,via,dispatched,value:got,...(ok?{}:{error:'readback_mismatch',expected:expected.slice(0,500)})};
    };
    // 1. Native editor API (MAIN world: work surface / Playwright evaluate). Preserves model/undo state.
    try {
      if (kind==='monaco') {
        const ed=findMonaco();
        const model=ed && ed.getModel && ed.getModel();
        if (model) {
          const range=model.getFullModelRange();
          if (append) {
            const end={startLineNumber:range.endLineNumber,startColumn:range.endColumn,endLineNumber:range.endLineNumber,endColumn:range.endColumn};
            ed.executeEdits('gemini-office',[{range:end,text:value,forceMoveMarkers:true}]);
          } else {
            ed.executeEdits('gemini-office',[{range,text:value,forceMoveMarkers:true}]);
          }
          if (typeof ed.pushUndoStop==='function') ed.pushUndoStop();
          await settle();
          return done('monaco_api');
        }
      } else if (kind==='codemirror6') {
        const v=cmView();
        if (v && typeof v.dispatch==='function' && v.state && v.state.doc) {
          const len=v.state.doc.length;
          v.dispatch(append ? {changes:{from:len,insert:value},userEvent:'input'} : {changes:{from:0,to:len,insert:value},userEvent:'input'});
          await settle();
          return done('codemirror6_api');
        }
      } else if (kind==='codemirror5') {
        const cm=rootEl.CodeMirror;
        if (cm && typeof cm.setValue==='function') {
          if (append && typeof cm.replaceRange==='function' && typeof cm.posFromIndex==='function') cm.replaceRange(value,cm.posFromIndex(cm.getValue().length));
          else cm.setValue(value);
          await settle();
          return done('codemirror5_api');
        }
      } else if (kind==='quill') {
        const q=quillApi();
        if (q && typeof q.setText==='function') {
          if (append && typeof q.insertText==='function') q.insertText(Math.max(0,(q.getLength ? q.getLength() : 1)-1),value,'user');
          else q.setText(value,'user');
          await settle();
          return done('quill_api');
        }
      }
    } catch (error) {
      return {ok:false,kind,dispatched:true,via:kind+'_api',error:'editor_api_failed:'+String(error && error.message || error).slice(0,160)};
    }
    // 2. Selection + InputEvent path (isolated world / no API): editors observe beforeinput/input natively.
    if (kind==='monaco' && !append && norm(prior)!=='') {
      // Without the editor API we cannot select the full model; never corrupt the textarea mirror.
      return {ok:false,kind,dispatched:false,via:'none',error:'rich_editor_api_unavailable'};
    }
    const doc=input.ownerDocument || document;
    const win=doc.defaultView || globalThis;
    let nativeInput=false;
    const onInput=()=>{nativeInput=true;};
    try {input.addEventListener('input',onInput,true);} catch {}
    let via='execCommand';
    try {
      if (typeof input.focus==='function') input.focus({preventScroll:true});
      if (input.tagName==='TEXTAREA' || input.tagName==='INPUT') {
        const n=String(input.value || '').length;
        try {input.setSelectionRange(append?n:0,n);} catch {}
      } else if (typeof win.getSelection==='function' && typeof doc.createRange==='function') {
        const sel=win.getSelection();
        const range=doc.createRange();
        range.selectNodeContents(kind==='codemirror6' ? input : (rootEl || input));
        if (append) range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      let accepted=false;
      if (typeof doc.execCommand==='function') {
        try {accepted=value==='' ? doc.execCommand('delete',false,null) : doc.execCommand('insertText',false,value);} catch {accepted=false;}
      }
      if (!accepted && !nativeInput) {
        via='beforeinput';
        const InputEv=win.InputEvent || globalThis.InputEvent;
        if (typeof InputEv==='function') {
          const ev=new InputEv('beforeinput',{bubbles:true,cancelable:true,composed:true,
            inputType:value===''?'deleteContentBackward':(append?'insertText':'insertReplacementText'),data:value||null});
          const notCancelled=input.dispatchEvent(ev);
          if (notCancelled) {
            // Editor did not handle beforeinput: plain contenteditable fallback via Selection API (never textContent).
            try {
              const sel=win.getSelection && win.getSelection();
              if (sel && sel.rangeCount) {
                const range=sel.getRangeAt(0);
                range.deleteContents();
                if (value) range.insertNode(doc.createTextNode(value));
                via='selection_range';
                input.dispatchEvent(new InputEv('input',{bubbles:true,composed:true,inputType:'insertText',data:value||null}));
              }
            } catch {}
          }
        }
      }
    } finally {
      try {input.removeEventListener('input',onInput,true);} catch {}
    }
    await settle();
    return done(via);
  }

  // Self-contained MAIN-world rich-editor bridge for Daily chrome.scripting.executeScript({world:'MAIN'}).
  // Locates the temporary [data-go-rich-target="<token>"] element across light + shadow DOM, removes the
  // attribute in finally, and invokes native Monaco / CodeMirror 5+6 / Quill / ProseMirror / Slate / Lexical APIs.
  async function setRichTextByMarker(token,opts) {
    const tok=String(token || '');
    if (!tok || typeof document==='undefined') return {ok:false,dispatched:false,error:'invalid_marker'};
    const findMarked=()=>{
      const sel='[data-go-rich-target]';
      const checkRoot=r=>{
        try {
          for (const n of r.querySelectorAll(sel)) {
            if (n.getAttribute && n.getAttribute('data-go-rich-target')===tok) return n;
          }
        } catch {}
        return null;
      };
      const direct=checkRoot(document);
      if (direct) return direct;
      const roots=[document],seen=new Set([document]);
      for (let i=0;i<roots.length && roots.length<256;i++) {
        try {
          const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
          for (let n=tw.nextNode();n && roots.length<256;n=tw.nextNode()) {
            if (n.shadowRoot && !seen.has(n.shadowRoot)) {
              seen.add(n.shadowRoot);roots.push(n.shadowRoot);
              const hit=checkRoot(n.shadowRoot);
              if (hit) return hit;
            }
          }
        } catch {}
      }
      return null;
    };
    const el=findMarked();
    if (!el) return {ok:false,dispatched:false,error:'rich_target_not_found'};
    try {
      const value=String(opts && opts.value!=null ? opts.value : '');
      const append=Boolean(opts && opts.append===true);
      const timeoutMs=Math.min(Math.max(50,Number(opts && opts.timeout_ms) || 400),2000);
      const clean=s=>String(s==null?'':s).replace(/[\u200b\ufeff]/g,'').replace(/\u00a0/g,' ').replace(/\r\n?/g,'\n');
      const norm=s=>clean(s).replace(/[ \t]+\n/g,'\n').replace(/\n+$/,'');
      const up=(node,test)=>{
        for (let cur=node,depth=0;cur && depth<40;depth++) {
          if (cur.nodeType===1 && test(cur)) return cur;
          cur=cur.parentElement || (cur.getRootNode && cur.getRootNode()!==cur ? cur.getRootNode().host : null) || null;
        }
        return null;
      };
      const has=(node,cls)=>Boolean(node && node.classList && node.classList.contains(cls));
      const attr=(node,name)=>node && node.getAttribute ? node.getAttribute(name) : null;
      const text=n=>clean(n ? (n.innerText!=null && n.innerText!=='' ? n.innerText : n.textContent) : '');
      let kind=null,rootEl=null,input=el,container=null;
      const monacoEl=up(el,n=>has(n,'monaco-editor'));
      const cm6El=!monacoEl && up(el,n=>has(n,'cm-editor'));
      const cm5El=!monacoEl && !cm6El && up(el,n=>has(n,'CodeMirror'));
      const dom=(typeof globalThis!=='undefined' && globalThis.GeminiOfficeDOM) || null;
      const qlEditorClass=(dom && typeof dom.qlEditorClass==='string' && dom.qlEditorClass) || 'ql-editor';
      const qlContainerClass=(dom && typeof dom.qlContainer==='string' && dom.qlContainer.replace(/^\./,'')) || 'ql-container';
      const quillEl=!monacoEl && !cm6El && !cm5El && up(el,n=>has(n,qlEditorClass));
      if (monacoEl) {kind='monaco';rootEl=monacoEl;input=monacoEl.querySelector('textarea.inputarea') || monacoEl.querySelector('textarea') || el;}
      else if (cm6El) {kind='codemirror6';rootEl=cm6El;input=cm6El.querySelector('.cm-content') || el;}
      else if (cm5El) {kind='codemirror5';rootEl=cm5El;input=cm5El.querySelector('textarea') || el;}
      else if (quillEl) {kind='quill';rootEl=quillEl;container=up(quillEl,n=>has(n,qlContainerClass)) || quillEl.parentElement;input=quillEl;}
      else {
        const lex=up(el,n=>attr(n,'data-lexical-editor')==='true');
        const sl=!lex && up(el,n=>attr(n,'data-slate-editor')==='true');
        const pm=!lex && !sl && up(el,n=>has(n,'ProseMirror'));
        if (lex) {kind='lexical';rootEl=lex;}
        else if (sl) {kind='slate';rootEl=sl;}
        else if (pm) {kind='prosemirror';rootEl=pm;}
        input=rootEl || el;
      }
      if (!kind) return {ok:false,dispatched:false,error:'not_rich_editor'};
      const findMonaco=()=>{
        try {
          const eds=globalThis.monaco && globalThis.monaco.editor && typeof globalThis.monaco.editor.getEditors==='function' ? globalThis.monaco.editor.getEditors() : [];
          for (const ed of eds) {
            const dom=ed.getDomNode && ed.getDomNode();
            if (dom && (dom===rootEl || dom.contains(rootEl) || rootEl.contains(dom))) return ed;
          }
        } catch {}
        return null;
      };
      const cmView=()=>{
        try {
          const content=rootEl.querySelector('.cm-content');
          return (content && content.cmView && content.cmView.view) || (rootEl.cmView && rootEl.cmView.view) || null;
        } catch {return null;}
      };
      const quillApi=()=>{
        try {
          return (container && container.__quill) || rootEl.__quill ||
            (globalThis.Quill && typeof globalThis.Quill.find==='function' ? globalThis.Quill.find(container) : null) || null;
        } catch {return null;}
      };
      const read=()=>{
        try {
          if (kind==='monaco') {
            const ed=findMonaco();
            if (ed) return clean(ed.getValue());
            return [...rootEl.querySelectorAll('.view-line')].map(text).join('\n');
          }
          if (kind==='codemirror6') {
            const v=cmView();
            if (v && v.state && v.state.doc) return clean(v.state.doc.toString());
            const lines=[...rootEl.querySelectorAll('.cm-line')];
            return lines.length ? lines.map(text).join('\n') : text(input);
          }
          if (kind==='codemirror5') {
            if (rootEl.CodeMirror && typeof rootEl.CodeMirror.getValue==='function') return clean(rootEl.CodeMirror.getValue());
            return [...rootEl.querySelectorAll('.CodeMirror-line')].map(text).join('\n');
          }
          if (kind==='quill') {
            const q=quillApi();
            if (q && typeof q.getText==='function') return clean(q.getText()).replace(/\n$/,'');
            const blocks=[...rootEl.children];
            return blocks.length ? blocks.map(text).join('\n') : text(rootEl);
          }
          const kids=[...(rootEl.children || [])];
          if (kids.length>1 && kids.every(k=>/^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE|UL|OL)$/.test(k.tagName))) return kids.map(text).join('\n');
          return text(rootEl);
        } catch {return '';}
      };
      const prior=read();
      const expected=append ? prior+value : value;
      const settle=async()=>{
        const until=Date.now()+timeoutMs;
        for (;;) {
          await new Promise(r=>setTimeout(r,16));
          if (norm(read())===norm(expected) || Date.now()>=until) return;
        }
      };
      const done=(via,dispatched=true)=>{
        const got=read();
        const ok=norm(got)===norm(expected);
        return {ok,kind,via,dispatched,value:got,...(ok?{}:{error:'readback_mismatch',expected:expected.slice(0,500)})};
      };
      try {
        if (kind==='monaco') {
          const ed=findMonaco();
          const model=ed && ed.getModel && ed.getModel();
          if (model) {
            const range=model.getFullModelRange();
            if (append) {
              const end={startLineNumber:range.endLineNumber,startColumn:range.endColumn,endLineNumber:range.endLineNumber,endColumn:range.endColumn};
              ed.executeEdits('gemini-office',[{range:end,text:value,forceMoveMarkers:true}]);
            } else {
              ed.executeEdits('gemini-office',[{range,text:value,forceMoveMarkers:true}]);
            }
            if (typeof ed.pushUndoStop==='function') ed.pushUndoStop();
            await settle();
            return done('monaco_api');
          }
        } else if (kind==='codemirror6') {
          const v=cmView();
          if (v && typeof v.dispatch==='function' && v.state && v.state.doc) {
            const len=v.state.doc.length;
            v.dispatch(append ? {changes:{from:len,insert:value},userEvent:'input'} : {changes:{from:0,to:len,insert:value},userEvent:'input'});
            await settle();
            return done('codemirror6_api');
          }
        } else if (kind==='codemirror5') {
          const cm=rootEl.CodeMirror;
          if (cm && typeof cm.setValue==='function') {
            if (append && typeof cm.replaceRange==='function' && typeof cm.posFromIndex==='function') cm.replaceRange(value,cm.posFromIndex(cm.getValue().length));
            else cm.setValue(value);
            await settle();
            return done('codemirror5_api');
          }
        } else if (kind==='quill') {
          const q=quillApi();
          if (q && typeof q.setText==='function') {
            if (append && typeof q.insertText==='function') q.insertText(Math.max(0,(q.getLength ? q.getLength() : 1)-1),value,'user');
            else q.setText(value,'user');
            await settle();
            return done('quill_api');
          }
        }
      } catch (error) {
        return {ok:false,kind,dispatched:true,via:kind+'_api',error:'editor_api_failed:'+String(error && error.message || error).slice(0,160)};
      }
      if (kind==='monaco' && !append && norm(prior)!=='') {
        return {ok:false,kind,dispatched:false,via:'none',error:'rich_editor_api_unavailable'};
      }
      const doc=input.ownerDocument || document;
      const win=doc.defaultView || globalThis;
      let nativeInput=false;
      const onInput=()=>{nativeInput=true;};
      try {input.addEventListener('input',onInput,true);} catch {}
      let via='execCommand';
      try {
        if (typeof input.focus==='function') input.focus({preventScroll:true});
        if (input.tagName==='TEXTAREA' || input.tagName==='INPUT') {
          const n=String(input.value || '').length;
          try {input.setSelectionRange(append?n:0,n);} catch {}
        } else if (typeof win.getSelection==='function' && typeof doc.createRange==='function') {
          const sel=win.getSelection();
          const range=doc.createRange();
          range.selectNodeContents(kind==='codemirror6' ? input : (rootEl || input));
          if (append) range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        let accepted=false;
        if (typeof doc.execCommand==='function') {
          try {accepted=value==='' ? doc.execCommand('delete',false,null) : doc.execCommand('insertText',false,value);} catch {accepted=false;}
        }
        if (!accepted && !nativeInput) {
          via='beforeinput';
          const InputEv=win.InputEvent || globalThis.InputEvent;
          if (typeof InputEv==='function') {
            const ev=new InputEv('beforeinput',{bubbles:true,cancelable:true,composed:true,
              inputType:value===''?'deleteContentBackward':(append?'insertText':'insertReplacementText'),data:value||null});
            const notCancelled=input.dispatchEvent(ev);
            if (notCancelled) {
              try {
                const sel=win.getSelection && win.getSelection();
                if (sel && sel.rangeCount) {
                  const range=sel.getRangeAt(0);
                  range.deleteContents();
                  if (value) range.insertNode(doc.createTextNode(value));
                  via='selection_range';
                  input.dispatchEvent(new InputEv('input',{bubbles:true,composed:true,inputType:'insertText',data:value||null}));
                }
              } catch {}
            }
          }
        }
      } finally {
        try {input.removeEventListener('input',onInput,true);} catch {}
      }
      await settle();
      return done(via);
    } finally {
      try {if (el.getAttribute && el.getAttribute('data-go-rich-target')===tok) el.removeAttribute('data-go-rich-target');} catch {}
    }
  }

  // ---------------------------------------------------------------------------------------------
  // (b) CSP-safe CSSOM Visual SoM overlay (#__go_som_overlay__) — ALWAYS remove in finally (Contract 9)
  // ---------------------------------------------------------------------------------------------
  function collectSomMarks(opts) {
    const o=opts || {};
    const maxMarks=Math.min(Math.max(1,Number(o.max_marks || o.maxMarks) || 60),120);
    if (typeof document==='undefined') return {marks:[],canvases:[],viewport:{vw:1280,vh:800}};
    const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement && document.documentElement.clientWidth) || 1280;
    const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement && document.documentElement.clientHeight) || 800;
    const secretSel=typeof o.secret_selector==='string' && o.secret_selector ? o.secret_selector :
      'input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i]';
    let secretNameRe=/密码|验证码|动态口令|credit.card.number|card.?number|cvv|cvc|password|passwd|passphrase|one.time.code|\botp\b/i;
    try {if (o.secret_name && typeof o.secret_name.source==='string') secretNameRe=new RegExp(o.secret_name.source,o.secret_name.flags || 'i');} catch {}
    const ctrlSel='button,a[href],input:not([type=hidden]),textarea,select,summary,[contenteditable]:not([contenteditable=false]),[role=button],[role=link],[role=textbox],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=switch],[tabindex="0"]';
    const norm=v=>String(v==null?'':v).replace(/\s+/g,' ').trim();
    const isSecret=el=>{
      try {if (el.matches(secretSel)) return true;} catch {}
      const tag=String(el.tagName || '').toLowerCase();
      const type=String(el.type || '').toLowerCase();
      if ((tag==='input' || tag==='textarea' || el.isContentEditable) && !['button','submit','reset','checkbox','radio','file'].includes(type)) {
        const lbl=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
        return secretNameRe.test(norm([el.getAttribute('aria-label'),lbl,el.placeholder,el.name,el.id].filter(Boolean).join(' ')));
      }
      return false;
    };
    const roots=[document];
    const seenRoots=new Set([document]);
    for (let i=0;i<roots.length && roots.length<256;i++) {
      try {
        const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
        for (let n=tw.nextNode();n && roots.length<256;n=tw.nextNode()) {
          if (n.shadowRoot && !seenRoots.has(n.shadowRoot) && n.id!=='__go_som_overlay__') {seenRoots.add(n.shadowRoot);roots.push(n.shadowRoot);}
        }
      } catch {}
    }
    const clamp=v=>Math.max(0,Math.min(1000,Math.round(v)));
    const marks=[],canvases=[],seen=new Set();
    for (const r of roots) {
      if (marks.length>=maxMarks) break;
      const nodes=r.querySelectorAll ? [...r.querySelectorAll(ctrlSel)] : [];
      for (const el of nodes) {
        if (marks.length>=maxMarks) break;
        if (seen.has(el) || !el.isConnected || isSecret(el)) continue;
        const b=el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!b || b.width<4 || b.height<4 || b.bottom<=0 || b.right<=0 || b.top>=vh || b.left>=vw) continue;
        let st=null;
        try {st=getComputedStyle(el);} catch {}
        if (st && (st.display==='none' || st.visibility==='hidden' || st.opacity==='0')) continue;
        seen.add(el);
        const tag=String(el.tagName || '').toLowerCase();
        const type=String(el.type || '').toLowerCase();
        const role=el.getAttribute('role') || ({button:'button',select:'combobox',textarea:'textbox',a:'link'}[tag] || (['checkbox','radio'].includes(type)?type:(tag==='input'?'textbox':tag)));
        const name=norm(el.getAttribute('aria-label') || Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ') ||
          el.placeholder || el.title || (!el.isContentEditable && el.innerText) || el.name || el.id || '').slice(0,80);
        const left=Math.max(0,b.left),top=Math.max(0,b.top),right=Math.min(vw,b.right),bottom=Math.min(vh,b.bottom);
        marks.push({id:marks.length+1,rect_1000:[clamp(left/vw*1000),clamp(top/vh*1000),clamp(right/vw*1000),clamp(bottom/vh*1000)],
          role,name,_px:{left,top,width:Math.max(2,right-left),height:Math.max(2,bottom-top)}});
      }
      if (canvases.length<2 && r.querySelectorAll) {
        for (const c of r.querySelectorAll('canvas')) {
          if (canvases.length>=2) break;
          const b=c.getBoundingClientRect();
          if (b.width>=32 && b.height>=32 && b.bottom>0 && b.right>0 && b.top<vh && b.left<vw) canvases.push({left:b.left,top:b.top,width:b.width,height:b.height});
        }
      }
    }
    const grid=(box,role,prefix)=>{
      const cols=3,rows=3,cw=box.width/cols,ch=box.height/rows;
      for (let gy=0;gy<rows && marks.length<maxMarks;gy++) {
        for (let gx=0;gx<cols && marks.length<maxMarks;gx++) {
          const l=box.left+gx*cw,t=box.top+gy*ch;
          marks.push({id:marks.length+1,rect_1000:[clamp(l/vw*1000),clamp(t/vh*1000),clamp((l+cw)/vw*1000),clamp((t+ch)/vh*1000)],
            role,name:prefix+'['+(gy+1)+','+(gx+1)+']',_px:{left:Math.max(0,l),top:Math.max(0,t),width:Math.max(4,cw),height:Math.max(4,ch)}});
        }
      }
    };
    if (canvases.length) for (const c of canvases) grid(c,'canvas_grid','canvas');
    else if (marks.length<5) grid({left:0,top:0,width:vw,height:vh},'grid_cell','grid');
    return {marks,canvases,viewport:{vw,vh}};
  }

  // NOTE: must stay self-contained and must use CSSOM (style.setProperty) only — no style attribute strings,
  // no <style> elements, no innerHTML — so strict style-src / require-trusted-types-for CSP pages still render it.
  function drawSomOverlay(marks,opts) {
    if (typeof document==='undefined') return {marks:[],injected:false};
    const OVERLAY_ID='__go_som_overlay__';
    const stale=document.querySelectorAll('#'+OVERLAY_ID);
    for (const node of stale) node.parentNode && node.parentNode.removeChild(node);
    const host=document.createElement('div');
    host.id=OVERLAY_ID;
    host.setAttribute('data-go-som','1');
    host.setAttribute('aria-hidden','true');
    const put=(node,props)=>{for (const k in props) node.style.setProperty(k,String(props[k]),'important');};
    put(host,{position:'fixed',left:'0px',top:'0px',width:'100vw',height:'100vh',margin:'0',padding:'0',border:'0',
      'pointer-events':'none','z-index':'2147483647',overflow:'hidden',display:'block',visibility:'visible',opacity:'1',
      transform:'none',filter:'none',contain:'strict',background:'transparent'});
    let layer=host;
    try {if (typeof host.attachShadow==='function') layer=host.attachShadow({mode:'open'});} catch {layer=host;}
    const palette=['#e11d48','#2563eb','#059669','#d97706','#7c3aed'];
    const list=Array.isArray(marks) ? marks.slice(0,Math.min(120,Number(opts && opts.max_marks) || 120)) : [];
    for (const m of list) {
      const px=m && m._px;
      if (!px) continue;
      const color=palette[(Math.max(1,Number(m.id) || 1)-1)%palette.length];
      const box=document.createElement('div');
      box.setAttribute('data-go-som-box',String(m.id));
      put(box,{position:'fixed',left:Math.round(px.left)+'px',top:Math.round(px.top)+'px',
        width:Math.max(2,Math.round(px.width))+'px',height:Math.max(2,Math.round(px.height))+'px',
        border:'1.5px solid '+color,'box-sizing':'border-box','pointer-events':'none',margin:'0',padding:'0',
        background:'transparent',display:'block'});
      const tag=document.createElement('span');
      tag.textContent=String(m.id);
      put(tag,{position:'absolute',left:'-1px',top:'-1px',background:color,color:'#fff',font:'700 11px/13px monospace',
        padding:'1px 3px','border-radius':'2px','pointer-events':'none',display:'block',margin:'0'});
      box.appendChild(tag);
      layer.appendChild(box);
    }
    (document.documentElement || document.body).appendChild(host);
    const ttl=Number(opts && opts.auto_remove_ms);
    if (ttl>0) {
      // Defensive self-destruct in case the caller's finally never reaches this document (navigation / crash).
      setTimeout(()=>{if (host.isConnected) host.parentNode.removeChild(host);},Math.min(Math.max(500,ttl),30000));
    }
    return {injected:true,marks:list.map(m=>{const out={};for (const k in m) if (k!=='_px') out[k]=m[k];return out;})};
  }

  function removeSomOverlay() {
    if (typeof document==='undefined') return 0;
    let removed=0;
    for (const el of document.querySelectorAll('#__go_som_overlay__')) {el.remove();removed++;}
    return removed;
  }

  // Self-contained CSP-safe CSSOM local privacy mask (#__go_privacy_mask__) for password/OTP/card inputs
  // and cross-origin/unpermitted iframe bounds. ALWAYS removed in caller's try/finally + auto_remove_ms TTL.
  function applyPrivacyMask(token,opts) {
    if (typeof document==='undefined') return {masked:false,token:String((token && typeof token==='object'?token.token:token)||''),count:0};
    const packed=Boolean(token && typeof token==='object');
    const tok=String(packed ? (token.token || '') : (token || ''));
    if (!tok) return {masked:false,token:'',count:0};
    const MASK_ID='__go_privacy_mask__';
    const o=packed ? token : (opts && typeof opts==='object' ? opts : {});
    const fullPage=o.fullPage===true;
    const maskSecrets=o.maskSecrets!==false;
    const maskCrossOriginIframes=o.maskCrossOriginIframes===true;
    const maskIframeTokens=Array.isArray(o.maskIframeTokens) ? o.maskIframeTokens : [];
    const maskIframeOrigins=Array.isArray(o.maskIframeOrigins) ? o.maskIframeOrigins : [];
    const acceptedOrigins=new Set(Array.isArray(o.acceptedOrigins) ? o.acceptedOrigins : [location.origin]);
    const secretSel=typeof o.secretSelector==='string' && o.secretSelector ? o.secretSelector :
      'input[type=password],input[autocomplete*=password i],input[autocomplete=one-time-code i],input[autocomplete^="cc-" i]';
    let secretNameRe=/密码|验证码|动态口令|credit.card.number|card.?number|cvv|cvc|password|passwd|passphrase|one.time.code|\botp\b/i;
    try {if (o.secretName && typeof o.secretName.source==='string') secretNameRe=new RegExp(o.secretName.source,o.secretName.flags || 'i');} catch {}
    const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement && document.documentElement.clientWidth) || 1280;
    const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement && document.documentElement.clientHeight) || 800;
    const sx=fullPage && typeof scrollX==='number' ? scrollX : 0;
    const sy=fullPage && typeof scrollY==='number' ? scrollY : 0;
    const docW=fullPage ? Math.max(vw,document.documentElement?.scrollWidth || 0,document.body?.scrollWidth || 0) : vw;
    const docH=fullPage ? Math.max(vh,document.documentElement?.scrollHeight || 0,document.body?.scrollHeight || 0) : vh;
    const norm=v=>String(v==null?'':v).replace(/\s+/g,' ').trim();
    const isVis=el=>{
      if (!el || !el.isConnected) return null;
      const r=el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r || r.width<1 || r.height<1) return null;
      if (!fullPage && (r.bottom<=0 || r.right<=0 || r.top>=vh || r.left>=vw)) return null;
      let st=null;
      try {st=getComputedStyle(el);} catch {}
      if (st && (st.display==='none' || st.visibility==='hidden' || st.opacity==='0')) return null;
      return r;
    };
    const roots=[document],seenR=new Set([document]);
    for (let i=0;i<roots.length && roots.length<256;i++) {
      try {
        const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
        for (let n=tw.nextNode();n && roots.length<256;n=tw.nextNode()) {
          if (n.shadowRoot && !seenR.has(n.shadowRoot) && n.id!==MASK_ID && n.id!=='__go_som_overlay__') {
            seenR.add(n.shadowRoot);roots.push(n.shadowRoot);
          }
        }
      } catch {}
    }
    const boxes=[];
    let secretCount=0,iframeCount=0;
    const addRect=(r,kind)=>{
      const pad=2;
      const left=Math.max(0,Math.floor(r.left+sx)-pad);
      const top=Math.max(0,Math.floor(r.top+sy)-pad);
      const right=Math.min(docW,Math.ceil(r.right+sx)+pad);
      const bottom=Math.min(docH,Math.ceil(r.bottom+sy)+pad);
      if (right-left<2 || bottom-top<2) return;
      boxes.push({left,top,width:right-left,height:bottom-top,kind});
      if (kind==='secret') secretCount++;
      else iframeCount++;
    };
    for (const r of roots) {
      if (maskSecrets && r.querySelectorAll) {
        const seenEl=new Set();
        for (const el of r.querySelectorAll(secretSel)) {
          const rect=isVis(el);
          if (rect) {seenEl.add(el);addRect(rect,'secret');}
        }
        for (const el of r.querySelectorAll('input:not([type]),input[type=text],input[type=tel],input[type=number]')) {
          if (seenEl.has(el)) continue;
          const lbl=norm([el.autocomplete,el.name,el.id,el.placeholder,el.getAttribute && el.getAttribute('aria-label'),
            Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ')].filter(Boolean).join(' '));
          if (!secretNameRe.test(lbl)) continue;
          const rect=isVis(el);
          if (rect) addRect(rect,'secret');
        }
      }
      if ((maskCrossOriginIframes || maskIframeTokens.length || maskIframeOrigins.length) && r.querySelectorAll) {
        for (const fr of r.querySelectorAll('iframe,frame')) {
          const rect=isVis(fr);
          if (!rect) continue;
          let shouldMask=false;
          const dm=fr.getAttribute && fr.getAttribute('data-go-mask');
          if (dm && maskIframeTokens.includes(dm)) shouldMask=true;
          if (!shouldMask && maskIframeOrigins.length) {
            const rawSrc=String(fr.src || (fr.getAttribute && fr.getAttribute('src')) || '');
            if (maskIframeOrigins.some(orig=>rawSrc.startsWith(orig))) shouldMask=true;
          }
          if (!shouldMask && maskCrossOriginIframes) {
            let accessible=false;
            try {
              const cd=fr.contentDocument;
              if (cd && cd.location && acceptedOrigins.has(cd.location.origin)) accessible=true;
            } catch {accessible=false;}
            if (!accessible) {
              const rawSrc=String(fr.src || (fr.getAttribute && fr.getAttribute('src')) || '').trim();
              if (!rawSrc || rawSrc==='about:blank') {
                // Empty same-origin blank iframe accessible check already failed or srcdoc/sandboxed -> mask safely.
                shouldMask=true;
              } else {
                try {
                  const u=new URL(rawSrc,location.href);
                  if (!acceptedOrigins.has(u.origin)) shouldMask=true;
                } catch {shouldMask=true;}
              }
            }
          }
          if (shouldMask) addRect(rect,'iframe');
        }
      }
    }
    for (const stale of document.querySelectorAll('#'+MASK_ID)) stale.remove();
    if (boxes.length>0) {
      const host=document.createElement('div');
      host.id=MASK_ID;
      host.setAttribute('data-go-privacy-mask',tok);
      host.setAttribute('aria-hidden','true');
      const put=(node,props)=>{for (const k in props) node.style.setProperty(k,String(props[k]),'important');};
      const posMode=fullPage ? 'absolute' : 'fixed';
      put(host,{position:posMode,left:'0px',top:'0px',width:fullPage?(docW+'px'):'100vw',height:fullPage?(docH+'px'):'100vh',margin:'0',padding:'0',border:'0',
        'pointer-events':'none','z-index':'2147483647',overflow:'hidden',display:'block',visibility:'visible',opacity:'1',
        transform:'none',filter:'none',contain:'strict',background:'transparent'});
      let layer=host;
      try {if (typeof host.attachShadow==='function') layer=host.attachShadow({mode:'open'});} catch {layer=host;}
      for (const b of boxes) {
        const cover=document.createElement('div');
        cover.setAttribute('data-go-mask-kind',b.kind);
        put(cover,{position:posMode,left:b.left+'px',top:b.top+'px',width:b.width+'px',height:b.height+'px',
          background:'#1e293b',border:'1px solid #475569','border-radius':'3px','box-sizing':'border-box',
          'pointer-events':'none',margin:'0',padding:'0',display:'block',visibility:'visible',opacity:'1'});
        layer.appendChild(cover);
      }
      (document.documentElement || document.body).appendChild(host);
      const ttl=Number(o.auto_remove_ms);
      if (ttl>0) {
        setTimeout(()=>{if (host.isConnected && host.getAttribute('data-go-privacy-mask')===tok) host.remove();},Math.min(Math.max(500,ttl),15000));
      }
    }
    return {masked:true,token:tok,count:boxes.length,secretCount,iframeCount};
  }

  function removePrivacyMask(token) {
    if (typeof document==='undefined') return 0;
    const tok=token!=null ? String(token) : '';
    let removed=0;
    for (const el of document.querySelectorAll('#__go_privacy_mask__')) {
      if (!tok || el.getAttribute('data-go-privacy-mask')===tok) {el.remove();removed++;}
    }
    return removed;
  }

  // ---------------------------------------------------------------------------------------------
  // (c) In-page run_plan helpers: pre_submit_check / assert_context verification
  // ---------------------------------------------------------------------------------------------
  function verifyPlanContext(spec) {
    const s=spec && typeof spec==='object' ? spec : {};
    const failures=[];
    const observed={};
    const norm=v=>String(v==null?'':v).normalize('NFKC').replace(/[\u200b\ufeff]/g,'').replace(/\s+/g,'').toLowerCase();
    const clean=v=>String(v==null?'':v).replace(/\s+/g,' ').trim();
    const deepQuery=sel=>{
      if (typeof document==='undefined' || !sel) return null;
      try {
        const direct=document.querySelector(sel);
        if (direct) return direct;
      } catch {return null;}
      const roots=[document],seen=new Set([document]);
      for (let i=0;i<roots.length && roots.length<256;i++) {
        try {
          const tw=document.createTreeWalker(roots[i],NodeFilter.SHOW_ELEMENT);
          for (let n=tw.nextNode();n;n=tw.nextNode()) {
            if (n.shadowRoot && !seen.has(n.shadowRoot)) {
              seen.add(n.shadowRoot);roots.push(n.shadowRoot);
              try {const hit=n.shadowRoot.querySelector(sel);if (hit) return hit;} catch {}
            }
          }
        } catch {}
      }
      return null;
    };
    const textOf=el=>clean(el ? (el.isContentEditable ? el.innerText : (typeof el.value==='string' && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? el.value : (el.innerText || el.textContent))) : '');
    const fuzzy=(have,want)=>{
      const a=norm(have),b=norm(want);
      if (!b) return true;
      if (a.includes(b)) return true;
      if (!a) return false;
      // Bigram Dice similarity on the best same-length window.
      const grams=t=>{const g=new Map();for (let i=0;i<t.length-1;i++){const k=t.slice(i,i+2);g.set(k,(g.get(k)||0)+1);}return g;};
      const dice=(x,y)=>{
        if (x.length<2 || y.length<2) return x===y?1:0;
        const gx=grams(x),gy=grams(y);let inter=0;
        for (const [k,v] of gx) inter+=Math.min(v,gy.get(k)||0);
        return 2*inter/((x.length-1)+(y.length-1));
      };
      if (a.length<=b.length) return dice(a,b)>=0.85;
      let best=0;
      for (let i=0;i+b.length<=a.length && i<4000;i++) {best=Math.max(best,dice(a.slice(i,i+b.length),b));if (best>=0.85) break;}
      return best>=0.85;
    };
    let scopeText='';
    if (typeof s.selector==='string' && s.selector.trim()) {
      const el=deepQuery(s.selector.trim());
      if (!el) failures.push('selector_not_found:'+s.selector.trim().slice(0,80));
      scopeText=textOf(el);
      observed.text=scopeText.slice(0,300);
    } else if (s.text!=null || s.text_contains!=null || s.text_fuzzy!=null || s.not_text!=null) {
      scopeText=clean(typeof document!=='undefined' && document.body ? document.body.innerText : '');
      observed.text=scopeText.slice(0,300);
    }
    const want=s.text_contains ?? s.text;
    if (want!=null && !norm(scopeText).includes(norm(want))) failures.push('text_mismatch:'+String(want).slice(0,80));
    if (s.text_fuzzy!=null && !fuzzy(scopeText,s.text_fuzzy)) failures.push('text_fuzzy_mismatch:'+String(s.text_fuzzy).slice(0,80));
    if (s.not_text!=null && norm(scopeText).includes(norm(s.not_text))) failures.push('not_text_present:'+String(s.not_text).slice(0,80));
    if (s.url_contains!=null) {
      observed.url=typeof location!=='undefined' ? location.href.slice(0,300) : '';
      if (!observed.url.includes(String(s.url_contains))) failures.push('url_mismatch');
    }
    if (s.title_contains!=null) {
      observed.title=typeof document!=='undefined' ? String(document.title || '').slice(0,200) : '';
      if (!observed.title.includes(String(s.title_contains))) failures.push('title_mismatch');
    }
    if (typeof s.draft_selector==='string' && s.draft_selector.trim()) {
      const d=deepQuery(s.draft_selector.trim());
      if (!d) failures.push('draft_not_found');
      else {
        const draft=textOf(d);
        observed.draft=draft.slice(0,300);
        if (s.expected_draft!=null && norm(draft)!==norm(s.expected_draft)) failures.push('draft_mismatch');
      }
    }
    return {ok:failures.length===0,failures,observed};
  }

  function matchesIrreversibleSubmit(textOrList,hint) {
    let re=DEFAULT_IRREVERSIBLE_SUBMIT_HINT;
    if (hint instanceof RegExp) re=hint;
    else if (hint && typeof hint.source==='string') {try {re=new RegExp(hint.source,hint.flags || 'i');} catch {}}
    const list=Array.isArray(textOrList) ? textOrList : [textOrList];
    return list.some(t=>typeof t==='string' && t.trim() && re.test(t));
  }

  // ---------------------------------------------------------------------------------------------
  // (d) Safe scoped MAIN-world JS dialog bridge (daily act steps): alert/confirm/prompt never block
  //     chrome.scripting.executeScript. Token-stacked (B-21) so concurrent/nested callers never
  //     clobber each other; uninstall removes only its token and restores natives when stack empties.
  // ---------------------------------------------------------------------------------------------
  function installDialogBridge(token,policy) {
    try {
      const w=typeof window!=='undefined' ? window : globalThis;
      const KEY='__goDialogBridge__';
      const tok=String(token || '');
      const action=policy && (policy.dialog_action==='accept' || policy.action==='accept') ? 'accept' : 'dismiss';
      const promptText=policy && typeof policy.prompt_text==='string' ? policy.prompt_text.slice(0,1000) : null;
      const ttl=Math.min(Math.max(500,Number(policy && policy.ttl_ms) || 20000),60000);
      let mgr=w[KEY];
      if (!mgr || !Array.isArray(mgr.stack) || !mgr.active) {
        if (mgr && mgr.active && typeof mgr.restore==='function') {try {mgr.restore();} catch {}}
        const orig={alert:w.alert,confirm:w.confirm,prompt:w.prompt};
        const stack=[];
        const dispatch=(type,message,def)=>{
          const cur=stack.length ? stack[stack.length-1] : null;
          if (!cur) {
            if (type==='alert') return orig.alert ? orig.alert.call(w,message) : undefined;
            if (type==='confirm') return orig.confirm ? orig.confirm.call(w,message) : false;
            return orig.prompt ? orig.prompt.call(w,message,def) : null;
          }
          if (cur.events.length<20) {
            const ev={type,message:String(message==null?'':message).slice(0,500),action:cur.action};
            if (def!==undefined && def!==null) ev.default_value=String(def).slice(0,200);
            cur.events.push(ev);
          }
          if (type==='alert') return undefined;
          if (type==='confirm') return cur.action==='accept';
          return cur.action==='accept'?(cur.promptText!==null?cur.promptText:(def==null?'':String(def))):null;
        };
        const wrapped={
          alert:function(message){return dispatch('alert',message);},
          confirm:function(message){return dispatch('confirm',message);},
          prompt:function(message,def){return dispatch('prompt',message,def);}
        };
        const teardownAll=()=>{
          if (!mgr.active) return;
          mgr.active=false;
          for (const item of stack.splice(0)) {
            item.active=false;
            if (item.timer) {clearTimeout(item.timer);item.timer=null;}
          }
          for (const k of ['alert','confirm','prompt']) {try {if (w[k]===wrapped[k]) w[k]=orig[k];} catch {}}
          try {if (w[KEY]===mgr) delete w[KEY];} catch {w[KEY]=undefined;}
        };
        const removeToken=t=>{
          const idx=stack.findIndex(e=>e.token===t);
          if (idx<0) return null;
          const [entry]=stack.splice(idx,1);
          entry.active=false;
          if (entry.timer) {clearTimeout(entry.timer);entry.timer=null;}
          if (stack.length===0) {
            teardownAll();
          } else {
            const top=stack[stack.length-1];
            mgr.token=top.token;
            mgr.events=top.events;
          }
          return entry;
        };
        mgr={active:true,stack,token:'',events:[],removeToken,restore:teardownAll};
        for (const k of ['alert','confirm','prompt']) {try {w[k]=wrapped[k];} catch {}}
        try {Object.defineProperty(w,KEY,{value:mgr,configurable:true,writable:true,enumerable:false});} catch {w[KEY]=mgr;}
      }
      const dupIdx=mgr.stack.findIndex(e=>e.token===tok);
      if (dupIdx>=0) {
        const [dup]=mgr.stack.splice(dupIdx,1);
        dup.active=false;
        if (dup.timer) {clearTimeout(dup.timer);dup.timer=null;}
      }
      const entry={token:tok,action,promptText,active:true,events:[],timer:null};
      entry.timer=setTimeout(()=>{mgr.removeToken(tok);},ttl);
      mgr.stack.push(entry);
      mgr.token=entry.token;
      mgr.events=entry.events;
      return {installed:true,token:entry.token,action,depth:mgr.stack.length};
    } catch (error) {
      return {installed:false,error:String(error && error.message || error).slice(0,200)};
    }
  }

  function uninstallDialogBridge(token) {
    try {
      const w=typeof window!=='undefined' ? window : globalThis;
      const mgr=w['__goDialogBridge__'];
      if (!mgr) return {restored:false,events:[]};
      const tok=String(token || '');
      if (typeof mgr.removeToken==='function') {
        const entry=mgr.removeToken(tok);
        if (!entry) return {restored:false,events:[]};
        return {restored:true,events:entry.events.slice(0,20),remaining:mgr.stack.length};
      }
      if (mgr.token!==tok) return {restored:false,events:[]};
      const events=Array.isArray(mgr.events)?mgr.events.slice(0,20):[];
      if (typeof mgr.restore==='function') mgr.restore();
      return {restored:true,events};
    } catch (error) {
      return {restored:false,events:[],error:String(error && error.message || error).slice(0,200)};
    }
  }

  return Object.freeze({
    version:VERSION,
    SOM_OVERLAY_ID,
    PRIVACY_MASK_ID,
    DIALOG_BRIDGE_KEY,
    DEFAULT_IRREVERSIBLE_SUBMIT_HINT,
    detectRichEditor,
    richEditorKind,
    readRichText,
    setRichText,
    setRichTextByMarker,
    collectSomMarks,
    drawSomOverlay,
    removeSomOverlay,
    applyPrivacyMask,
    removePrivacyMask,
    verifyPlanContext,
    matchesIrreversibleSubmit,
    installDialogBridge,
    uninstallDialogBridge
  });
});
