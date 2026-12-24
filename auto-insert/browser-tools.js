// Only marked work tabs participate. Normal browsing and the Gemini control tab have separate identities.
// Wave 2 (Slice 2C): shared zero-dependency DOM kernel (rich editors, CSSOM SoM, run_plan checks, dialog bridge).
if (typeof importScripts==='function' && !globalThis.GeminiOfficeDomKernel) {
  try {importScripts('browser-dom-kernel.js');} catch {}
}
const browserQueues=new Map();
const namedBusinessReads=new Map();
const actionWatches=new Map(),dailyLastSnapshots=new Map(),dailyActTabTrackers=new Map(),dailyActTabWaiters=new Map();
// B-19: Single unified per-tab serial queue (alias dailyTargetQueues -> browserQueues so no split queue exists).
const dailyTargetQueues=browserQueues,dailyFrameAliases=new Map();
// Wave 6A Conflict #3: Per-tab daily lease table (in-flight shared read / 60s sliding exclusive write TTL).
const DAILY_TAB_LEASE_TTL_MS=60000;
const dailyTabLeases=new Map(); // tabId -> { mode: 'read'|'write', owner: string, readers: Map<string, number>, readerCounts?: Map<string, number>, expiresAt: number }
function pruneDailyTabLease(tabId,now=Date.now()) {
  const cur=dailyTabLeases.get(tabId);
  if (!cur) return null;
  if (cur.mode==='write') {
    if (cur.expiresAt<=now) {dailyTabLeases.delete(tabId);return null;}
    return cur;
  }
  if (cur.readers instanceof Map) {
    for (const [sess,exp] of cur.readers.entries()) {
      if (exp<=now) {
        cur.readers.delete(sess);
        cur.readerCounts?.delete?.(sess);
      }
    }
    if (!cur.readers.size) {dailyTabLeases.delete(tabId);return null;}
  } else if (cur.expiresAt<=now) {
    dailyTabLeases.delete(tabId);
    return null;
  }
  return cur;
}
function acquireDailyTabLease(tabId,session,mode='read') {
  if (!Number.isInteger(tabId)) return {ok:true,releaseOnDone:false};
  const now=Date.now();
  const sess=String(session || 'default').trim() || 'default';
  const cur=pruneDailyTabLease(tabId,now);
  const nextExpiry=now+DAILY_TAB_LEASE_TTL_MS;
  if (mode==='read') {
    if (cur && cur.mode==='write') {
      if (cur.owner!==sess) {
        return {
          ok:false,
          status:'tab_leased_by_other_session',
          code:'tab_leased_by_other_session',
          error:'tab_leased_by_other_session',
          tab_id:tabId,
          lease_mode:'write',
          lease_owner:cur.owner,
          expires_at:cur.expiresAt,
          message:'该日常标签页正被另一会话独占写入（60s 租约），请稍后重试或使用其他标签页'
        };
      }
      cur.expiresAt=nextExpiry;
      return {ok:true,mode:'write',owner:sess,expiresAt:nextExpiry,releaseOnDone:false};
    }
    const readers=cur?.readers instanceof Map ? cur.readers : new Map();
    const readerCounts=cur?.readerCounts instanceof Map ? cur.readerCounts : new Map();
    readers.set(sess,nextExpiry);
    readerCounts.set(sess,(readerCounts.get(sess) || 0)+1);
    const lease={mode:'read',owner:sess,readers,readerCounts,expiresAt:Math.max(cur?.expiresAt || 0,nextExpiry)};
    dailyTabLeases.set(tabId,lease);
    return {ok:true,mode:'read',owner:sess,expiresAt:nextExpiry,releaseOnDone:true};
  }
  // Exclusive write lease (60s sliding TTL)
  if (cur) {
    if (cur.mode==='write' && cur.owner!==sess) {
      return {
        ok:false,
        status:'tab_leased_by_other_session',
        code:'tab_leased_by_other_session',
        error:'tab_leased_by_other_session',
        tab_id:tabId,
        lease_mode:'write',
        lease_owner:cur.owner,
        expires_at:cur.expiresAt,
        message:'该日常标签页正被另一会话独占写入（60s 租约），请稍后重试或使用其他标签页'
      };
    }
    if (cur.mode==='read' && cur.readers instanceof Map) {
      const otherReader=[...cur.readers.keys()].find(k=>k!==sess);
      if (otherReader) {
        return {
          ok:false,
          status:'tab_leased_by_other_session',
          code:'tab_leased_by_other_session',
          error:'tab_leased_by_other_session',
          tab_id:tabId,
          lease_mode:'read',
          lease_owner:otherReader,
          expires_at:cur.readers.get(otherReader) || cur.expiresAt,
          message:'该日常标签页正被另一会话观察读取中，为避免页面视图失配已拒绝并发写入，请稍后重试'
        };
      }
    }
  }
  const writeLease={mode:'write',owner:sess,readers:new Map([[sess,nextExpiry]]),expiresAt:nextExpiry};
  dailyTabLeases.set(tabId,writeLease);
  return {ok:true,mode:'write',owner:sess,expiresAt:nextExpiry,releaseOnDone:false};
}
function releaseDailyTabLease(tabId,session=null,mode=null) {
  if (!Number.isInteger(tabId)) return;
  if (!session) {dailyTabLeases.delete(tabId);return;}
  const cur=dailyTabLeases.get(tabId);
  if (!cur) return;
  if (cur.mode==='write') {
    if (mode==='read') return;
    if (cur.owner===session) dailyTabLeases.delete(tabId);
    return;
  }
  if (cur.readerCounts instanceof Map) {
    const nextCount=(cur.readerCounts.get(session) || 0)-1;
    if (nextCount>0) {cur.readerCounts.set(session,nextCount);return;}
    cur.readerCounts.delete(session);
  }
  cur.readers?.delete?.(session);
  if (!cur.readers || !cur.readers.size) dailyTabLeases.delete(tabId);
}
globalThis.geminiOfficeDailyTabLeases={dailyTabLeases,acquireDailyTabLease,releaseDailyTabLease,DAILY_TAB_LEASE_TTL_MS};
const DAILY_DIFF_FRESHNESS_MS=10*60*1000;
function enqueueDailyTab(tabId,fn) {
  if (!Number.isInteger(tabId)) return fn();
  const qKey='tab:'+tabId;
  const prior=browserQueues.get(qKey)||Promise.resolve();
  const job=prior.catch(()=>{}).then(fn);
  browserQueues.set(qKey,job);
  return job.finally(()=>{if(browserQueues.get(qKey)===job)browserQueues.delete(qKey);});
}
const OFFICE_NATIVE_HOST='com.gemini_office.folders';
const DESKTOP_STATUS_TTL_MS=500;
let desktopStatusInFlight=null;
let lastJobPruneAt=0, jobPruneInFlight=false;
function normalizeAccessMode(mode) {
  const raw=String(mode || '').trim().toLowerCase();
  if (raw==='autonomous') return 'autonomous';
  if (raw==='full' || raw==='trusted') return 'full';
  if (raw==='readonly') return 'readonly';
  return 'background';
}
function isFullAccessMode(mode) {
  const normalized=normalizeAccessMode(mode);
  return normalized==='autonomous' || normalized==='full';
}
function reviewRequiredForMode(accessMode,financial) {
  const normalized=normalizeAccessMode(accessMode);
  if (normalized==='autonomous') return false;
  if (normalized==='full') return !!financial;
  return true;
}
function readDesktopStatusCache(now) {
  const cache=globalThis.geminiOfficeDesktopStatusCache;
  if (!cache || typeof cache!=='object') return null;
  const at=Number(cache.at ?? cache.ts ?? cache.fetchedAt ?? cache._cachedAt ?? cache.updatedAt ?? 0);
  if (!at || now-at>=DESKTOP_STATUS_TTL_MS) return null;
  const value=cache.status && typeof cache.status==='object' ? cache.status
    : cache.value && typeof cache.value==='object' ? cache.value
    : cache.data && typeof cache.data==='object' ? cache.data
    : (Object.hasOwn(cache,'ok') || Object.hasOwn(cache,'access_mode') ? cache : null);
  if (!value?.ok) return null;
  return {...value,access_mode:normalizeAccessMode(value.access_mode)};
}
function invalidateDesktopStatusCache(override=null) {
  desktopStatusInFlight=null;
  if (override && typeof override==='object' && override.desktop_stopped===true) {
    const prev=readDesktopStatusCache(Date.now());
    const mode=normalizeAccessMode(override.access_mode ?? prev?.access_mode ?? 'background');
    const stampedAt=Date.now();
    const stopped={ok:true,access_mode:mode,desktop_stopped:true};
    globalThis.geminiOfficeDesktopStatusCache={status:stopped,value:stopped,at:stampedAt,ts:stampedAt};
    return;
  }
  globalThis.geminiOfficeDesktopStatusCache=null;
}
async function getDesktopStatus(forceRefresh=false) {
  const now=Date.now();
  if (!forceRefresh) {
    const cached=readDesktopStatusCache(now);
    if (cached) return cached;
    if (desktopStatusInFlight) return desktopStatusInFlight;
  }
  const startedAt=now;
  const fetchStatus=(async()=>{
    let status=null;
    const defaultHost='com.gemini_office.'+'folders';
    if (OFFICE_NATIVE_HOST===defaultHost && typeof nativeOffice==='function') {
      try {status=await nativeOffice({operation:'desktop_status'});} catch {}
    }
    if (!status && chrome.runtime?.sendNativeMessage) {
      status=await chrome.runtime.sendNativeMessage(OFFICE_NATIVE_HOST,{operation:'desktop_status'});
    }
    if (status?.ok) {
      const normalized={...status,access_mode:normalizeAccessMode(status.access_mode)};
      const existing=globalThis.geminiOfficeDesktopStatusCache;
      const existingAt=existing && typeof existing==='object'
        ? Number(existing.at ?? existing.ts ?? existing.fetchedAt ?? existing._cachedAt ?? existing.updatedAt ?? 0) : 0;
      if (!existingAt || existingAt<=startedAt) {
        const stampedAt=Date.now();
        globalThis.geminiOfficeDesktopStatusCache={status:normalized,value:normalized,at:stampedAt,ts:stampedAt};
      }
      return normalized;
    }
    return status;
  })();
  if (!forceRefresh) desktopStatusInFlight=fetchStatus;
  try {return await fetchStatus;}
  finally {if (desktopStatusInFlight===fetchStatus) desktopStatusInFlight=null;}
}
globalThis.geminiOfficeNormalizeAccessMode=normalizeAccessMode;
globalThis.geminiOfficeGetDesktopStatus=getDesktopStatus;
globalThis.geminiOfficeInvalidateDesktopStatusCache=invalidateDesktopStatusCache;
function normalizedHref(address) {
  try {return new URL(address).href;} catch {return '';}
}
function safeUrlOrigin(address) {
  try {return new URL(address).origin;} catch {return '';}
}
function dailySession(task) {
  return task.chat_session_id || task._chat_session_id || task.chatSessionId || task.verification_session || 'default';
}
function dailyTargetSession(task,tab=null) {
  const base=dailySession(task);
  if (base!=='default') return base;
  const inst=String(task.browser_instance || task._browser_instance || globalThis.geminiOfficeBrowserInstance || 'default').trim() || 'default';
  const ownerTab=task.owner_chat_tab_id ?? task.ownerChatTabId ?? task.chat_tab_id;
  if (Number.isInteger(ownerTab) && ownerTab>0) return `tab:${inst}:${ownerTab}`;
  const tid=Number.isInteger(tab?.id) ? tab.id : (Number.isInteger(task.tab_id) ? task.tab_id : null);
  return tid!=null ? `tab:${inst}:${tid}` : 'default';
}
function dailyRequestKey(task) {
  const session=dailySession(task);
  return (session==='default'?'':encodeURIComponent(session)+':')+task.request_id;
}
const dailyTargetKey=id=>'office-daily-target:'+id;
async function observeDailyTarget(task,tab,doc) {
  const session=dailyTargetSession(task,tab);
  if(session==='default'||!doc)return;
  const key=dailyTargetKey(tab.id), record=(await chrome.storage.session.get(key))[key]||{};
  const seen=record.seen||[];
  const last=seen.find(item=>item.session===session);
  if(last?.doc===doc&&last.url===tab.url&&last.revision===(record.revision||0))return;
  record.seen=[...seen.filter(item=>item.session!==session).slice(-15),{session,doc,url:tab.url,revision:record.revision||0}];
  await chrome.storage.session.set({[key]:record});
}
async function claimDailyTarget(task,tab) {
  const explicitSession=dailySession(task)!=='default';
  const session=dailyTargetSession(task,tab);
  if(session==='default')return null;
  const key=dailyTargetKey(tab.id), record=(await chrome.storage.session.get(key))[key]||{};
  const last=(record.seen||[]).find(item=>item.session===session);
  const changedByPeer=Boolean(record.writer && record.writer!==session && last?.revision!==record.revision);
  let doc=null;
  if (explicitSession || last || changedByPeer) {
    doc=await workDocument(tab.id).catch(()=>null);
  } else {
    doc=await workDocument(tab.id).catch(()=>null);
  }
  const missingDoc=explicitSession && !doc;
  const docOrUrlChanged=Boolean(last && (!doc || last.doc!=='dom:'+doc.documentId || last.url!==tab.url));
  if(changedByPeer || missingDoc || docOrUrlChanged){
    return {ok:false,status:'needs_new_observation',surface:'daily',tab_id:tab.id,dispatched:false,
      ...(changedByPeer?{changed_by_peer:true}:{}),
      reason:'原页在上次观察后已有变化，使用本次快照重新选择控件。',
      observation:await executeDailyTask({action:'snapshot',tab_id:tab.id,chat_session_id:session,diff_only:false},{_inTabQueue:true})};
  }
  await chrome.storage.session.set({[key]:{...record,revision:(record.revision||0)+1,writer:session}});
  return null;
}
function maybePruneBrowserJobs(keepKey) {
  if (jobPruneInFlight || typeof chrome.storage?.local?.getKeys!=='function') return;
  const now=Date.now();
  if (now-lastJobPruneAt<30000) return;
  lastJobPruneAt=now;
  jobPruneInFlight=true;
  void chrome.storage.local.getKeys().then(async keys=>{
    const jobKeys=keys.filter(k=>k.startsWith('office-browser-job:')&&!k.endsWith(':cancel'));
    if (jobKeys.length<=500) return;
    const all=await chrome.storage.local.get(jobKeys);
    const cutoff=Date.now()-7*86400000;
    const stale=jobKeys.filter(k=>k!==keepKey&&!all[k]?.pending&&(all[k]?.updatedAt||0)<cutoff);
    const rem=jobKeys.filter(k=>k!==keepKey&&!stale.includes(k)&&!all[k]?.pending);
    const overflow=rem.length>450?rem.sort((a,b)=>(all[a]?.updatedAt||0)-(all[b]?.updatedAt||0)).slice(0,rem.length-450):[];
    const drop=[...stale,...overflow];
    if (drop.length) await chrome.storage.local.remove(drop.flatMap(k=>[k,k+':cancel']));
  }).catch(()=>{}).finally(()=>{jobPruneInFlight=false;});
}
function clearDiagnostic(id) {
  if (typeof forgetDaily==='function') forgetDaily(id);
  if (typeof workObservers!=='undefined' && workObservers?.delete) workObservers.delete(id);
}
const workKey=id=>'business-work-tab:'+id;
const DAILY_LOCAL_UPLOAD_MAX_BYTES=16*1024*1024;
const UPLOAD_MIME_BY_EXT={
  '.pdf':'application/pdf','.csv':'text/csv','.tsv':'text/tab-separated-values','.txt':'text/plain','.md':'text/markdown',
  '.json':'application/json','.xml':'application/xml','.html':'text/html','.htm':'text/html','.zip':'application/zip',
  '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls':'application/vnd.ms-excel',
  '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc':'application/msword',
  '.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.bmp':'image/bmp','.svg':'image/svg+xml'
};
function assertSafeLocalUploadPath(filePath) {
  if (typeof filePath!=='string' || !filePath.trim() || filePath.length>4096 || filePath.includes('\0'))
    throw Error('上传的本地文件路径无效');
  const trimmed=filePath.trim();
  const base=trimmed.split(/[\\/]/).pop() || '';
  if (!base || globalThis.geminiOfficeSensitiveAttachment(trimmed))
    throw Error('credential_protected：禁止上传凭据、密钥或浏览器配置敏感文件');
  return trimmed;
}
function base64DecodedLength(b64) {
  if (!b64) return 0;
  const clean=String(b64).replace(/\s+/g,'');
  if (!clean.length) return 0;
  const pad=clean.endsWith('==')?2:clean.endsWith('=')?1:0;
  return Math.max(0,Math.floor((clean.length*3)/4)-pad);
}
function bytesToBase64(bytes) {
  let out='';
  const step=0x8000;
  for (let i=0;i<bytes.length;i+=step) {
    out+=String.fromCharCode(...bytes.subarray(i,i+step));
  }
  return btoa(out);
}
function base64ToBytes(b64) {
  const bin=atob(b64);
  const out=new Uint8Array(bin.length);
  for (let i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i);
  return out;
}
async function readLocalUploadFile(filePath,projectRoot) {
  const safePath=assertSafeLocalUploadPath(filePath);
  const baseName=safePath.split(/[\\/]/).pop() || 'upload.bin';
  const extMatch=/(\.[a-z0-9]+)$/i.exec(baseName);
  const ext=extMatch?extMatch[1].toLowerCase():'';
  const defaultMime=UPLOAD_MIME_BY_EXT[ext] || 'application/octet-stream';
  if (typeof nativeOffice!=='function') throw Error('本地文件通道暂未连接，请改用 surface:"work" 上传本地路径');
  // 384 KiB is an exact multiple of 3 bytes (393216 % 3 === 0), so Base64 chunks have zero '=' padding
  // and concatenate directly in a single pass without redundant decode -> merge -> re-encode!
  const CHUNK_BYTES=384*1024;
  const b64Parts=[];
  let byteChunks=null;
  let offset=0,totalBytes=0,resolvedName=baseName,resolvedMime=defaultMime,resolvedPath=safePath,sha256;
  try {
    for (let guardIter=0;guardIter<64;guardIter++) {
      const reply=await nativeOffice({
        operation:'native_call',
        name:'office.files',
        arguments:{action:'read_bytes',path:safePath,offset,length:CHUNK_BYTES,limit:CHUNK_BYTES,...(projectRoot?{project_root:projectRoot}:{})}
      });
      let payload=reply;
      if (reply?.content?.length && typeof reply.content[0]==='string' && reply.content[0].trimStart().startsWith('{')) {
        try {payload=JSON.parse(reply.content[0]);} catch {}
      }
      if (!payload || payload.ok===false) throw Error(payload?.error || payload?.reason || '无法读取本地文件');
      const total=Number(payload.total_bytes ?? payload.size ?? payload.file_size ?? 0);
      if (total>DAILY_LOCAL_UPLOAD_MAX_BYTES)
        throw Error('本地文件超过日常页 16 MiB 上传上限，请改用 surface:"work" 上传');
      const b64=payload.data_b64 ?? payload.base64 ?? payload.content_base64 ?? payload.data ?? '';
      if (typeof b64!=='string') throw Error('本地文件返回格式无效');
      const cleanB64=b64.includes('\n') || b64.includes('\r') || b64.includes(' ') ? b64.replace(/\s+/g,'') : b64;
      const partBytes=Number.isInteger(payload.bytes_read)?payload.bytes_read:base64DecodedLength(cleanB64);
      totalBytes+=partBytes;
      if (totalBytes>DAILY_LOCAL_UPLOAD_MAX_BYTES)
        throw Error('本地文件超过日常页 16 MiB 上传上限，请改用 surface:"work" 上传');
      if (typeof payload.filename==='string' && payload.filename) resolvedName=payload.filename;
      else if (typeof payload.name==='string' && payload.name) resolvedName=payload.name;
      if (typeof payload.mime==='string' && payload.mime) resolvedMime=payload.mime;
      else if (typeof payload.mime_type==='string' && payload.mime_type) resolvedMime=payload.mime_type;
      if (typeof payload.path==='string' && payload.path) resolvedPath=payload.path;
      assertSafeLocalUploadPath(resolvedPath);
      assertSafeLocalUploadPath(resolvedName);
      if (typeof payload.sha256==='string' && payload.sha256) sha256=payload.sha256;
      const nextOffset=payload.next_offset;
      const hasMore=payload.eof===true ? false : (payload.eof===false || payload.has_more===true || (Number.isInteger(nextOffset) && nextOffset>offset));
      if (cleanB64.length) {
        if (byteChunks===null) {
          if (hasMore && cleanB64.endsWith('=')) {
            // Rare fallback: unaligned intermediate chunk not divisible by 3 bytes.
            byteChunks=b64Parts.map(base64ToBytes);
            b64Parts.length=0;
            byteChunks.push(base64ToBytes(cleanB64));
          } else {
            b64Parts.push(cleanB64);
          }
        } else {
          byteChunks.push(base64ToBytes(cleanB64));
        }
      }
      if (!hasMore || !partBytes) break;
      offset=Number.isInteger(nextOffset)?nextOffset:(offset+partBytes);
    }
    let finalB64;
    if (byteChunks===null) {
      finalB64=b64Parts.length<=1?(b64Parts[0] || ''):b64Parts.join('');
    } else {
      const merged=new Uint8Array(totalBytes);
      let pos=0;
      for (const c of byteChunks) {merged.set(c,pos);pos+=c.length;}
      finalB64=bytesToBase64(merged);
    }
    return {name:resolvedName,filename:resolvedName,mime:resolvedMime,data:finalB64,bytes:totalBytes,path:resolvedPath,...(sha256?{sha256}:{})};
  } catch(err) {
    const legacyReadFailure=/^(?:file_read_failed|unsupported(?:_operation|_action)?|unknown_(?:operation|action|tool))$/i.test(String(err?.message || err));
    if (legacyReadFailure && ['.png','.jpg','.jpeg','.webp','.gif','.bmp'].includes(ext)) {
      const img=await nativeOffice({operation:'read_local_image',path:safePath}).catch(()=>null);
      const imgData=typeof img?.base64==='string'?img.base64:(typeof img?.data==='string'?img.data:null);
      const imgMime=img?.mime || img?.mimeType || defaultMime;
      if (img?.ok && imgData && imgData.length<=22369624) {
        const bytes=Number.isInteger(img.bytes)?img.bytes:base64DecodedLength(imgData);
        if (bytes<=DAILY_LOCAL_UPLOAD_MAX_BYTES) {
          return {name:baseName,filename:baseName,mime:imgMime,data:imgData,bytes,path:safePath};
        }
      }
    }
    throw err;
  }
}
async function authorizedWorkUrl(address) {
  const u=globalThis.geminiOfficeWorkUrl(address);
  const key=siteKey(u.origin);
  const stored=await chrome.storage.local.get([key,'office-all-sites']);
  const siteDisabled=stored[key]===false;
  const allSitesDisabled=stored['office-all-sites']===false && stored[key]!==true;
  if (siteDisabled || allSitesDisabled) {
    const msg=allSitesDisabled
      ? 'site_disabled：扩展的「全站访问」处于关闭状态，请在侧栏或扩展面板开启「全站访问」后再访问日常标签页（或改用 surface:"work"）'
      : 'site_disabled：用户已在扩展中关闭该站点，如需访问请在扩展面板重新启用该工作站点';
    const err=Error(msg);
    err.code='site_disabled';
    err.allSitesDisabled=Boolean(allSitesDisabled);
    err.siteOrigin=u.origin;
    throw err;
  }
  if (!await chrome.permissions.contains({origins:[u.protocol+'//'+u.hostname+'/*']})) {
    const err=Error('host_permission_missing：浏览器没有授予扩展访问该站点的权限');
    err.code='host_permission_missing';
    err.siteOrigin=u.origin;
    throw err;
  }
  return u;
}
const OBSERVE_WORK_DOCUMENT_TIMEOUT_MS=5000;
async function observeWorkDocument(promise,timeoutMs=OBSERVE_WORK_DOCUMENT_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('原标签页尚未响应，请按原 tab_id 重新观察')),timeoutMs);
    })]);
  } finally {clearTimeout(timer);}
}
async function workDocument(tabId) {
  const [frame]=await observeWorkDocument(chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>location.origin}));
  return frame?.documentId && {origin:frame.result,documentId:frame.documentId};
}
async function readDailyPagePerfNow(tabId) {
  if (!Number.isInteger(tabId) || typeof chrome.scripting?.executeScript!=='function') return 0;
  try {
    const [frame]=await observeWorkDocument(chrome.scripting.executeScript({
      target:{tabId,frameIds:[0]},
      func:()=>typeof performance?.now==='function'?performance.now():0
    }));
    const val=Number(frame?.result);
    return Number.isFinite(val) && val>0 ? val : 0;
  } catch {
    return 0;
  }
}
function notifyDailyActTabWaiters(tracker,tabId) {
  const waiters=dailyActTabWaiters.get(tracker);
  if (!waiters || !waiters.size) return;
  for (const fn of [...waiters]) {
    try {fn(tabId);} catch {}
  }
}
function waitForDailyOpenedTab(tracker,countBefore,timeoutMs=600) {
  if (tracker.size>countBefore) return Promise.resolve([...tracker][tracker.size-1]);
  const waitMs=Math.min(Math.max(50,Number(timeoutMs) || 600),3000);
  return new Promise(resolve=>{
    let settled=false;
    const done=id=>{
      if (settled) return;
      settled=true;
      clearTimeout(timer);
      const set=dailyActTabWaiters.get(tracker);
      if (set) {
        set.delete(onTab);
        if (!set.size) dailyActTabWaiters.delete(tracker);
      }
      resolve(id);
    };
    const onTab=id=>done(id);
    let set=dailyActTabWaiters.get(tracker);
    if (!set) dailyActTabWaiters.set(tracker,set=new Set());
    set.add(onTab);
    const timer=setTimeout(()=>done(null),waitMs);
    timer?.unref?.();
    if (tracker.size>countBefore) done([...tracker][tracker.size-1]);
  });
}
async function waitForDailyFollowedTabReady(tabId,timeoutMs=1200) {
  const until=Date.now()+Math.min(Math.max(100,Number(timeoutMs) || 1200),4000);
  while (true) {
    const ct=await chrome.tabs.get(tabId).catch(()=>null);
    if (!ct || ct.incognito) return null;
    if (ct.url && /^https?:/i.test(ct.url)) {
      return await markedTab(tabId).catch(()=>null);
    }
    if (ct.url && ct.url!=='about:blank') return null;
    if (Date.now()>=until) return null;
    await new Promise(r=>{const t=setTimeout(r,40);t?.unref?.();});
  }
}
async function rememberWorkDocument(id) {
  const key=workKey(id), origin=(await chrome.storage.session.get(key))[key];
  if (!origin) return;
  const tab=await chrome.tabs.get(id);
  if (tab.incognito || !tab.url || (await authorizedWorkUrl(tab.url)).origin!==origin) return;
  const anchor=await workDocument(id);
  if (anchor?.origin===origin) await chrome.storage.local.set({[key]:{...anchor,url:tab.url,title:tab.title}});
}
const DAILY_TAB_PROTECT_MS=15*60000;
const protectedDailyTabs=new Map();
function protectDailyTab(tabId) {
  if (!Number.isInteger(tabId) || typeof chrome.tabs?.update!=='function') return;
  const prev=protectedDailyTabs.get(tabId);
  if (prev) clearTimeout(prev);
  else try {void chrome.tabs.update(tabId,{autoDiscardable:false})?.catch?.(()=>{});} catch {}
  const timer=setTimeout(()=>{
    protectedDailyTabs.delete(tabId);
    try {void chrome.tabs?.update?.(tabId,{autoDiscardable:true})?.catch?.(()=>{});} catch {}
  },DAILY_TAB_PROTECT_MS);
  timer?.unref?.();
  protectedDailyTabs.set(tabId,timer);
}
function releaseDailyTabProtection(tabId,restore=false) {
  const prev=protectedDailyTabs.get(tabId);
  if (!prev) return;
  clearTimeout(prev);
  protectedDailyTabs.delete(tabId);
  if (restore && typeof chrome.tabs?.update==='function') {
    try {void chrome.tabs.update(tabId,{autoDiscardable:true})?.catch?.(()=>{});} catch {}
  }
}
const DAILY_WAKE_TIMEOUT_MS=8000;
const DAILY_GENTLE_WAKE_POLL_MS=2000;
async function wakeSleepingDailyTab(id,initialTab=null) {
  let tab=initialTab || await chrome.tabs.get(id).catch(()=>null);
  if (!tab) throw Error('原标签页已关闭');
  // Wave 3: Only discarded tabs have no live DOM and require chrome.tabs.reload(id).
  // Frozen / throttled tabs (e.g. Edge Sleeping Tabs with discarded!==true) are woken gently
  // via autoDiscardable:false + live script probe so unsaved form state is never destroyed.
  if (tab.discarded!==true) {
    if (typeof chrome.tabs?.update==='function') {
      try {await chrome.tabs.update(id,{autoDiscardable:false});} catch {}
    }
    const gentleUntil=Date.now()+DAILY_GENTLE_WAKE_POLL_MS;
    while (true) {
      if (typeof chrome.scripting?.executeScript==='function') {
        const probe=await workDocument(id).catch(()=>null);
        const fresh=await chrome.tabs.get(id).catch(()=>tab);
        if (!fresh) throw Error('原标签页已关闭');
        tab=fresh;
        if (tab.discarded===true) break;
        if (probe?.documentId) {
          dailyWokenTabs.set(id,Date.now());
          return tab;
        }
      } else {
        const fresh=await chrome.tabs.get(id).catch(()=>tab);
        if (!fresh) throw Error('原标签页已关闭');
        tab=fresh;
        if (tab.discarded===true) break;
        if (!tab.frozen) {
          dailyWokenTabs.set(id,Date.now());
          return tab;
        }
      }
      if (Date.now()>=gentleUntil) break;
      await new Promise(r=>{const t=setTimeout(r,120);t?.unref?.();});
    }
    if (tab.discarded!==true) {
      throw Error('原标签页处于冻结/休眠状态暂未响应，已避免强制刷新以保护表单状态，请轻点激活该标签页后按原 tab_id 重试');
    }
  }
  // Tab is genuinely discarded (no live document exists): reload wakes it in place (same tab_id).
  if (typeof chrome.tabs?.reload!=='function') throw Error('原标签页已休眠，需唤醒原页再按原 tab_id 读取');
  try {await chrome.tabs.reload(id);}
  catch (error) {throw Error('原标签页已休眠且无法自动唤醒：'+String(error?.message || error).slice(0,120));}
  const until=Date.now()+DAILY_WAKE_TIMEOUT_MS;
  tab=null;
  while (Date.now()<until) {
    tab=await chrome.tabs.get(id).catch(()=>null);
    if (!tab) throw Error('原标签页已关闭');
    if (!tab.discarded && !tab.frozen && tab.status!=='loading') break;
    await new Promise(r=>setTimeout(r,100));
  }
  if (!tab || tab.discarded || tab.frozen) throw Error('原标签页唤醒超时，请稍后按原 tab_id 重试');
  dailyWokenTabs.set(id,Date.now());
  return tab;
}
const dailyWokenTabs=new Map();
const dailyKernelDocs=new Map();
async function ensureDailyKernel(tabId,frameOrDoc) {
  const doc=typeof frameOrDoc==='string' ? frameOrDoc : frameOrDoc?.doc;
  if (!Number.isInteger(tabId) || typeof doc!=='string' || !doc.startsWith('dom:') || typeof chrome.scripting?.executeScript!=='function') return false;
  let docs=dailyKernelDocs.get(tabId);
  if (docs?.has(doc)) return true;
  try {
    await chrome.scripting.executeScript({target:{tabId,documentIds:[doc.slice(4)]},files:['browser-dom-kernel.js']});
  } catch {return false;}
  if (!docs) dailyKernelDocs.set(tabId,docs=new Set());
  if (docs.size>=16) docs.delete(docs.values().next().value);
  docs.add(doc);
  return true;
}
async function runWithDailyDialogBridge(tabId,doc,policy,sinks,fn) {
  const K=globalThis.GeminiOfficeDomKernel;
  if (!K?.installDialogBridge || typeof doc!=='string' || !doc.startsWith('dom:') || typeof chrome.scripting?.executeScript!=='function') return fn();
  const token=(globalThis.crypto?.randomUUID?.() || (Date.now().toString(36)+Math.random().toString(36).slice(2)));
  const target={tabId,documentIds:[doc.slice(4)]};
  let installed=false;
  try {
    // MAIN world: page alert/confirm/prompt are replaced only for this step and restored in finally (plus TTL self-restore).
    const [reply]=await chrome.scripting.executeScript({target,world:'MAIN',func:K.installDialogBridge,
      args:[token,{dialog_action:policy?.action==='accept'?'accept':'dismiss',prompt_text:typeof policy?.prompt_text==='string'?policy.prompt_text:null,ttl_ms:20000}]});
    installed=reply?.result?.installed===true;
  } catch {}
  try {return await fn();}
  finally {
    if (installed) {
      try {
        const [reply]=await chrome.scripting.executeScript({target,world:'MAIN',func:K.uninstallDialogBridge,args:[token]});
        for (const ev of reply?.result?.events || []) {
          const row={...ev,via:'main_world_bridge'};
          sinks?.step?.push(row);
          sinks?.batch?.push(row);
        }
      } catch {}
    }
  }
}
async function markedTab(id,opts={}) {
  if (!Number.isInteger(id)) throw Error('请传工作页 tab_id');
  let tab=await chrome.tabs.get(id);
  const key=workKey(id);
  if (tab.incognito || !tab.url) throw Error('请选择已打开的工作页');
  const origin=(await authorizedWorkUrl(tab.url)).origin;
  if (tab.discarded || tab.frozen) {
    if (opts.wake===false) throw Error('原标签页已休眠，需唤醒原页再按原 tab_id 读取');
    tab=await wakeSleepingDailyTab(id,tab);
    if (!tab.url || (await authorizedWorkUrl(tab.url)).origin!==origin) throw Error('原标签页唤醒后地址已变化，请重新列出标签页');
  }
  const lease=namedBusinessReads.get(id);
  if(lease?.count && lease.url===tab.url && (await workDocument(id))?.documentId===lease.documentId) {protectDailyTab(id);return tab;}
  if ((await chrome.storage.session.get(key))[key]===origin) {protectDailyTab(id);return tab;}
  const anchor=(await chrome.storage.local.get(key))[key];
  if (anchor?.origin===origin && anchor.documentId) {
    const current=await workDocument(id);
    if (current?.origin===origin && current.documentId===anchor.documentId) {
      await chrome.storage.session.set({[key]:origin});protectDailyTab(id);return tab;
    }
  }
  // Auto-attach any non-incognito, non-Gemini, non-blocklisted tab returned by tabs (eliminates manual attach & redirect loops).
  if (opts.autoAttach!==false) {
    await chrome.storage.session.set({[key]:origin});
    await rememberWorkDocument(id).catch(()=>{});
    protectDailyTab(id);
    return tab;
  }
  throw Error('原标签页的地址或文档已变化，请重新列出标签页，并按原 tab_id 读取当前页面');
}
async function browserPolicy(write) {
  if (!write) return null;
  const status=await getDesktopStatus();
  if (!status?.ok) throw Error('当前电脑权限为只读');
  if (status.desktop_stopped) throw Error('桌面操作已由组合键停止，可在办公面板恢复');
  if (normalizeAccessMode(status.access_mode)==='readonly') throw Error('当前电脑权限为只读');
  return status;
}
chrome.tabs.onCreated?.addListener(tab=>{
  if (Number.isInteger(tab.openerTabId) && !tab.incognito) {
    const tracker=dailyActTabTrackers.get(tab.openerTabId);
    if (tracker) {
      tracker.add(tab.id);
      notifyDailyActTabWaiters(tracker,tab.id);
    }
  }
});
chrome.tabs.onRemoved?.addListener(id=>{
  releaseDailyTabProtection(id,false);
  releaseDailyTabLease(id);
  dailyLastSnapshots.delete(id);
  dailyActTabTrackers.delete(id);
  dailyFrameAliases.delete(id);
  dailyKernelDocs.delete(id);
  dailyWokenTabs.delete(id);
  clearDiagnostic(id);const key=workKey(id);
  void Promise.all([chrome.storage.session.remove([key,dailyTargetKey(id),'office-daily-downloads:'+id]),chrome.storage.local.remove(key)]).catch(()=>{});
});
chrome.tabs.onUpdated?.addListener((id,change)=>{
  if (change.url) dailyFrameAliases.delete(id);
  if (change.status==='complete') void rememberWorkDocument(id).catch(()=>{});
});
async function digestTask(value,stable=false) {
  const sortKeys=(_,item)=>item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item;
  const bytes=new TextEncoder().encode(JSON.stringify(value,stable?sortKeys:undefined));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
}
const DAILY_VALID_STEP_ACTIONS=['click','fill','select','wait','wait_download','wait_response','read','extract','upload','upload_files','scroll','scroll_until','hover','press_key','drag','back','forward','reload'];
const DAILY_DIALOG_BRIDGE_ACTIONS=new Set(['click','press_key','select','fill','drag']);
function normalizeDailyStep(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return raw;
  const out={...raw};
  if (out.document_id!=null) out.frame=out.document_id;
  if (out.ref===undefined) {
    const refAlias=raw.target ?? raw.element ?? raw.control_ref;
    if (typeof refAlias==='string') out.ref=refAlias;
  }
  const rawAct=typeof (raw.action ?? raw.type ?? raw.op)==='string'
    ? String(raw.action ?? raw.type ?? raw.op).trim().toLowerCase() : '';
  let action=rawAct;
  if (['key','keypress','hotkey'].includes(rawAct) || (rawAct==='press' && (typeof raw.key==='string' || typeof raw.value==='string'))) {
    action='press_key';
  } else if (['tap','click_link','click_button','open_link','press'].includes(rawAct)) {
    action='click';
  } else if (['type','input','set_value','enter_text'].includes(rawAct)) {
    action='fill';
  } else if (['read_text','get_text'].includes(rawAct)) {
    action='read';
  } else if (['await_response','wait_for_response'].includes(rawAct)) {
    action='wait_response';
  } else if (rawAct==='go_back') {
    action='back';
  } else if (rawAct==='go_forward') {
    action='forward';
  } else if (rawAct==='refresh') {
    action='reload';
  } else if (!action) {
    if (typeof raw.click==='string') {action='click';out.ref??=raw.click;}
    else if (typeof raw.fill==='string') {action='fill';out.ref??=raw.fill;}
  }
  if (action==='fill' && out.value===undefined && typeof raw.text==='string') out.value=raw.text;
  if (action==='press_key' && out.value===undefined && typeof raw.key==='string') out.value=raw.key;
  if ((action==='scroll' || action==='scroll_until') && out.value===undefined && typeof raw.direction==='string') out.value=raw.direction;
  if (action==='select' && out.value===undefined && typeof raw.option==='string') out.value=raw.option;
  if ((action==='upload' || action==='upload_files') && out.path===undefined && typeof raw.file_path==='string') out.path=raw.file_path;
  if ((action==='upload' || action==='upload_files') && out.paths===undefined) {
    const arr=Array.isArray(raw.files)?raw.files:(Array.isArray(raw.upload_files)?raw.upload_files:null);
    if (arr) out.paths=arr;
  }
  if (action==='click' && out.click_count===undefined && Number.isInteger(raw.clicks)) out.click_count=raw.clicks;
  if (action==='drag' && out.point_1000===undefined && Array.isArray(raw.from_point_1000)) out.point_1000=raw.from_point_1000;
  out.action=action;
  return out;
}
function isOptionalRecoverableError(err) {
  if (!err) return false;
  if (err.credentialCheckFailed || err.needsUserLogin || err.review) return false;
  const msg=String(err.message || err);
  if (/credential_protected|credential_surface_unverified|needs_user_login|needs_confirmation|needs_financial_confirmation|needs_destructive_confirmation|site_disabled|protected_page|origin_unapproved|host_permission_missing|已停止|已取消|只读|权限|AbortError/i.test(msg)) {
    return false;
  }
  return /target_not_found|view_expired|view_changed|expectation_timeout|scroll_until_not_found|response_timeout|元素已更换|未找到|超时|不可编辑|不可操作|不可用|没有可点击|不在当前视口|不存在|已停用|已变化|未满足预期/i.test(msg);
}
function parseDailyResponseSpec(step) {
  const urlContains=typeof (step.url_contains ?? step.url ?? step.match ?? step.value)==='string'
    ? String(step.url_contains ?? step.url ?? step.match ?? step.value).trim() : '';
  const urlRegexRaw=typeof (step.url_regex ?? step.url_pattern)==='string'
    ? String(step.url_regex ?? step.url_pattern).trim() : '';
  if (!urlContains && !urlRegexRaw) throw Error('wait_response 需要 url / url_contains 或 url_regex');
  if (urlRegexRaw.length>240) throw Error('url_regex 长度不能超过 240 字');
  let rx=null;
  if (urlRegexRaw) {
    try {rx=new RegExp(urlRegexRaw,'i');}
    catch(e) {throw Error('url_regex 正则无效：'+String(e?.message || e));}
  }
  let statuses=null,statusRange=null;
  const rawSt=step.status ?? step.status_code ?? step.expected_status;
  if (rawSt!==undefined && rawSt!==null) {
    if (typeof rawSt==='number' && Number.isInteger(rawSt)) statuses=[rawSt];
    else if (Array.isArray(rawSt)) statuses=rawSt.map(Number).filter(Number.isInteger);
    else if (typeof rawSt==='string') {
      const mxx=/^([1-5])xx$/i.exec(rawSt.trim());
      const mrange=/^(\d{3})\s*-\s*(\d{3})$/.exec(rawSt.trim());
      if (mxx) statusRange=[Number(mxx[1])*100,Number(mxx[1])*100+99];
      else if (mrange) statusRange=[Number(mrange[1]),Number(mrange[2])];
      else if (/^\d{3}$/.test(rawSt.trim())) statuses=[Number(rawSt.trim())];
      else throw Error('wait_response status 格式无效');
    }
  }
  const method=typeof step.method==='string' && step.method.trim() ? step.method.trim().toUpperCase() : null;
  const timeoutMs=Math.min(Math.max(100,Number(step.timeout_ms) || 5000),15000);
  const matches=rec=>{
    if (!rec || typeof rec.url!=='string') return false;
    let safeStr=rec.url;
    try {const u=new URL(rec.url);safeStr=u.origin+u.pathname;} catch {}
    if (urlContains && !rec.url.includes(urlContains) && !safeStr.includes(urlContains)) return false;
    if (rx && !rx.test(rec.url) && !rx.test(safeStr)) return false;
    if (method && rec.method && rec.method.toUpperCase()!==method) return false;
    if (statuses && statuses.length && !statuses.includes(rec.status)) return false;
    if (statusRange && (rec.status<statusRange[0] || rec.status>statusRange[1])) return false;
    return true;
  };
  const sanitize=rec=>{
    let safeUrl=rec.url;
    try {const u=new URL(rec.url);safeUrl=u.origin+u.pathname;} catch {safeUrl=String(rec.url).slice(0,200);}
    return {matched:true,url:safeUrl,status:rec.status,...(rec.method?{method:rec.method}:{})};
  };
  return {urlContains,urlRegexRaw,statuses,statusRange,method,timeoutMs,matches,sanitize};
}
function dailyControlSig(c) {
  const {ref:_r,...rest}=c || {};
  return JSON.stringify(rest);
}
function collectDailyFrameAux(snap) {
  const flatControls=[],texts=[],dialogs=[],tables=[],statusMessages=[];
  for (const f of snap.frames || []) {
    const ft=f.main_text || f.text || '';
    if (ft) texts.push(ft);
    for (const c of f.controls || []) flatControls.push({...c,_frame:f.document_id});
    for (const d of f.dialogs || []) dialogs.push(d);
    for (const t of f.tables || []) tables.push(t);
    for (const s of f.status_messages || []) statusMessages.push(s);
  }
  const combinedText=texts.length ? texts.join('\n') : String(snap.main_text || '');
  return {
    flatControls,
    combinedText,
    dialogs,
    tables,
    statusMessages,
    dialogsSig:JSON.stringify(dialogs),
    tablesSig:JSON.stringify(tables),
    statusSig:JSON.stringify(statusMessages)
  };
}
function computeDailySnapshotDelta(tabId,tabUrl,scopeKey,snap,delta=true) {
  const aux=collectDailyFrameAux(snap);
  const {flatControls,combinedText,dialogs,tables,statusMessages,dialogsSig,tablesSig,statusSig}=aux;
  let baselines=dailyLastSnapshots.get(tabId);
  if (!baselines) dailyLastSnapshots.set(tabId,baselines=new Map());
  const prev=baselines.get(scopeKey);
  const documents=JSON.stringify([snap.skipped_frames,(snap.frames||[]).map(f=>[f.document_id,f.url,f.next_offset??f.next_text_offset,f.control_offset,f.next_control_offset,f.table_offset,f.next_table_offset,f.has_more,f.truncated])]);
  baselines.delete(scopeKey);
  const controlPages=new Map(snap.frames.filter(f=>f.control_revision).map(f=>[f.document_id,
    {revision:f.control_revision,controls:f.controls}]));
  baselines.set(scopeKey,{url:tabUrl,ts:Date.now(),documents,controlPages,controls:flatControls,text:combinedText,dialogsSig,tablesSig,statusSig});
  if (baselines.size>16) baselines.delete(baselines.keys().next().value);
  if (!delta) return snap;
  if (!prev || prev.url!==tabUrl || prev.documents!==documents || prev.text!==combinedText && (combinedText.length>3200 || snap.frames.length>1)) {
    return {...snap,controls_unchanged:false,diff_mode:'full'};
  }
  const prevByRef=new Map(prev.controls.map(c=>[c.ref,c]));
  const currByRef=new Map(flatControls.map(c=>[c.ref,c]));
  const added=[],changed=[],removed=[];
  let unchangedCount=0;
  for (const c of flatControls) {
    const old=prevByRef.get(c.ref);
    if (!old) {
      const {_frame:_f,...cleanC}=c;
      added.push(cleanC);
    } else if (dailyControlSig(old)!==dailyControlSig(c)) {
      const {_frame:_f,...cleanC}=c;
      changed.push(cleanC);
    } else {
      unchangedCount++;
    }
  }
  for (const old of prev.controls) {
    if (!currByRef.has(old.ref)) removed.push(old.ref);
  }
  const textUnchanged=prev.text===combinedText;
  // P1-43: Preserve dialogs / tables / status_messages deltas even when controls are unchanged!
  const dialogsChanged=prev.dialogsSig!==dialogsSig;
  const tablesChanged=prev.tablesSig!==tablesSig;
  const statusChanged=prev.statusSig!==statusSig;
  const auxDelta={
    ...(snap.frames?.some(f=>f.next_control_offset!=null || f.next_table_offset!=null || f.next_offset!=null || f.has_more===true)?{pages:snap.frames.map(f=>({document_id:f.document_id,control_count:f.control_count,next_control_offset:f.next_control_offset,table_count:f.table_count,next_table_offset:f.next_table_offset,next_offset:f.next_offset,has_more:f.has_more===true})),has_more:snap.frames.some(f=>f.has_more===true || f.next_control_offset!=null || f.next_table_offset!=null || f.next_offset!=null)}:{}),
    ...(dialogsChanged?{dialogs}:{}),
    ...(tablesChanged?{tables}:{}),
    ...(statusChanged?{status_messages:statusMessages}:{})
  };
  if (!added.length && !changed.length && !removed.length) {
    return {
      ok:true,surface:'daily',tab_id:tabId,controls_unchanged:true,
      control_count:flatControls.length,diff_mode:'delta',
      ...(textUnchanged?{main_text_unchanged:true}:{main_text:combinedText.slice(0,3200)}),
      ...auxDelta,
      skipped_frames:snap.skipped_frames
    };
  }
  if (added.length+changed.length<=Math.max(40,Math.floor(flatControls.length*0.6))) {
    return {
      ok:true,surface:'daily',tab_id:tabId,controls_unchanged:false,
      diff_mode:'delta',control_count:flatControls.length,unchanged_count:unchangedCount,
      added_controls:added,changed_controls:changed,removed_refs:removed,
      ...(textUnchanged?{main_text_unchanged:true}:{main_text:combinedText.slice(0,3200)}),
      ...auxDelta,
      skipped_frames:snap.skipped_frames
    };
  }
  return {...snap,controls_unchanged:false,diff_mode:'full',...(textUnchanged?{main_text_unchanged:true}:{})};
}
function frameAliasFor(tabId,doc) {
  const map=dailyFrameAliases.get(tabId);
  if (map && doc) {
    for (const [alias,mappedDoc] of map) {
      if (mappedDoc===doc) return alias;
    }
  }
  return doc || '';
}
async function resolveDailyRef(tabId,rawRef,knownFrames=null) {
  const str=String(rawRef || '').trim();
  if (!str) return {doc:'',ref:'',frame:null};
  const slash=str.indexOf('/');
  if (slash<0) return {doc:'',ref:str,frame:null};
  const prefix=str.slice(0,slash);
  const localRef=str.slice(slash+1);
  if (prefix.startsWith('dom:')) {
    const matched=knownFrames?.accepted?.find(f=>f.doc===prefix) || null;
    return {doc:prefix,ref:localRef,frame:matched};
  }
  const aliasMatch=/^f(\d+)$/i.exec(prefix);
  if (aliasMatch) {
    const aliasKey='f'+aliasMatch[1];
    const cachedDoc=dailyFrameAliases.get(tabId)?.get(aliasKey);
    if (cachedDoc) {
      const matched=knownFrames?.accepted?.find(f=>f.doc===cachedDoc) || null;
      return {doc:cachedDoc,ref:localRef,frame:matched};
    }
    if (typeof resolveDailyContentFrame==='function') {
      const frame=await resolveDailyContentFrame({id:tabId},aliasKey,knownFrames);
      return {doc:frame.doc,ref:localRef,frame};
    }
  }
  return {doc:prefix,ref:localRef,frame:null};
}
function dailyTargetIdentity(tab,frame,ref) {
  const prefix=frame?.doc ? frameAliasFor(tab?.id,frame.doc) : '';
  return {surface:'daily',tab_id:tab.id,window_id:tab.windowId,frame_id:frame?.id,document_id:frame?.doc,
    ...(ref?{ref:prefix?prefix+'/'+ref:ref}:{}),observation_version:frame?.doc};
}
async function dailyDirectChoices(tab,step,frames) {
  if (step.nth!=null && (!Number.isInteger(step.nth) || step.nth<0)) throw Error('nth 需要从 0 开始的整数');
  const groups=await Promise.all(frames.map(async frame=>({frame,probe:await toolPage(tab.id,frame.doc,{
    action:'target_candidates',selector:step.selector,text:step.text ?? step.text_contains,nth:step.nth
  },frame)})));
  const login=groups.find(g=>g.probe.status==='needs_user_login');
  if (login && (frames.length===1 || login.frame.id===0)) return {login:login.frame.doc};
  const found=groups.filter(g=>g.probe.count>0);
  if (!found.length) throw Error('target_not_found：未找到匹配的可见目标元素');
  const best=Math.min(...found.map(g=>g.probe.rank));
  const matches=found.filter(g=>g.probe.rank===best);
  if (matches.length>1 || (matches[0].probe.count>1 && step.nth==null)) {
    const candidates=[];
    for(let i=0;candidates.length<24;i++){
      const available=matches.filter(g=>g.probe.choices[i]);
      if(!available.length)break;
      for(const {frame,probe} of available){
        const choice=probe.choices[i];
        candidates.push({...choice,...dailyTargetIdentity(tab,frame,choice.ref),frame_name:frame.name,title:probe.title,origin:frame.origin});
        if(candidates.length===24)break;
      }
    }
    return {candidates,candidate_count:matches.reduce((n,g)=>n+g.probe.count,0)};
  }
  const {frame,probe}=matches[0],choice=probe.choices.find(c=>c.nth===(step.nth ?? 0));
  if (!choice) throw Error('target_not_found：指定文档内没有该序号的可见目标');
  return {frame,ref:choice.ref};
}
async function runDailyExpectation(tabId,condition,guard,subject=null,probeOnly=false) {
  if (!condition || typeof condition!=='object') throw Error('网页核验条件无效');
  const rawRef=String(condition.ref || '');
  const resolvedRef=await resolveDailyRef(tabId,rawRef);
  const doc=resolvedRef.doc;
  const localRef=resolvedRef.ref;
  const hasExtended=condition.not_exists!==undefined || condition.not_text!==undefined ||
    condition.url_contains!==undefined || condition.title_contains!==undefined ||
    condition.selector!==undefined || condition.url!==undefined || !condition.ref;
  if (!probeOnly && !hasExtended && typeof dailyExpectation==='function') {
    if (condition.frame==null && condition.document_id==null) {
      const normalizedCond=doc && localRef ? {...condition,ref:doc+'/'+localRef} : condition;
      return dailyExpectation(tabId,normalizedCond,guard);
    }
  }
  const timeout=condition.timeout_ms??3500;
  if (!Number.isInteger(timeout) || timeout<100 || timeout>6500) throw Error('网页核验等待范围无效');
  let targetDoc=doc || (condition.selector?subject?.doc:null);
  let knownFrame=resolvedRef.frame || (subject?.doc===targetDoc?subject:null);
  if (condition.frame!=null || condition.document_id!=null) {
    knownFrame=await resolveDailyContentFrame({id:tabId},condition.document_id ?? condition.frame);
    if(doc && knownFrame.doc!==doc) throw Error('frame_changed：结果引用与指定文档不一致');
    targetDoc=knownFrame.doc;
  }
  const checkCond={...condition,...(localRef?{ref:localRef}:{})};
  const until=Date.now()+timeout;
  do {
    await guard();
    const res=await toolPage(tabId,targetDoc,{action:'check_expect',expect:checkCond},knownFrame);
    if (res?.status==='needs_user_login') return res;
    if (res?.matched) return {...(res.evidence || {ok:true}),...(targetDoc?{document_id:targetDoc}:{})};
    if (probeOnly) return null;
    await new Promise(r=>setTimeout(r,80));
  } while (Date.now()<until);
  throw Error('expectation_timeout：原操作的结果尚未满足预期条件');
}
async function encodeDailyScreenshotWebp(dataUrl,{cropPx=null,maxEdge=1280,quality=0.70,maxBytes=800000}={}) {
  if (typeof fetch!=='function' || typeof createImageBitmap!=='function' || typeof OffscreenCanvas!=='function') return null;
  let bmp=null;
  try {
    const blob=await (await fetch(dataUrl)).blob();
    bmp=await createImageBitmap(blob);
    const sx=cropPx ? Math.max(0,Math.min(bmp.width-1,Math.round(cropPx.x))) : 0;
    const sy=cropPx ? Math.max(0,Math.min(bmp.height-1,Math.round(cropPx.y))) : 0;
    const sw=cropPx ? Math.max(1,Math.min(bmp.width-sx,Math.round(cropPx.width))) : bmp.width;
    const sh=cropPx ? Math.max(1,Math.min(bmp.height-sy,Math.round(cropPx.height))) : bmp.height;
    const edgeCap=cropPx ? Math.max(maxEdge,1440) : maxEdge;
    const baseScale=Math.min(1,edgeCap/Math.max(sw,sh));
    const tiers=[[quality,1],[0.55,1],[0.45,0.75],[0.38,0.5]];
    for (const [q,factor] of tiers) {
      const w=Math.max(1,Math.round(sw*baseScale*factor));
      const h=Math.max(1,Math.round(sh*baseScale*factor));
      const canvas=new OffscreenCanvas(w,h);
      const ctx=canvas.getContext('2d');
      ctx.drawImage(bmp,sx,sy,sw,sh,0,0,w,h);
      let outBlob=await canvas.convertToBlob({type:'image/webp',quality:q}).catch(()=>null);
      if (!outBlob || (outBlob.type && !outBlob.type.includes('webp'))) {
        outBlob=await canvas.convertToBlob({type:'image/jpeg',quality:Math.min(0.82,q+0.08)}).catch(()=>null);
      }
      if (!outBlob) continue;
      const buf=new Uint8Array(await outBlob.arrayBuffer());
      const b64=bytesToBase64(buf);
      if (b64.length<=maxBytes) return {mimeType:outBlob.type || 'image/webp',data:b64,width:w,height:h};
    }
    return null;
  } catch {
    return null;
  } finally {
    bmp?.close?.();
  }
}
async function runDailyMainRichFill(tabId,doc,token,value,append=false) {
  const K=globalThis.GeminiOfficeDomKernel;
  if (!K?.setRichTextByMarker || typeof doc!=='string' || !doc.startsWith('dom:') || typeof chrome.scripting?.executeScript!=='function') {
    return {ok:false,fallback_isolated:true,error:'main_bridge_unavailable'};
  }
  const target={tabId,documentIds:[doc.slice(4)]};
  try {
    const [reply]=await chrome.scripting.executeScript({
      target,
      world:'MAIN',
      func:K.setRichTextByMarker,
      args:[token,{value:String(value??''),append:append===true}]
    });
    const res=reply?.result;
    if (!res || typeof res!=='object' || typeof res.ok!=='boolean') {
      return {ok:false,fallback_isolated:true,error:'main_bridge_empty_reply'};
    }
    return res;
  } catch (err) {
    return {ok:false,fallback_isolated:true,error:String(err?.message || err)};
  } finally {
    await toolPage(tabId,doc,{action:'clear_rich_target',token}).catch(()=>{});
  }
}
async function cropImageDataUrl(dataUrl,cropRect,maxBytes=800000) {
  const res=await encodeDailyScreenshotWebp(dataUrl,{cropPx:cropRect,maxEdge:1440,quality:0.80,maxBytes});
  return res ? {mimeType:res.mimeType,data:res.data} : null;
}
async function tryCaptureDailyVisibleScreenshot(tab,task) {
  if (typeof chrome.tabs?.captureVisibleTab!=='function' || !tab.active || task.full_page===true) return null;
  let switched=false;
  const onActivate=info=>{if(info.windowId===tab.windowId) switched=true;};
  const onUpdate=(id,change)=>{if(id===tab.id&&(change.url||change.status==='loading')) switched=true;};
  const onDetach=id=>{if(id===tab.id) switched=true;};
  const events=[[chrome.tabs.onActivated,onActivate],[chrome.tabs.onUpdated,onUpdate],[chrome.tabs.onDetached,onDetach]];
  const selected=async()=>{
    if ((task.visual_marks || task.annotate) &&
        (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0]?.id!==tab.id) return false;
    const current=await chrome.tabs.get(tab.id);
    return !switched && current.active && current.windowId===tab.windowId && current.url===tab.url;
  };
  try {
    for(const [event,fn] of events) event?.addListener(fn);
    if (!await selected()) return null;
    return await captureCheckedVisibleTab(tab,task,selected);
  } finally {
    for(const [event,fn] of events) event?.removeListener?.(fn);
  }
}
async function captureCheckedVisibleTab(tab,task,selected) {
  const wantsSom=task.visual_marks===true || task.annotate===true;
  const {accepted,skipped}=await contentFrames(tab.id,wantsSom);
  if (wantsSom && accepted?.[0]?.url!==tab.url) return null;
  if (!Array.isArray(accepted) || !accepted.length) {
    const err=Error('credential_surface_unverified：未找到可验证的页面文档，已拒绝明文截屏');
    err.credentialCheckFailed=true;
    throw err;
  }
  const credentialFrames=[];
  for (const frame of accepted) {
    const docId=frame.doc.slice(4);
    const target={tabId:tab.id,documentIds:[docId]};
    let injected,surfArr;
    try {
      injected=await chrome.scripting.executeScript({target,files:['work-origin.js']});
      if (!Array.isArray(injected) || !injected.length || (injected[0]?.documentId && injected[0].documentId!==docId)) {
        throw Error('work-origin.js 未在目标文档注入成功');
      }
      surfArr=await chrome.scripting.executeScript({
        target,
        func:()=>{
          if (typeof globalThis.geminiOfficeCredentialSurface!=='function') return null;
          const res=globalThis.geminiOfficeCredentialSurface();
          if (!res || typeof res!=='object' || typeof res.credentialFields!=='boolean' || typeof res.protectedForm!=='boolean') return null;
          return {credentialFields:res.credentialFields,protectedForm:res.protectedForm};
        }
      });
    } catch (cause) {
      const err=Error('credential_surface_unverified：无法验证页面凭据状态，已拒绝明文截屏：'+String(cause?.message || cause));
      err.credentialCheckFailed=true;
      throw err;
    }
    const surf=Array.isArray(surfArr)?surfArr[0]:null;
    if (!surf || (surf.documentId && surf.documentId!==docId) || !surf.result ||
        typeof surf.result.protectedForm!=='boolean' || typeof surf.result.credentialFields!=='boolean') {
      const err=Error('credential_surface_unverified：凭据面检测返回为空或格式无效，已拒绝明文截屏');
      err.credentialCheckFailed=true;
      throw err;
    }
    if (surf.result.protectedForm) return {loginReview:true,doc:frame.doc};
    if (surf.result.credentialFields) credentialFrames.push(frame);
  }
  const hasSkippedFrames=skipped>0;
  const needsPrivacyMask=hasSkippedFrames || credentialFrames.length>0;
  const hasCrop=Boolean(task.clip || task.region_1000 || task.selector);
  let cropPx=null;
  if (hasCrop) {
    const [metrics]=await chrome.scripting.executeScript({
      target:{tabId:tab.id,frameIds:[0]},
      func:()=>({w:innerWidth,h:innerHeight,dpr:devicePixelRatio||1})
    }).catch(()=>[]);
    const vp=metrics?.result || {w:1280,h:800,dpr:1};
    const dpr=vp.dpr || 1;
    if (task.selector) {
      const box=await toolPage(tab.id,accepted[0]?.doc || null,{action:'element_box',selector:task.selector},accepted[0] || null);
      if (box?.status==='needs_user_login') return {loginReview:true,doc:accepted[0]?.doc};
      cropPx={x:box.x*dpr,y:box.y*dpr,width:box.width*dpr,height:box.height*dpr};
    } else if (Array.isArray(task.region_1000) && task.region_1000.length===4) {
      const [x1,y1,x2,y2]=task.region_1000.map(Number);
      if (![x1,y1,x2,y2].every(Number.isFinite) || x1<0 || y1<0 || x2>1000 || y2>1000 || x2<=x1 || y2<=y1)
        throw Error('region_1000 需为合法的 [x1,y1,x2,y2] (0–1000)');
      cropPx={x:(x1/1000)*vp.w*dpr,y:(y1/1000)*vp.h*dpr,width:((x2-x1)/1000)*vp.w*dpr,height:((y2-y1)/1000)*vp.h*dpr};
    } else if (task.clip && typeof task.clip==='object') {
      const {x,y,width,height}=task.clip;
      if (![x,y,width,height].every(v=>Number.isFinite(Number(v))) || Number(width)<=0 || Number(height)<=0)
        throw Error('clip 需包含正数 width/height 及有效 x/y');
      cropPx={x:Number(x)*dpr,y:Number(y)*dpr,width:Number(width)*dpr,height:Number(height)*dpr};
    }
  }
  if (!await selected()) return null;
  // Wave 2: Elastic local privacy masking (password/OTP boxes + cross-origin iframe bounds) replaces
  // whole-page refusal, with cryptographic nonce verification (Fail-Closed if unverified) and 100% try/finally cleanup!
  const K=globalThis.GeminiOfficeDomKernel;
  const somFrame=accepted.find(f=>f.id===0) || accepted[0];
  let somMarks=null,somAttempted=false;
  const maskToken=needsPrivacyMask ? (globalThis.crypto?.randomUUID?.() || ('pm-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2))) : '';
  const maskedDocIds=[];
  let privacyMasked=false;
  try {
    if (needsPrivacyMask) {
      if (!K?.applyPrivacyMask || !K?.removePrivacyMask) return null;
      const targetMaskFrames=new Map();
      if (hasSkippedFrames && somFrame) targetMaskFrames.set(somFrame.doc,somFrame);
      for (const cf of credentialFrames) targetMaskFrames.set(cf.doc,cf);
      const rp=globalThis.geminiOfficeRiskPolicy || null;
      const acceptedOrigins=wantsSom?[]:[...new Set(accepted.map(f=>f.origin).filter(Boolean))];
      const secretNameSpec=rp?.secretName && typeof rp.secretName.source==='string'
        ? {source:rp.secretName.source,flags:rp.secretName.flags || 'i'} : null;
      for (const frame of targetMaskFrames.values()) {
        const docId=frame.doc.slice(4);
        maskedDocIds.push(docId);
        const [maskReply]=await chrome.scripting.executeScript({
          target:{tabId:tab.id,documentIds:[docId]},
          func:K.applyPrivacyMask,
          args:[maskToken,{
            maskSecrets:true,
            maskCrossOriginIframes:hasSkippedFrames && frame.id===0,
            acceptedOrigins,
            ...(rp?.secretSelector?{secretSelector:rp.secretSelector}:{}),
            ...(secretNameSpec?{secretName:secretNameSpec}:{}),
            auto_remove_ms:8000
          }]
        }).catch(()=>[]);
        const mr=maskReply?.result;
        if (!mr || mr.masked!==true || mr.token!==maskToken) {
          // Fail-closed: NEVER take a plaintext screenshot if local privacy masking was not verifiably applied!
          return null;
        }
      }
      privacyMasked=true;
    }
    if (wantsSom && somFrame && !cropPx) {
      await ensureDailyKernel(tab.id,somFrame);
      somAttempted=true;
      const som=await toolPage(tab.id,somFrame.doc,{action:'som_draw',max_marks:60,auto_remove_ms:8000},somFrame).catch(()=>null);
      if (!som?.injected) return null;
      somMarks=Array.isArray(som.marks)?som.marks:[];
    }
    const withMeta=out=>{
      if (!out) return out;
      return {
        ...out,
        ...(somMarks?{marks:somMarks,marks_drawn:true}:{}),
        ...(privacyMasked?{privacy_masked:true}:{})
      };
    };
    const dataUrl=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'jpeg',quality:78}).catch(()=>null);
    if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
    if (!await selected()) return null;
    const after=await contentFrames(tab.id,wantsSom);
    if(after.skipped>skipped || after.accepted.length!==accepted.length ||
       after.accepted.some(frame=>!accepted.some(f=>f.doc===frame.doc&&f.origin===frame.origin))) return null;
    // Prefer SW OffscreenCanvas WebP (q=0.70, long edge <=1280px); smoothly fall back to JPEG when unavailable.
    const webpEncoded=await encodeDailyScreenshotWebp(dataUrl,{
      cropPx,
      maxEdge:cropPx?1440:1280,
      quality:0.70,
      maxBytes:800000
    });
    if (webpEncoded) {
      return withMeta({
        ok:true,surface:'daily',tab_id:tab.id,origin:new URL(tab.url).origin,via:'captureVisibleTab',
        _image:{mimeType:webpEncoded.mimeType,data:webpEncoded.data}
      });
    }
    if (cropPx) return null;
    const comma=dataUrl.indexOf(',');
    const rawB64=comma>=0?dataUrl.slice(comma+1):'';
    if (rawB64.length<=800000) {
      return withMeta({ok:true,surface:'daily',tab_id:tab.id,origin:new URL(tab.url).origin,via:'captureVisibleTab',_image:{mimeType:'image/jpeg',data:rawB64}});
    }
    return null;
  } finally {
    if (maskedDocIds.length && K?.removePrivacyMask) {
      for (const docId of maskedDocIds) {
        await chrome.scripting.executeScript({
          target:{tabId:tab.id,documentIds:[docId]},
          func:K.removePrivacyMask,
          args:[maskToken]
        }).catch(()=>{});
      }
    }
    if (somAttempted) await toolPage(tab.id,somFrame.doc,{action:'som_clear'},somFrame).catch(()=>{});
  }
}
async function waitTabLoadComplete(tabId,maxMs=1200) {
  const cur=await chrome.tabs.get(tabId).catch(()=>null);
  if (!cur || cur.status!=='loading') return;
  if (!chrome.tabs?.onUpdated?.addListener || !chrome.tabs?.onUpdated?.removeListener) return;
  await new Promise(resolve=>{
    let done=false,timer=null;
    const finish=()=>{
      if (done) return;
      done=true;
      if (timer) clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve();
    };
    const onUpd=(id,change)=>{
      if (id===tabId && change.status==='complete') finish();
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    timer=setTimeout(finish,maxMs);
    chrome.tabs.get(tabId).then(t=>{if (!t || t.status!=='loading') finish();}).catch(finish);
  });
}
// Wave 2 (Slice 2C): in-page run_plan parity on daily tabs. Each plan step is executed as an idempotent, ledgered
// single-step act. Only the effective native policy can substitute a live ordinary-form
// check for an absent pre_submit_check. Neither task fields nor page data grant permission.
function dailyAutoFormPolicy(status) {
  const policy=status?.policy_v2;
  return status?.ok===true && status.desktop_stopped===false && status.policy_corrupt===false &&
    status.access_mode==='autonomous' && policy?.schema_version===2 && policy.mode==='autonomous' &&
    policy.overrides?.require_pre_submit_check===false && status.policy_overrides?.require_pre_submit_check===false;
}
const DAILY_PLAN_OPS=new Set(['assert_context','click','fill','type','focus_and_type','select','press_key','submit','submit_and_verify','hover','scroll','wait','wait_until','read','extract']);
const DAILY_PLAN_ACT_MAP={focus_and_type:'fill',type:'fill',fill:'fill',click:'click',submit:'click',submit_and_verify:'click',
  select:'select',press_key:'press_key',hover:'hover',scroll:'scroll',wait:'wait',wait_until:'wait',read:'read',extract:'extract'};
function dailyPlanIrreversibleHint() {
  return globalThis.geminiOfficeRiskPolicy?.irreversibleSubmitHint ||
    globalThis.GeminiOfficeDomKernel?.DEFAULT_IRREVERSIBLE_SUBMIT_HINT ||
    /(?:确认|立即|最终)提交|提交(?:订单|审批|申请|表单|单据|支付|付款|发布|报销|采购|工单|审核|财务)|确认发送|立即发送|发送(?:消息|邮件|通知|短信|红包|给)?(?=$|[\s!！])|发红包|发布|审批通过|批准|同意并提交|(?:立即|确认|提交|完成|执行)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|永久删除|彻底删除|永久注销|注销(?!登录)|销户|销毁|清空(?:全部|所有|数据)|卸载|格式化|\b(?:place\s+order|submit\s+(?:order|payment|form|approval|request|application)|confirm\s+(?:payment|transfer|order|checkout|submit|send)|pay\s+now|wire\s+transfer|send(?:\s+(?:message|email|mail|now|payment|money|funds))?(?=$|[\s!.,])|publish|approve|permanently\s+delete|close\s+account|revoke|uninstall|factory\s+reset)\b/i;
}
function dailyPlanMatchesHint(texts) {
  const hint=dailyPlanIrreversibleHint();
  const readRe=globalThis.geminiOfficeRiskPolicy?.readDetails;
  const list=texts.filter(t=>typeof t==='string' && t.trim() && !(readRe && readRe.test(t.trim())));
  const K=globalThis.GeminiOfficeDomKernel;
  return K?.matchesIrreversibleSubmit ? K.matchesIrreversibleSubmit(list,hint) : list.some(t=>hint.test(t));
}
function isDailyRecoverablePlanError(err) {
  if (!err || err.review) return false;
  return /target_not_found|target_ambiguous|view_changed|元素已更换|未找到|不可操作|不可编辑|请使用刚读取的元素/i.test(String(err.message || err));
}
function isDailyNavDestroyedError(err) {
  const msg=String(err?.message || err || '');
  return /Execution context was destroyed|工作文档没有返回可验证的回执|工作文档已更换|标签已导航|工作页主文档已更换|Frame.*was removed|No frame with id/i.test(msg);
}
async function probeDailyClickLabel(tab,mainFrame,target) {
  let doc=mainFrame.doc,frame=mainFrame,ref=target.ref;
  if (typeof ref==='string' && ref.includes('/')) {
    const parsed=await resolveDailyRef(tab.id,ref);
    doc=parsed.doc || doc;
    ref=parsed.ref;
    frame=parsed.frame || (doc===mainFrame.doc ? mainFrame : null);
  }
  const item=await toolPage(tab.id,doc,{action:'describe',intent:'click',...(ref?{ref}:{}),...(target.selector?{selector:target.selector}:{})},frame);
  return String(item?.label || '');
}
async function executeDailyRunPlan(task,_opts=null) {
  const inTabQueue=Boolean(_opts && _opts._inTabQueue===true);
  if (!inTabQueue && Number.isInteger(task?.tab_id)) {
    return enqueueDailyTab(task.tab_id,()=>executeDailyRunPlan(task,{...(_opts && typeof _opts==='object'?_opts:{}),_inTabQueue:true}));
  }
  if (!/^[\w-]{1,80}$/.test(task.request_id||'')) throw Error('run_plan 需要稳定的 request_id');
  if (!Array.isArray(task.steps) || !task.steps.length || task.steps.length>24) throw Error('run_plan 需要 1 至 24 个步骤');
  const senderTabId=(_opts && Number.isInteger(_opts.id) && _opts.id>0) ? _opts.id : null;
  const planTask=(senderTabId!=null && task.owner_chat_tab_id==null && task.ownerChatTabId==null)
    ? {...task,owner_chat_tab_id:senderTabId}
    : task;
  const key='office-browser-job:'+dailyRequestKey(task);
  const prevReq=browserQueues.get(key) || Promise.resolve();
  const runPlanJob=prevReq.catch(()=>{}).then(async()=>{
    const legacyKey='office-browser-job:'+task.request_id;
    const records=await chrome.storage.local.get(key===legacyKey?key:[key,legacyKey]);
    const old=records[key];
    if (!old && key!==legacyKey && records[legacyKey]) {
      return {ok:false,status:'needs_review',reason:'旧版同号操作没有对话归属，请先核对原页效果'};
    }
    const {chat_session_id:_dropSess,...payload}=task;
    const signature=await digestTask(payload,true);
    if (old?.signature && old.signature!==signature && (old.signatureVersion===2 || old.signature!==await digestTask(payload))) {
      throw Error('同一 request_id 的内容发生了变化');
    }
    if (old?.done) {
      return {...old.done,recovered:true,replayed_receipt:true};
    }
    if (old?.pending) {
      return {ok:false,status:'needs_review',phase:'needs_review',completed:old.completed || [],
        ...(old.pending_step?{pending_step:old.pending_step,tab_id:task.tab_id}:{}),
        ...(old.dispatched===true?{dispatched:true}:{}),reason:'已发出的动作需先核对页面回执'};
    }
    const policyStatus=await browserPolicy(true);
    const accessMode=normalizeAccessMode(policyStatus?.access_mode);
    const autoFormPolicy=dailyAutoFormPolicy(policyStatus);
    let tab=await markedTab(task.tab_id);
    // B-19: Mandatory exclusive daily target claim BEFORE observeDailyTarget and BEFORE run_plan_batch fast path!
    const stale=await claimDailyTarget(planTask,tab);
    if (stale) return stale;
    const session=dailyTargetSession(planTask,tab);
    let frames=await contentFrames(tab.id);
    let mainFrame=frames.accepted.find(f=>f.id===0) || frames.accepted[0];
    if (!mainFrame) throw Error('工作页主文档不可用');
    const planDocument={doc:mainFrame.doc,url:tab.url};
    await ensureDailyKernel(tab.id,mainFrame);
    await observeDailyTarget(planTask,tab,mainFrame.doc);
    const done=[];
    const planDialogs=[];
    const base={plan_id:task.plan_id || task.request_id,surface:'daily',tab_id:tab.id};
    const saveLedger=async data=>{
      await chrome.storage.local.set({[key]:{signature,signatureVersion:2,completed:done,updatedAt:Date.now(),...data}});
      if (data.done) maybePruneBrowserJobs(key);
    };
    const clearPreActionLock=async()=>{
      if (!old && !done.length) await chrome.storage.local.remove(key).catch(()=>{});
      else await saveLedger({pending:false});
    };
    const finish=async(extra,{persistDone=true}={})=>{
      const out={...base,...extra,completed:done,submitted:done.some(d=>d.submitted===true),...(planDialogs.length?{dialogs:planDialogs}:{})};
      const isPause=Boolean(
        out.status==='needs_user_login' ||
        out.status==='needs_financial_confirmation' ||
        out.status==='needs_destructive_confirmation' ||
        out.status==='needs_confirmation' ||
        out.phase==='needs_confirmation' ||
        out.phase==='needs_review' ||
        out.status==='needs_review'
      );
      if (persistDone && !isPause) {
        await saveLedger({done:out,pending:false});
      } else if (out.phase==='needs_review' || out.status==='needs_review') {
        await saveLedger({pending:true,dispatched:out.dispatched===true,...(out.pending_step?{pending_step:out.pending_step}:{})});
      } else {
        await clearPreActionLock();
      }
      return out;
    };
    const prefix=String(task.request_id).slice(0,56);
    let lastFillTarget=null;
    let lastObservedUrl=tab.url;
    let lastObservedDoc=mainFrame.doc;

    // Cross-navigation auto-refresh: whenever a plan step triggers a URL/document navigation,
    // wait for load completion and refresh observeDailyTarget + mainFrame + kernel automatically
    // (eliminating mid-plan needs_new_observation crashes).
    const refreshDailyPlanFrame=async(forceWait=false)=>{
      const liveTab=await chrome.tabs.get(tab.id).catch(()=>null);
      if (!liveTab) throw Error('原标签页已关闭');
      if (forceWait || liveTab.status==='loading' || liveTab.url!==lastObservedUrl) {
        await waitTabLoadComplete(tab.id,1500);
      }
      tab=await markedTab(tab.id);
      frames=await contentFrames(tab.id);
      const nextMain=frames.accepted.find(f=>f.id===0) || frames.accepted[0];
      if (!nextMain) throw Error('工作页主文档不可用');
      const changed=tab.url!==lastObservedUrl || nextMain.doc!==lastObservedDoc;
      mainFrame=nextMain;
      lastObservedUrl=tab.url;
      lastObservedDoc=mainFrame.doc;
      if (changed) {
        await ensureDailyKernel(tab.id,mainFrame);
        await observeDailyTarget(planTask,tab,mainFrame.doc);
      }
      return changed;
    };

    // Wave 2 Fast Path: pack consecutive same-frame plan steps into 1 in-page batch IPC (instead of N executeDailyTask hops).
    const canBatchInPage=globalThis.GEMINI_CUA_DAILY_BATCH_PLAN!==false &&
      task.steps.every(st=>{
        const op=String(st?.op || st?.action || '').trim().toLowerCase();
        return DAILY_PLAN_OPS.has(op) && st?.frame==null && st?.document_id==null &&
          !(autoFormPolicy && task.pre_submit_check==null && st?.else_branch?.length) &&
          !(typeof st?.ref==='string' && st.ref.includes('/') && !st.ref.startsWith('f0/') && !st.ref.startsWith(mainFrame.doc+'/'));
      });

    let batchStartIdx=0;
    let batchFallbackRequired=false;
    let deferredSubmit=null;
    if (canBatchInPage) {
      const planDialogPolicy=typeof resolveDailyDialogPolicy==='function' ? resolveDailyDialogPolicy(null,task) : null;
      while (batchStartIdx<task.steps.length) {
        if ((await chrome.storage.local.get(key+':cancel'))[key+':cancel']) {
          await clearPreActionLock();
          throw Error('此网页请求已取消');
        }
        const prevUrl=lastObservedUrl,prevDoc=lastObservedDoc;
        let batchRes=null;
        await saveLedger({pending:true,pending_step:{index:batchStartIdx,action:'run_plan'}});
        try {
          batchRes=await runWithDailyDialogBridge(tab.id,mainFrame.doc,planDialogPolicy,{batch:planDialogs},()=>
            toolPage(tab.id,mainFrame.doc,{
              action:'run_plan_batch',
              run_id:task.run_id,
              steps:task.steps,
              start_index:batchStartIdx,
              access_mode:accessMode,
              pre_submit_check:task.pre_submit_check ?? null,
              defer_ordinary_submit:autoFormPolicy,
              allow_main_bridge:Boolean(globalThis.GeminiOfficeDomKernel?.setRichTextByMarker),
              last_fill_target:lastFillTarget
            },mainFrame)
          );
        } catch (batchErr) {
          if(batchErr?.code==='RUN_SOFT_STOPPED')return finish({ok:false,phase:'run_soft_stopped',error_code:batchErr.code,dispatched:batchErr.beforeAction!==true});
          if (isDailyNavDestroyedError(batchErr)) {
            const liveNow=await chrome.tabs.get(tab.id).catch(()=>null);
            const navHappened=Boolean(liveNow && (liveNow.status==='loading' || liveNow.url!==prevUrl));
            if (navHappened || (await workDocument(tab.id).catch(()=>null))?.documentId!==prevDoc.slice(4)) {
              await refreshDailyPlanFrame(true);
              const navStep=task.steps[batchStartIdx] || {};
              const navOp=String(navStep.op || navStep.action || 'click').trim().toLowerCase();
              done.push({index:String(batchStartIdx),op:navOp,status:'verified',navigated:true,url:tab.url});
              batchStartIdx++;
              continue;
            }
          }
          await clearPreActionLock();
          throw batchErr;
        }
        if (!batchRes || batchRes.batch_supported!==true) {
          // Older frame or mock harness without run_plan_batch -> fall back seamlessly to per-step runner.
          await clearPreActionLock();
          batchFallbackRequired=true;
          break;
        }
        if (Array.isArray(batchRes.completed) && batchRes.completed.length) {
          done.push(...batchRes.completed);
        }
        if (batchRes.last_fill_target) lastFillTarget=batchRes.last_fill_target;
        if (autoFormPolicy && batchRes.defer_ordinary_submit===true && batchRes.dispatched===false &&
            Number.isInteger(batchRes.step_index) && batchRes.step_index>=batchStartIdx && batchRes.step_index<task.steps.length) {
          // Only resume the undelivered step. Earlier fills and clicks must never run twice.
          batchStartIdx=batchRes.step_index;
          deferredSubmit=String(batchStartIdx);
          batchFallbackRequired=true;
          break;
        }
        if (batchRes.navigated===true) {
          await refreshDailyPlanFrame(true);
          const nextIdx=Number.isInteger(batchRes.resume_from) ? batchRes.resume_from : Math.max(batchStartIdx+1,done.length);
          batchStartIdx=nextIdx;
          if (batchStartIdx<task.steps.length) continue;
          return finish({ok:true,phase:'completed',batch_executed:true,url:tab.url});
        }
        if (batchRes.ok===true) {
          await refreshDailyPlanFrame(false).catch(()=>{});
          return finish({ok:true,phase:'completed',batch_executed:true,url:tab.url});
        }
        if (batchRes.pause_for_main_rich===true) {
          let richRes=await runDailyMainRichFill(tab.id,mainFrame.doc,batchRes.token,batchRes.value,batchRes.append===true);
          if (!richRes.ok && richRes.fallback_isolated) {
            richRes=await toolPage(tab.id,mainFrame.doc,{
              action:'fill',
              ...(batchRes.target || {}),
              run_id:task.run_id,
              value:String(batchRes.value??''),
              ...(batchRes.append?{append:true}:{}),
              access_mode:accessMode,
              allow_main_bridge:false
            },mainFrame);
            richRes={ok:Boolean(richRes?.field_verified),value:richRes?.value,kind:richRes?.rich_editor,via:richRes?.via || 'isolated'};
          }
          if (!richRes.ok) {
            await clearPreActionLock();
            throw Error(richRes.error==='rich_editor_api_unavailable'
              ? 'rich_editor_api_unavailable：无法替换富文本编辑器内容'
              : 'field_value_unconfirmed：富文本编辑器输入后未读回预期文字');
          }
          if (batchRes.target) lastFillTarget=batchRes.target;
          done.push({
            index:batchRes.step_label || String(batchRes.step_index),
            op:batchRes.op || 'fill',
            status:'verified',
            matched_target_index:batchRes.matched_target_index ?? 0,
            value:String(richRes.value??'').slice(0,480),
            rich_editor:richRes.kind || batchRes.rich_editor,
            via:'main_world:'+(richRes.via || 'api')
          });
          batchStartIdx=(Number(batchRes.step_index) || batchStartIdx)+1;
          await refreshDailyPlanFrame(false).catch(()=>{});
          continue;
        }
        if (batchRes.status==='needs_user_login' || batchRes.paused_for_review===true) {
          const blocked=await globalThis.geminiOfficeReviewGuard?.daily(planTask,batchRes.status==='needs_user_login'?'login':'review',done);
          if(blocked)return finish(blocked);
        }
        if (batchRes.status==='needs_user_login') {
          return finish(await beginDailyReview('login',tab,planTask,{doc:mainFrame.doc}),{persistDone:false});
        }
        if (batchRes.paused_for_review===true) {
          const isFin=batchRes.financial===true || batchRes.risk_kind==='finance' || batchRes.review?.kind==='finance';
          if (isFin) {
            return finish(await beginDailyReview('finance',tab,planTask,{
              doc:mainFrame.doc,
              label:batchRes.label,
              summary:[batchRes.label,batchRes.review?.summary].filter(Boolean).join(' · ')
            }),{persistDone:false});
          }
          return finish({ok:false,phase:'needs_confirmation',status:'needs_confirmation',message:'请在扩展面板确认 '+(batchRes.label || '敏感操作')},{persistDone:false});
        }
        return finish({...batchRes,ok:false,phase:batchRes.phase || batchRes.status || 'aborted'});
      }
      if (!batchFallbackRequired) {
        await refreshDailyPlanFrame(false).catch(()=>{});
        return finish({ok:true,phase:'completed',batch_executed:true,url:tab.url});
      }
    }

    const checkContext=async spec=>{
      const res=await toolPage(tab.id,mainFrame.doc,{action:'plan_check',spec},mainFrame);
      if (res?.status==='needs_user_login') return {login:true};
      return res && typeof res==='object' ? res : {ok:false,failures:['plan_check_unavailable']};
    };
    const runStep=async(planStep,label)=>{
      await refreshDailyPlanFrame(false);
      const op=String(planStep?.op || planStep?.action || '').trim().toLowerCase();
      if (!DAILY_PLAN_OPS.has(op)) throw Error('未知 run_plan 动作：'+op);
      if (op==='assert_context') {
        let ctxRes=await checkContext(planStep);
        if (ctxRes.login) return {stop:await beginDailyReview('login',tab,planTask,{doc:mainFrame.doc,completed:done})};
        if (!ctxRes.ok && Array.isArray(planStep.else_branch) && planStep.else_branch.length) {
          for (const [bi,sub] of planStep.else_branch.entries()) {
            const r=await runStep(sub,label+'.else.'+bi);
            if (r?.stop) return r;
          }
          ctxRes=await checkContext(planStep);
        }
        if (!ctxRes.ok) {
          return {stop:{ok:false,phase:'context_mismatch',reason:'context_mismatch：上下文断言失败 ('+(ctxRes.failures || []).join('; ')+')',
            failures:ctxRes.failures,observed:ctxRes.observed},push:{index:label,op,status:'aborted',dispatched:false,failures:ctxRes.failures}};
        }
        done.push({index:label,op,status:'verified',observed:ctxRes.observed});
        return null;
      }
      const clickish=op==='click' || op==='submit' || op==='submit_and_verify';
      const candidates=Array.isArray(planStep.try_targets) && planStep.try_targets.length ? planStep.try_targets
        : Array.isArray(planStep.submit?.try_targets) && planStep.submit.try_targets.length ? planStep.submit.try_targets
        : [{ref:planStep.ref,selector:planStep.selector,point_1000:planStep.point_1000,key:planStep.key,role:planStep.role,
            name:planStep.name,name_contains:planStep.name_contains,query:planStep.query,
            ...((clickish || op==='hover') ? {text:planStep.text ?? planStep.text_contains} : {})}];
      const deferred=deferredSubmit===label;
      let isSubmit=deferred || op==='submit' || op==='submit_and_verify' || planStep.irreversible===true ||
        (clickish && dailyPlanMatchesHint([planStep.text,planStep.text_contains,planStep.name,planStep.name_contains,planStep.query,planStep.label,
          ...candidates.flatMap(c=>[c?.text,c?.text_contains,c?.name,c?.name_contains,c?.query,c?.label,
            c?.selector && typeof c.selector==='object' ? c.selector.name : null])]));
      const preCheck=planStep.pre_submit_check ?? task.pre_submit_check ?? null;
      const hasPre=Boolean(preCheck && typeof preCheck==='object' && Object.keys(preCheck).length);
      const canAutoCheck=clickish && preCheck===null && autoFormPolicy &&
        planDocument.doc===mainFrame.doc && planDocument.url===tab.url;
      const blockNoPre=()=>({stop:{ok:false,phase:'pre_submit_check_required',
        reason:'pre_submit_check_required：不可逆提交步骤必须提供 pre_submit_check 核验目标/上下文'},
        push:{index:label,op,status:'blocked',dispatched:false,submitted:false}});
      const verifyPre=async()=>{
        const r=await checkContext(preCheck);
        if (r.login) return {stop:await beginDailyReview('login',tab,planTask,{doc:mainFrame.doc,completed:done})};
        if (!r.ok) {
          return {stop:{ok:false,phase:'pre_submit_mismatch',reason:'pre_submit_mismatch：提交前目标或上下文核验未通过 ('+(r.failures || []).join('; ')+')',
            failures:r.failures,observed:r.observed},push:{index:label,op,status:'aborted',dispatched:false,submitted:false,failures:r.failures}};
        }
        return null;
      };
      if (isSubmit && !hasPre && !canAutoCheck) return blockNoPre();
      let preVerified=false;
      if (hasPre && (planStep.pre_submit_check || isSubmit)) {
        const bad=await verifyPre();
        if (bad) return bad;
        preVerified=true;
      }
      const attempts=[];
      for (let ci=0;ci<candidates.length;ci++) {
        const cand=candidates[ci] || {};
        const actStep={action:DAILY_PLAN_ACT_MAP[op]};
        let target={};
        if (cand.key && (clickish || op==='press_key')) {
          actStep.action='press_key';
          actStep.value=String(cand.key);
          target=lastFillTarget || {};
        } else if (typeof cand.ref==='string' && cand.ref) target={ref:cand.ref};
        else if (typeof cand.selector==='string' && cand.selector.trim()) target={selector:cand.selector.trim()};
        else if (Array.isArray(cand.point_1000) && cand.point_1000.length===2) target={point_1000:cand.point_1000};
        else if ((cand.selector && typeof cand.selector==='object') || cand.role || cand.name || cand.name_contains || cand.query) {
          const sel=cand.selector && typeof cand.selector==='object' ? cand.selector : cand;
          const q=sel.name ?? sel.name_contains ?? sel.query;
          const snap=await executeDailyTask({action:'snapshot',tab_id:tab.id,chat_session_id:session,diff_only:false,limit:5,
            ...(typeof q==='string' && q.trim()?{query:q}:{}),...(sel.role?{role:sel.role}:{})},{_inTabQueue:true});
          const hit=(snap?.frames || []).flatMap(f=>f.controls || [])[0];
          if (!hit?.ref) {attempts.push({index:ci,error:'target_not_found'});continue;}
          target={ref:hit.ref};
        } else if (typeof cand.text==='string' && cand.text.trim()) target={text:cand.text.trim()};
        Object.assign(actStep,target);
        if (actStep.action==='fill') {
          actStep.value=String(planStep.text ?? planStep.value ?? '');
          if (planStep.replace===false) actStep.append=true;
        } else if (actStep.action==='select') actStep.value=planStep.value ?? planStep.text;
        else if (actStep.action==='press_key' && actStep.value==null) actStep.value=String(planStep.key ?? planStep.value ?? 'Enter');
        else if (actStep.action==='scroll' && planStep.direction) actStep.direction=planStep.direction;
        else if (actStep.action==='wait') {
          const w=planStep.wait_until && typeof planStep.wait_until==='object' ? planStep.wait_until : planStep;
          actStep.expect={...(w.selector?{selector:w.selector}:{}),...((w.text_contains ?? w.text)!=null?{text:String(w.text_contains ?? w.text)}:{}),
            ...(w.url_contains?{url_contains:w.url_contains}:{}),timeout_ms:Math.min(Math.max(100,Number(w.timeout_ms) || 3500),6500)};
        }
        const delta=planStep.expect_delta && typeof planStep.expect_delta==='object' ? planStep.expect_delta : null;
        const deltaText=delta ? (delta.new_text_contains ?? delta.new_text_fuzzy ?? delta.text) : null;
        if (deltaText!=null && actStep.action!=='wait') actStep.expect={text:String(deltaText),timeout_ms:Math.min(Math.max(100,Number(delta.timeout_ms) || 3500),6500)};
        if (planStep.dialog_action!==undefined) actStep.dialog_action=planStep.dialog_action;
        if (planStep.prompt_text!==undefined) actStep.prompt_text=planStep.prompt_text;
        if (!['read','extract','wait'].includes(actStep.action) && !target.ref && !target.selector && !target.text && !target.point_1000) {
          attempts.push({index:ci,error:'target_missing'});
          continue;
        }
        // Late guard: selector/ref targets whose live label is an irreversible submit still need pre_submit_check.
        if (actStep.action==='click' && !isSubmit && (target.ref || target.selector)) {
          const probed=await probeDailyClickLabel(tab,mainFrame,target).catch(()=>'');
          if (probed && dailyPlanMatchesHint([probed])) {
            isSubmit=true;
            if (!hasPre && !canAutoCheck) return blockNoPre();
            if (hasPre && !preVerified) {
              const bad=await verifyPre();
              if (bad) return bad;
              preVerified=true;
            }
          }
        }
        const checkForm=isSubmit && !hasPre;
        if (checkForm && (actStep.action!=='click' || !(typeof cand.ref==='string' || typeof cand.selector==='string' || target.text) ||
            target.point_1000 || planStep.frame!=null || planStep.document_id!=null ||
            planStep.dialog_action!=null || task.dialog_action!=null)) return blockNoPre();
        let fill=lastFillTarget;
        if (checkForm && fill?.ref?.includes('/')) {
          const parsed=await resolveDailyRef(tab.id,fill.ref);
          if (parsed.doc!==mainFrame.doc) return blockNoPre();
          fill={ref:parsed.ref};
        }
        let res;
        try {
          res=await executeDailyTask({action:'act',tab_id:tab.id,chat_session_id:session,run_id:task.run_id,include_snapshot:false,
            ...globalThis.geminiOfficeReviewGuard?.inherit(planTask),
            request_id:(prefix+'-p'+label+'-t'+ci).replace(/[^\w-]/g,'_').slice(0,80),steps:[actStep],
            ...(planTask.owner_chat_tab_id!=null?{owner_chat_tab_id:planTask.owner_chat_tab_id}:{}),
            ...(task.project_root?{project_root:task.project_root}:{})},{_inTabQueue:true,
              ...(checkForm?{checkForm:{...planDocument,fill,
                labels:[planStep.text,planStep.label,planStep.name,cand.text,cand.label,cand.name].filter(Boolean)}}:{})});
        } catch (err) {
          if (isDailyRecoverablePlanError(err)) {
            attempts.push({index:ci,error:String(err.message || err).slice(0,140)});
            continue;
          }
          throw err;
        }
        if (!res?.ok || res.phase==='needs_review') {
          return {stop:{...res,ok:false,phase:res?.phase || res?.status || 'needs_review'},
            push:{index:label,op,status:res?.status || res?.phase || 'halted',dispatched:res?.dispatched===true,...(isSubmit?{submitted:false}:{})}};
        }
        if (actStep.action==='fill') lastFillTarget=target;
        const item=res.completed?.[0] || {};
        if (checkForm && item.ordinary_submit_verified!==true) {
          return {stop:{ok:false,phase:'needs_review',dispatched:true,reason:'未收到普通表单核验回执，请先核对原页'}};
        }
        const navRefreshed=await refreshDailyPlanFrame(false).catch(()=>false);
        done.push({index:label,op,status:item.status || res.phase,matched_target_index:ci,
          ...(navRefreshed?{navigated:true,url:tab.url}:{}),
          ...(attempts.length?{fallback_attempts:attempts}:{}),
          ...(isSubmit?{submitted:true,pre_submit_verified:preVerified || checkForm}:{}),
          ...(checkForm?{pre_submit_source:'current_form'}:{}),
          ...(item.evidence?{evidence:item.evidence}:{}),...(item.dialogs?{dialogs:item.dialogs}:{}),
          ...(res.replayed_receipt?{replayed_receipt:true}:{})});
        return null;
      }
      if (planStep.optional===true) {
        done.push({index:label,op,status:'skipped',skipped:true,optional:true,attempts});
        return null;
      }
      throw Error('target_not_found：所有 try_targets 均未命中'+(attempts.length?' ('+attempts.map(a=>a.error).join('; ').slice(0,200)+')':''));
    };
    try {
      for (let i=batchStartIdx;i<task.steps.length;i++) {
        if ((await chrome.storage.local.get(key+':cancel'))[key+':cancel']) {
          await clearPreActionLock();
          throw Error('此网页请求已取消');
        }
        await saveLedger({pending:true,pending_step:{index:i,action:'run_plan'}});
        const r=await runStep(task.steps[i],String(i));
        if (r?.stop) {
          const stop=globalThis.geminiOfficeReviewGuard?.planStep(r.stop,done)||r.stop;
          if (r.push) done.push(r.push);
          return finish(stop);
        }
      }
      return finish({ok:true,phase:'completed',url:tab.url});
    } catch (stepErr) {
      await clearPreActionLock();
      throw stepErr;
    }
  });
  browserQueues.set(key,runPlanJob);
  try {return await runPlanJob;}
  finally {if (browserQueues.get(key)===runPlanJob) browserQueues.delete(key);}
}
async function officeBrowser(task) {
  if (!Number.isInteger(task.tab_id)||['status','cancel'].includes(task.action)) return executeDailyTask(task);
  return enqueueDailyTab(task.tab_id,()=>executeDailyTask(task,{_inTabQueue:true}));
}
// An explicit work handle addresses this session's already observed daily document in place.
async function linkedDailyWork(task,opts,reads,session){
  const unavailable=()=>({ok:false,surface:'work',status:'work_context_unavailable',dispatched:false});
  if(dailySession(task)==='default'||!Number.isInteger(task.tab_id))return unavailable();
  const tab=await markedTab(task.tab_id,{autoAttach:false,wake:false}).catch(()=>null);
  if(!tab||globalThis.geminiOfficeIsLoginUrl?.(tab.url))return unavailable();
  const anchor=await workDocument(tab.id).catch(()=>null),origin=new URL(tab.url).origin;
  if(!anchor||anchor.origin!==origin)return unavailable();
  const doc='dom:'+anchor.documentId,key=dailyTargetKey(tab.id);
  const record=(await chrome.storage.session.get(key))[key]||{};
  const seen=Array.isArray(record.seen)&&record.seen.find(s=>s?.session===session);
  if(!seen||seen.doc!==doc||seen.url!==tab.url||(record.writer&&record.writer!==session))return unavailable();
  const attach=task.action==='attach',link=record.workLink;
  if(attach){
    if(!task.url||normalizedHref(task.url)!==normalizedHref(tab.url)||(link&&link.session!==session&&link.doc===doc))return unavailable();
  }else if(!link||link.session!==session||link.doc!==doc||link.origin!==origin)return unavailable();
  const sameFrame=f=>f==null||[0,'0','main','top','f0',doc].includes(f);
  if(!sameFrame(task.frame)||!sameFrame(task.document_id))return unavailable();
  const pinned={...task,frame:doc,document_id:doc,include_snapshot:false};
  if(task.action==='act'){
    if(!Array.isArray(task.steps)||!task.steps.length||task.steps.some(s=>!s||!['fill','select','click','read'].includes(s.action)||
      !sameFrame(s.frame)||!sameFrame(s.document_id)))return unavailable();
    pinned.steps=task.steps.map(s=>({...s,frame:doc,document_id:doc}));
  }else if(!attach&&!['snapshot','extract'].includes(task.action))return unavailable();
  const live=await toolPage(tab.id,doc,{action:'observation_check'},{id:0,doc,origin});
  if(!live?.ok||live.origin!==origin)return {...unavailable(),status:live?.status||'work_context_unavailable'};
  // Verify the link under a temporary read lease. A rejected link must not reserve the tab for 60 s.
  if(attach||task.action==='act'){
    const lease=acquireDailyTabLease(tab.id,session,'write');
    if(!lease.ok)return lease;
  }
  const result=await executeDailyTaskBody(pinned,opts,reads,session);
  if(attach&&result?.ok){
    const after=await workDocument(tab.id).catch(()=>null);
    if(after?.documentId!==anchor.documentId||after.origin!==origin)return unavailable();
    const latest=(await chrome.storage.session.get(key))[key]||{};
    await chrome.storage.session.set({[key]:{...latest,workLink:{session,doc,origin}}});
  }
  return {...result,surface:'work',context_surface:'daily',document_id:doc,tab_id:tab.id,origin};
}
async function executeDailyTask(task,_opts=null) {
  const inTabQueue=Boolean(_opts && _opts._inTabQueue===true);
  if (!inTabQueue && Number.isInteger(task?.tab_id) && !['status','cancel'].includes(task.action)) {
    return enqueueDailyTab(task.tab_id,()=>executeDailyTask(task,{...(_opts && typeof _opts==='object'?_opts:{}),_inTabQueue:true}));
  }
  if(task.control_offset!=null && (!Number.isSafeInteger(task.control_offset) || task.control_offset<0 || task.control_offset>1000000))throw Error('control_offset 需要 0 至 1000000 的整数');
  if(task.table_offset!=null && (!Number.isSafeInteger(task.table_offset) || task.table_offset<0 || task.table_offset>1000000))throw Error('table_offset 需要 0 至 1000000 的整数');
  if (task.text_offset!=null && (!Number.isInteger(task.text_offset) || task.text_offset<0 || task.text_offset>1000000)) throw Error('正文偏移超出范围');
  const reads=['tabs','snapshot','extract','diagnostics','console_logs','network_errors','screenshot','network','downloads','wait_until_settled'];
  const leaseSession=dailyTargetSession(task);
  const leaseAlreadyHeld=Boolean(_opts && _opts._leaseHeldByOwner===true);
  let releaseReadLeaseOnDone=false;
  if (!leaseAlreadyHeld && Number.isInteger(task?.tab_id) && !['status','cancel','tabs','open'].includes(task.action)) {
    const leaseMode=task._work_document_link===true||reads.includes(task.action)?'read':'write';
    const leaseRes=acquireDailyTabLease(task.tab_id,leaseSession,leaseMode);
    if (!leaseRes.ok) return leaseRes;
    releaseReadLeaseOnDone=leaseRes.releaseOnDone===true;
  }
  try {
    if(task._work_document_link===true)return await linkedDailyWork(task,_opts,reads,leaseSession);
    return await executeDailyTaskBody(task,_opts,reads,leaseSession);
  } finally {
    if (releaseReadLeaseOnDone) releaseDailyTabLease(task.tab_id,leaseSession,'read');
  }
}
async function executeDailyTaskBody(task,_opts,reads,leaseSession) {
  let watch,watchTabId=null;
  async function withObservation(done) {
    if (!done.ok || !['open','attach','navigate','act'].includes(task.action) || task.include_snapshot===false) return done;
    const id=done.followed_tab_id ?? done.tab_id ?? task.tab_id;
    try {
      let observedChanged=false;
      if (watch && (watchTabId==null || watchTabId===id)) {
        await markedTab(id);
        const moRes=await toolPage(id,null,{
          action:'wait_settle',
          min_ms:80,quiet_ms:110,max_ms:520,
          baseline_sig:watch.baselineDomSig
        }).catch(()=>null);
        if (moRes && typeof moRes.changed==='boolean') {
          if (moRes.changed) observedChanged=true;
        }
        if (!observedChanged && watch.baseline!==null) {
          const brief=await toolPage(id,null,{action:'brief'}).catch(()=>null);
          if (brief && JSON.stringify(brief)!==watch.baseline) observedChanged=true;
        }
      }
      await waitTabLoadComplete(id,1200);
      const tab=await markedTab(id);
      const observation=task.include_snapshot==='brief'
        ? await toolPage(id,null,{action:'brief'})
        : await executeDailyTask({
            action:'snapshot',tab_id:id,chat_session_id:dailySession(task),frame:task.document_id ?? task.frame,
            ...globalThis.geminiOfficeReviewGuard?.inherit(task),
            ...(task.owner_chat_tab_id!=null?{owner_chat_tab_id:task.owner_chat_tab_id}:{}),
            ...(task.include_snapshot==='diff_only' || task.diff_only===true ? {include_snapshot:'diff_only'} : {diff_only:false}),
            ...(task.scope || task.selector ? {scope:task.scope || task.selector} : {})
          },{_inTabQueue:true,_leaseHeldByOwner:true});
      if (observation?.code==='interactive_step_blocked') return {...done,observation_status:'unconfirmed',observation};
      if (observation?.status==='needs_user_login') return {...done,observation_status:'needs_user_login',observation};
      if ((await markedTab(id)).url!==tab.url || observation.origin && observation.origin!==new URL(tab.url).origin)
        throw Error('工作页已更换');
      return {...done,observation_status:watch?(observedChanged?'changed':'settled'):'current',observation};
    } catch(error) {
      return {...done,observation_status:'unconfirmed',observation_error:String(error.message || error)};
    }
  }
  if (task.action==='status' || task.action==='cancel') {
    if (!/^[\w-]{1,80}$/.test(task.request_id || '')) throw Error('需要原请求编号');
    const key='office-browser-job:'+dailyRequestKey(task);
    const record=(await chrome.storage.local.get(key))[key];
    if (!record) return {ok:false,phase:'not_found'};
    if (task.action==='cancel' && !record.done) await chrome.storage.local.set({[key+':cancel']:true});
    return record.done?{...record.done,replayed_receipt:true}:{ok:false,phase:'needs_review',completed:record.completed || [],
      ...(record.pending_step?{pending_step:record.pending_step}:{}),...(record.dispatched===true?{dispatched:true}:{})};
  }
  if (task.action==='tabs') {
    const tabs=await chrome.tabs.query({}),keys=tabs.map(t=>workKey(t.id));
    const [marks,anchors,allSitesObj]=await Promise.all([
      chrome.storage.session.get(keys),
      chrome.storage.local.get(keys),
      chrome.storage.local.get('office-all-sites')
    ]);
    const allSitesDisabled=allSitesObj?.['office-all-sites']===false;
    // Wave 2 (Slice 2C): surface-transparent listing — open tabs on permitted sites are included by default
    // (authorizedWorkUrl still drops disabled / non-permitted / protected origins), ending empty tabs:[] round-trips.
    const includeOpen=task.include_open!==false;
    const named=includeOpen&&task.url?await authorizedWorkUrl(task.url):null;
    const title=String(task.title||'').normalize('NFKC').trim().toLocaleLowerCase();
    const work=[];
    let blockedSiteDisabled=0,blockedHostPerm=0;
    const blockedOrigins=[];
    const noteBlockedOrigin=rawUrl=>{
      try {
        const host=new URL(rawUrl).host;
        if (host && blockedOrigins.length<5 && !blockedOrigins.includes(host)) blockedOrigins.push(host);
      } catch {}
    };
    for (const tab of tabs) {
      const key=workKey(tab.id),anchor=anchors[key];
      if (tab.incognito || !tab.url || named && normalizedHref(tab.url)!==named.href ||
          title && !String(tab.title||'').normalize('NFKC').toLocaleLowerCase().includes(title) ||
          !includeOpen && !marks[key] && !anchor) continue;
      try {
        const actual=named||await authorizedWorkUrl(tab.url);
        if (marks[key]===actual.origin) {
          const sleeping=!!(tab.discarded || tab.frozen);
          work.push({tab_id:tab.id,window_id:tab.windowId,active:tab.active,title:tab.title,url:tab.url,sleeping,...(sleeping?{auto_wake:true}:{})});
        } else if (anchor?.origin===actual.origin && (!anchor.url || anchor.url===tab.url)) {
          // Listing does not wake a sleeping renderer. The next operation checks its document.
          work.push({tab_id:tab.id,window_id:tab.windowId,active:tab.active,title:anchor.title || '工作页',url:anchor.url || anchor.origin,needs_document_check:true});
        } else if (includeOpen) {
          // Non-incognito non-Gemini tab: snapshot/act auto-attaches directly using tab_id (sleeping tabs auto-wake).
          const sleeping=!!(tab.discarded || tab.frozen);
          work.push({tab_id:tab.id,window_id:tab.windowId,active:tab.active,title:tab.title,url:tab.url,attach_required:true,auto_attach:true,...(sleeping?{sleeping:true,auto_wake:true}:{})});
        }
      } catch (err) {
        const msg=String(err?.message||err||'');
        if (msg.startsWith('site_disabled')) {
          blockedSiteDisabled++;
          noteBlockedOrigin(tab.url);
        } else if (msg.startsWith('host_permission_missing')) {
          blockedHostPerm++;
          noteBlockedOrigin(tab.url);
        }
      }
    }
    const blockedCount=blockedSiteDisabled+blockedHostPerm;
    const blockedMeta=blockedCount>0?{
      blocked_tabs_count:blockedCount,
      blocked_reason:blockedSiteDisabled?'site_disabled':'host_permission_missing',
      all_sites_disabled:allSitesDisabled,
      ...(blockedOrigins.length?{blocked_origins:blockedOrigins}:{})
    }:{};
    let next;
    if (!work.length) {
      if (blockedSiteDisabled>0) {
        next='检测到浏览器已有 '+blockedSiteDisabled+' 个打开的网页标签'+(blockedOrigins.length?'（如 '+blockedOrigins.join(', ')+'）':'')+
          '，但扩展的「全站访问」或对应站点开关处于关闭状态（site_disabled）。请先提示用户点击浏览器右上角「Gemini 本地办公」扩展图标开启「全站访问」或启用该站点后再用 office.browser；不要反复重试 tabs/attach/tool_help。若任务紧急也可直接改用 windows.Window 操作浏览器窗口。';
      } else if (blockedHostPerm>0) {
        next='检测到浏览器已有 '+blockedHostPerm+' 个打开的网页标签'+(blockedOrigins.length?'（如 '+blockedOrigins.join(', ')+'）':'')+
          '，但浏览器未授予扩展对应站点权限（host_permission_missing）。请提示用户在扩展设置中授予网站访问权限，不要反复重试 tabs/attach/tool_help。';
      } else {
        next=includeOpen?'没有匹配的已打开业务标签。请核对标题或完整网址。':'这里列出已接入的标签。查找用户已打开的站点，用 surface:"daily", include_open:true，可按 title 筛选，并用 tab_id 直接 snapshot 或 act。';
      }
    }
    return {ok:true,tabs:work,...blockedMeta,...(next?{next}:{})};
  }
  if (task.action==='eval') {
    await browserPolicy(true);
    const tab=await markedTab(task.tab_id);
    const stale=await claimDailyTarget(task,tab);
    if(stale)return stale;
    return dailyEval(tab,task);
  }
  if (reads.includes(task.action)) {
    const observesDocument=['network','diagnostics','console_logs','network_errors','downloads'].includes(task.action);
    const markedShot=task.action==='screenshot' && (task.visual_marks===true || task.annotate===true);
    const tab=await markedTab(task.tab_id,observesDocument || markedShot?{autoAttach:false,wake:false}:{});
    if (observesDocument) return observeWorkData(tab,task);
    if (task.action==='extract') {
      const targetFrame=typeof resolveDailyContentFrame==='function'
        ? await resolveDailyContentFrame(tab,task.frame)
        : (await contentFrames(tab.id)).accepted.find(f=>f.id===0);
      if (!targetFrame) throw Error('工作页主文档不可用');
      const extracted=await toolPage(tab.id,targetFrame.doc,{
        action:'extract',
        selector:task.selector,
        table:task.table===true,
        max_items:task.max_items??100
      },targetFrame);
      if (extracted?.status==='needs_user_login') return beginDailyReview('login',tab,task,{doc:targetFrame.doc});
      return {ok:true,surface:'daily',tab_id:tab.id,...(task.frame!=null?{frame:task.frame}:{}),...extracted};
    }
    if (task.action==='wait_until_settled') {
      const targetFrame=typeof resolveDailyContentFrame==='function'
        ? await resolveDailyContentFrame(tab,task.frame ?? task.document_id)
        : (await contentFrames(tab.id)).accepted.find(f=>f.id===0);
      if (!targetFrame) throw Error('工作页主文档不可用');
      const settled=await toolPage(tab.id,targetFrame.doc,{
        action:'wait_until_settled',
        run_id:task.run_id,
        container_selector:task.container_selector || task.selector,
        settle_ms:task.settle_ms,
        max_wait_ms:task.max_wait_ms,
        min_wait_ms:task.min_wait_ms
      },targetFrame);
      if (settled?.status==='needs_user_login') return beginDailyReview('login',tab,task,{doc:targetFrame.doc});
      return {ok:true,surface:'daily',tab_id:tab.id,...(task.frame!=null?{frame:task.frame}:{}),...settled};
    }
    if (task.action==='screenshot') {
      // Prefer debugger-free captureVisibleTab to avoid Chrome's yellow "started debugging this browser" infobar.
      // P0-10: Never swallow credential_surface_unverified Fail-Closed errors.
      let fastShot=null;
      try {
        fastShot=await tryCaptureDailyVisibleScreenshot(tab,task);
      } catch (err) {
        if (err?.credentialCheckFailed) throw err;
        fastShot=null;
      }
      if (fastShot?.loginReview) return beginDailyReview('login',tab,task,{doc:fastShot.doc});
      if (fastShot?.ok) return fastShot;
      const bgInactive=!tab.active;
      const fullPageReq=task.full_page===true;
      const degradeReason=bgInactive?'background_tab_inactive':
        (fullPageReq?'full_page_requires_work_surface':'visible_capture_unavailable');
      const fallbackHint=bgInactive
        ? '该日常标签页处于后台未激活状态，MV3 无调试权限无法直接截取后台像素；可切换激活该标签页后重试，或改用 action:"snapshot" 读取结构化 DOM，或改用 surface:"work" 进行后台/整页截图。'
        : (fullPageReq
          ? '日常标签页不支持整页像素拼接截图，请改用 surface:"work" 或去掉 full_page 仅截取可见视口。'
          : '当前未能获取日常标签页可见像素（可能切页或受限），请改用 action:"snapshot" 读取结构化 DOM 或改用 surface:"work"。');
      return {ok:false,status:'original_tab_needs_debugger',degraded:true,degrade_reason:degradeReason,
        surface:'daily',tab_id:tab.id,window_id:tab.windowId,
        next:{action:'snapshot',surface:'daily',tab_id:tab.id},fallback_hint:fallbackHint,message:fallbackHint};
    }
    if (task.action==='snapshot') {
      const all=await contentFrames(tab.id);
      const spec=task.document_id ?? task.frame;
      const accepted=spec==null?all.accepted:[await resolveDailyContentFrame(tab,spec,all)];
      const skipped=spec==null?all.skipped:0;
      const scopeSel=typeof (task.scope || task.selector)==='string' && (task.scope || task.selector).trim()
        ? (task.scope || task.selector).trim() : null;
      const queryVal=typeof task.query==='string' && task.query.trim() ? task.query.trim() : null;
      const roleVal=(typeof task.role==='string' && task.role.trim()) || (Array.isArray(task.role) && task.role.length) ? task.role : null;
      const regionVal=Array.isArray(task.region_1000) && task.region_1000.length===4 ? task.region_1000 : null;
      const inVpOnly=task.include_viewport_only===true || task.in_viewport===true;
      const limitVal=Number.isInteger(task.limit ?? task.max_controls) ? (task.limit ?? task.max_controls) : null;
      const scopeKey=JSON.stringify([dailySession(task),scopeSel,spec ?? null,task.text_offset||0,inVpOnly,task.control_offset||0,task.table_offset||0,queryVal,roleVal,regionVal,limitVal]);
      const explicitFull=task.diff_only===false || task.include_snapshot==='full' || task.include_snapshot===true;
      const explicitDelta=task.include_snapshot==='diff_only' || task.diff_only===true;
      const existingBaseline=dailyLastSnapshots.get(tab.id)?.get(scopeKey) || null;
      const baselineFresh=Boolean(
        existingBaseline &&
        existingBaseline.url===tab.url &&
        (!Number.isFinite(existingBaseline.ts) || (Date.now()-existingBaseline.ts)<=DAILY_DIFF_FRESHNESS_MS)
      );
      // Wave 2: Same URL + same scope 2nd+ daily snapshot defaults to incremental delta unless diff_only:false is requested.
      const delta=explicitDelta || (!explicitFull && baselineFresh);
      const prior=delta ? existingBaseline : null;
      const pages=prior?.url===tab.url?prior.controlPages:null;
      // Pass already-located frame to toolPage (eliminates O(N^2) allFrames re-injection) & collect frames concurrently.
      const frameDetails=await Promise.all(accepted.map(frame=>
        toolPage(tab.id,frame.doc,{
          action:'snapshot',
          text_offset:task.text_offset,
          control_offset:task.control_offset,
          ...(task.table_offset!=null?{table_offset:task.table_offset}:{}),
          cache_controls:true,previous_control_revision:pages?.get(frame.doc)?.revision,
          ...(scopeSel?{scope:scopeSel}:{}),
          ...(inVpOnly?{include_viewport_only:true,in_viewport:true}:{}),
          ...(queryVal?{query:queryVal}:{}),
          ...(roleVal?{role:roleVal}:{}),
          ...(regionVal?{region_1000:regionVal}:{}),
          ...(limitVal!=null?{limit:limitVal}:{})
        },frame).then(detail=>({frame,detail}))
      ));
      const aliasMap=dailyFrameAliases.get(tab.id) || new Map();
      let nextSubIdx=1;
      const frameAliases=new Map();
      for (const f of all.accepted) {
        const alias=f.id===0 ? 'f0' : ('f'+(nextSubIdx++));
        aliasMap.set(alias,f.doc);
        frameAliases.set(f.doc,alias);
      }
      dailyFrameAliases.set(tab.id,aliasMap);
      const out=[];
      const frameTexts=[];
      for (const {frame,detail} of frameDetails) {
        if(detail.status==='needs_user_login')return beginDailyReview('login',tab,task,{doc:frame.doc});
        if (detail.origin!==frame.origin) continue;
        const frameAlias=frameAliases.get(frame.doc) || (frame.id===0 ? 'f0' : ('f'+(nextSubIdx++)));
        aliasMap.set(frameAlias,frame.doc);
        if(detail.controls_unchanged && !detail.controls) {
          detail.controls=pages.get(frame.doc).controls;
        } else {
          for(const el of detail.controls || []) el.ref=frameAlias+'/'+el.ref;
        }
        for(const el of detail.status_messages || []) el.ref=frameAlias+'/'+el.ref;
        const frameText=detail.main_text ?? detail.text ?? '';
        if (frameText) frameTexts.push(frameText);
        const {text:_dupText,main_text:_dupMain,...frameRest}=detail;
        out.push({...frameRest,frame_alias:frameAlias,document_id:frame.doc,frame_id:frame.id,frame_name:frame.name,observation_version:detail.observation_version ?? frame.doc});
      }
      const combinedMainText=frameTexts.join('\n').slice(0,3200);
      const hasMore=out.some(f=>f.has_more===true || f.next_control_offset!=null || f.next_table_offset!=null || f.next_offset!=null);
      const fullSnap={ok:true,surface:'daily',tab_id:tab.id,window_id:tab.windowId,title:tab.title,url:tab.url,main_text:combinedMainText,frames:out,has_more:hasMore,skipped_frames:skipped+accepted.length-out.length,...(scopeSel?{scope:scopeSel}:{})};
      const topDoc=all.accepted.find(f=>f.id===0)?.doc;
      if(out.length) await observeDailyTarget(task,tab,topDoc);
      return computeDailySnapshotDelta(tab.id,tab.url,scopeKey,fullSnap,delta);
    }
    return {ok:false,status:'original_tab_needs_debugger',surface:'daily',tab_id:tab.id,window_id:tab.windowId,
      next:{action:'snapshot',surface:'daily',tab_id:tab.id},
      message:'可在原标签读取正文和控件。后台像素或网络信息需要原浏览器的调试权限；浏览器菜单可按原窗口 hwnd 观察。'};
  }
  if (task.action==='run_plan') return executeDailyRunPlan(task,{...(_opts && typeof _opts==='object'?_opts:{}),_inTabQueue:true});
  if (!/^[\w-]{1,80}$/.test(task.request_id||'')) throw Error('变更操作需要稳定的 request_id');
  const key='office-browser-job:'+dailyRequestKey(task);
  // B-19: Per-tab serialization is already held by enqueueDailyTab('tab:'+tab_id); serialize only request key here (zero deadlock).
  const queueKeys=[key];
  const current=Promise.allSettled(queueKeys.map(k=>browserQueues.get(k))).then(async()=>{
    await browserPolicy(true);
    const legacyKey='office-browser-job:'+task.request_id;
    const records=await chrome.storage.local.get(key===legacyKey?key:[key,legacyKey]);
    const old=records[key];
    if (!old && key!==legacyKey && records[legacyKey]) return {ok:false,status:'needs_review',reason:'旧版同号操作没有对话归属，请先核对原页效果'};
    const {chat_session_id:session,...payload}=task;
    const signature=await digestTask(payload,true);
    if(old?.signature && old.signature!==signature && (old.signatureVersion===2 || old.signature!==await digestTask(payload)))
      throw Error('同一 request_id 的内容发生了变化');
    if(old?.done) {
      if (['open','attach','navigate'].includes(task.action)) {
        try {await markedTab(old.done.tab_id,{autoAttach:false});}
        catch {return {ok:false,status:'tab_unavailable',recovered:true,message:'原工作页已关闭或文档已更换，请用新 request_id 打开'};}
      }
      return withObservation({...old.done,recovered:true,replayed_receipt:true});
    }
    if(old?.pending) return {ok:false,status:'needs_review',phase:'needs_review',completed:old.completed,
      ...(old.pending_step?{pending_step:old.pending_step,tab_id:task.tab_id}:{}),...(old.dispatched===true?{dispatched:true}:{}),reason:'已发出的动作需先核对页面回执'};
    if (task.action==='act' && task.steps?.some(step=>step?.action==='wait_download')) {
      const verified=await markedTab(task.tab_id,{autoAttach:false,wake:false});
      const frame=await dailyObservationFrame(verified);
      if (frame.login) return beginDailyReview('login',verified,task,{doc:frame.doc,completed:old?.completed});
    }
    if(['act','close','navigate'].includes(task.action)){
      const stale=await claimDailyTarget(task,await markedTab(task.tab_id));
      if(stale)return stale;
    }
    const completed=old?.completed || [];
    const save=async data=>{
      await chrome.storage.local.set({[key]:{signature,signatureVersion:2,completed,updatedAt:Date.now(),...data}});
      if (data.done) maybePruneBrowserJobs(key);
    };
    const clearPreActionLock=async()=>{
      if (!old && !completed.length) await chrome.storage.local.remove(key).catch(()=>{});
      else await save({pending:false});
    };
    const finish=async done=>{await save({done});return withObservation(done);};
    if(task.action==='attach') {
      const named=await authorizedWorkUrl(task.url);
      const matches=task.tab_id!=null?[await chrome.tabs.get(task.tab_id)]:
        (await chrome.tabs.query({})).filter(t=>!t.incognito && normalizedHref(t.url)===named.href);
      if(matches.length!==1 || matches[0].incognito || normalizedHref(matches[0].url)!==named.href)
        throw Error('完整网址需匹配唯一业务页，可用 tabs 加 url、include_open:true 选择 tab_id');
      const tab=matches[0],origin=named.origin;
      const anchor=await workDocument(tab.id);
      if(anchor?.origin!==origin || normalizedHref((await chrome.tabs.get(tab.id)).url)!==named.href) throw Error('页面已更换');
      await chrome.storage.session.set({[workKey(tab.id)]:origin});await rememberWorkDocument(tab.id);
      protectDailyTab(tab.id);
      return finish({ok:true,phase:'completed',tab_id:tab.id,url:tab.url});
    }
    if(task.action==='open' || task.action==='navigate') {
      const url=await authorizedWorkUrl(task.url);
      if(task.action==='navigate') await markedTab(task.tab_id);
      await save({pending:true});
      let tab,finalTab;
      try {
        tab=task.action==='open'?await chrome.tabs.create({url:url.href,active:false}):await chrome.tabs.update(task.tab_id,{url:url.href});
        if (!tab || !Number.isInteger(tab.id)) throw Error('目标标签页导航失败');
        await chrome.storage.session.set({[workKey(tab.id)]:url.origin});
        await rememberWorkDocument(tab.id).catch(()=>{});
        protectDailyTab(tab.id);
        acquireDailyTabLease(tab.id,leaseSession,'write');
        finalTab=await chrome.tabs.get(tab.id);
      } catch(err) {
        // P2-25: Always clear pending:true on navigation failure so request_id is never permanently locked!
        await clearPreActionLock();
        throw err;
      }
      return finish({ok:true,phase:finalTab?.url===url.href?'completed':'dispatched',tab_id:tab.id,url:url.href});
    }
    let tab=await markedTab(task.tab_id);
    if(task.action==='close') {
      await save({pending:true});
      try {await chrome.tabs.remove(tab.id);releaseDailyTabLease(tab.id);}
      catch(err) {await clearPreActionLock();throw err;}
      return finish({ok:true,phase:'completed',closed:tab.id});
    }
    if(task.action!=='act' || !Array.isArray(task.steps) || !task.steps.length || task.steps.length>24) throw Error('一次需要 1–24 个页面动作');
    const normalizedSteps=task.steps.map(normalizeDailyStep);
    if(normalizedSteps.some(step=>step?.action==='wait' && !step.expect && (typeof step.value!=='string' || !step.value.trim())))
      throw Error('等待文字不能为空');
    // Aligned with canonical runtime/cua-v2/cua-risk-policy.json (via work-origin.js)
    const rp=globalThis.geminiOfficeRiskPolicy || null;
    const financeRe=rp?.explicitPayment || /(?:立即|确认|提交|完成|执行|去|同意并)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|提交订单|确认订单|发红包|确认扣款|收银台|\b(?:pay|checkout|transfer|remit|withdraw|purchase)\s+now\b|\b(?:confirm|submit|complete|execute|make)\s+(?:payment|transfer|order|checkout|purchase|withdrawal)\b|\b(?:place\s+order|wire\s+transfer|withdraw\s+funds|charge\s+card)\b|^\s*(?:checkout|pay)\s*$/i;
    const readOrQueryRe=rp?.readDetails || /^(?:查看|查询|检索|浏览|打印|导出|下载|筛选|统计|汇总|分析)(?:.*?(?:支付|付款|转账|汇款|结算|账单|采购|订单|财务|资金|收费|收款|营业额|利润|报表|明细|Excel|CSV))?(?:记录|明细|详情|历史|凭证|列表|报表|账单|单据|数据)?$|^(?:支付|付款|转账|汇款|结算|订单结算|账单|采购|购买|付费|收费|收款|销售|利润|营业额|进销存)(?:记录|明细|详情|历史|凭证|列表|管理|报表|查询|设置|方式|标准|中心|单据|申请|统计|汇总|分析|导出|须知|说明|指南|帮助|升级|方案|套餐)$|^(?:财务|资金|经营|利润|销售|收支)(?:报表|明细|详情|记录|查询|管理|统计|汇总|分析|导出)$|^(?:view|show|print|export|download|list|manage|search|filter|query|report)\s+(?:payment|transfer|billing|order|purchase|sales|profit|revenue|finance|financial|ledger|report)s?(?:\s+(?:history|details|receipt|list|records?|excel|csv))?$|^(?:payment\s+methods?|(?:\w+\s+)?billing(?:\s*(?:&|and)\s*plans?|\s+(?:settings|history|info|details|overview|portal|dashboard|summary|plans?|invoices?))?|purchase\s+(?:history|orders?|details|records?|list|guide|info)|(?:order|payment|transfer|transaction)\s+(?:history|details|records?|list|summary|log)|(?:file|data)\s+transfer|transfer\s+files?|transfer\s+to\s+(?:folder|project|team|group|archive|trash|bin|workspace|directory|channel|board)|git\s+checkout(?:\s+\S+)*|checkout\s+(?:branch|tag|commit|pr|pull\s+request|code|repo)(?:\s+\S+)*|export\s+to\s+excel|upgrade\s+plan|pricing(?:\s+plans?)?)$/i;
    const classifyFinancial=obj=>{
      if (obj?.financial===true || obj?.risk_kind==='finance' || obj?.review?.kind==='finance') return true;
      if (obj?.financial===false) return false;
      const lbl=String(obj?.label || '');
      if (readOrQueryRe.test(lbl)) return false;
      return financeRe.test(lbl) || financeRe.test(obj?.review?.summary || '');
    };
    const openedTabIds=new Set();
    const trackedTabIds=new Set([tab.id]);
    const actDialogs=[];
    dailyActTabTrackers.set(tab.id,openedTabIds);
    let followedTabId=null;
    let preArmedResponse=null;
    const releasePreArmedResponse=()=>{preArmedResponse=null;};
    try {
    for (let i=completed.length;i<normalizedSteps.length;i++) {
      const guard=async()=>{
        if ((await chrome.storage.local.get(key+':cancel'))[key+':cancel']) throw Error('此网页请求已取消');
        const status=await browserPolicy(true);await markedTab(tab.id);
        return status;
      };
      const stepStatus=await guard();
      const accessMode=normalizeAccessMode(stepStatus?.access_mode);
      const step=normalizedSteps[i];
      const dispatchFormEvent=_opts?.structuredForm===true&&step.action==='dispatch_form_event';
      if (!dispatchFormEvent&&!DAILY_VALID_STEP_ACTIONS.includes(step.action)) throw Error('未知页面动作（支持：'+DAILY_VALID_STEP_ACTIONS.join('/')+'）');

      // Wave 1: Conditional step gating (if_exists / if_text) — silently skips when unmatched without poisoning batch.
      if (step.if_exists!==undefined || step.if_text!==undefined) {
        let condFrame=null;
        if (step.frame!=null && typeof resolveDailyContentFrame==='function') {
          condFrame=await resolveDailyContentFrame(tab,step.frame).catch(()=>null);
        } else {
          condFrame=(await contentFrames(tab.id).catch(()=>({accepted:[]}))).accepted.find(f=>f.id===0) || null;
        }
        let condIfExists=step.if_exists===true?(step.selector || step.ref || step.text || step.text_contains || true):step.if_exists;
        if (typeof condIfExists==='string' && condIfExists.includes('/')) {
          const parsedCondRef=await resolveDailyRef(tab.id,condIfExists).catch(()=>null);
          if (parsedCondRef?.ref) condIfExists=parsedCondRef.ref;
        }
        const condRes=await toolPage(tab.id,condFrame?.doc || null,{
          action:'check_condition',
          ...(step.if_exists!==undefined?{if_exists:condIfExists}:{}),
          ...(step.if_text!==undefined?{if_text:step.if_text}:{})
        },condFrame);
        if (condRes?.status==='needs_user_login') {
          releasePreArmedResponse();
          return beginDailyReview('login',tab,task,{doc:condFrame?.doc,completed});
        }
        if (condRes && condRes.matched===false) {
          releasePreArmedResponse();
          completed.push({action:step.action,status:'skipped',skipped:true,reason:condRes.reason || 'condition_not_matched'});
          await save({pending:false});
          continue;
        }
      }

      if (step.action==='wait_download') {
        const previous=completed.at(-1);
        const timeout=Math.min(30000,Math.max(500,Number(step.timeout_ms) || 10000));
        const deadline=Date.now()+timeout;
        let id=previous?.download_id;
        if (!Number.isInteger(id) && accessMode==='autonomous' && previous?.download_document &&
            Number.isFinite(previous.download_started_at)) {
          id=await correlateDailyDownload(tab,previous.download_document,previous.download_started_at,timeout);
        }
        if (!previous?.download_document || !Number.isInteger(id)) {
          return finish({ok:false,phase:'needs_review',status:'download_source_unverified',tab_id:tab.id,completed});
        }
        const evidence=await waitDailyDownload(tab,previous.download_document,id,Math.max(1,deadline-Date.now()));
        completed.push({action:'wait_download',status:'verified',evidence});
        await save({pending:false});
        continue;
      }
      // Wave 1: In-batch read-only extraction step (read / extract).
      if (step.action==='read' || step.action==='extract') {
        releasePreArmedResponse();
        try {
          let readRes;
          if (step.action==='read' && step.ref && !step.selector && !step.table) {
            const parsedReadRef=await resolveDailyRef(tab.id,step.ref);
            const rDoc=parsedReadRef.doc, rRef=parsedReadRef.ref;
            let knownF=parsedReadRef.frame;
            if (!knownF && rDoc?.startsWith('dom:')) {
              knownF=(await contentFrames(tab.id)).accepted.find(f=>f.doc===rDoc) || null;
            }
            const val=await toolPage(tab.id,rDoc || null,{action:'result_value',ref:rRef,allow_text_change:true},knownF);
            if (val?.status==='needs_user_login') return beginDailyReview('login',tab,task,{doc:rDoc,completed});
            readRes={action:'read',target:val.target || dailyTargetIdentity(tab,knownF,rRef),dispatched:false,status:'verified',...(step.key?{key:step.key}:{}),ref:step.ref,text:val.text,value:val.value};
          } else {
            const tf=typeof resolveDailyContentFrame==='function'
              ? await resolveDailyContentFrame(tab,step.frame)
              : (await contentFrames(tab.id)).accepted.find(f=>f.id===0);
            if (!tf) throw Error('target_not_found：工作页主文档不可用');
            const ext=await toolPage(tab.id,tf.doc,{
              action:'extract',
              selector:step.selector,
              table:step.table===true,
              max_items:step.max_items??50,
              max_text:Math.min(Number(step.max_text ?? step.limit ?? step.max_chars) || 16000,64000)
            },tf);
            if (ext?.status==='needs_user_login') return beginDailyReview('login',tab,task,{doc:tf.doc,completed});
            readRes={action:step.action,status:'verified',...(step.key?{key:step.key}:{}),text:ext.text,data:ext};
          }
          completed.push(readRes);
          await save({pending:false});
          continue;
        } catch(err) {
          if (step.optional===true && isOptionalRecoverableError(err)) {
            completed.push({action:step.action,status:'skipped',skipped:true,optional:true,reason:String(err.message || err).slice(0,200)});
            await save({pending:false});
            continue;
          }
          throw err;
        }
      }

      // Wave 1: Generic wait_response step (PerformanceObserver in-page bridge).
      if (step.action==='wait_response') {
        const spec=parseDailyResponseSpec(step);
        const armed=preArmedResponse && preArmedResponse.tabId===tab.id ? preArmedResponse : null;
        preArmedResponse=null;
        const sincePerfMs=(armed && Number.isFinite(armed.sincePerfMs) && armed.sincePerfMs>0)
          ? armed.sincePerfMs
          : await readDailyPagePerfNow(tab.id);
        try {
          const mf=(await contentFrames(tab.id)).accepted.find(f=>f.id===0) || null;
          const evidence=await toolPage(tab.id,mf?.doc || null,{
            action:'wait_response_perf',
            url_contains:spec.urlContains,
            url_regex:spec.urlRegexRaw,
            statuses:spec.statuses,
            status_range:spec.statusRange,
            timeout_ms:spec.timeoutMs,
            since_perf_ms:sincePerfMs
          },mf);
          if (evidence?.status==='needs_user_login') return beginDailyReview('login',tab,task,{doc:mf?.doc,completed});
          completed.push({action:'wait_response',status:'verified',evidence});
          await save({pending:false});
          continue;
        } catch(err) {
          if (step.optional===true && isOptionalRecoverableError(err)) {
            completed.push({action:'wait_response',status:'skipped',skipped:true,optional:true,reason:String(err.message || err).slice(0,200)});
            await save({pending:false});
            continue;
          }
          throw err;
        }
      }

      releasePreArmedResponse();
      if (normalizedSteps[i+1]?.action==='wait_response') {
        const baselinePerfMs=await readDailyPagePerfNow(tab.id);
        preArmedResponse={sinceTs:Date.now(),sincePerfMs:baselinePerfMs,tabId:tab.id};
      }

      if (['back','forward','reload'].includes(step.action)) {
        await save({pending:true});
        try {
          if (step.action==='back') await chrome.tabs.goBack(tab.id);
          else if (step.action==='forward') await chrome.tabs.goForward(tab.id);
          else await chrome.tabs.reload(tab.id);
        } catch(navErr) {
          // P2-25: Clean up pending:true on navigation failure so request_id is never permanently locked!
          await clearPreActionLock();
          if (step.optional===true && isOptionalRecoverableError(navErr)) {
            completed.push({action:step.action,status:'skipped',skipped:true,optional:true,reason:String(navErr.message || navErr).slice(0,200)});
            await save({pending:false});
            continue;
          }
          throw navErr;
        }
        completed.push({action:step.action,status:'verified'});
        await save({pending:false});
        continue;
      }
      const hasDirectTarget=Boolean(
        (typeof step.selector==='string' && step.selector.trim()) ||
        (typeof step.text==='string' && step.text.trim()) ||
        (typeof step.text_contains==='string' && step.text_contains.trim()) ||
        (Array.isArray(step.point_1000) && step.point_1000.length===2)
      );
      const parsedStepRef=await resolveDailyRef(tab.id,step.ref);
      let doc=parsedStepRef.doc;
      let ref=parsedStepRef.ref;
      if((!['wait','scroll','scroll_until'].includes(step.action) || step.ref) && !hasDirectTarget && (!doc || !ref))
        throw Error('请使用刚读取的元素 ref，或提供 selector / text / point_1000');
      let resolvedKnownFrame=parsedStepRef.frame;
      if ((step.frame!=null || step.document_id!=null) && typeof resolveDailyContentFrame==='function') {
        resolvedKnownFrame=await resolveDailyContentFrame(tab,step.document_id ?? step.frame);
        if (step.frame!=null && step.document_id!=null && (await resolveDailyContentFrame(tab,step.frame)).doc!==resolvedKnownFrame.doc)
          throw Error('frame_changed：框架与文档约束不一致');
        if (doc && doc!==resolvedKnownFrame.doc) throw Error('frame_changed：引用与指定文档不一致');
        doc=resolvedKnownFrame.doc;
      }
      let normalizedToRef=step.to_ref;
      if (typeof step.to_ref==='string' && step.to_ref.includes('/')) {
        const parsedToRef=await resolveDailyRef(tab.id,step.to_ref);
        if (parsedToRef.ref) normalizedToRef=parsedToRef.ref;
      }
      const args={
        action:step.action,
        ...(_opts?.structuredForm?{ordinary_form:true}:{}),
        run_id:task.run_id,
        value:String(step.value??'').slice(0,16000),
        ref,
        timeout_ms:step.timeout_ms,
        access_mode:accessMode,
        ...(step.selector?{selector:step.selector}:{}),
        ...(step.text?{text:step.text}:{}),
        ...(step.text_contains?{text_contains:step.text_contains}:{}),
        ...(Number.isInteger(step.nth)?{nth:step.nth}:{}),
        ...(step.direction?{direction:step.direction}:{}),
        ...(step.delta_x!==undefined?{delta_x:step.delta_x}:{}),
        ...(step.delta_y!==undefined?{delta_y:step.delta_y}:{}),
        ...(step.button?{button:step.button}:{}),
        ...(step.click_count!==undefined?{click_count:step.click_count}:{}),
        ...(Array.isArray(step.modifiers)?{modifiers:step.modifiers}:{}),
        ...(step.delay_ms!==undefined?{delay_ms:step.delay_ms}:{}),
        ...(step.append===true?{append:true}:{}),
        ...(step.drag_mode?{drag_mode:step.drag_mode}:{}),
        ...(normalizedToRef?{to_ref:normalizedToRef}:{}),
        ...(step.to_selector?{to_selector:step.to_selector}:{}),
        ...(Number.isInteger(step.max_scrolls)?{max_scrolls:step.max_scrolls}:{}),
        ...(Array.isArray(step.point_1000)?{point_1000:step.point_1000}:{}),
        ...(Array.isArray(step.to_point_1000)?{to_point_1000:step.to_point_1000}:{})
      };
      const grantKey='office-browser-approval:'+dailyRequestKey(task)+'-'+i;
      const isUploadStep=step.action==='upload' || step.action==='upload_files';
      const uploadPath=typeof step.path==='string' && step.path.trim() ? step.path.trim()
        : (typeof step.file_path==='string' && step.file_path.trim() ? step.file_path.trim() : null);
      const uploadPaths=Array.isArray(step.paths) && step.paths.length
        ? step.paths.map(p=>typeof p==='string'?p.trim():(typeof p?.path==='string'?p.path.trim():'')).filter(Boolean)
        : (uploadPath ? [uploadPath] : []);
      if (isUploadStep) uploadPaths.forEach(assertSafeLocalUploadPath);
      const isDomDoc=!doc || doc.startsWith('dom:');
      const isPointStep=Array.isArray(step.point_1000) && step.point_1000.length===2 && ['click','hover','drag','scroll'].includes(step.action);
      let cachedStepGrant=null;
      let dispatchedTarget=null;
      try {
      if (isDomDoc && !ref && !isPointStep && ['click','fill','select','press_key','drag','hover','upload','upload_files'].includes(step.action) &&
          (args.selector || args.text || args.text_contains)) {
        const frames=resolvedKnownFrame?[resolvedKnownFrame]:(await contentFrames(tab.id)).accepted;
        if(frames.length===1) {
          resolvedKnownFrame=frames[0];doc=resolvedKnownFrame.doc;
        } else {
          const choice=await dailyDirectChoices(tab,step,frames);
          if (choice.login) return beginDailyReview('login',tab,task,{doc:choice.login,completed});
          if (choice.candidates) return finish({ok:false,phase:completed.length?'needs_review':'rejected',tab_id:tab.id,completed,
            dispatched:false,error:'target_ambiguous：多个控件匹配，请使用候选 ref，或指定文档后使用 nth',...choice});
          resolvedKnownFrame=choice.frame;doc=choice.frame.doc;args.ref=ref=choice.ref;
        }
      }
      if (isDomDoc && !resolvedKnownFrame) {
        const framesInfo=await contentFrames(tab.id);
        resolvedKnownFrame=doc ? (framesInfo.accepted.find(f=>f.doc===doc) || null) : (framesInfo.accepted.find(f=>f.id===0) || null);
      }
      let identity=dailyTargetIdentity(tab,resolvedKnownFrame,ref);
      const checkForm=_opts?.checkForm;
      const blockForm=()=>finish({ok:false,phase:'pre_submit_check_required',dispatched:false,
        reason:'无法自动核验当前普通表单，请按原要求提供 pre_submit_check'});
      if (checkForm && (!dailyAutoFormPolicy(stepStatus) || step.action!=='click' || isPointStep || !isDomDoc ||
          resolvedKnownFrame?.id!==0 || resolvedKnownFrame.doc!==checkForm.doc || tab.url!==checkForm.url)) return blockForm();
      if (!['wait','scroll','scroll_until'].includes(step.action) && !isPointStep) {
        const item=await toolPage(tab.id,doc || resolvedKnownFrame?.doc || null,{action:'describe',intent:step.action,value:args.value,ref,
          ...(checkForm?{inspect_ordinary_submit:checkForm.url,inspect_fill_target:checkForm.fill}:{}),
          ...(args.selector?{selector:args.selector}:{}),...(args.text?{text:args.text}:{}),...(args.text_contains?{text_contains:args.text_contains}:{}),...(args.nth!=null?{nth:args.nth}:{}),access_mode:accessMode},resolvedKnownFrame);
        if(item.status==='needs_user_login')return beginDailyReview('login',tab,task,{doc:item.doc || doc,completed});
        if (checkForm && (!item.element_ref || !item.ordinary_submit_token || item.review || item.risk_kind ||
            item.destructive || classifyFinancial(item) || checkForm.labels.some(name=>name!==item.label))) return blockForm();
        if (checkForm) args.ordinary_submit_token=item.ordinary_submit_token;
        if (item.element_ref) args.ref=ref=item.element_ref;
        identity={...dailyTargetIdentity(tab,resolvedKnownFrame,ref),...(item.target || {}),name:item.label,role:item.kind || item.role,
          ...(item.observation_version!=null?{observation_version:item.observation_version}:{}),
          ...(item.observed_revision!=null?{edit_revision:item.observed_revision}:{})};
        const itemFinancial=classifyFinancial(item);
        const reviewApplies=!!item.review && reviewRequiredForMode(accessMode,itemFinancial);
        const fullUploadAllowed=isFullAccessMode(accessMode) && !reviewApplies;
        const loadUploadPaths=async paths=>{
          if (paths.length>20) throw Error('单次最多上传 20 个文件');
          const loaded=[];
          let sumBytes=0;
          for (const sp of paths) {
            const f=await readLocalUploadFile(sp,task.project_root);
            sumBytes+=f.bytes || 0;
            if (sumBytes>DAILY_LOCAL_UPLOAD_MAX_BYTES) throw Error('本地文件总大小超过日常页 16 MiB 上传上限，请改用 surface:"work" 上传');
            loaded.push(f);
          }
          if (loaded.length===1) args.file=loaded[0];
          args.files=loaded;
        };
        // Host-verified artifact or authorized local file path(s).
        if(isUploadStep && step._artifact && !reviewApplies) args.artifact=step._artifact;
        if(isUploadStep && !args.artifact && uploadPaths.length && fullUploadAllowed) {
          await loadUploadPaths(uploadPaths);
        }
        if (reviewApplies || isUploadStep && !args.artifact && !args.file && !args.files) {
          const grant=(await chrome.storage.session.get(grantKey))[grantKey];
          if(grant?.approved && grant.signature===signature && grant.label===item.label && grant.origin===item.origin) {
            if (reviewApplies && grant.reviewKey===await digestTask(item.review.context)) args.confirmedContext=item.review.context;
            if (isUploadStep && grant.upload) {
              if (step._artifact && grant.artifact?.sha256===step._artifact.sha256) args.artifact=step._artifact;
              else if (!step._artifact && grant.file) {
                assertSafeLocalUploadPath(grant.file.name);
                args.file=grant.file;
              }
              else if (uploadPaths.length && (grant.localPath===uploadPath || JSON.stringify(grant.localPaths)===JSON.stringify(uploadPaths))) {
                await loadUploadPaths(uploadPaths);
              }
            }
          }
        }
        if (isUploadStep && args.artifact && isDomDoc && !args.file) {
          if (args.artifact.bytes!=null && args.artifact.bytes<=DAILY_LOCAL_UPLOAD_MAX_BYTES && args.artifact.path) {
            args.file=await readLocalUploadFile(args.artifact.path,task.project_root);
          }
        }
        if(isUploadStep && !args.file && !args.files && !args.artifact) {
          const blocked=await globalThis.geminiOfficeReviewGuard?.daily(task,'review',completed);
          if(blocked)return finish(blocked);
          const file=step._artifact;
          const artifact=file && {filename:file.filename,bytes:file.bytes,sha256:file.sha256};
          await chrome.storage.session.set({[grantKey]:{signature,label:item.label,origin:item.origin,upload:true,
            ...(artifact?{artifact}:{}),...(uploadPath?{localPath:uploadPath}:{}),...(uploadPaths.length>1?{localPaths:uploadPaths}:{})}});
          return {ok:false,status:'needs_confirmation',message:'请在扩展面板确认上传到 '+item.origin+' 的文件',completed};
        }
      } else if (isPointStep) {
        const grant=(await chrome.storage.session.get(grantKey))[grantKey];
        if (grant?.approved && grant.signature===signature) {
          cachedStepGrant=grant;
          if (typeof grant.reviewContext==='string' && grant.reviewKey && await digestTask(grant.reviewContext)===grant.reviewKey) {
            args.confirmedContext=grant.reviewContext;
          }
        }
      }
      if (task.include_snapshot!==false && i===normalizedSteps.length-1 &&
          (['click','select','drag'].includes(step.action) || step.action==='press_key' && ['Enter','Space'].includes(globalThis.geminiOfficeFieldKey(args.value)?.label))) {
        const baseline=await toolPage(tab.id,resolvedKnownFrame?.id===0?resolvedKnownFrame.doc:null,{action:'brief'},resolvedKnownFrame?.id===0?resolvedKnownFrame:null).catch(()=>null);
        watch={baseline:baseline && JSON.stringify(baseline),baselineDomSig:baseline?.dom_sig ?? null};
        watchTabId=tab.id;
        actionWatches.set(watchTabId,watch);
      }
      const stepDialogPolicy=typeof resolveDailyDialogPolicy==='function' ? resolveDailyDialogPolicy(step,task) : null;
      const stepDialogs=[];
      const dispatchStep=async stepArgs=>{
        if (step.action==='wait' && step.expect) {
          return runDailyExpectation(tab.id,step.expect,guard);
        }
        const effectiveDoc=isDomDoc ? (doc || resolvedKnownFrame?.doc || (await contentFrames(tab.id)).accepted.find(f=>f.id===0)?.doc) : doc;
        const canMainRich=Boolean(step.action==='fill' && isDomDoc && globalThis.GeminiOfficeDomKernel?.setRichTextByMarker);
        if (step.action==='fill' && isDomDoc) await ensureDailyKernel(tab.id,effectiveDoc);
        const send=async()=>{
          const payload=canMainRich ? {...stepArgs,allow_main_bridge:true} : stepArgs;
          let downloadStartedAt;
          if (step.action==='click' && normalizedSteps[i+1]?.action==='wait_download' && resolvedKnownFrame?.id===0) {
            const frame=await dailyObservationFrame(tab);
            if (frame.login) return {status:'needs_user_login',doc:frame.doc};
            if (effectiveDoc!==frame.doc) throw Error('document_changed');
            payload.track_blob_download=true;
            if (accessMode==='autonomous') downloadStartedAt=Date.now();
          }
          if (checkForm) {
            // Refresh after any waits. The isolated script consumes the matching observation once.
            if (!dailyAutoFormPolicy(await getDesktopStatus(true).catch(()=>null)))
              return {phase:'pre_submit_check_required',dispatched:false};
            payload.action='checked_form_click';
          }
          const out=await toolPage(tab.id,effectiveDoc,payload,isDomDoc?resolvedKnownFrame:null);
          if (payload.track_blob_download && out?.blob_download) {
            const id=await startDailyBlobDownload(tab,effectiveDoc,out.blob_download);
            const {blob_download,...receipt}=out;
            return {...receipt,download_id:id,download_document:effectiveDoc};
          }
          if (downloadStartedAt && typeof out?.clicked==='string') {
            return {...out,download_started_at:downloadStartedAt,download_document:effectiveDoc};
          }
          if (out?.needs_main_rich_bridge===true && out.token) {
            const bridged=await runDailyMainRichFill(tab.id,effectiveDoc,out.token,stepArgs.value,stepArgs.append===true);
            if (bridged.ok) {
              return {
                value:String(bridged.value??'').slice(0,480),
                field_verified:true,
                rich_editor:bridged.kind || out.rich_editor,
                via:'main_world:'+(bridged.via || 'api'),
                ...(stepArgs.append?{appended:true}:{})
              };
            }
            if (bridged.fallback_isolated) {
              return toolPage(tab.id,effectiveDoc,{...stepArgs,allow_main_bridge:false},isDomDoc?resolvedKnownFrame:null);
            }
            const err=Error(bridged.error==='rich_editor_api_unavailable'
              ? 'rich_editor_api_unavailable：无法替换富文本编辑器（'+(bridged.kind || out.rich_editor)+'）内容'
              : 'field_value_unconfirmed：富文本编辑器（'+(bridged.kind || out.rich_editor)+'）输入后未读回预期文字');
            if (bridged.dispatched===false) err.beforeAction=true;
            throw err;
          }
          return out;
        };
        if (!isDomDoc || !DAILY_DIALOG_BRIDGE_ACTIONS.has(step.action)) return send();
        // Scoped MAIN-world alert/confirm/prompt bridge so JS dialogs never deadlock chrome.scripting.executeScript.
        return runWithDailyDialogBridge(tab.id,effectiveDoc,stepDialogPolicy,{step:stepDialogs,batch:actDialogs},send);
      };
      if (stepDialogPolicy && typeof setDailyDialogContext==='function') {
        setDailyDialogContext(tab.id,stepDialogPolicy,actDialogs,stepDialogs);
      }
      let result;
      let previousMatch=null;
      const openedCountBefore=openedTabIds.size;
      try {
      if (['click','press_key'].includes(step.action) && step.expect) previousMatch=await runDailyExpectation(tab.id,step.expect,guard,resolvedKnownFrame,true);
      const pendingStep={index:i,action:step.action,target:identity};
      if (step.action!=='wait') await save({pending:true,pending_step:pendingStep});
      try {
        if(step.action!=='wait')dispatchedTarget=identity;
        result=await dispatchStep(args);
      }
      catch (error) {if(error?.beforeAction){dispatchedTarget=null;await clearPreActionLock();}throw error;}
      if (checkForm && result?.dispatched===false) {
        dispatchedTarget=null;
        if(result.phase==='pre_submit_mismatch')
          return finish({ok:false,phase:result.phase,dispatched:false,reason:'提交前表单目标或上下文已变化'});
        return blockForm();
      }
      if(result?.status==='needs_user_login') {
        if (step.action!=='wait') await clearPreActionLock();
        const loginDoc=result.doc || (step.action==='wait' && step.expect ? (await resolveDailyRef(tab.id,step.expect.ref).catch(()=>({doc:''}))).doc : doc);
        return beginDailyReview('login',tab,task,{doc:loginDoc,completed});
      }
      if(result?.confirmation) {
        dispatchedTarget=null;
        await save({pending:false});
        const statusNow=await getDesktopStatus();
        const modeNow=normalizeAccessMode(statusNow?.access_mode ?? accessMode);
        const reviewKey=await digestTask(result.review.context);
        const financial=classifyFinancial(result);
        const grantApprovedMatch=!!(
          cachedStepGrant?.approved &&
          cachedStepGrant.signature===signature &&
          cachedStepGrant.label===result.label &&
          cachedStepGrant.origin===result.origin &&
          cachedStepGrant.reviewKey===reviewKey
        );
        if (!grantApprovedMatch && (reviewRequiredForMode(modeNow,financial) || financial ||
            result.destructive===true || result.risk_kind==='destructive' || result.review?.kind==='destructive')) {
          const blocked=await globalThis.geminiOfficeReviewGuard?.daily(task,'review',completed);
          if(blocked)return finish(blocked);
        }
        if (!reviewRequiredForMode(modeNow,financial) || grantApprovedMatch) {
          args.confirmedContext=result.review.context;
          args.access_mode=modeNow;
          await save({pending:true,pending_step:pendingStep});
          try {
            dispatchedTarget=identity;
            result=await dispatchStep(args);
          }
          catch (error) {if(error?.beforeAction){dispatchedTarget=null;await clearPreActionLock();}throw error;}
          if(result?.status==='needs_user_login') {
            await clearPreActionLock();
            return beginDailyReview('login',tab,task,{doc:result.doc || doc,completed});
          }
          if(result?.confirmation) {
            dispatchedTarget=null;
            await clearPreActionLock();
            throw Error('操作仍需确认或目标内容已变化，请重新观察');
          }
        } else {
          await chrome.storage.session.set({[grantKey]:{signature,label:result.label,origin:result.origin,
            summary:result.review.summary,reviewKey,financial,
            ...(isPointStep?{reviewContext:result.review.context}:{})}});
          if(financial) {
            return beginDailyReview('finance',tab,task,{doc,ref,grantKey,reviewKey,signature,label:result.label,
              summary:[result.label,result.review.summary].filter(Boolean).join(' · ')});
          }
          return {ok:false,status:'needs_confirmation',message:'请在扩展面板确认 '+result.label,completed};
        }
      }
      if(result?.confirmation) {
        await clearPreActionLock();
        throw Error('操作仍需确认或目标内容已变化，请重新观察');
      }
      } finally {
        if (typeof clearDailyDialogContext==='function') clearDailyDialogContext(tab.id);
      }
      if (stepDialogs.length) result={...result,dialogs:stepDialogs};
      if (step.action==='select' && !result.selection_verified)
        throw Error('selection_unconfirmed：选择后未读回请求的选项');
      const fieldVerified=result.field_verified===true || result.selection_verified===true ||
        step.action==='fill' && step.append!==true && result.value===args.value;
      if (step.action==='fill' && !fieldVerified) throw Error('field_value_unconfirmed：输入后未读回预期文字');
      if (step.expect && step.action!=='wait') {
        let evidence;
        try {evidence=await runDailyExpectation(tab.id,step.expect,guard,resolvedKnownFrame);}
        catch (error) {
          const target={...identity,...(result.target || {})};
          const pending_step={index:i,action:step.action,target};
          await save({pending:true,pending_step,dispatched:true});
          return {ok:false,phase:'needs_review',tab_id:tab.id,completed,pending_step,dispatched:true,target,error:String(error.message || error).slice(0,300)};
        }
        if(evidence?.status==='needs_user_login') {
          const pending_step={index:i,action:step.action,target:{...identity,...(result.target||{})}};
          await save({pending:true,pending_step,dispatched:true});
          return {ok:false,phase:'needs_review',status:'needs_user_login',completed,pending_step,dispatched:true,
            tab_id:tab.id,message:'操作已派发。完成身份验证后，请只读核对原操作的结果。'};
        }
        result={...result,evidence:{...evidence,...(previousMatch?{already_satisfied:true}:{})},status:previousMatch?'dispatched':'verified'};
      }
      else if (result.effect || step.action==='wait' || step.action==='scroll_until' ||
               step.action==='fill' && fieldVerified ||
               step.action==='select' && result.selection_verified===true ||
               isUploadStep && (args.artifact && result.size===args.artifact.bytes || args.file && result.filename===args.file.name ||
                 args.localFile && result.filename===args.localFile.filename ||
                 Array.isArray(args.files) && result.count===args.files.length ||
                 Array.isArray(args.localFiles) && result.count===args.localFiles.length))
        result={...result,status:'verified'};
      else result={...result,status:'dispatched'};
      result={...result,action:step.action,target:{...identity,...(result.target || {})},dispatched:step.action!=='wait',
        ...(result.effect && !result.evidence?{evidence:result.effect}:{}),
        ...(!result.evidence && step.action==='fill' && result.status==='verified'?{evidence:{observed_value:String(result.value).slice(0,500)}}:{})};
      completed.push(result);
      await save({pending:false});await chrome.storage.session.remove(grantKey);
      // Optional follow_new_tab when a step opens an authorized child tab (awaits async _blank/window.open creation).
      if (task.follow_new_tab===true || step.follow_new_tab===true) {
        if (openedTabIds.size===openedCountBefore && ['click','press_key'].includes(step.action)) {
          await waitForDailyOpenedTab(openedTabIds,openedCountBefore,step.follow_timeout_ms ?? task.follow_timeout_ms ?? 600);
        }
        if (openedTabIds.size>0) {
          const latestNewId=[...openedTabIds][openedTabIds.size-1];
          if (latestNewId!==tab.id) {
            try {
              const newTab=await waitForDailyFollowedTabReady(latestNewId,1200);
              if (newTab) {
                tab=newTab;
                followedTabId=newTab.id;
                if (!dailyActTabTrackers.has(newTab.id)) {
                  dailyActTabTrackers.set(newTab.id,openedTabIds);
                  trackedTabIds.add(newTab.id);
                }
              }
            } catch {}
          }
        }
      }
      } catch(stepErr) {
        if(stepErr?.code==='RUN_SOFT_STOPPED'){
          return finish({ok:false,phase:'run_soft_stopped',error_code:stepErr.code,tab_id:tab.id,completed,
            stopped_step:i,dispatched:Boolean(dispatchedTarget)&&stepErr.beforeAction!==true});
        }
        if(dispatchedTarget && !stepErr?.beforeAction){
          const pending_step={index:i,action:step.action,target:dispatchedTarget};
          await save({pending:true,pending_step,dispatched:true});
          return {ok:false,phase:'needs_review',completed,pending_step,dispatched:true,tab_id:tab.id,error:String(stepErr.message||stepErr).slice(0,300)};
        }
        if (step.optional===true && isOptionalRecoverableError(stepErr)) {
          await clearPreActionLock().catch(()=>{});
          completed.push({action:step.action,status:'skipped',skipped:true,optional:true,reason:String(stepErr.message || stepErr).slice(0,200)});
          await save({pending:false});
          continue;
        }
        throw stepErr;
      }
    }
    const openedTabs=[];
    for (const childId of openedTabIds) {
      try {
        const ct=await chrome.tabs.get(childId);
        if (ct && !ct.incognito && ct.url) {
          openedTabs.push({tab_id:ct.id,url:ct.url,title:ct.title || ''});
        }
      } catch {}
    }
    return finish({
      ok:true,completed,
      phase:completed.every(item=>item.status==='verified' || item.status==='skipped')?'completed':'dispatched',
      tab_id:task.tab_id,...(actDialogs.length?{dialogs:actDialogs}:{}),
      ...(openedTabs.length?{opened_tabs:openedTabs}:{}),
      ...(followedTabId!=null?{followed_tab_id:followedTabId}:{})
    });
    } finally {
      releasePreArmedResponse();
      dailyActTabWaiters.delete(openedTabIds);
      for (const tid of trackedTabIds) {
        if (dailyActTabTrackers.get(tid)===openedTabIds) dailyActTabTrackers.delete(tid);
        if (typeof clearDailyDialogContext==='function') clearDailyDialogContext(tid);
      }
    }
  });
  for (const k of queueKeys) browserQueues.set(k,current);
  try{return await current;} finally {
    const cleanupTabId=watchTabId ?? task.tab_id;
    if (watch && cleanupTabId!=null && actionWatches.get(cleanupTabId)===watch) {
      actionWatches.delete(cleanupTabId);
    }
    for (const k of queueKeys) if(browserQueues.get(k)===current) browserQueues.delete(k);
  }
}
