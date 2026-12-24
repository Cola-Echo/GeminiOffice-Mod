import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {closeSync,mkdirSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import net from 'node:net';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const office=fileURLToPath(new URL('../office/',import.meta.url));
const runtimeRoot=resolve(office,'..');
const server=fileURLToPath(new URL('./executor-server.mjs',import.meta.url));
export const MAX_PIPE_FRAME_BYTES=8*1024*1024;
const limit=MAX_PIPE_FRAME_BYTES;
const requestLimit=MAX_PIPE_FRAME_BYTES;

export const MIN_EXECUTOR_TIMEOUT_MS=5000;
export const MAX_EXECUTOR_WIRE_TIMEOUT_MS=630000;
export const DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS=145000;
export const HEAVY_EXECUTOR_WIRE_TIMEOUT_MS=630000;
export const EXECUTOR_CLIENT_READ_GRACE_MS=5000;
export const DEFAULT_EXECUTOR_REPLY_TIMEOUT_MS=DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS+EXECUTOR_CLIENT_READ_GRACE_MS;

const ENVELOPE_RPC_METHODS=new Set(['native_call','native_catalog','native_chunk','native_media','native_archive_receipt','execute_wave']);
const HEAVY_WRITER_TOOLS=new Set(['office.deliver','office.fill_template','office.resume','office.publish']);
const HEAVY_FILES_ACTIONS=new Set(['compress','extract','copy','move']);
const DYNAMIC_SCRIPT_TOOLS=new Set(['office.python_script','office.code_exec','office.code_check']);
export const DYNAMIC_SCRIPT_MIN_TIMEOUT_MS=160000;
export const DYNAMIC_SCRIPT_MAX_TIMEOUT_MS=360000;
export const DYNAMIC_SCRIPT_MARGIN_MS=30000;

export function resolveDynamicHeavyTimeoutMs(name,input) {
  if (name==='office.inspect' && input?.mode==='extract_to_file' && input.ocr===true && /\.pdf$/i.test(input.path)) return 240000;
  if (name==='office.subagent') {
    const act=String(input?.action || 'run').trim().toLowerCase();
    if (act==='run' && input?.async!==true) {
      const sec=Number(input?.timeout_seconds);
      const requestedMs=Number.isFinite(sec) && sec>0 ? Math.round(sec*1000) : 600000;
      return Math.min(HEAVY_EXECUTOR_WIRE_TIMEOUT_MS,Math.max(240000,requestedMs+20000));
    }
    return null;
  }
  if (DYNAMIC_SCRIPT_TOOLS.has(name)) {
    const sec=Number(input?.timeout_seconds);
    if (Number.isFinite(sec) && sec>120) {
      const requestedTimeoutMs=Math.round(sec*1000);
      return Math.min(DYNAMIC_SCRIPT_MAX_TIMEOUT_MS,Math.max(DYNAMIC_SCRIPT_MIN_TIMEOUT_MS,requestedTimeoutMs+DYNAMIC_SCRIPT_MARGIN_MS));
    }
    return null;
  }
  if (name==='office.exec_pty') {
    const yieldMs=Number(input?.yield_ms);
    if (Number.isFinite(yieldMs) && yieldMs>60000) {
      return Math.min(DYNAMIC_SCRIPT_MAX_TIMEOUT_MS,Math.max(DYNAMIC_SCRIPT_MIN_TIMEOUT_MS,Math.round(yieldMs)+DYNAMIC_SCRIPT_MARGIN_MS));
    }
    return null;
  }
  if (name==='office.batch' && Array.isArray(input?.steps)) {
    let best=null;
    for (const step of input.steps) {
      if (!step || typeof step.tool!=='string') continue;
      const full=step.tool.includes('.')?step.tool:'office.'+step.tool;
      if (full==='office.batch') continue;
      const sub=resolveDynamicHeavyTimeoutMs(full,step.args || step.arguments);
      if (sub!==null) best=best===null?sub:Math.max(best,sub);
    }
    return best;
  }
  return null;
}

function isHeavyWriterToolCall(name,input) {
  if (HEAVY_WRITER_TOOLS.has(name)) return true;
  if (name==='office.files' && HEAVY_FILES_ACTIONS.has(input?.action)) return true;
  if (name==='office.batch' && Array.isArray(input?.steps)) {
    return input.steps.some(step=>{
      if (!step || typeof step.tool!=='string') return false;
      const full=step.tool.includes('.')?step.tool:'office.'+step.tool;
      return full!=='office.batch' && isHeavyWriterToolCall(full,step.args || step.arguments);
    });
  }
  return false;
}

export function clampExecutorWireTimeoutMs(raw,fallback=DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS) {
  const n=Number(raw);
  if (!Number.isFinite(n) || n<=0) return fallback;
  return Math.max(MIN_EXECUTOR_TIMEOUT_MS,Math.min(MAX_EXECUTOR_WIRE_TIMEOUT_MS,Math.round(n)));
}

export function resolveExecutorClientTimeoutMs(method,args={},options={}) {
  if (method==='cancel_rpc') {
    return {wireTimeoutMs:MIN_EXECUTOR_TIMEOUT_MS,replyTimeoutMs:MIN_EXECUTOR_TIMEOUT_MS+EXECUTOR_CLIENT_READ_GRACE_MS};
  }
  const rawDeadline=options?.deadlineMs ?? options?.deadline_ms ??
    (ENVELOPE_RPC_METHODS.has(method)?args?.deadline_ms:undefined);
  const deadlineRemaining=rawDeadline!=null && rawDeadline!=='' && Number.isFinite(Number(rawDeadline))
    ? clampExecutorWireTimeoutMs(Math.max(1,Math.round(Number(rawDeadline)-Date.now())),MIN_EXECUTOR_TIMEOUT_MS)
    : null;
  let wireTimeoutMs;
  const explicitRaw=options?.timeoutMs ?? options?.timeout_ms;
  if (explicitRaw!=null && explicitRaw!=='') {
    wireTimeoutMs=clampExecutorWireTimeoutMs(explicitRaw,DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS);
  } else if (ENVELOPE_RPC_METHODS.has(method) && args?.timeout_ms!=null && args?.timeout_ms!=='') {
    // Contract A: Only inspect args.timeout_ms for envelope RPC methods, never for direct tool calls
    // (e.g. browser eval timeout_ms:500 is a tool argument, not an RPC deadline).
    wireTimeoutMs=clampExecutorWireTimeoutMs(args.timeout_ms,DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS);
  } else if (method==='native_call') {
    if (isHeavyWriterToolCall(args?.name,args?.arguments)) {
      wireTimeoutMs=HEAVY_EXECUTOR_WIRE_TIMEOUT_MS;
    } else {
      const dynamicMs=resolveDynamicHeavyTimeoutMs(args?.name,args?.arguments);
      wireTimeoutMs=dynamicMs!==null?dynamicMs:DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS;
    }
  } else {
    wireTimeoutMs=DEFAULT_EXECUTOR_WIRE_TIMEOUT_MS;
  }
  if (deadlineRemaining!==null) {
    wireTimeoutMs=Math.min(wireTimeoutMs,deadlineRemaining);
  }
  return {wireTimeoutMs,replyTimeoutMs:wireTimeoutMs+EXECUTOR_CLIENT_READ_GRACE_MS};
}

function resolveReplyTimerMs(value,explicitTimeoutMs) {
  const explicit=Number(explicitTimeoutMs);
  if (Number.isFinite(explicit) && explicit>0) {
    return Math.max(MIN_EXECUTOR_TIMEOUT_MS,Math.min(MAX_EXECUTOR_WIRE_TIMEOUT_MS+EXECUTOR_CLIENT_READ_GRACE_MS,Math.round(explicit)));
  }
  const wire=Number(value?.timeout_ms);
  if (Number.isFinite(wire) && wire>0) {
    return clampExecutorWireTimeoutMs(wire)+EXECUTOR_CLIENT_READ_GRACE_MS;
  }
  return DEFAULT_EXECUTOR_REPLY_TIMEOUT_MS;
}

export const WORK_PAGES_DRAIN_RE=/^(?:policy\.mjs|result-view\.mjs|image-wire\.mjs|tool-catalog\.mjs|office\/|cua-v2\/(?!qa\/).+|auto-insert\/(?:work-origin\.js|browser-dom-kernel\.js))/;

export function shouldDrainWorkPages(release) {
  return !release || !Array.isArray(release.files) || release.files.some(file=>
    WORK_PAGES_DRAIN_RE.test(String(file || '').replaceAll('\\','/')));
}

const hostCache=new Map();

// Matches BrowserPipe.cs:DeterministicSuffix() byte-for-byte.
export function pipeNameFor(runtimeDir=runtimeRoot,kind='executor') {
  const normalized=resolve(runtimeDir).replace(/[\\/]+$/,'').toLowerCase();
  const suffix=createHash('sha256').update(normalized+'|gemini-office-pipe-v2','utf8').digest('hex').toUpperCase().slice(0,16);
  if (kind==='work_pages' || kind==='workPages' || kind===true) return 'GeminiOfficeWorkPages-'+suffix;
  if (kind==='work_pages_mux') return 'GeminiOfficeWorkPagesMux-'+suffix;
  if (kind==='executor_mux') return 'GeminiOfficeExecutorMux-'+suffix;
  if (kind==='events') return 'GeminiOfficeEvents-'+suffix;
  return 'GeminiOfficeExecutor-'+suffix;
}

export async function nativeHost(directory=office) {
  const key=resolve(directory).toLowerCase();
  const cached=hostCache.get(key);
  if (cached) return cached;
  const manifest=JSON.parse(await readFile(join(directory,'com.gemini_office.folders.json'),'utf8'));
  if (typeof manifest.path!=='string' || resolve(dirname(manifest.path)).toLowerCase()!==key ||
      !/^ProjectFolderHost(?:-[0-9a-f]{12}-[0-9a-f]{12})?\.exe$/i.test(basename(manifest.path)))
    throw Error('无法核对本安装的命名管道组件');
  hostCache.set(key,manifest.path);
  return manifest.path;
}

export function frame(value) {
  const data=Buffer.from(JSON.stringify(value),'utf8');
  if (!data.length || data.length>limit) throw Error('本机执行回执超出传输容量');
  const header=Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header,data]);
}

