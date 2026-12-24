// Wave 3: Dynamic External MCP Server Federation (Section 5.3.3 & Conflict 5).
// Strictly decoupled from local-schema.js static fingerprints: external tools live ONLY
// in runtime discovery/dispatch under the `ext.<server>.<tool>` namespace with explicit
// allowlist, timeout, crash auto-restart, and circuit breaker protection.
import {execFile,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createRunJournal} from './run-journal.mjs';
import {readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual,promisify} from 'node:util';
import {EXTERNAL_TOOL_RE} from '../tool-catalog.mjs';
import {isCloudMetadataHost,isLanHost,isLanTargetAllowed,isLoopbackHost} from '../policy.mjs';

const execFileAsync=promisify(execFile);
const defaultRuntimeDir=fileURLToPath(new URL('../',import.meta.url));
const SERVER_NAME_RE=/^[a-z0-9][a-z0-9_-]{0,31}$/i;
const REMOTE_TOOL_NAME_RE=/^[A-Za-z0-9_.-]{1,64}$/;
export const DEFAULT_CALL_TIMEOUT_MS=120_000;
export const MAX_CALL_TIMEOUT_MS=610_000;
const DEFAULT_DISCOVER_TIMEOUT_MS=8_000;
const DEFAULT_BREAKER_THRESHOLD=3;
const DEFAULT_BREAKER_COOLDOWN_MS=30_000;
const MAX_STDIO_BUFFER_BYTES=8*1024*1024;
const DISCOVERY_TTL_MS=30_000;

