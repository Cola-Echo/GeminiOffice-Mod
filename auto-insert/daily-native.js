// MV3 scripting bridge for authorized daily tabs (debugger-free per Contract 1).
const dailyDialogPolicies=new Map();
const dailyDialogEvents=new Map();

function resolveDailyDialogPolicy(stepObj,batchTask) {
  const rawPolicy=stepObj?.dialog_action!==undefined ? stepObj.dialog_action : batchTask?.dialog_action;
  const rawPrompt=stepObj?.prompt_text!==undefined ? stepObj.prompt_text : batchTask?.prompt_text;
  if (rawPolicy===undefined && rawPrompt===undefined) {
    return {action:'dismiss',prompt_text:undefined,explicit:false};
  }
  let action;
  let promptText=rawPrompt;
  if (typeof rawPolicy==='string') {
    action=rawPolicy.trim().toLowerCase();
  } else if (rawPolicy && typeof rawPolicy==='object' && !Array.isArray(rawPolicy)) {
    action=typeof rawPolicy.action==='string'?rawPolicy.action.trim().toLowerCase():undefined;
    if (rawPolicy.prompt_text!==undefined) promptText=rawPolicy.prompt_text;
  } else if (rawPolicy!==undefined) {
    throw Error('dialog_action 需为 accept 或 dismiss');
  }
  if (promptText!==undefined) {
    if (typeof promptText!=='string' || promptText.length>1000) throw Error('prompt_text 需为不超过 1000 字的字符串');
  }
  if (!action) action=promptText!==undefined?'accept':'dismiss';
  if (action!=='accept' && action!=='dismiss') throw Error('dialog_action 仅支持 accept 或 dismiss');
  return {action,prompt_text:promptText,explicit:true};
}

function setDailyDialogContext(tabId,policy,batchSink,stepSink) {
  if (tabId==null) return;
  if (policy) dailyDialogPolicies.set(tabId,policy);
  if (batchSink || stepSink) dailyDialogEvents.set(tabId,{batch:batchSink || null,step:stepSink || null});
}

function clearDailyDialogContext(tabId) {
  if (tabId==null) return;
  dailyDialogPolicies.delete(tabId);
  dailyDialogEvents.delete(tabId);
}

function forgetDaily(tabId) {
  dailyDialogPolicies.delete(tabId);
  dailyDialogEvents.delete(tabId);
}

async function contentFrames(tabId,mainOnly=false) {
  const tab=await markedTab(tabId,mainOnly?{autoAttach:false,wake:false}:{});
  const origin=new URL(tab.url).origin;
  const target=mainOnly?{tabId,frameIds:[0]}:{tabId,allFrames:true};
  const frames=await chrome.scripting.executeScript({target,func:()=>({url:location.href,children:window.length,name:window.name || ''})});
  const accepted=[];
  for(const frame of frames) {
    if(!frame.documentId || !frame.result?.url) continue;
    try {
      const url=await authorizedWorkUrl(frame.result.url);
      if(frame.frameId===0 && url.origin!==origin) throw Error('标签已导航');
      accepted.push({id:frame.frameId,doc:'dom:'+frame.documentId,origin:url.origin,url:url.href,name:frame.result.name || ''});
    } catch {}
  }
  if(!accepted.some(f=>f.id===0)) throw Error('工作页主文档已更换');
  const totalChildren=frames.reduce((n,f)=>n+(f.result?.children||0),0);
  return {accepted,skipped:Math.max(0,1+totalChildren-accepted.length)};
}