// O(N) length-prefixed frame reader using a chunk queue (avoids O(N^2) per-64KB Buffer.concat).
export function readFrames(stream,receive,onError) {
  const chunks=[];
  let headOffset=0;
  let totalBytes=0;
  let errored=false;

  const peekUInt32LE=()=>{
    const first=chunks[0];
    if (first.length-headOffset>=4) return first.readUInt32LE(headOffset);
    const hdr=Buffer.allocUnsafe(4);
    let copied=0;
    for (let i=0;i<chunks.length && copied<4;i++) {
      const src=chunks[i];
      const start=i===0?headOffset:0;
      const take=Math.min(4-copied,src.length-start);
      src.copy(hdr,copied,start,start+take);
      copied+=take;
    }
    return hdr.readUInt32LE(0);
  };

  const consumeBytes=n=>{
    totalBytes-=n;
    let remaining=n;
    while (remaining>0 && chunks.length) {
      const first=chunks[0];
      const avail=first.length-headOffset;
      if (remaining<avail) {
        headOffset+=remaining;
        return;
      }
      remaining-=avail;
      chunks.shift();
      headOffset=0;
    }
  };

  const readPayloadBytes=length=>{
    consumeBytes(4);
    const first=chunks[0];
    if (first && first.length-headOffset>=length) {
      const slice=first.subarray(headOffset,headOffset+length);
      consumeBytes(length);
      return slice;
    }
    const parts=[];
    let remaining=length;
    while (remaining>0 && chunks.length) {
      const c=chunks[0];
      const avail=c.length-headOffset;
      if (remaining<avail) {
        parts.push(c.subarray(headOffset,headOffset+remaining));
        headOffset+=remaining;
        totalBytes-=remaining;
        remaining=0;
      } else {
        parts.push(headOffset===0?c:c.subarray(headOffset));
        chunks.shift();
        headOffset=0;
        totalBytes-=avail;
        remaining-=avail;
      }
    }
    return parts.length===1?parts[0]:Buffer.concat(parts,length);
  };

  const fail=error=>{
    if (errored) return;
    errored=true;
    chunks.length=0;
    headOffset=0;
    totalBytes=0;
    stream.destroy();
    onError(error);
  };

  stream.on('data',chunk=>{
    if (errored || !chunk || !chunk.length) return;
    try {
      chunks.push(chunk);
      totalBytes+=chunk.length;
      while (totalBytes>=4) {
        const length=peekUInt32LE();
        if (length<1 || length>limit) throw Error('本地执行数据帧无效');
        if (totalBytes<4+length) break;
        const payloadBuf=readPayloadBytes(length);
        const value=JSON.parse(payloadBuf.toString('utf8'));
        receive(value);
        if (errored || stream.destroyed) return;
      }
    } catch(error) {fail(error);}
  });
  stream.once('error',fail);
}