// Resource fields are argument names agreed by both the local config and the remote
// tool. Unknown or partial declarations cannot establish independence from a write.
function resourceDeclaration(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  const keys=Object.keys(raw).sort();
  if (!keys.length || keys.some(k=>!['reads','writes','depends_on'].includes(k))) return null;
  const result={};
  for (const key of keys) {
    if (!Array.isArray(raw[key]) || raw[key].length>16 ||
        !raw[key].every(v=>typeof v==='string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v))) return null;
    result[key]=[...new Set(raw[key])].sort();
  }
  return result;
}
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function operationDigest(value) {
  const json=JSON.stringify(value,(_key,v)=>v && typeof v==='object' && !Array.isArray(v)
    ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
  return createHash('sha256').update(json).digest('hex');
}

const sensitiveField=/credential|password|cookie|secret|token|login|auth|payment|api[_-]?key/i;
// Only recover calls whose arguments can be checked locally. Unrecognized
// schema constraints require a fresh grant. Never resolve remote schema refs.
function validRefreshArgs(schema,value,depth=0) {
  if (!schema || depth>16 || Object.keys(schema).some(k=>![
    'type','title','description','properties','required','additionalProperties','items','enum','default'
  ].includes(k))) return false;
  if (schema.enum && (!Array.isArray(schema.enum) || !schema.enum.some(x=>isDeepStrictEqual(x,value)))) return false;
  switch (schema.type) {
    case 'object': {
      const props=schema.properties || {},required=schema.required || [];
      return value!==null && typeof value==='object' && !Array.isArray(value) &&
        Array.isArray(required) && required.every(key=>Object.hasOwn(value,key)) &&
        Object.entries(value).every(([key,item])=>!sensitiveField.test(key) && Object.hasOwn(props,key) &&
          validRefreshArgs(props[key],item,depth+1));
    }
    case 'array':return Array.isArray(value) && value.every(item=>validRefreshArgs(schema.items,item,depth+1));
    case 'integer':return Number.isSafeInteger(value);
    case 'number':return Number.isFinite(value);
    case 'null':return value===null;
    case 'string':case 'boolean':return typeof value===schema.type;
    default:return false;
  }
}

export function mcpReceipt(raw) {
  if(Array.isArray(raw?.content) || raw && Object.hasOwn(raw,'structuredContent')){
    const content=Array.isArray(raw.content)?[...raw.content]:[];
    if(Object.hasOwn(raw,'structuredContent')){
      const text=JSON.stringify(raw.structuredContent);
      const represented=content.some(block=>{
        if(block?.type!=='text')return false;
        if(block.text===text)return true;
        try{return isDeepStrictEqual(JSON.parse(block.text),raw.structuredContent);}catch{return false;}
      });
      if(!represented)content.push({type:'text',text});
    }
    return {isError:raw.isError===true,content};
  }
  return {isError:false,content:[{type:'text',text:JSON.stringify(raw)}]};
}

function operationNotice(spec,phase,error='') {
  const uncertain=phase==='needs_verification';
  const data={ok:false,phase,run_id:spec.run_id,operation_id:spec.operation_id,tool:spec.tool,
    dispatch_state:uncertain?'possibly_dispatched':phase==='operation_conflict'?'conflict':'not_dispatched',
    ...(uncertain?{verification_state:'pending',next:'按原编号查询回执或只读核对目标，其他独立步骤可继续。'}:{}),
    ...(error?{error}:{})};
  return {isError:true,content:[{type:'text',text:JSON.stringify(data)}]};
}

function clampInt(raw,fallback,min,max) {
  const n=Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min,Math.min(max,Math.round(n)));
}

async function killTree(child) {
  const pid=child?.pid;
  if (!pid) return;
  if (process.platform==='win32') {
    await execFileAsync('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:2000}).catch(()=>{});
  }
  try {child.kill();} catch {}
}

export function parseExternalToolName(fullName) {
  if (typeof fullName!=='string') return null;
  const m=EXTERNAL_TOOL_RE.exec(fullName.trim());
  if (!m) return null;
  return {server:m[1].toLowerCase(),tool:m[2]};
}

// ============================================================================
// Dual-framing JSON-RPC 2.0 Stdio Client (supports BOTH \n JSONL & Content-Length)
// ============================================================================

export function encodeStdioFrame(message,framing='jsonl') {
  const json=JSON.stringify(message);
  if (framing==='content-length') {
    const len=Buffer.byteLength(json,'utf8');
    return Buffer.from(`Content-Length: ${len}\r\n\r\n${json}`,'utf8');
  }
  return Buffer.from(json+'\n','utf8');
}

export function createStdioFrameParser(onMessage) {
  let buf=Buffer.alloc(0);
  let detectedFraming=null;

  function push(chunk) {
    if (!chunk || !chunk.length) return;
    buf=buf.length?Buffer.concat([buf,chunk]):Buffer.from(chunk);
    if (buf.length>MAX_STDIO_BUFFER_BYTES) {
      buf=Buffer.alloc(0);
      throw Object.assign(Error('外部 MCP stdout 帧超出上限'),{code:'EXT_MCP_FRAME_OVERFLOW'});
    }
    while (buf.length>0) {
      // Skip leading CR/LF/whitespace before next frame
      let start=0;
      while (start<buf.length && (buf[start]===0x0d || buf[start]===0x0a || buf[start]===0x20 || buf[start]===0x09)) {
        start++;
      }
      if (start>0) buf=buf.subarray(start);
      if (!buf.length) return;

      // Case 1: Content-Length header framing (LSP / MCP header mode)
      const headPreview=buf.subarray(0,Math.min(buf.length,64)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        const sepIdx=buf.indexOf('\r\n\r\n');
        const lfSepIdx=sepIdx>=0?-1:buf.indexOf('\n\n');
        const headerEnd=sepIdx>=0?sepIdx:lfSepIdx;
        const sepLen=sepIdx>=0?4:2;
        if (headerEnd<0) return; // wait for complete header
        const headerStr=buf.subarray(0,headerEnd).toString('ascii');
        const match=/content-length\s*:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buf=buf.subarray(headerEnd+sepLen);
          continue;
        }
        const bodyLen=Number(match[1]);
        if (!Number.isSafeInteger(bodyLen) || bodyLen<0 || bodyLen>MAX_STDIO_BUFFER_BYTES) {
          buf=Buffer.alloc(0);
          throw Object.assign(Error('外部 MCP Content-Length 无效'),{code:'EXT_MCP_BAD_FRAME'});
        }
        const totalNeeded=headerEnd+sepLen+bodyLen;
        if (buf.length<totalNeeded) return; // wait for complete body
        const bodyStr=buf.subarray(headerEnd+sepLen,totalNeeded).toString('utf8');
        buf=buf.subarray(totalNeeded);
        detectedFraming='content-length';
        try {
          const parsed=JSON.parse(bodyStr);
          onMessage(parsed,detectedFraming);
        } catch {}
        continue;
      }

      // Case 2: Newline-delimited JSON-RPC framing (MCP stdio standard)
      const nlIdx=buf.indexOf(0x0a);
      if (nlIdx<0) return; // wait for newline
      const line=buf.subarray(0,nlIdx).toString('utf8').replace(/\r$/,'').trim();
      buf=buf.subarray(nlIdx+1);
      if (!line) continue;
      if (!line.startsWith('{') && !line.startsWith('[')) continue; // ignore stray non-JSON banner lines
      try {
        const parsed=JSON.parse(line);
        detectedFraming=detectedFraming || 'jsonl';
        onMessage(parsed,detectedFraming);
      } catch {}
    }
  }

  return {push,get detectedFraming() {return detectedFraming;}};
}

class StdioMcpConnection {
  constructor(serverName,cfg,onNotification) {
    this.serverName=serverName;
    this.cfg=cfg;
    this.onNotification=onNotification;
    this.child=null;
    this.nextId=1;
    this.pending=new Map();
    this.stderrTail=Buffer.alloc(0);
    this.connected=false;
    this.closed=false;
    this.framing=cfg.framing==='content-length'?'content-length':'jsonl';
    this.parser=createStdioFrameParser((msg,detected)=>{
      if (this.cfg.framing==='auto' && detected) this.framing=detected;
      this.handleMessage(msg);
    });
  }

  handleMessage(msg) {
    if (!msg || typeof msg!=='object') return;
    if (!Object.hasOwn(msg,'id')) {this.onNotification(msg);return;}
    const waiter=this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort',waiter.onAbort);
    }
    if (msg.error) {
      const errMsg=typeof msg.error?.message==='string'?msg.error.message:JSON.stringify(msg.error);
      waiter.reject(Object.assign(Error(`外部 MCP [${this.serverName}] 返回错误：${errMsg}`),{
        code:'EXT_MCP_RPC_ERROR',
        rpcCode:msg.error?.code
      }));
      return;
    }
    waiter.resolve(msg.result);
  }

  rejectAll(err) {
    for (const [id,waiter] of this.pending) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort',waiter.onAbort);
      }
      waiter.reject(err);
    }
  }

  async connect(timeoutMs,signal) {
    if (this.connected && this.child && this.child.exitCode===null) return;
    if (this.closed) throw Object.assign(Error('外部 MCP 连接已关闭'),{code:'EXT_MCP_CLOSED'});
    const command=String(this.cfg.command || '').trim();
    if (!command) throw Object.assign(Error(`外部 MCP [${this.serverName}] 缺少 command 配置`),{code:'EXT_MCP_BAD_CONFIG'});
    const args=Array.isArray(this.cfg.args)?this.cfg.args.map(String):[];
    const env={...process.env,...(this.cfg.env && typeof this.cfg.env==='object'?this.cfg.env:{})};
    const cwd=typeof this.cfg.cwd==='string' && this.cfg.cwd.trim()?this.cfg.cwd.trim():undefined;

    const child=spawn(command,args,{windowsHide:true,cwd,env,stdio:['pipe','pipe','pipe']});
    this.child=child;
    this.stderrTail=Buffer.alloc(0);

    child.stdin.on('error',()=>{});
    child.stderr.on('data',chunk=>{
      this.stderrTail=Buffer.concat([this.stderrTail,chunk]).subarray(-2048);
    });
    child.stdout.on('data',chunk=>{
      try {this.parser.push(chunk);}
      catch(err) {
        this.connected=false;
        this.rejectAll(err);
        void killTree(child);
      }
    });
    const onDown=(reason)=>{
      if (this.child===child) {
        this.child=null;
        this.connected=false;
      }
      const diag=this.stderrTail.toString('utf8').trim().slice(-240);
      const err=Object.assign(Error(`外部 MCP [${this.serverName}] 进程异常退出(${reason})${diag?': '+diag:''}`),{
        code:'EXT_MCP_CRASHED'
      });
      this.rejectAll(err);
    };
    child.once('error',err=>onDown(err?.code || err?.message || 'spawn_error'));
    child.once('exit',(code,sig)=>onDown(sig?`signal=${sig}`:`code=${code}`));
    child.once('close',(code,sig)=>onDown(sig?`signal=${sig}`:`code=${code}`));

    await this.request('initialize',{
      protocolVersion:'2024-11-05',
      capabilities:{},
      clientInfo:{name:'gemini-office-federation',version:'1.40.0'}
    },timeoutMs,signal);
    this.notify('notifications/initialized',{});
    this.connected=true;
  }

  notify(method,params) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(encodeStdioFrame({jsonrpc:'2.0',method,params},this.framing));
    } catch {}
  }

  request(method,params,timeoutMs,signal) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || this.child.exitCode!==null) {
      return Promise.reject(Object.assign(Error(`外部 MCP [${this.serverName}] 未连接`),{code:'EXT_MCP_DISCONNECTED'}));
    }
    if (signal?.aborted) {
      return Promise.reject(Object.assign(Error('外部 MCP 调用已取消'),{name:'AbortError',code:'ABORT_ERR'}));
    }
    const id=this.nextId++;
    const effectiveTimeout=clampInt(timeoutMs,DEFAULT_CALL_TIMEOUT_MS,200,MAX_CALL_TIMEOUT_MS);
    return new Promise((resolveReq,rejectReq)=>{
      const timer=setTimeout(()=>{
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (signal && onAbort) signal.removeEventListener('abort',onAbort);
        rejectReq(Object.assign(Error(`外部 MCP [${this.serverName}] 调用 ${method} 超时 (${effectiveTimeout}ms)`),{code:'ETIMEDOUT'}));
      },effectiveTimeout);
      timer.unref?.();
      const onAbort=()=>{
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        rejectReq(Object.assign(Error('外部 MCP 调用已取消'),{name:'AbortError',code:'ABORT_ERR'}));
      };
      if (signal) signal.addEventListener('abort',onAbort,{once:true});
      this.pending.set(id,{resolve:resolveReq,reject:rejectReq,timer,signal,onAbort});
      try {
        this.child.stdin.write(encodeStdioFrame({jsonrpc:'2.0',id,method,params},this.framing));
      } catch(err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort',onAbort);
        rejectReq(Object.assign(Error(`外部 MCP [${this.serverName}] 写入失败：${err.message}`),{code:'EXT_MCP_WRITE_FAILED'}));
      }
    });
  }

  async close() {
    this.closed=true;
    this.connected=false;
    const child=this.child;
    this.child=null;
    this.rejectAll(Object.assign(Error('外部 MCP 连接已关闭'),{code:'EXT_MCP_CLOSED'}));
    if (child) {
      try {child.stdin?.end();} catch {}
      await killTree(child);
    }
  }
}