async function resolveDailyContentFrame(tab,frameSpec,knownFrames=null) {
  const {accepted}=knownFrames || await contentFrames(tab.id);
  const mainFrame=accepted.find(f=>f.id===0) || accepted[0];
  if (frameSpec==null || frameSpec===0 || frameSpec==='0' || frameSpec==='main' || frameSpec==='top') return mainFrame;
  const spec=String(frameSpec).trim();
  const aliasMatch=/^f(\d+)$/i.exec(spec);
  if (aliasMatch) {
    const aliasKey='f'+aliasMatch[1];
    const mappedDoc=typeof dailyFrameAliases!=='undefined' ? dailyFrameAliases.get(tab.id)?.get(aliasKey) : null;
    if (mappedDoc) {
      const byDoc=accepted.find(f=>f.doc===mappedDoc);
      if (byDoc) return byDoc;
      throw Error('frame_changed：所选日常页文档已更换');
    }
    const idx=Number(aliasMatch[1]);
    const match=idx===0 ? mainFrame : (accepted.filter(f=>f.id!==0)[idx-1] || accepted[idx]);
    if (!match) throw Error('frame_not_found：未找到已授权框架');
    return match;
  }
  if (spec.startsWith('dom:')) {
    const frame=accepted.find(f=>f.doc===spec);
    if (!frame) throw Error('frame_changed：所选日常页文档已更换');
    return frame;
  }
  if (/^\d+$/.test(spec)) {
    const idx=Number(spec);
    const match=accepted.find(f=>f.id===idx) || accepted[idx];
    if (!match) throw Error('frame_not_found：未找到已授权框架');
    return match;
  }
  const named=accepted.filter(f=>f.id!==0 && f.name===spec);
  const matches=named.length?named:accepted.filter(f=>f.id!==0 && f.url.includes(spec));
  if (matches.length>1) throw Error('frame_ambiguous：请使用快照中的 document_id');
  if (matches.length) return matches[0];
  // Resolve CSS selector matching an <iframe>/<frame> element in main frame.
  const [resolved]=await chrome.scripting.executeScript({
    target:{tabId:tab.id,documentIds:[mainFrame.doc.slice(4)]},
    func:sel=>{
      try {
        const matches=[...document.querySelectorAll(sel)].filter(el=>el.matches('iframe,frame'));
        if (matches.length!==1) return {error:matches.length?'frame_ambiguous':'not_iframe'};
        const el=matches[0];
        const all=[...document.querySelectorAll('iframe,frame')];
        return {src:el.src || el.getAttribute('src') || '',name:el.name || '',index:all.indexOf(el)};
      } catch(e) {return {error:String(e?.message || e)};}
    },
    args:[spec]
  }).catch(()=>[]);
  const info=resolved?.result;
  if (info?.error==='frame_ambiguous') throw Error('frame_ambiguous：请选择唯一框架');
  if (info && !info.error) {
    const iframeMatches=accepted.filter(f=>f.id!==0 && (!info.name || f.name===info.name) && (!info.src || f.url===info.src));
    if (iframeMatches.length===1) return iframeMatches[0];
    if (iframeMatches.length>1) throw Error('frame_ambiguous：请使用快照中的 document_id');
  }
  throw Error('frame_not_found：未找到匹配的已授权框架：'+spec);
}

async function toolPage(tabId,doc,action,knownFrame=null) {
  if (action?.cdpExpect===true || (doc && !doc.startsWith('dom:'))) {
    const err=Error('original_tab_needs_debugger：此操作需要原浏览器的调试权限，可按原 tab_id 继续读取正文和控件');
    err.beforeAction=true;
    throw err;
  }
  let f=null;
  if (knownFrame && typeof knownFrame==='object' && knownFrame.doc?.startsWith('dom:') && knownFrame.origin && (!doc || knownFrame.doc===doc)) {
    f=knownFrame;
  } else {
    try {
      const frames=await contentFrames(tabId);
      f=doc?frames.accepted.find(row=>row.doc===doc):frames.accepted.find(row=>row.id===0);
      if(!f) throw Error('工作文档已更换，请重新读取快照');
    } catch(err) {
      if(err && typeof err==='object' && err.beforeAction===undefined) err.beforeAction=true;
      throw err;
    }
  }
  const target={tabId,documentIds:[f.doc.slice(4)]};
  // Single-shot fast path: invoke directly when already injected in this document.
  const invoke=()=>chrome.scripting.executeScript({target,func:(a,origin)=>{
    if(typeof globalThis.geminiOfficeDailyContent!=='function') return {__goMissing:true};
    return Promise.resolve().then(()=>globalThis.geminiOfficeDailyContent(a,origin)).catch(e=>({
      __goError:true,
      message:String(e?.message||e||'工作文档执行失败'),
      ...(e?.code==='RUN_SOFT_STOPPED'?{code:'RUN_SOFT_STOPPED'}:{}),
      beforeAction:e?.beforeAction===true
    }));
  },args:[action,f.origin]});
  // A transport error after invocation can lose a reply to an already-applied change.
  let [reply]=await invoke();
  if(reply?.result?.__goMissing) {
    await chrome.scripting.executeScript({target,files:['work-origin.js','daily-content.js']}).catch(err=>{
      if(err && typeof err==='object' && err.beforeAction===undefined) err.beforeAction=true;
      throw err;
    });
    [reply]=await invoke();
  }
  if(reply?.result?.__goError) {
    const err=Error(reply.result.message);
    err.beforeAction=reply.result.beforeAction===true;
    if(reply.result.code==='RUN_SOFT_STOPPED'){err.code='RUN_SOFT_STOPPED';err.phase='run_soft_stopped';}
    throw err;
  }
  if(!reply || reply.documentId!==f.doc.slice(4) || reply.result==null || reply.result.__goMissing)
    throw Error('工作文档没有返回可验证的回执');
  return reply.result;
}