// Persistent multiplexed Windows Named Pipe client (N concurrent requests over 1 socket).
// Gracefully unrefs when idle so short-lived CLI commands exit cleanly, and transparently
// falls back to short-connection exchangePipe if the server does not expose a mux pipe.
const MUX_IDLE_CLOSE_MS=30000;
const muxClients=new Map();

async function probePipeOwner(targetPipeName) {
  if (!targetPipeName || typeof targetPipeName!=='string') return false;
  try {
    const names=await readdir('\\\\.\\pipe\\');
    const needle=targetPipeName.toLowerCase();
    return names.some(n=>String(n).toLowerCase()===needle);
  } catch {
    return true;
  }
}

export function createMultiplexedPipeClient(pipeName,{connectTimeoutMs=450,idleCloseMs=MUX_IDLE_CLOSE_MS,getHandshake=null,handshakeTimeoutMs=2000,aclPipeName=null,ownerCheck=null}={}) {
  const pipePath='\\\\.\\pipe\\'+pipeName;
  let socket=null;
  let connectPromise=null;
  let idleTimer=null;
  let closed=false;
  const pending=new Map(); // id -> { resolve, reject, timer, signal, onAbort, sent }

  async function resolvePreFlush(reason='pipe_closed') {
    let alive=true;
    try {
      alive=typeof ownerCheck==='function'
        ? Boolean(await ownerCheck())
        : await probePipeOwner(aclPipeName || pipeName);
    } catch {alive=true;}
    return {
      transport_error:alive?'no_mux':'no_owner',
      reason:reason || (alive?'pipe_closed':'no_owner')
    };
  }

  function clearIdleTimer() {
    if (idleTimer) {clearTimeout(idleTimer);idleTimer=null;}
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    if (!socket || pending.size>0 || closed) return;
    socket.unref?.();
    if (idleCloseMs>0) {
      idleTimer=setTimeout(()=>{
        if (pending.size===0) teardown('idle_timeout',false);
      },idleCloseMs);
      idleTimer.unref?.();
    }
  }

  function teardown(reason='pipe_closed',fromError=false) {
    clearIdleTimer();
    const cur=socket;
    socket=null;
    connectPromise=null;
    if (cur) {try {cur.destroy();} catch {}}
    if (pending.size>0) {
      const items=[...pending.values()];
      pending.clear();
      const errReason=fromError?reason:'pipe_closed';
      for (const item of items) {
        clearTimeout(item.timer);
        item.signal?.removeEventListener('abort',item.onAbort);
        if (item.sent) {
          item.resolve({
            transport_error:'uncertain',
            reason:errReason
          });
        } else {
          void resolvePreFlush(errReason).then(res=>item.resolve(res));
        }
      }
    }
  }

  function ensureConnected() {
    if (closed) return Promise.resolve({ok:false,reason:'closed'});
    if (socket && !socket.destroyed && socket.writable) return Promise.resolve({ok:true,socket});
    if (connectPromise) return connectPromise;
    connectPromise=(async()=>{
      let handshake=null;
      if (typeof getHandshake==='function') {
        try {
          handshake=await getHandshake();
        } catch(err) {
          connectPromise=null;
          return {ok:false,reason:err?.message || 'handshake_bootstrap_failed'};
        }
        if (!handshake || typeof handshake.token!=='string' || !handshake.token) {
          connectPromise=null;
          return {ok:false,reason:handshake?.reason || 'mux_auth_unavailable'};
        }
      }
      if (closed) {connectPromise=null;return {ok:false,reason:'closed'};}
      const targetPath=handshake?.pipeName?('\\\\.\\pipe\\'+handshake.pipeName):pipePath;
      return new Promise(resolveConn=>{
        let settled=false;
        let authed=!handshake;
        const sock=net.createConnection(targetPath);
        const finish=res=>{
          if (settled) return;
          settled=true;
          clearTimeout(ct);
          if (!res.ok) {
            connectPromise=null;
            try {sock.destroy();} catch {}
          }
          resolveConn(res);
        };
        const ct=setTimeout(()=>finish({ok:false,reason:authed?'connect_timeout':'handshake_timeout'}),handshake?connectTimeoutMs+handshakeTimeoutMs:connectTimeoutMs);
        ct.unref?.();
        sock.once('connect',()=>{
          readFrames(sock,msg=>{
            if (!authed) {
              if (msg?.mux_hello===true && msg?.ok===true) {
                authed=true;
                socket=sock;
                finish({ok:true,socket:sock});
              } else {
                finish({ok:false,reason:msg?.auth_error || 'mux_handshake_rejected'});
              }
              return;
            }
            const id=typeof msg?.req_id==='string'?msg.req_id:msg?.id;
            const entry=typeof id==='string'?pending.get(id):null;
            if (!entry) return;
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.signal?.removeEventListener('abort',entry.onAbort);
            if (pending.size===0) scheduleIdleClose();
            entry.resolve(msg);
          },err=>{
            if (!settled) finish({ok:false,reason:err?.message || err?.code || 'pipe_error'});
            else if (socket===sock) teardown(err?.message || err?.code || 'pipe_error',true);
          });
          sock.once('close',()=>{
            if (!settled) finish({ok:false,reason:'pipe_closed'});
            else if (socket===sock) teardown('pipe_closed',false);
          });
          if (handshake) {
            try {
              const hsId=randomUUID();
              sock.write(frame({op:'mux_hello',method:'mux_hello',id:hsId,req_id:hsId,token:handshake.token,pid:process.pid,version:1}));
            } catch(err) {
              finish({ok:false,reason:err?.message || 'handshake_write_failed'});
            }
          } else {
            socket=sock;
            finish({ok:true,socket:sock});
          }
        });
        sock.once('error',err=>{
          if (!settled) {
            finish({ok:false,reason:err?.code || err?.message || 'connect_error'});
          } else if (socket===sock) {
            teardown(err?.message || err?.code || 'pipe_error',true);
          }
        });
      });
    })();
    return connectPromise;
  }

  async function send(value,signal,{onTimeout,timeoutMs}={}) {
    signal?.throwIfAborted();
    if (closed) return {transport_error:'no_mux',reason:'closed'};
    const payload=frame(value);
    if (payload.length>requestLimit) return {transport_error:'refused',reason:'执行请求超过传输容量，尚未派发'};
    const conn=await ensureConnected();
    if (!conn.ok || !socket || socket.destroyed || !socket.writable) {
      return {transport_error:'no_mux',reason:conn.reason || 'connect_failed'};
    }
    signal?.throwIfAborted();
    const reqId=typeof value?.req_id==='string' && value.req_id ? value.req_id : value?.id;
    if (typeof reqId!=='string' || !reqId) return {transport_error:'no_mux',reason:'missing_id'};
    const replyTimeoutMs=resolveReplyTimerMs(value,timeoutMs);
    clearIdleTimer();
    socket.ref?.();
    return new Promise((resolveReply,rejectReply)=>{
      const entry={
        sent:false,
        signal,
        resolve:resolveReply,
        reject:rejectReply,
        timer:null,
        onAbort:null
      };
      const removeAndIdle=()=>{
        pending.delete(reqId);
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort',entry.onAbort);
        if (pending.size===0) scheduleIdleClose();
      };
      entry.onAbort=()=>{
        if (!pending.has(reqId)) return;
        removeAndIdle();
        rejectReply(signal.reason || Error('本机请求已取消'));
      };
      entry.timer=setTimeout(()=>{
        if (!pending.has(reqId)) return;
        if (entry.sent && typeof onTimeout==='function') {
          try {onTimeout();} catch {}
        }
        removeAndIdle();
        rejectReply(Object.assign(Error('本机执行通道超时'),{code:'ETIMEDOUT'}));
      },replyTimeoutMs);
      entry.timer.unref?.();
      signal?.addEventListener('abort',entry.onAbort,{once:true});
      pending.set(reqId,entry);
      if (!socket || socket.destroyed || !socket.writable) {
        if (pending.has(reqId)) {
          removeAndIdle();
          void resolvePreFlush('pipe_not_writable').then(resolveReply);
        }
        teardown('pipe_not_writable',false);
        return;
      }
      try {
        socket.write(payload,writeErr=>{
          if (!writeErr) {
            entry.sent=true;
            return;
          }
          const errReason=writeErr?.code || writeErr?.message || 'write_error';
          if (pending.has(reqId)) {
            const wasSent=entry.sent;
            removeAndIdle();
            if (wasSent) {
              resolveReply({transport_error:'uncertain',reason:errReason});
            } else {
              void resolvePreFlush(errReason).then(resolveReply);
            }
          }
          teardown(errReason,true);
        });
      } catch(err) {
        const errReason=err?.code || err?.message || 'write_error';
        if (pending.has(reqId)) {
          const wasSent=entry.sent;
          removeAndIdle();
          if (wasSent) {
            resolveReply({transport_error:'uncertain',reason:errReason});
          } else {
            void resolvePreFlush(errReason).then(resolveReply);
          }
        }
        teardown(errReason,true);
      }
    });
  }

  function sendNoWait(value) {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(frame(value));
      return true;
    } catch {return false;}
  }

  function close() {
    closed=true;
    teardown('client_closed',false);
  }

  return {
    send,
    sendNoWait,
    close,
    get connected() {return Boolean(socket && !socket.destroyed && socket.writable);},
    get inFlight() {return pending.size;}
  };
}