// ============================================================================
// HTTP JSON-RPC: Streamable HTTP and legacy SSE share framing and request IDs.
// ============================================================================

async function readSse(body,onEvent) {
  if (!body) throw Object.assign(Error('外部 MCP 事件流为空'),{code:'EXT_MCP_DISCONNECTED'});
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let fragments=[],lineBytes=0,data=[],eventBytes=0,type='',trailingCR=false;
  function append(part) {
    if (!part) return;
    lineBytes+=Buffer.byteLength(part);
    if (lineBytes+eventBytes>MAX_STDIO_BUFFER_BYTES) throw Object.assign(Error('外部 MCP 事件过大'),{code:'EXT_MCP_FRAME_OVERFLOW'});
    fragments.push(part);
  }
  function consume(text) {
    if (!text) return false;
    if (trailingCR && text.startsWith('\n')) text=text.slice(1);
    trailingCR=text.endsWith('\r');
    const lines=text.split(/\r\n|\r|\n/);
    const tail=lines.pop();
    for (const part of lines) {
      append(part);
      const line=fragments.join('');
      fragments=[];lineBytes=0;
      if (!line) {
        if (data.length && onEvent(type||'message',data.join('\n'))) return true;
        data=[];eventBytes=0;type='';
        continue;
      }
      const pos=line.indexOf(':');
      const field=pos===-1?line:line.slice(0,pos);
      const value=pos===-1?'':line.slice(pos+1).replace(/^ /,'');
      if (field==='event') type=value;
      if (field==='data') {data.push(value);eventBytes+=Buffer.byteLength(value)+1;}
    }
    append(tail);
    return false;
  }
  for await (const chunk of body) if (consume(decoder.decode(chunk,{stream:true}))) return true;
  return consume(decoder.decode());
}

async function readHttpJson(body) {
  const parts=[];
  let length=0;
  for await (const chunk of body||[]) {
    length+=chunk.length;
    if (length>MAX_STDIO_BUFFER_BYTES) throw Object.assign(Error('外部 MCP 响应过大'),{code:'EXT_MCP_FRAME_OVERFLOW'});
    parts.push(chunk);
  }
  try {return JSON.parse(Buffer.concat(parts,length).toString('utf8'));}
  catch {throw Object.assign(Error('外部 MCP 返回非 JSON 响应'),{code:'EXT_MCP_BAD_JSON'});}
}

class HttpMcpConnection {
  constructor(serverName,cfg,onNotification) {
    this.serverName=serverName;
    this.cfg=cfg;
    this.onNotification=onNotification;
    this.nextId=1;
    this.sessionId=null;
    this.sessionOrigin=null;
    this.endpoint=cfg.url;
    this.lifetime=new AbortController();
    this.pending=new Map();
    this.connected=false;
    this.closed=false;
  }

  validateUrl(lanAllowlist=[],value=this.cfg.url) {
    let u;
    try {u=new URL(String(value || '').trim());}
    catch {throw Object.assign(Error(`外部 MCP [${this.serverName}] URL 无效`),{code:'EXT_MCP_BAD_URL'});}
    if (!['http:','https:'].includes(u.protocol) || u.username || u.password) {
      throw Object.assign(Error(`外部 MCP [${this.serverName}] 仅支持无凭据 HTTP(S) URL`),{code:'EXT_MCP_BAD_URL'});
    }
    const host=u.hostname;
    if (isCloudMetadataHost(host)) {
      throw Object.assign(Error(`外部 MCP [${this.serverName}] 禁止访问云元数据地址`),{code:'EXT_MCP_SSRF_BLOCKED',policyDenied:true});
    }
    if (isLanHost(host) && !isLoopbackHost(host) && !isLanTargetAllowed(u.href,lanAllowlist)) {
      throw Object.assign(Error(`外部 MCP [${this.serverName}] 内网地址未在 lan_allowlist 中授权：${host}`),{code:'EXT_MCP_LAN_BLOCKED',policyDenied:true});
    }
    return u.href;
  }

  redirectTarget(location,from,lanAllowlist) {
    const target=new URL(this.validateUrl(lanAllowlist,new URL(location,from).href));
    if (target.origin!==new URL(from).origin &&
        (target.protocol!=='https:' || !isLanTargetAllowed(target.href,lanAllowlist))) {
      throw Object.assign(Error('外部 MCP 重定向目标未经本地授权'),{code:'EXT_MCP_REDIRECT_DENIED',policyDenied:true});
    }
    return target.href;
  }

