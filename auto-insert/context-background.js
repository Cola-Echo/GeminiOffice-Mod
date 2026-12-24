// A continuation belongs to one signed-in account and source chat, indexed by a
// capability token (not volatile tabId) with TTL and cleanup in chrome.storage.local
// so handoffs survive service-worker suspension and browser restarts.
(() => {
  const origin='https://gemini.google.com';
  const scope=p=>p.match(/^\/u\/\d+/)?.[0] || '';
  const chat=/^(?:\/u\/\d+)?(?:\/app\/[\w-]+|\/gem\/[\w-]+\/[\w-]+)\/?$/;
  const blank=/^(?:\/u\/\d+)?(?:\/app|\/gem\/[\w-]+)\/?$/;
  const canonical=p=>String(p||'').replace(/\/$/,'') || '/';
  const chatSurface=/^(?:\/u\/\d+)?(?:\/app(?:\/[\w-]+)?|\/gem\/[\w-]+(?:\/[\w-]+)?)\/?$/;
  const validRunId=s=>typeof s==='string' && /^[\w-]{6,96}$/.test(s);
  const CARRY_PREFIX='go-carry-tok:';
  const LEGACY_CARRY_PREFIX='go-carry-tab:';
  const SENT_KEY='go-carry-sent-v2';
  const STANDARD_TTL_MS=20*60000;
  const JOURNAL_TTL_MS=2*3600000;
  const SENDING_STALE_MS=90_000;
  const SENT_TTL_MS=24*3600000;
  const MAX_CARRIES=16;
  const MAX_SENT=32;
  // Wave 6B: Tiered handoff payload limits (abolishes legacy 48K/72K/26K silent {} hard rejections).
  const INLINE_PROMPT_LIMIT=131072;
  const INLINE_RECEIPT_LIMIT=72000;
  const INLINE_NOTES_LIMIT=26000;
  const EXTENDED_INLINE_NOTES_LIMIT=131072;
  const TIERED_PREVIEW_CHARS=32768;
  const MAX_PROMPT_FILE_LEN=512;
  const MAX_SPILL_ID_LEN=96;
  let lastPruneAt=0;
  const carryKey=token=>CARRY_PREFIX+token;
  const ticketExpiresAt=t=>Number.isFinite(t?.expiresAt)?t.expiresAt:((Number(t?.created)||0)+(t?.journalRollover?JOURNAL_TTL_MS:STANDARD_TTL_MS));
  const isTicketExpired=(t,now)=>!t || now>=ticketExpiresAt(t) ||
    t.phase==='sending' && now-Number(t.claimedAt||t.created)>=SENDING_STALE_MS;
  async function resolveLiveRoute(sender) {
    const fallback=new URL(sender.url).pathname;
    let route, foreignOrigin=false;
    if (sender.tab && Number.isInteger(sender.tab.id) && chrome.tabs?.get) {
      try {
        const tab=await chrome.tabs.get(sender.tab.id);
        if (tab?.url) {
          const current=new URL(tab.url);
          if (current.origin===origin) route=current.pathname;
          else foreignOrigin=true;
        }
      } catch {}
    }
    if (foreignOrigin) return '';
    if (typeof route==='string' && !blank.test(route) && typeof sender.tab?.url==='string' && sender.tab.url) {
      try {
        const tabAtSend=new URL(sender.tab.url);
        if (tabAtSend.origin===origin && blank.test(tabAtSend.pathname)) route=tabAtSend.pathname;
      } catch {}
    }
    const canonicalRoute=typeof route==='string'?canonical(route):'';
    const needsDocFallback=typeof route!=='string' || canonicalRoute==='/' || /^\/u\/\d+$/.test(canonicalRoute);
    if (needsDocFallback && sender.documentId && sender.tab && Number.isInteger(sender.tab.id) && chrome.tabs?.sendMessage) {
      try {
        const reply=await chrome.tabs.sendMessage(sender.tab.id,{type:'gemini-office:window-route'},{documentId:sender.documentId});
        if (typeof reply?.route==='string' && reply.route) route=reply.route;
      } catch {}
    }
    return typeof route==='string' && route ? route : fallback;
  }
  async function atSource(sender,source) {
    if (!chat.test(source)) return false;
    if (canonical(new URL(sender.url).pathname)===canonical(source)) return true;
    const route=await resolveLiveRoute(sender);
    return typeof route==='string' && !!route && canonical(route)===canonical(source);
  }
  const idPattern=/^[a-f0-9-]{36}$/;
  const validUser=s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
  const memoId=s=>typeof s==='string' && /^[a-f0-9]{24}$/.test(s);
  const memoKey=t=>'go-model-memo:'+t.account+'|'+t.source+'|'+t.mode;
  const hasAnchorText=q=>typeof q==='string' && q.trim().length>=2;
  const hasModelQuote=i=>typeof i?.point==='string' && !!i.point &&
    (hasAnchorText(i.quote) || Array.isArray(i.quotes) && i.quotes.some(hasAnchorText) ||
      Array.isArray(i.ref) && i.ref.some(hasAnchorText));
  const hasNonEmptyArray=v=>Array.isArray(v) && v.length>0;
  const hasNonEmptyObject=v=>!!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).length>0;
  const hasFallbackLedger=n=>!!n && typeof n==='object' && (
    (typeof n.goal==='string' && n.goal.trim().length>0) ||
    (typeof n.anchor==='string' && n.anchor.trim().length>0) ||
    (typeof n.runId==='string' && n.runId.trim().length>0) ||
    (typeof n.capsule_id==='string' && n.capsule_id.trim().length>0) ||
    (typeof n.capsuleRef?.capsule_id==='string' && n.capsuleRef.capsule_id.trim().length>0) ||
    (typeof n.capsule_ref?.capsule_id==='string' && n.capsule_ref.capsule_id.trim().length>0) ||
    (typeof n.outputRoot==='string' && n.outputRoot.trim().length>0) ||
    (typeof n.journalSummary==='string' && n.journalSummary.trim().length>0) ||
    hasNonEmptyArray(n.plan?.steps) ||
    hasNonEmptyArray(n.verifiedArtifacts) ||
    hasNonEmptyArray(n.pinnedArtifacts) ||
    hasNonEmptyArray(n.pinnedSpills) ||
    hasNonEmptyArray(n.ptySessions) ||
    hasNonEmptyArray(n.openErrors) ||
    hasNonEmptyArray(n.overrides) ||
    hasNonEmptyArray(n.results) ||
    hasNonEmptyArray(n.decisions) ||
    hasNonEmptyArray(n.recent) ||
    hasNonEmptyArray(n.attachments) ||
    hasNonEmptyArray(n.windowAnchors) ||
    hasNonEmptyArray(n.workTabIds) ||
    hasNonEmptyObject(n.grant) ||
    hasNonEmptyObject(n.outputReceipts) ||
    hasNonEmptyObject(n.readbacks) ||
    hasNonEmptyObject(n.issuedMutations) ||
    hasNonEmptyObject(n.spillMeta)
  );
  const extractCapsuleRef=(n,m=null)=>{
    const ref=n?.capsuleRef || n?.capsule_ref || m?.capsule_ref || m?.capsuleRef;
    if (ref && typeof ref==='object' && typeof ref.capsule_id==='string' && ref.capsule_id.trim()) {
      return {
        capsule_id:ref.capsule_id.trim().slice(0,96),
        run_id:String(ref.run_id || ref.runId || m?.capsuleRunId || m?.runId || n?.runId || '').trim().slice(0,96)
      };
    }
    const cid=typeof n?.capsule_id==='string' && n.capsule_id.trim()
      ? n.capsule_id.trim()
      : (typeof m?.capsule_id==='string' && m.capsule_id.trim() ? m.capsule_id.trim() : '');
    if (cid) {
      return {
        capsule_id:cid.slice(0,96),
        run_id:String(m?.capsuleRunId || m?.runId || n?.runId || '').trim().slice(0,96)
      };
    }
    return null;
  };
  const hasCapsuleRef=(n,m=null)=>!!extractCapsuleRef(n,m);
  const hasFallbackProof=t=>(t?.notes?.fallback===true || t?.notes?.proof?.fallback===true) && hasFallbackLedger(t.notes);
  const hasProof=t=>memoId(t?.notes?.proof?.id) && t.notes.proof.source===t.source && t.notes.proof.mode===t.mode &&
    ((Array.isArray(t.notes.model) && t.notes.model.some(hasModelQuote)) || hasFallbackProof(t) || hasCapsuleRef(t.notes,t));
  const hasJournalTicket=t=>t?.journalRollover===true && validRunId(t?.runId) && (t?.notes?.version===1 || hasCapsuleRef(t?.notes,t));
  const clipHeadTail=(text,maxChars,footer='')=>{
    const raw=String(text || '');
    const note=footer?('\n'+footer):'';
    const budget=Math.max(512,maxChars-note.length-32);
    if (raw.length<=budget) return raw+note;
    const headLen=Math.ceil(budget*0.65);
    const tailLen=Math.max(256,budget-headLen);
    return raw.slice(0,headLen)+'\n[… 已分级省略 '+(raw.length-headLen-tailLen)+' 字符 …]\n'+raw.slice(-tailLen)+note;
  };
  const extractSpillIdFromText=text=>{
    const hit=String(text || '').match(/"(?:receipt_spill_id|spill_id)"\s*:\s*"([A-Za-z0-9_-]{6,64})"/);
    return hit?hit[1]:'';
  };
  const sanitizePromptFile=v=>{
    if (typeof v!=='string') return '';
    const trimmed=v.trim();
    return trimmed && trimmed.length<=MAX_PROMPT_FILE_LEN ? trimmed : '';
  };
  const sanitizeSpillId=v=>{
    if (typeof v!=='string') return '';
    const trimmed=v.trim();
    return /^[A-Za-z0-9._-]{4,96}$/.test(trimmed) ? trimmed.slice(0,MAX_SPILL_ID_LEN) : '';
  };
  async function tryHostCapsuleSave(runId,capsule) {
    if (!runId || !capsule || typeof capsule!=='object') return null;
    const req={operation:'run_journal',action:'capsule_save',run_id:runId,capsule};
    try {
      let ack=null;
      if (typeof globalThis.geminiOfficeMultiplex?.request==='function') {
        ack=await Promise.race([globalThis.geminiOfficeMultiplex.request(req),new Promise(r=>setTimeout(()=>r(null),2200))]);
      } else if (typeof globalThis.nativeOffice==='function') {
        ack=await Promise.race([globalThis.nativeOffice(req),new Promise(r=>setTimeout(()=>r(null),2200))]);
      }
      if (ack?.ok && (ack.capsule_id || ack.id)) {
        return {capsule_id:String(ack.capsule_id || ack.id).slice(0,96),run_id:runId};
      }
    } catch {}
    return null;
  }
  function makePointerNotes(rawNotes,capRef) {
    const out={
      version:1,
      pointerOnly:true,
      capsuleRef:capRef,
      capsule_ref:capRef,
      capsule_id:capRef.capsule_id,
      ...(rawNotes?.runId || capRef.run_id?{runId:String(rawNotes?.runId || capRef.run_id).slice(0,96)}:{}),
      ...(rawNotes?.taskId?{taskId:String(rawNotes.taskId).slice(0,120)}:{}),
      ...(Number.isFinite(rawNotes?.sourceTokenCount)?{sourceTokenCount:Math.max(0,Math.round(rawNotes.sourceTokenCount))}:{}),
      sources:Array.isArray(rawNotes?.sources)?rawNotes.sources.filter(Boolean).slice(-3):[],
      ...(typeof rawNotes?.goal==='string' && rawNotes.goal?{goal:rawNotes.goal.slice(0,300)}:{}),
      ...(rawNotes?.goalInPrompt===true?{goalInPrompt:true}:{}),
      ...(rawNotes?.fallback===true?{fallback:true}:{}),
      ...(typeof rawNotes?.anchor==='string' && rawNotes.anchor?{anchor:rawNotes.anchor.slice(0,180)}:{}),
      ...(rawNotes?.proof && typeof rawNotes.proof==='object'?{proof:{...rawNotes.proof}}:{})
    };
    if (out.proof && !out.fallback && Array.isArray(rawNotes?.model) && rawNotes.model.length) {
      const m=rawNotes.model.find(hasModelQuote) || rawNotes.model[0];
      if (m?.point) {
        out.model=[{
          ...(m.slot?{slot:m.slot}:{}),
          ...(m.id?{id:m.id}:{}),
          point:String(m.point).slice(0,100),
          ...(typeof m.quote==='string' && m.quote?{quote:m.quote.slice(0,80)}:{}),
          ...(Array.isArray(m.quotes) && m.quotes[0]?{quotes:[String(m.quotes[0]).slice(0,80)]}:{}),
          ...(Array.isArray(m.ref) && m.ref[0]?{ref:[String(m.ref[0]).slice(0,80)]}:{})
        }];
      }
    }
    return out;
  }
  function compactOversizedNotes(rawNotes,maxChars=96000) {
    if (!rawNotes || typeof rawNotes!=='object') return {version:1};
    let copy={...rawNotes,version:1};
    const sizeOf=o=>{try{return JSON.stringify(o).length;}catch{return Infinity;}};
    if (sizeOf(copy)<=maxChars) return copy;
    for (const dropField of ['_handoffPrompt','_handoffReceipt','relevant','readbacks','spillMeta','outputReceipts','recent','attachments','results','decisions']) {
      if (dropField in copy) {
        const next={...copy};
        delete next[dropField];
        copy=next;
        if (sizeOf(copy)<=maxChars) return copy;
      }
    }
    if (typeof copy.journalSummary==='string' && copy.journalSummary.length>4000) {
      copy={...copy,journalSummary:clipHeadTail(copy.journalSummary,4000)};
    }
    if (sizeOf(copy)<=maxChars) return copy;
    if (typeof copy.goal==='string' && copy.goal.length>2000) {
      copy={...copy,goal:clipHeadTail(copy.goal,2000)};
    }
    if (sizeOf(copy)<=maxChars) return copy;
    if (copy.codingCapsule && typeof copy.codingCapsule==='object') {
      copy={...copy,codingCapsule:{
        ...(copy.codingCapsule.git_state?{git_state:copy.codingCapsule.git_state}:{}),
        ...(Array.isArray(copy.codingCapsule.edited_files)?{edited_files:copy.codingCapsule.edited_files.slice(-8)}:{}),
        ...(copy.codingCapsule.last_test_cmd?{last_test_cmd:copy.codingCapsule.last_test_cmd}:{})
      }};
    }
    if (sizeOf(copy)<=maxChars) return copy;
    if (Array.isArray(copy.model) && copy.model.length>4) {
      const keep=copy.model.filter(hasModelQuote).slice(0,4);
      copy={...copy,model:keep.length?keep:copy.model.slice(0,2)};
    }
    if (sizeOf(copy)<=maxChars) return copy;
    return {
      version:1,
      ...(copy.proof?{proof:copy.proof}:{}),
      ...(copy.fallback?{fallback:true}:{}),
      ...(copy.runId?{runId:copy.runId}:{}),
      ...(copy.taskId?{taskId:copy.taskId}:{}),
      ...(Array.isArray(copy.sources)?{sources:copy.sources.slice(-3)}:{}),
      ...(typeof copy.goal==='string'?{goal:copy.goal.slice(0,600)}:{}),
      ...(copy.capsuleRef?{capsuleRef:copy.capsuleRef}:{}),
      ...(copy.capsule_ref?{capsule_ref:copy.capsule_ref}:{}),
      ...(copy.capsule_id?{capsule_id:copy.capsule_id}:{}),
      ...(Array.isArray(copy.model) && copy.model.length?{model:[copy.model[0]]}:{}),
      notesTruncated:true
    };
  }
  async function getPrefixedEntries(area,prefixes) {
    if (!area?.get) return {};
    try {
      if (typeof area.getKeys==='function') {
        const keys=(await area.getKeys()).filter(k=>prefixes.some(p=>k.startsWith(p)));
        return keys.length?(await area.get(keys)):{};
      }
      const all=await area.get(null);
      const out={};
      for (const [k,v] of Object.entries(all || {})) {
        if (prefixes.some(p=>k.startsWith(p))) out[k]=v;
      }
      return out;
    } catch {return {};}
  }
  async function readCarry(token,store,now=Date.now()) {
    const key=carryKey(token);
    const durable=chrome.storage?.local;
    const existing=(await durable?.get?.(key))?.[key] || (await store?.get?.(key))?.[key];
    if (!existing) return null;
    if (isTicketExpired(existing,now)) {
      await settleMemo(store,existing,existing.phase==='sending');
      await removeCarry(token,store);
      return null;
    }
    return existing;
  }
  async function writeCarry(token,ticket,store) {
    const key=carryKey(token);
    const durable=chrome.storage?.local;
    if (durable?.set) {
      await durable.set({[key]:ticket});
      if (store && store!==durable) await store.set({[key]:ticket}).catch(()=>{});
    } else await store.set({[key]:ticket});
  }
  async function removeCarry(token,store) {
    const key=carryKey(token);
    const removes=[];
    if (store?.remove) removes.push(store.remove(key).catch(()=>{}));
    if (chrome.storage?.local?.remove) removes.push(chrome.storage.local.remove(key).catch(()=>{}));
    await Promise.all(removes);
  }
  async function settleMemo(store,t,delivered) {
    if (!hasProof(t) || !store?.get || !store?.set) return;
    const key=memoKey(t), memo=(await store.get(key).catch(()=>null))?.[key];
    if (memo?.id!==t.notes.proof.id || memo.claim!==t.token) return;
    await store.set({[key]:{...memo,claim:'',used:delivered}}).catch(()=>{});
  }
  async function listActiveCarries(store,now=Date.now()) {
    const [loc,sess]=await Promise.all([
      getPrefixedEntries(chrome.storage?.local,[CARRY_PREFIX]),
      getPrefixedEntries(store,[CARRY_PREFIX])
    ]);
    const merged={...sess,...loc};
    const active=[];
    for (const [key,ticket] of Object.entries(merged)) {
      if (!ticket || typeof ticket!=='object') continue;
      if (isTicketExpired(ticket,now)) continue;
      active.push({key,ticket});
    }
    return active;
  }
  async function pruneExpiredCarries(store,now=Date.now(),force=false) {
    if (!force && now-lastPruneAt<60000) return;
    lastPruneAt=now;
    const prefixes=[CARRY_PREFIX,LEGACY_CARRY_PREFIX];
    const [loc,sess]=await Promise.all([
      getPrefixedEntries(chrome.storage?.local,prefixes),
      getPrefixedEntries(store,prefixes)
    ]);
    const merged={...sess,...loc};
    const dropKeys=[], live=[];
    for (const [key,ticket] of Object.entries(merged)) {
      if (key.startsWith(LEGACY_CARRY_PREFIX)) {
        if (!ticket || isTicketExpired(ticket,now)) {
          if (ticket) await settleMemo(store,ticket,ticket.phase==='sending');
          dropKeys.push(key);
        }
        continue;
      }
      if (!ticket || typeof ticket!=='object' || isTicketExpired(ticket,now)) {
        if (ticket && typeof ticket==='object') await settleMemo(store,ticket,ticket.phase==='sending');
        dropKeys.push(key);
      } else {
        live.push({key,ticket});
      }
    }
    if (live.length>MAX_CARRIES) {
      live.sort((a,b)=>(Number(a.ticket.created)||0)-(Number(b.ticket.created)||0));
      for (const item of live.slice(0,live.length-MAX_CARRIES)) {
        await settleMemo(store,item.ticket,item.ticket.phase==='sending');
        dropKeys.push(item.key);
      }
    }
    if (dropKeys.length) {
      if (store?.remove) await store.remove(dropKeys).catch(()=>{});
      if (chrome.storage?.local?.remove) await chrome.storage.local.remove(dropKeys).catch(()=>{});
    }
    // Prune expired sent-delivery receipts.
    const sent=await readSentList(store,now);
    const freshSent=sent.filter(s=>now-(Number(s.at)||0)<SENT_TTL_MS).slice(-MAX_SENT);
    if (freshSent.length!==sent.length) {
      if (store?.set) await store.set({[SENT_KEY]:freshSent}).catch(()=>{});
      if (chrome.storage?.local?.set) await chrome.storage.local.set({[SENT_KEY]:freshSent}).catch(()=>{});
    }
  }
  async function readSentList(store,now=Date.now()) {
    const [sessVal,locVal]=await Promise.all([
      store?.get?.(SENT_KEY).catch(()=>null),
      chrome.storage?.local?.get?.(SENT_KEY).catch(()=>null)
    ]);
    const combined=[...(Array.isArray(locVal?.[SENT_KEY])?locVal[SENT_KEY]:[]),
      ...(Array.isArray(sessVal?.[SENT_KEY])?sessVal[SENT_KEY]:[])];
    const byToken=new Map();
    for (const item of combined) {
      if (!item || typeof item.token!=='string') continue;
      if (Number.isFinite(item.at) && now-item.at>=SENT_TTL_MS) continue;
      byToken.set(item.token,item);
    }
    return [...byToken.values()].slice(-MAX_SENT);
  }
  async function recordSent(store,entry,now=Date.now()) {
    const prior=await readSentList(store,now);
    const next=[...prior.filter(s=>s.token!==entry.token),{...entry,at:now}].slice(-MAX_SENT);
    if (store?.set) await store.set({[SENT_KEY]:next}).catch(()=>{});
    if (chrome.storage?.local?.set) await chrome.storage.local.set({[SENT_KEY]:next}).catch(()=>{});
  }
  async function run(m,sender) {
    const store=chrome.storage.session;
    const now=Date.now();
    if (m.type==='go-context:memo-acquire' || m.type==='go-context:memo-release') {
      if (!validUser(m.account) || typeof m.mode!=='string' || m.mode.length>160 || !await atSource(sender,m.source)) return {};
      const slot=memoKey(m), old=(await store.get(slot))[slot];
      if (m.type==='go-context:memo-release') {
        if (old?.id===m.id && old.owner===sender.tab.id && !old.claim) await store.remove(slot);
        return {};
      }
      const live=old && !old.used && now-old.time<86400000;
      if (live && (m.replace!==old.id || old.claim && now-old.claimedAt<1200000)) return {ticket:old};
      const ticket={source:m.source,account:m.account,mode:m.mode,id:crypto.randomUUID().replaceAll('-','').slice(0,24),
        time:now,owner:sender.tab.id,attempt:live && m.repair?old.attempt+1:1};
      await store.set({[slot]:ticket});return {ticket,created:true};
    }
    await pruneExpiredCarries(store,now);
    if (!idPattern.test(m.token)) return {};
    if (m.type==='go-context:delivered') {
      const list=await readSentList(store,now);
      return {ok:list.some(s=>s.token===m.token && canonical(s.source)===canonical(m.source) && s.account===m.account)};
    }
    if (m.type==='go-context:stage') {
      const isJournal=hasJournalTicket(m);
      const promptFile=sanitizePromptFile(m.prompt_file || m.promptFile);
      const rawPrompt=typeof m.prompt==='string'?m.prompt:'';
      const hasUsablePrompt=rawPrompt.trim().length>0 || !!promptFile;
      const rawReceipt=typeof m.receipt==='string'?m.receipt:'';
      const rawNotesObj=m.notes && typeof m.notes==='object' && !Array.isArray(m.notes)
        ? m.notes
        : (hasCapsuleRef(null,m)?{version:1,capsule_ref:extractCapsuleRef(null,m),capsuleRef:extractCapsuleRef(null,m)} : null);
      if ((!isJournal && !hasProof(m)) || !await atSource(sender,m.source) ||
          !validUser(m.account) || !hasUsablePrompt ||
          typeof m.receipt!=='string' || typeof m.project!=='string' ||
          !rawNotesObj || rawNotesObj.version!==1) return {};
      const activeList=await listActiveCarries(store,now);
      const sourceNorm=canonical(m.source);
      if (activeList.some(({ticket:other})=>other.account===m.account && canonical(other.source)===sourceNorm && other.phase!=='returning' && other.phase!=='returned')) {
        return {state:'busy'};
      }
      const ttlMs=isJournal?JOURNAL_TTL_MS:STANDARD_TTL_MS;
      const payloadTier={prompt:'inline',receipt:'inline',notes:'inline'};
      let capRef=extractCapsuleRef(rawNotesObj,m);
      // Tiered notes carrier: <=26K inline; >26K uses capsule_ref pointer (saving to run_journal if available)
      // or extended inline in chrome.storage.local (never silently dropping rollover with {}).
      let stagedNotes=rawNotesObj;
      let notesJsonLen=0;
      try {notesJsonLen=JSON.stringify(rawNotesObj).length;} catch {notesJsonLen=Infinity;}
      if (notesJsonLen>INLINE_NOTES_LIMIT) {
        if (!capRef) {
          const capRunId=String(m.capsuleRunId || m.runId || rawNotesObj.runId || ('chat_'+m.token.replaceAll('-','').slice(0,16))).trim();
          capRef=await tryHostCapsuleSave(capRunId,rawNotesObj);
        }
        if (capRef) {
          stagedNotes=makePointerNotes(rawNotesObj,capRef);
          payloadTier.notes='capsule_ref';
        } else if (notesJsonLen<=EXTENDED_INLINE_NOTES_LIMIT) {
          stagedNotes=rawNotesObj;
          payloadTier.notes='extended_inline';
        } else {
          stagedNotes=compactOversizedNotes(rawNotesObj,96000);
          payloadTier.notes='compacted_inline';
        }
      } else if (capRef) {
        payloadTier.notes=rawNotesObj.pointerOnly?'capsule_ref':'inline';
      }
      // Tiered prompt carrier: <=128K inline; >128K uses prompt_file / capsule_ref / bounded head-tail preview.
      let stagedPrompt=rawPrompt.trim()?rawPrompt:('继续执行超长输入任务（完整输入见磁盘文件指针：'+promptFile+'）');
      let promptTruncated=m.prompt_truncated===true;
      const promptChars=Number.isFinite(Number(m.prompt_chars)) && Number(m.prompt_chars)>0 ? Math.round(Number(m.prompt_chars)) : stagedPrompt.length;
      if (stagedPrompt.length>INLINE_PROMPT_LIMIT) {
        promptTruncated=true;
        const hint=promptFile
          ? ('[超长用户输入已分级承载，完整文件指针：'+promptFile+'，共 '+stagedPrompt.length+' 字符]')
          : (capRef
              ? ('[超长用户输入已分级承载，关联胶囊：'+capRef.capsule_id+'，共 '+stagedPrompt.length+' 字符]')
              : ('[超长用户输入已分级裁剪预览，原文共 '+stagedPrompt.length+' 字符]'));
        stagedPrompt=clipHeadTail(stagedPrompt,promptFile?TIERED_PREVIEW_CHARS:INLINE_PROMPT_LIMIT,hint);
        payloadTier.prompt=promptFile?'file_pointer':(capRef?'capsule_pointer':'truncated_inline');
      } else if (promptFile) {
        payloadTier.prompt='file_pointer';
      }
      // Tiered receipt carrier: <=72K inline; >72K stores bounded head-tail preview + spill_id pointer.
      const receiptSpillId=sanitizeSpillId(m.receipt_spill_id || m.spill_id) || extractSpillIdFromText(rawReceipt);
      let stagedReceipt=rawReceipt;
      let receiptTruncated=m.receipt_truncated===true;
      const receiptChars=Number.isFinite(Number(m.receipt_chars)) && Number(m.receipt_chars)>0 ? Math.round(Number(m.receipt_chars)) : rawReceipt.length;
      if (rawReceipt.length>INLINE_RECEIPT_LIMIT) {
        receiptTruncated=true;
        const spillNote=receiptSpillId
          ? ('[超大回执已分级承载（原长 '+rawReceipt.length+' 字符），完整内容请用 office.read_spill 读取 spill_id='+receiptSpillId+']')
          : (capRef
              ? ('[超大回执已分级承载（原长 '+rawReceipt.length+' 字符），关联胶囊 capsule_id='+capRef.capsule_id+']')
              : ('[超大回执已分级裁剪预览（原长 '+rawReceipt.length+' 字符）]'));
        stagedReceipt=clipHeadTail(rawReceipt,TIERED_PREVIEW_CHARS,spillNote);
        payloadTier.receipt=receiptSpillId?'spill_pointer':(capRef?'capsule_pointer':'truncated_preview');
      } else if (receiptSpillId && receiptTruncated) {
        payloadTier.receipt='spill_pointer';
      }
      // Tiered original carrier (for back/restore recovery): <=128K inline, >128K bounded preview.
      const rawOriginal=rawReceipt?(typeof m.original==='string'?m.original:''):stagedPrompt;
      let stagedOriginal=rawOriginal;
      let originalTruncated=m.original_truncated===true;
      const originalChars=Number.isFinite(Number(m.original_chars)) && Number(m.original_chars)>0 ? Math.round(Number(m.original_chars)) : rawOriginal.length;
      if (stagedOriginal.length>INLINE_PROMPT_LIMIT) {
        originalTruncated=true;
        stagedOriginal=clipHeadTail(stagedOriginal,TIERED_PREVIEW_CHARS,promptFile?('[原输入文件指针：'+promptFile+']'):'');
      }
      const ticket={token:m.token,account:m.account,source:m.source,project:m.project,mode:m.mode || '',tools:!!m.tools,
        prompt:stagedPrompt,receipt:stagedReceipt,original:stagedOriginal,notes:stagedNotes,created:now,
        ...(m.sameTabNavigation===true?{targetTabId:sender.tab.id}:{}),
        expiresAt:now+ttlMs,phase:'staged',payloadTier,
        ...(isJournal?{journalRollover:true,runId:m.runId}:(validRunId(m.runId)?{runId:m.runId}:{})),
        ...(capRef?{capsule_id:capRef.capsule_id,capsule_ref:capRef,capsuleRef:capRef,...(validRunId(capRef.run_id)?{capsuleRunId:capRef.run_id}:{})}:{}),
        ...(typeof m.capsuleRunId==='string'&&validRunId(m.capsuleRunId)?{capsuleRunId:m.capsuleRunId}:{}),
        ...(promptFile?{prompt_file:promptFile}:{}),
        ...(promptTruncated?{prompt_truncated:true,prompt_chars:promptChars}:{}),
        ...(originalTruncated?{original_truncated:true,original_chars:originalChars}:{}),
        ...(receiptSpillId?{receipt_spill_id:receiptSpillId}:{}),
        ...(receiptTruncated?{receipt_truncated:true,receipt_chars:receiptChars}:{}),
        ...(typeof m.taskId==='string'&&m.taskId?{taskId:m.taskId.slice(0,120)}:{}),
        ...(Number.isFinite(m.sourceTokenCount)&&m.sourceTokenCount>=0?{sourceTokenCount:Math.round(m.sourceTokenCount)}:{})};
      if (m.quick===true && stagedReceipt && !m.tools) ticket.quick=true;
      if (!isJournal) {
        const slot=memoKey(ticket), memo=(await store.get(slot))[slot];
        if (memo?.id!==ticket.notes.proof.id || memo.used || memo.claim && now-memo.claimedAt<1200000) return {spent:true};
        await store.set({[slot]:{...memo,claim:ticket.token,claimedAt:now}});
      }
      try {
        await writeCarry(ticket.token,ticket,store);
      } catch {
        await settleMemo(store,ticket,false);
        return {ok:false};
      }
      return {ok:true,payloadTier};
    }
    const t=await readCarry(m.token,store,now);
    if (!t || t.token!==m.token) return {};
    if (m.type==='go-context:source') return {source:t.source,phase:t.phase,journalRollover:!!t.journalRollover,runId:t.runId||''};
    const livePath=await resolveLiveRoute(sender);
    if(Number.isInteger(t.targetTabId) && t.targetTabId!==sender.tab.id)return {};
    if(m.type==='go-context:uncertain' || m.type==='go-context:abandon'){
      if(!validUser(m.account) || m.account!==t.account || !Number.isInteger(t.targetTabId) ||
         !livePath || scope(livePath)!==scope(t.source))return {};
      if(m.type==='go-context:abandon'){
        await settleMemo(store,t,t.phase==='sending');
        await removeCarry(t.token,store);
      }else await writeCarry(t.token,{...t,phase:'sending',claimedAt:t.claimedAt||now,expiresAt:Math.min(ticketExpiresAt(t),now+120_000)},store);
      return {ok:true};
    }
    if (m.type==='go-context:abort' && livePath && t.phase==='staged' && scope(livePath)===scope(t.source)) {
      await settleMemo(store,t,false);await removeCarry(t.token,store);return {ok:true};
    }
    if (m.type==='go-context:return' && livePath && scope(livePath)===scope(t.source) &&
        (t.phase==='staged' || (t.phase==='sending' && m.unclaim===true && validUser(m.account) && m.account===t.account && blank.test(livePath)))) {
      await settleMemo(store,t,false);
      await writeCarry(t.token,{...t,phase:'returning',reason:String(m.reason || '').slice(0,110)},store);return {source:t.source};
    }
    if (!validUser(m.account) || m.account!==t.account) return {mismatch:true};
    if (m.type==='go-context:recover' && livePath && t.phase==='returning' && scope(livePath)===scope(t.source))
      return {
        original:t.original,reason:t.reason,quickReceipt:t.quick?t.receipt:'',
        ...(t.prompt_file?{prompt_file:t.prompt_file}:{}),
        ...(t.receipt_spill_id?{receipt_spill_id:t.receipt_spill_id}:{})
      };
    if (m.type==='go-context:finish') {
      if (m.delivered && t.phase==='sending') {
        await settleMemo(store,t,true);
        await recordSent(store,{token:t.token,source:t.source,account:t.account},now);
      } else if (t.phase==='sending') {
        await settleMemo(store,t,false);
      }
      await removeCarry(t.token,store);return {ok:true};
    }
    if (!livePath || scope(livePath)!==scope(t.source) || !blank.test(livePath)) return {};
    const authorized=hasJournalTicket(t) || hasProof(t);
    if (m.type==='go-context:pickup' && t.phase==='staged' && authorized) {
      const ticket={...t,targetTabId:sender.tab.id};
      await writeCarry(t.token,ticket,store);return {ticket};
    }
    if (m.type==='go-context:claim' && t.phase==='staged' && authorized) {
      await writeCarry(t.token,{...t,phase:'sending',targetTabId:sender.tab.id,claimedAt:now},store);return {ok:true};
    }
    if (m.type==='go-context:unclaim' && t.phase==='sending' && authorized) {
      await writeCarry(t.token,{...t,phase:'staged'},store);return {ok:true};
    }
    return {state:t.phase};
  }
  let queue=Promise.resolve(), uiReadyQueue=Promise.resolve();
  chrome.runtime.onMessage.addListener((m,sender,reply)=>{
    if (!m?.type?.startsWith('go-context:') || sender.id!==chrome.runtime.id || sender.frameId!==0 || !sender.tab ||
        !sender.url || new URL(sender.url).origin!==origin) return;
    if (m.type==='go-context:ui-ready') {
      const job=uiReadyQueue.catch(()=>{}).then(async()=>{
        const version=chrome.runtime.getManifest().version, key='goOfficePageReady';
        const route=canonical(m.route);
        if (!chatSurface.test(route) || !['native','compat'].includes(m.toolProvider) || !['tools','chat'].includes(m.pageMode) ||
            !Number.isSafeInteger(m.toolCount) || m.toolCount<0 || (m.pageMode==='chat' && m.toolCount!==0)) return {ok:false};
        const currentRoute=await resolveLiveRoute(sender);
        if (!currentRoute || canonical(currentRoute)!==route) return {ok:false};
        const flags={toolProvider:m.toolProvider,pageMode:m.pageMode,toolCount:m.toolCount};
        for (const k of ['autoExecute','autoInsert','autoSubmit']) if (typeof m.automation?.[k]==='boolean') flags[k]=m.automation[k];
        if (Number.isSafeInteger(m.contextLimit) && m.contextLimit>=24000 && m.contextLimit<=1000000) flags.contextLimit=m.contextLimit;
        for (const k of ['contextAuto','contextSemantic']) if (typeof m[k]==='boolean') flags[k]=m[k];
        const challenge=(await chrome.storage.local?.get?.('goOfficeUpdateChallenge'))?.goOfficeUpdateChallenge;
        const requestId=challenge?.version===version && challenge.pageTabId===sender.tab.id && Date.now()-challenge.at<120000?challenge.id:'';
        if (flags.pageMode==='tools' && !flags.toolCount) return requestId?{ok:false,needsCatalog:true}:{ok:true,recorded:false};
        const stamp=version+JSON.stringify(flags)+(requestId||'');
        if ((await chrome.storage.session.get(key))[key]!==stamp) {
          const req={operation:'companion_page_ready',version,chat_tab_id:sender.tab.id,...flags};
          const ack=typeof globalThis.geminiOfficeMultiplex?.request==='function'
            ? await globalThis.geminiOfficeMultiplex.request(req)
            : (typeof globalThis.nativeOffice==='function'
              ? await globalThis.nativeOffice(req)
              : await chrome.runtime.sendNativeMessage('com.gemini_office.folders',req));
          if (!ack?.ok) return {ok:false};
          await chrome.storage.session.set({[key]:stamp});
        }
        return {ok:true};
      });
      uiReadyQueue=job.catch(()=>{});
      job.then(reply,()=>reply({ok:false}));return true;
    }
    // Two copies of one chat must acquire the same model request and only one
    // continuation may consume it. No tool execution uses this ticket queue.
    const action=queue.then(()=>run(m,sender));queue=action.catch(()=>{});
    action.then(reply,()=>reply({}));return true;
  });
  chrome.tabs?.onRemoved?.addListener(tabId=>{
    queue=queue.then(async()=>{
      const store=chrome.storage.session,now=Date.now();
      for(const {ticket} of await listActiveCarries(store,now)){
        if(ticket.targetTabId!==tabId || ticket.phase==='done')continue;
        await settleMemo(store,ticket,ticket.phase==='sending');
        await removeCarry(ticket.token,store);
      }
      await pruneExpiredCarries(store,now,true);
    }).catch(()=>{});
  });
  chrome.runtime?.onStartup?.addListener(()=>{
    queue=queue.then(()=>pruneExpiredCarries(chrome.storage.session,Date.now(),true)).catch(()=>{});
  });
})();
