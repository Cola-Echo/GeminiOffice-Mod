import {createHash,randomUUID} from 'node:crypto';
import {link,open,readFile,rename,unlink,mkdir,writeFile} from 'node:fs/promises';
import {existsSync,watch} from 'node:fs';
import {basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const cancelListeners=new Map();

function cancelKey(file) {
  return process.platform==='win32'?String(file).toLowerCase():String(file);
}

function notifyCancelListeners(file) {
  const listeners=cancelListeners.get(cancelKey(file));
  if (!listeners || !listeners.size) return;
  for (const fn of [...listeners]) {
    try {fn();} catch {}
  }
}

async function safeUnlinkTmp(file) {
  for (let attempt=0; attempt<3; attempt++) {
    try {
      await unlink(file);
      return;
    } catch(error) {
      if (error?.code==='ENOENT') return;
      if (['EPERM','EBUSY','EACCES'].includes(error?.code)) {
        if (attempt<2) {
          await new Promise(resolve=>setTimeout(resolve,15*(attempt+1)));
          continue;
        }
        return;
      }
      throw error;
    }
  }
}

function location(root,id,domain,sessionId) {
  if (typeof id!=='string' || !/^[\p{L}\p{N}_-]{1,80}$/u.test(id)) throw Error('批次需要稳定的 request_id');
  const dir=join(process.env.GEMINI_OFFICE_STATE || fileURLToPath(new URL('../office-jobs/',import.meta.url)),domain);
  const identity=[String(root || '').toLowerCase(),id];
  const digest=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const scoped=typeof sessionId==='string' && sessionId && sessionId!=='default';
  const key=digest(scoped?[...identity,sessionId]:identity);
  return {dir,file:join(dir,key+'.json'),cancel:join(dir,key+'.cancel'),
    legacyFile:scoped?join(dir,digest(identity)+'.json'):null};
}

function legacyReceipt(loc,id) {
  if (loc.legacyFile && existsSync(loc.legacyFile) && !existsSync(loc.file))
    return {ok:false,phase:'needs_review',request_id:id,reason:'legacy_unscoped_receipt',
      next:'旧版同号批次缺少会话归属。请核对原交付；独立的新任务可使用新编号。'};
  return null;
}

async function read(file) {
  for (let attempt=0; attempt<6; attempt++) {
    try {
      const raw=(await readFile(file,'utf8')).replace(/^\uFEFF/,'');
      if (!raw.trim()) throw new SyntaxError('empty_receipt');
      return JSON.parse(raw);
    } catch(error) {
      if (error.code==='ENOENT') return {ok:false,phase:'not_found'};
      const transient=error instanceof SyntaxError || ['EPERM','EBUSY','EACCES'].includes(error?.code);
      if (transient && attempt<5) {
        await new Promise(resolve=>setTimeout(resolve,20*(attempt+1)));
        continue;
      }
      return {ok:false,phase:'needs_review',error:'批次回执尚不可读，请按原编号核对'};
    }
  }
  return {ok:false,phase:'needs_review',error:'批次回执尚不可读，请按原编号核对'};
}
export async function batchStatus(args,domain='.batches',sessionId=null) {
  const loc=location(args.project_root,args.request_id,domain,sessionId);
  const legacy=legacyReceipt(loc,args.request_id);
  if (legacy) return legacy;
  const current=await read(loc.file);
  if (args.action==='cancel' && !['completed','not_found'].includes(current.phase)) {
    await mkdir(loc.dir,{recursive:true});
    await writeFile(loc.cancel,'');
    notifyCancelListeners(loc.cancel);
    return {...current,cancellation_requested:true};
  }
  return current;
}

function stepSignature(steps) {
  return createHash('sha256').update(JSON.stringify(steps,(_,v)=>
    v && typeof v==='object' && !Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex');
}

export async function beginBatch(args,domain='.batches',delivery=null,sessionId=null) {
  if (!args.request_id) return null;
  const loc=location(args.project_root,args.request_id,domain,sessionId);
  const legacy=legacyReceipt(loc,args.request_id);
  if (legacy) return {existing:legacy};
  const signature=stepSignature(delivery?.steps || args.steps);
  const base={request_id:args.request_id,signature,...(delivery?{signature_version:2}:{})};
  await mkdir(loc.dir,{recursive:true});
  const initialJson=JSON.stringify({...base,ok:false,phase:'needs_review',results:[]});
  const initTmp=loc.file+'.'+randomUUID()+'.init.tmp';
  let created=false;
  try {
    const fd=await open(initTmp,'wx',0o600);
    try {await fd.writeFile(initialJson);await fd.sync();} finally {await fd.close();}
    try {
      await link(initTmp,loc.file);
      created=true;
    } catch(error) {
      if (error.code==='EEXIST') {
        const prior=await read(loc.file);
        const expected=delivery && !prior.signature_version?stepSignature(args.steps):signature;
        if (prior.signature && prior.signature!==expected) throw Error('原批次编号已经绑定不同步骤');
        if (delivery && prior.signature && prior.results) await delivery.verify(prior.results);
        return {existing:{...prior,replayed_receipt:true}};
      }
      if (!['EXDEV','ENOTSUP','EPERM','EACCES'].includes(error.code)) throw error;
    }
  } finally {
    await safeUnlinkTmp(initTmp);
  }
  if (!created) {
    let handle;
    try {handle=await open(loc.file,'wx',0o600);}
    catch(error) {
      if (error.code!=='EEXIST') throw error;
      const prior=await read(loc.file);
      const expected=delivery && !prior.signature_version?stepSignature(args.steps):signature;
      if (prior.signature && prior.signature!==expected) throw Error('原批次编号已经绑定不同步骤');
      if (delivery && prior.signature && prior.results) await delivery.verify(prior.results);
      return {existing:{...prior,replayed_receipt:true}};
    }
    try {
      await handle.writeFile(initialJson);
      await handle.sync();
    } finally {await handle.close();}
  }
  return {
    cancelled:()=>existsSync(loc.cancel),
    watchCancel(onCancel) {
      if (typeof onCancel!=='function') return ()=>{};
      let fired=false;
      const trigger=()=>{
        if (fired) return;
        fired=true;
        cleanup();
        try {onCancel();} catch {}
      };
      const key=cancelKey(loc.cancel);
      const cancelName=basename(loc.cancel).toLowerCase();
      let watcher=null;
      let fallbackTimer=null;
      let cleaned=false;
      const cleanup=()=>{
        if (cleaned) return;
        cleaned=true;
        const set=cancelListeners.get(key);
        if (set) {
          set.delete(trigger);
          if (!set.size) cancelListeners.delete(key);
        }
        if (watcher) {
          try {watcher.close();} catch {}
          watcher=null;
        }
        if (fallbackTimer) {
          clearInterval(fallbackTimer);
          fallbackTimer=null;
        }
      };
      if (existsSync(loc.cancel)) {
        trigger();
        return cleanup;
      }
      let set=cancelListeners.get(key);
      if (!set) {
        set=new Set();
        cancelListeners.set(key,set);
      }
      set.add(trigger);
      try {
        watcher=watch(loc.dir,{persistent:false},(_eventType,filename)=>{
          if (!filename || String(filename).toLowerCase()===cancelName) {
            if (existsSync(loc.cancel)) trigger();
          }
        });
        watcher.on('error',()=>{});
      } catch {}
      fallbackTimer=setInterval(()=>{
        if (existsSync(loc.cancel)) trigger();
      },500);
      fallbackTimer.unref?.();
      return cleanup;
    },
    async save(state) {
      const result={...base,...state};
      const tmp=loc.file+'.'+randomUUID()+'.tmp';
      try {
        const fd=await open(tmp,'wx',0o600);
        try {await fd.writeFile(JSON.stringify(result));await fd.sync();} finally {await fd.close();}
        for (let attempt=0;;attempt++) {
          try {await rename(tmp,loc.file);break;}
          catch(error) {
            if (attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
            await new Promise(resolve=>setTimeout(resolve,15*(attempt+1)));
          }
        }
      } finally {await safeUnlinkTmp(tmp);}
      return result;
    }
  };
}