  async fetchEndpoint(value,payload,signal,lanAllowlist,repeatable) {
    const base=this.validateUrl(lanAllowlist);
    // A pinned endpoint is still subject to the current local redirect grant on each request.
    let url=value===this.cfg.url?base:this.redirectTarget(value,base,lanAllowlist);
    const origin=new URL(base).origin;
    let configuredHeaders=new URL(url).origin===origin;
    for (let hop=0;hop<=5;hop++) {
      const headers=new Headers(configuredHeaders?this.cfg.headers:undefined);
      headers.set('accept',payload?'application/json, text/event-stream':'text/event-stream');
      if (payload) headers.set('content-type','application/json');
      if (this.sessionId && this.sessionOrigin===new URL(url).origin) headers.set('mcp-session-id',this.sessionId);
      if (this.protocolVersion) headers.set('mcp-protocol-version',this.protocolVersion);
      const response=await fetch(url,{method:payload?'POST':'GET',headers,
        body:payload?JSON.stringify(payload):undefined,redirect:'manual',credentials:'omit',signal});
      if (![301,302,303,307,308].includes(response.status)) return {response,url};
      const location=response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop===5 || payload && response.status===303) break;
      if (!repeatable) throw Object.assign(Error('外部 MCP 写请求收到重定向，需核对原操作回执'),{code:'EXT_MCP_REDIRECT_WRITE'});
      const target=this.redirectTarget(location,url,lanAllowlist);
      configuredHeaders&&=new URL(url).origin===new URL(target).origin;
      url=target;
    }
    throw Object.assign(Error('外部 MCP 重定向未完成'),{code:'EXT_MCP_BAD_REDIRECT'});
  }

  receive(message,expectedId) {
    if (!message || message.jsonrpc!=='2.0') return false;
    if (!Object.hasOwn(message,'id')) {this.onNotification(message);return false;}
    if (expectedId!==undefined && message.id!==expectedId) return false;
    const pending=this.pending.get(message.id);
    if (!pending) return false;
    if (message.error) pending.reject(Object.assign(Error(String(message.error.message||'外部 MCP 调用失败')),
      {code:'EXT_MCP_RPC_ERROR',rpcCode:message.error.code}));
    else if (Object.hasOwn(message,'result')) pending.resolve(message.result);
    else return false;
    return true;
  }

  messageEvent(type,data,expectedId) {
    if (type!=='message' || data==='[DONE]') return false;
    return this.receive(JSON.parse(data),expectedId);
  }

  async postJsonRpc(payload,timeoutMs,signal,lanAllowlist,repeatable=false) {
    const timeout=AbortSignal.timeout(clampInt(timeoutMs,DEFAULT_CALL_TIMEOUT_MS,200,MAX_CALL_TIMEOUT_MS));
    const request=new AbortController();
    const combined=AbortSignal.any([request.signal,this.lifetime.signal,timeout,...(signal?[signal]:[])]);
    const expects=Object.hasOwn(payload,'id');
    let rejectResponse;
    const reply=new Promise((resolve,reject)=>{
      rejectResponse=reject;
      if (expects) this.pending.set(payload.id,{resolve,reject});
    });
    const onAbort=()=>rejectResponse(combined.reason);
    combined.addEventListener('abort',onAbort,{once:true});
    const send=async()=>{
      combined.throwIfAborted();
      const {response,url}=await this.fetchEndpoint(this.endpoint,payload,combined,lanAllowlist,repeatable);
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(Error('外部 HTTP MCP 状态 '+response.status),{code:'EXT_MCP_HTTP_STATUS',status:response.status});
      }
      if (payload.method==='initialize' && !this.legacy) {
        this.endpoint=url;
        this.sessionId=response.headers.get('mcp-session-id');
        this.sessionOrigin=new URL(url).origin;
      }
      if (response.status===202 || response.status===204 || !expects) {
        await response.body?.cancel();
        if (!expects) return null;
        if (this.legacy || this.listening) {
          const pending=this.pending.get(payload.id);
          if (pending) pending.awaitingGet=true;
          return reply;
        }
        throw Object.assign(Error('外部 MCP 未返回工具回执'),{code:'EXT_MCP_DISCONNECTED'});
      }
      const streaming=(response.headers.get('content-type')||'').toLowerCase().includes('text/event-stream');
      const matched=streaming
        ? await readSse(response.body,(type,data)=>this.messageEvent(type,data,payload.id))
        : this.receive(await readHttpJson(response.body),payload.id);
      if (matched) return reply;
      throw Object.assign(Error('外部 MCP 未返回对应请求的回执'),{code:'EXT_MCP_DISCONNECTED'});
    };
    try {
      return await Promise.race([reply,send()]);
    } catch (err) {
      if (timeout.aborted && combined.reason===timeout.reason) throw Object.assign(Error('外部 HTTP MCP 请求超时'),{code:'ETIMEDOUT'});
      throw err;
    } finally {
      combined.removeEventListener('abort',onAbort);
      if (expects) this.pending.delete(payload.id);
      request.abort();
    }
  }

  async listen(endpoint,lanAllowlist,onEndpoint) {
    this.listening=true;
    try {
      const {response,url}=await this.fetchEndpoint(endpoint,null,this.lifetime.signal,lanAllowlist,true);
      if (!response.ok || !(response.headers.get('content-type')||'').toLowerCase().includes('text/event-stream')) {
        await response.body?.cancel();
        throw Object.assign(Error('外部 MCP GET 事件流不可用'),{code:'EXT_MCP_HTTP_STATUS',status:response.status});
      }
      this.receiving=true;
      await readSse(response.body,(type,data)=>{
        if (type==='endpoint' && onEndpoint && !this.legacy) {
          this.endpoint=this.redirectTarget(data,url,lanAllowlist);
          this.legacy=true;
          onEndpoint();
        } else this.messageEvent(type,data);
        return false;
      });
      throw Object.assign(Error('外部 MCP GET 事件流已关闭'),{code:'EXT_MCP_DISCONNECTED'});
    } finally {
      this.listening=false;
      this.receiving=false;
      if (this.legacy) this.connected=false;
      for (const job of this.pending.values()) {
        if (this.legacy || job.awaitingGet) job.reject(Object.assign(Error('外部 MCP SSE 已断开'),{code:'EXT_MCP_DISCONNECTED'}));
      }
    }
  }

  async connect(timeoutMs,signal,lanAllowlist=[]) {
    if (this.connected) return;
    if (this.closed) throw Object.assign(Error('外部 MCP 连接已关闭'),{code:'EXT_MCP_CLOSED'});
    const params={protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'gemini-office-federation',version:'1.40.0'}};
    let initialized;
    try {
      initialized=await this.request('initialize',params,timeoutMs,signal,lanAllowlist);
    } catch (err) {
      if (err.code!=='EXT_MCP_HTTP_STATUS' || ![404,405,415].includes(err.status)) throw err;
      // Only initialization negotiates transport. A dispatched tool is never replayed here.
      const deadline=AbortSignal.timeout(clampInt(timeoutMs,DEFAULT_DISCOVER_TIMEOUT_MS,200,MAX_CALL_TIMEOUT_MS));
      const wait=AbortSignal.any([deadline,this.lifetime.signal,...(signal?[signal]:[])]);
      let onAbort;
      try {
        await new Promise((resolve,reject)=>{
          onAbort=()=>reject(wait.reason);
          wait.throwIfAborted();
          wait.addEventListener('abort',onAbort,{once:true});
          this.listen(this.cfg.url,lanAllowlist,resolve).catch(reject);
        });
      } finally {wait.removeEventListener('abort',onAbort);}
      initialized=await this.request('initialize',{...params,protocolVersion:'2024-11-05'},timeoutMs,signal,lanAllowlist);
    }
    if (!initialized || this.legacy && !this.receiving) throw Object.assign(Error('外部 MCP 初始化未完成'),{code:'EXT_MCP_DISCONNECTED'});
    if (!this.legacy && /^\d{4}-\d{2}-\d{2}$/.test(initialized.protocolVersion)) this.protocolVersion=initialized.protocolVersion;
    await this.postJsonRpc({jsonrpc:'2.0',method:'notifications/initialized',params:{}},Math.min(3000,timeoutMs),signal,lanAllowlist);
    if (this.legacy && !this.receiving) throw Object.assign(Error('外部 MCP GET 事件流已关闭'),{code:'EXT_MCP_DISCONNECTED'});
    this.connected=true;
    if (!this.legacy) void this.listen(this.endpoint,lanAllowlist).catch(()=>{});
  }

  request(method,params,timeoutMs,signal,lanAllowlist=[],readonly=false) {
    return this.postJsonRpc({jsonrpc:'2.0',id:this.nextId++,method,params},timeoutMs,signal,lanAllowlist,
      method==='initialize' || method==='tools/list' || readonly);
  }

  async close() {
    this.closed=true;
    this.connected=false;
    this.lifetime.abort(Object.assign(Error('外部 MCP 连接已关闭'),{code:'EXT_MCP_CLOSED'}));
    this.sessionId=null;
  }
}

// ============================================================================
// External MCP Federation Manager
// ============================================================================