const DAILY_EVAL_MAX_BYTES=65536;
function dailyStructuredForm(source){
  if(!source.trimStart().startsWith('{'))return null;
  let form;
  try{form=JSON.parse(source);}catch{return null;}
  if(!form||typeof form!=='object'||!Object.hasOwn(form,'op'))return null;
  const action={value:'fill',click:'click',select:'select',dispatchEvent:'dispatch_form_event'}[form.op];
  if(typeof action!=='string')throw Error('unsupported_form_operation');
  const target=['selector','ref'].filter(k=>typeof form[k]==='string'&&form[k].trim()&&form[k].length<=2048);
  if(target.length!==1)throw Error('表单操作需要唯一 selector 或 ref');
  const step={action,[target[0]]:form[target[0]]};
  const valueKey=action==='dispatch_form_event'?'event':action==='click'?null:'value';
  if(Object.keys(form).some(k=>!['op',target[0],valueKey].includes(k)))throw Error('表单操作包含未知字段');
  if(valueKey){
    if(typeof form[valueKey]!=='string'||form[valueKey].length>16000||
      (valueKey==='event'&&!['input','change'].includes(form.event)))throw Error('表单值或事件无效');
    step.value=form[valueKey];
  }
  return step;
}
async function dailyEval(tab,task) {
  const code=task.script ?? task.expression ?? task.code;
  if (typeof code!=='string' || !code.trim() || code.length>32768)
    throw Error('eval 需要 1–32768 字的有效 JS 表达式或脚本（script/expression）');
  const url=await authorizedWorkUrl(tab.url);
  const timeoutMs=Math.min(Math.max(500,Number(task.timeout_ms) || 10000),30000);
  // Resolve optional iframe target (default main frame 0) and guard login/password surfaces before running page script.
  const frameSpec=task.document_id??task.frame;
  const hasFrameSpec=frameSpec!=null && frameSpec!==0 && frameSpec!=='0' && frameSpec!=='main' && frameSpec!=='top';
  let targetFrame=null;
  let docId=null;
  let targetOrigin=url.origin;
  if (hasFrameSpec) {
    targetFrame=await resolveDailyContentFrame(tab,frameSpec);
    if(task.document_id!=null&&task.frame!=null&&(await resolveDailyContentFrame(tab,task.frame)).doc!==targetFrame.doc)throw Error('frame_changed');
    docId=targetFrame.doc.slice(4);
    targetOrigin=targetFrame.origin;
    await chrome.scripting.executeScript({target:{tabId:tab.id,documentIds:[docId]},files:['work-origin.js']});
  } else {
    const injected=await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},files:['work-origin.js']});
    docId=injected?.[0]?.documentId;
    if (!docId) throw Error('目标标签页主文档不可用');
  }
  const [surfaceCheck]=await chrome.scripting.executeScript({
    target:{tabId:tab.id,documentIds:[docId]},
    func:()=>({origin:location.origin,protectedForm:!!globalThis.geminiOfficeCredentialSurface?.().protectedForm})
  });
  if (!surfaceCheck?.result || surfaceCheck.result.origin!==targetOrigin) throw Error('工作页已导航，请重新观察');
  if (surfaceCheck.result.protectedForm) return beginDailyReview('login',tab,task,{doc:'dom:'+docId});

  const form=dailyStructuredForm(code);
  if(form){
    if(!/^[\w-]{1,80}$/.test(task.request_id||''))throw Error('变更操作需要稳定的 request_id');
    const result=await executeDailyTask({...task,action:'act',steps:[{...form,document_id:'dom:'+docId}],include_snapshot:false},
      {_inTabQueue:true,_leaseHeldByOwner:true,structuredForm:true});
    return {...result,via:'structured_form',surface:'daily',origin:targetOrigin,document_id:'dom:'+docId,tab_id:tab.id};
  }
  const runner=(source,maxBytes)=>Promise.resolve().then(async()=>{
    const isCspErr=err=>/EvalError|Content Security Policy|unsafe-eval/i.test(String(err?.name || '')+' '+String(err?.message || ''));
    // CSP-safe read-only expression fallback (zero eval / zero Function) so strict-CSP pages without
    // 'unsafe-eval' still evaluate common DOM/state queries instead of crashing on new AsyncFn.
    const trySafeCspEval=rawSrc=>{
      let expr=String(rawSrc || '').trim().replace(/;+\s*$/,'');
      const iife=/^\(\s*(?:async\s+)?(?:\(\s*\)\s*=>|function\s*\(\s*\))\s*\{\s*return\s+([\s\S]+?)\s*;?\s*\}\s*\)\s*\(\s*\)$/.exec(expr);
      if (iife) expr=iife[1].trim();
      const arrowIife=/^\(\s*(?:async\s+)?\(\s*\)\s*=>\s*\(?([\s\S]+?)\)?\s*\)\s*\(\s*\)$/.exec(expr);
      if (arrowIife) expr=arrowIife[1].trim();
      const retWrap=/^return\s+([\s\S]+)$/.exec(expr);
      if (retWrap) expr=retWrap[1].trim().replace(/;+\s*$/,'');
      if (!expr || /\b(?:function|class|new|import|export|await|for|while|switch|try|catch|throw|delete|var|let|const)\b|=>/.test(expr)) {
        return {handled:false};
      }
      // Tokenizer for safe literal / member / read-only method / comparison expressions.
      const tokens=[];
      let pos=0;
      const n=expr.length;
      while (pos<n) {
        const ch=expr[pos];
        if (/\s/.test(ch)) {pos++;continue;}
        if (ch==='"' || ch==="'" || ch==='`') {
          if (ch==='`' && expr.slice(pos).includes('${')) return {handled:false};
          let j=pos+1,val='';
          while (j<n && expr[j]!==ch) {
            if (expr[j]==='\\' && j+1<n) {
              const esc=expr[j+1];
              val+=esc==='n'?'\n':esc==='r'?'\r':esc==='t'?'\t':esc;
              j+=2;
            } else {val+=expr[j++];}
          }
          if (j>=n) return {handled:false};
          tokens.push({t:'str',v:val});
          pos=j+1;
          continue;
        }
        const num=/^-?(?:\d+\.?\d*|\.\d+)(?![\w$])/.exec(expr.slice(pos));
        if (num && (ch!=='-' || !tokens.length || ['op','punc'].includes(tokens[tokens.length-1].t))) {
          tokens.push({t:'num',v:Number(num[0])});
          pos+=num[0].length;
          continue;
        }
        const op=/^(?:===|!==|==|!=|<=|>=|&&|\|\||\?\?|\?\.|[!<>])/.exec(expr.slice(pos));
        if (op) {tokens.push({t:'op',v:op[0]});pos+=op[0].length;continue;}
        if ('()[].,:'.includes(ch)) {tokens.push({t:'punc',v:ch});pos++;continue;}
        const id=/^[A-Za-z_$][\w$]*/.exec(expr.slice(pos));
        if (id) {tokens.push({t:'id',v:id[0]});pos+=id[0].length;continue;}
        return {handled:false};
      }
      if (!tokens.length) return {handled:false};
      const SAFE_METHODS=new Set([
        'querySelector','querySelectorAll','getElementById','getElementsByClassName','getElementsByTagName',
        'getAttribute','hasAttribute','getBoundingClientRect','closest','matches','contains',
        'trim','trimStart','trimEnd','slice','substring','substr','includes','startsWith','endsWith',
        'indexOf','lastIndexOf','toLowerCase','toUpperCase','split','join','at','keys','values','entries',
        'from','isArray','stringify','parse','getComputedStyle','getEntriesByType','now'
      ]);
      const SAFE_ROOTS={
        window:typeof window!=='undefined'?window:globalThis,
        globalThis,
        self:typeof self!=='undefined'?self:globalThis,
        document:typeof document!=='undefined'?document:undefined,
        location:typeof location!=='undefined'?location:undefined,
        navigator:typeof navigator!=='undefined'?navigator:undefined,
        performance:typeof performance!=='undefined'?performance:undefined,
        screen:typeof screen!=='undefined'?screen:undefined,
        Boolean,Number,String,Array,Object,JSON,Math,
        getComputedStyle:typeof getComputedStyle==='function'?getComputedStyle:undefined,
        innerWidth:typeof innerWidth==='number'?innerWidth:undefined,
        innerHeight:typeof innerHeight==='number'?innerHeight:undefined,
        scrollX:typeof scrollX==='number'?scrollX:undefined,
        scrollY:typeof scrollY==='number'?scrollY:undefined,
        devicePixelRatio:typeof devicePixelRatio==='number'?devicePixelRatio:undefined
      };
      let idx=0;
      const peek=()=>tokens[idx];
      const next=()=>tokens[idx++];
      const fail=()=>{throw Symbol('csp_unsupported');};
      const parseExpr=()=>parseOr();
      const parseOr=()=>{
        let left=parseAnd();
        while (peek()?.t==='op' && (peek().v==='||' || peek().v==='??')) {
          const op=next().v;
          const right=parseAnd();
          left=op==='||'?(left || right):(left ?? right);
        }
        return left;
      };
      const parseAnd=()=>{
        let left=parseEq();
        while (peek()?.t==='op' && peek().v==='&&') {
          next();
          const right=parseEq();
          left=left && right;
        }
        return left;
      };
      const parseEq=()=>{
        let left=parseUnary();
        while (peek()?.t==='op' && ['===','!==','==','!=','<','<=','>','>='].includes(peek().v)) {
          const op=next().v;
          const right=parseUnary();
          if (op==='===') left=left===right;
          else if (op==='!==') left=left!==right;
          else if (op==='==') left=left==right;
          else if (op==='!=') left=left!=right;
          else if (op==='<') left=left<right;
          else if (op==='<=') left=left<=right;
          else if (op==='>') left=left>right;
          else if (op==='>=') left=left>=right;
        }
        return left;
      };
      const parseUnary=()=>{
        if (peek()?.t==='op' && peek().v==='!') {next();return !parseUnary();}
        return parsePostfix();
      };
      const parsePrimary=()=>{
        const tk=peek();
        if (!tk) fail();
        if (tk.t==='str' || tk.t==='num') {next();return {val:tk.v,parent:undefined,prop:null};}
        if (tk.t==='id') {
          next();
          if (tk.v==='true') return {val:true,parent:undefined,prop:null};
          if (tk.v==='false') return {val:false,parent:undefined,prop:null};
          if (tk.v==='null') return {val:null,parent:undefined,prop:null};
          if (tk.v==='undefined') return {val:undefined,parent:undefined,prop:null};
          if (Object.hasOwn(SAFE_ROOTS,tk.v)) return {val:SAFE_ROOTS[tk.v],parent:globalThis,prop:tk.v};
          if (tk.v in globalThis) return {val:globalThis[tk.v],parent:globalThis,prop:tk.v};
          return {val:undefined,parent:globalThis,prop:tk.v};
        }
        if (tk.t==='punc' && tk.v==='(') {
          next();
          const val=parseExpr();
          if (next()?.v!==')') fail();
          return {val,parent:undefined,prop:null};
        }
        if (tk.t==='punc' && tk.v==='[') {
          next();
          const arr=[];
          while (peek() && !(peek().t==='punc' && peek().v===']')) {
            arr.push(parseExpr());
            if (peek()?.t==='punc' && peek().v===',') next();
            else break;
          }
          if (next()?.v!==']') fail();
          return {val:arr,parent:undefined,prop:null};
        }
        fail();
      };
      const parsePostfix=()=>{
        let ref=parsePrimary();
        let shortNull=false;
        for (;;) {
          const tk=peek();
          if (!tk) break;
          if ((tk.t==='punc' && tk.v==='.') || (tk.t==='op' && tk.v==='?.')) {
            const optional=tk.v==='?.';
            next();
            const propTk=next();
            if (!propTk || propTk.t!=='id') fail();
            if (propTk.v==='__proto__' || propTk.v==='constructor' || propTk.v==='prototype') fail();
            if (shortNull || (optional && ref.val==null)) {
              shortNull=true;
              ref={val:undefined,parent:undefined,prop:propTk.v};
            } else {
              if (ref.val==null) throw new TypeError('Cannot read properties of '+ref.val+' (reading '+propTk.v+')');
              ref={val:ref.val[propTk.v],parent:ref.val,prop:propTk.v};
            }
            continue;
          }
          if (tk.t==='punc' && tk.v==='[') {
            next();
            const key=parseExpr();
            if (next()?.v!==']') fail();
            if (key==='__proto__' || key==='constructor' || key==='prototype') fail();
            if (shortNull) {ref={val:undefined,parent:undefined,prop:key};}
            else {
              if (ref.val==null) throw new TypeError('Cannot read properties of '+ref.val);
              ref={val:ref.val[key],parent:ref.val,prop:key};
            }
            continue;
          }
          if (tk.t==='punc' && tk.v==='(') {
            next();
            const callArgs=[];
            while (peek() && !(peek().t==='punc' && peek().v===')')) {
              callArgs.push(parseExpr());
              if (peek()?.t==='punc' && peek().v===',') next();
              else break;
            }
            if (next()?.v!==')') fail();
            if (shortNull) {ref={val:undefined,parent:undefined,prop:null};continue;}
            const fnName=String(ref.prop || '');
            const allowedFn=SAFE_METHODS.has(fnName) || ref.val===Boolean || ref.val===Number || ref.val===String || ref.val===SAFE_ROOTS.getComputedStyle;
            if (!allowedFn || typeof ref.val!=='function') fail();
            const res=ref.parent!==undefined ? ref.val.apply(ref.parent,callArgs) : ref.val(...callArgs);
            ref={val:res,parent:undefined,prop:null};
            continue;
          }
          break;
        }
        return ref.val;
      };
      try {
        const value=parseExpr();
        if (idx!==tokens.length) return {handled:false};
        return {handled:true,value};
      } catch (e) {
        if (typeof e==='symbol') return {handled:false};
        throw e;
      }
    };

    let raw,via='async_fn';
    try {
      const AsyncFn=Object.getPrototypeOf(async function(){}).constructor;
      let fn;
      try {fn=new AsyncFn('return (\n'+source+'\n);');}
      catch (e1) {
        if (isCspErr(e1)) throw e1;
        fn=new AsyncFn(source);
      }
      raw=await fn();
    } catch (evalErr) {
      if (!isCspErr(evalErr)) throw evalErr;
      const safeRes=trySafeCspEval(source);
      if (safeRes.handled) {
        raw=safeRes.value;
        via='csp_safe_evaluator';
      } else {
        throw evalErr;
      }
    }
    const seen=new WeakSet();
    const normalize=(val,depth=0)=>{
      if (val===undefined) return null;
      if (val===null || typeof val==='boolean' || typeof val==='string') return val;
      if (typeof val==='number') return Number.isFinite(val)?val:String(val);
      if (typeof val==='bigint') return val.toString();
      if (typeof val==='function') return '[Function '+(val.name || 'anonymous')+']';
      if (typeof val==='symbol') return String(val);
      if (depth>10) return '[MaxDepth]';
      if (val instanceof Error) return {name:val.name,message:val.message};
      if (val instanceof Date) return val.toISOString();
      if (val instanceof RegExp) return String(val);
      if (typeof Element==='function' && val instanceof Element) {
        const id=val.id?'#'+val.id:'';
        const cls=typeof val.className==='string' && val.className.trim()?'.'+val.className.trim().split(/\s+/).slice(0,3).join('.'):'';
        return '<'+val.tagName.toLowerCase()+id+cls+'>';
      }
      if (typeof val==='object') {
        if (val instanceof BigInt) return val.toString();
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
        try {
          if (Array.isArray(val)) return val.slice(0,500).map(item=>normalize(item,depth+1));
          if (val instanceof Map) return Array.from(val.entries()).slice(0,200).map(([k,v])=>[normalize(k,depth+1),normalize(v,depth+1)]);
          if (val instanceof Set) return Array.from(val.values()).slice(0,200).map(v=>normalize(v,depth+1));
          const out={};
          const keys=Object.keys(val).slice(0,200);
          for (const k of keys) {
            try {out[k]=normalize(val[k],depth+1);} catch {out[k]='[Unreadable]';}
          }
          return out;
        } finally {seen.delete(val);}
      }
      return String(val);
    };
    const normalized=normalize(raw);
    const json=JSON.stringify(normalized,(_,v)=>typeof v==='bigint'?v.toString():v);
    const bytes=new TextEncoder().encode(json).length;
    if (bytes<=maxBytes) {
      return {ok:true,value:normalized,value_type:raw===undefined?'undefined':Array.isArray(raw)?'array':typeof raw,bytes,...(via!=='async_fn'?{via}:{})};
    }
    return {ok:true,truncated:true,total_bytes:bytes,preview:json.slice(0,Math.max(1024,maxBytes-4096)),
      ...(via!=='async_fn'?{via}:{}),
      message:'eval 返回超过 64 KB，已截断；请在脚本中筛选字段或分页后重读'};
  }).catch(err=>({
    __evalError:true,
    name:String(err?.name || 'Error'),
    message:String(err?.message || err || 'eval 执行失败'),
    csp:/EvalError|Content Security Policy|unsafe-eval/i.test(String(err?.name || '')+' '+String(err?.message || ''))
  }));

  const world=task.world==='ISOLATED'?'ISOLATED':'MAIN';
  // P1-43: Always bind executeScript to verified documentIds:[docId] (never frameIds:[0]) to close navigation TOCTOU.
  const execTarget={tabId:tab.id,documentIds:[docId]};
  let timer;
  let execReply;
  let execDocId=null;
  try {
    const execPromise=chrome.scripting.executeScript({
      target:execTarget,
      world,
      func:runner,
      args:[code,DAILY_EVAL_MAX_BYTES]
    });
    const [first]=await Promise.race([
      execPromise,
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('eval 执行超时 ('+timeoutMs+'ms)')),timeoutMs);})
    ]);
    execDocId=first?.documentId || null;
    execReply=first?.result;
  } finally {clearTimeout(timer);}
  if (execDocId && execDocId!==docId) throw Error('工作页已导航，请重新观察');

  if (!execReply) throw Error('eval 未返回有效结果');
  if (execReply.__evalError) {
    if (execReply.csp) {
      return {
        ok:false,
        surface:'daily',
        tab_id:tab.id,
        origin:targetOrigin,
        ...(hasFrameSpec?{frame:task.frame}:{}),
        status:'csp_blocked',
        csp_blocked:true,
        error:'页面严格 CSP 禁止动态编译复杂脚本（仅支持只读 DOM/属性表达式），请改用 snapshot/extract/act 或 surface:"work"：'+execReply.message
      };
    }
    throw Error('eval 执行失败：'+execReply.message);
  }
  return {...execReply,surface:'daily',tab_id:tab.id,origin:targetOrigin,...(hasFrameSpec?{frame:task.frame}:{})};
}
