import {watch} from 'node:fs';
import {readFile,stat} from 'node:fs/promises';
import {auditRunRef,recordAudit,sanitizeAuditToken} from './runtime-audit.mjs';
import './auto-insert/native-protocol.js';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {classifyToolRisk,evaluateToolPolicyGate,hasUninstallerTarget,isAllowed,isDesktopAction,isForegroundAccess,isParallelLaunch,isRevisionDowngrade,isUninstallerTarget,loadLanAllowlist,needsDesktopHandoff,readEffectiveRuntimePolicy} from './policy.mjs';
import {compactCatalog,isTier1Alias,resolveToolAlias,runtimeStatusTool as statusTool} from './tool-catalog.mjs';
import {createReadPool,managedPython} from './office/read-worker.mjs';
import {addResultView,assertResultViewAllowed,createResultViewCache,parseResultView,viewResult} from './result-view.mjs';
// Action-scoped schema hints (G2) shared with office/server.mjs; falls back to full hints if unavailable.
const officeHints=await import('./office/server.mjs').catch(()=>null);

const namespace=process.argv[2];
const companionManifest=new URL('./auto-insert/manifest.json',import.meta.url);
let config=null;
try {
  config=JSON.parse(await readFile(new URL('./backends.json',import.meta.url),'utf8'));
} catch {
  config={
    mcpServers:{
      office:{command:process.execPath,args:[fileURLToPath(new URL('./office/server.mjs',import.meta.url))]}
    }
  };
}
const backend=config?.mcpServers?.[namespace];
if(!backend)throw new Error('Unknown backend: '+String(namespace||''));
let connected, connecting, closing=false;
async function backendClient() {
  if (closing) throw Error('办公连接正在关闭');
  if (connected) return connected;
  if (!connecting) connecting=(async()=>{
    const next=new Client({name:'gemini-office-'+namespace+'-guard',version:'2.0'});
    const env={...process.env,...(backend.env || {}),...(namespace==='office'?{GEMINI_OFFICE_PYTHON:managedPython}:{})};
    const wire=new StdioClientTransport({...backend,env,stderr:'pipe'});
    wire.stderr?.on('data',b=>process.stderr.write(b));
    next.onclose=()=>{if (connected===next) connected=undefined;};
    try {
      await next.connect(wire,{timeout:25000});
      if (closing) throw Error('办公连接已关闭');
      connected=next;
      return next;
    } catch (error) {await wire.close().catch(()=>{});throw error;}
  })().finally(()=>{connecting=undefined;});
  return connecting;
}
async function callBackend(params,schema,options) {
  const client=await backendClient();
  return client.callTool(params,schema,options);
}
const catalog=(await (await backendClient()).listTools()).tools;
const projectPathFields = {
  read_file:['path'], read_multiple_files:['paths'], write_file:['path'], edit_block:['file_path'],
  get_file_info:['path'], list_directory:['path'], create_directory:['path'],
  move_file:['source','destination'], start_search:['path'], write_pdf:['path','outputPath']
};
if(namespace==='desktop-commander') {
  for (const tool of catalog) if (Object.hasOwn(projectPathFields,tool.name)) {
    tool.inputSchema.properties.project_root={type:'string',description:'可选。项目对话传入已绑定的绝对根目录，文件路径按该目录解析。'};
  }
}
const names=new Set(catalog.map(t=>t.name));
const catalogByName=new Map(catalog.map(t=>[t.name,t]));
const TOOL_EXAMPLES={
  'office.tool_help':{tool:'office.deliver'},
  'office.files':{action:'read_text',path:'desktop:notes.txt',offset:0,limit:12000},
  'office.web_fetch':{url:'https://example.com'},
  'office.exec_pty':{task_id:'default',command:'pwd',yield_ms:3000},
  'office.write_stdin':{session_id:'pty_1',chars:'yes\n',yield_ms:2000},
  'office.apply_patch':{patch:'*** Begin Patch\n*** Update File: app.py\n@@\n-old\n+new\n*** End Patch'},
  'office.plan':{action:'set',steps:[{step:'读取资料',status:'completed'},{step:'修改代码',status:'in_progress'}]},
  'office.wait':{action:'start',kind:'download_fs',folder:'downloads:',filename_pattern:'*.zip'},
  'office.read_spill':{spill_id:'spill_abc123',offset:0,limit:12000},
  'office.query':{sources:[{name:'t',path:'downloads:data.csv'}],queries:[{name:'q',sql:'SELECT * FROM t LIMIT 20'}]},
  'office.code_exec':{run_id:'cmd-1',command:'Get-ChildItem'},
  'office.python_script':{run_id:'py-1',script:'print(1+1)'},
  'office.browser':{action:'open',url:'https://example.com',request_id:'open-1'},
  'office.git':{action:'status'},
  'office.code_context':{project_root:'C:\\path\\to\\project',mode:'overview'},
  'office.code_patch':{project_root:'C:\\path\\to\\project',files:[{path:'app.py',base_sha256:'<sha256>',edits:[{old_text:'old',new_text:'new'}]}]},
  'office.code_check':{project_root:'C:\\path\\to\\project',run_id:'chk-1',target:'python:unittest'},
  'office.batch':{request_id:'batch-1',steps:[{tool:'inspect',args:{path:'downloads:a.csv'}}]},
  'office.publish':{job_id:'rep-1',output_path:'desktop:汇总.xlsx',overwrite:true},
  'office.browser_workflow':{source_url:'https://example.com/list',browse:{action:'observe'}},
  'office.project_context':{project_root:'C:\\path\\to\\project',search:'keyword'},
  'office.recent_files':{location:'downloads',name_contains:'报表'},
  'office.inspect':{path:'downloads:data.xlsx'},
  'office.inspect_many':{paths:['downloads:a.csv','downloads:b.csv']},
  'office.lookup_records':{keys:['001'],sources:[{path:'downloads:data.xlsx',key:'单号',fields:['金额']}]},
  'office.resolve_record':{key:'单号',value:'001',source:{path:'downloads:a.xlsx'}},
  'office.deliver':{job_id:'rep-1',sources:[{name:'t',path:'downloads:data.csv'}],queries:[{name:'q',sql:'SELECT * FROM t'}],xlsx:{filename:'汇总.xlsx',sheets:[{name:'明细',table:'q'}]}},
  'office.fill_template':{job_id:'fill-1',template:{path:'desktop:模板.xlsx',key:'单号'},source:{path:'downloads:明细.csv',key:'单号'},fields:[{source:'金额',target:'金额'}],filename:'已回填.xlsx'},
  'office.checkpoint':{job_id:'task-1',goal:'整理月报',state:'in_progress'},
  'office.status':{job_id:'rep-1'},
  'office.open_output':{job_id:'rep-1',filename:'汇总.xlsx'},
  'office.verify':{paths:['desktop:汇总.xlsx']},
  'windows.Window':{action:'snapshot',match:'记事本',use_vision:true},
  'windows.App':{mode:'launch',name:'微信',include_snapshot:true},
  'windows.Screen':{scope:'full',return_image:true},
  'windows.Clipboard':{action:'read'},
  'windows.ControlStatus':{}
};
// Wave 5 (Arbitration 1 alignment): Reuse NON_SCHEMA_PHASES / NON_SCHEMA_ERROR_RE / SCHEMA_ERROR_RE
// from office/server.mjs as single source of truth whenever loaded, keeping tightened fallback rules synced.
const GUARD_NON_SCHEMA_EXTRA_RE=/已由.*停止|恢复桌面操作/i;
const FALLBACK_NON_SCHEMA_PHASES=new Set(['needs_confirmation','awaiting_user','waiting_for_foreground','waiting_for_idle','waiting_external','cancelled','stopped','timed_out','publication_pending','needs_review','running','working']);
const FALLBACK_NON_SCHEMA_ERROR_RE=/desktop_stopped|READ_ONLY|权限|并行办公中|取消排队|连接正在关闭|连接已关闭|超时|timeout|busy|user_takeover|focus_changed|needs_confirmation|needs_user_login|origin_unapproved|找不到本机文件|找不到本机数据源|找不到任务|找不到缓存回执|找不到活跃的终端会话|桌面操作已急停|禁止访问|目标文件已存在|目标已存在|同名文件已存在|已取消|已停止|未找到已安装|page_session_mismatch|page_reopen_required|view_expired|view_changed|frame_changed|未绑定项目|运行配置|账户数据|普通工作文件夹|路径越界|不在项目范围|已由.*停止|恢复桌面操作/i;
const FALLBACK_SCHEMA_ERROR_RE=/参数|必填|缺少|无效|未知|格式|不支持|不符合|请选择|请传|传\s|回执内查找|步骤|范围|超出|长度|数组|对象|字符串|整数|布尔|oneOf|required|missing|invalid|unknown|schema|steps|sources|queries|xlsx|docx|summary|action|mode|fields|project_root|selector|max_items/i;
const NON_SCHEMA_PHASES=officeHints?.NON_SCHEMA_PHASES instanceof Set?officeHints.NON_SCHEMA_PHASES:FALLBACK_NON_SCHEMA_PHASES;
const NON_SCHEMA_ERROR_RE=officeHints?.NON_SCHEMA_ERROR_RE instanceof RegExp?officeHints.NON_SCHEMA_ERROR_RE:FALLBACK_NON_SCHEMA_ERROR_RE;
const SCHEMA_ERROR_RE=officeHints?.SCHEMA_ERROR_RE instanceof RegExp?officeHints.SCHEMA_ERROR_RE:FALLBACK_SCHEMA_ERROR_RE;
function summarizeSchema(schema,depth=0) {
  if (!schema || typeof schema!=='object') return 'any';
  if (schema.const!==undefined) return {const:schema.const};
  if (schema.enum) return {type:schema.type || 'string',enum:schema.enum};
  if (schema.properties) {
    if (depth>=3) return {type:'object',keys:Object.keys(schema.properties).slice(0,12)};
    const req=new Set(schema.required || []);
    const out={};
    for (const [k,v] of Object.entries(schema.properties)) {
      if ((k==='result_page' || k==='result_view') && depth===0) continue;
      out[req.has(k)?k+'*':k]=summarizeSchema(v,depth+1);
    }
    return depth===0?out:{type:'object',...(schema.required?.length?{required:schema.required}:{}),properties:out};
  }
  if (schema.type==='array') return {type:'array',items:depth>=3?'any':summarizeSchema(schema.items,depth+1)};
  if (schema.anyOf || schema.oneOf) return {oneOf:(schema.anyOf || schema.oneOf).slice(0,4).map(s=>summarizeSchema(s,depth+1))};
  return {type:schema.type || 'any',...(schema.description && depth<2?{desc:schema.description.slice(0,80)}:{})};
}
function schemaErrorHint(toolName,args,message,parsed=null) {
  if (!message || typeof message!=='string') return null;
  if (parsed && (NON_SCHEMA_PHASES.has(parsed.phase) || parsed.review_id || parsed.approval_id)) return null;
  if (NON_SCHEMA_ERROR_RE.test(message) || GUARD_NON_SCHEMA_EXTRA_RE.test(message) || FALLBACK_NON_SCHEMA_ERROR_RE.test(message)) return null;
  const tool=catalogByName.get(toolName);
  if (!tool) return null;
  const schema=tool.inputSchema || {};
  const props=schema.properties || {};
  const input=args && typeof args==='object' && !Array.isArray(args)?args:{};
  const missingReq=(schema.required || []).filter(k=>!Object.hasOwn(input,k) && !(k==='job_id' && toolName==='deliver') && !(k==='run_id' && ['code_exec','python_script'].includes(toolName)));
  const knownAliases=new Set(['code','output_dir','result_view','任务编号','引擎','输出路径','输出目录','覆盖','数据源','来源','查询','汇总','表格','excel','文档','word']);
  const unknownKeys=Object.keys(input).filter(k=>!k.startsWith('_') && !knownAliases.has(k) && !Object.hasOwn(props,k));
  if (!(parsed?.kind==='KeyError' || parsed?.kind==='TypeError' || missingReq.length>0 || unknownKeys.length>0 || SCHEMA_ERROR_RE.test(message))) return null;
  const full=namespace+'.'+toolName;
  const spec=officeHints?.ACTION_PARAM_HINTS?.[full];
  const discVal=spec?input[spec.key]:undefined;
  const helpArgs={tool:full,...(typeof discVal==='string' && spec.map?.[discVal]?{[spec.key]:discVal}:{})};
  let expected;
  try {
    expected=typeof officeHints?.narrowExpectedParams==='function'
      ? officeHints.narrowExpectedParams(full,schema,input,message,missingReq,summarizeSchema)
      : summarizeSchema(schema,0);
  } catch {expected=summarizeSchema(schema,0);}
  return {
    ...(missingReq.length?{missing_required:missingReq}:{}),
    ...(unknownKeys.length?{unknown_params:unknownKeys}:{}),
    expected_params:expected,
    example:TOOL_EXAMPLES[full] ?? {},
    help_hint:`可调用 office.tool_help(${JSON.stringify(helpArgs)}) 查看${helpArgs[spec?.key]?'该动作':'完整'}参数`
  };
}
function enrichErrorResult(result,toolName,args) {
  if (!result?.isError || !Array.isArray(result.content) || result.content[0]?.type!=='text') return result;
  const raw=result.content[0].text;
  let parsed=null;
  try {parsed=JSON.parse(raw);} catch {}
  if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
    if (parsed.expected_params) return result;
    const hint=schemaErrorHint(toolName,args,parsed.error || '',parsed);
    if (!hint) return result;
    return {...result,content:[{...result.content[0],text:JSON.stringify({...parsed,...hint})},...result.content.slice(1)]};
  }
  const hint=schemaErrorHint(toolName,args,raw);
  if (!hint) return result;
  return {...result,content:[{...result.content[0],text:JSON.stringify({ok:false,error:raw,...hint})},...result.content.slice(1)]};
}
const backendViews=new Set(catalog.filter(t=>Object.hasOwn(t.inputSchema?.properties || {},'result_view')).map(t=>t.name));
const viewTools=new Set(catalog.filter(tool=>addResultView(namespace,tool)).map(tool=>tool.name));
const viewCache=createResultViewCache();
const HEAVY_WRITER_TOOLS=new Set(['deliver','fill_template','resume','publish']);
compactCatalog(namespace,namespace==='office'?[...catalog,statusTool]:catalog);
const pathPool=namespace==='desktop-commander' ? createReadPool(managedPython,
  fileURLToPath(new URL('./office/worker.py',import.meta.url)),'--paths') : null;