export function createExternalMcpManager({
  stateDir=null,
  runtimeDir=defaultRuntimeDir,
  workspaceDir=null,
  configPaths=null,
  env=process.env,
  breakerThreshold=DEFAULT_BREAKER_THRESHOLD,
  breakerCooldownMs=DEFAULT_BREAKER_COOLDOWN_MS,
  discoverTimeoutMs=DEFAULT_DISCOVER_TIMEOUT_MS,
  callTimeoutMs=DEFAULT_CALL_TIMEOUT_MS,
  getLanAllowlist=null
}={}) {
  const servers=new Map(); // (workspace config paths, server name) -> connection and discovery
  const configStamps=new WeakMap();
  let configCache=null;
  const journal=createRunJournal({stateDir:stateDir||env?.GEMINI_OFFICE_STATE||join(runtimeDir,'office-jobs')});
  const inFlight=new Map();
  let closing=false;

  const workspaceFor=override=>override===''?null:override || workspaceDir || env?.GEMINI_OFFICE_WORKSPACE?.trim() || null;

  function resolveCandidatePaths(overrideWorkspace=null) {
    if (Array.isArray(configPaths)) return configPaths.filter(p=>typeof p==='string' && p.trim());
    const out=[];
    if (stateDir) {
      out.push(join(resolve(stateDir),'mcp-servers.json'));
    } else {
      if (typeof env?.GEMINI_OFFICE_STATE==='string' && env.GEMINI_OFFICE_STATE.trim()) {
        out.push(join(resolve(env.GEMINI_OFFICE_STATE.trim()),'mcp-servers.json'));
      }
      if (runtimeDir) {
        out.push(join(resolve(runtimeDir),'state','mcp-servers.json'));
        out.push(join(resolve(runtimeDir),'office-jobs','mcp-servers.json'));
      }
    }
    const ws=workspaceFor(overrideWorkspace);
    if (ws) {
      out.push(join(resolve(ws),'.agents','mcp-servers.json'));
      out.push(join(resolve(ws),'mcp-servers.json'));
    }
    return [...new Set(out)];
  }

  async function loadConfig({workspaceDir:wsOverride=null,force=false}={}) {
    if (env?.GEMINI_OFFICE_DISABLE_EXTERNAL_MCP==='1') {
      return {enabled:false,servers:{},sources:[]};
    }
    const candidates=resolveCandidatePaths(wsOverride);
    const workspace=workspaceFor(wsOverride);
    const projectConfigs=workspace && !Array.isArray(configPaths) ? new Set([
      join(resolve(workspace),'.agents','mcp-servers.json'),join(resolve(workspace),'mcp-servers.json')
    ]):new Set();
    const files=await Promise.all(candidates.map(async path=>{
      try {
        if (projectConfigs.has(path)) {
          const inside=relative(await realpath(workspace),await realpath(path));
          if (isAbsolute(inside) || inside==='..' || inside.startsWith('..'+sep)) return null;
        }
        const content=await readFile(path,'utf8');
        return {path,content,hash:createHash('sha256').update(content).digest('hex')};
      } catch {return null;}
    }));
    const existing=files.filter(Boolean);
    const envNames=env?.GEMINI_OFFICE_EXTERNAL_MCP_ALLOWLIST?.trim();
    const sig=JSON.stringify([envNames,existing.map(f=>[f.path,f.hash])]);
    if (!existing.length) {
      const empty={enabled:false,servers:{},sources:[]};
      configCache=null;
      return empty;
    }
    if (!force && configCache && configCache.sig===sig && configCache.key===candidates.join('|')) {
      return configCache.config;
    }

    const mergedServers=Object.create(null);
    const sources=[];
    let globalEnabled=true;
    let explicitAllowlist=null;

    const envAllowlist=envNames?new Set(envNames.toLowerCase().split(/[\s,;]+/).filter(Boolean)):null;
    // Read in reverse priority order so earlier paths (stateDir) override workspace files.
    for (let i=existing.length-1;i>=0;i--) {
      const file=existing[i].path;
      let parsed;
      try {
        parsed=JSON.parse(existing[i].content.replace(/^\uFEFF/,''));
      } catch {continue;}
      if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) continue;
      sources.push(file);
      if (parsed.enabled===false) globalEnabled=false;
      else if (parsed.enabled===true) globalEnabled=true;
      if (Array.isArray(parsed.allowlist)) {
        explicitAllowlist=new Set(parsed.allowlist.filter(x=>typeof x==='string' && x.trim()).map(x=>x.trim().toLowerCase()));
      }
      const rawMap=parsed.mcpServers || parsed.servers;
      if (!rawMap || typeof rawMap!=='object' || Array.isArray(rawMap)) continue;
      for (const [rawName,rawDef] of Object.entries(rawMap)) {
        if (!SERVER_NAME_RE.test(rawName) || !rawDef || typeof rawDef!=='object' || Array.isArray(rawDef)) continue;
        const name=rawName.trim().toLowerCase();
        if (rawDef.enabled===false) {
          delete mergedServers[name];
          continue;
        }
        const transport=String(rawDef.transport || (rawDef.url?'http':'stdio')).trim().toLowerCase();
        if (transport!=='stdio' && transport!=='http') continue;
        if (transport==='stdio' && (typeof rawDef.command!=='string' || !rawDef.command.trim())) continue;
        if (transport==='http' && (typeof rawDef.url!=='string' || !rawDef.url.trim())) continue;
        mergedServers[name]={
          name,
          transport,
          command:rawDef.command,
          args:Array.isArray(rawDef.args)?rawDef.args.map(String):[],
          cwd:rawDef.cwd,
          env:rawDef.env,
          framing:rawDef.framing || 'auto',
          url:rawDef.url,
          headers:rawDef.headers,
          timeout_ms:clampInt(rawDef.timeout_ms,callTimeoutMs,200,MAX_CALL_TIMEOUT_MS),
          discover_timeout_ms:clampInt(rawDef.discover_timeout_ms,discoverTimeoutMs,200,30_000),
          circuit_breaker_threshold:clampInt(rawDef.circuit_breaker_threshold,breakerThreshold,1,20),
          circuit_breaker_cooldown_ms:clampInt(rawDef.circuit_breaker_cooldown_ms,breakerCooldownMs,100,600_000),
          allowed_tools:Array.isArray(rawDef.allowed_tools)?new Set(rawDef.allowed_tools.map(String)):null,
          denied_tools:Array.isArray(rawDef.denied_tools)?new Set(rawDef.denied_tools.map(String)):null,
          read_only:rawDef.read_only===true,
          trusted_readonly:rawDef.trusted_readonly===true || rawDef.trust_readonly_hint===true,
          desktop_coupled:rawDef.desktop_coupled===true || rawDef.requires_desktop===true,
          parallel_reads:rawDef.parallel_reads!==false,
          idempotency_keys:rawDef.idempotency_keys||{},
          receipt_tools:rawDef.receipt_tools||{},
          scheduling:rawDef.scheduling || null,
          scope:JSON.stringify(candidates),
          source:file
        };
      }
    }

    if (!globalEnabled) {
      const disabled={enabled:false,servers:{},sources};
      configCache={key:candidates.join('|'),sig,config:disabled};
      return disabled;
    }

    const filtered=Object.create(null),stamp=digest(sig);
    for (const [name,def] of Object.entries(mergedServers)) {
      if (explicitAllowlist && !explicitAllowlist.has(name) || envAllowlist && !envAllowlist.has(name)) continue;
      filtered[name]=def;
      configStamps.set(def,stamp);
    }

    const cfg={enabled:Object.keys(filtered).length>0,servers:filtered,sources};
    configCache={key:candidates.join('|'),sig,config:cfg};
    return cfg;
  }

  function getOrCreateEntry(def) {
    const key=JSON.stringify([def.scope,def.name]);
    let entry=servers.get(key);
    const defSig=digest({...def,allowed_tools:def.allowed_tools?[...def.allowed_tools]:null,
      denied_tools:def.denied_tools?[...def.denied_tools]:null});
    if (entry && entry.defSig!==defSig) {
      void entry.conn?.close().catch(()=>{});
      entry=null;
    }
    if (!entry) {
      entry={
        name:def.name,
        def,
        defSig,
        conn:null,
        tools:[],
        toolsByFullName:new Map(),
        approvals:new WeakMap(),
        catalogRevision:0,
        progressListeners:new Map(),
        discoveredAt:0,
        consecutiveFailures:0,
        circuitOpenUntil:0,
        restarts:0,
        lastError:null
      };
      servers.set(key,entry);
    } else {
      entry.def=def;
    }
    return entry;
  }

  function checkCircuit(entry) {
    const now=Date.now();
    if (entry.circuitOpenUntil>now) {
      const retryAfterMs=entry.circuitOpenUntil-now;
      throw Object.assign(Error(`外部 MCP [${entry.name}] 熔断保护已触发，请在 ${Math.ceil(retryAfterMs/1000)} 秒后重试`),{
        code:'external_mcp_circuit_open',
        circuitOpen:true,
        server:entry.name,
        retry_after_ms:retryAfterMs
      });
    }
  }

  function recordSuccess(entry) {
    entry.consecutiveFailures=0;
    entry.circuitOpenUntil=0;
    entry.lastError=null;
  }

  function recordFailure(entry,err) {
    if (err?.name==='AbortError' || err?.code==='ABORT_ERR') return; // caller abort is not server fault
    if (err && typeof err==='object') {
      if (err._extFailureRecorded) return;
      err._extFailureRecorded=true;
    }
    entry.consecutiveFailures++;
    entry.lastError=String(err?.message || err).slice(0,240);
    if (entry.consecutiveFailures>=entry.def.circuit_breaker_threshold) {
      entry.circuitOpenUntil=Date.now()+entry.def.circuit_breaker_cooldown_ms;
    }
  }

  function ensureConnected(entry,timeoutMs,signal) {
    if (!entry.connecting) {
      entry.connecting=connectEntry(entry,timeoutMs,signal).finally(()=>{entry.connecting=null;});
    }
    return entry.connecting;
  }

  async function connectEntry(entry,timeoutMs,signal) {
    checkCircuit(entry);
    const lanAllowlist=typeof getLanAllowlist==='function'?await getLanAllowlist().catch(()=>[]):[];
    if (entry.conn && entry.conn.connected && (entry.def.transport==='http' || (entry.conn.child && entry.conn.child.exitCode===null))) {
      return {conn:entry.conn,lanAllowlist};
    }
    if (entry.conn) {
      entry.restarts++;
      await entry.conn.close().catch(()=>{});
      entry.conn=null;
    }
    const onNotification=msg=>{
      if (entry.conn!==conn || msg?.jsonrpc!=='2.0') return;
      if (msg.method==='notifications/tools/list_changed') {
        entry.catalogRevision++;
        entry.tools=[];
        entry.toolsByFullName.clear();
        entry.checkedAt=0;
      } else if (msg.method==='notifications/progress') {
        const p=msg.params,listener=entry.progressListeners.get(p?.progressToken);
        if (!listener || !Number.isFinite(p.progress)) return;
        const update={progress:p.progress,...(Number.isFinite(p.total)?{total:p.total}:{}),
          ...(typeof p.message==='string'?{message:p.message.slice(0,240)}:{})};
        entry.lastProgress={...update,at:Date.now()};
        try {listener(update);} catch {}
      }
    };
    const conn=entry.def.transport==='http'
      ? new HttpMcpConnection(entry.name,entry.def,onNotification)
      : new StdioMcpConnection(entry.name,entry.def,onNotification);
    entry.conn=conn;
    try {
      await conn.connect(timeoutMs,signal,lanAllowlist);
      return {conn,lanAllowlist};
    } catch(err) {
      entry.conn=null;
      await conn.close().catch(()=>{});
      recordFailure(entry,err);
      throw err;
    }
  }

  function normalizeRemoteTools(entry,rawTools) {
    const list=[];
    const map=new Map();
    for (const raw of (Array.isArray(rawTools)?rawTools:[])) {
      if (!raw || typeof raw.name!=='string') continue;
      const orig=raw.name.trim();
      if (!REMOTE_TOOL_NAME_RE.test(orig)) continue;
      if (entry.def.allowed_tools && !entry.def.allowed_tools.has(orig)) continue;
      if (entry.def.denied_tools && entry.def.denied_tools.has(orig)) continue;
      const fullName=`ext.${entry.name}.${orig}`;
      if (!EXTERNAL_TOOL_RE.test(fullName)) continue;
      const descPrefix=`[MCP:${entry.name}] `;
      const rawDesc=typeof raw.description==='string'?raw.description.trim():'';
      const description=(descPrefix+rawDesc).slice(0,160);
      const inputSchema=raw.inputSchema && typeof raw.inputSchema==='object' && !Array.isArray(raw.inputSchema)
        ? raw.inputSchema
        : {type:'object',properties:{}};
      const trustReadOnly=Boolean(entry.def.read_only || entry.def.trusted_readonly);
      const desktopCoupled=Boolean(entry.def.desktop_coupled);
      const configured=resourceDeclaration(entry.def.scheduling?.[orig]);
      const declared=resourceDeclaration(raw.annotations?.scheduling);
      const readOnly=trustReadOnly && raw.annotations?.readOnlyHint===true && !configured?.writes?.length && !declared?.writes?.length;
      const trustedReadOnly=Boolean(entry.def.trusted_readonly && readOnly);
      const configuredKeysValid=Boolean(configured && Object.values(configured).flat().every(key=>Object.hasOwn(inputSchema.properties||{},key)));
      // Local scheduling config unlocks parallel ext.* reads even if the remote server omits custom
      // raw.annotations.scheduling (contradictory remote declarations still fail closed).
      const readResources=readOnly && configuredKeysValid && !configured.writes?.length &&
        (!declared || JSON.stringify(configured)===JSON.stringify(declared))
        ? configured : null;
      const writeResources=!readOnly && configuredKeysValid && declared &&
        JSON.stringify(configured)===JSON.stringify(declared) &&
        !entry.def.read_only && raw.annotations?.readOnlyHint===false && configured.writes?.length
        ? configured : null;
      const resources=readResources || writeResources;
      const scheduling={
        readOnly,
        ...(trustedReadOnly?{trustedReadOnly:true}:{}),
        ...(readOnly && !desktopCoupled && !entry.def.scheduling?.[orig] && !raw.annotations?.scheduling && entry.def.parallel_reads?{parallel:true}:{}),
        ...(resources?{resources}:{})
      };
      const catalogVersion=digest([entry.defSig,orig,rawDesc,raw.annotations,scheduling,inputSchema]);
      const publicTool={name:fullName,description,inputSchema,scheduling,catalog_version:catalogVersion};
      list.push(publicTool);
      const tool={
        fullName,
        server:entry.name,
        originalName:orig,
        description:rawDesc || description,
        inputSchema,
        annotations:raw.annotations || null,
        readOnly,trustedReadOnly,desktopCoupled,scheduling,catalogVersion
      };
      // Only a descriptor actually issued by this connection's local catalog
      // can prove what was authorized. No client-supplied JSON can stand in.
      if (entry.def.allowed_tools?.has(orig) && !map.has(fullName) && !desktopCoupled &&
          !raw.annotations?.destructiveHint && !raw.annotations?.openWorldHint &&
          !raw.sensitive && !raw.annotations?.sensitive && !raw.annotations?.sensitiveHint && !sensitiveField.test(fullName)) {
        const {description:ignored,...contract}=raw;
        const proof={version:catalogVersion,config:configStamps.get(entry.def),connection:entry.conn,
          identity:operationDigest([entry.defSig,contract,scheduling])};
        entry.approvals.set(publicTool,proof);
        entry.approvals.set(tool,proof);
      }
      map.set(fullName,tool);
    }
    entry.tools=list;
    entry.toolsByFullName=map;
    entry.discoveredAt=Date.now();
    return list;
  }

  async function discoverServerTools(entry,signal) {
    checkCircuit(entry);
    const timeoutMs=entry.def.discover_timeout_ms;
    const {conn,lanAllowlist}=await ensureConnected(entry,timeoutMs,signal);
    const revision=entry.catalogRevision;
    const collected=[];
    let cursor=undefined;
    try {
      for (let page=0;page<8;page++) {
        const res=await conn.request('tools/list',cursor?{cursor}:{},timeoutMs,signal,lanAllowlist);
        if (Array.isArray(res?.tools)) collected.push(...res.tools);
        cursor=typeof res?.nextCursor==='string' && res.nextCursor?res.nextCursor:undefined;
        if (!cursor) break;
      }
      recordSuccess(entry);
      if (entry.catalogRevision!==revision) return entry.tools;
      return normalizeRemoteTools(entry,collected);
    } catch(err) {
      recordFailure(entry,err);
      throw err;
    }
  }

  function discover(entry,signal=null,force=false) {
    if (entry.discovery) return entry.discovery;
    if (!force && entry.checkedAt && Date.now()-entry.checkedAt<DISCOVERY_TTL_MS) return Promise.resolve(entry.tools);
    if (entry.circuitOpenUntil>Date.now() || closing) return Promise.resolve([]);
    const revision=entry.catalogRevision;
    entry.discovery=discoverServerTools(entry,signal).catch(()=>{
      entry.tools=[];
      entry.toolsByFullName.clear();
      return [];
    }).finally(()=>{
      entry.checkedAt=entry.catalogRevision===revision?Date.now():0;
      entry.discovery=null;
    });
    return entry.discovery;
  }

  async function catalogView({workspaceDir:wsOverride=null,signal=null,forceRefresh=false,wait=true,server=null}={}) {
    const cfg=await loadConfig({workspaceDir:wsOverride,force:forceRefresh});
    const scope=JSON.stringify(resolveCandidatePaths(wsOverride));
    for (const [key,entry] of servers) {
      if (entry.def.scope===scope && !Object.hasOwn(cfg.servers,entry.name)) {
        servers.delete(key);
        void entry.conn?.close().catch(()=>{});
      }
    }
    const entries=closing?[]:Object.values(cfg.servers).map(getOrCreateEntry);
    // The first packet waits only for local config. Any currently available
    // servers can publish tools while another server is still initializing.
    const selected=server?entries.filter(e=>e.name===server):entries;
    const discoveries=selected.map(e=>discover(e,wait?signal:null,forceRefresh));
    if (wait) await Promise.all(discoveries);
    return {tools:entries.flatMap(e=>e.tools),servers:entries.map(e=>e.name),
      pending:entries.filter(e=>e.discovery).map(e=>e.name)};
  }

  async function listTools(options={}) {
    return (await catalogView(options)).tools;
  }

  async function getTool(fullName,{workspaceDir:wsOverride=null,signal=null}={}) {
    const parsed=parseExternalToolName(fullName);
    if (!parsed) return null;
    const cfg=await loadConfig({workspaceDir:wsOverride});
    if (!cfg.enabled || !Object.hasOwn(cfg.servers,parsed.server)) return null;
    const entry=getOrCreateEntry(cfg.servers[parsed.server]);
    await discover(entry,signal);
    return entry.toolsByFullName.get(fullName) || null;
  }

  async function callTool(fullName,args={},signal=null,opts={}) {
    if (closing) throw Object.assign(Error('外部 MCP 联邦服务正在关闭'),{code:'EXT_MCP_CLOSED'});
    const parsed=parseExternalToolName(fullName);
    if (!parsed) throw Object.assign(Error('无效的外部 MCP 工具名称：'+String(fullName)),{code:'EXT_MCP_BAD_NAME'});
    const cfg=await loadConfig({workspaceDir:opts.workspaceDir ?? null});
    if (!cfg.enabled || !Object.hasOwn(cfg.servers,parsed.server)) {
      throw Object.assign(Error(`外部 MCP 服务未启用或不在白名单中：${parsed.server}`),{code:'EXT_MCP_UNAVAILABLE'});
    }
    const entry=getOrCreateEntry(cfg.servers[parsed.server]);
    if (entry.def.allowed_tools && !entry.def.allowed_tools.has(parsed.tool)) {
      throw Object.assign(Error(`外部工具未在 allowed_tools 白名单中：${fullName}`),{code:'EXT_MCP_TOOL_DENIED',policyDenied:true});
    }
    if (entry.def.denied_tools && entry.def.denied_tools.has(parsed.tool)) {
      throw Object.assign(Error(`外部工具已被 denied_tools 禁止：${fullName}`),{code:'EXT_MCP_TOOL_DENIED',policyDenied:true});
    }
    let timeoutMs=clampInt(opts.timeoutMs ?? entry.def.timeout_ms,entry.def.timeout_ms,200,MAX_CALL_TIMEOUT_MS);
    const rawDeadline=opts.deadlineMs ?? opts.deadline_ms;
    if (rawDeadline!=null && rawDeadline!=='' && Number.isFinite(Number(rawDeadline))) {
      const remaining=clampInt(Math.max(200,Math.round(Number(rawDeadline)-Date.now())),timeoutMs,200,MAX_CALL_TIMEOUT_MS);
      timeoutMs=Math.min(timeoutMs,remaining);
    }
    const operation_id=opts.operation_id || args?.request_id || randomUUID();
    const run_id=opts.run_id || 'legacy_'+randomUUID();
    const spec={run_id,operation_id,tool:fullName,signature:operationDigest([fullName,args,
      resolve(opts.workspaceDir||workspaceDir||env?.GEMINI_OFFICE_WORKSPACE||entry.def.source),
      entry.def.source,entry.def.transport,entry.def.command,entry.def.args,entry.def.cwd,entry.def.env,entry.def.url,entry.def.headers])};
    const key=JSON.stringify([run_id,operation_id]);
    const changed=()=>Object.assign(Error('外部工具配置已变更，请刷新目录'),{code:'EXT_MCP_CHANGED',policyDenied:true});
    const approved=entry.approvals.get(opts.approvedTool);
    let pinned=opts.catalogVersion,recovered=false;
    let refreshed=!!opts.observedVersion && opts.observedVersion!==pinned;
    const checkDispatch=async(unsent=false)=>{
      if (!pinned && !opts.beforeDispatch) return;
      signal?.throwIfAborted();
      const currentDef=async()=>{
        const def=(await loadConfig({workspaceDir:opts.workspaceDir ?? null})).servers[parsed.server];
        if (closing || !def || getOrCreateEntry(def)!==entry) throw changed();
        return def;
      };
      await currentDef();
      if (pinned && !entry.checkedAt && !refreshed) {
        refreshed=true;
        await discover(entry,signal);
      }
      const tool=entry.toolsByFullName.get(fullName);
      if (pinned && tool?.catalogVersion!==pinned) {
        const next=entry.approvals.get(tool);
        if (!unsent || recovered || !opts.beforeDispatch || !approved || !next ||
            approved.version!==pinned || approved.identity!==next.identity || approved.config!==next.config) throw changed();
        recovered=refreshed=true;
        pinned=next.version;
      }
      const confirmed=await opts.beforeDispatch?.(tool,recovered);
      if (recovered) {
        const def=await currentDef();
        if (confirmed!==opts.approvedTool || approved.config!==configStamps.get(def) ||
            entry.approvals.get(tool)?.identity!==approved.identity || approved.connection!==entry.conn ||
            !validRefreshArgs(tool.inputSchema,args)) throw changed();
      }
      if (pinned && entry.toolsByFullName.get(fullName)!==tool) throw changed();
      signal?.throwIfAborted();
    };
    const active=inFlight.get(key);
    if(active){
      await checkDispatch();
      return active.signature===spec.signature?active.result:operationNotice(spec,'operation_conflict');
    }

    const execute=async()=>{
      const previous=await journal.operationStatus(spec);
      if(previous.phase==='receipt_recorded'){await checkDispatch();return previous.receipt;}
      if(previous.phase==='operation_conflict')return operationNotice(spec,previous.phase);
      if(previous.phase==='claim_pending')return operationNotice(spec,'needs_verification');
      const unsent=previous.phase==='not_dispatched' && !opts.recover_only;
      // Reject stale or unauthorized calls before claiming a write. A claim
      // from an earlier attempt never permits a catalog migration.
      if(pinned && entry.toolsByFullName.get(fullName)?.catalogVersion!==pinned) await checkDispatch(unsent);
      const remoteMeta={'gemini-office/run_id':run_id,'gemini-office/operation_id':operation_id};
      const lookupName=Object.hasOwn(entry.def.receipt_tools,parsed.tool)?entry.def.receipt_tools[parsed.tool]:null;
      const idField=Object.hasOwn(entry.def.idempotency_keys,parsed.tool)?entry.def.idempotency_keys[parsed.tool]:null;
      if(!entry.toolsByFullName.has(fullName) && (entry.def.read_only || idField || lookupName)){
        await discoverServerTools(entry,signal).catch(()=>{});
      }
      const tool=entry.toolsByFullName.get(fullName);
      const readonly=entry.def.read_only===true && tool?.readOnly===true;
      // An annotation or a field named request_id alone is not a server-side deduplication contract.
      const idempotent=tool?.annotations?.idempotentHint===true && typeof idField==='string' &&
        Object.hasOwn(args,idField) && typeof args[idField]==='string' && !!args[idField];
      const connect=()=>ensureConnected(entry,Math.min(timeoutMs,entry.def.discover_timeout_ms),signal);
      const reconcile=async(error)=>{
        const lookup=entry.toolsByFullName.get('ext.'+parsed.server+'.'+lookupName);
        if(entry.def.read_only && lookup?.readOnly && !signal?.aborted){
          try{
            const {conn,lanAllowlist}=await connect();
            await checkDispatch();
            const raw=await conn.request('tools/call',{name:lookup.originalName,arguments:{run_id,operation_id},_meta:remoteMeta},timeoutMs,signal,lanAllowlist);
            const found=raw?.structuredContent||JSON.parse(raw?.content?.[0]?.text||'null');
            if(!raw?.isError && found?.verified===true && found.run_id===run_id && found.operation_id===operation_id && Array.isArray(found.receipt?.content)){
              return await journal.finishOperation(spec,mcpReceipt(found.receipt),{verified:true});
            }
          }catch(err){if(err.policyDenied)throw err; /* The durable claim remains available for another lookup. */}
        }
        return operationNotice(spec,'needs_verification',String(error?.message||error||'原操作已登记，回执待核对'));
      };
      let claimed=previous.phase==='needs_verification';
      if(claimed && (!idempotent || opts.recover_only || await journal.isClosed(run_id)))return reconcile();
      if(opts.recover_only && !readonly)return operationNotice(spec,'not_dispatched');
      for(let attempt=0;;attempt++){
        let dispatched=false;
        try {
          const {conn,lanAllowlist}=await connect();
          signal?.throwIfAborted();
          if(!readonly && !claimed){
            const claim=await journal.claimOperation(spec);
            if(claim.phase==='receipt_recorded'){await checkDispatch();return claim.receipt;}
            if(claim.phase==='needs_verification')return reconcile();
            if(claim.phase==='claim_pending')return operationNotice(spec,'needs_verification');
            if(claim.phase!=='claimed')return operationNotice(spec,claim.phase);
            claimed=true;
          }
          await checkDispatch(attempt===0 && unsent);
          signal?.throwIfAborted();
          dispatched=true;
          const progressToken=randomUUID();
          entry.progressListeners.set(progressToken,typeof opts.onProgress==='function'?opts.onProgress:()=>{});
          let raw;
          try {
            raw=await conn.request('tools/call',{name:parsed.tool,arguments:args,_meta:{...remoteMeta,progressToken}},
              timeoutMs,signal,lanAllowlist,readonly && !recovered);
          } finally {entry.progressListeners.delete(progressToken);}
          if(raw==null && claimed)return reconcile('外部服务尚未返回工具回执');
          recordSuccess(entry);
          const receipt=mcpReceipt(raw??{ok:true});
          return claimed?await journal.finishOperation(spec,receipt):receipt;
        }catch(err){
          if(err.policyDenied)throw err;
          recordFailure(entry,err);
          const transportLost=['EXT_MCP_CRASHED','EXT_MCP_DISCONNECTED','EXT_MCP_WRITE_FAILED'].includes(err.code);
          if(attempt===0 && entry.def.transport==='stdio' && transportLost && !signal?.aborted &&
             entry.circuitOpenUntil<=Date.now() && (!dispatched || !recovered && (readonly || idempotent)))continue;
          if(claimed)return reconcile(err);
          if(!readonly && !dispatched)Object.assign(err,{dispatch_state:'not_dispatched',run_id,operation_id});
          throw err;
        }
      }
    };
    const result=execute();
    inFlight.set(key,{signature:spec.signature,result});
    try{return await result;}finally{inFlight.delete(key);}
  }

  function getServerStatus({workspaceDir:wsOverride=null}={}) {
    const now=Date.now(),scope=JSON.stringify(resolveCandidatePaths(wsOverride));
    const out=Object.create(null);
    for (const entry of servers.values()) {
      if (entry.def.scope!==scope) continue;
      const name=entry.name;
      const state=entry.circuitOpenUntil>now?'open':(entry.consecutiveFailures>0?'half_open':'closed');
      out[name]={
        transport:entry.def.transport,
        connected:Boolean(entry.conn?.connected),
        state,
        consecutive_failures:entry.consecutiveFailures,
        circuit_open_until:entry.circuitOpenUntil || null,
        tool_count:entry.tools.length,
        restarts:entry.restarts,
        last_error:entry.lastError,
        ...(entry.lastProgress?{last_progress:entry.lastProgress}:{})
      };
    }
    return {...out};
  }

  async function close() {
    closing=true;
    configCache=null;
    const all=[...servers.values()];
    servers.clear();
    await Promise.allSettled(all.map(e=>e.conn?.close?.()));
  }

  return {
    loadConfig,
    listTools,
    catalogView,
    getTool,
    callTool,
    getServerStatus,
    close
  };
}