function getMuxClient(pipeName,aclPipeName=null) {
  let client=muxClients.get(pipeName);
  if (!client) {
    const getHandshake=aclPipeName ? async()=>{
      const authId=randomUUID();
      const authRes=await exchangePipe(
        aclPipeName,
        {id:authId,req_id:authId,method:'mux_auth',timeout_ms:MIN_EXECUTOR_TIMEOUT_MS,args:{}},
        undefined,
        {timeoutMs:MIN_EXECUTOR_TIMEOUT_MS+EXECUTOR_CLIENT_READ_GRACE_MS}
      ).catch(()=>null);
      const r=authRes?.result;
      if (r?.ok && typeof r.mux_token==='string' && r.mux_token && typeof r.mux_pipe==='string' && r.mux_pipe) {
        return {pipeName:r.mux_pipe,token:r.mux_token,pid:r.pid ?? null};
      }
      return {reason:authRes?.transport_error || 'mux_disabled'};
    } : null;
    client=createMultiplexedPipeClient(pipeName,{getHandshake,aclPipeName});
    muxClients.set(pipeName,client);
  }
  return client;
}

export function closeExecutorConnections() {
  for (const client of muxClients.values()) {
    try {client.close();} catch {}
  }
  muxClients.clear();
}

// Direct 1-request / 1-reply Windows Named Pipe exchange (<2ms warm, zero .NET spawn).
// Matches BrowserPipe.Listen() single-request Disconnect() protocol.
export function exchangePipe(pipeName,value,signal,{onTimeout,timeoutMs}={}) {
  signal?.throwIfAborted();
  const payload=frame(value);
  if (payload.length>requestLimit) return Promise.resolve({transport_error:'refused',reason:'执行请求超过传输容量，尚未派发'});
  const pipePath='\\\\.\\pipe\\'+pipeName;
  const replyTimeoutMs=resolveReplyTimerMs(value,timeoutMs);
  return new Promise((resolveReply,reject)=>{
    let settled=false,connected=false,sent=false;
    const socket=net.createConnection(pipePath);
    const finish=(err,reply)=>{
      if (settled) return;
      settled=true;
      clearTimeout(connectTimer);
      clearTimeout(replyTimer);
      signal?.removeEventListener('abort',abort);
      try {socket.destroy();} catch {}
      if (err) reject(err); else resolveReply(reply);
    };
    const abort=()=>finish(signal.reason || Error('本机请求已取消'));
    const connectTimer=setTimeout(()=>{
      if (!connected) finish(null,{transport_error:'busy',reason:'pipe_connect_timeout'});
    },1200).unref();
    const replyTimer=setTimeout(()=>{
      if (sent && typeof onTimeout==='function') {
        try {onTimeout();} catch {}
      }
      finish(Object.assign(Error('本机执行通道超时'),{code:'ETIMEDOUT'}));
    },replyTimeoutMs).unref();
    signal?.addEventListener('abort',abort,{once:true});

    socket.once('connect',()=>{
      connected=true;
      clearTimeout(connectTimer);
      sent=true;
      socket.write(payload);
    });
    readFrames(socket,v=>finish(null,v),err=>{
      if (settled) return;
      if (!sent) {
        const code=err?.code || '';
        if (code==='ENOENT' || code==='ECONNREFUSED') {
          finish(null,{transport_error:'no_owner',reason:code});
        } else if (code==='EBUSY' || code==='EAGAIN') {
          finish(null,{transport_error:'busy',reason:code});
        } else {
          finish(null,{transport_error:'refused',reason:err.message || code});
        }
      } else {
        finish(null,{transport_error:'uncertain',reason:err.message || err.code || 'pipe_error'});
      }
    });
    socket.once('close',()=>{
      if (!settled) {
        finish(null,{transport_error:sent?'uncertain':'no_owner',reason:'pipe_closed'});
      }
    });
  });
}

