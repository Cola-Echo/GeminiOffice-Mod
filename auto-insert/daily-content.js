// Runs in the extension's isolated world only in the authorized document.
if (!globalThis.geminiOfficeDailyContent) {
  const refs=new Map(),ids=new WeakMap(),metaCache=new WeakMap(),edits=new WeakMap();
  let serial=0,observationVersion=0,ownEditTarget=null;
  let abortEpoch=0;
  const activeDaily=new Set();
  function abortDaily(runId){
    if(!runId)return {ok:false,aborted:0};
    const epoch=++abortEpoch;
    let count=0;
    for(const operation of activeDaily){
      if(operation.runId!==runId)continue;
      operation.epoch=epoch;
      operation.wake?.();
      count++;
    }
    return {ok:true,aborted:count};
  }
  globalThis.chrome?.runtime?.onMessage?.addListener((msg,sender,respond)=>{
    if(sender?.id!==chrome.runtime.id||sender.tab)return;
    if(msg?.op==='daily_abort'||msg?.type==='daily_abort'||msg?.type==='gemini-office:daily-abort'||msg?.type==='gemini-office:daily_abort'){
      respond(abortDaily(String(msg.run_id||'')));
    }
  });
  const contentInstance=globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
  let lastControlPage=null;
  document.addEventListener('input',e=>{if(e.isTrusted && e.target!==ownEditTarget) edits.set(e.target,performance.now());},true);
  const closestAcrossShadow=(el,sel)=>{
    for(let cur=el;cur;cur=cur.parentElement || cur.getRootNode?.()?.host || null){
      if(cur.matches?.(sel)) return cur;
    }
    return null;
  };
  const MAX_SHADOW_ROOTS=512;
  const collectShadowRoots=root=>{
    const roots=[root];
    const seen=new Set([root]);
    const skip=new Set(['SCRIPT','STYLE','NOSCRIPT','LINK','META','BR','HR','IMG','INPUT','TEXTAREA','SELECT','OPTION','SVG','PATH','VIDEO','AUDIO','CANVAS','IFRAME']);
    for(let i=0;i<roots.length && roots.length<MAX_SHADOW_ROOTS;i++){
      const cur=roots[i];
      if(!cur) continue;
      if(cur.nodeType===1 && cur.shadowRoot && !seen.has(cur.shadowRoot)){seen.add(cur.shadowRoot);roots.push(cur.shadowRoot);}
      if(typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined'){
        try{
          const tw=document.createTreeWalker(cur,NodeFilter.SHOW_ELEMENT);
          for(let el=tw.nextNode();el && roots.length<MAX_SHADOW_ROOTS;el=tw.nextNode()){
            if(!skip.has(el.tagName) && el.shadowRoot && !seen.has(el.shadowRoot)){seen.add(el.shadowRoot);roots.push(el.shadowRoot);}
          }
          continue;
        }catch{}
      }
      const kids=cur.querySelectorAll?cur.querySelectorAll('form,dialog,[role=dialog],[role=alertdialog],main,section,div,article,aside,header,footer'):[];
      for(const el of kids){
        if(el.shadowRoot && !seen.has(el.shadowRoot) && roots.length<MAX_SHADOW_ROOTS){seen.add(el.shadowRoot);roots.push(el.shadowRoot);}
      }
    }
    return roots;
  };
  const queryAllDeep=(root,sel,preRoots=null)=>{
    const out=[],seen=new Set();
    const roots=Array.isArray(preRoots)?preRoots:collectShadowRoots(root);
    for(const r of roots){
      if(r.nodeType===1 && r.matches?.(sel) && !seen.has(r)){seen.add(r);out.push(r);}
      let list=[];
      try{list=r.querySelectorAll?r.querySelectorAll(sel):[];}catch{continue;}
      for(const el of list){
        if(!seen.has(el)){seen.add(el);out.push(el);}
      }
    }
    return out;
  };
  const deepElementFromPoint=(x,y)=>{
    let root=document,el=null;
    for(let depth=0;depth<12;depth++){
      const hit=root?.elementFromPoint?.(x,y);
      if(!hit || hit===el) break;
      el=hit;
      if(el.shadowRoot) root=el.shadowRoot;
      else break;
    }
    return el;
  };
  const nodeVisBasic=n=>{
    if(!n||!n.isConnected||closestAcrossShadow(n,'[hidden],[inert],[aria-hidden=true]')) return false;
    if(typeof n.checkVisibility==='function'){
      try{if(n.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return true;}catch{}
    }
    const st=getComputedStyle(n);
    if(st.display==='none'||st.visibility==='hidden') return false;
    const r=n.getBoundingClientRect();
    return r.width>0 && r.height>0;
  };
  const visible=el=>{
    if(!el||!el.isConnected) return false;
    const t=(el.type||'').toLowerCase();
    // Exempt input[type="file"] from opacity:0 / display:none / visibility:hidden / hidden-attr rejection
    // when its label or ancestor upload wrapper is visible (standard in React/Vue/AntD).
    if(el.tagName==='INPUT' && t==='file'){
      if(el.disabled) return false;
      const anc=el.parentElement || el.getRootNode?.()?.host || null;
      if(closestAcrossShadow(anc,'[inert]')) return false;
      if(nodeVisBasic(el)) return true;
      if(Array.from(el.labels||[]).some(nodeVisBasic)) return true;
      const wrap=closestAcrossShadow(anc,'label,button,[role=button],form,dialog,[role=dialog],[role=alertdialog],div,section,main');
      return nodeVisBasic(wrap);
    }
    if(closestAcrossShadow(el,'[hidden],[inert],[aria-hidden=true]')) return false;
    const check=el.checkVisibility?.bind(el);
    if(!check) return true;
    if(check({checkOpacity:true,checkVisibilityCSS:true})) return true;
    if(el.tagName==='INPUT' && ['checkbox','radio'].includes(t) &&
       getComputedStyle(el).opacity==='0' && el.parentElement?.checkVisibility?.({checkOpacity:true,checkVisibilityCSS:true})) {
      return check({checkOpacity:false,checkVisibilityCSS:true});
    }
    return false;
  };
  const rp=globalThis.geminiOfficeRiskPolicy || null;
  // happy-dom treats hyphens as word boundaries for ~= and rejects bare values before i.
  // Use the policy's exact HTML tokens and leave its other selectors to the DOM.
  const secretAutocompleteTokens=new Set();
  const secretSelector=(rp?.secretSelector || '').split(',').filter(rule=>{
    const token=/^\[autocomplete~="([\w-]+)" i\]$/.exec(rule.trim());
    if(!token) return true;
    secretAutocompleteTokens.add(token[1].toLowerCase());
    return false;
  }).join(',').replace(/(\[autocomplete[*^~$|]?=)([\w-]+)(\s+i\])/g,'$1"$2"$3');
  const secretNameRe=rp?.secretName || /密码|验证码|动态口令|credit.card.number|card.?number|cvv|cvc|password|passwd|passphrase|one.time.code|\botp\b/i;
  const secretAutocompleteRe=/password|one-time-code|(?:^|\s)cc-/i;
  function isSecretAttrInput(el){
    if(!el || (el.nodeType!=null && el.nodeType!==1) || !el.tagName) return false;
    const attr=el.getAttribute?.('autocomplete');
    if(attr && attr.toLowerCase().split(/[\t\n\f\r ]+/).some(token=>secretAutocompleteTokens.has(token))) return true;
    if(String(el.tagName||'').toLowerCase()!=='input') return false;
    if(String(el.type||'').toLowerCase()==='password') return true;
    return secretAutocompleteRe.test(String(attr || el.autocomplete || ''));
  }
  function hasSecretInput(root){
    if(!root || !root.querySelectorAll) return false;
    for(const inp of root.querySelectorAll('input')){
      if(isSecretAttrInput(inp)) return true;
    }
    return false;
  }
  const controls='input:not([type=hidden]),textarea,select,button,a[href],a:not([href]),summary,[contenteditable=true],[contenteditable=plaintext-only],[tabindex="0"],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=option],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=combobox],[role=textbox],[role=searchbox],[role=listbox],[role=slider],[role=treeitem]';
  const clean=s=>String(s??'').replace(/\s+/g,' ').trim();
  function isSecretControl(el){
    if(!el || (el.nodeType!=null && el.nodeType!==1) || !el.tagName) return false;
    if(isSecretAttrInput(el) || (secretSelector && el.matches?.(secretSelector))) return true;
    const tag=String(el.tagName||'').toLowerCase();
    const type=String(el.type||'').toLowerCase();
    const roleAttr=String(el.getAttribute?.('role')||'').toLowerCase();
    const isEditable=tag==='input' || tag==='textarea' || el.isContentEditable || roleAttr==='textbox' || roleAttr==='searchbox';
    if(!isEditable || ['button','submit','reset','checkbox','radio','file','image'].includes(type)) return false;
    const labelledBy=el.getAttribute?.('aria-labelledby')?.split(/\s+/).map(id=>el.getRootNode?.()?.getElementById?.(id)?.textContent || '').join(' ').trim();
    const labelText=Array.from(el.labels || [],l=>l.innerText || l.textContent).join(' ');
    const wrapLabel=closestAcrossShadow(el,'label')?.innerText || '';
    const nonValText=(!el.isContentEditable && tag!=='input' && tag!=='textarea') ? el.innerText : '';
    const combined=clean([el.getAttribute?.('aria-label'),labelledBy,labelText,wrapLabel,el.placeholder,el.title,nonValText,el.name,el.id].filter(Boolean).join(' '));
    return secretNameRe.test(combined);
  }
  const label=el=>{
    const isFile=el.tagName==='INPUT' && (el.type||'').toLowerCase()==='file';
    const wrapLbl=isFile && !el.labels?.length ? closestAcrossShadow(el,'label')?.innerText : '';
    const labelledBy=el.getAttribute?.('aria-labelledby')?.split(/\s+/).map(id=>el.getRootNode?.()?.getElementById?.(id)?.textContent || '').join(' ').trim();
    return clean(el.getAttribute?.('aria-label') || labelledBy || el.labels?.[0]?.innerText || wrapLbl || el.placeholder ||
      (!el.isContentEditable && el.innerText) || el.title || el.name || el.getAttribute?.('alt') ||
      (el.tagName==='INPUT' && ['submit','button','reset'].includes((el.type||'').toLowerCase()) ? el.value : '') ||
      (isFile ? ('file-upload'+(el.accept?' '+el.accept:'')) : '')).slice(0,240);
  };
  function roleOf(el){
    const explicit=el.getAttribute?.('role');
    if(explicit) return explicit.toLowerCase();
    const tag=el.tagName;
    if(tag==='BUTTON') return 'button';
    if(tag==='SUMMARY') return 'disclosuretriangle';
    if(tag==='A') return 'link';
    if(tag==='SELECT') return 'combobox';
    if(tag==='TEXTAREA') return 'textbox';
    if(tag==='INPUT'){
      const t=(el.type||'text').toLowerCase();
      if(t==='checkbox') return 'checkbox';
      if(t==='radio') return 'radio';
      if(['submit','button','reset','image'].includes(t)) return 'button';
      if(t==='search') return 'searchbox';
      if(t==='range') return 'slider';
      if(t==='number') return 'spinbutton';
      if(t==='file') return 'button';
      return 'textbox';
    }
    if(el.isContentEditable) return 'textbox';
    return 'button';
  }
  function identityHash(el){
    let h=2166136261;
    const key=roleOf(el)+'|'+label(el);
    for(let i=0;i<key.length;i++) h=Math.imul(h^key.charCodeAt(i),16777619);
    return (h>>>0).toString(36);
  }
  function rowKey(el){
    const row=closestAcrossShadow(el,'tr,[role=row],li,[role=listitem]');
    if(!row)return '';
    for(const attr of ['data-row-key','data-row-id','row-id','data-id']){
      const key=row.getAttribute(attr);
      if(key)return attr+'='+key;
    }
    const cell=row.querySelector(':scope > th[scope=row],:scope > [role=rowheader]') ||
      row.querySelector(':scope > td,:scope > [role=gridcell],:scope > [role=cell]');
    return cell && !cell.contains(el) && !cell.querySelector('input,select,textarea,[contenteditable=true]')
      ? clean(cell.innerText) : '';
  }
  function isSensitiveDynamicLabel(txt){
    const s=clean(txt);
    if(!s) return false;
    if(readOrQuery.test(s)) return false;
    return finance.test(s) || explicitPayAction.test(s) || destructive.test(s) || clearOnly.test(s);
  }
  function token(el){
    let num=ids.get(el);
    const record=rowKey(el);
    if(num && metaCache.get(el)?.record!==record){refs.delete(num);num=null;}
    if(!num){num=++serial;ids.set(el,num);refs.set(num,el);}
    const r=el.getBoundingClientRect?.() || {x:0,y:0,width:0,height:0};
    metaCache.set(el,{
      tag:el.tagName,role:roleOf(el),record,root:document.documentElement,hash:identityHash(el),
      label:label(el),
      id:el.id && el.id.length<=60 ? el.id : '',
      testid:el.getAttribute?.('data-testid') || '',
      x:Math.round(r.x||0),y:Math.round(r.y||0)
    });
    return 'c'+num;
  }
  function resolveRef(ref,{allowTextChange=false}={}) {
    const m=/^c([1-9]\d*)(?:-([a-z0-9]+))?$/.exec(String(ref||''));
    if(!m) return null;
    let el=refs.get(Number(m[1]));
    if(el && metaCache.get(el)?.root!==document.documentElement) return null;
    if(el && !el.isConnected){
      const old=metaCache.get(el);
      const attr=old?.id?'id':old?.testid?'data-testid':null;
      if(!attr) return null;
      const value=old.id || old.testid;
      const expectedHash=m[2] || old.hash || '';
      const baseHits=queryAllDeep(document,'['+attr+']').filter(n=>n.getAttribute(attr)===value && visible(n) &&
        n.tagName===old.tag && n.type===el.type && roleOf(n)===old.role && rowKey(n)===old.record);
      const exactHits=expectedHash?baseHits.filter(n=>identityHash(n)===expectedHash):baseHits;
      let rebound=null;
      if(exactHits.length===1 && !isSecretControl(exactHits[0])){
        rebound=exactHits[0];
      } else if(!exactHits.length && baseHits.length===1 && !isSecretControl(baseHits[0])){
        // Wave 1: Relax dynamic label changes (e.g. "播放" <-> "暂停") when rebinding a uniquely identified
        // non-sensitive control by id or data-testid; strictly reject financial/destructive label swaps!
        const cand=baseHits[0];
        const nextLbl=label(cand);
        const oldLbl=old.label || '';
        if(allowTextChange || (!isSensitiveDynamicLabel(oldLbl) && !isSensitiveDynamicLabel(nextLbl))){
          rebound=cand;
        }
      }
      if(!rebound) return null;
      const nr=rebound.getBoundingClientRect?.() || {x:old.x||0,y:old.y||0};
      el=rebound;refs.set(Number(m[1]),el);ids.set(el,Number(m[1]));
      metaCache.set(el,{...old,label:label(el),x:Math.round(nr.x||0),y:Math.round(nr.y||0)});
    }
    if(!el||!visible(el)||isSecretControl(el)) return null;
    const prev=metaCache.get(el);
    if(prev?.record!==rowKey(el))return null;
    const expectedHash=m[2] || prev?.hash || '';
    if(expectedHash&&identityHash(el)!==expectedHash&&!allowTextChange){
      const r=el.getBoundingClientRect?.() || {x:0,y:0};
      const stableId=Boolean(prev?.id && el.id===prev.id);
      const stableTid=Boolean(prev?.testid && el.getAttribute?.('data-testid')===prev.testid);
      const stablePos=Boolean(prev && prev.tag===el.tagName && prev.role===roleOf(el) && Math.abs(Math.round(r.x||0)-prev.x)<=24 && Math.abs(Math.round(r.y||0)-prev.y)<=24);
      if(!stableId && !stableTid && !stablePos) return null;
      if(isSensitiveDynamicLabel(label(el)) && !isSensitiveDynamicLabel(prev?.label || '')) return null;
    }
    return el;
  }
  function isClickableCandidate(el,styleCache=null){
    const styleOf=node=>{
      if(styleCache && styleCache.has(node)) return styleCache.get(node);
      const st=getComputedStyle(node);
      if(styleCache) styleCache.set(node,st);
      return st;
    };
    if(el.tagName==='A' && !el.hasAttribute('href')){
      if(!label(el) && el.getAttribute('tabindex')==null && styleOf(el).cursor!=='pointer') return false;
    }
    if(el.hasAttribute('tabindex') && el.getAttribute('tabindex')==='0' && !el.matches('input,textarea,select,button,a,[role],[contenteditable]')){
      if(!label(el) && styleOf(el).cursor!=='pointer') return false;
    }
    return true;
  }
  function collectDeepText(root,maxLen=64000){
    if(!root) return '';
    const skipTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','TEXTAREA']);
    const extractFromScope=(scope,budget)=>{
      if(!scope || budget<=0) return '';
      const roots=collectShadowRoots(scope);
      if(roots.length<=1){
        // Pure light DOM fast path (also avoids textarea values via innerText).
        return String(scope.innerText ?? '').slice(0,budget);
      }
      const parts=[];
      let len=0;
      const visitedShadows=new Set();
      const walk=node=>{
        if(!node || len>=budget) return;
        if(node.nodeType===3){
          const chunk=String(node.nodeValue||'').replace(/\s+/g,' ').trim();
          if(chunk){parts.push(chunk);len+=chunk.length+1;}
          return;
        }
        if(node.nodeType===11){
          if(visitedShadows.has(node)) return;
          visitedShadows.add(node);
          for(const c of node.childNodes||[]) walk(c);
          return;
        }
        if(node.nodeType!==1) return;
        if(skipTags.has(node.tagName) || isSecretControl(node) || !visible(node)) return;
        if(node.tagName==='SLOT'){
          const assigned=typeof node.assignedNodes==='function'?node.assignedNodes({flatten:true}):[];
          if(assigned && assigned.length) return;
        }
        if(node.shadowRoot) walk(node.shadowRoot);
        for(const c of node.childNodes||[]) walk(c);
      };
      walk(scope);
      return parts.join('\n').slice(0,budget);
    };
    if(root!==document){
      return extractFromScope(root,maxLen);
    }
    const mainEl=document.querySelector('main');
    if(!mainEl || !visible(mainEl)){
      return extractFromScope(document.body || document.documentElement,maxLen);
    }
    const mainText=extractFromScope(mainEl,maxLen);
    // P1-44: Never drop Portal dialogs/modals/toasts/alerts/live-regions mounted under <body> outside <main>
    // (standard in AntD, MUI, Radix, ElementPlus, Sonner).
    const portalSel=[
      'dialog[open]','[role="dialog"]','[role="alertdialog"]','[aria-modal="true"]',
      '[role="alert"]','[role="status"]','[aria-live]:not([aria-live="off"])','output',
      '[data-radix-portal]','[data-sonner-toaster]',
      '[class*="toast" i]','[class*="notification" i]','[class*="snackbar" i]',
      '[class*="ant-message" i]','[class*="ant-notification" i]','[class*="ant-modal" i]',
      '[class*="MuiSnackbar" i]','[class*="MuiDialog" i]','[class*="el-message" i]','[class*="el-dialog" i]'
    ].join(',');
    const rawPortals=[];
    if(document.body){
      for(const el of queryAllDeep(document.body,portalSel)){
        if(!el || !visible(el) || mainEl.contains(el)) continue;
        rawPortals.push(el);
      }
      // Also catch generic portal root wrappers mounted directly under <body> with fixed/high-z overlay styling.
      for(const child of Array.from(document.body.children || [])){
        if(!child || child===mainEl || mainEl.contains(child) || child.contains(mainEl)) continue;
        if(['SCRIPT','STYLE','LINK','META','NOSCRIPT','HEADER','NAV','FOOTER','ASIDE'].includes(child.tagName)) continue;
        if(!visible(child)) continue;
        let st;
        try{st=getComputedStyle(child);}catch{continue;}
        const z=Number.parseInt(st.zIndex,10);
        if(st.position==='fixed' || (Number.isFinite(z) && z>=10)){
          rawPortals.push(child);
        }
      }
    }
    if(!rawPortals.length) return mainText;
    // Deduplicate nested portal elements so ancestor + child aren't double-counted.
    const uniquePortals=[];
    for(const el of rawPortals){
      if(uniquePortals.some(p=>p===el || p.contains?.(el))) continue;
      for(let i=uniquePortals.length-1;i>=0;i--){
        if(el.contains?.(uniquePortals[i])) uniquePortals.splice(i,1);
      }
      uniquePortals.push(el);
    }
    const extraParts=[];
    const portalBudget=Math.min(16000,Math.max(2000,maxLen));
    let extraLen=0;
    for(const el of uniquePortals){
      if(extraLen>=portalBudget) break;
      const t=extractFromScope(el,portalBudget-extraLen).trim();
      if(t && !mainText.includes(t)){
        extraParts.push(t);
        extraLen+=t.length+1;
      }
    }
    if(!extraParts.length) return mainText;
    const portalBlock=extraParts.join('\n');
    if(!mainText) return portalBlock.slice(0,maxLen);
    if(mainText.length+1+portalBlock.length<=maxLen) return mainText+'\n'+portalBlock;
    // Preserve room for portal/toast text at the tail if <main> filled the entire budget.
    const keepPortal=portalBlock.slice(0,Math.min(portalBlock.length,Math.max(1000,Math.floor(maxLen*0.25))));
    return mainText.slice(0,Math.max(0,maxLen-keepPortal.length-1))+'\n'+keepPortal;
  }
  function listControls(scopeSel=null,includeViewportOnly=false){
    let scanRoots=[document];
    const shadowCache=new Map();
    const getRoots=root=>{
      let cached=shadowCache.get(root);
      if(!cached){cached=collectShadowRoots(root);shadowCache.set(root,cached);}
      return cached;
    };
    if(scopeSel){
      try{
        const matched=queryAllDeep(document,scopeSel,getRoots(document)).filter(visible);
        if(!matched.length) return {list:[],roots:[],error:null};
        scanRoots=matched;
      }catch(err){
        return {list:[],roots:[],error:String(err?.message||err)};
      }
    }
    const seen=new Set();
    const styleCache=new WeakMap();
    const styleOf=el=>{
      let st=styleCache.get(el);
      if(st===undefined){
        try{st=getComputedStyle(el);}catch{st=null;}
        styleCache.set(el,st);
      }
      return st;
    };
    const inDialog=[],inView=[],outside=[];
    const rectInViewport=r=>r.bottom>0 && r.right>0 && r.top<innerHeight && r.left<innerWidth;
    const inViewportCheck=el=>{
      const r=el.getBoundingClientRect?.();
      if(!r) return true;
      if(r.width<=0 && r.height<=0){
        if(el.tagName==='INPUT' && (el.type||'').toLowerCase()==='file'){
          const lb=(el.labels?.[0] || closestAcrossShadow(el,'label'))?.getBoundingClientRect?.();
          if(lb) return lb.width>0 && lb.height>0 && rectInViewport(lb);
        }
        return false;
      }
      return rectInViewport(r);
    };
    const pushEl=(el,fromDialog)=>{
      if(seen.has(el) || !visible(el) || isSecretControl(el) || !isClickableCandidate(el,styleCache)) return;
      seen.add(el);
      if(fromDialog || closestAcrossShadow(el,'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')){
        inDialog.push(el);
      } else if(inViewportCheck(el)){
        inView.push(el);
      } else if(!includeViewportOnly){
        outside.push(el);
      }
    };
    // Tier 1: Scan active modals/dialogs FIRST so portals mounted at the bottom of <body> never get starved!
    // Reuse a single collectShadowRoots pass per scanRoot across Tiers 1, 2, and 3.
    const dialogSel='dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]';
    for(const root of scanRoots){
      const preRoots=getRoots(root);
      for(const dlg of queryAllDeep(root,dialogSel,preRoots)){
        if(!visible(dlg)) continue;
        for(const el of queryAllDeep(dlg,controls,getRoots(dlg))) pushEl(el,true);
      }
    }
    // Tier 2 & 3: Main controls across scanRoots (reusing cached shadow roots)
    for(const root of scanRoots){
      for(const el of queryAllDeep(root,controls,getRoots(root))) pushEl(el,false);
    }
    // Bounded cursor:pointer heuristic for custom clickable widgets (divs/spans/lis/icons)
    // Filter cheap DOM properties BEFORE layout queries (getBoundingClientRect/getComputedStyle) to avoid thrashing.
    let pointerAdded=0;
    const POINTER_CAP=40;
    const pointerTags=new Set(['DIV','SPAN','LI','I','SVG','IMG','P','H3','H4','TD']);
    for(const root of scanRoots){
      if(pointerAdded>=POINTER_CAP) break;
      const roots=getRoots(root);
      for(const r of roots){
        if(pointerAdded>=POINTER_CAP) break;
        const cands=r.querySelectorAll?r.querySelectorAll('div,span,li,i,img,p,h3,h4,td'):[];
        for(const el of cands){
          if(pointerAdded>=POINTER_CAP) break;
          if(seen.has(el) || !pointerTags.has(el.tagName)) continue;
          const anc=el.parentElement;
          if(anc && seen.has(anc)) continue;
          const hasAttrLbl=Boolean(el.getAttribute?.('aria-label') || el.title || el.getAttribute?.('alt'));
          if(!hasAttrLbl){
            const rawTxt=el.textContent;
            if(!rawTxt) continue;
            const trimmedLen=rawTxt.trim().length;
            if(!trimmedLen || trimmedLen>160) continue;
          }
          if(isSecretControl(el)) continue;
          if(el.querySelector?.('button,a[href],input,select,textarea,[role=button],[role=link]')) continue;
          if(!visible(el)) continue;
          const rect=el.getBoundingClientRect?.();
          if(!rect || rect.width<10 || rect.height<10 || rect.width>600 || rect.height>200) continue;
          const inDlg=Boolean(closestAcrossShadow(el,dialogSel));
          const inV=rectInViewport(rect);
          if(!inDlg && !inV && (!scopeSel || includeViewportOnly)) continue;
          const st=styleOf(el);
          if(!st || st.cursor!=='pointer') continue;
          const lbl=label(el);
          if(!lbl || lbl.length>80) continue;
          seen.add(el);
          pointerAdded++;
          if(inDlg) inDialog.push(el);
          else if(inV) inView.push(el);
          else outside.push(el);
        }
      }
    }
    return {list:inDialog.concat(inView,outside),roots:scanRoots,error:null};
  }
  function directMatches(args) {
    if(typeof args.selector==='string' && args.selector.trim()){
      const nodes=queryAllDeep(document,args.selector.trim()).filter(el=>!isSecretControl(el) && visible(el));
      return {nodes,rank:0};
    }
    const needle=clean(args.text ?? args.text_contains).toLowerCase();
    if(!needle) return {nodes:[],rank:2};
    const {list}=listControls(null,false);
    const exact=list.filter(el=>label(el).toLowerCase()===needle);
    if(exact.length) return {nodes:exact,rank:0};
    const partial=list.filter(el=>label(el).toLowerCase().includes(needle));
    if(partial.length) return {nodes:partial,rank:1};
    const leaves=queryAllDeep(document,'button,a,[role=button],[role=menuitem],[role=tab],[role=option],label,span,div,li')
      .filter(el=>visible(el)&&!isSecretControl(el)&&clean(el.innerText).toLowerCase()===needle);
    return {nodes:leaves.filter(el=>!leaves.some(other=>el!==other&&el.contains(other))),rank:2};
  }
  function resolveTarget(args){
    const allowChange=args.allow_text_change===true || ['wait','result_value','read'].includes(args.action);
    if(args.ref) return resolveRef(args.ref,{allowTextChange:allowChange});
    if(args.nth!=null && (!Number.isInteger(args.nth) || args.nth<0)) throw Error('nth 需要从 0 开始的整数');
    const {nodes}=directMatches(args);
    if(nodes.length>1 && args.nth==null)throw Error('target_ambiguous：同一文档匹配多个控件，请按快照选择 ref 或指定 nth');
    return nodes[args.nth ?? 0] || null;
  }
  function localStates(el){
    const states={};
    if(el.tagName==='INPUT' && ['checkbox','radio'].includes(el.type)) states.checked=el.indeterminate?'mixed':el.checked;
    for(const k of ['checked','selected','expanded','pressed']){
      if(el.hasAttribute('aria-'+k)) states[k]=el.getAttribute('aria-'+k);
    }
    return states;
  }
  // Aligned with canonical runtime/cua-v2/cua-risk-policy.json (via work-origin.js globalThis.geminiOfficeRiskPolicy)
  const finance=rp?.payment || /支付|付款|转账|汇款|打款|充值|提现|扣款|发红包|结算|提交订单|购买|下单|放款|划拨|收银台|\b(?:pay|payment|checkout|purchase|remit|withdraw|billing|charge|transfer)\b/i;
  const readOrQuery=rp?.readDetails || /^(?:查看|查询|检索|浏览|打印|导出|下载|筛选|统计|汇总|分析)(?:.*?(?:支付|付款|转账|汇款|结算|账单|采购|订单|财务|资金|收费|收款|营业额|利润|报表|明细|Excel|CSV))?(?:记录|明细|详情|历史|凭证|列表|报表|账单|单据|数据)?$|^(?:支付|付款|转账|汇款|结算|订单结算|账单|采购|购买|付费|收费|收款|销售|利润|营业额|进销存)(?:记录|明细|详情|历史|凭证|列表|管理|报表|查询|设置|方式|标准|中心|单据|申请|统计|汇总|分析|导出|须知|说明|指南|帮助|升级|方案|套餐)$|^(?:财务|资金|经营|利润|销售|收支)(?:报表|明细|详情|记录|查询|管理|统计|汇总|分析|导出)$|^(?:view|show|print|export|download|list|manage|search|filter|query|report)\s+(?:payment|transfer|billing|order|purchase|sales|profit|revenue|finance|financial|ledger|report)s?(?:\s+(?:history|details|receipt|list|records?|excel|csv))?$|^(?:payment\s+methods?|(?:\w+\s+)?billing(?:\s*(?:&|and)\s*plans?|\s+(?:settings|history|info|details|overview|portal|dashboard|summary|plans?|invoices?))?|purchase\s+(?:history|orders?|details|records?|list|guide|info)|(?:order|payment|transfer|transaction)\s+(?:history|details|records?|list|summary|log)|(?:file|data)\s+transfer|transfer\s+files?|transfer\s+to\s+(?:folder|project|team|group|archive|trash|bin|workspace|directory|channel|board)|git\s+checkout(?:\s+\S+)*|checkout\s+(?:branch|tag|commit|pr|pull\s+request|code|repo)(?:\s+\S+)*|export\s+to\s+excel|upgrade\s+plan|pricing(?:\s+plans?)?)$/i;
  const explicitPayAction=rp?.explicitPayment || /(?:立即|确认|提交|完成|执行|去|同意并)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|提交订单|确认订单|发红包|确认扣款|收银台|\b(?:pay|checkout|transfer|remit|withdraw|purchase)\s+now\b|\b(?:confirm|submit|complete|execute|make)\s+(?:payment|transfer|order|checkout|purchase|withdrawal)\b|\b(?:place\s+order|wire\s+transfer|withdraw\s+funds|charge\s+card)\b|^\s*(?:checkout|pay)\s*$/i;
  const amountOrPayee=rp?.amountOrPayee || /收款[方人户名]|付款[方人]|收款账号|实付|应付|合计|总价|金额|[¥￥$€£]|\b(?:amount|payee|recipient|total|checkout)\b/i;
  const financialConfirmCtx=rp?.financialConfirmContext || /确认(?:支付|付款|转账|汇款|打款|充值|提现|结算|下单|购买|扣款)|(?:支付|付款|转账|汇款|订单)确认|提交支付|收银台|\bcheckout\b|\bconfirm\s+(?:payment|transfer|order|purchase|checkout|withdrawal)\b/i;
  const destructive=rp?.destructive || /永久删除|彻底删除|彻底清除|确认删除|批量删除|删除(?:全部|所有)|永久注销|注销(?!登录)|销户|解绑|销毁|清空(?:全部|所有|数据|回收站|账[号户]|库|表)|全部删除|全部清空|强制删除|恢复出厂|卸载|格式化(?:磁盘|分区|驱动器)?|(?:确认|立即|同意)?授权(?:应用|访问|登录|给)|\b(?:permanently\s+delete|delete\s+permanently|confirm\s+(?:delete|remove)|delete\s+(?:my\s+|this\s+|the\s+)?(?:account|user|workspace|organization|org|project|repo|repository|database|all)|close\s+account|remove\s+account|unbind|revoke|grant\s+(?:access|permission)|authorize\s+(?:app|application|access|oauth)|factory\s+reset|uninstall|empty\s+recycle\s+bin|format\s+(?:disk|drive|volume)|wipe\s+all|destroy(?:\s+all)?|purge(?:\s+all)?)\b/i;
  const dialogDestructive=rp?.dialogDestructive || /删除|清除|移除|清空|销毁|\b(?:delete|remove|erase|purge|destroy|wipe|clear\s+all)\b/i;
  const clearOnly=rp?.clearOnly || /^清空$|清空(?:全部|所有|数据|回收站|内容|记录|列表)/;
  const confirmVerb=rp?.genericConfirm || /^(?:确定|确认|提交|同意|立即提交|确认提交|立即确认|确认无误|下一步|继续|是|ok|confirm|submit|yes|proceed|continue|done)(?:\s*[!！])?$/i;
  const filterResetExplicit=rp?.filterResetExplicit || /^(?:清空|清除|重置)(?:搜索|查询|过滤|筛选)(?:条件)?$|^(?:clear|reset)\s+(?:search|filters?)$/i;
  const filterResetBare=rp?.filterResetBare || /^(?:清空|清除|重置|clear|reset)$/i;
  const irreversibleSubmitHint=rp?.irreversibleSubmitHint || globalThis.GeminiOfficeDomKernel?.DEFAULT_IRREVERSIBLE_SUBMIT_HINT || /(?:确认|立即|最终)提交|提交(?:订单|审批|申请|表单|单据|支付|付款|发布|报销|采购|工单|审核|财务)|确认发送|立即发送|发送(?:消息|邮件|通知|短信|红包|给)?(?=$|[\s!！])|发红包|发布|审批通过|批准|同意并提交|(?:立即|确认|提交|完成|执行)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|永久删除|彻底删除|永久注销|注销(?!登录)|销户|销毁|清空(?:全部|所有|数据)|卸载|格式化|\b(?:place\s+order|submit\s+(?:order|payment|form|approval|request|application)|confirm\s+(?:payment|transfer|order|checkout|submit|send)|pay\s+now|wire\s+transfer|send(?:\s+(?:message|email|mail|now|payment|money|funds))?(?=$|[\s!.,])|publish|approve|permanently\s+delete|close\s+account|revoke|uninstall|factory\s+reset)\b/i;
  const MAX_SNAPSHOT_BYTES=180000;
  const MAX_TABLE_BYTES=64000;
  const MAX_CONTROLS_BYTES=96000;
  const MAX_UPLOAD_B64_CHARS=22369624; // ~16 MiB decoded binary upload cap
  const encoder=typeof TextEncoder==='function'?new TextEncoder():null;
  const byteSize=s=>encoder?encoder.encode(String(s||'')).length:String(s||'').length*2;
  function reviewRequiredForMode(info,accessMode){
    if(!info?.review) return false;
    const raw=String(accessMode||'background').trim().toLowerCase();
    const norm=raw==='trusted'?'full':raw;
    if(norm==='autonomous') return false;
    if(norm==='full') return !!info.financial;
    return true;
  }
  function details(el){
    const name=label(el);
    const dialog=closestAcrossShadow(el,'dialog,[role=dialog],[role=alertdialog]');
    const row=closestAcrossShadow(el,'tr,[role=row],form,dialog,[role=dialog],[role=alertdialog]') || el.parentElement;
    const context=clean(row?.innerText).slice(0,420);
    const fields=row?[...row.querySelectorAll('input,select')].filter(e=>visible(e)&&!isSecretControl(e)&&
      /收款|收款方|受款|金额|payee|recipient|amount/i.test(label(e)||e.name)).slice(0,8)
      .map(e=>[label(e),e.value].map(clean).join(' ')).join(' · '):'';
    const summary=[name,context,fields].filter((v,i,a)=>v&&a.indexOf(v)===i).join(' · ');
    let isFilter=false;
    if(!dialog && filterResetExplicit.test(name)){
      isFilter=true;
    } else if(!dialog && filterResetBare.test(name)){
      let bar=el.parentElement;
      for(let i=0;bar && i<4 && !bar.matches('main,body,dialog,[role=dialog],[role=alertdialog]');i++,bar=bar.parentElement){
        if(bar.matches('[role=search]') || bar.querySelector('input[type=search],[role=searchbox],input[placeholder*="搜索"],input[placeholder*="查询"],input[placeholder*="筛选"],input[placeholder*="search" i]') ||
           bar.querySelector('input,select,[role=combobox]') && [...bar.querySelectorAll('button')].some(b=>/^(查询|筛选|搜索|search|filter)$/i.test(b.textContent.trim()))){
          isFilter=true;break;
        }
      }
    }
    const tag=(el.tagName||'').toLowerCase(), type=(el.type||'').toLowerCase(), role=roleOf(el);
    const isPointerLeaf=(()=>{
      if(['html','body','main','form','table','tbody','thead','tr','dialog'].includes(tag)) return false;
      try{if(getComputedStyle(el).cursor!=='pointer') return false;}catch{return false;}
      return !el.querySelector?.('button,a[href],input,select,textarea,[role=button],[role=link]');
    })();
    const clickable=tag==='button'||tag==='summary'||tag==='a'||['submit','button','image'].includes(type)||
      ['button','link','menuitem','menuitemcheckbox','menuitemradio'].includes(role)||
      Boolean(el.hasAttribute?.('onclick'))||isPointerLeaf;
    const isNav=(tag==='a' && role!=='button') ||
      ['tab','menuitem','menuitemcheckbox','menuitemradio','treeitem'].includes(role) ||
      (role==='link' && tag!=='button');
    const isSubmitLike=['submit','image'].includes(type);
    const isReadOnlyLabel=readOrQuery.test(name);
    const isReadOnlyContext=readOrQuery.test(context);
    const hasAmountSignal=amountOrPayee.test(name) || amountOrPayee.test(context) || Boolean(fields);
    const hasPayContext=hasAmountSignal || !!dialog || financialConfirmCtx.test(context);
    const directFinancial=clickable && !isReadOnlyLabel && (
      isNav
        ? (!!dialog && explicitPayAction.test(name) && (hasAmountSignal || financialConfirmCtx.test(context)))
        : (explicitPayAction.test(name) || (finance.test(name) && hasPayContext))
    );
    const contextFinancial=clickable && !isNav && !isReadOnlyLabel && (isSubmitLike || confirmVerb.test(name)) &&
      finance.test(context) && !isReadOnlyContext &&
      (hasAmountSignal || financialConfirmCtx.test(context) || (!!dialog && explicitPayAction.test(context)));
    const isFinancial=directFinancial || contextFinancial;
    const inDestructiveDialog=clickable && !!dialog && (destructive.test(context) || dialogDestructive.test(context)) && (confirmVerb.test(name) || dialogDestructive.test(name));
    const isDestructive=clickable && !isFinancial && !isFilter && (
      destructive.test(name) || (clearOnly.test(name) && !isFilter) || inDestructiveDialog || (isSubmitLike && destructive.test(context))
    );
    const riskKind=isFinancial?'finance':isDestructive?'destructive':null;
    const review=riskKind?
      {kind:riskKind,summary:summary.slice(0,360),context:JSON.stringify([location.href,name,context,fields,el.href||'',el.form?.action||''])}:null;
    return {label:name,review,financial:isFinancial,destructive:isDestructive,risk_kind:riskKind,origin:location.origin};
  }
  const INTERACTIVE_ANC_SEL='button,a[href],a,input[type=submit],input[type=button],input[type=image],[role=button],[role=link],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[onclick]';
  function assertNotSecretTree(node){
    const seen=new Set();
    for(let cur=node;cur && !seen.has(cur);cur=cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null){
      seen.add(cur);
      if(isSecretControl(cur)) throw Error('credential_protected：禁止操作凭据字段');
      if((cur.tagName||'').toLowerCase()==='label'){
        const ctrl=cur.control || (cur.getAttribute?.('for')?(cur.getRootNode?.()?.getElementById?.(cur.getAttribute('for')) || document.getElementById?.(cur.getAttribute('for'))):null);
        if(isSecretControl(ctrl)) throw Error('credential_protected：禁止操作凭据字段');
        if(hasSecretInput(cur) || [...(cur.querySelectorAll?.('input,textarea,[contenteditable=true]') || [])].some(isSecretControl))
          throw Error('credential_protected：禁止操作凭据字段');
      }
    }
  }
  function findInteractiveAncestor(node){
    const direct=closestAcrossShadow(node,INTERACTIVE_ANC_SEL);
    if(direct) return direct;
    const stopTags=new Set(['html','body','main','form','dialog']);
    const seen=new Set();
    let cur=node,depth=0;
    while(cur && depth<6 && !seen.has(cur)){
      seen.add(cur);
      const t=(cur.tagName||'').toLowerCase();
      if(stopTags.has(t)) break;
      try{
        const st=getComputedStyle(cur);
        const r=cur.getBoundingClientRect?.();
        if(st.cursor==='pointer' && r && r.width>=4 && r.height>=4 && r.width<=600 && r.height<=200 && typeof cur.click==='function'){
          return cur;
        }
      }catch{}
      cur=cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
      depth++;
    }
    return null;
  }
  function resolveInteractiveSubject(node){
    if(!node) return null;
    assertNotSecretTree(node);
    const anc=findInteractiveAncestor(node);
    if(anc && anc!==node) assertNotSecretTree(anc);
    const selfInfo=details(node);
    const ancInfo=(anc && anc!==node) ? details(anc) : null;
    let merged=selfInfo;
    if(ancInfo){
      if(ancInfo.financial && !selfInfo.financial) merged=ancInfo;
      else if(ancInfo.review && !selfInfo.review) merged=ancInfo;
      else if(!selfInfo.label && ancInfo.label) merged={...selfInfo,label:ancInfo.label};
    }
    const clickTarget=(typeof node.click==='function') ? node : (anc && typeof anc.click==='function' ? anc : node);
    return {info:merged,anc,clickTarget};
  }
  // This observation stays in the isolated world. The page supplies no permission,
  // and no field values or page text are sent back as evidence of an automatic check.
  const ordinarySubmits=new WeakMap();
  const ordinarySubmitLabel=/^(?:(?:确认|立即)?提交(?:表单)?|保存|查询|搜索|(?:confirm )?submit(?: form)?|save|search)$/i;
  function ordinaryFormContext(el,info,url,surface){
    const form=el.form;
    if(location.href!==url || window!==window.top || !rp || surface.credentialFields!==false ||
       surface.protectedForm!==false || info.review || info.risk_kind || info.financial || info.destructive ||
       !ordinarySubmitLabel.test(info.label) || !el.matches('button,input') || el.type!=='submit' ||
       !visible(el) || el.matches(':disabled,[aria-disabled=true],[formaction],[formtarget],[formmethod],[formnovalidate]') ||
       !form || form!==el.closest('form') || form.matches(':invalid,[novalidate]') ||
       form.closest('dialog,[role=dialog],[role=alertdialog]')) return null;
    const target=form.getAttribute('target') || document.querySelector('base[target]')?.target || '_self';
    if(target.toLowerCase()!=='_self' || !/^(get|post)$/i.test(form.getAttribute('method')||'get')) return null;
    let action,route;
    try {
      action=new URL(form.getAttribute('action')||url,document.baseURI);
      if(!/^https?:$/.test(action.protocol) || action.origin!==location.origin || action.username || action.password) return null;
      route=decodeURIComponent(url+' '+action.href);
    } catch {return null;}
    const fields=Array.from(form.elements);
    if(!fields.includes(el) || fields.length>100 || !fields.some(f=>f!==el && visible(f) &&
       f.matches('input:not([type=submit]),textarea,select'))) return null;
    for(const f of fields){
      if(!form.contains(f) || isSecretControl(f) || performance.now()-(edits.get(f)??-Infinity)<1500 ||
         !/^(?:on|off)?$/i.test(f.getAttribute('autocomplete')||'') ||
         !(f.matches('button,fieldset,textarea,select') || (f.tagName==='INPUT' &&
           ['text','search','number','date','time','checkbox','radio','submit'].includes(f.type)))) return null;
    }
    const metadata=fields.map(f=>[f.tagName,f.type,f.id,f.name,f.title,f.placeholder,f.getAttribute('aria-label'),edits.get(f)]);
    const parts=[url,action.href,form.getAttribute('method'),form.id,form.getAttribute('name'),info.label,document.title,form.innerText,metadata];
    const text=clean([route,document.body.innerText,parts.flat(2).join(' ')].join(' ')).normalize('NFKC')
      .replace(/([a-z])([A-Z])/g,'$1 $2').replace(/_/g,' ');
    if(text.length>50000 || [finance,amountOrPayee,explicitPayAction,destructive,dialogDestructive,secretNameRe,rp.otp,rp.loginPrompt]
       .some(re=>re.test(text)) || irreversibleSubmitHint.test(text.replaceAll(info.label,'')) ||
       /收款|银行|订单|财务|资金|退款|发票|采购|审批|报销|登录|认证|授权|账[号户]|凭据|密钥|身份|发送|发布|\b(?:bank|card|finance|order|refund|invoice|money|funds|wallet|send|publish|approval|account|auth|oauth2?|login|log.in|sign.in|username|token|credential|secret|permission|api.key|private.key|pwd|pin)\b/i.test(text)) return null;
    // Unknown purposes still require an explicit check, even for a generic submit button.
    if(!/查询|搜索|筛选|笔记|草稿|反馈|标题|摘要|备注|问卷|任务|待办|\b(?:search|filter|query|keyword|notes?|drafts?|feedback|title|summary|description|survey|tasks?|todo)\b/i
        .test([route,form.innerText,...metadata.flat()].join(' ').replace(/_/g,' '))) return null;
    return {form,fields,context:JSON.stringify(parts)};
  }
  function statusMessages(root=document){
    return queryAllDeep(root,'[role=status],[role=alert],output,[aria-live]').filter(visible)
      .slice(0,20).map(el=>({ref:token(el),label:label(el),text:clean(el.innerText).slice(0,480)}));
  }
  function computeDomSig(){
    const dlgCount=queryAllDeep(document,'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]').filter(visible).length;
    const ctrls=queryAllDeep(document,'input:not([type=hidden]),select,button,[aria-checked],[aria-expanded],[aria-selected]').filter(visible);
    let h=2166136261;
    const step=ctrls.length>80?Math.ceil(ctrls.length/80):1;
    for(let i=0;i<ctrls.length;i+=step){
      const c=ctrls[i];
      const s=`${c.tagName}|${c.checked??''}|${c.disabled??''}|${c.getAttribute?.('aria-expanded')??''}|${c.getAttribute?.('aria-checked')??''}|${c.getAttribute?.('aria-selected')??''}|${(c.type!=='password'&&typeof c.value==='string')?c.value.slice(0,24):''}`;
      for(let j=0;j<s.length;j++) h=Math.imul(h^s.charCodeAt(j),16777619);
    }
    return `${location.href}|${dlgCount}|${ctrls.length}|${(h>>>0).toString(36)}`;
  }
  function brief(args){
    const offset=Math.max(0,Number(args.text_offset)||0);
    const text=collectDeepText(document,offset+1200);
    return {origin:location.origin,title:document.title,main_text:text.slice(offset,offset+800),
      text_offset:offset,next_text_offset:offset+800<text.length?offset+800:null,
      status_messages:statusMessages().map(s=>s.text),
      dom_sig:computeDomSig()};
  }
  function rect1000Of(el){
    const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : (document.documentElement?.clientWidth || 1280);
    const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : (document.documentElement?.clientHeight || 800);
    let r=el.getBoundingClientRect?.();
    if((!r || (r.width<=0 && r.height<=0)) && el.tagName==='INPUT' && (el.type||'').toLowerCase()==='file'){
      const lb=(el.labels?.[0] || closestAcrossShadow(el,'label'))?.getBoundingClientRect?.();
      if(lb && lb.width>0 && lb.height>0) r=lb;
    }
    if(!r || (r.width<=0 && r.height<=0)) return null;
    const rawX1=(r.left/vw)*1000, rawY1=(r.top/vh)*1000, rawX2=(r.right/vw)*1000, rawY2=(r.bottom/vh)*1000;
    const clamp=v=>Math.max(0,Math.min(1000,Math.round(v)));
    const x1=clamp(rawX1), y1=clamp(rawY1), x2=Math.max(x1,clamp(rawX2)), y2=Math.max(y1,clamp(rawY2));
    return {rect:[x1,y1,x2,y2],raw:[rawX1,rawY1,rawX2,rawY2]};
  }
  function snapshot(args){
    observationVersion++;
    for(const [id,el] of refs) if(!el.isConnected) refs.delete(id);
    const scopeSel=typeof (args.scope || args.selector)==='string' && (args.scope || args.selector).trim()
      ? (args.scope || args.selector).trim() : null;
    const inViewportOnly=args.include_viewport_only===true || args.in_viewport===true;
    const collected=listControls(scopeSel,inViewportOnly);
    if(collected.error) throw Error('selector_invalid：CSS 选择器格式无效：'+collected.error);
    const allListed=collected.list;
    const queryStr=typeof args.query==='string' && args.query.trim() ? clean(args.query).toLowerCase() : '';
    const queryTokens=queryStr ? queryStr.split(/\s+/).filter(Boolean) : [];
    let roleSet=null;
    if(typeof args.role==='string' && args.role.trim()){
      roleSet=new Set(args.role.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
    } else if(Array.isArray(args.role) && args.role.length){
      roleSet=new Set(args.role.map(s=>String(s||'').trim().toLowerCase()).filter(Boolean));
    }
    let region1000=null;
    if(args.region_1000!==undefined && args.region_1000!==null){
      if(!Array.isArray(args.region_1000) || args.region_1000.length!==4) throw Error('region_1000 需为 [x1,y1,x2,y2] (0–1000)');
      const nums=args.region_1000.map(Number);
      if(!nums.every(Number.isFinite) || nums[0]<0 || nums[1]<0 || nums[2]>1000 || nums[3]>1000 || nums[2]<=nums[0] || nums[3]<=nums[1])
        throw Error('region_1000 需为合法的 [x1,y1,x2,y2] (0–1000)');
      region1000=nums;
    }
    const hasFilter=Boolean(queryStr || (roleSet && roleSet.size) || region1000);
    const reqLimit=args.limit ?? args.max_controls;
    const pageLimit=Number.isInteger(reqLimit) && reqLimit>=1 ? Math.min(220,reqLimit) : (hasFilter ? 30 : 220);
    const rectCache=new WeakMap();
    const getRect=el=>{
      if(!rectCache.has(el)) rectCache.set(el,rect1000Of(el));
      return rectCache.get(el);
    };
    let listed=allListed;
    if(hasFilter){
      const scored=[];
      for(let idx=0;idx<allListed.length;idx++){
        const el=allListed[idx];
        const rName=roleOf(el).toLowerCase();
        const tName=(el.tagName||'').toLowerCase();
        const tpName=(el.type||'').toLowerCase();
        if(roleSet && roleSet.size){
          const isTextInput=tName==='textarea' || (tName==='input' && ['','text','search','email','url','tel','number'].includes(tpName));
          const roleMatched=roleSet.has(rName) || roleSet.has(tName) ||
            ((roleSet.has('textbox') || roleSet.has('edit') || roleSet.has('input')) && (rName==='textbox' || rName==='searchbox' || isTextInput)) ||
            (roleSet.has('searchbox') && tName==='input' && tpName==='search') ||
            ((roleSet.has('combobox') || roleSet.has('select')) && (rName==='combobox' || tName==='select')) ||
            (roleSet.has('button') && (rName==='disclosuretriangle' || rName==='button' || tName==='button' || (tName==='input' && ['button','submit','reset'].includes(tpName)))) ||
            ((roleSet.has('link') || roleSet.has('a')) && (rName==='link' || tName==='a'));
          if(!roleMatched) continue;
        }
        if(region1000){
          const rInfo=getRect(el);
          if(!rInfo) continue;
          const [rx1,ry1,rx2,ry2]=region1000;
          const [ax1,ay1,ax2,ay2]=rInfo.raw;
          if(!(ax2>rx1 && ax1<rx2 && ay2>ry1 && ay1<ry2)) continue;
        }
        let score=1;
        if(queryStr){
          const lbl=label(el).toLowerCase();
          const val=el.type==='file'?'':(el.isContentEditable?clean(el.innerText):(typeof el.value==='string'?el.value:'')).toLowerCase();
          const ph=String(el.placeholder||'').toLowerCase();
          const idAttr=String(el.id||'').toLowerCase();
          const tidAttr=String(el.getAttribute?.('data-testid')||'').toLowerCase();
          const hay=`${lbl} ${val} ${ph} ${idAttr} ${tidAttr} ${rName}`;
          if(lbl===queryStr) score=100;
          else if(lbl.startsWith(queryStr)) score=80;
          else if(lbl.includes(queryStr)) score=60;
          else if(hay.includes(queryStr)) score=45;
          else if(queryTokens.length>1 && queryTokens.every(tok=>hay.includes(tok))){
            const inLbl=queryTokens.filter(tok=>lbl.includes(tok)).length;
            score=30+inLbl*5;
          } else {
            continue;
          }
        }
        scored.push({el,score,idx});
      }
      if(queryStr) scored.sort((a,b)=>(b.score-a.score) || (a.idx-b.idx));
      listed=scored.map(item=>item.el);
    }
    const scopeRoots=scopeSel?collected.roots:[document];
    const offset=Math.max(0,Number(args.text_offset)||0);
    const text=scopeRoots.map(r=>collectDeepText(r,offset+4000)).filter(Boolean).join('\n\n');
    const dialogs=scopeRoots.flatMap(r=>queryAllDeep(r,'dialog[open],[role=dialog],[role=alertdialog]')).filter(visible)
      .slice(0,6).map(d=>({label:label(d),text:clean(d.innerText).slice(0,600)}));
    let truncated=false;
    const tableOffset=args.table_offset ?? 0;
    if(!Number.isSafeInteger(tableOffset) || tableOffset<0) throw Error('table_offset 需要非负整数');
    const reqTableLimit=args.table_limit;
    const tablePageLimit=Number.isSafeInteger(reqTableLimit) && reqTableLimit>=1 ? Math.min(20,reqTableLimit) : 6;
    const allTables=[];
    const seenTables=new Set();
    for(const r of scopeRoots){
      for(const t of queryAllDeep(r,'table').filter(visible)){
        if(seenTables.has(t) || !t.rows || !t.rows.length) continue;
        seenTables.add(t);
        allTables.push(t);
      }
    }
    const tables=[];
    let tableBytes=0;
    for(const t of allTables.slice(tableOffset,tableOffset+tablePageLimit)){
      if(tableBytes>=MAX_TABLE_BYTES && tables.length){truncated=true;break;}
      const rowsOut=[];
      for(const tr of [...t.rows].slice(0,50)){
        const rowCells=[...tr.cells].slice(0,20).map(c=>clean(c.innerText).slice(0,240));
        const rowBytes=byteSize(JSON.stringify(rowCells))+2;
        if(tableBytes+rowBytes>MAX_TABLE_BYTES && rowsOut.length){truncated=true;break;}
        rowsOut.push(rowCells);
        tableBytes+=rowBytes;
      }
      if(rowsOut.length) tables.push(rowsOut);
    }
    const controlList=[];
    let controlBytes=0;
    const controlOffset=args.control_offset ?? 0;
    if(!Number.isSafeInteger(controlOffset) || controlOffset<0)throw Error('control_offset 需要非负整数');
    for(const el of listed.slice(controlOffset,controlOffset+pageLimit)){
      const role=roleOf(el);
      const states={};
      if(el.tagName==='INPUT' && ['checkbox','radio'].includes((el.type||'').toLowerCase())) states.checked=!!el.checked;
      else if(el.hasAttribute('aria-checked')) states.checked=el.getAttribute('aria-checked')==='true';
      if(el.hasAttribute('aria-selected')) states.selected=el.getAttribute('aria-selected')==='true';
      if(el.hasAttribute('aria-expanded')) states.expanded=el.getAttribute('aria-expanded')==='true';
      if(el.hasAttribute('aria-pressed')) states.pressed=el.getAttribute('aria-pressed')==='true';
      const selectInfo=el.tagName==='SELECT'?{
        options:[...el.options].slice(0,80).map(o=>({label:o.label||clean(o.text||o.textContent),value:o.value,disabled:o.disabled||o.parentElement?.disabled===true,selected:o.selected})),
        selected:[...el.selectedOptions].map(o=>o.label||clean(o.text||o.textContent))
      }:{};
      const isHiddenFile=el.tagName==='INPUT' && (el.type||'').toLowerCase()==='file' && !nodeVisBasic(el);
      const rInfo=getRect(el);
      const entry={ref:token(el),role,label:label(el),disabled:el.disabled===true||el.getAttribute('aria-disabled')==='true',
        value:el.type==='file'?undefined:el.isContentEditable?clean(el.innerText).slice(0,480):(typeof el.value==='string'?el.value.slice(0,480):undefined),
        ...(rInfo?{rect_1000:rInfo.rect}:{}),
        ...(isHiddenFile?{hidden_file_input:true}:{}),
        ...states,...selectInfo};
      let entryBytes=byteSize(JSON.stringify(entry))+2;
      if(controlBytes+entryBytes>MAX_CONTROLS_BYTES && entry.options && entry.options.length>12){
        entry.options=entry.options.slice(0,12);
        truncated=true;
        entryBytes=byteSize(JSON.stringify(entry))+2;
      }
      if(controlBytes+entryBytes>MAX_CONTROLS_BYTES && controlList.length){truncated=true;break;}
      controlList.push(entry);
      controlBytes+=entryBytes;
    }
    const pageText=text.slice(offset,offset+3200);
    const result={origin:location.origin,observation_version:observationVersion,url:location.href,title:document.title,main_text:pageText,text_offset:offset,
      next_offset:offset+3200<text.length?offset+3200:null,status_messages:scopeRoots.length?statusMessages(scopeRoots[0]):[],dialogs,
      tables,controls:controlList,...(scopeSel?{scope:scopeSel}:{}),...(hasFilter?{filtered:true,total_control_count:allListed.length}:{})};
    // Final hard byte cap so huge tables/controls never exceed IPC/transport limits.
    if(byteSize(JSON.stringify(result))>MAX_SNAPSHOT_BYTES){
      truncated=true;
      while(result.tables.length && byteSize(JSON.stringify(result))>MAX_SNAPSHOT_BYTES){
        const last=result.tables[result.tables.length-1];
        if(last.length>2) last.splice(Math.max(1,Math.floor(last.length/2)));
        else result.tables.pop();
      }
      if(byteSize(JSON.stringify(result))>MAX_SNAPSHOT_BYTES){
        for(const c of result.controls){
          if(c.options && c.options.length>8) c.options=c.options.slice(0,8);
        }
      }
      while(result.controls.length>20 && byteSize(JSON.stringify(result))>MAX_SNAPSHOT_BYTES){
        result.controls.splice(Math.max(20,Math.floor(result.controls.length*0.75)));
      }
    }
    const nextControl=controlOffset+result.controls.length;
    result.control_count=listed.length;
    result.control_offset=controlOffset;
    result.next_control_offset=nextControl<listed.length?nextControl:null;
    const nextTable=tableOffset+result.tables.length;
    result.table_count=allTables.length;
    result.table_offset=tableOffset;
    result.next_table_offset=nextTable<allTables.length && result.tables.length>0?nextTable:null;
    result.has_more=Boolean(result.next_control_offset!==null || result.next_table_offset!==null || result.next_offset!==null);
    if(truncated || result.next_control_offset!==null || result.next_table_offset!==null) result.truncated=true;
    if(args.cache_controls===true) {
      // Compare the exact rows in the isolated document; unchanged pages do not cross the extension IPC again.
      const rows=JSON.stringify(result.controls);
      const revision=contentInstance+'/'+observationVersion;
      if(lastControlPage && lastControlPage.root===document.documentElement &&
          args.previous_control_revision===lastControlPage.revision && rows===lastControlPage.rows) {
        delete result.controls;
        result.controls_unchanged=true;
      }
      lastControlPage={root:document.documentElement,revision,rows};
      result.control_revision=revision;
    }
    return result;
  }
  function extractStructured(args){
    const selector=typeof args.selector==='string' && args.selector.trim() ? args.selector.trim() : null;
    const tableOnly=args.table===true;
    const maxItems=Math.min(Math.max(1,Number(args.max_items)||100),500);
    const maxText=Math.min(Math.max(1000,Number(args.max_text)||120000),120000);
    const skipTags=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG']);
    const isHidden=el=>!el || !el.isConnected || !visible(el);
    const cleanText=root=>{
      if(!root) return '';
      const parts=[];
      let len=0;
      const walkText=scope=>{
        if(!scope || len>=maxText) return;
        const roots=collectShadowRoots(scope);
        for(const sr of roots){
          if(len>=maxText) break;
          if(typeof document.createTreeWalker==='function' && typeof NodeFilter!=='undefined'){
            const walker=document.createTreeWalker(sr,NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
            for(let node=walker.nextNode();node && len<maxText;node=walker.nextNode()){
              if(node.nodeType===1) continue;
              const rawParent=node.parentNode;
              const parent=node.parentElement || (rawParent?.nodeType===11 ? rawParent.host : null);
              if(!parent || skipTags.has(parent.tagName) || parent.closest?.('script,style,noscript,template,svg') || isSecretAttrInput(parent) || isHidden(parent)) continue;
              const chunk=String(node.nodeValue||'').replace(/\s+/g,' ').trim();
              if(!chunk) continue;
              parts.push(chunk);
              len+=chunk.length+1;
            }
          } else {
            const t=clean(sr.innerText || sr.textContent);
            if(t){parts.push(t);len+=t.length+1;}
          }
        }
      };
      walkText(root);
      return parts.join('\n').slice(0,maxText);
    };
    const extractTable=el=>{
      const caption=clean(el.querySelector?.('caption')?.textContent || el.getAttribute?.('aria-label') || '').slice(0,160) || undefined;
      const headers=[],rows=[];
      let totalRows=0;
      if(el.tagName==='TABLE'){
        const theadRow=el.querySelector('thead tr');
        if(theadRow) for(const cell of theadRow.querySelectorAll('th,td')) headers.push(clean(cell.innerText).slice(0,160));
        const trList=Array.from(el.querySelectorAll('tr')).filter(tr=>tr.closest('table')===el && tr!==theadRow && !isHidden(tr));
        if(!headers.length && trList.length){
          const firstCells=Array.from(trList[0].querySelectorAll('th,td'));
          if(firstCells.length && firstCells.every(c=>c.tagName==='TH')){
            for(const cell of firstCells) headers.push(clean(cell.innerText).slice(0,160));
            trList.shift();
          }
        }
        for(const tr of trList){
          const cells=Array.from(tr.querySelectorAll('th,td')).filter(c=>c.closest('tr')===tr && !hasSecretInput(c));
          const vals=cells.map(c=>clean(c.innerText).slice(0,300));
          if(!vals.some(Boolean)) continue;
          totalRows++;
          if(rows.length<maxItems) rows.push(vals);
        }
      } else {
        for(const h of Array.from(el.querySelectorAll('[role="columnheader"]')).filter(h=>!isHidden(h))) headers.push(clean(h.innerText).slice(0,160));
        for(const r of Array.from(el.querySelectorAll('[role="row"]')).filter(r=>!isHidden(r))){
          const cells=Array.from(r.querySelectorAll('[role="cell"],[role="gridcell"],[role="rowheader"]')).filter(c=>!hasSecretInput(c));
          if(!cells.length) continue;
          const vals=cells.map(c=>clean(c.innerText).slice(0,300));
          if(!vals.some(Boolean)) continue;
          totalRows++;
          if(rows.length<maxItems) rows.push(vals);
        }
      }
      return {...(caption?{caption}:{}),headers,rows,total_rows:totalRows,...(totalRows>rows.length?{truncated:true}:{})};
    };
    let roots=[];
    if(selector){
      try{roots=queryAllDeep(document,selector);}
      catch(err){throw Error('selector_invalid：CSS 选择器格式无效：'+String(err?.message||err));}
    } else {
      const main=document.querySelector('main,article,[role="main"]');
      roots=[main || document.body].filter(Boolean);
    }
    const visRoots=roots.filter(r=>!isHidden(r));
    const targetRoots=visRoots.length?visRoots:roots;
    const tables=[],seenTables=new Set();
    const collectTables=scope=>{
      if(!scope) return;
      const candidates=scope.matches?.('table,[role="table"],[role="grid"]')?[scope]:queryAllDeep(scope,'table,[role="table"],[role="grid"]');
      for(const tbl of candidates){
        if(tables.length>=16 || seenTables.has(tbl) || isHidden(tbl)) continue;
        seenTables.add(tbl);
        const parsed=extractTable(tbl);
        if(parsed.headers.length || parsed.rows.length) tables.push(parsed);
      }
    };
    if(tableOnly && !selector) collectTables(document.body);
    else for(const r of targetRoots) collectTables(r);
    const links=[],seenHref=new Set();
    if(!tableOnly){
      for(const r of targetRoots){
        const anchors=r.matches?.('a[href]')?[r]:queryAllDeep(r,'a[href]');
        for(const a of anchors){
          if(links.length>=maxItems) break;
          if(isHidden(a)) continue;
          const href=a.href;
          if(!/^https?:\/\//i.test(href) || seenHref.has(href)) continue;
          seenHref.add(href);
          links.push({text:clean(a.innerText || a.getAttribute('aria-label') || a.title || href).slice(0,200),href});
        }
        if(links.length>=maxItems) break;
      }
    }
    let items;
    if(selector && !tableOnly){
      items=[];
      for(let i=0;i<targetRoots.length && items.length<maxItems;i++){
        const el=targetRoots[i];
        if(isSecretAttrInput(el)) continue;
        const a=el.matches?.('a[href]')?el:queryAllDeep(el,'a[href]')[0];
        const href=a && /^https?:\/\//i.test(a.href)?a.href:undefined;
        items.push({index:i,tag:el.tagName.toLowerCase(),text:cleanText(el).slice(0,2000),...(href?{href}:{})});
      }
    }
    const text=tableOnly?'':targetRoots.slice(0,maxItems).map(r=>cleanText(r)).filter(Boolean).join('\n\n').slice(0,maxText);
    return {origin:location.origin,title:document.title,url:location.href,selector,table_only:tableOnly,
      matched_count:targetRoots.length,text,links,tables,...(items?{items}:{})};
  }
  function evalExpectOnce(cond){
    if(cond.url && location.href!==cond.url) return null;
    if(cond.url_contains && !location.href.includes(cond.url_contains)) return null;
    if(cond.title_contains && !String(document.title||'').includes(cond.title_contains)) return null;
    const hits=!cond.ref && cond.selector ? queryAllDeep(document,cond.selector).filter(el=>visible(el) && !isSecretControl(el)) : [];
    if(hits.length>1 && cond.not_exists!==true)throw Error('target_ambiguous：结果选择器匹配多个控件');
    const scopeEl=cond.ref?resolveRef(cond.ref,{allowTextChange:true}):hits[0];
    if(cond.not_exists===true){
      if(scopeEl) return null;
      return {ok:true,not_exists:true,url:location.href};
    }
    if(typeof cond.not_exists==='string' && cond.not_exists.trim()){
      const found=queryAllDeep(document,cond.not_exists.trim()).some(visible);
      if(found) return null;
    }
    if(cond.ref || cond.selector){
      if(!scopeEl) return null;
      const txt=clean(scopeEl.innerText ?? scopeEl.textContent ?? '');
      const val=scopeEl.isContentEditable?txt:(typeof scopeEl.value==='string'?scopeEl.value:txt);
      if(cond.value!==undefined && val!==cond.value) return null;
      if(cond.text!==undefined && !txt.includes(cond.text)) return null;
      if(cond.not_text!==undefined && txt.includes(cond.not_text)) return null;
      if(cond.changed_from!==undefined && (val===cond.changed_from || val==null)) return null;
      return {ok:true,...(cond.ref?{ref:cond.ref}:{}),...(cond.selector?{selector:cond.selector}:{}),value:val,text:txt.slice(0,480)};
    }
    const pageText=collectDeepText(document,120000);
    if(cond.text && !pageText.includes(cond.text)) return null;
    if(cond.not_text && pageText.includes(cond.not_text)) return null;
    return {ok:true,url:location.href,title:document.title,...(cond.text?{matched_text:cond.text}:{})};
  }
  function findScrollable(startEl,horizontal=false){
    const se=document.scrollingElement || document.documentElement || document.body;
    const isRootEl=el=>!el || el===se || el===document.documentElement || el===document.body;
    const ovProp=horizontal?'overflowX':'overflowY';
    const isOverflowScrollable=(el,isRoot)=>{
      if(!el || !el.isConnected) return false;
      const hasRoom=horizontal ? (el.scrollWidth>el.clientWidth+1) : (el.scrollHeight>el.clientHeight+1);
      if(!hasRoom) return false;
      let ov='';
      try{ov=String(getComputedStyle(el)[ovProp] || '').toLowerCase();}catch{}
      if(isRoot){
        if(/^(?:hidden|clip)$/.test(ov)) return false;
        if(el===document.documentElement && document.body){
          try{
            const bodyOv=String(getComputedStyle(document.body)[ovProp] || '').toLowerCase();
            if(/^(?:hidden|clip)$/.test(bodyOv) && !/^(?:auto|scroll|overlay)$/.test(ov)) return false;
          }catch{}
        }
        return true;
      }
      return /^(?:auto|scroll|overlay)$/.test(ov);
    };
    // 1. When a specific non-root target element is provided, check it and its scrollable ancestors FIRST
    //    so scrolling inside a panel/modal/drawer never scrolls the outer main page by mistake.
    if(startEl && !isRootEl(startEl)){
      for(let cur=startEl;cur && !isRootEl(cur);cur=cur.parentElement || cur.getRootNode?.()?.host || null){
        if(isOverflowScrollable(cur,false)) return cur;
      }
      // If caller pointed at a modal/container wrapper whose inner body scrolls, prefer that inner scrollable child.
      let innerBest=null,innerArea=0;
      for(const child of queryAllDeep(startEl,'div,section,main,ul,ol,table,tbody,[role="list"],[role="grid"],[role="region"]')){
        if(!isOverflowScrollable(child,false) || !visible(child)) continue;
        const r=child.getBoundingClientRect();
        if(r.width<40 || r.height<40) continue;
        const area=r.width*r.height;
        if(area>innerArea){innerArea=area;innerBest=child;}
      }
      if(innerBest) return innerBest;
    }
    const cx=Math.floor(innerWidth/2),cy=Math.floor(innerHeight/2);
    const findBestInner=()=>{
      let best=null,bestArea=0;
      const consider=(el,boost=1)=>{
        if(!el || !el.isConnected || isRootEl(el)) return;
        if(!isOverflowScrollable(el,false)) return;
        const r=el.getBoundingClientRect();
        if(r.width<80 || r.height<80) return;
        const coversCenter=(r.left<=cx && r.right>=cx && r.top<=cy && r.bottom>=cy)?2:1;
        const area=r.width*r.height*coversCenter*boost;
        if(area>bestArea){bestArea=area;best=el;}
      };
      // Prioritize scrollable body inside an open modal/dialog if one is active.
      for(const dlg of queryAllDeep(document,'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]')){
        if(!visible(dlg)) continue;
        consider(dlg,4);
        for(const el of queryAllDeep(dlg,'div,section,main,ul,ol,article')) consider(el,4);
      }
      if(best) return best;
      for(let cur=deepElementFromPoint(cx,cy);cur && !isRootEl(cur);cur=cur.parentElement || cur.getRootNode?.()?.host || null) consider(cur,2);
      if(!best){
        for(const el of queryAllDeep(document,'main,[role="main"],section,div,article,table,pre')) consider(el,1);
      }
      return best;
    };
    const rootScrollable=isOverflowScrollable(se,true);
    const rootScrollRoom=rootScrollable ? (horizontal?(se.scrollWidth-se.clientWidth):(se.scrollHeight-se.clientHeight)) : 0;
    // 2. If root cannot scroll (100vh SPA / overflow:hidden) OR has negligible overflow while an inner container scrolls, prefer inner!
    const inner=findBestInner();
    if(!rootScrollable && inner) return inner;
    if(inner && closestAcrossShadow(inner,'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return inner;
    if(inner && rootScrollRoom<=20) return inner;
    if(rootScrollable) return se;
    return inner || se;
  }
  function parseWebClickOpts(args){
    const button=String(args.button || 'left').trim().toLowerCase();
    if(!['left','right','middle'].includes(button)) throw Error('click button 仅支持 left、right 或 middle');
    const rawCount=args.click_count ?? args.clicks ?? 1;
    const clickCount=Number(rawCount);
    if(!Number.isInteger(clickCount) || clickCount<1 || clickCount>3) throw Error('click_count 需为 1、2 或 3');
    const modAlias={alt:'Alt',control:'Control',ctrl:'Control',meta:'Meta',cmd:'Meta',win:'Meta',shift:'Shift'};
    const modifiers=[];
    if(args.modifiers!==undefined){
      if(!Array.isArray(args.modifiers) || args.modifiers.length>4) throw Error('modifiers 需为不超过 4 项的数组');
      for(const m of args.modifiers){
        const canon=modAlias[String(m || '').trim().toLowerCase()];
        if(!canon) throw Error('不支持的点击修饰键：'+m);
        if(!modifiers.includes(canon)) modifiers.push(canon);
      }
    }
    const modFlags={
      altKey:modifiers.includes('Alt'),
      ctrlKey:modifiers.includes('Control'),
      metaKey:modifiers.includes('Meta'),
      shiftKey:modifiers.includes('Shift')
    };
    return {button,clickCount,modifiers,modFlags};
  }
  function dispatchWebClick(target,clickEl,x,y,opts){
    const {button,clickCount,modifiers,modFlags}=opts;
    const PE=typeof PointerEvent==='function'?PointerEvent:MouseEvent;
    if(button==='left' && clickCount===1 && !modifiers.length){
      const pos={clientX:x,clientY:y,button:0,detail:1,bubbles:true,cancelable:true,composed:true,pointerType:'mouse',isPrimary:true};
      target.dispatchEvent(new PE('pointerdown',{...pos,buttons:1}));
      target.dispatchEvent(new MouseEvent('mousedown',{...pos,buttons:1}));
      target.dispatchEvent(new PE('pointerup',{...pos,buttons:0}));
      target.dispatchEvent(new MouseEvent('mouseup',{...pos,buttons:0}));
      if(typeof clickEl.click==='function') clickEl.click();
      else target.dispatchEvent(new MouseEvent('click',{...pos,buttons:0}));
      return;
    }
    const btnNum={left:0,middle:1,right:2}[button];
    const btnMask={left:1,middle:4,right:2}[button];
    for(let detail=1;detail<=clickCount;detail++){
      const init={clientX:x,clientY:y,button:btnNum,detail,...modFlags,bubbles:true,cancelable:true,composed:true,pointerType:'mouse',isPrimary:true};
      target.dispatchEvent(new PE('pointerdown',{...init,buttons:btnMask}));
      target.dispatchEvent(new MouseEvent('mousedown',{...init,buttons:btnMask}));
      target.dispatchEvent(new PE('pointerup',{...init,buttons:0}));
      target.dispatchEvent(new MouseEvent('mouseup',{...init,buttons:0}));
      if(button==='left'){
        target.dispatchEvent(new MouseEvent('click',{...init,buttons:0}));
        if(detail===2) target.dispatchEvent(new MouseEvent('dblclick',{...init,buttons:0}));
      } else if(button==='middle'){
        target.dispatchEvent(new MouseEvent('auxclick',{...init,buttons:0}));
      } else if(button==='right'){
        target.dispatchEvent(new MouseEvent('contextmenu',{...init,buttons:0}));
      }
    }
  }
  function dispatchHtml5Drag(sourceEl,targetEl,sx,sy,tx,ty){
    const src=sourceEl.closest?.('[draggable="true"]') || sourceEl;
    const dt=typeof DataTransfer==='function'?new DataTransfer():null;
    const mk=(type,cx,cy)=>{
      const init={clientX:cx,clientY:cy,bubbles:true,cancelable:true,composed:true,...(dt?{dataTransfer:dt}:{})};
      if(typeof DragEvent==='function') return new DragEvent(type,init);
      const ev=new Event(type,{bubbles:true,cancelable:true,composed:true});
      try{Object.defineProperty(ev,'dataTransfer',{value:dt});}catch{}
      return ev;
    };
    src.dispatchEvent(mk('dragstart',sx,sy));
    src.dispatchEvent(mk('drag',sx,sy));
    targetEl.dispatchEvent(mk('dragenter',tx,ty));
    targetEl.dispatchEvent(mk('dragover',tx,ty));
    targetEl.dispatchEvent(mk('drop',tx,ty));
    src.dispatchEvent(mk('dragend',tx,ty));
    return {data_types:dt?Array.from(dt.types || []):[]};
  }
  function parseScrollSpec(args){
    const hasDeltaX=args.delta_x!==undefined && args.delta_x!==null;
    const hasDeltaY=args.delta_y!==undefined && args.delta_y!==null;
    const rawDir=String(args.direction || args.value || (hasDeltaX?'right':'down')).trim().toLowerCase();
    const dirMap={up:'up','上':'up','向上':'up',down:'down','下':'down','向下':'down',
      left:'left','左':'left','向左':'left',right:'right','右':'right','向右':'right'};
    const dir=dirMap[rawDir];
    if(!dir && !hasDeltaX && !hasDeltaY) throw Error('滚动方向可选 up、down、left 或 right');
    const horizontal=Boolean(hasDeltaX || dir==='left' || dir==='right');
    let dx=0,dy=0;
    if(hasDeltaX){
      const n=Number(args.delta_x);
      if(!Number.isFinite(n) || Math.abs(n)>10000) throw Error('delta_x 需在 -10000 至 10000 之间');
      dx=Math.round(n);
    }
    if(hasDeltaY){
      const n=Number(args.delta_y);
      if(!Number.isFinite(n) || Math.abs(n)>10000) throw Error('delta_y 需在 -10000 至 10000 之间');
      dy=Math.round(n);
    }
    return {dir:dir || (dx<0?'left':'right'),horizontal,hasDeltaX,hasDeltaY,dx,dy};
  }
  globalThis.geminiOfficeDailyContent=async(args,expectedOrigin)=>{
    let dispatched=false;
    const epoch=abortEpoch, operation={runId:String(args.run_id||''),epoch,wake:null};
    const checkActive=()=>{
      if(operation.epoch!==epoch)throw Object.assign(Error('RUN_SOFT_STOPPED'),{code:'RUN_SOFT_STOPPED',phase:'run_soft_stopped'});
    };
    const wait=async ms=>{
      checkActive();
      await new Promise(resolve=>{
        const timer=setTimeout(resolve,ms);
        operation.wake=()=>{clearTimeout(timer);resolve();};
      });
      operation.wake=null;
      checkActive();
    };
    try{
      if(location.origin!==expectedOrigin) throw Error('目标已导航，需重新读取');
      if(args.action==='daily_abort')return abortDaily(operation.runId);
      activeDaily.add(operation);
      if(args.action==='som_clear'){
        const K=globalThis.GeminiOfficeDomKernel;
        if(K?.removeSomOverlay) return {removed:K.removeSomOverlay()};
        let removed=0;
        for(const node of document.querySelectorAll('#__go_som_overlay__')){node.remove();removed++;}
        return {removed};
      }
      const surface=globalThis.geminiOfficeCredentialSurface();
      if(surface.protectedForm || ((args.ordinary_form||args.inspect_ordinary_submit||
         ['checked_form_click','observation_check','wait_response_perf'].includes(args.action)) && surface.credentialFields))
        return {ok:false,status:'needs_user_login',origin:location.origin,message:'当前页需要用户完成身份或支付验证'};
      if(args.action==='observation_check') return {ok:true,origin:location.origin};
      if(args.action==='target_candidates'){
        const {nodes,rank}=directMatches(args);
        const indexes=Array.from({length:Math.min(nodes.length,24)},(_,i)=>i);
        if(Number.isInteger(args.nth) && args.nth>=indexes.length && args.nth<nodes.length) indexes.push(args.nth);
        return {rank,count:nodes.length,title:document.title.slice(0,120),choices:indexes.map(nth=>{
          const el=nodes[nth];
          return {nth,ref:token(el),name:label(el),role:roleOf(el),context:rowKey(el).slice(0,160)};
        })};
      }
      if(args.action==='brief')return brief(args);
      if(args.action==='snapshot')return snapshot(args);
      if(args.action==='extract')return extractStructured(args);
      // Wave 2 (Slice 2C): shared browser-dom-kernel.js powers daily Visual SoM + run_plan context checks.
      if(args.action==='som_draw'){
        const K=globalThis.GeminiOfficeDomKernel;
        if(!K?.collectSomMarks || !K?.drawSomOverlay) return {injected:false,error:'dom_kernel_unavailable',marks:[]};
        const secretSpec=rp?.secretName instanceof RegExp ? {source:rp.secretName.source,flags:rp.secretName.flags} : null;
        const collected=K.collectSomMarks({max_marks:Number(args.max_marks)||60,...(secretSpec?{secret_name:secretSpec}:{})});
        const drawn=K.drawSomOverlay(collected.marks,{auto_remove_ms:Number(args.auto_remove_ms)||8000});
        return {injected:drawn.injected===true,marks:drawn.marks,viewport:collected.viewport};
      }
      if(args.action==='plan_check'){
        const K=globalThis.GeminiOfficeDomKernel;
        if(!K?.verifyPlanContext) throw Error('dom_kernel_unavailable：日常页内核未加载');
        const spec=args.spec && typeof args.spec==='object' ? args.spec : {};
        for(const sel of [spec.selector,spec.draft_selector]){
          if(typeof sel!=='string' || !sel.trim()) continue;
          let hits=[];
          try{hits=queryAllDeep(document,sel.trim());}catch{throw Error('selector_invalid：CSS 选择器格式无效');}
          if(hits.some(isSecretControl)) throw Error('credential_protected：禁止读取凭据字段');
        }
        return K.verifyPlanContext(spec);
      }
      if(args.action==='clear_rich_target'){
        const tok=String(args.token || '');
        let cleared=0;
        for(const n of queryAllDeep(document,'[data-go-rich-target]')){
          if(!tok || n.getAttribute('data-go-rich-target')===tok){
            n.removeAttribute('data-go-rich-target');
            cleared++;
          }
        }
        return {cleared};
      }
      if(args.action==='wait_until_settled'){
        const settleMs=Math.min(Math.max(100,Number(args.settle_ms)||1500),60000);
        const maxWaitMs=Math.min(Math.max(settleMs,Number(args.max_wait_ms)||15000),120000);
        const minWaitMs=Math.min(Math.max(0,Number(args.min_wait_ms)||0),Math.min(30000,maxWaitMs));
        const containerSel=typeof (args.container_selector || args.selector)==='string' && (args.container_selector || args.selector).trim()
          ? (args.container_selector || args.selector).trim() : null;
        const observeRoot=containerSel
          ? (queryAllDeep(document,containerSel).find(visible) || document.body || document.documentElement)
          : (document.body || document.documentElement);
        const startAt=Date.now();
        const settledRes=await new Promise(resolve=>{
          let done=false,mutations=0,resourceEvents=0,lastActivityAt=startAt;
          let mo=null,po=null,quietTimer=null,maxTimer=null;
          const isBusy=()=>{
            if(document.readyState==='loading') return true;
            try{
              const target=containerSel ? (queryAllDeep(document,containerSel).find(visible) || observeRoot) : observeRoot;
              if(target && target.getAttribute?.('aria-busy')==='true') return true;
              if(containerSel && target?.querySelector?.('[aria-busy="true"]')) return true;
            }catch{}
            return false;
          };
          const finish=(settled,timedOut)=>{
            if(done) return;
            done=true;
            if(quietTimer){clearTimeout(quietTimer);quietTimer=null;}
            if(maxTimer){clearTimeout(maxTimer);maxTimer=null;}
            if(mo) try{mo.disconnect();}catch{}
            if(po) try{po.disconnect();}catch{}
            if(operation.epoch!==epoch){resolve(null);return;}
            const now=Date.now();
            const excerptScope=containerSel ? (queryAllDeep(document,containerSel).find(visible) || observeRoot) : document;
            const excerpt=collectDeepText(excerptScope,1200).slice(0,1200);
            resolve({
              ok:true,
              settled,
              timed_out:timedOut,
              elapsed_ms:now-startAt,
              quiet_ms:now-lastActivityAt,
              mutations,
              resource_events:resourceEvents,
              url:location.href,
              title:document.title,
              text_excerpt:excerpt
            });
          };
          const armQuiet=()=>{
            if(done) return;
            if(quietTimer) clearTimeout(quietTimer);
            const now=Date.now();
            const needQuiet=Math.max(0,settleMs-(now-lastActivityAt));
            const needMin=Math.max(0,minWaitMs-(now-startAt));
            const wait=Math.max(20,Math.max(needQuiet,needMin));
            quietTimer=setTimeout(()=>{
              if(done) return;
              if(mo){
                const pending=mo.takeRecords();
                if(pending.length){mutations+=pending.length;lastActivityAt=Date.now();armQuiet();return;}
              }
              if(isBusy() && (Date.now()-startAt)<maxWaitMs){
                lastActivityAt=Date.now();
                armQuiet();
                return;
              }
              finish(true,false);
            },wait);
          };
          if(typeof MutationObserver==='function' && observeRoot){
            try{
              mo=new MutationObserver(recs=>{
                if(!recs.length) return;
                mutations+=recs.length;
                lastActivityAt=Date.now();
                armQuiet();
              });
              mo.observe(observeRoot,{
                childList:true,subtree:true,characterData:true,attributes:true,
                attributeFilter:['aria-busy','class','hidden','disabled','data-loading','data-state','open']
              });
            }catch{mo=null;}
          }
          if(typeof PerformanceObserver==='function'){
            try{
              po=new PerformanceObserver(list=>{
                const entries=list.getEntries();
                if(!entries || !entries.length) return;
                resourceEvents+=entries.length;
                lastActivityAt=Date.now();
                armQuiet();
              });
              po.observe({type:'resource',buffered:false});
            }catch{po=null;}
          }
          operation.wake=()=>finish(false,true);
          maxTimer=setTimeout(()=>finish(false,true),maxWaitMs);
          armQuiet();
        });
        checkActive();return settledRes;
      }
      if(args.action==='run_plan_batch'){
        // Wave 2: Single-IPC in-page run_plan batch execution for contiguous same-document steps.
        const K=globalThis.GeminiOfficeDomKernel;
        const batchSteps=Array.isArray(args.steps)?args.steps:[];
        const taskPreCheck=args.pre_submit_check ?? null;
        const accessMode=args.access_mode || 'background';
        const allowMainBridge=args.allow_main_bridge===true;
        const confirmedContexts=args.confirmed_contexts && typeof args.confirmed_contexts==='object' ? args.confirmed_contexts : {};
        const completed=[];
        let lastFillTarget=args.last_fill_target || null;
        const matchesHint=texts=>{
          const list=texts.filter(t=>typeof t==='string' && t.trim());
          return list.some(t=>irreversibleSubmitHint.test(t) && !readOrQuery.test(t.trim()));
        };
        const checkPlanCtx=spec=>{
          if(!K?.verifyPlanContext) return {ok:false,failures:['dom_kernel_unavailable']};
          for(const sel of [spec?.selector,spec?.draft_selector]){
            if(typeof sel!=='string' || !sel.trim()) continue;
            let hits=[];
            try{hits=queryAllDeep(document,sel.trim());}catch{return {ok:false,failures:['selector_invalid']};}
            if(hits.some(isSecretControl)) throw Error('credential_protected：禁止读取凭据字段');
          }
          return K.verifyPlanContext(spec);
        };
        const findByQueryObj=selObj=>{
          const qRaw=selObj.name ?? selObj.name_contains ?? selObj.query ?? '';
          const qStr=typeof qRaw==='string' ? clean(qRaw).toLowerCase() : '';
          const rVal=selObj.role;
          let roleSet=null;
          if(typeof rVal==='string' && rVal.trim()) roleSet=new Set(rVal.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
          else if(Array.isArray(rVal) && rVal.length) roleSet=new Set(rVal.map(s=>String(s||'').trim().toLowerCase()).filter(Boolean));
          const {list}=listControls(null,false);
          let bestEl=null,bestScore=0;
          for(const el of list){
            const rName=roleOf(el).toLowerCase();
            const tName=(el.tagName||'').toLowerCase();
            if(roleSet && roleSet.size){
              const okRole=roleSet.has(rName) || roleSet.has(tName) ||
                ((roleSet.has('textbox')||roleSet.has('input')) && (rName==='textbox'||rName==='searchbox'||tName==='input'||tName==='textarea')) ||
                (roleSet.has('button') && (rName==='disclosuretriangle'||rName==='button'||tName==='button'));
              if(!okRole) continue;
            }
            let sc=1;
            if(qStr){
              const lbl=label(el).toLowerCase();
              if(lbl===qStr) sc=100;
              else if(lbl.startsWith(qStr)) sc=80;
              else if(lbl.includes(qStr)) sc=60;
              else continue;
            }
            if(sc>bestScore){bestScore=sc;bestEl=el;if(sc===100)break;}
          }
          return bestEl;
        };
        const waitForExpect=async cond=>{
          const timeout=Math.min(Math.max(100,Number(cond?.timeout_ms)||3500),6500);
          const until=Date.now()+timeout;
          do{
            if(globalThis.geminiOfficeCredentialSurface().protectedForm) return {login:true};
            const hit=evalExpectOnce(cond);
            if(hit) return {matched:true,evidence:hit};
            await wait(60);
          }while(Date.now()<until);
          return {matched:false};
        };
        const runOne=async(planStep,stepLabel,stepIdx)=>{
          checkActive();
          if(location.origin!==expectedOrigin) return {stop:{ok:false,navigated:true,reason:'origin_changed'}};
          if(globalThis.geminiOfficeCredentialSurface().protectedForm) return {stop:{ok:false,status:'needs_user_login'}};
          const op=String(planStep?.op || planStep?.action || '').trim().toLowerCase();
          if(op==='assert_context'){
            let ctxRes=checkPlanCtx(planStep);
            if(!ctxRes.ok && Array.isArray(planStep.else_branch) && planStep.else_branch.length){
              for(let bi=0;bi<planStep.else_branch.length;bi++){
                const sr=await runOne(planStep.else_branch[bi],stepLabel+'.else.'+bi,stepIdx);
                if(sr?.stop) return sr;
              }
              ctxRes=checkPlanCtx(planStep);
            }
            if(!ctxRes.ok){
              return {stop:{ok:false,phase:'context_mismatch',reason:'context_mismatch：上下文断言失败 ('+(ctxRes.failures||[]).join('; ')+')',failures:ctxRes.failures,observed:ctxRes.observed},
                push:{index:stepLabel,op,status:'aborted',dispatched:false,failures:ctxRes.failures}};
            }
            completed.push({index:stepLabel,op,status:'verified',observed:ctxRes.observed});
            return null;
          }
          const clickish=op==='click'||op==='submit'||op==='submit_and_verify';
          const candidates=Array.isArray(planStep.try_targets) && planStep.try_targets.length ? planStep.try_targets
            : Array.isArray(planStep.submit?.try_targets) && planStep.submit.try_targets.length ? planStep.submit.try_targets
            : [{ref:planStep.ref,selector:planStep.selector,point_1000:planStep.point_1000,key:planStep.key,role:planStep.role,
                name:planStep.name,name_contains:planStep.name_contains,query:planStep.query,
                ...((clickish||op==='hover')?{text:planStep.text ?? planStep.text_contains}:{})}];
          let isSubmit=op==='submit'||op==='submit_and_verify'||planStep.irreversible===true||
            (clickish && matchesHint([planStep.text,planStep.text_contains,planStep.name,planStep.name_contains,planStep.query,planStep.label,
              ...candidates.flatMap(c=>[c?.text,c?.text_contains,c?.name,c?.name_contains,c?.query,c?.label,
                c?.selector && typeof c.selector==='object' ? c.selector.name : null])]));
          const preCheck=planStep.pre_submit_check ?? taskPreCheck ?? null;
          const hasPre=Boolean(preCheck && typeof preCheck==='object' && Object.keys(preCheck).length);
          // A batch can only pause. Fresh policy and the live form are checked by
          // the single-step runner before dispatch, even after a long batch wait.
          const blockNoPre=()=>args.defer_ordinary_submit===true && preCheck===null && clickish && stepLabel===String(stepIdx)
            ? {stop:{ok:false,phase:'pre_submit_check_required',defer_ordinary_submit:true,dispatched:false,step_index:stepIdx}}
            : ({stop:{ok:false,phase:'pre_submit_check_required',reason:'pre_submit_check_required：不可逆提交步骤必须提供 pre_submit_check 核验目标/上下文'},
            push:{index:stepLabel,op,status:'blocked',dispatched:false,submitted:false}});
          const verifyPre=()=>{
            const r=checkPlanCtx(preCheck);
            if(!r.ok){
              return {stop:{ok:false,phase:'pre_submit_mismatch',reason:'pre_submit_mismatch：提交前目标或上下文核验未通过 ('+(r.failures||[]).join('; ')+')',
                failures:r.failures,observed:r.observed},push:{index:stepLabel,op,status:'aborted',dispatched:false,submitted:false,failures:r.failures}};
            }
            return null;
          };
          if(isSubmit && !hasPre) return blockNoPre();
          let preVerified=false;
          if(hasPre && (planStep.pre_submit_check || isSubmit)){
            const bad=verifyPre();
            if(bad) return bad;
            preVerified=true;
          }
          const actMap={focus_and_type:'fill',type:'fill',fill:'fill',click:'click',submit:'click',submit_and_verify:'click',
            select:'select',press_key:'press_key',hover:'hover',scroll:'scroll',wait:'wait',wait_until:'wait',read:'read',extract:'extract'};
          const mapped=actMap[op];
          if(!mapped) throw Error('未知 run_plan 动作：'+op);
          const attempts=[];
          for(let ci=0;ci<candidates.length;ci++){
            const cand=candidates[ci] || {};
            let stepAction=mapped;
            let stepArgs={action:mapped,access_mode:accessMode,allow_main_bridge:allowMainBridge};
            if(cand.key && (clickish || op==='press_key')){
              stepAction='press_key';
              stepArgs.action='press_key';
              stepArgs.value=String(cand.key);
              if(lastFillTarget) Object.assign(stepArgs,lastFillTarget);
            } else if(typeof cand.ref==='string' && cand.ref){
              const localRef=cand.ref.includes('/') ? cand.ref.slice(cand.ref.indexOf('/')+1) : cand.ref;
              stepArgs.ref=localRef;
            } else if(typeof cand.selector==='string' && cand.selector.trim()){
              stepArgs.selector=cand.selector.trim();
            } else if(Array.isArray(cand.point_1000) && cand.point_1000.length===2){
              stepArgs.point_1000=cand.point_1000;
            } else if((cand.selector && typeof cand.selector==='object') || cand.role || cand.name || cand.name_contains || cand.query){
              const selObj=cand.selector && typeof cand.selector==='object' ? cand.selector : cand;
              const hitEl=findByQueryObj(selObj);
              if(!hitEl){attempts.push({index:ci,error:'target_not_found'});continue;}
              stepArgs.ref=token(hitEl);
            } else if(typeof cand.text==='string' && cand.text.trim()){
              stepArgs.text=cand.text.trim();
            }
            if(stepAction==='fill'){
              stepArgs.value=String(planStep.text ?? planStep.value ?? '');
              if(planStep.replace===false) stepArgs.append=true;
            } else if(stepAction==='select') stepArgs.value=planStep.value ?? planStep.text;
            else if(stepAction==='press_key' && stepArgs.value==null) stepArgs.value=String(planStep.key ?? planStep.value ?? 'Enter');
            else if(stepAction==='scroll' && planStep.direction) stepArgs.direction=planStep.direction;
            else if(stepAction==='wait'){
              const w=planStep.wait_until && typeof planStep.wait_until==='object' ? planStep.wait_until : planStep;
              const wRes=await waitForExpect({...(w.selector?{selector:w.selector}:{}),...((w.text_contains??w.text)!=null?{text:String(w.text_contains??w.text)}:{}),...(w.url_contains?{url_contains:w.url_contains}:{}),timeout_ms:Math.min(Math.max(100,Number(w.timeout_ms)||3500),6500)});
              if(wRes.login) return {stop:{ok:false,status:'needs_user_login'}};
              if(!wRes.matched) throw Error('expectation_timeout：等待条件未满足');
              completed.push({index:stepLabel,op,status:'verified',matched_target_index:ci,evidence:wRes.evidence});
              return null;
            }
            if(!['read','extract','wait'].includes(stepAction) && !stepArgs.ref && !stepArgs.selector && !stepArgs.text && !stepArgs.point_1000){
              attempts.push({index:ci,error:'target_missing'});continue;
            }
            if(confirmedContexts[stepLabel]) stepArgs.confirmedContext=confirmedContexts[stepLabel];
            // Late label guard for click via ref/selector
            if(stepAction==='click' && !isSubmit && (stepArgs.ref || stepArgs.selector)){
              const targetEl=resolveTarget({action:'describe',ref:stepArgs.ref,selector:stepArgs.selector});
              if(targetEl){
                const probed=resolveInteractiveSubject(targetEl)?.info?.label || '';
                if(probed && matchesHint([probed])){
                  isSubmit=true;
                  if(!hasPre) return blockNoPre();
                  if(!preVerified){
                    const bad=verifyPre();
                    if(bad) return bad;
                    preVerified=true;
                  }
                }
              }
            }
            let res;
            try{
              res=await globalThis.geminiOfficeDailyContent({...stepArgs,run_id:operation.runId},expectedOrigin);
              checkActive();
            }catch(err){
              const msg=String(err?.message || err);
              if(err?.beforeAction!==false && /target_not_found|target_ambiguous|view_changed|元素已更换|未找到|不可操作|不可编辑/i.test(msg)){
                attempts.push({index:ci,error:msg.slice(0,140)});
                continue;
              }
              throw err;
            }
            if(res?.status==='needs_user_login') return {stop:{ok:false,status:'needs_user_login'}};
            if(res?.confirmation){
              return {stop:{ok:false,paused_for_review:true,step_index:stepIdx,step_label:stepLabel,confirmation:true,...res}};
            }
            if(res?.needs_main_rich_bridge){
              return {stop:{ok:false,pause_for_main_rich:true,step_index:stepIdx,step_label:stepLabel,op,matched_target_index:ci,
                token:res.token,rich_editor:res.rich_editor,value:stepArgs.value,append:stepArgs.append===true,label:res.label,
                target:{...(stepArgs.ref?{ref:stepArgs.ref}:{}),...(stepArgs.selector?{selector:stepArgs.selector}:{})}}};
            }
            let deltaEvidence=null;
            const delta=planStep.expect_delta && typeof planStep.expect_delta==='object' ? planStep.expect_delta : null;
            const deltaText=delta ? (delta.new_text_contains ?? delta.new_text_fuzzy ?? delta.text) : null;
            if(deltaText!=null){
              const dRes=await waitForExpect({text:String(deltaText),timeout_ms:Math.min(Math.max(100,Number(delta.timeout_ms)||3500),6500)});
              if(dRes.login) return {stop:{ok:false,status:'needs_user_login'}};
              if(!dRes.matched) throw Error('expectation_timeout：操作后未观测到预期文本 '+String(deltaText).slice(0,60));
              deltaEvidence=dRes.evidence;
            }
            if(stepAction==='fill'){
              lastFillTarget=stepArgs.ref?{ref:stepArgs.ref}:(stepArgs.selector?{selector:stepArgs.selector}:null);
            }
            const verified=Boolean(deltaEvidence || res?.field_verified || res?.selection_verified || res?.effect || stepAction==='read' || stepAction==='extract');
            completed.push({
              index:stepLabel,op,status:verified?'verified':'dispatched',matched_target_index:ci,
              ...(attempts.length?{fallback_attempts:attempts}:{}),
              ...(isSubmit?{submitted:true,pre_submit_verified:preVerified}:{}),
              ...(deltaEvidence?{evidence:deltaEvidence}:(res?.effect?{evidence:res.effect}:{})),
              ...(res?.value!==undefined?{value:res.value}:{}),
              ...(res?.rich_editor?{rich_editor:res.rich_editor,via:res.via}:{})
            });
            return null;
          }
          if(planStep.optional===true){
            completed.push({index:stepLabel,op,status:'skipped',skipped:true,optional:true,attempts});
            return null;
          }
          throw Error('target_not_found：所有 try_targets 均未命中'+(attempts.length?' ('+attempts.map(a=>a.error).join('; ').slice(0,200)+')':''));
        };
        const startIdx=Number(args.start_index) || 0;
        for(let i=startIdx;i<batchSteps.length;i++){
          const r=await runOne(batchSteps[i],String(i),i);
          if(r?.stop){
            if(r.push) completed.push(r.push);
            return {batch_supported:true,completed,last_fill_target:lastFillTarget,url:location.href,...r.stop};
          }
        }
        return {batch_supported:true,ok:true,phase:'completed',completed,last_fill_target:lastFillTarget,url:location.href};
      }
      if(args.action==='wait_settle'){
        const minMs=Math.min(Math.max(20,Number(args.min_ms)||80),500);
        const quietGoal=Math.min(Math.max(40,Number(args.quiet_ms)||110),600);
        const maxMs=Math.min(Math.max(minMs,Number(args.max_ms)||550),2500);
        const baselineSig=typeof args.baseline_sig==='string'?args.baseline_sig:null;
        const startAt=Date.now();
        const settled=await new Promise(resolve=>{
          let done=false,mutations=0,lastMutAt=startAt,obs=null,quietTimer=null,maxTimer=null;
          const finish=()=>{
            if(done) return;
            done=true;
            if(quietTimer){clearTimeout(quietTimer);quietTimer=null;}
            if(maxTimer){clearTimeout(maxTimer);maxTimer=null;}
            if(obs) try{obs.disconnect();}catch{}
            const domSig=computeDomSig();
            resolve({
              settled:true,
              changed:mutations>0 || (baselineSig!==null && domSig!==baselineSig),
              mutations,
              elapsed_ms:Date.now()-startAt,
              dom_sig:domSig
            });
          };
          const armQuiet=()=>{
            if(done) return;
            if(quietTimer) clearTimeout(quietTimer);
            const now=Date.now();
            const needQuiet=mutations>0?quietGoal:Math.max(0,minMs-(now-startAt));
            const wait=Math.max(12,Math.max(needQuiet,minMs-(now-startAt)));
            quietTimer=setTimeout(()=>{
              if(done) return;
              if(obs){
                const pending=obs.takeRecords();
                if(pending.length){mutations+=pending.length;lastMutAt=Date.now();armQuiet();return;}
              }
              if(document.readyState==='loading' && Date.now()-startAt<maxMs){armQuiet();return;}
              finish();
            },wait);
          };
          if(typeof MutationObserver==='function' && (document.documentElement || document.body)){
            try{
              obs=new MutationObserver(recs=>{
                if(!recs.length) return;
                mutations+=recs.length;
                lastMutAt=Date.now();
                armQuiet();
              });
              obs.observe(document.documentElement || document.body,{
                childList:true,subtree:true,characterData:true,attributes:true,
                attributeFilter:['class','style','hidden','disabled','aria-expanded','aria-checked','aria-selected','aria-busy','open']
              });
            }catch{obs=null;}
          }
          operation.wake=finish;
          maxTimer=setTimeout(finish,maxMs);
          armQuiet();
        });
        checkActive();return settled;
      }
      if(args.action==='check_condition'){
        if(args.if_exists!==undefined && args.if_exists!==null){
          const cond=args.if_exists;
          let exists=false;
          if(typeof cond==='string' && cond.trim()){
            const s=cond.trim();
            if(/^c[1-9]\d*(?:-[a-z0-9]+)?$/.test(s)) exists=Boolean(resolveRef(s,{allowTextChange:true}));
            else {
              try{exists=queryAllDeep(document,s).some(el=>!isSecretAttrInput(el) && visible(el));}
              catch{exists=false;}
            }
          } else if(cond && typeof cond==='object'){
            if(cond.ref) exists=Boolean(resolveRef(cond.ref,{allowTextChange:true}));
            else if(typeof cond.selector==='string' && cond.selector.trim()){
              try{exists=queryAllDeep(document,cond.selector.trim()).some(el=>!isSecretAttrInput(el) && visible(el));}
              catch{exists=false;}
            } else if(typeof cond.text==='string' && cond.text.trim()){
              exists=Boolean(resolveTarget({text:cond.text,action:'click'}));
            }
          }
          if(!exists) return {matched:false,reason:'if_exists_not_matched'};
        }
        if(args.if_text!==undefined && args.if_text!==null){
          const cond=args.if_text;
          const scopeRoot=(cond && typeof cond==='object' && typeof cond.selector==='string' && cond.selector.trim())
            ? (queryAllDeep(document,cond.selector.trim()).find(visible) || null) : document;
          const txt=scopeRoot?collectDeepText(scopeRoot,120000):'';
          if(typeof cond==='string'){
            if(!txt.includes(cond)) return {matched:false,reason:'if_text_not_matched'};
          } else if(cond && typeof cond==='object'){
            if(typeof cond.text==='string' && !txt.includes(cond.text)) return {matched:false,reason:'if_text_not_matched'};
            if(typeof cond.not_text==='string' && txt.includes(cond.not_text)) return {matched:false,reason:'if_text_not_matched'};
          }
        }
        return {matched:true};
      }
      if(args.action==='wait_response_perf'){
        const timeout=Math.min(Math.max(100,Number(args.timeout_ms)||5000),15000);
        const sincePerf=Number(args.since_perf_ms) || 0;
        const sub=typeof args.url_contains==='string'?args.url_contains:'';
        const rx=typeof args.url_regex==='string' && args.url_regex?new RegExp(args.url_regex,'i'):null;
        const statuses=Array.isArray(args.statuses)?args.statuses:null;
        const statusRange=args.status_range || null;
        const findMatch=entries=>{
          for(const e of entries){
            if(typeof e?.name!=='string' || (sincePerf && (e.responseEnd || e.startTime)<sincePerf)) continue;
            let u;
            try {u=new URL(e.name);} catch {continue;}
            if(u.origin!==expectedOrigin || !['http:','https:'].includes(u.protocol) || u.username || u.password) continue;
            const url=u.origin+u.pathname;
            if(globalThis.geminiOfficeIsLoginUrl?.(u)) continue;
            if(sub && !url.includes(sub) && !e.name.includes(sub)) continue;
            if(rx && !rx.test(url) && !rx.test(e.name)) continue;
            const status=Number(e.responseStatus) || 0;
            if(statuses?.length && !statuses.includes(status)) continue;
            if(statusRange && (status<statusRange[0] || status>statusRange[1])) continue;
            return {matched:true,url,status:status || undefined,via:'performance'};
          }
          return null;
        };
        const currentMatch=()=>findMatch(performance.getEntriesByType?.('resource') || []);
        const existing=currentMatch();
        if(existing) return existing;
        const found=await new Promise(resolve=>{
          let done=false,po=null,timer=null,poll=null;
          const finish=hit=>{
            if(done) return;
            done=true;
            if(timer) clearTimeout(timer);
            if(poll) clearInterval(poll);
            if(po) try{po.disconnect();}catch{}
            resolve(hit);
          };
          if(typeof PerformanceObserver==='function'){
            try{
              po=new PerformanceObserver(list=>{
                const hit=findMatch(list.getEntries());
                if(hit) finish(hit);
              });
              po.observe({type:'resource',buffered:false});
            }catch{po=null;}
          }
          poll=setInterval(()=>{
            const hit=currentMatch();
            if(hit) finish(hit);
          },120);
          operation.wake=()=>finish(null);
          timer=setTimeout(()=>finish(null),timeout);
        });
        checkActive();
        if(found){
          const currentSurface=globalThis.geminiOfficeCredentialSurface();
          if(currentSurface.protectedForm || currentSurface.credentialFields)
            return {ok:false,status:'needs_user_login',origin:location.origin};
          return found;
        }
        throw Error('response_timeout：在 '+timeout+'ms 内未收到匹配的接口响应');
      }
      if(args.action==='read'){
        if(args.ref && !args.selector && !args.table){
          const targetEl=resolveRef(args.ref,{allowTextChange:true});
          if(!targetEl) throw Error('target_not_found：元素已更换或身份变化，请重新读取快照');
          return {ref:args.ref,label:label(targetEl),value:targetEl.isContentEditable?clean(targetEl.innerText):targetEl.value,text:clean(targetEl.innerText||targetEl.value)};
        }
        return extractStructured({selector:args.selector,table:args.table===true,max_items:args.max_items??50,max_text:Math.min(Number(args.max_text)||16000,64000)});
      }
      if(args.action==='element_box'){
        const el=typeof args.selector==='string' && args.selector.trim() ? queryAllDeep(document,args.selector.trim()).find(visible) : null;
        if(!el) throw Error('未找到可见目标元素');
        el.scrollIntoView({block:'nearest',behavior:'instant'});
        const r=el.getBoundingClientRect();
        const vw=typeof innerWidth==='number' && innerWidth>0 ? innerWidth : Math.ceil(r.right);
        const vh=typeof innerHeight==='number' && innerHeight>0 ? innerHeight : Math.ceil(r.bottom);
        const left=Math.max(0,Math.min(vw,r.left));
        const top=Math.max(0,Math.min(vh,r.top));
        const right=Math.max(left,Math.min(vw,r.right));
        const bottom=Math.max(top,Math.min(vh,r.bottom));
        const width=Math.round(right-left);
        const height=Math.round(bottom-top);
        if(width<=0 || height<=0) throw Error('目标元素不在当前视口内');
        return {x:Math.round(left),y:Math.round(top),width,height,
          viewportWidth:innerWidth,viewportHeight:innerHeight,dpr:devicePixelRatio||1};
      }
      if(args.action==='check_expect'){
        const cond=args.expect || {};
        const hit=evalExpectOnce(cond);
        return hit ? {matched:true,evidence:hit} : {matched:false};
      }
      if(args.action==='wait'){
        const needle=String(args.value||'');
        if(!needle.trim())throw Error('等待文字不能为空');
        const target=args.ref?resolveRef(args.ref,{allowTextChange:true}):document.body;
        if(!target)throw Error('等待目标元素已更换，请重新读取快照');
        const tokens=/\s/.test(needle)?needle.trim().split(/\s+/).filter(Boolean):null;
        const isBody=target===document.body;
        const readText=()=>{
          if(isBody)return collectDeepText(document,120000);
          return target.innerText??target.textContent??'';
        };
        const probeVisibleText=()=>{
          if(isBody){
            const txt=collectDeepText(document,120000);
            if(tokens?!tokens.every(t=>txt.includes(t)):!txt.includes(needle))return null;
            return txt.includes(needle)?txt:null;
          }
          const raw=target.textContent||'';
          if(tokens?!tokens.every(t=>raw.includes(t)):!raw.includes(needle))return null;
          const txt=readText();
          return txt.includes(needle)?txt:null;
        };
        const initialHit=probeVisibleText();
        if(initialHit!==null)return {waited:true,text:clean(initialHit).slice(0,480)};
        const timeout=Math.min(Math.max(100,Number(args.timeout_ms)||3500),6500);
        const throttleMs=120;
        const matchedText=await new Promise(resolve=>{
          let done=false,dirty=false,timer=null,poll=null,obs=null,burstTimer=null,lastEvalAt=Date.now();
          const finish=hitText=>{
            if(done)return;
            done=true;
            if(burstTimer){clearTimeout(burstTimer);burstTimer=null;}
            if(timer)clearTimeout(timer);
            if(poll)clearInterval(poll);
            if(obs)try{obs.disconnect();}catch{}
            resolve(hitText);
          };
          const evaluate=force=>{
            if(done)return;
            if(!target.isConnected){finish(null);return;}
            if(!force&&!dirty)return;
            dirty=false;
            lastEvalAt=Date.now();
            const hit=probeVisibleText();
            if(hit!==null)finish(hit);
          };
          const scheduleEval=()=>{
            if(done)return;
            dirty=true;
            const elapsed=Date.now()-lastEvalAt;
            if(elapsed>=throttleMs&&!burstTimer){
              evaluate(true);
              return;
            }
            if(!burstTimer){
              burstTimer=setTimeout(()=>{
                burstTimer=null;
                if(!done&&dirty)evaluate(true);
              },Math.max(16,throttleMs-elapsed));
            }
          };
          if(typeof MutationObserver==='function'){
            try{
              obs=new MutationObserver(()=>{scheduleEval();});
              obs.observe(target,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['hidden','style','class','aria-hidden']});
            }catch{obs=null;}
          }
          poll=setInterval(()=>{dirty=true;evaluate(false);},250);
          operation.wake=()=>finish(null);
          timer=setTimeout(()=>finish(probeVisibleText()),timeout);
        });
        checkActive();
        if(matchedText!==null)return {waited:true,text:clean(matchedText).slice(0,480)};
        throw Error('等待页面文字超时');
      }
      if(args.action==='scroll_until'){
        const direction=String(args.direction || args.value || 'down').toLowerCase();
        if(!['up','down','上','下','向上','向下'].includes(direction)) throw Error('滚动方向可选 up 或 down');
        const up=['up','上','向上'].includes(direction);
        const maxScrolls=Math.min(Math.max(1,Number(args.max_scrolls)||8),25);
        const needle=typeof (args.text_contains ?? args.text)==='string' ? (args.text_contains ?? args.text).trim() : '';
        const sel=typeof args.selector==='string' ? args.selector.trim() : '';
        if(!needle && !sel && !args.ref) throw Error('scroll_until 需要 text/text_contains、selector 或 ref');
        const box=findScrollable(args.ref?resolveRef(args.ref):null);
        const findHit=()=>{
          if(sel){
            const el=queryAllDeep(document,sel).find(visible);
            if(el) return {el,text:label(el) || clean(el.innerText).slice(0,200)};
          }
          if(needle){
            const {list}=listControls(null,false);
            const ctrl=list.find(el=>label(el).includes(needle) || clean(el.innerText).includes(needle));
            if(ctrl) return {el:ctrl,text:label(ctrl) || clean(ctrl.innerText).slice(0,200)};
            const pageText=collectDeepText(document,120000);
            if(pageText.includes(needle)){
              const leaf=queryAllDeep(document,'p,div,span,li,tr,td,h1,h2,h3,h4,a,button').find(el=>visible(el)&&el.childElementCount<=4&&clean(el.innerText).includes(needle));
              return {el:leaf||null,text:needle};
            }
          }
          return null;
        };
        for(let i=0;i<=maxScrolls;i++){
          const hit=findHit();
          if(hit){
            if(hit.el) hit.el.scrollIntoView({block:'center',behavior:'instant'});
            return {found:true,scrolls:i,...(hit.el?{ref:token(hit.el)}:{}),matched_text:hit.text,position:Math.round(box?.scrollTop||0)};
          }
          if(i===maxScrolls) break;
          const amount=Math.max(80,Math.round((box?.clientHeight || innerHeight)*.78));
          const before=box?.scrollTop ?? 0;
          dispatched=true;
          box?.scrollBy?.({top:up?-amount:amount,behavior:'instant'});
          await wait(90);
          const after=box?.scrollTop ?? 0;
          if(after===before){
            await wait(120);
            const lateHit=findHit();
            if(lateHit){
              if(lateHit.el) lateHit.el.scrollIntoView({block:'center',behavior:'instant'});
              return {found:true,scrolls:i+1,...(lateHit.el?{ref:token(lateHit.el)}:{}),matched_text:lateHit.text,position:Math.round(box?.scrollTop||0)};
            }
            if((box?.scrollTop ?? 0)===before) break;
          }
        }
        throw Error('scroll_until_not_found：滚动后仍未找到目标内容');
      }
      if(Array.isArray(args.point_1000) && args.point_1000.length===2 && ['click','hover','drag','scroll'].includes(args.action)){
        const [px,py]=args.point_1000.map(Number);
        if(!Number.isFinite(px)||!Number.isFinite(py)||px<0||px>1000||py<0||py>1000) throw Error('point_1000 需为 0–1000 的 [x,y] 坐标');
        const x=Math.round(px/1000*Math.max(1,innerWidth)),y=Math.round(py/1000*Math.max(1,innerHeight));
        const hit=deepElementFromPoint(x,y);
        const startSubj=resolveInteractiveSubject(hit);
        const startInfo=startSubj?.info || null;
        if(startInfo && args.action==='click'){
          if(reviewRequiredForMode(startInfo,args.access_mode) && startInfo.review.context!==args.confirmedContext)
            return {confirmation:true,...startInfo};
          if(args.confirmedContext && startInfo.review?.context!==args.confirmedContext)
            throw Error('确认内容已变化，请重新观察');
        }
        if(args.action==='drag'){
          const toCheck=args.to_point_1000;
          if(!Array.isArray(toCheck)||toCheck.length!==2) throw Error('drag 需要 to_point_1000 [x2,y2]');
          const [txC,tyC]=toCheck.map(Number);
          if(!Number.isFinite(txC)||!Number.isFinite(tyC)||txC<0||txC>1000||tyC<0||tyC>1000) throw Error('to_point_1000 需为 0–1000 的 [x,y] 坐标');
          const x2C=Math.round(txC/1000*Math.max(1,innerWidth)),y2C=Math.round(tyC/1000*Math.max(1,innerHeight));
          const endInfo=resolveInteractiveSubject(deepElementFromPoint(x2C,y2C))?.info || null;
          const revInfo=(startInfo?.financial?startInfo:null)||(endInfo?.financial?endInfo:null)||(startInfo?.review?startInfo:null)||(endInfo?.review?endInfo:null);
          if(revInfo && reviewRequiredForMode(revInfo,args.access_mode) && revInfo.review.context!==args.confirmedContext)
            return {confirmation:true,...revInfo};
          if(args.confirmedContext && revInfo?.review?.context!==args.confirmedContext)
            throw Error('确认内容已变化，请重新观察');
        }
        if(args.action==='scroll'){
          const spec=parseScrollSpec(args);
          const box=findScrollable(hit,spec.horizontal);
          if(spec.horizontal){
            const amount=spec.hasDeltaX?spec.dx:(spec.dir==='left'?-1:1)*Math.max(80,Math.round((box?.clientWidth || innerWidth)*.72));
            const before=box.scrollLeft;
            dispatched=true;
            box.scrollBy({left:amount,behavior:'instant'});
            return {position:box.scrollLeft,scroll_x:box.scrollLeft,delta_x:amount,changed:box.scrollLeft!==before,point_1000:[px,py]};
          }
          const amount=spec.hasDeltaY?spec.dy:(spec.dir==='up'?-1:1)*Math.max(80,Math.round((box?.clientHeight || innerHeight)*.72));
          const before=box.scrollTop;
          dispatched=true;
          box.scrollBy({top:amount,behavior:'instant'});
          return {position:box.scrollTop,changed:box.scrollTop!==before,point_1000:[px,py]};
        }
        const target=hit || document.body;
        const pos={clientX:x,clientY:y,bubbles:true,cancelable:true,composed:true};
        dispatched=true;
        if(args.action==='hover'){
          target.dispatchEvent(new PointerEvent('pointerover',pos));
          target.dispatchEvent(new MouseEvent('mouseover',pos));
          target.dispatchEvent(new MouseEvent('mousemove',pos));
          return {hovered:label(target)||'point',point_1000:[px,py]};
        }
        if(args.action==='drag'){
          const to=args.to_point_1000;
          if(!Array.isArray(to)||to.length!==2) throw Error('drag 需要 to_point_1000 [x2,y2]');
          const [tx,ty]=to.map(Number);
          if(!Number.isFinite(tx)||!Number.isFinite(ty)||tx<0||tx>1000||ty<0||ty>1000) throw Error('to_point_1000 需为 0–1000 的 [x,y] 坐标');
          const x2=Math.round(tx/1000*Math.max(1,innerWidth)),y2=Math.round(ty/1000*Math.max(1,innerHeight));
          const endEl=deepElementFromPoint(x2,y2) || target;
          if(String(args.drag_mode || '').toLowerCase()==='html5'){
            const h5=dispatchHtml5Drag(target,endEl,x,y,x2,y2);
            return {dragged:true,drag_mode:'html5',data_types:h5.data_types,point_1000:[px,py],to_point_1000:[tx,ty]};
          }
          target.dispatchEvent(new PointerEvent('pointerdown',{...pos,buttons:1}));
          target.dispatchEvent(new MouseEvent('mousedown',{...pos,buttons:1}));
          for(let s=1;s<=6;s++){
            const mx=Math.round(x+(x2-x)*s/6),my=Math.round(y+(y2-y)*s/6);
            const cur=deepElementFromPoint(mx,my) || target;
            cur.dispatchEvent(new PointerEvent('pointermove',{clientX:mx,clientY:my,bubbles:true,composed:true,buttons:1}));
            cur.dispatchEvent(new MouseEvent('mousemove',{clientX:mx,clientY:my,bubbles:true,composed:true,buttons:1}));
          }
          endEl.dispatchEvent(new PointerEvent('pointerup',{clientX:x2,clientY:y2,bubbles:true,composed:true,buttons:0}));
          endEl.dispatchEvent(new MouseEvent('mouseup',{clientX:x2,clientY:y2,bubbles:true,composed:true,buttons:0}));
          return {dragged:true,point_1000:[px,py],to_point_1000:[tx,ty]};
        }
        const clickOpts=parseWebClickOpts(args);
        const clickEl=startSubj?.clickTarget || target;
        dispatchWebClick(target,clickEl,x,y,clickOpts);
        return {
          clicked:startInfo?.label||label(clickEl)||label(target)||'point',
          point_1000:[px,py],
          ...(clickOpts.button!=='left'?{button:clickOpts.button}:{}),
          ...(clickOpts.clickCount>1?{click_count:clickOpts.clickCount}:{}),
          ...(clickOpts.modifiers.length?{modifiers:clickOpts.modifiers}:{})
        };
      }
      if(args.action==='scroll'){
        const hasTarget=Boolean(args.ref||args.selector||args.text);
        const target=hasTarget?resolveTarget(args):null;
        if(hasTarget && (!target||!visible(target)))throw Error('滚动区域已变化，请重新观察');
        if(hasTarget)target.scrollIntoView({block:'nearest',behavior:'instant'});
        const spec=parseScrollSpec(args);
        const box=findScrollable(target,spec.horizontal);
        if(!box)throw Error('滚动区域已变化，请重新观察');
        if(spec.horizontal){
          const amount=spec.hasDeltaX?spec.dx:(spec.dir==='left'?-1:1)*Math.max(80,Math.round((box.clientWidth||innerWidth)*.72));
          const before=box.scrollLeft;
          dispatched=true;
          box.scrollBy({left:amount,behavior:'instant'});
          return {position:box.scrollLeft,scroll_x:box.scrollLeft,delta_x:amount,changed:box.scrollLeft!==before};
        }
        const amount=spec.hasDeltaY?spec.dy:(spec.dir==='up'?-1:1)*Math.max(80,Math.round((box.clientHeight||innerHeight)*.72));
        const before=box.scrollTop;
        dispatched=true;
        box.scrollBy({top:amount,behavior:'instant'});
        return {position:box.scrollTop,changed:box.scrollTop!==before};
      }
      const checkedSubmit=args.action==='checked_form_click';
      const mismatch={ok:false,phase:'pre_submit_mismatch',dispatched:false};
      const el=resolveTarget(args);
      if(checkedSubmit && !el)return mismatch;
      if(!el)throw Error('元素已更换或身份变化，请重新读取快照');
      // P1-47: Climb across <svg>/child icon wrappers to interactive ancestor so payment/delete review is never bypassed!
      const subject=resolveInteractiveSubject(el);
      const info=subject.info;
      const clickTarget=subject.clickTarget;
      if(args.action==='describe' && args.inspect_ordinary_submit){
        if(args.inspect_fill_target){
          const filled=resolveTarget({...args.inspect_fill_target,action:'describe'});
          if(!filled || filled===el || !el.form || filled.form!==el.form)return mismatch;
        }
        const observation=ordinaryFormContext(el,info,args.inspect_ordinary_submit,surface);
        if(observation){
          const id=crypto.getRandomValues(new Uint32Array(4)).join('-');
          ordinarySubmits.set(el,{...observation,id,url:location.href,at:performance.now()});
          return {...info,element_ref:token(el),ordinary_submit_token:id};
        }
        return mismatch;
      }
      if(checkedSubmit){
        const before=ordinarySubmits.get(el);
        ordinarySubmits.delete(el);
        if(args.access_mode!=='autonomous' || !args.ref || !before || before.id!==args.ordinary_submit_token ||
           performance.now()-before.at>5000 || clickTarget!==el) return mismatch;
        const current=ordinaryFormContext(el,info,before.url,surface);
        if(!current || current.form!==before.form || current.context!==before.context ||
           current.fields.some((f,i)=>f!==before.fields[i])) return mismatch;
        if(args.selector || args.text){
          const {nodes}=directMatches(args);
          if(nodes.length!==1 || nodes[0]!==el) return mismatch;
        }
        args={...args,action:'click'};
      }
      if(args.ordinary_form){
        const allowed=args.action==='click'?'button,input[type="button"],input[type="checkbox"],input[type="radio"],[role="button"]':
          args.action==='select'?'select':'textarea,select,input:not([type]),input:is([type="text"],[type="search"],[type="number"],[type="date"],[type="time"],[type="checkbox"],[type="radio"])';
        const control=args.action==='click'?(clickTarget||el):el;
        if(!control.matches(allowed)||isSecretControl(control))throw Error('ordinary_form_target_required');
      }
      if(args.action==='describe')return {...info,element_ref:token(el),observation_version:observationVersion,observed_revision:edits.get(el) || 0,...(globalThis.GeminiOfficeDomKernel?.richEditorKind?.(el)?{rich_editor:globalThis.GeminiOfficeDomKernel.richEditorKind(el)}:{})};
      if(args.action==='result_value'){
        const richRead=globalThis.GeminiOfficeDomKernel?.detectRichEditor?.(el) ? globalThis.GeminiOfficeDomKernel.readRichText(el) : null;
        if(richRead!=null) return {value:richRead.slice(0,4000),text:clean(richRead).slice(0,4000)};
        return {value:el.isContentEditable?clean(el.innerText):el.value,text:clean(el.innerText||el.value)};
      }
      if(args.action==='hover'){
        const rect=el.getBoundingClientRect(),position={clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2,bubbles:true,composed:true};
        dispatched=true;
        el.dispatchEvent(new PointerEvent('pointerover',position));el.dispatchEvent(new MouseEvent('mouseover',position));
        return {hovered:info.label};
      }
      // P1-47: readOnly must ONLY block input-editing actions (fill), never click (e.g. datepicker/select trigger) or press_key.
      if(el.disabled||el.getAttribute('aria-disabled')==='true'||(el.readOnly && args.action==='fill'))throw Error('控件当前不可编辑');
      const chord=args.action==='press_key'&&typeof globalThis.geminiOfficeFieldKey==='function'?globalThis.geminiOfficeFieldKey(args.value):null;
      const needsReview=reviewRequiredForMode(info,args.access_mode);
      if(needsReview && (args.action==='click'||chord?.label==='Enter'||chord?.label==='Space') && info.review.context!==args.confirmedContext)
        return {confirmation:true,...info};
      if(args.confirmedContext && info.review?.context!==args.confirmedContext)
        throw Error('确认内容已变化，请重新观察');
      if(performance.now()-(edits.get(el)??-Infinity)<1500)throw Error('用户正在编辑目标控件');
      if(args.action==='dispatch_form_event'){
        if(!args.ordinary_form||!['input','change'].includes(args.value)||el.readOnly||info.review)throw Error('ordinary_form_event_required');
        dispatched=true;
        el.dispatchEvent(new Event(args.value,{bubbles:true,composed:true}));
        return {event:args.value};
      }
      if(args.action==='click'){
        if(el.matches('input[type=file]') || clickTarget?.matches?.('input[type=file]'))throw Error('文件上传需要明确指定附件');
        const clickOpts=parseWebClickOpts(args);
        const before=localStates(clickTarget || el);
        const clicked=()=>{
          const after=localStates(clickTarget || el);
          const key=Object.keys(before).find(k=>after[k]!==undefined && after[k]!==before[k]);
          return {clicked:info.label,...((clickTarget || el).isConnected && key?{effect:{property:key,before:before[key],after:after[key]}}:{})};
        };
        dispatched=true;
        const rect=(clickTarget||el).getBoundingClientRect?.() || {x:0,y:0,width:0,height:0};
        // Wave 2: Always emit full pointerdown/mousedown/pointerup/mouseup/click sequence (so Radix/MUI/React triggers respond).
        let blobDownload=null;
        const anchor=(clickTarget || el).closest?.('a[download]');
        const navigationApi=args.track_blob_download && window===window.top && anchor && !surface.credentialFields
          && clickOpts.button==='left' && clickOpts.clickCount===1 && !clickOpts.modifiers.length ? window.navigation : null;
        const track=event=>{
          // Take over only the browser's allowed default download of an already-local blob.
          // Page-cancelled clicks and HTTP links keep their normal dispatch.
          if (!event.isTrusted || event.defaultPrevented || !event.cancelable || event.downloadRequest==null ||
              event.sourceElement!==anchor || event.destination.url!==anchor.href || blobDownload) return;
          const url=new URL(anchor.href);
          if (url.protocol!=='blob:' || url.origin!==location.origin) return;
          event.preventDefault();
          blobDownload={url:url.href,filename:event.downloadRequest};
        };
        try {
          navigationApi?.addEventListener('navigate',track);
          // Native submit activation keeps form validation, without intermediate
          // pointer handlers that could replace the checked form before the click.
          if(checkedSubmit) el.click();
          else dispatchWebClick(el,clickTarget||el,Math.round(rect.x+rect.width/2),Math.round(rect.y+rect.height/2),clickOpts);
        } finally {
          navigationApi?.removeEventListener('navigate',track);
        }
        return {
          ...clicked(),
          ...(checkedSubmit?{ordinary_submit_verified:true}:{}),
          ...(blobDownload?{blob_download:blobDownload}:{}),
          ...(clickOpts.button!=='left'?{button:clickOpts.button}:{}),
          ...(clickOpts.clickCount>1?{click_count:clickOpts.clickCount}:{}),
          ...(clickOpts.modifiers.length?{modifiers:clickOpts.modifiers}:{})
        };
      }
      if(args.action==='drag'){
        let destEl=null,tx=0,ty=0;
        if(args.to_ref) destEl=resolveRef(args.to_ref);
        else if(typeof args.to_selector==='string' && args.to_selector.trim()) destEl=queryAllDeep(document,args.to_selector.trim()).find(visible) || null;
        else if(Array.isArray(args.to_point_1000) && args.to_point_1000.length===2){
          const [px2,py2]=args.to_point_1000.map(Number);
          tx=Math.round(px2/1000*Math.max(1,innerWidth));ty=Math.round(py2/1000*Math.max(1,innerHeight));
          destEl=deepElementFromPoint(tx,ty);
        }
        if(!destEl) throw Error('target_not_found：未找到拖拽目标元素');
        const destSubj=resolveInteractiveSubject(destEl);
        const destInfo=destSubj?.info || null;
        const revInfo=(info?.financial?info:null)||(destInfo?.financial?destInfo:null)||(info?.review?info:null)||(destInfo?.review?destInfo:null);
        if(revInfo && reviewRequiredForMode(revInfo,args.access_mode) && revInfo.review.context!==args.confirmedContext)
          return {confirmation:true,...revInfo};
        const sr=el.getBoundingClientRect(),dr=destEl.getBoundingClientRect();
        const sx=Math.round(sr.x+sr.width/2),sy=Math.round(sr.y+sr.height/2);
        if(!tx && !ty){tx=Math.round(dr.x+dr.width/2);ty=Math.round(dr.y+dr.height/2);}
        dispatched=true;
        if(String(args.drag_mode || '').toLowerCase()==='html5'){
          const h5=dispatchHtml5Drag(el,destEl,sx,sy,tx,ty);
          return {dragged:true,drag_mode:'html5',data_types:h5.data_types};
        }
        el.dispatchEvent(new PointerEvent('pointerdown',{clientX:sx,clientY:sy,bubbles:true,cancelable:true,composed:true,buttons:1}));
        el.dispatchEvent(new MouseEvent('mousedown',{clientX:sx,clientY:sy,bubbles:true,cancelable:true,composed:true,buttons:1}));
        for(let s=1;s<=6;s++){
          const mx=Math.round(sx+(tx-sx)*s/6),my=Math.round(sy+(ty-sy)*s/6);
          const cur=deepElementFromPoint(mx,my) || el;
          cur.dispatchEvent(new PointerEvent('pointermove',{clientX:mx,clientY:my,bubbles:true,composed:true,buttons:1}));
          cur.dispatchEvent(new MouseEvent('mousemove',{clientX:mx,clientY:my,bubbles:true,composed:true,buttons:1}));
        }
        destEl.dispatchEvent(new PointerEvent('pointerup',{clientX:tx,clientY:ty,bubbles:true,composed:true,buttons:0}));
        destEl.dispatchEvent(new MouseEvent('mouseup',{clientX:tx,clientY:ty,bubbles:true,composed:true,buttons:0}));
        return {dragged:true};
      }
      if(args.action==='press_key'){
        if(!chord)throw Error('无法识别按键 '+args.value);
        const init={key:chord.label==='Space'?' ':chord.label,code:chord.code,keyCode:chord.vk,which:chord.vk,
          altKey:!!(chord.modifiers&1),ctrlKey:!!(chord.modifiers&2),shiftKey:!!(chord.modifiers&8),bubbles:true,cancelable:true,composed:true};
        if(document.hasFocus())el.focus({preventScroll:true});
        dispatched=true;
        const okDown=el.dispatchEvent(new KeyboardEvent('keydown',init));
        if(okDown&&(chord.text||chord.label==='Enter'))el.dispatchEvent(new KeyboardEvent('keypress',init));
        el.dispatchEvent(new KeyboardEvent('keyup',init));
        if(okDown&&chord.label==='Enter'&&el.form&&typeof el.form.requestSubmit==='function'){
          try{el.form.requestSubmit();}catch{}
        }
        return {field:info.label,pressed:args.value};
      }
      if(args.action==='upload' || args.action==='upload_files'){
        if(!(el instanceof HTMLInputElement)||el.type!=='file')throw Error('请选择文件上传控件');
        const fileList=Array.isArray(args.files) && args.files.length ? args.files : (args.file?.data ? [args.file] : []);
        if(!fileList.length){
          throw Error(args.artifact?'此本机文件路径上传超出 16 MiB 或读取失败，请改用 surface:work':'需要已授权的上传文件');
        }
        if(fileList.length>20) throw Error('单次最多上传 20 个文件');
        const data=new DataTransfer();
        const expectedFiles=[];
        let totalB64=0;
        for(const file of fileList){
          if(typeof file?.data!=='string'||typeof file?.name!=='string'||!file.name)
            throw Error('选定的附件数据无效或超过 16 MiB 上限');
          if(globalThis.geminiOfficeSensitiveAttachment(file.name)) throw Error('credential_protected：禁止上传敏感附件');
          totalB64+=file.data.length;
          if(totalB64>MAX_UPLOAD_B64_CHARS) throw Error('选定的附件数据无效或超过 16 MiB 上限');
          const bin=atob(file.data);
          const bytes=new Uint8Array(bin.length);
          for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
          data.items.add(new File([bytes],file.name,{type:file.mime||''}));
          expectedFiles.push({name:file.name,size:bytes.length});
        }
        // Capture-phase upload probe (ported from work-browser.mjs): React/Vue/AntD onChange handlers
        // frequently clear input.value = '' after reading files; verify before bubble-phase reset.
        const root=(typeof el.getRootNode==='function'?el.getRootNode():null) || el.ownerDocument || el;
        const probe={fired:false,files:[]};
        const onEv=ev=>{
          if(ev.target!==el && !(typeof ev.composedPath==='function' && ev.composedPath().includes(el))) return;
          probe.fired=true;
          const list=Array.from(el.files||[],f=>({name:f.name,size:f.size}));
          if(list.length) probe.files=list;
        };
        root.addEventListener?.('input',onEv,{capture:true});
        root.addEventListener?.('change',onEv,{capture:true});
        dispatched=true;
        try{
          el.files=data.files;
          el.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
          el.dispatchEvent(new Event('change',{bubbles:true}));
        }finally{
          root.removeEventListener?.('input',onEv,{capture:true});
          root.removeEventListener?.('change',onEv,{capture:true});
        }
        const matchesAll=list=>Array.isArray(list) && expectedFiles.every(ef=>list.some(f=>f.name===ef.name && f.size===ef.size));
        const postFiles=Array.from(el.files||[],f=>({name:f.name,size:f.size}));
        const postMatched=matchesAll(postFiles);
        const preResetMatched=!postMatched && probe.fired && matchesAll(probe.files);
        if(!postMatched && !preResetMatched)
          throw Error('文件列表与已授权附件不一致');
        const primary=expectedFiles[0];
        return {
          filename:primary.name,size:primary.size,
          ...(expectedFiles.length>1?{count:expectedFiles.length,files:expectedFiles.map(ef=>({filename:ef.name,size:ef.size}))}:{}),
          ...(preResetMatched?{cleared_on_change:true}:{})
        };
      }
      if(args.action==='fill'||args.action==='select'){
        const value=String(args.value??'');
        const append=args.action==='fill' && args.append===true;
        const rawDelay=args.action==='fill' && args.delay_ms!==undefined && args.delay_ms!==null ? Number(args.delay_ms) : 0;
        if(!Number.isFinite(rawDelay) || rawDelay<0 || rawDelay>1000) throw Error('delay_ms 需为 0 至 1000 毫秒');
        const delayMs=Math.round(rawDelay);
        // Rich editors (ProseMirror/Quill/Slate/Lexical/Monaco/CodeMirror) go through the shared kernel adapter
        // (Selection + InputEvent / editor API) so editor models are never corrupted by raw textContent/value writes.
        const domKernel=args.action==='fill' ? globalThis.GeminiOfficeDomKernel : null;
        const richInfo=domKernel?.detectRichEditor ? domKernel.detectRichEditor(el) : null;
        if(richInfo && !(el instanceof HTMLSelectElement)){
          // Wave 2: Hand off Monaco/CodeMirror/Quill/ProseMirror fills to MAIN world via browser-tools.js
          // so native editor APIs (window.monaco, cmView.view, CodeMirror, __quill) are accessible (0 debugger permission).
          if(args.allow_main_bridge===true && ['monaco','codemirror6','codemirror5','quill','prosemirror','slate','lexical'].includes(richInfo.kind)){
            const bridgeToken=(globalThis.crypto?.randomUUID?.() || (Date.now().toString(36)+Math.random().toString(36).slice(2)));
            el.setAttribute('data-go-rich-target',bridgeToken);
            return {needs_main_rich_bridge:true,rich_editor:richInfo.kind,token:bridgeToken,label:info.label};
          }
          ownEditTarget=richInfo.input || el;
          let res;
          try{res=await domKernel.setRichText(el,{value,append});}
          finally{ownEditTarget=null;}
          if(res?.dispatched!==false) dispatched=true;
          checkActive();
          if(!res?.ok){
            const err=Error(res?.error==='rich_editor_api_unavailable'
              ? 'rich_editor_api_unavailable：日常页无法在不破坏编辑器状态的前提下整体替换 '+richInfo.kind+' 内容，请改用 append 或 surface:"work"'
              : 'field_value_unconfirmed：富文本编辑器（'+richInfo.kind+'）输入后未读回预期文字');
            if(res?.dispatched===false) err.beforeAction=true;
            throw err;
          }
          return {value:String(res.value??'').slice(0,480),field_verified:true,rich_editor:richInfo.kind,via:res.via,...(append?{appended:true}:{})};
        }
        if(el instanceof HTMLSelectElement){
          const matches=[...el.options].filter(o=>!o.disabled && !o.parentElement?.disabled && (o.value===value||o.label===value||clean(o.text||o.textContent)===value));
          if(matches.length!==1)throw Error('当前下拉框没有唯一匹配的可选项');
          const option=matches[0];
          const expectedValue=option.value,expectedLabel=option.label;
          dispatched=true;
          Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'selectedIndex').set.call(el,option.index);
          el.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
          el.dispatchEvent(new Event('change',{bubbles:true,composed:true}));
          await Promise.resolve();
          if(!el.isConnected || el.selectedOptions.length!==1 || el.selectedOptions[0]!==option ||
              el.value!==expectedValue || option.label!==expectedLabel)
            throw Error('selection_unconfirmed：选择后未读回请求的选项');
          return {value:el.value,selected:[option.label],selection_verified:true};
        } else if(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement && /^(text|search|email|number|tel|url|date|time|datetime-local|month|week)$/.test(el.type)){
          const prototype=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
          const setter=Object.getOwnPropertyDescriptor(prototype,'value').set;
          const expectedValue=(append?el.value:'')+value;
          const readValue=async()=>{
            await Promise.resolve();
            if(!el.isConnected || el.value!==expectedValue.replace(/\r\n?/g,'\n'))
              throw Error('field_value_unconfirmed：输入后未读回预期文字');
            return {value:el.value,field_verified:true,...(append?{appended:true}:{}),...(delayMs?{delay_ms:delayMs}:{})};
          };
          dispatched=true;
          if(delayMs>0){
            el.focus?.({preventScroll:true});
            let cur=append?String(el.value || ''):'';
            if(!append && el.value!==''){
              setter.call(el,'');
              el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'deleteContentBackward',data:null}));
            }
            for(const ch of Array.from(value)){
              el.dispatchEvent(new KeyboardEvent('keydown',{key:ch,bubbles:true,cancelable:true,composed:true}));
              el.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,composed:true,cancelable:true,inputType:'insertText',data:ch}));
              cur+=ch;
              setter.call(el,cur);
              el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'insertText',data:ch}));
              el.dispatchEvent(new KeyboardEvent('keyup',{key:ch,bubbles:true,composed:true}));
              await wait(delayMs);
            }
            el.dispatchEvent(new Event('change',{bubbles:true}));
            return await readValue();
          }
          setter.call(el,expectedValue);
          el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:append?'insertText':'insertReplacementText',data:value}));
          el.dispatchEvent(new Event('change',{bubbles:true}));
          return await readValue();
        } else if(el.isContentEditable){
          const cleanCe=s=>String(s??'').replace(/[\u200b\ufeff]/g,'').replace(/\u00a0/g,' ').replace(/\r\n?/g,'\n');
          const readCe=node=>cleanCe(node.innerText ?? node.textContent ?? '');
          const priorCe=append?readCe(el):'';
          const expectedCe=append?cleanCe((priorCe?priorCe+'':'')+value):cleanCe(value);
          dispatched=true;
          if(!append && value==='' && readCe(el)===''){
            return {value:'',field_verified:true};
          }
          let inserted=false;
          let nativeInputFired=false;
          const onNativeInput=()=>{nativeInputFired=true;};
          el.addEventListener('input',onNativeInput,{capture:true});
          ownEditTarget=el;
          try{
            el.focus?.({preventScroll:true});
            const setCaret=(collapseEnd)=>{
              const selObj=typeof window.getSelection==='function'?window.getSelection():null;
              if(selObj && typeof document.createRange==='function'){
                const range=document.createRange();
                range.selectNodeContents(el);
                if(collapseEnd) range.collapse(false);
                selObj.removeAllRanges();
                selObj.addRange(range);
              }
            };
            setCaret(append);
            if(delayMs>0){
              if(!append && typeof document.execCommand==='function') document.execCommand('delete',false,null);
              for(const ch of Array.from(value)){
                el.dispatchEvent(new KeyboardEvent('keydown',{key:ch,bubbles:true,cancelable:true,composed:true}));
                const ok=typeof document.execCommand==='function'?document.execCommand('insertText',false,ch):false;
                if(!ok){
                  el.textContent=(el.textContent || '')+ch;
                  el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'insertText',data:ch}));
                }
                el.dispatchEvent(new KeyboardEvent('keyup',{key:ch,bubbles:true,composed:true}));
                await wait(delayMs);
              }
              inserted=true;
            } else if(typeof document.execCommand==='function'){
              if(!append && value===''){
                document.execCommand('delete',false,null);
                if(readCe(el)!==''){
                  setCaret(false);
                  document.execCommand('forwardDelete',false,null);
                }
                inserted=readCe(el)==='';
              } else {
                const ok=document.execCommand('insertText',false,value);
                const after=readCe(el);
                inserted=Boolean(ok || nativeInputFired || after===expectedCe);
              }
            }
          }catch{checkActive();inserted=false;}
          finally{
            ownEditTarget=null;
            el.removeEventListener('input',onNativeInput,{capture:true});
          }
          if(!inserted){
            // P2-25: Never emit a duplicate InputEvent if execCommand already fired native input!
            if(!nativeInputFired){
              el.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,composed:true,cancelable:true,inputType:append?'insertText':(value===''?'deleteContentBackward':'insertReplacementText'),data:value||null}));
            }
            el.textContent=append?((el.textContent || '')+value):value;
            if(!nativeInputFired){
              el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:append?'insertText':(value===''?'deleteContentBackward':'insertReplacementText'),data:value||null}));
            }
          }
          el.dispatchEvent(new Event('change',{bubbles:true}));
          await Promise.resolve();
          if(!el.isConnected || readCe(el)!==expectedCe) throw Error('field_value_unconfirmed：输入后未读回预期文字');
          return {value:readCe(el),field_verified:true,...(append?{appended:true}:{}),...(delayMs>0?{delay_ms:delayMs}:{})};
        } else throw Error('请选择普通文本框、日期框、选择框或可编辑内容');
        el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'insertReplacementText',data:value}));
        el.dispatchEvent(new Event('change',{bubbles:true}));
        return {value:el.isContentEditable?clean(el.innerText):el.value};
      }
      throw Error('此操作需要专用工作浏览器，请使用 surface:work');
    }catch(error){
      if(error&&typeof error==='object'&&error.beforeAction===undefined) error.beforeAction=!dispatched;
      throw error;
    }finally{activeDaily.delete(operation);}
  };
}
