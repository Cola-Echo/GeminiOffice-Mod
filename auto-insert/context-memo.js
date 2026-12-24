// The original chat supplies the summary. Accept only a reply to our request
// whose points have verbatim evidence in earlier published turns, receipts, or prior handoffs.
(() => {
  'use strict';
  const ws=globalThis.GeminiOfficeWorkspace;
  const DOM=globalThis.GeminiOfficeDOM || ws?.dom || {};
  const SEL={
    modelResponse:DOM.modelResponse || 'model-response',
    responseMarkdown:DOM.responseMarkdown || 'message-content .markdown',
    thoughts:DOM.thoughts || 'model-thoughts,thoughts-panel,thinking-panel,thinking-overlay,.thoughts-container,[data-test-id="model-thoughts"]',
    ownUi:DOM.ownUi || '[data-go-ui]'
  };
  const prefix='请整理本段对话的交接摘要。';
  const SLOTS=['constraints','facts','dead_ends','decisions','next'];
  const SLOT_PRIORITY=['constraints','dead_ends','decisions','facts','next','legacy'];
  const SLOT_MIN_QUOTA={constraints:3,next:2,dead_ends:2,decisions:2,facts:2};
  const MAX_MEMO_ITEMS=26;
  const MEMO_STALL_TIMEOUT_MS=35000;
  // Layer 2 budget: up to 26 telegraphic items, <=140 chars each, <=3800 chars total,
  // prioritized by constraints > dead_ends > decisions > facts > next (with guaranteed next/constraints floor).
  const MEMO_CHAR_BUDGET=3800, POINT_TARGET_CHARS=140, POINT_HARD_CHARS=320;
  const thoughtSelectors=SEL.thoughts;
  const excludedMdSelector=thoughtSelectors+',blockquote,details,[data-example],[data-go-card]';
  const proseSkipSelector=thoughtSelectors+',.function-block,.function-results-panel,[data-call-id],[data-go-checkpoint],'+SEL.ownUi+',details[data-go-card],script,style,button,[hidden]';
  const normalize=s=>String(s || '').replace(/\s+/g,' ').trim();
  const normMatch=s=>String(s || '')
    .normalize('NFKC')
    .replace(/[*_`~]/g,'')
    .replace(/[|｜]/g,' ')
    .replace(/[“”「」『』《》〈〉‘’]/g,'"')
    .replace(/[，、]/g,',')
    .replace(/[。]/g,'.')
    .replace(/[：]/g,':')
    .replace(/[；]/g,';')
    .replace(/[！]/g,'!')
    .replace(/[？]/g,'?')
    .replace(/[（]/g,'(')
    .replace(/[）]/g,')')
    .replace(/[【]/g,'[')
    .replace(/[】]/g,']')
    .replace(/[−－–—]/g,'-')
    .replace(/[＋]/g,'+')
    .replace(/[％]/g,'%')
    .replace(/\\\\/g,'\\')
    .replace(/\s*([,:;!?()[\]])\s*/g,'$1')
    .replace(/\s+/g,' ')
    .trim()
    .toLowerCase();

  const pad2=n=>String(Number(n)).padStart(2,'0');
  const validYmd=(y,m,d)=>y>=1900 && y<=2199 && m>=1 && m<=12 && d>=1 && d<=31;
  const validYm=(y,m)=>y>=1900 && y<=2199 && m>=1 && m<=12;
  const validMd=(m,d)=>m>=1 && m<=12 && d>=1 && d<=31;

  function normalizeDecimalCore(core) {
    let c=String(core || '');
    if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(c)) c=c.replaceAll(',','');
    if (/^\d+\.\d+$/.test(c)) {
      c=c.replace(/(\.\d*?[1-9])0+$/,'$1').replace(/\.0+$/,'');
    }
    return c;
  }

  function extractNumbers(s,opts={}) {
    const forPool=!!opts?.forPool;
    let str=String(s || '').normalize('NFKC');
    const out=[];

    // 1. Canonicalize date tokens (2026-11-25 <-> 2026年11月25日 <-> 2026/11/25 <-> 2026.11.25)
    //    before bare number extraction so dates match across formats without leaking raw day numbers.
    str=str.replace(/(?<!\d)(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g,(match,y,m,d)=>{
      const ny=Number(y), nm=Number(m), nd=Number(d);
      if (!validYmd(ny,nm,nd)) return match;
      out.push(`D:${ny}-${pad2(nm)}-${pad2(nd)}`);
      if (forPool) {
        out.push(`YM:${ny}-${pad2(nm)}`);
        out.push(`MD:${pad2(nm)}-${pad2(nd)}`);
        out.push(String(ny));
      }
      return ' ';
    });
    str=str.replace(/(?<![\d.])(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?![\d.])/g,(match,y,sep,m,d)=>{
      const ny=Number(y), nm=Number(m), nd=Number(d);
      if (!validYmd(ny,nm,nd)) return match;
      out.push(`D:${ny}-${pad2(nm)}-${pad2(nd)}`);
      if (forPool) {
        out.push(`YM:${ny}-${pad2(nm)}`);
        out.push(`MD:${pad2(nm)}-${pad2(nd)}`);
        out.push(String(ny));
      }
      return ' ';
    });
    str=str.replace(/(?<!\d)(\d{4})\s*年\s*(\d{1,2})\s*月(?![\s\d]*[日号])/g,(match,y,m)=>{
      const ny=Number(y), nm=Number(m);
      if (!validYm(ny,nm)) return match;
      out.push(`YM:${ny}-${pad2(nm)}`);
      if (forPool) out.push(String(ny));
      return ' ';
    });
    str=str.replace(/(?<![\d.])(?<!\d[-/])(\d{4})[-/](\d{1,2})(?![\d.])(?![-/]\d)/g,(match,y,m)=>{
      const ny=Number(y), nm=Number(m);
      if (!validYm(ny,nm)) return match;
      out.push(`YM:${ny}-${pad2(nm)}`);
      if (forPool) out.push(String(ny));
      return ' ';
    });
    str=str.replace(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g,(match,m,d)=>{
      const nm=Number(m), nd=Number(d);
      if (!validMd(nm,nd)) return match;
      out.push(`MD:${pad2(nm)}-${pad2(nd)}`);
      return ' ';
    });

    // 2. Extract remaining numbers and numeric ranges, preserving genuine minus signs and blocking sign flips.
    const re=/([+\-−－＋])?(\d+(?:[.,:/-]\d+)*)(?:([%％]))?/g;
    let m;
    while ((m=re.exec(str))!==null) {
      let sign=m[1]?m[1].replace(/[−－]/g,'-').replace(/＋/g,'+'):'';
      // P1-16 & P1-21: a hyphen is a separator (not a minus) ONLY on identifier-like patterns: Latin/digit/underscore
      // before it (NORTH-0521, turn-3), an explicit CJK numbering prefix (批次-3, 编号-7, 批号-2, 序号-1, 东区-0017, 第-2, 图-1, 表-4, 版-2),
      // or a filename tail (验收-1.xlsx). Bare 期/号 are excluded so 本期-500.00 / 上期-1200 / 1号-500 keep their minus sign.
      if (sign==='-' && m[1]==='-' && !m[3] && m.index>0) {
        const prev=str[m.index-1];
        const before=str.slice(Math.max(0,m.index-3),m.index);
        const after=str.slice(re.lastIndex);
        if (/[A-Za-z0-9_]/.test(prev) || /(?:批次|编号|批号|序号|东区|西区|南区|北区|第|图|表|版)$/.test(before) ||
            /^\.[A-Za-z][A-Za-z0-9]{1,5}(?![A-Za-z0-9])/.test(after)) sign='';
      }
      if (sign==='+') sign='';
      const pct=m[3]?'%':'';
      const rawCore=m[2];
      // Unsigned two-endpoint range token (e.g. 10-20, 1-3) normalizes to its endpoints (10~20 / 10至20 <-> 10-20).
      const rangeMatch=!sign && !pct && /^(\d+(?:,\d{3})*(?:\.\d+)?)-(\d+(?:,\d{3})*(?:\.\d+)?)$/.exec(rawCore);
      if (rangeMatch) {
        const a=normalizeDecimalCore(rangeMatch[1]), b=normalizeDecimalCore(rangeMatch[2]);
        if (forPool) out.push(a+'-'+b);
        out.push(a,b);
        continue;
      }
      const core=normalizeDecimalCore(rawCore);
      out.push(sign+core+pct);
    }
    return out;
  }

  function stripProgressCounters(point,ordinalsOnly=false) {
    let s=String(point || '').normalize('NFKC');
    // Allow explicit bounded progress fractions like 3/5 (not dates or ratios > 1).
    s=s.replace(/(?<![\d/.-])(\d{1,3})\/(\d{1,3})(?![\d/.-])/g,(m,a,b)=>{
      const na=Number(a), nb=Number(b);
      return nb>=2 && na<=nb?' ':m;
    });
    // Structural ordinals (e.g. 第2步, 第91步, step 2) are stripped both from points and high-trust plan receipts
    // so 150-step plan ordinals cannot pollute the high-trust number pool.
    s=s.replace(/第\s*\d{1,3}\s*(?:步|轮|段|项|条|阶段|次)/g,' ');
    s=s.replace(/\b(?:step|round|phase|item|stage)\s*#?\d{1,3}\b/gi,' ');
    if (ordinalsOnly) return s;
    // Allow explicit structural progress counts in summary points (e.g. 共4项, 已完成3步),
    // while never exempting quantitative metrics like 行/列/元/工时, and keeping real counts in highTrust sources.
    s=s.replace(/共\s*\d{1,3}\s*(?:项|条|个|步|轮|次|张表|张|份文件|份|页|处|组|类|个文件|文件|步骤)/g,' ');
    s=s.replace(/(?:已完成|完成|剩余|待处理|待办|跳过|失败|成功|新增|修改|删除|更新)了?\s*\d{1,3}\s*(?:项|条|个|步|轮|次|张表|张|份文件|份|页|处|组|类|个文件|文件|步骤)/g,' ');
    // Exempt L1 Handle Table short handles (A1/S1/P1/W1) in L2 points so handle references never trip fabricated-number checks.
    s=s.replace(/(?<![A-Za-z0-9_])[ASPW]\d{1,2}(?![A-Za-z0-9_.])/g,' ');
    // Reduce false rejections on pure code line-number references & technical labels in Chat Mode / /compact summaries
    // without ever exempting bare financial/quantitative numbers or sign flips.
    s=s.replace(/([A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,5})(?::L?\d{1,5}(?:\s*[-~–—:]\s*L?\d{1,5})?|#L\d{1,5}(?:\s*[-~–—]\s*L?\d{1,5})?)/gi,'$1');
    s=s.replace(/(?<![A-Za-z0-9_])L\d{1,5}(?:\s*[-~–—]\s*L?\d{1,5})?(?![A-Za-z0-9_])/g,' ');
    s=s.replace(/\blines?\s*#?\d{1,5}(?:\s*[-~–—]\s*\d{1,5})?\b/gi,' ');
    s=s.replace(/第\s*\d{1,5}(?:\s*[-~–—至到]\s*\d{1,5})?\s*行/g,' ');
    s=s.replace(/\b(?:v|es|utf|sha|md|http|tls|ipv|win|py|python|node|track|wave|tier|level|slot|attempt)[-_ /]?\d+(?:\.\d+){0,2}\b/gi,' ');
    return s;
  }

  function hasSignFlip(num,pool) {
    if (!num || num.includes(':')) return false;
    const opp=num.startsWith('-')?num.slice(1):'-'+num;
    return pool.has(opp) && !pool.has(num);
  }

  function responseMarkdownBlocks(response) {
    if (!response) return [];
    const blocks=[];
    for (const el of response.querySelectorAll(SEL.responseMarkdown)) {
      const owner=el.closest?.(SEL.modelResponse);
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

  function parseReceiptJsonLoose(text) {
    const trimmed=String(text || '').trim();
    if (!trimmed) return null;
    try {return JSON.parse(trimmed);} catch {}
    const firstLine=trimmed.split('\n')[0]?.trim();
    if (firstLine && firstLine.startsWith('{') && firstLine.endsWith('}')) {
      try {return JSON.parse(firstLine);} catch {}
    }
    return null;
  }

  const PRIORITY_RECEIPT_KEYS=['error','ok','status','verified','exit_code','failing_tests','diagnostics','changed_files','branch','port','url','checkpoint_id','path','成品路径','files','total','rows','next_offset','spill_id','output_root','session_id','summary','steps'];

  function flattenJsonValues(value,out,state) {
    if (value===null || value===undefined || state.nodes>=300 || state.chars>=10000) return;
    state.nodes++;
    const t=typeof value;
    if (t==='string' || t==='number' || t==='boolean') {
      const s=normalize(String(value));
      if (s) {
        const piece=s.slice(0,400);
        out.push(piece);
        state.chars+=piece.length+1;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0,60)) {
        flattenJsonValues(item,out,state);
        if (state.nodes>=300 || state.chars>=10000) break;
      }
      return;
    }
    if (t==='object') {
      const entries=Object.entries(value);
      entries.sort(([ka],[kb])=>{
        const ia=PRIORITY_RECEIPT_KEYS.indexOf(ka), ib=PRIORITY_RECEIPT_KEYS.indexOf(kb);
        return (ia<0?99:ia)-(ib<0?99:ib);
      });
      for (const [k,v] of entries) {
        if (typeof v==='string' || typeof v==='number' || typeof v==='boolean') {
          const sv=normalize(String(v)).slice(0,400);
          if (sv) {
            const pair=k+': '+sv;
            out.push(pair);
            state.chars+=pair.length+1;
          }
        } else {
          flattenJsonValues(v,out,state);
        }
        if (state.nodes>=300 || state.chars>=10000) break;
      }
    }
  }

  function extractReceiptEvidence(qEl) {
    const out=[];
    if (!qEl) return out;
    const rawPayloads=[];
    const legacy=[...qEl.querySelectorAll('.function-result-content')];
    if (legacy.length) {
      for (const node of legacy) {
        const text=node.textContent;
        if (text && text.length<=512000) rawPayloads.push(text);
      }
    } else {
      const raw=qEl.textContent || '';
      if (raw.includes('<function_result')) {
        const re=/<function_result\b[^>]*>([\s\S]*?)<\/function_result>/gi;
        let m;
        while ((m=re.exec(raw))!==null) {
          const body=m[1].trim();
          if (body && body.length<=512000) rawPayloads.push(body);
        }
      }
    }
    for (const payload of rawPayloads) {
      if (payload.length<=18000) {
        const clipped=normalize(payload);
        if (clipped) out.push(clipped);
      } else {
        // Head + tail sampling preserves both opening schema/path and trailing error/files/verified/next_offset.
        const head=normalize(payload.slice(0,10000));
        const tail=normalize(payload.slice(-8000));
        if (head) out.push(head);
        if (tail) out.push(tail);
      }
      if (payload.length<=200000) {
        const parsed=parseReceiptJsonLoose(payload);
        if (parsed && typeof parsed==='object') {
          const flat=[];
          flattenJsonValues(parsed,flat,{nodes:0,chars:0});
          if (flat.length) out.push(flat.join(' '));
        }
      }
    }
    return out;
  }

  const toolCodeRe=/function_call_(?:start|end)|<\/?function_result\b|\[SuperAssistant tools\b|\*\*\* Begin Patch\b|"(?:turn|call_id)"\s*:\s*"[0-9a-f-]{6,36}"|"(?:tool|name)"\s*:\s*"(?:office|windows|desktop-commander)(?:\.|_)[A-Za-z_][\w.-]*"|(?:END_)?GO_MEMO_[a-f0-9]{24}/i;
  const BLOCK_BREAK_TAGS=new Set(['TR','LI','P','DIV','H1','H2','H3','H4','H5','H6','DT','DD','BLOCKQUOTE','HR','SECTION','ARTICLE','TABLE','THEAD','TBODY','TFOOT','PRE','UL','OL']);
  const CELL_SPACE_TAGS=new Set(['TD','TH']);

  function extractDelimitedText(root) {
    const out=[];
    const walk=node=>{
      if (!node) return;
      if (node.nodeType===3) {
        if (node.nodeValue) out.push(node.nodeValue);
        return;
      }
      if (node.nodeType!==1) return;
      if (node.matches?.(proseSkipSelector)) return;
      const tag=node.nodeName;
      if (tag==='BR') {out.push('\n');return;}
      const isBlock=BLOCK_BREAK_TAGS.has(tag);
      const isCell=CELL_SPACE_TAGS.has(tag);
      if (isBlock) out.push('\n');
      else if (isCell) out.push(' ');
      for (let child=node.firstChild;child;child=child.nextSibling) walk(child);
      if (isBlock) out.push('\n');
      else if (isCell) out.push(' ');
    };
    walk(root);
    return out.join('');
  }

  function extractIntermediateProse(response) {
    const blocks=responseMarkdownBlocks(response);
    if (!blocks.length) return '';
    const parts=[];
    for (const md of blocks) {
      for (const child of md.childNodes) {
        if (child.nodeType===3) {
          const t=child.nodeValue || '';
          if (t.trim()) parts.push(t);
          continue;
        }
        if (child.nodeType!==1) continue;
        if (child.matches?.(proseSkipSelector)) continue;
        const isCode=child.matches?.('code-block,pre') || !!child.querySelector?.(':scope > code-block,:scope > pre');
        const txt=isCode?(child.textContent || ''):extractDelimitedText(child);
        if (isCode && toolCodeRe.test(txt)) continue;
        if (txt.trim()) parts.push(txt);
      }
    }
    let text=parts.join('\n')
      .replace(/```[\s\S]*?```/g,block=>toolCodeRe.test(block)?' ':block)
      .replace(/\*\*\* Begin Patch[\s\S]*?(?:\*\*\* End Patch|$)/gi,' ')
      .replace(/【本轮工具已就绪】[。.!！]?/g,' ')
      .replace(/(?:END_)?GO_MEMO_[a-f0-9]{24}[\s\S]*$/i,'');
    text=text.split('\n').filter(line=>!toolCodeRe.test(line)).join(' ');
    return normalize(text).slice(0,12000);
  }

  function repairJson(chunk,fixTrailingSlash=false) {
    let out='', inStr=false;
    for (let i=0;i<chunk.length;i++) {
      const ch=chunk[i];
      if (!inStr) {
        if (ch==='"') {inStr=true;out+=ch;continue;}
        if (ch===',') {
          let j=i+1;
          while (j<chunk.length && /\s/.test(chunk[j])) j++;
          if (chunk[j]==='}' || chunk[j]===']') continue;
        }
        out+=ch;continue;
      }
      if (ch==='\n') {out+='\\n';continue;}
      if (ch==='\r') {out+='\\r';continue;}
      if (ch==='\t') {out+='\\t';continue;}
      if (ch.charCodeAt(0)<0x20) {out+='\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0');continue;}
      if (ch==='\\') {
        const next=chunk[i+1];
        if (next===undefined) {out+='\\\\';continue;}
        if (fixTrailingSlash && next==='"') {
          let j=i+2;
          while (j<chunk.length && /\s/.test(chunk[j])) j++;
          const after=chunk[j];
          if (after===',' || after==='}' || after===']') {
            out+='\\\\"';inStr=false;i++;continue;
          }
        }
        if ('"\\/bfnrt'.includes(next)) {out+='\\'+next;i++;continue;}
        if (next==='u' && /^[0-9a-fA-F]{4}$/.test(chunk.slice(i+2,i+6))) {out+=chunk.slice(i,i+6);i+=5;continue;}
        out+='\\\\';continue;
      }
      if (ch==='"') inStr=false;
      out+=ch;
    }
    return out;
  }

  function parseMemoJson(text) {
    let s=String(text || '').trim();
    if (!s) return null;
    s=s.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim();
    const candidates=[s];
    const first=s.indexOf('{'), last=s.lastIndexOf('}');
    if (first>=0 && last>first && (first>0 || last<s.length-1)) candidates.push(s.slice(first,last+1));
    for (const c of candidates) {
      try {return JSON.parse(c);} catch {}
      try {return JSON.parse(repairJson(c,false));} catch {}
      try {return JSON.parse(repairJson(c,true));} catch {}
    }
    return null;
  }

  function extractEntries(data) {
    if (!data || typeof data!=='object' || Array.isArray(data)) return null;
    const entries=[];
    let recognized=false;
    // Extract across slots in priority order with per-slot cap so a huge facts array
    // can never crowd out next / dead_ends / constraints before verification.
    for (const slot of ['constraints','next','dead_ends','decisions','facts']) {
      if (Array.isArray(data[slot])) {
        recognized=true;
        for (const item of data[slot].slice(0,12)) entries.push({slot,item});
      }
    }
    if (Array.isArray(data.items)) {
      recognized=true;
      for (const item of data.items.slice(0,MAX_MEMO_ITEMS)) {
        const slot=SLOTS.includes(item?.slot)?item.slot:'legacy';
        entries.push({slot,item});
      }
    }
    return recognized?entries:null;
  }

  // ---- High-entropy anchor floor (anti-hallucination) ----
  // Prose anchors need >=6 effective chars; IDs / filenames / paths / signed-number(+unit) are high-entropy.
  // An item verifies with >=2 distinct verified anchors, or >=1 verified high-entropy (strong) anchor.
  const effLen=s=>(String(s || '').normalize('NFKC').match(/[\p{L}\p{N}]/gu) || []).length;
  const UNIT_RE='(?:%|‰|元|万元|亿元|万|亿|千|美元|USD|CNY|RMB|行|列|条|个|张|页|份|项|次|步|天|日|周|月|年|小时|分钟|秒|ms|s|KB|MB|GB|TB|px|字|字符|tok|tokens?|件|笔|人|户|台|kg|g|km|m|cm|mm|℃|°C)';
  const numUnitRe=new RegExp('^[+\\-]?\\d[\\d,]*(?:\\.\\d+)?\\s*'+UNIT_RE+'$','i');
  function anchorClass(raw) {
    const s=normalize(raw).normalize('NFKC').replace(/[−－–—]/g,'-');
    if (!s || s.length>380) return '';
    // P1-21: Only classify as 'path' for drive/UNC/scheme/URL, path with extension, or genuine multi-level path.
    // Never treat short slash prose/dates like "收入/支出", "完成/待办", "2026/1", "2026/11/25" as strong 'path' anchors.
    if (/[\\/]/.test(s) && effLen(s)>=4 && !/\s{2,}/.test(s)) {
      const isDateLikeSlash=/^\d{1,4}\/\d{1,2}(?:\/\d{1,4})?$/.test(s);
      const hasDriveOrScheme=/^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|(?:desktop|downloads|project):[\\/]?|https?:\/\/)/i.test(s);
      const hasPathWithExt=/[^\s\\/]\.[A-Za-z][A-Za-z0-9]{1,5}$/.test(s);
      const segs=s.split(/[\\/]+/).filter(Boolean);
      const isMultiLevelPath=!isDateLikeSlash && (
        /^\/[^\s/]+(?:\/[^\s/]+)+$/.test(s) ||
        (segs.length>=3 && !segs.every(seg=>/^[\u3400-\u9fff]{1,2}$/.test(seg))) ||
        (/\\/.test(s) && segs.length>=2 && !/\s/.test(s))
      );
      if (hasDriveOrScheme || hasPathWithExt || isMultiLevelPath) return 'path';
    }
    if (/^[^\s\\/]{1,120}\.[A-Za-z][A-Za-z0-9]{1,5}$/.test(s) && effLen(s)>=3 && !/^\d+(?:\.\d+)?$/.test(s)) return 'file';
    if (numUnitRe.test(s)) return 'num';
    if (/^[+\-]\d[\d,]*(?:\.\d+)?$/.test(s)) return 'num';
    if (/^\d+$/.test(s)) return s.length>=8?'id':'';
    if (/^[0-9a-f]{8,}$/i.test(s)) return 'id';
    if (/^(?=.*\d)(?=.*[\p{L}_])[\p{L}\p{N}_]+(?:[-_:#.][\p{L}\p{N}_]+)+$/u.test(s) && effLen(s)>=4) return 'id';
    if (/^(?=.*\d)[A-Za-z][A-Za-z0-9_]{3,}$/.test(s)) return 'id';
    if (effLen(s)>=16) return 'long';
    if (effLen(s)>=6) return 'prose';
    return '';
  }
  const isStrongAnchor=cls=>cls==='path' || cls==='file' || cls==='num' || cls==='id' || cls==='long';

  function selectWithQuota(records,limit=MAX_MEMO_ITEMS,charBudget=MEMO_CHAR_BUDGET) {
    const buckets=Object.fromEntries(SLOT_PRIORITY.map(s=>[s,[]]));
    const seen=new Set();
    for (const rec of records || []) {
      if (!rec?.point) continue;
      const pk=normMatch(rec.point);
      if (!pk || seen.has(pk)) continue;
      seen.add(pk);
      const slot=SLOT_PRIORITY.includes(rec.slot)?rec.slot:'legacy';
      buckets[slot].push(rec);
    }
    const picked=[];
    let used=0;
    const fits=rec=>picked.length<limit && used+String(rec.point).length<=charBudget;
    const take=rec=>{picked.push(rec);used+=String(rec.point).length;};
    // Pass 1: Reserve minimum guaranteed quota for critical slots (constraints >= 3, next >= 2, dead_ends >= 2).
    for (const slot of SLOT_PRIORITY) {
      const minQ=SLOT_MIN_QUOTA[slot] || 0;
      const list=buckets[slot];
      let n=0;
      while (n<minQ && list.length && fits(list[0])) {take(list.shift());n++;}
    }
    // Pass 2: Fill remaining item + char budget in priority order (skip items that would overflow the char budget).
    for (const slot of SLOT_PRIORITY) {
      const list=buckets[slot];
      for (let i=0;i<list.length && picked.length<limit;) {
        if (fits(list[i])) take(list.splice(i,1)[0]);
        else i++;
      }
    }
    // Return in canonical display slot order.
    const order=[...SLOTS,'legacy'];
    picked.sort((a,b)=>order.indexOf(a.slot || 'legacy')-order.indexOf(b.slot || 'legacy'));
    return picked;
  }

  const empty=[];
  let active=null, checked=-1, checkedPrior=null, checkedSettled=null, seenAt=0, state='', items=empty;
  let lastReasons=[], lastReasonsScope='', failedHints=[], partialCarry=[], partialCarryScope='';
  let fallback=false, degraded=false;

  function bind(ticket) {
    if (active?.id===ticket?.id && active?.source===ticket?.source) return;
    active=ticket;checked=-1;checkedPrior=null;checkedSettled=null;seenAt=0;state='waiting';items=empty;fallback=false;degraded=false;
    const scope=ticket?(ticket.source+'|'+ticket.mode):'';
    if (!ticket || scope!==lastReasonsScope || (ticket.attempt || 1)<=1) {
      lastReasons=[];failedHints=[];lastReasonsScope=scope;
      partialCarry=[];partialCarryScope=scope;
    }
  }
  const matches=(source,model)=>active?.source===source && active.mode===model;

  function prompt(ticket,localSummary='') {
    const tag='GO_MEMO_'+ticket.id;
    const preserved=normalize(localSummary).slice(0,1800);
    const scope=ticket?(ticket.source+'|'+ticket.mode):'';
    const hasCarry=ticket.attempt>1 && partialCarryScope===scope && partialCarry.length>0;
    const reasonText=ticket.attempt>1 && lastReasons.length
      ? '（原因：'+lastReasons.slice(0,3).join('；').slice(0,180)+'）'
      : '';
    const failedHintText=ticket.attempt>1 && failedHints.length
      ? '未通过项：'+failedHints.slice(0,3).join('；').slice(0,220)+'。'
      : '';
    const retryClause=ticket.attempt>1
      ? (hasCarry
          ? `上一份摘要已核验保留${partialCarry.length}条，部分条目未通过${reasonText}。${failedHintText}请只补写未通过项与缺失槽位（本机自动与已保留条目合并去重），每条 ref 锚点须与原文逐字一致且数字、正负号准确。`
          : `上一份摘要未能核对${reasonText}，${failedHintText}请逐条检查 ref 锚点与原文逐字一致且数字、正负号准确。`)
      : '';
    return prefix+'请只总结此前的对话，不执行工具。'+
      (preserved?'[L1 句柄表与硬账本索引]'+preserved+'。':'')+
      '请只输出这唯一一个纯文本代码块（代码块外严禁开场白、解释或重复标签），第一行是 '+tag+'，最后一行是 END_'+tag+'。'+
      '中间仅写 1 个高密度 JSON 续聊增量：{\"constraints\":[...],\"dead_ends\":[...],\"decisions\":[...],\"facts\":[...],\"next\":[...]}，'+
      '每项为 {\"id\":\"C1\",\"point\":\"≤140字电报体\",\"ref\":[\"1-3个高熵短锚点\"],\"supersedes\":[\"旧ID\"],\"calc\":false}（空槽可省，总计≤26条，≤3800字；按 constraints > dead_ends > decisions > facts > next 权重分配）。'+
      '1【禁止复读与短句柄引用】上方[L1 句柄表与硬账本]已含目标/授权/计划/报错及 Handle Table（A1/S1/P1/W1），严禁复述长路径、SHA、原始大表数字、报错栈与计划步骤；引用成品/证据/终端/窗口一律用 A1/S1/P1/W1 短句柄。'+
      '2【高熵语义槽位】只提炼L1算不出的判断：constraints=硬约束与口径更正（原X→改Y，最高优）；dead_ends=已验失败方案→根因→规避；decisions=架构/口径取舍依据；facts=关键衍生结论（勿抄原始表数字）；next=精确下一步与验收标准。'+
      '3【高熵锚点】ref 取自对话或回执的逐字短锚点：散文≥6字，或精确ID/文件名/路径/带符号数值+单位（如 ERR_4012、report_q3.xlsx、-500.00元），每条至少2个不同锚点或1个精确ID/路径/数值+单位；勿粘贴大段原文。跨轮汇总计算置 calc:true 并在 ref 列出核心原数。'+
      '4【显式更替】推翻或修订上段旧条目时必须填 supersedes:[\"旧ID\"]。'+
      '5【必含续接】计划未完成时 next 至少1条可立即执行的游标。严格保留原数字、正负号、路径和编号，禁止寒暄与工具流水账。'+
      retryClause;
  }
  const isPrompt=text=>String(text || '').startsWith(prefix) && /第一行是 GO_MEMO_[a-f0-9]{24}/.test(text);

  function inspect(groups,source,model,revision,prior,settled=true) {
    const isSettled=settled!==false;
    if (!matches(source,model) || checked===revision && checkedPrior===prior && checkedSettled===isSettled) return;
    // P1-20: Never finalize or reject anchors before IndexedDB evidence hydration completes after page reload.
    if (isSettled && ws.context?.isEvidenceHydrated && !ws.context.isEvidenceHydrated(source)) {
      if (state!=='ready') state='posted';
      try {void ws.context.ensureEvidenceHydrated?.(source);} catch {}
      return;
    }
    checked=revision;checkedPrior=prior;checkedSettled=isSettled;
    const scope=source+'|'+model;
    const tag='GO_MEMO_'+active.id;
    const index=groups.findLastIndex(g=>g.q?.textContent.includes(tag));
    if (fallback && state==='ready') {
      if (index>=0 && groups.slice(index+1).some(g=>g.q && !isPrompt(g.label))) {
        fallback=false;degraded=false;state='outdated';items=empty;
      }
      return;
    }
    if (index<0) {state='waiting';items=empty;return;}
    if (groups.slice(index+1).some(g=>g.q && !isPrompt(g.label))) {state='outdated';items=empty;return;}
    const response=groups[index].steps.at(-1)?.response, mdBlocks=responseMarkdownBlocks(response), md=mdBlocks[0] || null;
    const raw=mdBlocks.map(b=>b.textContent || '').join('\n');
    if (!raw.trim()) {
      if (response?.querySelector('[role=alert],button[aria-label^="Retry" i],button[aria-label^="重试"]')) {
        if (state!=='unverified') seenAt=Date.now();
        state='unverified';
      } else state='posted';
      items=empty;return;
    }
    seenAt=Date.now();
    const end='END_'+tag;
    state='unverified';
    let entries=null;
    const bodies=[...mdBlocks.flatMap(b=>Array.from(b.querySelectorAll('pre'),n=>n.textContent)),raw];
    for (const body of bodies) {
      let searchEnd=body.length;
      while (searchEnd>0) {
        const stop=body.lastIndexOf(end,searchEnd);
        if (stop<0) break;
        const start=body.lastIndexOf(tag,stop-1);
        if (start>=0 && stop>start && stop-start<=24000) {
          const parsed=parseMemoJson(body.slice(start+tag.length,stop));
          const extracted=extractEntries(parsed);
          if (extracted) {entries=extracted;break;}
        }
        searchEnd=stop-1;
      }
      if (entries) break;
    }
    const carryValid=(active.attempt || 1)>=2 && partialCarryScope===scope && partialCarry.length>0;
    if (!entries) {
      if (!isSettled) {
        // Streaming reply has not finished emitting END_GO_MEMO_ yet; never consume/clear partialCarry.
        state='posted';
        items=empty;return;
      }
      if (carryValid) {
        const recovered=selectWithQuota(partialCarry,MAX_MEMO_ITEMS);
        lastReasons=[];failedHints=[];partialCarry=[];lastReasonsScope=scope;
        state='ready';
        if (JSON.stringify(items)!==JSON.stringify(recovered)) items=recovered;
        return;
      }
      lastReasons=['输出 JSON 格式无法解析'];failedHints=[];lastReasonsScope=scope;
      items=empty;return;
    }

    // Build evidence corpus (normalized text) + session high-trust number pool (human + receipts + prior)
    // + code-literal number pool from code blocks in prior responses (reduces Chat Mode / /compact false kills).
    const normSources=[];
    const sessionNumPool=new Set();
    const codeLiteralNumPool=new Set();
    const addSource=(text,highTrust=false)=>{
      if (!text) return;
      const nm=normMatch(text);
      if (nm) normSources.push(nm);
      if (highTrust) {
        // Strip only structural step ordinals (e.g. 第91步) from highTrust so plan indices never pollute the pool,
        // while preserving real counts (e.g. 共 3 项, 新增 4 个文件).
        for (const num of extractNumbers(stripProgressCounters(text,true),{forPool:true})) sessionNumPool.add(num);
      }
    };
    const collectCodeBlockNumbers=responseEl=>{
      if (!responseEl) return;
      for (const md of responseMarkdownBlocks(responseEl)) {
        for (const codeEl of md.querySelectorAll('pre,code')) {
          if (codeEl.closest?.(proseSkipSelector)) continue;
          const rawCode=codeEl.textContent || '';
          if (!rawCode.trim() || rawCode.length>24000 || toolCodeRe.test(rawCode)) continue;
          for (const num of extractNumbers(rawCode,{forPool:true})) codeLiteralNumPool.add(num);
        }
      }
    };

    // Segment 2->3 carryover: read prior verified quotes, points, and deterministic fields directly from prior storage.
    if (prior) {
      if (prior.goal) addSource(prior.goal,true);
      for (const item of prior.model || []) {
        if (typeof item?.quote==='string' && item.quote) addSource(item.quote,true);
        if (Array.isArray(item?.quotes)) {
          for (const q of item.quotes) if (typeof q==='string' && q) addSource(q,true);
        }
        if (Array.isArray(item?.ref)) {
          for (const q of item.ref) if (typeof q==='string' && q) addSource(q,true);
        }
        if (typeof item?.point==='string' && item.point) addSource(item.point,true);
      }
      for (const a of prior.verifiedArtifacts || []) addSource(typeof a==='string'?a:(a?.path || ''),true);
      for (const r of prior.results || []) addSource(r,true);
      for (const d of prior.decisions || []) addSource(d,true);
      for (const att of prior.attachments || []) addSource(att,true);
    }

    // Include unmounted earlier turns cached per-route in context.js (survives Gemini virtual scroll).
    const mountedKeys=new Set(groups.map(g=>g.key));
    const memoKey=groups[index]?.key || '';
    const cached=ws.context?.cachedEvidence?.(source,mountedKeys,memoKey) || [];
    for (const entry of cached) {
      for (const t of entry.highTrustTexts || []) addSource(t,true);
      for (const t of entry.texts || []) addSource(t,false);
    }

    // Collect currently mounted turns strictly before the GO_MEMO_ turn.
    let priorTurns=cached.length;
    for (const g of groups.slice(0,index)) {
      if (isPrompt(g.label)) continue;
      priorTurns++;
      const q=normalize(ws.original(g.label || ''));
      if (q) addSource(q,true);
      for (const step of g.steps) {
        for (const receiptText of extractReceiptEvidence(step.q)) addSource(receiptText,true);
        if (step.response) {
          collectCodeBlockNumbers(step.response);
          const answer=normalize(ws.publishedAnswer?.(step.response));
          if (answer) {
            addSource(answer,false);
            // Guarantee space-delimited table cells & list items in evidence corpus even when publishedAnswer joins inline.
            if (step.response.querySelector?.('table,td,th,li')) {
              const delimited=extractIntermediateProse(step.response);
              if (delimited && normMatch(delimited)!==normMatch(answer)) addSource(delimited,false);
            }
          } else {
            const prose=extractIntermediateProse(step.response);
            if (prose) addSource(prose,false);
          }
        }
      }
    }

    // Full-session evidence lookup (normalized + whitespace-insensitive for CJK/number+unit anchors).
    let spaceless=null;
    const evidenceHas=nq=>{
      if (normSources.some(s=>s.includes(nq))) return true;
      const tight=nq.replace(/\s+/g,'');
      if (tight.length<2) return false;
      spaceless??=normSources.map(s=>s.replace(/\s+/g,''));
      return spaceless.some(s=>s.includes(tight));
    };
    const hasMultiTurnMaterial=priorTurns>=2 || (prior?.model?.length || 0)>0;
    const coverageGapOf=list=>{
      if (!list.length) return '';
      let cov={};
      try {cov=ws.context?.coverage?.() || {};} catch {}
      const hasSlotted=list.some(r=>!!r.slot);
      const slotsOf=new Set(list.map(r=>r.slot));
      if (hasSlotted && cov.planOpen && !slotsOf.has('next')) return '计划未完成但缺少 next 续接游标';
      if (hasSlotted && (cov.overrides || 0)>0 && !slotsOf.has('constraints')) return '存在用户纠偏但 constraints 为空';
      if (list.length===1 && hasMultiTurnMaterial) {
        const r=list[0], p=normMatch(r.point);
        if (effLen(r.point)<12 || (r.ref || [r.quote]).some(a=>a && normMatch(a)===p)) return '摘要退化为1条空话或复读锚点';
      }
      return '';
    };

    const verified=[], seenPoints=new Set(), reasons=[], rejectedDetails=[];
    let submittedCount=0, rejectedCount=0, nextRejectedCount=0;
    const recordReject=(slot,pt,reason)=>{
      rejectedCount++;
      if (slot==='next') nextRejectedCount++;
      reasons.push(reason);
      const label=slot && slot!=='legacy'?`[${slot}] `:'';
      const snippet=pt?pt.slice(0,44):'空要点';
      rejectedDetails.push(`${label}${snippet}（${reason}）`);
    };

    for (const {slot,item:entry} of entries.slice(0,36)) {
      if (!entry || typeof entry!=='object') continue;
      submittedCount++;
      if (typeof entry.point!=='string') {
        recordReject(slot,'','第'+submittedCount+'条缺少要点');continue;
      }
      const point=normalize(entry.point);
      if (!point || point.length>POINT_HARD_CHARS) {
        recordReject(slot,point,'第'+submittedCount+'条要点为空或过长');continue;
      }
      // Compact high-entropy anchors ref[] (preferred) with legacy quotes[]/quote as backward-compatible fallback.
      let rawAnchors=[], fromRef=true;
      if (Array.isArray(entry.ref) && entry.ref.length) rawAnchors=entry.ref.filter(q=>typeof q==='string').slice(0,4).map(normalize).filter(Boolean);
      else if (typeof entry.ref==='string' && entry.ref.trim()) rawAnchors=[normalize(entry.ref)];
      else if (Array.isArray(entry.quotes) && entry.quotes.length) {fromRef=false;rawAnchors=entry.quotes.filter(q=>typeof q==='string').slice(0,2).map(normalize).filter(Boolean);}
      else if (typeof entry.quote==='string') {fromRef=false;rawAnchors=[normalize(entry.quote)].filter(Boolean);}
      if (!rawAnchors.length) {
        recordReject(slot,point,'第'+submittedCount+'条缺少锚点');continue;
      }
      const validAnchors=[], seenAnchor=new Set();
      let strong=false, lowEntropy=0;
      for (const q of rawAnchors) {
        if (q.length>380) continue;
        const cls=anchorClass(q);
        if (!cls) {lowEntropy++;continue;}
        const nq=normMatch(q);
        if (!nq || seenAnchor.has(nq)) continue;
        if (!evidenceHas(nq)) continue;
        seenAnchor.add(nq);
        validAnchors.push(q);
        if (isStrongAnchor(cls)) strong=true;
      }
      // ref[]: >=2 distinct verified anchors or >=1 strong (ID/path/filename/signed number+unit/long verbatim).
      // Legacy quotes[] are verbatim excerpts by contract: one verified quote suffices, but the floor rises 3 -> 6 chars.
      if (fromRef?(!strong && validAnchors.length<2):!validAnchors.length) {
        recordReject(slot,point,'第'+submittedCount+'条'+(validAnchors.length?'锚点不足（需2个不同锚点或1个精确ID/路径/数值+单位）':
          lowEntropy?'锚点熵过低（散文须≥6字）':'锚点未在原文或回执中找到'));
        continue;
      }
      const anchorNumSet=new Set();
      for (const q of validAnchors) for (const num of extractNumbers(q,{forPool:true})) anchorNumSet.add(num);
      const pointNums=extractNumbers(stripProgressCounters(point,false),{forPool:false});
      // calc:true allows derived (cross-turn aggregated) numbers only when >=2 numeric operands in verified
      // anchors are themselves in the high-trust session pool; sign flips are never allowed.
      const calcOk=entry.calc===true && [...anchorNumSet].filter(n=>!n.includes(':') && sessionNumPool.has(n)).length>=2;
      let badNum='', signFlipped=false;
      for (const num of pointNums) {
        if (hasSignFlip(num,anchorNumSet)) {badNum=num;signFlipped=true;break;}
        if (!anchorNumSet.has(num) && hasSignFlip(num,sessionNumPool)) {badNum=num;signFlipped=true;break;}
        if (!anchorNumSet.has(num) && !sessionNumPool.has(num) && !codeLiteralNumPool.has(num) && !calcOk) {badNum=num;break;}
      }
      if (badNum) {
        recordReject(slot,point,'第'+submittedCount+'条数字'+badNum+(signFlipped?'正负号不一致':'无原文或回执依据'));
        continue;
      }
      const pointKey=normMatch(point);
      if (seenPoints.has(pointKey)) continue;
      seenPoints.add(pointKey);
      const shown=point.length>POINT_TARGET_CHARS+40?point.slice(0,POINT_TARGET_CHARS+39)+'…':point;
      const record={point:shown,quote:validAnchors[0],ref:validAnchors.map(a=>a.slice(0,120))};
      if (slot && slot!=='legacy') record.slot=slot;
      if (typeof entry.id==='string' && /^[A-Za-z]{0,3}\d{1,3}$/.test(entry.id.trim())) record.id=entry.id.trim().slice(0,6);
      if (Array.isArray(entry.supersedes)) {
        const sup=entry.supersedes.filter(x=>typeof x==='string' && /^[A-Za-z]{0,3}\d{1,3}$/.test(x.trim())).map(x=>x.trim()).slice(0,4);
        if (sup.length) record.supersedes=sup;
      }
      if (entry.calc===true) record.calc=true;
      if (validAnchors.length>1) record.quotes=validAnchors;
      verified.push(record);
    }

    const highRejectRate=submittedCount>=2 && (rejectedCount/submittedCount)>=0.5 && verified.length<3;
    const partialRejected=(active.attempt || 1)<2 && hasMultiTurnMaterial && (highRejectRate || nextRejectedCount>0);
    if (!isSettled && carryValid) {
      // Wait for stream to settle before merging or consuming partialCarry into state='ready'.
      state='posted';
      items=empty;return;
    }
    // Settled-stream coverage gate: degenerate summaries trigger a targeted Attempt-2 repair.
    const coverageGap=isSettled?coverageGapOf(carryValid?[...verified,...partialCarry]:verified,entries):'';
    if (coverageGap && (active.attempt || 1)<2) {
      partialCarry=verified.length?selectWithQuota(verified,MAX_MEMO_ITEMS):[];
      partialCarryScope=scope;
      lastReasons=[coverageGap];failedHints=[coverageGap];lastReasonsScope=scope;
      items=empty;return;
    }
    if ((!verified.length && !carryValid) || partialRejected) {
      if ((active.attempt || 1)<2) {
        partialCarry=verified.length?selectWithQuota(verified,MAX_MEMO_ITEMS):[];
        partialCarryScope=scope;
      }
      lastReasons=reasons.slice(0,4);
      failedHints=rejectedDetails.slice(0,4);
      lastReasonsScope=scope;
      items=empty;return;
    }

    // Merge Attempt-2 repaired items (priority) with verified Attempt-1 items, then apply per-slot quota reservation.
    const merged=carryValid?[...verified,...partialCarry]:verified;
    const finalItems=selectWithQuota(merged,MAX_MEMO_ITEMS);
    lastReasons=[];failedHints=[];partialCarry=[];lastReasonsScope=scope;
    // Attempt-2 still degenerate: accept verified items but flag degraded so notes add the deterministic supplement.
    degraded=!!coverageGap;
    state='ready';
    if (JSON.stringify(items)!==JSON.stringify(finalItems)) items=finalItems;
    for (const blockRoot of mdBlocks) {
      for (const child of blockRoot.children) {
        const block=child.matches('code-block,pre')?child:child.querySelector(':scope > code-block,:scope > pre');
        const body=(block?.querySelector('pre code,code,pre') || block || child).textContent.trim();
        if (body.startsWith(tag) && body.endsWith(end)) (block || child).setAttribute('data-go-checkpoint','');
      }
    }
  }
  // Deterministic fallback: after Attempt-2 fails / times out, release the ticket as a host-only proof so
  // context.js assembles [本机保底摘要] instead of locking the chat.
  function useFallback(id) {
    if (!active || (id && active.id!==id) || state==='ready') return state==='ready' && fallback;
    fallback=true;degraded=true;state='ready';items=empty;partialCarry=[];
    return true;
  }
  // Reserve live-chat synthetic L2 memo prompts strictly for pure non-tool Chat Mode
  // rollovers or explicit user /compact (planEarly). Active tool runs rely on RunJournal
  // auto-harvested coding_capsule + office.plan working_memory instead.
  function canRunForContext({toolRunActive=false,explicitCompact=false}={}) {
    return !toolRunActive || !!explicitCompact;
  }
  async function tryHeadlessCompact(transcript, opts = {}) {
    if (!globalThis.chrome?.runtime?.sendMessage || !transcript) return null;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'gemini-office:subagent',
        op: 'subagent_compact_memo',
        transcript: String(transcript).slice(0, 60000),
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(opts.force ? { force: true } : {})
      });
      if (!res?.ok || !res.memo) return null;
      const flat = [];
      for (const slot of SLOTS) {
        const arr = Array.isArray(res.memo[slot]) ? res.memo[slot] : [];
        for (const text of arr) {
          const clean = normalize(text);
          if (clean) flat.push({ slot, point: clean.slice(0, POINT_TARGET_CHARS), quote: clean.slice(0, 60), headless: true });
        }
      }
      return flat.length ? { ok: true, backend_used: res.backend_used, elapsed_ms: res.elapsed_ms, items: flat.slice(0, MAX_MEMO_ITEMS) } : null;
    } catch {
      return null;
    }
  }
  ws.contextMemo={
    bind,matches,prompt,isPrompt,inspect,useFallback,canRunForContext,tryHeadlessCompact,
    MEMO_STALL_TIMEOUT_MS,
    PRIORITY_RECEIPT_KEYS,
    responseMarkdown,responseMarkdownBlocks,extractReceiptEvidence,extractIntermediateProse,
    extractNumbers,stripProgressCounters,repairJson,parseMemoJson,extractEntries,selectWithQuota,anchorClass,
    get ticket(){return active;},get state(){return state;},
    get items(){return items;},get seenAt(){return seenAt;},
    get fallback(){return fallback;},get degraded(){return degraded;},
    get lastRejectReasons(){return lastReasons;},
    withoutProtocol:text=>text.split(/(?:END_)?GO_MEMO_[a-f0-9]{24}\b/i,1)[0].trim()
  };
})();