const server=new Server({name:`Gemini ${namespace}`,version:'1.1.0'},{capabilities:{tools:{}}});
const policyDirPath=fileURLToPath(new URL('./',import.meta.url));
const policyWatchNames=new Set(['runtime-policy.json','desktop-access.txt','desktop-handoff.txt','desktop-stop.txt','desktop-stop-generation.txt']);
const policyFileCache=new Map();
let policyWatchActive=false,policyWatcher=null,policyWatchEpoch=0,policyWatcherRetryTimer=null,policyWatcherRetryMs=250;
function schedulePolicyWatcherRebuild() {
  if (closing || policyWatcher || policyWatcherRetryTimer) return;
  const delayMs=policyWatcherRetryMs;
  policyWatcherRetryMs=Math.min(5000,policyWatcherRetryMs*2);
  policyWatcherRetryTimer=setTimeout(()=>{
    policyWatcherRetryTimer=null;
    ensurePolicyWatcher();
  },delayMs);
  policyWatcherRetryTimer.unref?.();
}
function ensurePolicyWatcher() {
  if (policyWatcher || closing) return;
  try {
    policyWatcher=watch(policyDirPath,{persistent:false},(_,filename)=>{
      policyWatchEpoch++;
      if (!filename) {
        for (const entry of policyFileCache.values()) entry.dirty=true;
      } else {
        const lower=String(filename).toLowerCase();
        if (policyWatchNames.has(lower)) {
          const entry=policyFileCache.get(lower);
          if (entry) entry.dirty=true;
        }
      }
    });
    policyWatcher.on('error',()=>{
      policyWatchActive=false;
      const broken=policyWatcher;
      policyWatcher=null;
      try {broken?.close();} catch {}
      policyWatchEpoch++;
      for (const entry of policyFileCache.values()) entry.dirty=true;
      schedulePolicyWatcherRebuild();
    });
    policyWatchActive=true;
    policyWatcherRetryMs=250;
  } catch {
    policyWatchActive=false;
    policyWatcher=null;
    schedulePolicyWatcherRebuild();
  }
}
ensurePolicyWatcher();
async function retryFs(fn,attempts=6) {
  for (let i=0;;i++) {
    try {return await fn();}
    catch(error) {
      if (i>=attempts-1 || !['EPERM','EBUSY','EACCES','EMFILE','ENFILE','EAGAIN'].includes(error?.code)) throw error;
      await new Promise(resolve=>setTimeout(resolve,25*(i+1)));
    }
  }
}
async function readPolicyCached(filename,{bypassCache=false}={}) {
  ensurePolicyWatcher();
  const url=new URL('./'+filename,import.meta.url);
  for (let race=0;race<3;race++) {
    const startEpoch=policyWatchEpoch;
    const now=Date.now();
    const cached=policyFileCache.get(filename);
    const canUseCache=!bypassCache && policyWatchActive;
    let info;
    try {info=await retryFs(()=>stat(url,{bigint:true}));}
    catch(error) {
      if (error?.code==='ENOENT') {
        if (policyWatchEpoch!==startEpoch) {
          policyFileCache.delete(filename);
          if (race<2) continue;
        } else if (policyWatchActive) {
          policyFileCache.set(filename,{exists:false,mtimeNs:null,size:null,value:null,at:Date.now(),dirty:false});
        } else {
          policyFileCache.delete(filename);
        }
        throw error;
      }
      policyFileCache.delete(filename);
      throw error;
    }
    if (canUseCache && cached && !cached.dirty && policyWatchEpoch===startEpoch && cached.exists &&
        cached.mtimeNs===info.mtimeNs && cached.size===info.size && cached.ino===info.ino) {
      cached.at=now;
      return cached.value;
    }
    try {
      const value=await retryFs(()=>readFile(url,'utf8'));
      if (policyWatchEpoch!==startEpoch) {
        policyFileCache.delete(filename);
        if (race<2) continue;
        return value;
      }
      if (policyWatchActive && value.trim()) {
        policyFileCache.set(filename,{exists:true,mtimeNs:info.mtimeNs,size:info.size,ino:info.ino,value,at:Date.now(),dirty:false});
      } else {
        policyFileCache.delete(filename);
      }
      return value;
    } catch(error) {
      if (error?.code==='ENOENT') {
        if (policyWatchEpoch!==startEpoch) {
          policyFileCache.delete(filename);
          if (race<2) continue;
        } else if (policyWatchActive) {
          policyFileCache.set(filename,{exists:false,mtimeNs:null,size:null,value:null,at:Date.now(),dirty:false});
        } else {
          policyFileCache.delete(filename);
        }
        throw error;
      }
      policyFileCache.delete(filename);
      throw error;
    }
  }
  policyFileCache.delete(filename);
  const err=new Error('ENOENT');err.code='ENOENT';throw err;
}
async function policy() {
  const p=await readEffectiveRuntimePolicy(policyDirPath,async(name,fallback,opts)=>{
    try {return await readPolicyCached(name,opts);}
    catch(error){
      if(error?.code!=='ENOENT')throw error;
      return fallback;
    }
  });
  if(p.corrupt)policyFileCache.delete('runtime-policy.json');
  return p;
}
async function desktopUntil() {
  try {
    const until=Number((await readPolicyCached('desktop-handoff.txt')).trim());
    return Number.isSafeInteger(until) && until>Date.now()?until:null;
  } catch {return null;}
}
async function desktopStopped() {
  ensurePolicyWatcher();
  const url=new URL('./desktop-stop.txt',import.meta.url);
  for (let race=0;race<3;race++) {
    const startEpoch=policyWatchEpoch;
    try {
      const info=await retryFs(()=>stat(url,{bigint:true}));
      if (policyWatchActive && policyWatchEpoch===startEpoch) {
        policyFileCache.set('desktop-stop.txt',{exists:true,mtimeNs:info.mtimeNs,size:info.size,value:'',at:Date.now(),dirty:false});
      } else {
        policyFileCache.delete('desktop-stop.txt');
      }
      return true;
    }
    catch(error) {
      policyFileCache.delete('desktop-stop.txt');
      if(error?.code==='ENOENT') {
        if (policyWatchEpoch!==startEpoch) {
          if (race<2) continue;
          return true;
        }
        return false;
      }
      return true;
    }
  }
  policyFileCache.delete('desktop-stop.txt');
  return true;
}
async function readStopGeneration() {
  try {
    const raw=await readPolicyCached('desktop-stop-generation.txt',{bypassCache:true});
    const trimmed=raw.trim();
    if (trimmed) return trimmed;
    const info=await retryFs(()=>stat(new URL('./desktop-stop-generation.txt',import.meta.url),{bigint:true}));
    return info?.mtimeNs?.toString() || '';
  } catch(error) {
    if (error?.code==='ENOENT') return '';
    return 'err:'+Date.now();
  }
}
async function scopedDesktopArgs(name,args,signal) {
  const {project_root,...clean}=args;
  if (!Object.hasOwn(projectPathFields,name)) throw new Error('此工具没有项目文件路径参数。');
  if (clean.isUrl) throw new Error('项目文件工具需要本机路径。读取网址时使用网页工具。');
  const paths=[], slots=[];
  function collect(target,field) {
    if (!Object.hasOwn(target,field)) return;
    const list=field==='paths';
    if (list && !Array.isArray(target[field])) throw new Error('paths 应为文件路径列表。');
    const values=list?target[field]:[target[field]];
    if (values.length>1024) throw new Error('一次最多处理 1024 个本机路径。');
    slots.push({target,field,list,start:paths.length,length:values.length});paths.push(...values);
  }
  for (const field of projectPathFields[name]) collect(clean,field);
  if (name==='write_pdf' && Array.isArray(clean.content)) {
    clean.content=clean.content.map(op=>({...op}));
    for (const op of clean.content) collect(op,'sourcePdfPath');
  }
  const readInputs=name==='read_file' || name==='read_multiple_files';
  const result=await pathPool.call('resolve_paths',{project_root,paths,read_inputs:readInputs,recursive:['start_search','move_file'].includes(name)},signal);
  if (!result.ok) throw Error(result.error);
  for (const {target,field,list,start,length} of slots)
    target[field]=list?result.paths.slice(start,start+length):result.paths[start];
  return clean;
}
const primaryWindows=new Set(['Window','App','ControlStatus','Screen','Clipboard']);
const primaryDesktop=new Set(['read_file','read_multiple_files','write_file']);
const quietOffice=new Set(['form_batch','resume','resolve_record']);
let foregroundQueue=Promise.resolve();
async function modeSnapshot() {
  const [p, stopped, until, stopGen]=await Promise.all([
    policy(),
    desktopStopped(),
    desktopUntil(),
    readStopGeneration()
  ]);
  return {
    access:p.access_mode,
    policyMode:p.mode || 'normal',
    stopped,
    stopGen,
    handoffActive:Boolean(until)
  };
}
function extractAuditAction(toolName,rawArgs) {
  if (!rawArgs || typeof rawArgs!=='object' || Array.isArray(rawArgs)) return undefined;
  if (toolName==='web_fetch') {
    const method=typeof rawArgs.method==='string'?rawArgs.method.trim().toUpperCase():'GET';
    return sanitizeAuditToken(method);
  }
  if (toolName==='wait') {
    const act=sanitizeAuditToken(rawArgs.action);
    const kind=sanitizeAuditToken(rawArgs.kind);
    return act && kind ? sanitizeAuditToken(act+':'+kind) : (act || kind);
  }
  for (const key of ['action','mode','scope']) {
    const tok=sanitizeAuditToken(rawArgs[key]);
    if (tok) return tok;
  }
  return undefined;
}
function extractResultDiagnostics(result) {
  let phase=result?.isError?'failed':'ok', business=result?.isError?'failed':'answered';
  let errorCode=result?.isError?'tool_error':undefined;
  const raw=Array.isArray(result?.content) && result.content[0]?.type==='text'?result.content[0].text:'';
  if (typeof raw==='string' && raw.startsWith('{')) {
    try {
      const parsed=JSON.parse(raw);
      if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
        business=globalThis.GeminiOfficeProtocol.receiptState(parsed,!result.isError);
        const p=sanitizeAuditToken(parsed.phase) || sanitizeAuditToken(parsed.status);
        if (p) phase=p;
        else if (parsed.ok===false && phase==='ok') phase='failed';
        const ec=sanitizeAuditToken(parsed.error_code) || sanitizeAuditToken(parsed.code) ||
          (['pending','failed'].includes(business) ? (sanitizeAuditToken(parsed.reason) || sanitizeAuditToken(parsed.status)) : undefined);
        if (ec) errorCode=ec;
      }
    } catch {}
  }
  return {phase,error_code:errorCode,business};
}
function classifyCatchDiagnostics(error,aborted) {
  if (aborted) return {phase:'cancelled',error_code:'cancelled'};
  const msg=String(error?.message || '');
  const isTimeout=/timeout|timed.?out|超时/i.test(msg) || /ETIMEDOUT|TimeoutError/i.test(String(error?.code || error?.name || ''));
  if (error?.policyDenied) {
    return {phase:'rejected',error_code:sanitizeAuditToken(error.errorCode) || 'policy_denied'};
  }
  if (isTimeout) return {phase:'timeout',error_code:sanitizeAuditToken(error?.errorCode || error?.code) || 'timeout'};
  return {phase:'failed',error_code:sanitizeAuditToken(error?.errorCode || error?.code) || 'error'};
}
const published=namespace==='office'?[...catalog.filter(t=>!quietOffice.has(t.name)),statusTool]:
  catalog.filter(t=>(namespace==='windows'?primaryWindows:primaryDesktop).has(t.name));
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:published}));
server.setRequestHandler(CallToolRequestSchema,async({params},extra)=>{
  const started=Date.now();
  let allowed=false,outcome='ok',auditMode=undefined,auditPhase='ok',auditErrorCode=undefined;
  let auditPolicyMode,auditRiskDims;
  let businessOutcome='failed',transportOutcome='error';
  let resolvedName=params.name;
  let resolvedArgs=params.arguments || {};
  if (typeof params.name==='string' && !names.has(params.name) && isTier1Alias(params.name)) {
    const availableInNs=new Set([...names].map(n=>namespace+'.'+n));
    const mapped=resolveToolAlias(params.name,resolvedArgs,availableInNs);
    if (mapped.canonical && mapped.canonical.startsWith(namespace+'.')) {
      resolvedName=mapped.canonical.slice(namespace.length+1);
      resolvedArgs=mapped.args || resolvedArgs;
      params={...params,name:resolvedName,arguments:resolvedArgs};
    }
  }
  const auditAction=extractAuditAction(resolvedName,resolvedArgs);
  const observed=(result,raw=result)=>{
    transportOutcome='received';
    const diag=extractResultDiagnostics(raw);
    businessOutcome=diag.business;
    if (result.isError) outcome='tool_error';
    else if (['pending','failed'].includes(businessOutcome)) outcome=businessOutcome;
    auditPhase=diag.phase;
    auditErrorCode=diag.error_code;
    return result;
  };
  let release;
  try {
    let p=await policy();
    const initialAccess=p.access_mode;
    auditMode=initialAccess;
    auditPolicyMode=p.mode;
    if (needsDesktopHandoff(namespace,params.name,params.arguments || {},initialAccess)) {
      const previous=foregroundQueue;
      let releaseOwn;
      const own=new Promise(resolve=>{releaseOwn=resolve;});
      foregroundQueue=previous.then(()=>own);
      release=()=>{releaseOwn?.();};
      const submitted=await modeSnapshot();
      if (extra.signal) {
        await new Promise((resolveWait,rejectWait)=>{
          if (extra.signal.aborted) {rejectWait(extra.signal.reason || Error('前台排队操作已取消'));return;}
          const onAbort=()=>rejectWait(extra.signal.reason || Error('前台排队操作已取消'));
          extra.signal.addEventListener('abort',onAbort,{once:true});
          previous.then(()=>{extra.signal.removeEventListener('abort',onAbort);resolveWait();});
        });
      } else {
        await previous;
      }
      const current=await modeSnapshot();
      auditMode=current.access;
      auditPolicyMode=current.policyMode;
      if(current.stopped)throw Object.assign(Error('桌面操作已由急停停止。'),{policyDenied:true,errorCode:'desktop_stopped'});
      if(extra.signal?.aborted || isRevisionDowngrade(submitted,current)) throw Object.assign(Error('权限已更改，已取消排队中的前台操作'),{policyDenied:true,errorCode:'policy_downgrade'});
      p=await policy();
    }
    const access=p.access_mode;
    auditMode=access;
    auditPolicyMode=p.mode;

    if(namespace==='office'&&resolvedName==='runtime_status') {const until=access==='readonly'?null:await desktopUntil();allowed=true;return {content:[{type:'text',text:JSON.stringify({runtime:JSON.parse(await readFile(companionManifest,'utf8')).version,access_mode:access,desktop_mode:isForegroundAccess(access)?'full':until?'handoff':access==='readonly'?'readonly':'parallel',desktop_handoff_until:until,
      parallel_app_launch:true,...(access==='background'&&!until?{desktop_handoff_control:'extension_popup',desktop_handoff_controls:['gemini_workspace','extension_popup']}:{}),
      query:names.has('query'),wait:names.has('wait'),ocr_workers:1,project_trust:'opt_in',code_context:names.has('code_context'),code_patch:names.has('code_patch'),code_check:names.has('code_check'),
      batch:true,browser:true,code_exec:true,python_script:true,scanned_pdf_images:true,linked_folders:true,output_publish:true,same_tab_continuation:true,quoted_model_checkpoints:true,verified_record_submission:true,legacy_office_read:true,read_workers:4,image_read_workers:2,received_files:true,batch_document_search:true,grouped_workbook:true,result_view:true,browser_workflow:true,browser_workflow_batch:true,browser_query_actions:true,verified_project_skills:true,folder_projects:true,project_skill_search:true,project_search:true,record_lookup:true,linked_records:true,web_form_batch:true,image_protocol:'GEMINI_OFFICE_IMAGE_V1',model_binding:'none',mode:p.mode,read_only_scope:p.scope||null})}]};}
    if(!names.has(resolvedName))throw Object.assign(new Error('未知工具，请先查询工具定义。'),{errorCode:'unknown_tool'});
    allowed=isAllowed(p,namespace,resolvedName,resolvedArgs);
    if(!allowed){
      throw Object.assign(new Error(p.mode==='readonly'?'电脑权限为只读，可列窗口、查看快照及核对回执。':'READ_ONLY_VALIDATION：当前处于只读核验模式，此写入操作未执行。可读取网页、截图和任务状态。'),{policyDenied:true,errorCode:p.corrupt?'policy_corrupt_readonly':'readonly_blocked'});
    }
    let args=resolvedArgs, view;
    const lanAllowlist=await loadLanAllowlist({runtimePolicy:p,runtimeDir:policyDirPath,workspaceDir:args?.project_root || null});
    const risk=classifyToolRisk(namespace,resolvedName,args,{workspaceRoot:args?.project_root || '',lanAllowlist});
    auditRiskDims=risk.dimensions;
    const gate=evaluateToolPolicyGate(risk,p,{group:namespace});
    if (!gate.allowed) {
      allowed=false;
      throw Object.assign(Error(gate.error),{policyDenied:true,errorCode:gate.error_code});
    }
    if (hasUninstallerTarget(namespace, resolvedName, args)) {
      allowed=false;
      throw Object.assign(Error('不自动执行卸载入口，如需卸载请手动操作。'),{policyDenied:true,errorCode:'uninstaller_blocked'});
    }
    const requiresHandoff=needsDesktopHandoff(namespace,resolvedName,args,access);
    const simpleLaunch=namespace==='windows' && resolvedName==='App' && isParallelLaunch(args,access);
    const desktopAction=isDesktopAction(namespace,resolvedName,args,access);
    if (desktopAction && await desktopStopped()) {
      allowed=false;
      throw Object.assign(Error('桌面操作已由 Ctrl+Alt+Shift+Backspace 停止。可在办公面板点「恢复桌面操作」。'),{policyDenied:true,errorCode:'desktop_stopped'});
    }
    const handoff=isForegroundAccess(access) || ((requiresHandoff || simpleLaunch) && await desktopUntil());
    if (requiresHandoff && !handoff) {
      allowed=false;
      throw Object.assign(Error('并行办公中。桌面应用用 windows.Window 的 list、snapshot、act 在后台操作，启动用 windows.App 的 launch。网页用 office.browser。需要共享前台快捷键时可在办公扩展面板交接。'),{policyDenied:true,errorCode:'handoff_required'});
    }
    if (Object.hasOwn(args,'result_view') && !backendViews.has(resolvedName)) {
      if (!viewTools.has(resolvedName)) throw Object.assign(Error('这个工具不支持回执内查找，请查看其参数说明。'),{errorCode:'result_view_unsupported'});
      if (namespace==='windows' && resolvedName==='App' && args.mode!=='find') throw Object.assign(Error('只有查找应用（mode=find）支持回执内查找。'),{errorCode:'result_view_unsupported'});
      if (namespace==='desktop-commander' && args.isUrl) throw Object.assign(Error('回执内查找支持本地文件，请用原工具读取网址。'),{errorCode:'result_view_unsupported'});
      assertResultViewAllowed(namespace+'.'+resolvedName,args);
      const {result_view,...original}=args;
      view=parseResultView(result_view,namespace+'.'+resolvedName);args=original;
    }
    const sourceArgs=args;
    if (namespace==='desktop-commander' && args.isUrl)
      throw Object.assign(new Error('读取网址请使用 office.web_fetch 工具。'),{errorCode:'invalid_url_tool'});
    if (namespace==='desktop-commander' && (Object.hasOwn(args,'project_root') || projectPathFields[resolvedName]))
      args=await scopedDesktopArgs(resolvedName,args,extra.signal);
    if(namespace==='windows' && resolvedName==='ControlStatus') {
      const current=await callBackend({name:'ControlStatus',arguments:args},undefined,{signal:extra.signal,timeout:12000});
      if(current.isError) return observed(current);
      const native=JSON.parse(current.content[0].text);
      const status={...native,access_mode:access,desktop_handoff_until:access==='readonly'?null:await desktopUntil(),window_input:'target_window',
        parallel_app_launch:p.mode!=='read_only_validation',...(isForegroundAccess(access)?{foreground_ready:!native.desktop_stopped}:access==='background'?{handoff_control:'Gemini 本地办公扩展面板'}:{})};
      return observed({structuredContent:status,content:[{type:'text',text:JSON.stringify(status)}]});
    }
    const fullTool=namespace+'.'+resolvedName;
    const cachedViewSource=view?.cursor ? viewCache.get(fullTool,sourceArgs,view) : null;
    if (cachedViewSource) {
      const viewed=viewResult(cachedViewSource,fullTool,sourceArgs,view);
      viewCache.set(fullTool,sourceArgs,view,cachedViewSource,viewed);
      return observed(enrichErrorResult(viewed,resolvedName,sourceArgs),cachedViewSource);
    }
    const isHeavyWriter=namespace==='office' && (HEAVY_WRITER_TOOLS.has(resolvedName) ||
      (resolvedName==='files' && ['compress','extract','copy','move'].includes(args?.action)) ||
      (resolvedName==='batch' && Array.isArray(args?.steps) && args.steps.some(s=>{
        const t=typeof s?.tool==='string'?(s.tool.startsWith('office.')?s.tool.slice(7):s.tool):'';
        return HEAVY_WRITER_TOOLS.has(t) || (t==='files' && ['compress','extract','copy','move'].includes(s?.args?.action));
      })));
    const isPdfOcrExport=(tool,a)=>(tool==='inspect' || tool==='office.inspect') &&
      a?.mode==='extract_to_file' && a.ocr===true && /\.pdf$/i.test(a.path);
    const pdfOcrExport=namespace==='office' && (isPdfOcrExport(resolvedName,args) ||
      (resolvedName==='batch' && Array.isArray(args?.steps) && args.steps.some(s=>isPdfOcrExport(s?.tool,s?.args))));
    const defaultTimeout=isHeavyWriter?610000:pdfOcrExport?230000:125000;
    const rawMetaTimeout=params?._meta?.timeout_ms ?? extra?._meta?.timeout_ms;
    const parsedMetaTimeout=rawMetaTimeout!=null && rawMetaTimeout!==''?Number(rawMetaTimeout):NaN;
    const backendTimeout=Number.isFinite(parsedMetaTimeout) && parsedMetaTimeout>0
      ? Math.max(5000,Math.min(640000,Math.round(parsedMetaTimeout)))
      : defaultTimeout;
    const callOptions={signal:extra.signal,timeout:backendTimeout};
    const result=await callBackend({...params,name:resolvedName,arguments:args},undefined,callOptions);
    const viewed=viewResult(result,fullTool,sourceArgs,view);
    if (view && !view.unfiltered) viewCache.set(fullTool,sourceArgs,view,result,viewed);
    return observed(enrichErrorResult(viewed,resolvedName,sourceArgs),result);
  } catch(error) {
    outcome=extra.signal?.aborted?'cancelled':(error.policyDenied?'rejected':allowed?'failed':'rejected');
    const diag=classifyCatchDiagnostics(error,Boolean(extra.signal?.aborted));
    if(error.policyDenied && !auditRiskDims)auditRiskDims=classifyToolRisk(namespace,resolvedName,resolvedArgs).dimensions;
    auditPhase=diag.phase;
    auditErrorCode=diag.error_code;
    const hint=error.policyDenied?null:schemaErrorHint(resolvedName,resolvedArgs,error.message);
    const text=hint?JSON.stringify({ok:false,error:error.message,...hint}):error.message;
    return {isError:true,content:[{type:'text',text}]};
  }
  finally {
    release?.();
    // Metadata only; no business content, arguments, screenshots or credentials.
    void recordAudit({
      time:new Date().toISOString(),
      tool:namespace+'.'+resolvedName,
      allowed,
      outcome,
      elapsed_ms:Date.now()-started,
      action:auditAction,
      mode:auditMode,
      policy_mode:auditPolicyMode,
      risk_dims:auditRiskDims,
      phase:auditPhase,
      error_code:auditErrorCode,
      transport_outcome:transportOutcome,business_outcome:businessOutcome,
      run_ref:auditRunRef(params?._meta?.run_id||resolvedArgs?.run_id),
      worker_pool:'guard:'+namespace
    }).catch(()=>{});
  }
});
server.onclose=()=>{closing=true;if (policyWatcherRetryTimer) {clearTimeout(policyWatcherRetryTimer);policyWatcherRetryTimer=null;} if (policyWatcher) {try {policyWatcher.close();} catch {} policyWatcher=null;policyWatchActive=false;} pathPool?.close();void connected?.close();};
process.stdin.once('end',()=>void server.close().catch(()=>{}));
await server.connect(new StdioServerTransport());