// Legacy host-spawn fallback used only when draining an older ModuleVersionId installation.
function exchangeViaHost(host,value,signal,workPages=false,{timeoutMs}={}) {
  signal?.throwIfAborted();
  const payload=frame(value);
  if (payload.length>requestLimit) throw Error('执行请求过大');
  const replyTimeoutMs=resolveReplyTimerMs(value,timeoutMs);
  return new Promise((resolveReply,reject)=>{
    const child=spawn(host,[workPages?'--work-pages-client':'--executor-client'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
    let settled=false;
    const finish=(err,reply)=>{
      if (settled) return;
      settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if (err) {child.kill();reject(err);} else resolveReply(reply);
    };
    const abort=()=>finish(signal.reason || Error('本机请求已取消'));
    const timer=setTimeout(()=>finish(Object.assign(Error('本机执行通道超时'),{code:'ETIMEDOUT'})),replyTimeoutMs).unref();
    signal?.addEventListener('abort',abort,{once:true});
    child.once('error',err=>finish(err));
    child.once('close',()=>finish(Error('本机执行通道已关闭，请查原请求')));
    child.stdin.once('error',err=>finish(err));
    readFrames(child.stdout,v=>finish(null,v),err=>finish(err));
    child.stdin.end(payload);
  });
}

function startupErrFile(workPages) {
  return join(office,workPages?'.work-pages-startup.err':'.executor-startup.err');
}

function startServer(workPages) {
  let errFd='ignore';
  try {
    errFd=openSync(startupErrFile(workPages),'w');
  } catch {
    errFd='ignore';
  }
  try {
    const child=spawn(process.execPath,workPages?[server,'--work-pages']:[server],{
      detached:true,
      stdio:['ignore','ignore',errFd],
      windowsHide:true
    });
    child.on('error',()=>{});
    child.unref();
  } finally {
    if (typeof errFd==='number') {
      try {closeSync(errFd);} catch {}
    }
  }
}

export async function callExecutor(method,args={},signal,workPages=false,options={}) {
  const pipeName=pipeNameFor(runtimeRoot,workPages?'work_pages':'executor');
  const muxPipeName=pipeNameFor(runtimeRoot,workPages?'work_pages_mux':'executor_mux');
  const allowMux=options?.multiplex!==false && process.env.GEMINI_OFFICE_DISABLE_PIPE_MUX!=='1' &&
    method!=='shutdown' && method!=='drain';
  const id=randomUUID();
  const {wireTimeoutMs,replyTimeoutMs}=resolveExecutorClientTimeoutMs(method,args,options);
  const rawDeadline=options?.deadlineMs ?? options?.deadline_ms ??
    (ENVELOPE_RPC_METHODS.has(method)?args?.deadline_ms:undefined);
  const computedDeadline=Date.now()+wireTimeoutMs;
  const reqDeadlineMs=rawDeadline!=null && rawDeadline!=='' && Number.isFinite(Number(rawDeadline))
    ? Math.min(computedDeadline,Math.round(Number(rawDeadline)))
    : computedDeadline;
  const request={id,req_id:id,method,timeout_ms:wireTimeoutMs,deadline_ms:reqDeadlineMs,args};
  let cancelSent=false;
  const cancel=()=>{
    if (cancelSent || method==='cancel_rpc') return;
    cancelSent=true;
    // Checkpoint cancellation before the next order, including while the
    // independent native cancellation request is starting its connection.
    if(method==='browser_workflow' && Array.isArray(args.values)) {
      const stateBase=process.env.GEMINI_OFFICE_STATE || join(office,'..','office-jobs');
      const dir=join(stateBase,'.rpc-cancellations');
      try {mkdirSync(dir,{recursive:true});writeFileSync(join(dir,id),'',{flag:'wx'});} catch {}
    }
    void (async()=>{
      const payload={id:randomUUID(),method:'cancel_rpc',timeout_ms:MIN_EXECUTOR_TIMEOUT_MS,args:{id}};
      const mux=allowMux?muxClients.get(muxPipeName):null;
      if (mux?.connected && mux.sendNoWait(payload)) return;
      let res=await exchangePipe(pipeName,payload,undefined,{timeoutMs:MIN_EXECUTOR_TIMEOUT_MS+EXECUTOR_CLIENT_READ_GRACE_MS}).catch(()=>null);
      for (const wait of [80,180,350]) {
        if (!res || res.transport_error!=='busy') break;
        await delay(wait).catch(()=>{});
        res=await exchangePipe(pipeName,payload,undefined,{timeoutMs:MIN_EXECUTOR_TIMEOUT_MS+EXECUTOR_CLIENT_READ_GRACE_MS}).catch(()=>null);
      }
    })();
  };
  const pipeOpts={onTimeout:cancel,timeoutMs:replyTimeoutMs};
  signal?.throwIfAborted();
  signal?.addEventListener('abort',cancel,{once:true});
  try {
    let reply=null;
    if (allowMux) {
      const muxReply=await getMuxClient(muxPipeName,pipeName).send(request,signal,pipeOpts);
      if (muxReply?.transport_error!=='no_mux') reply=muxReply;
    }
    if (!reply) {
      reply=await exchangePipe(pipeName,request,signal,pipeOpts);
    }
    if (reply.transport_error==='busy') {
      for (const wait of [90,180,320,500]) {
        await delay(wait,undefined,{signal});
        reply=await exchangePipe(pipeName,request,signal,pipeOpts);
        if (reply.transport_error!=='busy') break;
      }
    }
    if (reply.transport_error==='no_owner' && method!=='shutdown') {
      startServer(workPages);
      const backoffs=[80,120,180,250,350,450,550,650,750,850,1000,1000,1000,1300];
      for (let attempt=0; attempt<backoffs.length && (reply.transport_error==='no_owner' || reply.transport_error==='busy'); attempt++) {
        await delay(backoffs[attempt],undefined,{signal});
        // Direct pipe issues no_owner/busy only before writing the request to the pipe.
        reply=await exchangePipe(pipeName,request,signal,pipeOpts);
      }
    }
    if (reply.transport_error) {
      let extra='';
      if (reply.transport_error==='no_owner') {
        try {
          const rawErr=readFileSync(startupErrFile(workPages),'utf8').trim();
          if (rawErr) extra=' ('+rawErr.split(/\r?\n/).slice(0,4).join(' | ').slice(0,320)+')';
        } catch {}
      }
      throw Error('本机执行通道 '+reply.transport_error+' '+(reply.reason || '')+extra);
    }
    if (reply.id!==id || !reply.result) throw Error('本机执行回执与原请求不匹配');
    return reply.result;
  } finally {signal?.removeEventListener('abort',cancel);}
}

// An update probes the existing owner directly. It must never start another one.
export async function drainInstallation(root,workPages=false,{requestImpl=null,deadlineMs=95000}={}) {
  closeExecutorConnections();
  let request=requestImpl;
  if (!request) {
    const host=await nativeHost(join(root,'office'));
    const pipeSrc=await readFile(join(root,'office','BrowserPipe.cs'),'utf8').catch(()=>'');
    const usesV2Pipe=pipeSrc.includes('gemini-office-pipe-v2');
    const pipeName=pipeNameFor(root,workPages?'work_pages':'executor');
    request=(method,sig)=>usesV2Pipe
      ? exchangePipe(pipeName,{id:randomUUID(),method,args:{}},sig)
      : exchangeViaHost(host,{id:randomUUID(),method,args:{}},sig,workPages);
  }
  const deadline=AbortSignal.timeout(deadlineMs);
  let draining=false;
  for (;;) {
    const ping=await request('ping',deadline);
    if (ping.transport_error==='no_owner') return;
    if (ping.transport_error==='busy' || ping.transport_error==='uncertain' || (draining && ping.transport_error==='refused')) {
      // Transient busy or shutdown-race pipe error: retry read-only probe until owner exits.
      await delay(240,undefined,{signal:deadline});
      continue;
    }
    if (!ping.result?.ok) throw Error('无法确认当前执行服务状态');
    if (!draining) {
      const reply=await request('drain',deadline);
      if (reply.transport_error==='no_owner') return;
      if (reply.transport_error==='busy' || reply.transport_error==='uncertain') {
        await delay(240,undefined,{signal:deadline});
        continue;
      }
      if (reply.result?.draining) draining=true;
      else if (ping.result.active===0) {
        // Releases preceding the drain protocol accept shutdown when idle.
        const last=await request('ping',deadline);
        if (last.transport_error==='no_owner') return;
        if (last.result?.active===0) {
          const shut=await request('shutdown',deadline);
          if (shut.transport_error==='no_owner') return;
          if (!shut.transport_error) draining=true;
        }
      }
    }
    await delay(240,undefined,{signal:deadline});
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url && process.argv[2]==='--health') {
  const result=await callExecutor('ping',{},AbortSignal.timeout(15000));
  if(!result?.ok || result.draining)throw Error('本机办公执行服务尚未就绪');
  console.log(JSON.stringify({
    ok:true,
    pid:result.pid,
    version:result.version ?? null,
    build_hash:result.build_hash ?? null,
    started_at:result.started_at ?? null
  }));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url && process.argv[2]==='--window-continuation') {
  let input='';
  for await(const chunk of process.stdin) {
    input+=chunk;
    if(input.length>16384) throw Error('窗口续作参数过长');
  }
  const reply=await callExecutor('window_continuation',JSON.parse(input),AbortSignal.timeout(28500));
  process.stdout.write(JSON.stringify(reply));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url && process.argv[2]==='--drain') {
  const root=process.argv[3] || resolve(office,'..');
  const release=process.argv[4] && JSON.parse((await readFile(process.argv[4],'utf8')).replace(/^\uFEFF/,''));
  await drainInstallation(root);
  // The independent Edge owner keeps live tabs and element handles during
  // desktop, chat adapter and gateway updates. Drain it when its implementation changes.
  const pageOwnerChanged=shouldDrainWorkPages(release);
  if (pageOwnerChanged) {
    const implementation=await readFile(join(root,'office','ProjectFolderHost.cs'),'utf8').catch(()=>'');
    if (implementation.includes('--work-pages-transport')) await drainInstallation(root,true);
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url && process.argv[2]==='--reload-extension') {
  const root=process.argv[3] || resolve(office,'..');
  const version=process.argv[4] || '';
  const challenge=process.argv[5] || '';
  const brand=process.argv[6] || '';
  const pipeName=pipeNameFor(root,'executor');
  const reply=await exchangePipe(pipeName,{
    id:randomUUID(),
    method:'reload_extension',
    args:{version,update_request:challenge,browser_brand:brand,reason:'install_update'}
  },AbortSignal.timeout(4000),{timeoutMs:4000}).catch(()=>({transport_error:'no_owner'}));
  if (reply?.result?.ok) {
    console.log(JSON.stringify({ok:true,delivered_clients:Number(reply.result.delivered_clients) || 0}));
  } else {
    console.log(JSON.stringify({ok:false,delivered_clients:0,reason:reply?.transport_error || reply?.result?.error || 'no_owner'}));
  }
}
