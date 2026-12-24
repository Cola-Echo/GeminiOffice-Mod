import {PRIMARY_NATIVE_TOOLS,PUBLIC_SWARM_ACTIONS} from '../tool-catalog.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import {settleOptions,watchTimeout} from './watch-options.mjs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_RESULT_IMAGES, withImageEnvelopes } from '../image-wire.mjs';
import { createReadPool, DEFAULT_WORKER_TIMEOUT_MS, MAX_WORKER_TIMEOUT_MS, killProcessTree, managedPython, resolveDirectPython, runSoftStopReceipt } from './read-worker.mjs';
import {createPtyWorker,createPtyWorkerPool} from './pty-worker.mjs';
import {callExecutor} from '../cua-v2/executor-client.mjs';
import {windowTool,compactObservation} from './window-rpc.mjs';
import {BROWSER_WAVE3_TOP_PROPS,columnarObservation} from './window-schema.mjs';
import {mediaTools} from './media-tools.mjs';
import {appTool,controlTool} from '../cua-v2/app-service.mjs';
import {batchStatus,beginBatch} from './batch-receipts.mjs';
import {isObservationVerify,isReadOnlyToolCall} from '../policy.mjs';

export const SYNC_WEB_FETCH_MAX_TIMEOUT_SEC = 85;
export const SYNC_WEB_FETCH_MAX_TIMEOUT_MS = SYNC_WEB_FETCH_MAX_TIMEOUT_SEC * 1000;
export const BATCH_MAX_CONCURRENCY = 12;
const PARALLELIZABLE_FILE_WRITE_ACTIONS = new Set([
  'write_text', 'write_bytes', 'append_text', 'mkdir', 'delete', 'rename', 'copy', 'move'
]);

function localWriteTarget(raw, project) {
  if (typeof raw!=='string' || raw!==raw.trim()) return null;
  const path=raw.replace(/^project:[\\/]*/i,'').replaceAll('\\','/');
  if (!path || path.startsWith('//') || /~\d|\$\{/.test(path) ||
      /[:*?"<>|\x00-\x1f]/.test(path.replace(/^[a-z]:\//i,'')) ||
      path.split('/').some(s=>(/[. ]$/.test(s)&&s!=='.')||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) return null;
  if (!project && !isAbsolute(path)) return null;
  const target=resolve(project||'.',path);
  return /^[\\/]{2}/.test(target)?null:target;
}

const writePathKey=path=>path.replaceAll('\\','/').toLowerCase();

function batchWritePaths(step) {
  if (!step || typeof step !== 'object') return null;
  const tool = normalizeBatchTool(step.tool);
  const args = step.args && typeof step.args === 'object' ? step.args : null;
  if (!args || containsBatchTemplate(args)) return null;
  if (tool === 'files') {
    const act = String(args.action || '').toLowerCase();
    if (!PARALLELIZABLE_FILE_WRITE_ACTIONS.has(act)) return null;
    const rawList = [];
    if (typeof args.path === 'string') rawList.push(args.path);
    if (typeof args.source === 'string') rawList.push(args.source);
    if (typeof args.destination === 'string') rawList.push(args.destination);
    if (act === 'rename' && typeof args.path === 'string' && typeof args.new_name === 'string' && args.new_name.trim()) {
      const parent = dirname(args.path.replace(/\\/g, '/'));
      rawList.push(parent && parent !== '.' ? `${parent}/${args.new_name.trim()}` : args.new_name.trim());
    }
    return rawList.length?rawList:null;
  }
  return globalThis.GeminiOfficeProtocol.fileWritePaths('office.'+tool,args);
}

export function extractBatchWriteTargets(step, projectRoot = null) {
  const paths=batchWritePaths(step)?.map(p=>localWriteTarget(p,step.args.project_root||projectRoot||'.'));
  return paths?.every(Boolean)?[...new Set(paths.map(writePathKey))]:null;
}

// Compare both existing file IDs (hard links) and resolved names (junctions and new files).
// A native wave requires a known project and existing parent. A batch can create parents.
export async function fileWriteKeys(paths,project,requireProject=false) {
  if (!paths?.length || paths.length>96 || (requireProject&&(!project||!isAbsolute(project)))) return null;
  const inside=(root,path)=>{
    const rel=relative(root,path);
    return rel && !isAbsolute(rel) && rel!=='..' && !/^\.\.[\\/]/.test(rel);
  };
  try {
    const targets=paths.map(p=>localWriteTarget(p,project));
    if (targets.some(p=>!p||(requireProject&&!inside(project,p)))) return null;
    const base=requireProject?await realpath(project):null;
    const keys=new Set();
    for (const target of new Set(targets)) {
      let parent=dirname(target),resolved;
      while (!resolved) {
        try { resolved=await realpath(parent); }
        catch (error) {
          if (requireProject||error.code!=='ENOENT'||dirname(parent)===parent) return null;
          parent=dirname(parent);
        }
      }
      const dest=resolve(resolved,relative(parent,target));
      if (base&&!inside(base,dest)) return null;
      keys.add(writePathKey(target));
      keys.add(writePathKey(dest));
      try {
        const info=await lstat(dest,{bigint:true});
        if (!info.isFile() || !info.ino) return null;
        keys.add('inode:'+info.dev+':'+info.ino);
      } catch (error) { if (error.code!=='ENOENT') return null; }
    }
    return [...keys];
  } catch { return null; }
}

async function batchWriteKeys(step,project) {
  const keys=await fileWriteKeys(batchWritePaths(step),step.args.project_root||project);
  if (keys&&step.args.request_id) keys.push('request:'+step.args.request_id);
  return keys;
}

export function batchWriteTargetsOverlap(targetsA, targetsB) {
  if (!Array.isArray(targetsA) || !Array.isArray(targetsB) || !targetsA.length || !targetsB.length) return true;
  for (const a of targetsA) {
    for (const b of targetsB) {
      if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) return true;
    }
  }
  return false;
}
export const BATCH_OK_PHASES = new Set([
  'completed',
  'settled',
  'passed',
  'verified',
  'applied',
  'already_applied',
  'preview',
  'done',
  'opened',
  'found',
  'control_found',
  'ok'
]);

export function isBatchStepOk(data, opts = {}) {
  if (!data || typeof data !== 'object') return false;
  if (data.ok === false || Boolean(data.error)) return false;
  if (opts?.stopOnError === 'exit_code' && typeof data.exit_code === 'number' && Number.isFinite(data.exit_code) && data.exit_code !== 0) {
    return false;
  }
  if (data.phase == null || data.phase === '') return true;
  return typeof data.phase === 'string' && BATCH_OK_PHASES.has(data.phase);
}

const ANY_BATCH_TEMPLATE_RE = /\$\{steps\.[^}]*\}/g;
const FULL_BATCH_TEMPLATE_RE = /^\$\{steps\.([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_.-]{1,256})\}$/;
const BLOCKED_TEMPLATE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const BATCH_TEMPLATE_FORBIDDEN_KEYS = new Set([
  'action', 'mode', 'method', 'git_action', 'subaction', 'preview',
  'project_root', 'executable', 'surface', 'kind', 'copy_to_clipboard'
]);

function extractBatchTemplateRefs(value, out = new Set()) {
  if (typeof value === 'string') {
    if (!value.includes('${steps.')) return out;
    ANY_BATCH_TEMPLATE_RE.lastIndex = 0;
    let m;
    while ((m = ANY_BATCH_TEMPLATE_RE.exec(value)) !== null) {
      const parsed = FULL_BATCH_TEMPLATE_RE.exec(m[0]);
      if (parsed) out.add(parsed[1]);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractBatchTemplateRefs(item, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractBatchTemplateRefs(v, out);
  }
  return out;
}

function containsBatchTemplate(value) {
  if (typeof value === 'string') return value.includes('${steps.');
  if (Array.isArray(value)) return value.some(containsBatchTemplate);
  if (value && typeof value === 'object') return Object.values(value).some(containsBatchTemplate);
  return false;
}

function lookupBatchStepPath(stepOutputs, stepRef, dottedPath, rawExpr) {
  if (!stepOutputs.has(stepRef)) {
    throw Error(`批次步骤引用未找到前置结果：${rawExpr}`);
  }
  const root = stepOutputs.get(stepRef);
  if (!root || typeof root !== 'object') {
    throw Error(`批次步骤引用前置结果无效：${rawExpr}`);
  }
  const segments = dottedPath.split('.');
  if (!segments.length || segments.length > 12 || segments.some(s => !s || !/^[A-Za-z0-9_-]{1,64}$/.test(s) || BLOCKED_TEMPLATE_SEGMENTS.has(s))) {
    throw Error(`批次步骤引用路径非法：${rawExpr}`);
  }
  const walk = (obj, segs) => {
    let cur = obj;
    for (const seg of segs) {
      if (cur == null || typeof cur !== 'object') return undefined;
      if (Array.isArray(cur)) {
        if (!/^(?:0|[1-9]\d*)$/.test(seg)) return undefined;
        const idx = Number(seg);
        if (idx < 0 || idx >= cur.length) return undefined;
        cur = cur[idx];
      } else {
        if (!Object.hasOwn(cur, seg)) return undefined;
        cur = cur[seg];
      }
    }
    return cur;
  };
  let val = walk(root, segments);
  if (val === undefined && segments[0] === 'data' && segments.length > 1 && !Object.hasOwn(root, 'data')) {
    val = walk(root, segments.slice(1));
  }
  if (val === undefined || val === null || !['string', 'number', 'boolean'].includes(typeof val)) {
    throw Error(`批次步骤引用缺少标量字段：${rawExpr}`);
  }
  if (typeof val === 'number' && !Number.isFinite(val)) {
    throw Error(`批次步骤引用数值无效：${rawExpr}`);
  }
  return val;
}

export function resolveBatchStepArgs(args, stepOutputs) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const resolveValue = (node, depth) => {
    if (depth > 16) return node;
    if (typeof node === 'string') {
      if (!node.includes('${steps.')) return node;
      ANY_BATCH_TEMPLATE_RE.lastIndex = 0;
      const matches = node.match(ANY_BATCH_TEMPLATE_RE);
      if (matches && matches.length === 1 && matches[0] === node) {
        const parsed = FULL_BATCH_TEMPLATE_RE.exec(node);
        if (!parsed) throw Error(`批次步骤引用语法无效：${node}`);
        return lookupBatchStepPath(stepOutputs, parsed[1], parsed[2], node);
      }
      if (!matches) throw Error(`批次步骤引用语法无效：${node}`);
      return node.replace(ANY_BATCH_TEMPLATE_RE, expr => {
        const parsed = FULL_BATCH_TEMPLATE_RE.exec(expr);
        if (!parsed) throw Error(`批次步骤引用语法无效：${expr}`);
        return String(lookupBatchStepPath(stepOutputs, parsed[1], parsed[2], expr));
      });
    }
    if (Array.isArray(node)) return node.map(item => resolveValue(item, depth + 1));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = resolveValue(v, depth + 1);
      }
      return out;
    }
    return node;
  };
  const resolved = {};
  for (const [k, v] of Object.entries(args)) {
    if (BATCH_TEMPLATE_FORBIDDEN_KEYS.has(k) && containsBatchTemplate(v)) {
      throw Error(`批次控制参数不允许使用模板引用：${k}`);
    }
    resolved[k] = resolveValue(v, 1);
  }
  return resolved;
}

function normalizeBatchStopMode(raw) {
  if (raw === undefined || raw === null || raw === true || raw === 'error') return 'default';
  if (raw === false || raw === 'never') return 'never';
  if (raw === 'exit_code') return 'exit_code';
  throw Error('无效的批次 stop_on_error 策略');
}

export function prepareSyncWebFetch(args) {
  if (!args || typeof args !== 'object') {
    return { args, timeoutMs: SYNC_WEB_FETCH_MAX_TIMEOUT_MS, capped: false, hasSavePath: false };
  }
  const hasSavePath = typeof args.save_path === 'string' && args.save_path.trim().length > 0;
  const reqTimeout = Number(args.timeout_seconds);
  const reqIdle = Number(args.idle_timeout_seconds);
  let capped = false;
  const next = { ...args };
  if (Number.isFinite(reqTimeout) && reqTimeout > SYNC_WEB_FETCH_MAX_TIMEOUT_SEC) {
    next.timeout_seconds = SYNC_WEB_FETCH_MAX_TIMEOUT_SEC;
    capped = true;
  }
  if (hasSavePath && Number.isFinite(reqIdle) && reqIdle > SYNC_WEB_FETCH_MAX_TIMEOUT_SEC) {
    next.idle_timeout_seconds = SYNC_WEB_FETCH_MAX_TIMEOUT_SEC;
    capped = true;
  }
  const timeoutMs = hasSavePath
    ? (Number.isFinite(Number(next.timeout_seconds))
      ? Math.min(SYNC_WEB_FETCH_MAX_TIMEOUT_MS, Math.max(1000, Math.round(Number(next.timeout_seconds) * 1000)))
      : SYNC_WEB_FETCH_MAX_TIMEOUT_MS)
    : Math.min(
      SYNC_WEB_FETCH_MAX_TIMEOUT_MS,
      Number.isFinite(Number(next.timeout_seconds))
        ? Math.max(5000, Math.round(Number(next.timeout_seconds) * 1000) + 5000)
        : SYNC_WEB_FETCH_MAX_TIMEOUT_MS
    );
  return { args: next, timeoutMs, capped, hasSavePath };
}

const string = (description, extra = {}) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
const object = (properties, required = [], extra = {}) => ({ type: 'object', properties, ...(required.length?{required}:{}), additionalProperties: false, ...extra });
const array = (items, extra = {}) => ({ type: 'array', items, ...extra });
const integer = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, ...(description ? { description } : {}) });
const textOrList = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
const outputCheck = object({
  kind:{type:'string',enum:['file','code_check','browser_state','window_text','command_exit_zero','http_endpoint','process_running']},
  path:string(),
  text_equals:string('',{maxLength:8192}),
  contains_text:string('',{minLength:1,maxLength:256}),
  cells:array(object({sheet:string(),address:string('',{pattern:'^[a-zA-Z]{1,3}[1-9][0-9]{0,6}$'}),
    equals:{}},['address','equals']),{minItems:1,maxItems:64}),
  sha256:string('',{pattern:'^[a-fA-F0-9]{64}$'}),
  run_id:string('',{minLength:1,maxLength:64}),
  phase:{type:'string',enum:['passed','failed','cancelled','timed_out','no_tests','error']},
  exit_code:{type:'integer'},
  output_contains:textOrList,
  output_not_contains:textOrList,
  output_regex:string(),
  tab_id:integer(-2147483647,2147483647),
  surface:{type:'string',enum:['work','daily']},
  url_contains:string(),
  url_equals:string(),
  title_contains:string(),
  text_contains:string(),
  text_not_contains:string(),
  selector:string(),
  hwnd:integer(1,2147483647),
  window_title:string(),
  not_contains_text:string(),
  text_regex:string(),
  use_ocr:{type:'boolean'},
  command:string(),
  argv:array(string(),{minItems:1,maxItems:64}),
  shell:{type:'string',enum:['powershell','pwsh','cmd','bash','wsl']},
  cwd:string(),
  timeout_seconds:integer(1,120),
  expected_exit_code:{type:'integer'},
  url:string(),
  method:{type:'string',enum:['GET','HEAD','POST']},
  headers:{type:'object',additionalProperties:{type:'string'}},
  body:{},
  expected_status:{anyOf:[integer(100,599),array(integer(100,599),{minItems:1,maxItems:16})]},
  body_contains:textOrList,
  body_regex:string(),
  json_path:string(),
  equals:{},
  json_assertions:{anyOf:[{type:'object'},{type:'array'}]},
  lan_allowlist:array(string(),{maxItems:32}),
  pty_id:string(),
  session_id:string(),
  process_id:string(),
  proc_id:string(),
  pid:integer(1,2147483647),
  port:integer(1,65535),
  host:string(),
  expect_running:{type:'boolean'}
});
const job = string('', { minLength: 1, maxLength: 64 });
const path = string();
const publication={output_path:string(),overwrite:{type:'boolean'}};
const reportMap={type:'object'};
const reportList=(item,description)=>({...(description?{description}:{}),anyOf:[
  {type:'array',maxItems:32,items:{anyOf:[item,reportMap,{type:'string'}]}},reportMap,{type:'string'}]});
const reportObject=canonical=>({anyOf:[canonical,reportMap]});
const pureReads=new Set(['tool_help','read_spill','inspect','inspect_many','recent_files','lookup_records','resolve_record','form_batch','project_context','code_context','status','verify','query']);
const jobWrites=new Set(['deliver','fill_template','checkpoint','resume','publish','code_patch','apply_patch']);
const DELIVER_RUNTIME_ALIASES=new Set(['任务编号','引擎','输出路径','输出目录','覆盖','数据源','来源','查询','汇总','表格','excel','文档','word']);
export const TIER1_OFFICE_ALIASES=Object.freeze({
  shell:'exec_pty',
  fs:'files',
  http:'web_fetch',
  git:'git'
});
const GIT_READ_SUBACTIONS=new Set(['list','show']);
const GIT_READ_ACTIONS=new Set(['status','diff','log','show','blame']);
const CODE_CONTEXT_ONLY_MODES=new Set(['overview','read','tree','symbols','outline_dir','references','checkpoints','undo','edit_diff','revert_file']);
const GIT_DIFF_ONLY_ARG_KEYS=['stat','name_only','base','target','ref','paths'];
function isMutatingGitRequest(args={}) {
  if (!args || typeof args!=='object') return false;
  const mode=String(args.mode || '').toLowerCase();
  const act=String(args.git_action || args.action || (mode==='git'?'status':mode) || '').toLowerCase();
  if (!act || ['overview','read','tree','symbols','outline_dir','references','checkpoints','edit_diff'].includes(mode)) return false;
  if (GIT_READ_ACTIONS.has(act)) return false;
  if (['branch','stash','worktree'].includes(act)) {
    const sub=String(args.subaction || 'list').toLowerCase();
    return !GIT_READ_SUBACTIONS.has(sub);
  }
  return ['add','commit','reset','clean','push'].includes(act);
}
export function resolveOfficeRoute(name,args={}) {
  const raw=typeof name==='string'?name.trim():'';
  const stripped=raw.startsWith('office.')?raw.slice(7):raw;
  if (stripped==='git') {
    const next={...(args && typeof args==='object' && !Array.isArray(args)?args:{})};
    const modeNorm=typeof next.mode==='string'?next.mode.trim().toLowerCase():'';
    const actNorm=typeof next.action==='string'?next.action.trim().toLowerCase():'';
    const gitActNorm=typeof next.git_action==='string'?next.git_action.trim().toLowerCase():'';
    if (modeNorm && CODE_CONTEXT_ONLY_MODES.has(modeNorm)) {
      next.mode=modeNorm;
      return {name:'code_context',args:next,alias:'git'};
    }
    if (!modeNorm && !gitActNorm && actNorm && CODE_CONTEXT_ONLY_MODES.has(actNorm)) {
      delete next.action;
      next.mode=actNorm;
      return {name:'code_context',args:next,alias:'git'};
    }
    if (modeNorm==='diff' && !actNorm && !gitActNorm &&
        !GIT_DIFF_ONLY_ARG_KEYS.some(k=>next[k]!==undefined && next[k]!==null && next[k]!==false)) {
      next.mode='diff';
      return {name:'code_context',args:next,alias:'git'};
    }
    const gitAct=next.git_action || next.action || (next.mode && next.mode!=='git'?next.mode:'status');
    next.mode='git';
    next.git_action=gitAct;
    return {name:'code_context',args:next,alias:'git'};
  }
  const mapped=TIER1_OFFICE_ALIASES[stripped] || stripped;
  return {name:mapped,args:args && typeof args==='object'?args:{},alias:mapped!==stripped?stripped:null};
}
const canonicalBatchTools=new Set([...pureReads,...jobWrites,'git','files','code_check','code_exec','python_script','web_fetch','exec_pty','write_stdin','plan','wait','browser','windows.Window','windows.App','windows.Clipboard','windows.Screen']);
const batchTools=[...canonicalBatchTools,...Object.keys(TIER1_OFFICE_ALIASES),...[...canonicalBatchTools].filter(t=>!t.startsWith('windows.')).map(t=>'office.'+t)];
const normalizeBatchTool=t=>{
  if (typeof t!=='string') return t;
  const s=t.startsWith('office.')?t.slice(7):t;
  return TIER1_OFFICE_ALIASES[s] || s;
};
function batchRead({tool,args}) {
  const canonical=normalizeBatchTool(tool);
  if (canonical==='files' && (args?.action==='read_ranges' || args?.action==='bulk_summary')) return true;
  if (canonical==='code_context' && String(args?.mode || '').toLowerCase()==='outline_dir') return true;
  if (canonical==='query' && args?.output_to_file) return false;
  if (canonical==='inspect' && (String(args?.mode || '').toLowerCase()==='extract_to_file' || args?.output_to_file || args?.output_path)) return false;
  if (canonical==='browser' && args?.output_to_file) return false;
  return isReadOnlyToolCall(canonical.includes('.')?canonical:'office.'+canonical,args);
}
const resultPage=object({offset:integer(0,2147483647),limit:integer(1,30000),sha256:string()});
const projectRoot = string();
const table = string();
const name = string('', { pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,47}$' });
const source = object({
  name,
  path,
  sheet: string(),
  header_row: integer(1,1048576),
  column_types:{type:'object',description:'按表头指定类型',additionalProperties:{type:'string'}},
  columns: array(string()),
  rows: array(array({ anyOf:[{type:'string'}, {type:'number'}, {type:'boolean'}, {type:'null'}] }))
}, ['name']);
const query = object({ name, sql: string('SELECT/WITH SQL') }, ['name','sql']);
const sheet = object({name: string(), table}, ['name','table']);
const section = object({heading: string(), text:string(), table, limit:integer(1,1000)});
const keyedSheet = object({
  path, sheet: string(),
  header_row: integer(1,1048576), key: string('匹配键表头')
}, ['path','key']);
const mappedField = object({
  source: string(), target: string(),
  type: {type:'string',enum:['source','text','number']}
}, ['source','target']);

const passageOptions = {
  ocr:{type:'boolean',description:'扫描 PDF/图片 OCR'},
  ocr_mode:{type:'string',enum:['local','vision'],description:'PDF 识别模式：local 使用本地 RapidOCR；vision 将页面渲染为 PNG 并输出给网页 Flash/视觉子代理精准提取复杂表格'},
  find_text:string('查找字面原文'),
  find_id:string('查找完整编号'),
  limit:integer(1,50)
};
const previewSchema = object({path,render_page:integer(1,1000000), ...passageOptions, sheet:string(), offset:integer(0,1048575),text_offset:integer(0,16777216), column:integer(1,16384), columns_limit:integer(1,48,'表格预览单页最大列数（默认 12，上限 48）'), cell_chars:integer(16,500,'表格预览单单元格最大字符数（默认 96，上限 500）'), name_contains:string()},['path']);
const inspectSchema = object({...previewSchema.properties, mode:{type:'string',enum:['full','outline','extract_to_file'],description:'预览模式：full 默认完整预览，outline 返回目录/页数/工作表/节标题骨架，extract_to_file 将完整正文/表格直写至 output_to_file 并返回紧凑回执'}, output_to_file:string('mode="extract_to_file" 时完整正文直写输出路径'), output_path:string('output_to_file 别名')},['path']);
function formSchema(withSources) {
  const ref={index:integer(0,2147483647),
    selector:string(),value:string(),
    action:{type:'string',enum:['fill','select']},observed:string()};
  if(withSources) Object.assign(ref,{column:string(),
    source:integer(0,5),record:string()});
  return object({tabId:integer(0,2147483647),
    fields:array(object(ref),{minItems:1,maxItems:24}),
    review:object({button:object({index:ref.index,selector:ref.selector}),ready_text:string(),
      result_selector:string()},['button']),
    mode:{type:'string',enum:['fill','read']}},['tabId','fields']);
}
const columnRef=object({source:integer(0,5),column:string()},['column']);
const businessDraft=object({
  intent:{type:'string',enum:['draft','submit_record']},
  form_title:string(),
  fields:array(object({...columnRef.properties,label:string(),selector:string(),
    unit:string(),unit_column:string()},['column']),{minItems:1,maxItems:24}),
  review:object({button:string(),result_selector:string(),success_text:string()},['button','result_selector','success_text'])
},['fields','review']);
const businessJoin=object({path,sheet:keyedSheet.properties.sheet,header_row:keyedSheet.properties.header_row,
  source:integer(0,4),from:string(),key:string(),
  fields:array(string(),{minItems:1,maxItems:16})},['path']);
const sessionArgs={run_id:job,action:{type:'string',enum:['start','input','status','cancel','finish']},
  directory:string(),interactive:{type:'boolean'},input_id:string(),
  text:string(),eof:{type:'boolean'},timeout_seconds:integer(1,3600),
  wait_ms:integer(0,28000),output_offset:integer(0,Number.MAX_SAFE_INTEGER)};
const detailedDefinitions = [
  {name:'tool_help',description:'查工具精简参数、必填项与示例。支持单个 {"tool":"office.deliver"} 或批量 {"tools":["office.subagent","office.files"]}（也支持 tool 传数组或 alias name）；只看某个动作传 action、mode 或 kind。',
    inputSchema:object({tool:{anyOf:[string('工具全名或简名'),array(string('工具全名或简名'),{maxItems:12})]},tools:array(string('批量查询的工具名列表（最多 12 个）'),{maxItems:12}),name:string('tool 别名'),action:string('只返回该 action 的参数'),mode:string('只返回该 mode 的参数'),kind:string('office.wait start 按 kind 精细筛参')})},
  {name:'files',description:'文件管理与读写检索。list/find/bulk_summary 传 path 或 directory，支持 bulk_summary(单次测绘 100-500 文件)、read_ranges(跨文件批量行号/符号精准读)/read_text/write_text(支持 append+expected_offset+base_sha256 分段安全写)/read_bytes/write_bytes/mkdir/grep(offset/limit/cursor/group_by_file)/symbols/copy/move/rename/trash 及压缩解压。',inputSchema:{...object({
    action:{type:'string',enum:['list','find','bulk_summary','copy','move','rename','trash','archive_list','extract','compress','read_text','read_ranges','write_text','read_bytes','write_bytes','mkdir','grep','symbols']},path,paths:array(path,{maxItems:32}),source:path,destination:path,
    directory:string(),content:string(),content_base64:string(),base64:string(),data_b64:string(),
    overwrite:{type:'boolean'},append:{type:'boolean'},expected_offset:integer(0,2147483647),
    base_sha256:string('write_text 幂等写入/追加前校验的基线 SHA-256'),
    start_line:integer(1,2147483647),end_line:integer(1,2147483647),line_count:integer(1,5000),line_numbers:{type:'boolean'},
    glob:string(),max_matches:integer(1,200),regex:{type:'boolean'},
    group_by_file:{type:'boolean',description:'grep 结果按文件聚合'},
    context:integer(0,8),context_lines:integer(0,8),
    multiline:{type:'boolean'},hidden:{type:'boolean'},
    case_sensitive:{type:'boolean'},files_with_matches:{type:'boolean'},
    query:string(),max_files:integer(1,500),
    content_scope:{type:'string',enum:['text','documents','text_and_documents']},
    new_name:string(),sources:array(path,{maxItems:64}),items:array(object({source:path,path,destination:path,new_name:string(),overwrite:{type:'boolean'},start_line:integer(1,2147483647),end_line:integer(1,2147483647),line_count:integer(1,5000),symbol:string(),line_numbers:{type:'boolean'},limit:integer(1,524288)}),{maxItems:64}),
    request_id:job,depth:integer(1,32),sort_by:{enum:['name','mtime','size'],type:'string'},pattern:string(),keyword:string(),
    scan_mode:{type:'string',enum:['sorted','candidates']},
    cursor:string('',{maxLength:16384}),
    extensions:array(string()),modified_after:string(),offset:integer(0,2147483647),limit:integer(1,524288),length:integer(1,524288)},['action']),
    if:{properties:{action:{enum:['list','find']}}},
    then:{anyOf:[{required:['path']},{required:['directory']}],properties:{limit:{maximum:500}}}}},
  {name:'web_fetch',description:'抓取网页、接口或本机服务并支持断点下载。支持 localhost/白名单内网(lan_allowlist)、multipart、raw_html/markdown/text、非敏感响应头与断点续传。',inputSchema:object({
    url:string(),
    method:{type:'string',enum:['GET','POST','PUT','PATCH','DELETE','HEAD']},
    headers:{type:'object',additionalProperties:{type:'string'}},
    body:{},
    multipart:{anyOf:[{type:'array',maxItems:32,items:{type:'object'}},{type:'object'}]},
    format:{type:'string',enum:['text','markdown','raw_html']},
    lan_allowlist:array(string(),{maxItems:64}),
    save_path:string(),
    overwrite:{type:'boolean'},
    resume:{type:'boolean'},
    async_wait:{type:'boolean'},
    inline_wait_ms:integer(0,15000),
    max_wait_ms:watchTimeout,
    max_bytes:integer(1024,2147483648),
    idle_timeout_seconds:integer(5,300),
    offset:integer(0,2147483647),limit:integer(1,30000),timeout_seconds:integer(1,300)},['url'])},
  {name:'exec_pty',description:'常驻终端或后台进程。支持 ConPTY、独立 stdout/stderr 管道(mode:"pipe")或 detached 后台进程；支持 powershell/pwsh/cmd/bash/wsl、output_to_file 直写及 run/start/status/list/logs/stop/resize。',inputSchema:object({
    action:{type:'string',enum:['run','start','status','list','logs','stop','resize']},
    mode:{type:'string',enum:['conpty','pty','pipe']},
    task_id:string('',{maxLength:128}),new_session:{type:'boolean'},
    chat_session_id:string('',{maxLength:128}),
    command:string(),cwd:string(),
    session_id:string(),
    process_id:string(),
    detached:{type:'boolean'},
    shell:{type:'string',enum:['powershell','pwsh','cmd','bash','wsl']},
    cols:integer(20,500),
    rows:integer(5,200),
    yield_ms:integer(0,90000),
    timeout_seconds:integer(1,3600),
    offset:integer(0,2147483647),
    limit:integer(1,131072),
    pty:{type:'boolean'},
    output_to_file:string('大输出直接落盘文件路径，仅返回路径与紧凑摘要')})},
  {name:'write_stdin',description:'向常驻终端输入、发 Ctrl+C、改尺寸、读输出或关闭。',inputSchema:object({
    session_id:string(),chars:string(),
    interrupt:{type:'boolean'},
    cols:integer(20,500),
    rows:integer(5,200),
    yield_ms:integer(0,60000),
    offset:integer(0,2147483647),
    limit:integer(1,131072),
    close:{type:'boolean'}},['session_id'])},
  {name:'apply_patch',description:'免转义 Codex V4A 多文件补丁。支持 Begin/End Patch(Add/Update/Move/Delete，最多 64 文件 / 8 MiB)及 action:"apply"|"undo"|"checkpoints"，原子写入并保留 .bak 回滚。',inputSchema:{...object({
    action:{type:'string',enum:['apply','undo','checkpoints']},
    patch:string('V4A 或 unified diff 补丁文本',{maxLength:8388608}),
    checkpoint_id:string('undo 时指定要回滚的检查点编号',{maxLength:128}),
    cwd:string(),
    preview:{type:'boolean'},
    request_id:job},[]),
    if:{properties:{action:{enum:['undo','checkpoints']}},required:['action']},
    then:{},
    else:{required:['patch']}}},
  {name:'plan',description:'记录或读取任务计划与工作记忆。支持 memory/working_memory、最多 256 步、多步并行 in_progress、depends_on DAG 依赖校验与 run_id 跨段接续。',inputSchema:object({
    action:{type:'string',enum:['set','get','clear']},
    chat_key:string(),
    run_id:string('',{maxLength:128}),
    fallback_chat_key:string('',{maxLength:256}),
    expected_revision:string('',{maxLength:40}),
    explanation:string(),
    memory:{anyOf:[{type:'object',additionalProperties:true},string('',{maxLength:16000})],description:'跨轮工作记忆键值表或摘要'},
    working_memory:{anyOf:[{type:'object',additionalProperties:true},string('',{maxLength:16000})],description:'memory 别名'},
    steps:array(object({
      id:string('',{maxLength:64}),
      step:string(),
      status:{type:'string',enum:['pending','in_progress','completed','done','todo','running','waiting','blocked','skipped','failed']},
      depends_on:array({anyOf:[string('',{maxLength:64}),integer(1,256)]},{maxItems:32}),
      optional:{type:'boolean'},checks:array(outputCheck,{maxItems:64}),outputs:array(outputCheck,{maxItems:64})},['step','status']),{minItems:0,maxItems:256})})},
  {name:'wait',description:'监听外部事件，条件满足后继续。支持 start/status/cancel/list/extend，可等待大文件下载、网页/桌面回复收敛、PTY/进程、http_port_ready/process_exit/pty_regex/file_change 或复合条件。超时未完成返回 phase:"waiting_external" 并在完成时主动唤醒。',inputSchema:object({
    action:{type:'string',enum:['start','status','cancel','list','extend']},
    kind:{type:'string',enum:['download_http','download_fs','download_browser','web_settle','window_settle','pty_wait','process_wait','user_idle','composite','http_port_ready','process_exit','pty_regex','file_change']},
    watch_id:string(),
    request_id:string('',{maxLength:80}),
    inline_wait_ms:integer(0,15000),
    max_wait_ms:watchTimeout,
    extend_ms:integer(60000,14400000,'extend 延长的毫秒数'),
    auto_extend:{type:'boolean',description:'活跃进展时自动滑动续期'},
    settle_ms:integer(500,120000),
    stall_timeout_ms:integer(5000,3600000),
    run_id:string(),
    chat_route:string(),
    chat_session_id:string(),
    url:string(),
    method:{type:'string',enum:['GET','POST','PUT','PATCH','DELETE','HEAD']},
    headers:{type:'object',additionalProperties:{type:'string'}},
    body:{},
    save_path:path,
    overwrite:{type:'boolean'},
    resume:{type:'boolean'},
    max_bytes:integer(1024,2147483648),
    idle_timeout_seconds:integer(5,300),
    folder:string(),
    filename_pattern:string(),
    tab_id:integer(-2147483647,2147483647),
    container_selector:string(),
    ...settleOptions,
    hwnd:integer(1,2147483647),
    window_title:string(),
    match:string('',{maxLength:240}),
    anchor:{type:'object',additionalProperties:true},
    check_pixels:{type:'boolean'},
    region_1000:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:1000}},
    limit:integer(256,131072),
    session_id:string(),
    until_regex:string(),
    job_run_id:string(),
    process_id:string(),
    proc_id:string(),
    pid:integer(1,2147483647),
    port:integer(1,65535),
    host:string(),
    expect_status:{anyOf:[integer(100,599),array(integer(100,599),{minItems:1,maxItems:16})]},
    path:string(),
    paths:array(string(),{minItems:1,maxItems:16}),
    recursive:{type:'boolean'},
    idle_threshold_ms:integer(250,300000),
    active_only:{type:'boolean'},
    children:array({type:'object'},{minItems:1,maxItems:16}),
    mode:{type:'string',enum:['all','any']}})},
  {name:'swarm',description:'多窗蜂群协作与持久化共享消息板。协调者可用 soft_stop 暂停指定成员，用 respawn 按原工作区与权限重拉已停止成员。',inputSchema:object({
    action:{type:'string',enum:PUBLIC_SWARM_ACTIONS,description:'蜂群编排动作'},
    swarm_id:string('蜂群唯一标识 ID',{maxLength:80}),
    title:string('蜂群任务标题',{maxLength:160}),
    name:string('成员名（小写字母/数字/-/_，1–24 字，禁 all/coordinator）',{maxLength:24}),
    role:{type:'string',enum:['worker','verifier','investigator'],description:'成员角色'},
    brief:string('派生 Worker 的公开任务简报（<=2000 字）',{maxLength:16000}),
    tasks:array(string('',{maxLength:1000}),{maxItems:16,description:'分片派生目标列表，自动生成 <name>-1..k'}),
    workspace:{type:'string',enum:['inherit','lease','worktree'],description:'工作区隔离模式（inherit 只读 / lease 路径互斥 / worktree 独立 Git 工作树）'},
    owned_paths:array(string('',{maxLength:512}),{maxItems:64,description:'lease 模式独占路径或 glob 列表'}),
    text:string('发帖正文（常规 <=1200 字，brief <=2000 字，超限自动溢写 .spills）',{maxLength:65536}),
    mentions:array(string('',{maxLength:32}),{maxItems:16,description:'显式唤醒目标成员名列表（不含 @，或 all）'}),
    kind:{type:'string',enum:['brief','claim','question','result','done','blocker'],description:'消息类别'},
    since:integer(0,2147483647,'读取或等待 seq 大于该值的增量消息'),
    seqs:array(integer(1,2147483647),{maxItems:50,description:'按 seq 序号精准读取指定消息'}),
    limit:integer(1,50,'最多返回消息条数（1–50）'),
    mentions_only:{type:'boolean',description:'等待时是否仅被 @自己 或 @all 唤醒（默认 true）'},
    max_wait_ms:integer(0,2147483647,'后台最长等待毫秒数（0 或省略走默认等待策略）'),
    merge_strategy:{type:'string',enum:['ff-only','no-ff','squash','patch'],description:'worktree 分支合回策略'}
  },['action'])},
  {name:'subagent',description:'一键上下文隔离子代理（支持网页 Flash 后台标签页与用户自定义 OpenAI 兼容接口双后端，支持单任务 task 或并行扇出 tasks[]）。用于卸载多轮调研、批量提取、多页识图与测试试错，只将精简结论回传主对话。',inputSchema:object({
    action:{type:'string',enum:['run','status','cancel','list'],description:'默认 run；可用 status/cancel 查询或取消后台子代理，list 列出近期任务'},
    task:string('清晰的子任务目标与完成标准（单任务模式）',{maxLength:16000}),
    tasks:array({anyOf:[
      string('子任务简写字符串',{maxLength:8000}),
      object({
        id:string('可选子任务标签',{maxLength:48}),
        task:string('子任务描述',{maxLength:8000}),
        role:{type:'string',enum:['research','extract','verify','code','custom']},
        backend:{type:'string',enum:['auto','web_flash','openai_compat']},
        profile:string('',{maxLength:80}),
        allowed_tools:array(string('',{maxLength:64}),{maxItems:24}),
        output_schema:string('',{maxLength:1000}),
        requires_vision:{type:'boolean'}
      },['task'])
    ]},{minItems:1,maxItems:16,description:'并行扇出批量子任务列表（支持字符串数组简写或对象数组，最多 16 项），1 轮主对话并发完成多文档/多模块任务'}),
    max_concurrency:integer(1,8,'tasks 并行扇出并发数（openai_compat 默认 3 最高 8；web_flash 自动限流默认 2 最高 4）'),
    no_cache:{type:'boolean',description:'为 true 时跳过只读调研 5 分钟短时缓存'},
    role:{type:'string',enum:['research','extract','verify','code','image','custom'],description:'子代理角色（research 默认强制只读；image 用于调用生图模型并自动保存本地 png 路径）'},
    backend:{type:'string',enum:['auto','web_flash','openai_compat'],description:'后端选择：auto 自动优先已配置 OpenAI 兼容模型并可回退网页 Flash；web_flash 使用网页新标签页 Flash；openai_compat 使用自定义 API'},
    profile:string('可选：指定用户配置的 OpenAI 兼容模型档案 ID/名称',{maxLength:80}),
    preferred_model:string('可选：web_flash 模式下的网页模型名（默认 Flash）',{maxLength:80}),
    allowed_tools:array(string('',{maxLength:64}),{maxItems:24,description:'允许该子代理调用的工具白名单（省略按 role 自动分配）'}),
    max_rounds:integer(0,500,'最大轮次上限；自定义模型 research/extract 默认 12，verify 默认 16（达上限自动无工具收口汇总），code/custom 默认 0，网页 Flash 默认 20'),
    timeout_seconds:integer(15,3600,'超时秒数（自定义模型默认 600s，网页 Flash 默认 180s）'),
    output_schema:string('可选：期望子代理返回的结构化 JSON 字段说明',{maxLength:1000}),
    project_root:string('可选：项目根目录（默认继承主对话）',{maxLength:512}),
    requires_vision:{type:'boolean',description:'是否需要视觉看图能力'},
    read_only:{type:'boolean',description:'是否强制只读权限'},
    async:{type:'boolean',description:'为 true 时立即返回 run_id 在后台执行，可用 status 轮询'},
    run_id:string('用于 status / cancel 的子代理任务 ID',{maxLength:64})
  },[])},
  {name:'ask_user',description:'弹出结构化交互卡片向用户提问（别名 AskUserQuestion），支持 1-4 题单选/多选、推荐角标与自定义输入，用户点选后直接返回当前回合，不污染聊天记录。',inputSchema:object({
    questions:array(object({
      id:string('可选问题键名',{maxLength:48}),
      header:string('可选短标题（1-8字，用于多题 Tab）',{maxLength:32}),
      question:string('问题正文',{maxLength:1000}),
      multi_select:{type:'boolean',description:'是否允许多选'},
      is_multi_select:{type:'boolean',description:'multi_select 别名'},
      options:array({oneOf:[
        string('',{maxLength:200}),
        object({
          label:string('选项标题',{maxLength:200}),
          description:string('选项说明副标题',{maxLength:400}),
          recommended:{type:'boolean'}
        },['label'])
      ]},{maxItems:10})
    },['question']),{maxItems:4}),
    question:string('单题快捷写法：问题正文',{maxLength:1000}),
    multi_select:{type:'boolean'},
    options:array({oneOf:[
      string('',{maxLength:200}),
      object({
        label:string('选项标题',{maxLength:200}),
        description:string('选项说明副标题',{maxLength:400}),
        recommended:{type:'boolean'}
      },['label'])
    ]},{maxItems:10})
  },[])},
  {name:'read_spill',description:'分页读取、目录索引、按行切片或批量检索落盘的长工具回执。支持 action:"toc"(标题/函数/行数/字节偏移索引)、spill_id 的 offset/limit(<=64000)、query/regex 分页检索、start_line/end_line/field 解包与 requests(最多24项)单轮批量拉取。',inputSchema:{...object({
    action:{type:'string',enum:['read','toc'],description:'read 默认分页/检索读取，toc 返回标题/函数/行数/字节偏移紧凑目录索引'},
    toc:{type:'boolean',description:'等同 action:"toc" 的布尔别名'},
    spill_id:string(),
    offset:integer(0,2147483647),
    limit:integer(1,64000),
    query:string(),
    regex:{type:'boolean'},
    start_line:integer(1,2147483647),
    end_line:integer(1,2147483647),
    field:string('JSON 溢写回执中要解包的目标字段路径（如 output、text、items.0.content）',{maxLength:128}),
    line_numbers:{type:'boolean'},
    requests:array(object({
      action:{type:'string',enum:['read','toc']},
      spill_id:string(),
      offset:integer(0,2147483647),
      limit:integer(1,64000),
      query:string(),
      regex:{type:'boolean'},
      start_line:integer(1,2147483647),
      end_line:integer(1,2147483647),
      field:string('',{maxLength:128}),
      line_numbers:{type:'boolean'}
    },['spill_id']),{minItems:1,maxItems:24})},[]),
    anyOf:[{required:['spill_id']},{required:['requests']}]}},
  {name:'query',description:'只读联查表格并直接返回结果。sources 声明输入，queries 按顺序执行，默认返回最后一张结果表，大结果可传 output_to_file 直写文件。',
    inputSchema:object({sources:array(source,{minItems:1,maxItems:32}),queries:array(query,{maxItems:32}),
      table,offset:integer(0,2147483647),limit:integer(1,500),
      output_to_file:string('大查询结果直接落盘文件路径(csv/tsv/jsonl/json)，仅返回路径与摘要')},['sources'])},
  {name:'code_exec',description:'后台命令或脚本。传 {command}、{argv} 或 {language,script}（run_id 可省自动生成）；原 run_id 查 status/cancel。',inputSchema:object({...sessionArgs,command:string('PowerShell 单行命令'),argv:array(string(),{minItems:1,maxItems:128}),
    language:{type:'string',enum:['python','powershell']},script:string(),inputs:array(path,{maxItems:16}),outputs:array(string(),{maxItems:16}),sandbox:{type:'boolean'},...publication})},
  {name:'python_script',description:'Python 脚本或常驻状态化 REPL。默认 wait_ms=15000，支持 stateful:true, session_key, reset, inspect_vars, track_files, python_env:"auto"|"project"|"office", enable_tools, output_to_file；纯计算返回 stdout，有成品声明 outputs 自动核验回读。内置 office_tools（代码模式直调 files/inspect/batch_inspect/query/lookup_records/browser/subagent/git，单轮脚本完成多步循环）与 gemini_office（import gemini_office as go: read_rows, group_sum, write_excel, write_styled_excel, write_word, write_styled_word, write_pptx_slides, setup_cn_matplotlib, extract_pdf_tables, reconcile_tables, audit_workbook_formulas, recalculate_workbook, render_pdf_pages_for_vision, active_office_doc, save_active_office_doc, reload_office_doc）/openpyxl/xlrd/docx/pptx/pymupdf/matplotlib/PIL/duckdb/pandas/numpy/scipy/yaml/bs4。',inputSchema:object({...sessionArgs,
    script:string('Python 正文'),inputs:array(path,{maxItems:64}),outputs:array(string(),{maxItems:64}),sandbox:{type:'boolean'},
    enable_tools:{type:'boolean',description:'是否注入本机受控 office_tools 代码模式 SDK 桥接（默认 true，单次脚本最多 40 次工具调用）'},
    stateful:{type:'boolean',description:'为 true 时在常驻 py_repl 内核中保留变量状态'},
    session_key:string('状态化 REPL 会话键（默认继承当前 run_id/chat_session_id）',{maxLength:128}),
    reset:{type:'boolean',description:'重置当前 session_key 的 py_repl 内核'},
    inspect_vars:{type:'boolean',description:'返回当前 py_repl 命名空间变量摘要'},
    track_files:{type:'boolean',description:'追踪本次执行创建/修改的工作区文件'},
    python_env:{type:'string',enum:['auto','project','office'],description:'Python 解释器环境：auto(智能选择)/project(项目 .venv)/office(内置办公栈)'},
    output_to_file:string('大输出直接落盘文件路径，仅返回路径与紧凑摘要'),
    ...publication})},
  {name:'browser',description:'后台工作页与已授权日常页。open 传 url、request_id；snapshot 支持 query/role/in_viewport/limit/region_1000 过滤、frame/scope/diff_only 与 include_screenshot/visual_marks；run_plan 执行本地声明式微计划（提交前强校 pre_submit_check）；reload 刷新页面；act/eval/extract/screenshot/watch_download/wait_until_settled 均可用。',inputSchema:object({
    action:{type:'string',enum:['tabs','attach','open','navigate','reload','close','snapshot','act','run_plan','eval','status','cancel','screenshot','diagnostics','console_logs','network_errors','network','downloads','extract','watch_download','wait_until_settled','attach_cdp','detach_cdp','set_viewport','dialog_respond']},
    surface:{type:'string',enum:['work','daily']},
    include_open:{type:'boolean',description:'在 daily 下列出浏览器已准许访问的普通标签。可按 title 或完整 url 筛选，再用返回的网址和 tab_id 接入。'},
    title:string('tabs 可选，按已打开网页的部分标题查找'),
    match:string(),response_id:string(),
    tab_id:integer(-2147483647,2147483647),url:string(),request_id:string(),
    selector:string(),scope:string(),container_selector:string(),
    frame:{anyOf:[integer(0,256),string('',{maxLength:240})]},document_id:string('',{maxLength:240}),
    control_offset:BROWSER_WAVE3_TOP_PROPS.control_offset,
    table_offset:BROWSER_WAVE3_TOP_PROPS.table_offset,
    output_to_file:BROWSER_WAVE3_TOP_PROPS.output_to_file,
    query:BROWSER_WAVE3_TOP_PROPS.query,
    role:BROWSER_WAVE3_TOP_PROPS.role,
    in_viewport:BROWSER_WAVE3_TOP_PROPS.in_viewport,
    limit:BROWSER_WAVE3_TOP_PROPS.limit,
    max_controls:BROWSER_WAVE3_TOP_PROPS.max_controls,
    include_screenshot:BROWSER_WAVE3_TOP_PROPS.include_screenshot,
    visual_marks:BROWSER_WAVE3_TOP_PROPS.visual_marks,
    annotate:BROWSER_WAVE3_TOP_PROPS.annotate,
    pre_submit_check:BROWSER_WAVE3_TOP_PROPS.pre_submit_check,
    include_viewport_only:{type:'boolean'},
    diff_only:{type:'boolean'},
    follow_new_tab:{type:'boolean'},
    full_page:{type:'boolean'},
    clip:object({x:{type:'number'},y:{type:'number'},width:{type:'number'},height:{type:'number'}},['x','y','width','height']),
    region_1000:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:1000}},
    filename_pattern:string(),
    script:string('eval 要执行的 JS 表达式或脚本',{maxLength:32768}),
    expression:string('eval JS 表达式别名',{maxLength:32768}),
    code:string('eval JS 脚本别名',{maxLength:32768}),
    timeout_ms:integer(500,30000,'eval 超时毫秒数'),
    dialog_action:{type:'string',enum:['accept','dismiss'],description:'JS 弹窗动作'},
    prompt_text:string('JS prompt 文本'),
    inline_wait_ms:integer(0,15000),max_wait_ms:watchTimeout,
    settle_ms:integer(500,120000),stall_timeout_ms:integer(5000,3600000),
    ...settleOptions,
    until_regex:string(),
    run_id:string('',{maxLength:80}),
    table:{type:'boolean'},max_items:integer(1,500),
    text_offset:integer(0,1000000),include_snapshot:{oneOf:[{type:'boolean'},{type:'string',enum:['diff_only']}],description:'open/navigate/act/snapshot 回传快照模式(true/false/"diff_only")'},
    steps:array({...object({action:{type:'string',enum:['fill','select','click','wait','wait_download','wait_response','read','extract','upload','upload_files','set_viewport','scroll','scroll_until','drag','hover','press_key','back','forward','reload']},
      op:{type:'string',enum:['assert_context','focus_and_type','type','fill','click','submit','submit_and_verify','select','press_key','hover','scroll','read','wait_until']},
      try_targets:{type:'array',minItems:1,maxItems:12,items:{type:'object',additionalProperties:true}},
      else_branch:{type:'array',maxItems:12,items:{type:'object',additionalProperties:true}},
      pre_submit_check:{type:'object',additionalProperties:true},
      wait_until:{type:'object',additionalProperties:true},
      expect_delta:{type:'object',additionalProperties:true},
      submit:{type:'object',additionalProperties:true},
      irreversible:{type:'boolean'},
      role:string(),name:string(),name_contains:string(),query:string(),
      replace:{type:'boolean'},amount:integer(1,20000),
      region_1000:{type:'array',minItems:4,maxItems:4,items:{type:'integer',minimum:0,maximum:1000}},
      ref:string(),
      selector:string(),text:string(),text_contains:string(),nth:integer(0,1000),
      optional:{type:'boolean'},if_exists:{anyOf:[{const:true},string(),object({ref:string(),selector:string(),text:string()})]},
      if_text:{anyOf:[string(),object({selector:string(),text:string()})]},
      table:{type:'boolean'},max_items:integer(1,500),max_text:integer(1,64000),key:string(),
      url_contains:string(),url_regex:string('',{maxLength:240}),method:string(),
      status:{anyOf:[integer(100,599),array(integer(100,599)),string()]},
      frame:{anyOf:[integer(0,256),string('',{maxLength:240})]},document_id:string('',{maxLength:240}),
      point_1000:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:0,maximum:1000}},
      to_point_1000:{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:0,maximum:1000}},
      direction:{type:'string',enum:['up','down','left','right']},
      max_scrolls:integer(1,25),
      follow_new_tab:{type:'boolean'},
      trusted:{type:'boolean'},
      dialog_action:{type:'string',enum:['accept','dismiss']},
      prompt_text:string(),
      artifact:object({job_id:job,filename:string()},['job_id','filename']),
      path,
      file_path:path,
      expect:object({ref:string(),frame:{anyOf:[integer(0,256),string('',{maxLength:240})]},document_id:string('',{maxLength:240}),selector:string(),value:string(),text:string(),not_text:string(),
        not_exists:{anyOf:[{type:'boolean'},{type:'string'}]},
        url:string(),url_contains:string(),title_contains:string(),changed_from:string(),timeout_ms:integer(100,6500)}),
      filename:string(),
      value:string(),timeout_ms:integer(100,15000)},[]),anyOf:[{required:['action']},{required:['op']}]},{minItems:1,maxItems:24})},['action'])},
  {name:'git',description:'结构化 Git 查询与受控变更。支持 status/diff/log/branch/show/blame/stash/worktree 及受控 add/commit/reset/clean/push。',
    inputSchema:object({
      action:{type:'string',enum:['status','diff','log','branch','show','blame','stash','worktree','add','commit','reset','clean','push']},
      git_action:{type:'string',enum:['status','diff','log','branch','show','blame','stash','worktree','add','commit','reset','clean','push']},
      subaction:string(),
      directory:string(),
      path:string(),
      paths:array(string(),{minItems:1,maxItems:64}),
      staged:{type:'boolean'},stat:{type:'boolean'},name_only:{type:'boolean'},oneline:{type:'boolean'},
      ref:string(),base:string(),target:string(),remote:string(),author:string(),since:string(),
      start_line:integer(1,2147483647),end_line:integer(1,2147483647),
      name:string(),message:string(),all:{type:'boolean'},amend:{type:'boolean'},
      force:{type:'boolean'},hard:{type:'boolean'},soft:{type:'boolean'},
      directories:{type:'boolean'},ignored:{type:'boolean'},dry_run:{type:'boolean'},
      offset:integer(0,2147483647),limit:integer(1,65536)})},
  {name:'code_context',description:'读源码、查符号/引用、目录测绘、列树、回滚检查点与 Git 查询。支持 read(line_numbers/paths/items，line_count<=3000)、outline_dir(单次测绘 100-500 源码文件)、symbols(支持多文件 paths)、references(查符号引用)、tree、checkpoints/undo 与 git/status/diff/log/show/blame/branch/stash/worktree。',
    inputSchema:object({
      mode:{type:'string',enum:['overview','read','diff','tree','symbols','outline_dir','references','git','status','log','show','blame','branch','stash','worktree','checkpoints','undo','edit_diff','revert_file','revert_hunk']},
      git_action:{type:'string',enum:['status','diff','log','show','blame','branch','stash','worktree','add','commit','reset','clean','push']},
      action:string(),
      subaction:string(),
      directory:string(),
      path:string(),
      symbol:string('references 模式查找的目标符号名'),
      glob:string('references/outline_dir 模式限定文件通配符'),
      start_line:integer(1,2147483647),end_line:integer(1,2147483647),line_count:integer(1,3000),line_numbers:{type:'boolean'},
      checkpoint_id:string('undo 时指定要回滚的检查点编号（支持 latest、all 或具体编号）',{maxLength:128}),
      inclusive:{type:'boolean'},
      cascade:{type:'boolean'},
      cutoff_ts:{type:'number'},
      all_sessions:{type:'boolean'},
      include_unscoped:{type:'boolean'},
      include_diff:{type:'boolean'},
      include_content:{type:'boolean'},
      scope_checkpoint_ids:array(string('',{maxLength:128}),{maxItems:200}),
      hunk_index:integer(0,4096,'revert_hunk 时指定要撤回的 0 起始代码块索引'),
      base_sha256:string('revert_hunk 时绑定校验的目标文件当前 SHA-256',{maxLength:128}),
      hunk_hash:string('revert_hunk 时绑定校验的目标修改块 16 位 SHA-256 摘要',{maxLength:64}),
      paths:array(string(),{minItems:1,maxItems:32}),depth:integer(1,8),limit:integer(1,65536),
      items:array(object({
        path:string(),
        start_line:integer(1,2147483647),
        end_line:integer(1,2147483647),
        line_count:integer(1,3000),
        symbol:string(),
        line_numbers:{type:'boolean'},
        column_offset:integer(0,4194304)
      },['path']),{minItems:1,maxItems:16}),
      column_offset:integer(0,4194304),
      offset:integer(0,2147483647),
      staged:{type:'boolean'},stat:{type:'boolean'},name_only:{type:'boolean'},oneline:{type:'boolean'},
      ref:string(),base:string(),target:string(),remote:string(),author:string(),since:string(),
      name:string(),message:string(),force:{type:'boolean'},hard:{type:'boolean'},soft:{type:'boolean'},
      directories:{type:'boolean'},ignored:{type:'boolean'},dry_run:{type:'boolean'},
      query:string(),max_files:integer(1,500)})},
  {name:'code_patch',description:'按原文原子修改多个源文件或新建文件。支持未绑定授权路径、base_sha256 可选，自动保留 .bak 回滚。',
    inputSchema:object({files:array(object({path:string(),
      base_sha256:string(),
      edits:array(object({old_text:string(),new_text:string(),start_line:integer(1,2147483647)},['old_text','new_text']),{minItems:1,maxItems:128}),
      create_text:string(),overwrite_text:string(),delete:{type:'boolean'},rename_to:string()},['path']),{minItems:1,maxItems:48}),
      preview:{type:'boolean'}},['files'])},
  {name:'code_check',description:'受控项目验证通道：传 {action:"targets"} 列出当前项目可用检查目标；传 {target:"npm:test"|"node:syntax"|"python:syntax"|...} 安全运行项目测试、构建或静态检查（无需 shell，autonomous 模式可用）。',
    inputSchema:object({action:{type:'string',enum:['start','status','cancel','targets']},run_id:job,
      target:string(),
      args:array(string(),{maxItems:64}),
      directory:string(),
      path:string(),
      output_offset:integer(0,Number.MAX_SAFE_INTEGER),
      output_to_file:string('大输出直接落盘文件路径，仅返回路径与紧凑摘要'),
      query:string('按关键词或正则筛选检查输出日志'),
      regex:{type:'boolean'},
      timeout_seconds:integer(1,3600),
      wait_ms:integer(0,600000,'单次阻塞等待毫秒数，上限 28000（超出自动钳制为 28000）')},[])},
  {
    name:'batch',description:'并行读取与顺序写入的批处理工具。支持本地表、office.browser 和 windows.Window/App/Clipboard/Screen；request_id 可重连查询或取消，未核实的写入停止后续步骤。',
    inputSchema:object({action:{type:'string',enum:['run','status','cancel']},request_id:string(),
      steps:array(object({tool:{type:'string',enum:batchTools},args:{type:'object'}},['tool','args']),{minItems:1,maxItems:48})})
  },
  {
    name:'publish',description:'将已有作业的已核验成品发布到指定文件。可保留已有文件作为备份。',
    inputSchema:object({job_id:job,filename:string(),...publication},['job_id','output_path'])
  },
  {
    name:'browser_workflow',
    description:'业务页传 source_url、key、value，多单用 values。browse 查询或导出，draft 填草稿，正式提交用 intent=submit_record 并复用 request_id。',
    inputSchema:{...object({source_url:string(),target_url:string(),
      source_tab:integer(0,2147483647),target_tab:integer(0,2147483647),
      key:string(),value:string(),
      values:array(string(),{minItems:1,maxItems:12,uniqueItems:true}),
      table:string(),
      source_frame:string(),target_frame:string(),
      browse:object({action:{type:'string',enum:['observe','controls','search','filter','next','previous','export','tab','expand','details','refresh','reset','sort']},
        region:string(),scope:string(),request_id:string(),
        button:string(),filters:array(object({label:string(),selector:string(),value:string()},['value']),{maxItems:12})},['action']),
      joins:array(businessJoin,{maxItems:5}),checks:array(object({left:columnRef,right:columnRef},['left','right']),{maxItems:16}),
      draft:businessDraft,learn_as:string(),skill:string()
    },['source_url']),oneOf:[{required:['value']},{required:['values']},{required:['browse']}]}
  },
  {
    name:'project_context',
    description:'项目内搜文件名与文本、查技能、读说明及跨会话回忆。递归 rg 传 search（支持 context/multiline/hidden/case_sensitive/files_with_matches）；找技能传 skill_query；document/instructions_for 读说明或嵌套 AGENTS.md 继承；支持 action:"save_skill"|"delete_skill"|"run_skill" 读写与一键执行本机参数化技能脚本，以及 action:"search_capsules"|"task_threads" 检索跨会话历史胶囊与任务连续谱。',
    inputSchema:object({project_root:projectRoot, directory:string(),
      action:{type:'string',enum:['browse','search','save_skill','delete_skill','run_skill','search_capsules','task_threads','list_rules','save_rule','delete_rule','append_memory']},
      mode:{type:'string',enum:['browse','search','save_skill','delete_skill','run_skill','search_capsules','task_threads','list_rules','save_rule','delete_rule','append_memory']},
      slug:string('技能或规则标识 slug',{maxLength:80}),
      note:string('append_memory 单条经验或规则文本',{maxLength:4000}),
      script_name:string('run_skill 执行的相对 .py 脚本名（默认 run.py）',{maxLength:120}),
      params:{type:'object',additionalProperties:true,description:'run_skill 传入技能脚本的 JSON 参数字典（经 SKILL_PARAMS_JSON 传递）'},
      timeout_seconds:integer(5,300,'run_skill 执行超时秒数（默认 120）'),
      content:string('SKILL.md 正文内容',{maxLength:128000}),
      skill_md:string('SKILL.md 正文内容别名',{maxLength:128000}),
      scope:{type:'string',enum:['global','project'],description:'技能作用域（global 全局或 project 当前项目）'},
      scripts:{type:'object',additionalProperties:{type:'string'},description:'技能附带 scripts/ 字典 {文件名: 源码}'},
      references:{type:'object',additionalProperties:{type:'string'},description:'技能附带 references/ 字典 {文件名: 内容}'},
      files:{type:'object',additionalProperties:{type:'string'},description:'技能附带文件字典 {相对路径: 内容}'},
      overwrite:{type:'boolean'},
      search:string('', {minLength:1,maxLength:256}),
      query:string('跨会话胶囊或任务连续谱检索关键词（search_capsules/task_threads 可用）',{maxLength:256}),
      project_id:string('按项目 ID 筛选胶囊或任务连续谱',{maxLength:120}),
      task_id:string('task_threads 精确查看指定任务连续谱 ID',{maxLength:120}),
      status:string('task_threads 按任务状态筛选（如 active/completed）',{maxLength:48}),
      regex:{type:'boolean'},glob:string(),context:integer(0,8),context_lines:integer(0,8),
      multiline:{type:'boolean'},hidden:{type:'boolean'},case_sensitive:{type:'boolean'},files_with_matches:{type:'boolean'},
      search_in:{type:'string',enum:['both','names','text']},
      document:string(),
      instructions_for:string('按嵌套子目录就近继承拼接 AGENTS.md'),
      include_instructions:{type:'boolean',description:'列目录时附带嵌套继承的 AGENTS.md'},
      skill_query:string(),
      offset:integer(0,10000000),
      limit:integer(1,100),name_contains:string()})
  },
  {
    name:'recent_files',
    description:'找最近的办公资料传 {"name_contains":"文件名片段"}。location 可选 downloads、desktop 或 wechat。子目录传 directory。微信默认查近期月份的接收文件。返回可直接读取的路径。',
    inputSchema:object({location:{type:'string',enum:['downloads','desktop','wechat']},directory:string(),name_contains:string(),
      limit:integer(1,30),offset:integer(0,2147483647)})
  },
  {
    name: 'inspect',
    description: '读文件传 {"path":"实际文件"}，低成本目录/工作表/节标题骨架加 mode:"outline"；查文档原文加 find_text，完整编号加 find_id，返回位置与摘录。下载的文件用 downloads:文件名。多份用 inspect_many，表格按编号用 lookup_records。',
    inputSchema: inspectSchema
  },
  {
    name:'inspect_many',
    description:'多文件读原文传 {"paths":["文件1","文件2"]}；按完整编号加 "find_id":"编号"，按短语加 find_text。下载资料用 downloads:文件名。各文件不同参数用 requests。',
    inputSchema:{...object({paths:array(path,{minItems:1,maxItems:32}),requests:array(previewSchema,{minItems:1,maxItems:32}),...passageOptions}),
      oneOf:[{required:['paths']},{required:['requests']}]}
  },
  {
    name:'lookup_records',
    description:'按编号查单表或多表。传 {"keys":["001"],"sources":[{"path":"文件","key":"编号","fields":["名称"]}]}，返回行号、缺号和重号，可加 form 准备填表。',
    inputSchema:object({keys:array(string(),{minItems:1,maxItems:32}),
      sources:array(object({...keyedSheet.properties,fields:array(string(),{minItems:1,maxItems:16})},['path','key']),{minItems:1,maxItems:6}),
      form:formSchema(true)},['keys','sources'])
  },
  {
    name:'resolve_record',
    description:'按编号关联传 key、value、source、joins。source 用 {path}、{url}、{html_path} 或 {browser_row}，joins 项用 {path,from,fields}。可加 form。',
    inputSchema:object({key:string(),value:string(),
      source:object({url:string(),
        path, sheet:keyedSheet.properties.sheet,header_row:keyedSheet.properties.header_row,
        fields:array(string(),{minItems:1,maxItems:16}),
        html_path:path,table:string(),
        browser_row:{type:'object',additionalProperties:{type:'string'}}}),
      joins:array(object({path,sheet:keyedSheet.properties.sheet,header_row:keyedSheet.properties.header_row,
        source:integer(0,4),
        from:string(),key:string(),
        fields:array(string(),{maxItems:16})},['path']),{maxItems:5}),
      form:formSchema(true)},['key','value','source'])
  },
  {
    name:'form_batch',
    description:'按当前快照准备 office.browser 填表与回读参数。mode="read" 只读，observed 为刚读的实际值。选填 review 时，先逐项比对回读。已启用本站时可用 browser_workflow 在浏览器内一次完成。',
    inputSchema:formSchema(false)
  },
  {
    name:'deliver',
    description:'生成可回读成品。job_id 可省略，相同输入、数据版本及目标自动沿用同一编号。明细汇总用 summary；自定义表用 sources、queries、xlsx（默认 DuckDB 精确汇总），支持按表名映射或有序列表。pptx.slides 可传标题、正文、要点、表格和备注。',
    inputSchema:object({job_id:job,...publication,
      engine:{type:'string',enum:['duckdb','sqlite'],description:'默认 DuckDB（自动清洗千分位/币种/括号负数）；可选 sqlite。'},
      summary:reportObject(object({path, group_by:string(),sum:string(),
        require_single_sheet:{type:'boolean'},
        allow_partial:{type:'boolean'},
        filename:string(),sheet:source.properties.sheet,header_row:source.properties.header_row,
        detail_sheet:string(),summary_sheet:string()},
        ['path','sum','filename'])),
      sources:reportList(source),
      queries:reportList(query),
      xlsx:reportObject(object({filename:string(),sheets:array(sheet,{minItems:1})},['filename','sheets'])),
      docx:reportObject(object({filename:string(),title:string(), sections:array(section)},['filename','title'])),
      pptx:reportObject(object({filename:string(),slides:array(object({title:string(),subtitle:string(),text:string(),
        bullets:array(string()),table:reportMap,notes:string()}),{minItems:1,maxItems:200})},['filename','slides'])),
      output_parent:string(),
      output_dir:publication.output_path
    },[],{additionalProperties:true})
  },
  {
    name:'fill_template',
    description:'按匹配键把明细批量填进 Excel 模板副本。默认只填空白，保留公式、样式和其他工作表，并把重号、缺号或已有值冲突的整行列入另一份待核对清单。回执含实际回填和待核对数。',
    inputSchema:object({job_id:job,...publication,template:keyedSheet,source:keyedSheet,
      fields:array(mappedField,{minItems:1,maxItems:32}),filename:string(),
      review_filename:string(),
      replace_existing:{type:'boolean'},
      report_template_only:{type:'boolean'},
      output_parent:string()},['job_id','template','source','fields','filename'])
  },
  {
    name:'checkpoint',
    description:'复杂桌面任务记下已核实的步骤、当前目标和下一步。保存到本机，跨聊天可由 office.status 找回。',
    inputSchema:object({job_id:job,goal:string('',{maxLength:2000}),state:{type:'string',enum:['in_progress','needs_input','done']},completed:string('',{maxLength:4000}),next:string('',{maxLength:2000})},['job_id','goal','state'])
  },
  {
    name:'status',
    description:'查任务进度传 {"job_id":"原任务名"}，列最近任务传 {}。项目内加 project_root。核验成品并返回可接续的步骤。',
    inputSchema:object({job_id:job})
  },
  {
    name:'resume',
    description:'用 {"job_id":"原任务名"} 接续已有报表。成功任务直接返回已核验的成品，项目内加 project_root。',
    inputSchema:object({job_id:job},['job_id'])
  },
  {
    name:'open_output',
    description:'在真实桌面打开本任务成品。表格可用 sheet 和 cell 直接定位单元格并回读选区。默认使用 Microsoft Office；若 Excel 窗口被许可页阻挡，可指定 application=wps 在已安装的 WPS 表格中只读查看。',
    inputSchema:object({job_id:job,filename:string(),application:{type:'string',enum:['microsoft','wps']},sheet:string(),cell:string()},['job_id','filename'])
  },
  {
    name:'verify',
    description:'核验本地文件、工程多态断言或 Windows 窗口。支持 code_check/browser_state/window_text/command_exit_zero/http_endpoint/process_running 断言，或等待与指定标题相符的窗口出现。',
    inputSchema:object({confirms_request_id:string('对同一窗口或标签页的已派发动作做效果读回时，填写原 request_id。',{maxLength:80}),paths:array(path,{maxItems:12}),checks:array(outputCheck,{maxItems:12}),window_title:string(),wait_seconds:integer(0,20)})
  }
].map(tool => tool.name==='tool_help' ? tool : ({...tool, inputSchema: {...tool.inputSchema, properties:{project_root:projectRoot,...tool.inputSchema.properties,
  ...(pureReads.has(tool.name) && tool.name!=='read_spill'?{result_page:resultPage}:{})}}}));

// Discovery omits property-level prose and collapses duplicated outputCheck specs inside
// office.plan (full outputCheck stays on office.verify and detailedDefinitions/tool_help).
const compactPlanCheck=array({type:'object',properties:{kind:outputCheck.properties.kind,path},additionalProperties:true},{maxItems:64});
function discoverySchema(schema,toolName){
  const cloned=JSON.parse(JSON.stringify(schema,(key,value)=>key==='description'?undefined:value));
  if(toolName==='plan'){
    const sp=cloned?.properties?.steps?.items?.properties;
    if(sp){
      if(sp.checks)sp.checks=structuredClone(compactPlanCheck);
      if(sp.outputs)sp.outputs=structuredClone(compactPlanCheck);
    }
  }
  return cloned;
}
export const definitions=detailedDefinitions.map(tool=>({
  ...tool,inputSchema:discoverySchema(tool.inputSchema,tool.name),description:tool.description.split(/[。；]/u,1)[0]+'。'
}));

const TOOL_EXAMPLES={
  'office.tool_help':{tool:'office.deliver'},
  'office.files':{action:'read_text',path:'desktop:notes.txt',offset:0,limit:12000},
  'office.web_fetch':{url:'https://example.com'},
  'office.exec_pty':{command:'pwd',yield_ms:3000},
  'office.write_stdin':{session_id:'pty_1',chars:'yes\n',yield_ms:2000},
  'office.apply_patch':{patch:'*** Begin Patch\n*** Update File: app.py\n@@\n-old\n+new\n*** End Patch'},
  'office.plan':{action:'set',steps:[{step:'读取资料',status:'completed'},{step:'修改代码',status:'in_progress'}]},
  'office.read_spill':{spill_id:'spill_abc123',offset:0,limit:12000},
  'office.query':{sources:[{name:'t',path:'downloads:data.csv'}],queries:[{name:'q',sql:'SELECT * FROM t LIMIT 20'}]},
  'office.code_exec':{run_id:'cmd-1',command:'Get-ChildItem'},
  'office.python_script':{run_id:'py-1',script:'print(1+1)'},
  'office.browser':{action:'open',url:'https://example.com',request_id:'open-1'},
  'office.git':{action:'status'},
  'office.code_context':{mode:'read',path:'C:\\path\\to\\file.py'},
  'office.code_patch':{files:[{path:'C:\\path\\to\\app.py',edits:[{old_text:'old',new_text:'new'}]}]},
  'office.code_check':{target:'python:unittest'},
  'office.batch':{request_id:'batch-1',steps:[{tool:'inspect',args:{path:'downloads:a.csv'}},{tool:'inspect',args:{path:'downloads:b.csv'}}]},
  'office.publish':{job_id:'rep-1',output_path:'desktop:汇总.xlsx',overwrite:true},
  'office.browser_workflow':{source_url:'https://example.com/list',browse:{action:'observe'}},
  'office.project_context':{project_root:'C:\\path\\to\\project',search:'keyword'},
  'office.recent_files':{location:'downloads',name_contains:'报表'},
  'office.inspect':{path:'downloads:data.xlsx'},
  'office.inspect_many':{paths:['downloads:a.csv','downloads:b.csv']},
  'office.lookup_records':{keys:['001'],sources:[{path:'downloads:data.xlsx',key:'单号',fields:['金额']}]},
  'office.resolve_record':{key:'单号',value:'001',source:{path:'downloads:a.xlsx'},joins:[{path:'downloads:b.xlsx',from:'单号',fields:['状态']}]},
  'office.form_batch':{tabId:1,fields:[{index:1,value:'示例'}]},
  'office.deliver':{job_id:'rep-1',sources:[{name:'t',path:'downloads:data.csv'}],queries:[{name:'q',sql:'SELECT * FROM t'}],xlsx:{filename:'汇总.xlsx',sheets:[{name:'明细',table:'q'}]}},
  'office.fill_template':{job_id:'fill-1',template:{path:'desktop:模板.xlsx',key:'单号'},source:{path:'downloads:明细.csv',key:'单号'},fields:[{source:'金额',target:'金额'}],filename:'已回填.xlsx'},
  'office.checkpoint':{job_id:'task-1',goal:'整理月报',state:'in_progress',completed:'已读源表',next:'生成汇总'},
  'office.status':{job_id:'rep-1'},
  'office.wait':{action:'start',kind:'download_fs',folder:'downloads:',filename_pattern:'*.zip'},
  'office.swarm':{action:'create',title:'多窗口协作任务'},
  'office.resume':{job_id:'rep-1'},
  'office.open_output':{job_id:'rep-1',filename:'汇总.xlsx'},
  'office.verify':{paths:['desktop:汇总.xlsx']},
  'office.ask_user':{questions:[{header:'方案',question:'希望采用哪种实现方式？',options:[{label:'增量修改',description:'最小改动',recommended:true},{label:'重写模块',description:'彻底重构'}]}]},
  'office.runtime_status':{},
  'windows.Window':{action:'snapshot',match:'记事本',use_vision:true},
  'windows.App':{mode:'launch',name:'微信',include_snapshot:true},
  'windows.Screen':{scope:'full',return_image:true},
  'windows.Clipboard':{action:'read'},
  'windows.ControlStatus':{}
};
const ALL_TOOL_MAP=new Map();
for (const def of detailedDefinitions) ALL_TOOL_MAP.set('office.'+def.name,{full:'office.'+def.name,def});
ALL_TOOL_MAP.set('office.runtime_status',{full:'office.runtime_status',def:{name:'runtime_status',description:'查看本机连接版本、权限模式和可用能力，传 {}。',inputSchema:{type:'object',properties:{}}}});
for (const winDef of [windowTool,appTool,controlTool,...mediaTools]) {
  ALL_TOOL_MAP.set('windows.'+winDef.name,{full:'windows.'+winDef.name,def:winDef});
}
function summarizeSchema(schema,depth=0) {
  if (!schema || typeof schema!=='object') return 'any';
  if (schema.const!==undefined) return {const:schema.const};
  if (schema.enum) return {type:schema.type || 'string',enum:schema.enum,...(schema.description && depth<2?{desc:schema.description.slice(0,150)}:{})};
  if (schema.properties) {
    if (depth>=3) return {type:'object',keys:Object.keys(schema.properties).slice(0,12)};
    const req=new Set(schema.required || []);
    const out={};
    for (const [k,v] of Object.entries(schema.properties)) {
      if (k==='result_page' && depth===0) continue;
      const key=req.has(k)?k+'*':k;
      out[key]=summarizeSchema(v,depth+1);
    }
    return depth===0?out:{type:'object',...(schema.required?.length?{required:schema.required}:{}),properties:out};
  }
  if (schema.type==='array') {
    return {type:'array',items:depth>=3?'any':summarizeSchema(schema.items,depth+1),
      ...(schema.description && depth<2?{desc:schema.description.slice(0,90)}:{})};
  }
  if (schema.anyOf || schema.oneOf) {
    return {oneOf:(schema.anyOf || schema.oneOf).slice(0,4).map(s=>summarizeSchema(s,depth+1))};
  }
  return {type:schema.type || 'any',...(schema.description && depth<2?{desc:schema.description.slice(0,90)}:{})};
}
// Action-scoped help keeps every parameter name intact and only writes bare leaf types
// ({"type":"string"} -> "string", arrays of bare leaves -> "integer[]") to stay compact.
function compactLeafTypes(node) {
  if (Array.isArray(node)) return node.map(compactLeafTypes);
  if (!node || typeof node!=='object') return node;
  const keys=Object.keys(node);
  if (keys.length===1 && keys[0]==='type' && typeof node.type==='string') return node.type;
  if (node.type==='array' && keys.every(k=>k==='type' || k==='items')) {
    const items=compactLeafTypes(node.items);
    if (typeof items==='string' && /^[a-z]+$/.test(items)) return items+'[]';
    return {type:'array',items};
  }
  const out={};
  for (const key of keys) out[key]=key==='enum' || key==='required'?node[key]:compactLeafTypes(node[key]);
  return out;
}
function lookupToolEntry(raw) {
  if (typeof raw!=='string' || !raw.trim()) return null;
  const key=raw.trim();
  if (ALL_TOOL_MAP.has(key)) return ALL_TOOL_MAP.get(key);
  if (ALL_TOOL_MAP.has('office.'+key)) return ALL_TOOL_MAP.get('office.'+key);
  if (ALL_TOOL_MAP.has('windows.'+key)) return ALL_TOOL_MAP.get('windows.'+key);
  const bare=key.startsWith('office.')?key.slice(7):key;
  if (Object.hasOwn(TIER1_OFFICE_ALIASES, bare.toLowerCase())) {
    const mapped='office.'+TIER1_OFFICE_ALIASES[bare.toLowerCase()];
    if (ALL_TOOL_MAP.has(mapped)) return ALL_TOOL_MAP.get(mapped);
  }
  const low=key.toLowerCase();
  for (const [full,entry] of ALL_TOOL_MAP) {
    if (full.toLowerCase()===low || entry.def.name.toLowerCase()===low) return entry;
  }
  return null;
}
function toolHelp(args={}) {
  const batchRaw=Array.isArray(args.tools)?args.tools:(Array.isArray(args.tool)?args.tool:null);
  if (batchRaw) {
    const names=batchRaw.map(v=>String(v || '').trim()).filter(Boolean).slice(0,12);
    if (!names.length) return toolHelp({...args,tools:undefined,tool:undefined});
    const items=names.map(t=>toolHelp({...args,tools:undefined,tool:t,name:undefined}));
    return {ok:items.some(x=>x.ok),batch:true,count:items.length,items};
  }
  const query=args.tool ?? args.name;
  const available=[...PRIMARY_NATIVE_TOOLS];
  if (!query) {
    return {ok:true,tool:null,description:'查询任意 office/windows 工具的完整参数与示例（支持 tools:[...] 批量查）',required:[],
      parameters:{tool:'string | string[] (工具名，如 office.deliver 或 windows.Window)',tools:'string[] (批量查多个工具，最多 12 个)',action:'string (可选，只看该动作)'},example:{tools:['office.subagent','office.files']},available_tools:available};
  }
  const entry=lookupToolEntry(query);
  if (!entry) return {ok:false,error:'未知工具：'+String(query),available_tools:available};
  const schema=entry.def.inputSchema || {type:'object',properties:{}};
  const spec=ACTION_PARAM_HINTS[entry.full];
  const requestedKind=args.kind;
  const hasKind=requestedKind!==undefined && requestedKind!==null && requestedKind!=='';
  let requested=args.action ?? args.mode;
  if ((requested===undefined || requested===null || requested==='') && hasKind && spec?.defaultValue) {
    requested=spec.defaultValue;
  }
  if (requested!==undefined && requested!==null && requested!=='') {
    const validEnum=schema.properties?.[spec?.key]?.enum;
    if (!spec || !Array.isArray(validEnum)) {
      return {ok:false,error:entry.full+' 没有可筛选的 action/mode，请去掉 action 重新查询',tool:entry.full};
    }
    if (typeof requested!=='string' || !validEnum.includes(requested)) {
      return {ok:false,error:`${entry.full} 的 ${spec.key} 不支持：${String(requested)}`,tool:entry.full,[spec.key+'_values']:validEnum};
    }
    const input={[spec.key]:requested};
    if (hasKind) {
      const validKinds=schema.properties?.kind?.enum;
      if (!Array.isArray(validKinds)) {
        return {ok:false,error:entry.full+' 没有可筛选的 kind，请去掉 kind 重新查询',tool:entry.full};
      }
      if (typeof requestedKind!=='string' || !validKinds.includes(requestedKind)) {
        return {ok:false,error:`${entry.full} 的 kind 不支持：${String(requestedKind)}`,tool:entry.full,kind_values:validKinds};
      }
      input.kind=requestedKind;
    }
    const parameters=compactLeafTypes(narrowExpectedParams(entry.full,schema,input,'',[]));
    let example=buildActionExample(entry.full,input);
    if(entry.full==='windows.Window'&&requested==='act'&&schema.properties?.input_flow){
      example={action:'act',hwnd:123,request_id:'update-record-1',input_flow:{
        context:{selector:{automation_id:'recordTitle'},text:'R-42'},field:{selector:{automation_id:'editor'}},value:'已核对',
        submit:{selector:{automation_id:'save'}},result:{selector:{automation_id:'history'},text:'已核对'}}};
    }
    if(entry.full==='office.browser'&&requested==='snapshot'&&schema.properties?.control_offset)
      example={action:'snapshot',surface:'daily',tab_id:12,document_id:'来自上一次快照的 document_id',control_offset:80};
    return {
      ok:true,
      tool:entry.full,
      [spec.key]:requested,
      ...(hasKind?{kind:requestedKind}:{}),
      required:[...new Set([spec.key,...(hasKind?['kind']:[]),...(schema.required || [])])],
      parameters,
      example
    };
  }
  return {
    ok:true,
    tool:entry.full,
    description:entry.def.description || '',
    required:schema.required || [],
    parameters:summarizeSchema(schema,0),
    example:TOOL_EXAMPLES[entry.full] ?? {},
    ...(spec && Array.isArray(schema.properties?.[spec.key]?.enum)?{narrow_hint:`只看某个动作可加 "${spec.key}"${entry.full==='office.wait'?'（start 可再加 "kind"）':''}`}:{})
  };
}
const NON_SCHEMA_PHASES=new Set(['needs_confirmation','awaiting_user','waiting_for_foreground','waiting_for_idle','waiting_external','cancelled','stopped','timed_out','publication_pending','needs_review','running','working']);
const NON_SCHEMA_ERROR_RE=/desktop_stopped|READ_ONLY|权限|并行办公中|取消排队|连接正在关闭|连接已关闭|超时|timeout|busy|user_takeover|focus_changed|needs_confirmation|needs_user_login|origin_unapproved|找不到本机文件|找不到本机数据源|找不到任务|找不到缓存回执|找不到活跃的终端会话|桌面操作已急停|禁止访问|目标文件已存在|目标已存在|同名文件已存在|已取消|已停止|未找到已安装|page_session_mismatch|page_reopen_required|view_expired|view_changed|frame_changed|未绑定项目|运行配置|账户数据|普通工作文件夹|路径越界|不在项目范围/i;
const SCHEMA_ERROR_RE=/参数|必填|缺少|无效|未知|格式|不支持|不符合|请选择|请传|传\s|回执内查找|步骤|范围|超出|长度|数组|对象|字符串|整数|布尔|oneOf|required|missing|invalid|unknown|schema|steps|sources|queries|xlsx|docx|summary|action|mode|fields|project_root|selector|max_items/i;
const ACTION_PARAM_HINTS={
  'office.files':{
    key:'action',
    map:{
      list:['path','directory','depth','sort_by','scan_mode','cursor','offset','limit','project_root'],
      find:['path','directory','pattern','keyword','glob','extensions','modified_after','depth','sort_by','scan_mode','cursor','offset','limit','project_root'],
      bulk_summary:['path','directory','max_files','depth','glob','extensions','hidden','offset','limit','project_root'],
      read_text:['path','paths','items','start_line','end_line','line_count','line_numbers','offset','limit','project_root'],
      read_ranges:['items','line_numbers','limit','project_root'],
      write_text:['path','content','overwrite','append','expected_offset','base_sha256','project_root'],
      read_bytes:['path','offset','limit','length','project_root'],
      write_bytes:['path','content_base64','overwrite','append','expected_offset','project_root'],
      mkdir:['path','directory','project_root'],
      grep:['path','paths','directory','pattern','keyword','glob','regex','context','context_lines','multiline','hidden','case_sensitive','files_with_matches','content_scope','max_matches','offset','limit','cursor','group_by_file','project_root'],
      symbols:['path','paths','directory','query','limit','max_files','project_root'],
      copy:['source','path','destination','sources','items','overwrite','request_id','project_root'],
      move:['source','path','destination','sources','items','overwrite','request_id','project_root'],
      rename:['path','source','new_name','items','request_id','project_root'],
      trash:['path','paths','source','sources','items','request_id','project_root'],
      archive_list:['path','source','offset','limit','project_root'],
      extract:['path','source','destination','overwrite','request_id','project_root'],
      compress:['path','paths','source','sources','destination','overwrite','request_id','project_root']
    }
  },
  'office.apply_patch':{
    key:'action',
    defaultValue:'apply',
    map:{
      apply:['patch','cwd','preview','request_id','project_root'],
      undo:['checkpoint_id','cwd','project_root'],
      checkpoints:['cwd','project_root']
    }
  },
  'office.browser':{
    key:'action',
    map:{
      tabs:['surface','include_open','title','match'],
      attach:['surface','tab_id','url','title','request_id','include_snapshot'],
      open:['surface','url','request_id','include_snapshot'],
      navigate:['surface','tab_id','url','request_id','include_snapshot'],
      reload:['surface','tab_id','request_id','include_snapshot'],
      close:['surface','tab_id','request_id'],
      snapshot:['surface','tab_id','document_id','text_offset','control_offset','table_offset','selector','scope','query','role','in_viewport','limit','max_controls','region_1000','include_viewport_only','diff_only','include_snapshot','include_screenshot','visual_marks','annotate'],
      act:['surface','tab_id','steps','request_id','dialog_action','prompt_text','follow_new_tab','include_snapshot'],
      run_plan:['surface','tab_id','steps','request_id','pre_submit_check','include_snapshot','include_screenshot'],
      eval:['surface','tab_id','script','expression','code','frame','timeout_ms','output_to_file','project_root'],
      extract:['surface','tab_id','selector','scope','frame','table','max_items','output_to_file','project_root'],
      screenshot:['surface','tab_id','selector','full_page','clip','region_1000','visual_marks','annotate'],
      diagnostics:['surface','tab_id'],
      network:['surface','tab_id'],
      downloads:['surface','tab_id'],
      status:['surface','request_id','response_id'],
      cancel:['surface','request_id','response_id'],
      watch_download:['surface','tab_id','filename_pattern','inline_wait_ms','max_wait_ms','stall_timeout_ms','run_id'],
      wait_until_settled:['surface','tab_id','container_selector','settle_ms','inline_wait_ms','max_wait_ms','require_change','no_change_grace_ms','until_regex','run_id'],
      attach_cdp:['cdp_url','tab_id','url','title'],
      detach_cdp:['cdp_id','tab_id'],
      set_viewport:['tab_id','width','height','device_scale_factor'],
      dialog_respond:['tab_id','accept','dialog_action','dialog_id','prompt_text','include_snapshot']
    }
  },
  'office.wait':{
    key:'action',
    defaultValue:'start',
    map:{
      status:['watch_id'],
      cancel:['watch_id'],
      list:['active_only','run_id','chat_session_id'],
      extend:['watch_id','extend_ms','auto_extend'],
      start:['kind','inline_wait_ms','max_wait_ms','request_id','run_id'],
      'start:download_http':['kind','url','save_path','method','headers','body','overwrite','resume','max_bytes','idle_timeout_seconds','inline_wait_ms','max_wait_ms','stall_timeout_ms','request_id'],
      'start:download_fs':['kind','folder','filename_pattern','inline_wait_ms','max_wait_ms','stall_timeout_ms','request_id'],
      'start:download_browser':['kind','tab_id','filename_pattern','inline_wait_ms','max_wait_ms','stall_timeout_ms','request_id'],
      'start:web_settle':['kind','tab_id','container_selector','settle_ms','inline_wait_ms','max_wait_ms','require_change','no_change_grace_ms','until_regex','request_id'],
      'start:window_settle':['kind','hwnd','window_title','match','anchor','check_pixels','region_1000','settle_ms','inline_wait_ms','max_wait_ms','require_change','no_change_grace_ms','until_regex','request_id'],
      'start:pty_wait':['kind','session_id','until_regex','limit','inline_wait_ms','max_wait_ms','request_id'],
      'start:pty_regex':['kind','session_id','until_regex','limit','inline_wait_ms','max_wait_ms','request_id'],
      'start:process_wait':['kind','job_run_id','process_id','proc_id','pid','inline_wait_ms','max_wait_ms','request_id'],
      'start:process_exit':['kind','job_run_id','process_id','proc_id','pid','inline_wait_ms','max_wait_ms','request_id'],
      'start:http_port_ready':['kind','port','host','url','expect_status','inline_wait_ms','max_wait_ms','request_id'],
      'start:file_change':['kind','path','paths','folder','filename_pattern','recursive','inline_wait_ms','max_wait_ms','request_id'],
      'start:user_idle':['kind','idle_threshold_ms','inline_wait_ms','max_wait_ms','request_id'],
      'start:composite':['kind','mode','children','inline_wait_ms','max_wait_ms','request_id']
    }
  },
  'office.swarm':{
    key:'action',
    map:{
      create:['title','swarm_id','project_root'],
      spawn:['swarm_id','name','role','brief','tasks','workspace','owned_paths','project_root'],
      status:['swarm_id','project_root'],
      post:['swarm_id','text','mentions','kind'],
      read:['swarm_id','since','seqs','limit'],
      wait:['swarm_id','since','mentions_only','max_wait_ms'],
      post_and_wait:['swarm_id','text','mentions','kind','since','mentions_only','max_wait_ms'],
      claim_files:['swarm_id','name','owned_paths'],
      merge:['swarm_id','name','merge_strategy','project_root'],
      kill:['swarm_id','name'],
      respawn:['swarm_id','name'],
      soft_stop:['swarm_id','name']
    }
  },
  'office.exec_pty':{
    key:'action',
    defaultValue:'run',
    map:{
      run:['command','task_id','session_id','chat_session_id','cwd','shell','mode','cols','rows','detached','new_session','yield_ms','timeout_seconds','pty','output_to_file'],
      start:['command','process_id','task_id','chat_session_id','cwd','shell','mode','cols','rows','detached','yield_ms','timeout_seconds','output_to_file'],
      status:['session_id','process_id','offset','limit'],
      logs:['session_id','process_id','offset','limit'],
      list:[],
      stop:['session_id','process_id'],
      resize:['session_id','process_id','cols','rows']
    }
  },
  'office.plan':{
    key:'action',
    map:{
      set:['steps','explanation','memory','working_memory','chat_key','run_id','expected_revision'],
      get:['chat_key','run_id','fallback_chat_key'],
      clear:['chat_key','run_id','expected_revision']
    }
  },
  'office.batch':{
    key:'action',
    defaultValue:'run',
    map:{
      run:['steps','request_id','project_root'],
      status:['request_id','project_root'],
      cancel:['request_id','project_root']
    }
  },
  'office.code_check':{
    key:'action',
    map:{
      start:['project_root','run_id','target','args','directory','path','output_to_file','timeout_seconds','wait_ms'],
      status:['project_root','run_id','output_offset','output_to_file','query','regex','wait_ms'],
      cancel:['project_root','run_id']
    }
  },
  'office.git':{
    key:'action',
    defaultValue:'status',
    map:{
      status:['project_root','directory'],
      diff:['project_root','directory','path','paths','staged','stat','name_only','ref','base','target','offset','limit'],
      log:['project_root','directory','path','ref','author','since','oneline','limit'],
      branch:['project_root','directory','subaction','name','force'],
      show:['project_root','directory','ref','path','stat','name_only','offset','limit'],
      blame:['project_root','directory','path','ref','start_line','end_line'],
      stash:['project_root','directory','subaction','ref','message'],
      worktree:['project_root','directory','subaction','path','ref','force'],
      add:['project_root','directory','path','paths','all'],
      commit:['project_root','directory','message','all','amend'],
      reset:['project_root','directory','ref','hard','soft'],
      clean:['project_root','directory','force','directories','ignored','dry_run'],
      push:['project_root','directory','remote','ref','force']
    }
  },
  'office.project_context':{
    key:'action',
    defaultValue:'browse',
    map:{
      browse:['project_root','directory','document','instructions_for','include_instructions','skill_query','name_contains','offset','limit'],
      search:['project_root','directory','search','search_in','regex','glob','context','context_lines','multiline','hidden','case_sensitive','files_with_matches','limit'],
      save_skill:['project_root','scope','slug','content','skill_md','scripts','references','files','overwrite'],
      delete_skill:['project_root','scope','slug','document'],
      search_capsules:['query','search','project_id','project_root','offset','limit'],
      task_threads:['task_id','query','search','project_id','project_root','status','offset','limit']
    }
  },
  'office.code_context':{
    key:'mode',
    map:{
      overview:['project_root','directory'],
      read:['project_root','directory','path','paths','items','start_line','end_line','line_count','line_numbers','column_offset'],
      tree:['project_root','directory','depth','limit','offset'],
      diff:['project_root','directory','path','staged','stat','name_only','ref','base','target','offset','limit'],
      symbols:['project_root','directory','path','paths','query','limit','max_files'],
      outline_dir:['project_root','directory','path','max_files','depth','glob','query','offset','limit'],
      references:['project_root','directory','symbol','query','path','glob','limit','offset'],
      checkpoints:['project_root','directory','path','limit','all_sessions','include_unscoped'],
      edit_diff:['project_root','directory','path','paths','checkpoint_id','include_diff','include_content','limit'],
      undo:['project_root','directory','checkpoint_id','cascade','inclusive','scope_checkpoint_ids','all_sessions','include_unscoped','cutoff_ts','force'],
      git:['project_root','directory','git_action','action','subaction','path','ref','base','target','staged','stat','name_only','author','since','start_line','end_line','name','message','force','hard','soft','offset','limit'],
      status:['project_root','directory'],
      log:['project_root','directory','path','ref','author','since','limit'],
      show:['project_root','directory','ref','path','stat','name_only','offset','limit'],
      blame:['project_root','directory','path','ref','start_line','end_line'],
      branch:['project_root','directory','subaction','name','force'],
      stash:['project_root','directory','subaction','ref','message'],
      worktree:['project_root','directory','subaction','path','ref','force']
    }
  },
  'windows.Window':{
    key:'action',
    map:{
      list:['match','control_name'],
      snapshot:['hwnd','match','query','role','in_viewport','limit','max_controls','use_vision','use_ocr','use_icons','high_res','resolution','root_ref','region_1000','verbose'],
      act:['hwnd','view','steps','input_flow','request_id','include_snapshot','use_vision','use_ocr','use_icons','high_res','resolution','region_1000','verbose'],
      run_plan:['hwnd','view','steps','plan_id','request_id','assert_context','context_invariant','on_occlusion','return_observation','timeout_s','verbose'],
      read_text:['hwnd','view','ref','match','selector','use_ocr','offset','limit'],
      find_text:['hwnd','match','text','use_ocr','region_1000','limit'],
      find_file:['directory','match','recursive','extensions','offset','limit'],
      status:['hwnd','match','request_id','include_snapshot','verbose'],
      restore:['hwnd','match','request_id','use_vision','use_ocr','verbose'],
      rebind:['hwnd','match','anchor'],
      watch:['hwnd','match','anchor','settle_ms','max_wait_ms','inline_wait_ms','check_pixels','region_1000','require_change','no_change_grace_ms','until_regex','limit','run_id','request_id'],
      cancel:['hwnd','match','request_id']
    }
  },
  'windows.App':{
    key:'mode',
    defaultValue:'launch',
    map:{
      launch:['name','app_id','folder','aliases','include_snapshot','use_vision','use_ocr','request_id'],
      launch_executable:['executable','cwd','args','include_snapshot','use_vision','use_ocr','request_id'],
      find:['name','folder','aliases','kind'],
      switch:['name','hwnd'],
      resize:['hwnd','name','window_loc','window_size'],
      launch_status:['request_id','name','app_id','path','executable','target','folder','kind'],
      open_target:['target','request_id'],
      notify:['title','message']
    }
  },
  'windows.Clipboard':{
    key:'action',
    map:{
      read:['ocr','save_path','return_image','offset','limit','equals_text','expected_sequence','project_root'],
      write:['text','html','file_paths','image_path','request_id','expected_sequence','project_root'],
      restore:['request_id','expected_sequence']
    }
  },
  'windows.Screen':{
    key:'scope',
    defaultValue:'full',
    map:{
      full:['all_monitors','return_image','save_path','copy_to_clipboard','annotate','resolution','high_res','format','request_id','project_root'],
      monitor:['monitor_index','return_image','save_path','copy_to_clipboard','annotate','resolution','high_res','format','request_id','project_root'],
      active_window:['return_image','save_path','copy_to_clipboard','annotate','resolution','high_res','format','request_id','project_root'],
      window:['hwnd','match','return_image','save_path','copy_to_clipboard','annotate','resolution','high_res','format','request_id','project_root'],
      region:['region','region_1000','hwnd','match','return_image','save_path','copy_to_clipboard','annotate','resolution','high_res','format','request_id','project_root']
    }
  }
};
function narrowExpectedParams(fullTool,schema,input,errorMessage,missingReq,summarize=summarizeSchema) {
  const fullSummary=summarize(schema,0);
  const spec=ACTION_PARAM_HINTS[fullTool];
  if (!spec || !fullSummary || typeof fullSummary!=='object') return fullSummary;
  const props=schema.properties || {};
  const discKey=spec.key;
  const rawDiscVal=input[discKey];
  const discVal=(rawDiscVal===undefined && spec.defaultValue)?spec.defaultValue:rawDiscVal;
  const validEnum=props[discKey]?.enum;
  if (typeof discVal!=='string' || !Array.isArray(validEnum) || !validEnum.includes(discVal)) return fullSummary;
  let relevant=spec.map[discVal];
  if (fullTool==='office.wait' && discVal==='start' && typeof input.kind==='string' && spec.map['start:'+input.kind]) {
    relevant=spec.map['start:'+input.kind];
  }
  if (!relevant) return fullSummary;
  const keep=new Set([discKey,...relevant,...missingReq]);
  for (const k of Object.keys(input)) {
    if (Object.hasOwn(props,k)) keep.add(k);
  }
  for (const k of Object.keys(props)) {
    if (k.length>=2 && errorMessage.includes(k)) {
      const re=new RegExp(`(?:^|[^a-zA-Z0-9_])${k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}(?:$|[^a-zA-Z0-9_])`);
      if (re.test(errorMessage)) keep.add(k);
    }
  }
  const trimmed={};
  for (const [k,v] of Object.entries(fullSummary)) {
    const base=k.endsWith('*')?k.slice(0,-1):k;
    if (!keep.has(base)) continue;
    trimmed[k]=(base===discKey && rawDiscVal!==undefined)?{type:'string',const:discVal}:v;
  }
  return trimmed;
}
const SCHEMA_FAIL_STREAK=new Map();
const MAX_SCHEMA_STREAK_ENTRIES=256;
const MINIMAL_COMPACT_EXAMPLES={
  'office.deliver':{job_id:'r1',sources:[{name:'t',path:'a.csv'}],queries:[{name:'q',sql:'SELECT 1'}]},
  'office.fill_template':{job_id:'f1',template:{path:'t.xlsx',key:'id'},source:{path:'s.csv',key:'id'}},
  'office.batch':{request_id:'b1',steps:[{tool:'inspect',args:{path:'a.csv'}}]},
  'office.query':{sources:[{name:'t',path:'a.csv'}],queries:[{name:'q',sql:'SELECT * FROM t'}]},
  'office.apply_patch':{patch:'*** Begin Patch\n*** Update File: a.py\n@@\n-a\n+b\n*** End Patch'},
  'office.plan':{action:'set',steps:[{step:'步骤1',status:'in_progress'}]},
  'office.resolve_record':{key:'单号',value:'001',source:{path:'a.xlsx'}},
  'office.checkpoint':{job_id:'t1',goal:'任务',state:'in_progress'},
  'office.code_patch':{files:[{path:'a.py',edits:[{old_text:'a',new_text:'b'}]}]}
};
function compactMinimalExample(fullTool,input,baseExample) {
  const candidate=baseExample ?? {};
  if (JSON.stringify(candidate).length<=100) return candidate;
  const preset=MINIMAL_COMPACT_EXAMPLES[fullTool];
  if (preset && JSON.stringify(preset).length<=100) return preset;
  const spec=ACTION_PARAM_HINTS[fullTool];
  if (spec) {
    const val=typeof input?.[spec.key]==='string'?input[spec.key]:(candidate[spec.key] ?? spec.defaultValue);
    if (val!==undefined) {
      const mini={[spec.key]:val};
      if (JSON.stringify(mini).length<=100) return mini;
    }
  }
  return {};
}
function resetSchemaErrorStreak(sessionKey,toolName=null) {
  if (!sessionKey) return;
  const prefix=String(sessionKey)+'::';
  if (!toolName) {
    for (const key of SCHEMA_FAIL_STREAK.keys()) {
      if (key.startsWith(prefix)) SCHEMA_FAIL_STREAK.delete(key);
    }
    return;
  }
  const entry=lookupToolEntry(toolName);
  const full=entry?entry.full:String(toolName);
  SCHEMA_FAIL_STREAK.delete(prefix+full);
}
function recordSchemaErrorStreak(sessionKey,fullTool) {
  const key=`${sessionKey}::${fullTool}`;
  const next=(SCHEMA_FAIL_STREAK.get(key) || 0)+1;
  SCHEMA_FAIL_STREAK.delete(key);
  SCHEMA_FAIL_STREAK.set(key,next);
  while (SCHEMA_FAIL_STREAK.size>MAX_SCHEMA_STREAK_ENTRIES) {
    const oldest=SCHEMA_FAIL_STREAK.keys().next().value;
    if (oldest===undefined) break;
    SCHEMA_FAIL_STREAK.delete(oldest);
  }
  return next;
}
const ACTION_EXAMPLES={
  'office.files':{
    list:{action:'list',path:'.',limit:20},
    find:{action:'find',path:'.',pattern:'*.py',limit:20},
    bulk_summary:{action:'bulk_summary',directory:'.',max_files:50},
    read_text:{action:'read_text',path:'a.py',start_line:1,end_line:80},
    read_ranges:{action:'read_ranges',items:[{path:'a.py',start_line:1,end_line:40}]},
    write_text:{action:'write_text',path:'a.txt',content:'hello',overwrite:true},
    read_bytes:{action:'read_bytes',path:'a.bin',offset:0,limit:1024},
    write_bytes:{action:'write_bytes',path:'a.bin',content_base64:'AA==',overwrite:true},
    mkdir:{action:'mkdir',path:'out/sub'},
    grep:{action:'grep',directory:'.',pattern:'keyword'},
    symbols:{action:'symbols',path:'a.py',limit:50},
    copy:{action:'copy',source:'a.txt',destination:'b.txt',request_id:'cp-1'},
    move:{action:'move',source:'a.txt',destination:'b.txt',request_id:'mv-1'},
    rename:{action:'rename',path:'a.txt',new_name:'b.txt',request_id:'rn-1'},
    trash:{action:'trash',path:'old.txt',request_id:'tr-1'},
    archive_list:{action:'archive_list',path:'a.zip',limit:50},
    extract:{action:'extract',source:'a.zip',destination:'out',request_id:'ex-1'},
    compress:{action:'compress',sources:['a.txt'],destination:'a.zip',request_id:'zip-1'}
  },
  'office.code_context':{
    overview:{mode:'overview',directory:'.'},
    read:{mode:'read',path:'a.py',start_line:1,end_line:80},
    tree:{mode:'tree',directory:'.',depth:3,limit:100},
    diff:{mode:'diff',directory:'.',stat:true},
    symbols:{mode:'symbols',path:'a.py',limit:50},
    outline_dir:{mode:'outline_dir',directory:'.',depth:2,max_files:20},
    references:{mode:'references',symbol:'myFunc',directory:'.',limit:50},
    checkpoints:{mode:'checkpoints',directory:'.',limit:20},
    undo:{mode:'undo',directory:'.',checkpoint_id:'latest'},
    git:{mode:'git',git_action:'status',directory:'.'},
    status:{mode:'status',directory:'.'},
    log:{mode:'log',directory:'.',limit:10},
    show:{mode:'show',directory:'.',ref:'HEAD',stat:true},
    blame:{mode:'blame',path:'a.py',start_line:1,end_line:40},
    branch:{mode:'branch',subaction:'list',directory:'.'},
    stash:{mode:'stash',subaction:'list',directory:'.'},
    worktree:{mode:'worktree',subaction:'list',directory:'.'}
  },
  'office.git':{
    status:{action:'status',directory:'.'},
    diff:{action:'diff',directory:'.',stat:true},
    log:{action:'log',directory:'.',oneline:true,limit:10},
    branch:{action:'branch',subaction:'list',directory:'.'},
    show:{action:'show',ref:'HEAD',stat:true},
    blame:{action:'blame',path:'a.py',start_line:1,end_line:40},
    stash:{action:'stash',subaction:'list',directory:'.'},
    worktree:{action:'worktree',subaction:'list',directory:'.'},
    add:{action:'add',paths:['a.py']},
    commit:{action:'commit',message:'update'},
    reset:{action:'reset',ref:'HEAD~1',soft:true},
    clean:{action:'clean',dry_run:true},
    push:{action:'push',remote:'origin'}
  },
  'office.apply_patch':{
    apply:{action:'apply',patch:'*** Begin Patch\n*** Update File: a.py\n@@\n-a\n+b\n*** End Patch'},
    undo:{action:'undo',checkpoint_id:'latest'},
    checkpoints:{action:'checkpoints',cwd:'.'}
  },
  'office.exec_pty':{
    run:{action:'run',command:'echo ok',cwd:'.'},
    start:{action:'start',command:'npm run dev',cwd:'.',detached:true},
    status:{action:'status',session_id:'pty_1'},
    logs:{action:'logs',session_id:'pty_1',offset:0,limit:4000},
    list:{action:'list'},
    stop:{action:'stop',session_id:'pty_1'},
    resize:{action:'resize',session_id:'pty_1',cols:120,rows:32}
  },
  'office.code_check':{
    start:{action:'start',target:'pytest',directory:'.'},
    status:{action:'status',run_id:'chk_1'},
    cancel:{action:'cancel',run_id:'chk_1'}
  },
  'office.plan':{
    set:{action:'set',steps:[{step:'步骤1',status:'in_progress'}]},
    get:{action:'get'},
    clear:{action:'clear'}
  },
  'office.swarm':{
    create:{action:'create',title:'模块化重构任务'},
    spawn:{action:'spawn',swarm_id:'sw_1',name:'worker-api',role:'worker',workspace:'lease',owned_paths:['src/api/**'],brief:'实现接口层'},
    status:{action:'status',swarm_id:'sw_1'},
    post:{action:'post',swarm_id:'sw_1',kind:'result',mentions:['coordinator'],text:'@coordinator 接口层完成'},
    read:{action:'read',swarm_id:'sw_1',since:0,limit:20},
    wait:{action:'wait',swarm_id:'sw_1',since:3,mentions_only:true,max_wait_ms:300000},
    post_and_wait:{action:'post_and_wait',swarm_id:'sw_1',kind:'done',mentions:['coordinator'],text:'@coordinator [done] 已完成',since:5,mentions_only:true},
    claim_files:{action:'claim_files',swarm_id:'sw_1',name:'worker-api',owned_paths:['src/api/**']},
    merge:{action:'merge',swarm_id:'sw_1',name:'worker-api',merge_strategy:'ff-only'},
    kill:{action:'kill',swarm_id:'sw_1',name:'worker-api'},
    respawn:{action:'respawn',swarm_id:'sw_1',name:'worker-api'},
    soft_stop:{action:'soft_stop',swarm_id:'sw_1',name:'worker-api'}
  },
  'office.batch':{
    run:{action:'run',request_id:'b1',steps:[{tool:'inspect',args:{path:'a.csv'}}]},
    status:{action:'status',request_id:'b1'},
    cancel:{action:'cancel',request_id:'b1'}
  },
  'office.project_context':{
    browse:{action:'browse',directory:'.'},
    search:{action:'search',directory:'.',search:'keyword'},
    save_skill:{action:'save_skill',slug:'my-skill',content:'# Skill'},
    delete_skill:{action:'delete_skill',slug:'my-skill'},
    search_capsules:{action:'search_capsules',query:'keyword',limit:10},
    task_threads:{action:'task_threads',query:'keyword',limit:10}
  },
  'windows.Clipboard':{
    read:{action:'read'},
    write:{action:'write',text:'hello',request_id:'cb-1'},
    restore:{action:'restore',request_id:'cb-2'}
  },
  'windows.Screen':{
    full:{scope:'full',return_image:true},
    monitor:{scope:'monitor',monitor_index:0,return_image:true},
    active_window:{scope:'active_window',return_image:true},
    window:{scope:'window',hwnd:123,return_image:true},
    region:{scope:'region',region_1000:[0,0,500,500],return_image:true}
  }
};
function buildActionExample(fullTool,input={}) {
  const spec=ACTION_PARAM_HINTS[fullTool];
  if (spec) {
    const rawVal=input?.[spec.key];
    const discVal=(typeof rawVal==='string' && rawVal.trim()) ? rawVal.trim() : spec.defaultValue;
    if (discVal) {
      if (fullTool==='office.files' && (discVal==='list' || discVal==='find')) {
        return {
          action:discVal,
          path:input?.project_root ? '.' : 'desktop:',
          ...(discVal==='find' ? {pattern:'*.py'} : {}),
          limit:20
        };
      }
      const preset=ACTION_EXAMPLES[fullTool]?.[discVal];
      if (preset) return {...preset};
      const baseExample=TOOL_EXAMPLES[fullTool];
      if (baseExample && baseExample[spec.key]===discVal && (!input?.kind || baseExample.kind===input.kind)) {
        return {...baseExample};
      }
      const hintKeys=fullTool==='office.wait' && discVal==='start' && typeof input?.kind==='string' && spec.map?.['start:'+input.kind]
        ? spec.map['start:'+input.kind]
        : spec.map?.[discVal];
      if (Array.isArray(hintKeys)) {
        const out={[spec.key]:discVal};
        if (fullTool==='office.wait' && discVal==='start' && typeof input?.kind==='string' && input.kind.trim()) {
          out.kind=input.kind.trim();
        }
        return out;
      }
    }
  }
  return TOOL_EXAMPLES[fullTool] ?? {};
}
function schemaHintFor(toolName,args,errorMessage,payload=null,options=null) {
  if (!errorMessage || typeof errorMessage!=='string') return null;
  if (payload && (NON_SCHEMA_PHASES.has(payload.phase) || payload.review_id || payload.approval_id)) return null;
  if (NON_SCHEMA_ERROR_RE.test(errorMessage)) return null;
  const entry=lookupToolEntry(toolName);
  if (!entry) return null;
  const schema=entry.def.inputSchema || {};
  const props=schema.properties || {};
  const input=args && typeof args==='object' && !Array.isArray(args)?args:{};
  const missingReq=(schema.required || []).filter(k=>!Object.hasOwn(input,k) && !(k==='job_id' && entry.def.name==='deliver') && !(k==='run_id' && ['code_exec','python_script'].includes(entry.def.name)));
  const knownAliases=new Set(['code','output_dir','result_view',...DELIVER_RUNTIME_ALIASES]);
  const unknownKeys=Object.keys(input).filter(k=>!k.startsWith('_') && !knownAliases.has(k) && !Object.hasOwn(props,k));
  const looksSchema=payload?.kind==='KeyError' || payload?.kind==='TypeError' || missingReq.length>0 || unknownKeys.length>0 || SCHEMA_ERROR_RE.test(errorMessage);
  if (!looksSchema) return null;
  let example=buildActionExample(entry.full,input);
  const tiered=options!==null && options!==undefined;
  let includeExpectedParams=true;
  if (tiered) {
    const sessionKey=typeof options==='string'
      ? options
      : (options.sessionKey || options.session?.chat_session_id || options.session?.run_id || 'default');
    const attempt=recordSchemaErrorStreak(sessionKey,entry.full);
    includeExpectedParams=attempt>=2;
    example=compactMinimalExample(entry.full,input,example);
  }
  return {
    ...(missingReq.length?{missing_required:missingReq}:{}),
    ...(unknownKeys.length?{unknown_params:unknownKeys}:{}),
    ...(includeExpectedParams?{expected_params:narrowExpectedParams(entry.full,schema,input,errorMessage,missingReq)}:{}),
    example,
    help_hint:helpHintFor(entry.full,input)
  };
}
function helpHintFor(fullTool,input={}) {
  const spec=ACTION_PARAM_HINTS[fullTool];
  const value=spec?input?.[spec.key]:undefined;
  const kindVal=(fullTool==='office.wait' && typeof input?.kind==='string' && spec?.map?.['start:'+input.kind])?input.kind:undefined;
  const args={tool:fullTool,...(typeof value==='string' && spec.map[value]?{[spec.key]:value}:{}),...(kindVal?{kind:kindVal}:{})};
  return `可调用 office.tool_help(${JSON.stringify(args)}) 查看${args[spec?.key] || kindVal?'该动作':'完整'}参数`;
}

const worker = fileURLToPath(new URL('./worker.py', import.meta.url));
let pools=null;
let lazyWarmTimer=null;

export function resolveOfficePython() {
  const configured=(process.env.GEMINI_OFFICE_PYTHON || '').trim();
  if (configured) return configured;
  if (existsSync(managedPython)) return managedPython;
  const localAppData=process.env.LOCALAPPDATA;
  if (localAppData) {
    const installed=join(localAppData,'GeminiOffice','office-python','Scripts','python.exe');
    if (existsSync(installed)) return installed;
  }
  return managedPython;
}

function scheduleLazyWarm(activePools,delayMs=150) {
  if (process.env.GEMINI_OFFICE_DISABLE_PREWARM==='1') return;
  if (lazyWarmTimer) clearTimeout(lazyWarmTimer);
  lazyWarmTimer=setTimeout(()=>{
    lazyWarmTimer=null;
    if (pools!==activePools) return;
    try { activePools.reader.warm(2); } catch {}
    try { activePools.writer.warm(1); } catch {}
  },Math.max(0,delayMs));
  lazyWarmTimer.unref?.();
}

export function warmOfficePools(options={}) {
  const activePools=ensurePools({autoWarm:false});
  if (process.env.GEMINI_OFFICE_DISABLE_PREWARM==='1' && options?.force!==true) return activePools;
  if (options?.immediate===true) {
    activePools.reader.warm(2);
    activePools.writer.warm(1);
    return activePools;
  }
  activePools.reader.warm(1);
  scheduleLazyWarm(activePools,Number.isFinite(options?.delayMs)?options.delayMs:150);
  return activePools;
}

export const HEAVY_WRITER_MAX_WALL_TIMEOUT_MS = 595_000;
export const FAST_WRITER_MAX_WALL_TIMEOUT_MS = 115_000;
export const READER_NO_OCR_ENV = Object.freeze({
  GEMINI_OFFICE_ALLOW_OCR: '0',
  GEMINI_WINDOW_OCR_ALLOWED: '0',
  GEMINI_WINDOW_WORKER_ROLE: 'no-ocr',
});
export const VERIFY_OCR_ENV = Object.freeze({
  GEMINI_OFFICE_ALLOW_OCR: '1',
  GEMINI_WINDOW_OCR_ALLOWED: '1',
  GEMINI_WINDOW_WORKER_ROLE: 'vision-ocr',
});

export function verifyNeedsOcr(args) {
  if (!args || typeof args !== 'object') return false;
  if (args.use_ocr === true) return true;
  return Array.isArray(args.checks) && args.checks.some(c => c && typeof c === 'object' && c.use_ocr === true);
}

const FAST_FILE_WRITES=new Set(['write_text','write_bytes','rename','trash','mkdir']);
const FAST_JOB_WRITES=new Set(['apply_patch','code_patch']);

const livePtySessions=new Map(); // Map<ownerKey, Map<sessionId, {lastSeen, shard}>>
const replKernelPids=new Map(); // PID -> Windows creation FILETIME and time of the worker receipt
const pendingStatefulReplCalls=new Set();
function resolvePtyOwnerKey(args={},session=null) {
  const action=args?.action;
  const runIsTargetAlias=['status','logs','stop','resize'].includes(action)
    && !args?.session_id && !args?.process_id && !args?._run_id && !session?.run_id;
  const runCandidates=runIsTargetAlias
    ? [session?.run_id,args?._run_id]
    : [session?.run_id,args?._run_id,args?.run_id,args?.runId];
  const runId=runCandidates.find(v=>typeof v==='string' && v.trim());
  if (runId) return `run:${runId.trim().slice(0,128)}`;
  const chatCandidates=[session?.chat_session_id,args?._chat_session_id,args?.chat_session_id,args?.chatSessionId];
  const chatId=chatCandidates.find(v=>typeof v==='string' && v.trim() && v.trim()!=='default');
  if (chatId) return `chat:${chatId.trim().slice(0,128)}`;
  return 'default';
}
function removeLivePtySessionById(sid) {
  if (!sid) return;
  for (const [ownerKey,bucket] of livePtySessions) {
    if (bucket.delete(sid) && bucket.size===0) {
      livePtySessions.delete(ownerKey);
    }
  }
}
function clearLivePtyShard(shard) {
  for (const [owner,bucket] of livePtySessions) {
    for (const [sid,entry] of bucket) if (entry.shard===shard) bucket.delete(sid);
    if (!bucket.size) livePtySessions.delete(owner);
  }
}
function recordLivePtySession(ownerKey,sid,entry) {
  if (!sid) return;
  for (const [otherOwner,bucket] of livePtySessions) {
    if (otherOwner!==ownerKey && bucket.delete(sid) && bucket.size===0) {
      livePtySessions.delete(otherOwner);
    }
  }
  let bucket=livePtySessions.get(ownerKey);
  if (!bucket) {
    bucket=new Map();
    livePtySessions.set(ownerKey,bucket);
  }
  bucket.set(sid,entry);
}
export function trackPtySessionOutcome(name,args,res,session=null,ptyWorker=null) {
  if (!res || typeof res!=='object') return;
  const now=Date.now();
  const entryFor=(sid,detached)=>({lastSeen:now,shard:detached ? undefined : ptyWorker?.shardForSession?.(sid)});
  const ownerKey=resolvePtyOwnerKey(args,session);
  if (name==='exec_pty' && args?.action==='list') {
    if (res.ok===false) return;
    const rows=Array.isArray(res.sessions) ? res.sessions : (Array.isArray(res.processes) ? res.processes : null);
    if (!rows) return;
    const nextBucket=new Map();
    for (const s of rows) {
      const sid=s?.session_id || s?.process_id;
      if (!sid) continue;
      const active=(s.running!==false || s.session_alive===true) && s.finished!==true && s.closed!==true && s.session_alive!==false;
      if (active) {
        for (const [otherOwner,otherBucket] of livePtySessions) {
          if (otherOwner!==ownerKey && otherBucket.delete(sid) && otherBucket.size===0) {
            livePtySessions.delete(otherOwner);
          }
        }
        nextBucket.set(sid,entryFor(sid,s.detached));
      } else {
        removeLivePtySessionById(sid);
      }
    }
    if (nextBucket.size>0) livePtySessions.set(ownerKey,nextBucket);
    else livePtySessions.delete(ownerKey);
    return;
  }
  const sid=res.session_id || res.process_id || args?.session_id || args?.process_id;
  if (!sid) return;
  const stopped=(name==='exec_pty' && args?.action==='stop') || (name==='write_stdin' && args?.close===true)
    || (res.running===false && res.session_alive!==true) || res.finished===true || res.closed===true || res.phase==='exited' || res.phase==='stopped';
  if (stopped || (res.active_pty_count===0 && !res.detached)) {
    removeLivePtySessionById(sid);
  } else if (res.ok!==false && (res.running===true || res.session_alive===true || res.phase==='running' || res.detached===true || (name==='exec_pty' && ['run','start'].includes(args?.action || 'run') && res.exit_code==null))) {
    recordLivePtySession(ownerKey,sid,entryFor(sid,res.detached));
  }
}
export function isStatefulPythonScript(args={}) {
  if (!args || typeof args!=='object') return false;
  const act=String(args.action || '').toLowerCase();
  const mode=String(args.mode || '').toLowerCase();
  return args.stateful===true || args.reset===true || args.inspect_vars===true
    || (typeof args.session_key==='string' && args.session_key.trim().length>0)
    || act==='repl' || mode==='stateful';
}
export function computeDynamicWorkerTimeoutMs(args={}) {
  if (args?.timeout_seconds===undefined) {
    const defaultSec=120;
    return Math.max(DEFAULT_WORKER_TIMEOUT_MS,defaultSec*1000+15_000);
  }
  const sec=Number(args?.timeout_seconds);
  if (!Number.isFinite(sec) || sec<=0) return undefined;
  const clampedSec=Math.max(1,Math.min(3600,sec));
  return Math.max(DEFAULT_WORKER_TIMEOUT_MS,Math.round(clampedSec*1000)+10_000);
}
export function hasActiveStatefulWork() {
  const cutoff=Date.now()-15*60_000;
  for (const [owner,bucket] of livePtySessions) {
    for (const [sid,entry] of bucket) {
      if (entry.lastSeen<cutoff) bucket.delete(sid);
    }
    if (!bucket.size) livePtySessions.delete(owner);
  }
  if (!pools?.replWorker?.hasLiveWorker?.()) replKernelPids.clear();
  const windowsProbes=[];
  for (const [pid,identity] of replKernelPids) {
    let denied=false;
    try { process.kill(pid,0); }
    catch (error) {
      if (error.code==='ESRCH') replKernelPids.delete(pid);
      if (error.code!=='EPERM') continue;
      denied=true;
    }
    if (process.platform==='win32') windowsProbes.push([pid,identity.created,identity.seenMs,denied]);
  }
  if (windowsProbes.length) {
    // One bounded query per executor idle check, including PIDs reused by accessible processes.
    const launch=resolveDirectPython(resolveOfficePython());
    try {
      const output=execFileSync(launch.executable,['-I','-B',worker,'--probe-repl-kernels'],{
        input:JSON.stringify(windowsProbes),encoding:'utf8',stdio:'pipe',windowsHide:true,timeout:2000,env:launch.env
      });
      const stale=JSON.parse(output);
      if (Array.isArray(stale)) for (const pid of stale) replKernelPids.delete(pid);
    } catch { /* Indeterminate identity. Retry on the next idle check. */ }
  }
  return livePtySessions.size>0 || Boolean(pools?.ptyWorker?.hasActiveSessions?.())
    || pendingStatefulReplCalls.size>0 || replKernelPids.size>0;
}

export function closeWorkers() {
  if (lazyWarmTimer) {
    clearTimeout(lazyWarmTimer);
    lazyWarmTimer=null;
  }
  livePtySessions.clear();
  replKernelPids.clear();
  pendingStatefulReplCalls.clear();
  if (!pools) return Promise.resolve();
  const p=pools;pools=null;
  return Promise.all([
    p.reader.close(),
    p.imageReaders.close(),
    p.ocrReader.close(),
    p.writer.close(),
    p.fastWriter?.close(),
    p.launchWriter?.close(),
    p.checks.close(),
    p.checkControl?.close(),
    p.replWorker?.close(),
    p.ptyWorker.close()
  ]).then(()=>{});
}

export async function cancelSessionOps(target={},cancelOpts={}) {
  if (!pools) return {ok:true,cancelled:false,reason:'pools_inactive'};
  const runId=target.runId || target.run_id;
  const sessionKeys=[...new Set([target.chat_session_id,...(Array.isArray(target.sessionKeys)?target.sessionKeys:[])]
    .filter(key=>typeof key==='string' && key && key!=='default'))];
  // A chat can host successive runs. Never widen an identified run to a chat-wide cancellation.
  const owners=runId?[{run_id:runId,sessionKeys}]:sessionKeys.map(key=>({chat_session_id:key}));
  if (!owners.length) return {ok:false,cancelled:false,reason:'missing_cancel_target'};
  const opts={reason:Object.assign(Error('当前任务已单窗软停'),{code:'RUN_SOFT_STOPPED'}),timeoutMs:1000,...cancelOpts};
  const results={};
  const names=['replWorker','ptyWorker','checks','checkControl','reader','imageReaders','ocrReader','writer','fastWriter','launchWriter'];
  await Promise.all(names.map(async name=>{
    const pool=pools?.[name];
    if (!pool?.cancelSessionOp) return;
    const key=name==='replWorker'?'repl':name==='ptyWorker'?'pty':name;
    try {
      const replies=await Promise.all(owners.map(owner=>pool.cancelSessionOp(owner,opts)));
      if(name==='ptyWorker')for(const r of replies)for(const sid of r.stopped_sessions || [])removeLivePtySessionById(sid);
      results[key]=replies.length===1?replies[0]:{ok:replies.every(r=>r.ok!==false),cancelled:replies.some(r=>r.cancelled),replies};
    } catch(error) {results[key]={ok:false,error:String(error?.message || error)};}
  }));
  return {ok:Object.values(results).every(r=>r?.ok!==false),cancelled:Object.values(results).some(r=>r?.cancelled),results};
}

function ensurePools({autoWarm=true}={}) {
  if (pools) return pools;
  const python=resolveOfficePython();
  if (!python) throw new Error('GEMINI_OFFICE_PYTHON is required.');
  pools={
    python,
    reader:createReadPool(python,worker,'--reader',12,{env:READER_NO_OCR_ENV}),
    imageReaders:createReadPool(python,worker,'--image-worker',2,{env:READER_NO_OCR_ENV}),
    ocrReader:createReadPool(python,worker,'--ocr-worker',2),
    writer:createReadPool(python,worker,'--writer',4,{maxWallTimeoutMs:HEAVY_WRITER_MAX_WALL_TIMEOUT_MS,abortGraceMs:45_000}),
    fastWriter:createReadPool(python,worker,'--writer',4,{maxWallTimeoutMs:FAST_WRITER_MAX_WALL_TIMEOUT_MS,abortGraceMs:15_000}),
    launchWriter:createReadPool(python,worker,'--writer',2,{maxWallTimeoutMs:FAST_WRITER_MAX_WALL_TIMEOUT_MS,abortGraceMs:15_000}),
    checks:createReadPool(python,worker,'--check-worker',4,{allowHeartbeat:true,supportsCancelSessionOp:true,maxWallTimeoutMs:3_600_000}),
    checkControl:createReadPool(python,worker,'--check-worker',2,{allowHeartbeat:true,supportsCancelSessionOp:true,maxWallTimeoutMs:60_000}),
    replWorker:createReadPool(python,worker,'--check-worker',8,{allowHeartbeat:true,sessionAffinity:true,supportsCancelSessionOp:true,maxWallTimeoutMs:3_600_000,idleTimeoutMs:25*60_000,maxRssBytes:1500*1024*1024}),
    ptyWorker:createPtyWorkerPool(python,worker,{shards:4,onShardEmpty:clearLivePtyShard})
  };
  if (autoWarm) scheduleLazyWarm(pools,150);
  return pools;
}

export function invoke(name,args,signal,opts={}) {
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('本机任务已取消'));
  const pythonExec=opts.python || pools?.python || resolveOfficePython();
  if (!pythonExec) return Promise.reject(new Error('GEMINI_OFFICE_PYTHON is required.'));
  const workerScript=opts.worker || worker;
  const timeoutMs=Number.isFinite(opts.timeoutMs) && opts.timeoutMs>0
    ? Math.min(MAX_WORKER_TIMEOUT_MS,Math.round(opts.timeoutMs))
    : DEFAULT_WORKER_TIMEOUT_MS;
  return new Promise((resolveInvoke,reject) => {
    const launch=resolveDirectPython(pythonExec,opts.env?{...process.env,...opts.env}:process.env);
    const child=spawn(launch.executable,['-I','-X','utf8',workerScript,name],{windowsHide:true,stdio:['pipe','pipe','pipe'],env:launch.env});
    const parts=[];
    const errors=[];
    let length=0,settled=false,overflow=false,timedOut=false,aborted=false;
    const finish=(err,value)=>{
      if (settled) return;
      settled=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',onAbort);
      if (err) reject(err); else resolveInvoke(value);
    };
    const onAbort=()=>{
      if (aborted || settled) return;
      aborted=true;
      void killProcessTree(child).finally(()=>{
        finish(signal.reason || Object.assign(new Error('本机任务已取消'),{code:'ABORT_ERR'}));
      });
    };
    const timer=setTimeout(()=>{
      timedOut=true;
      void killProcessTree(child).finally(()=>{
        finish(Object.assign(new Error('本机办公操作超时'),{code:'ETIMEDOUT'}));
      });
    },timeoutMs);
    signal?.addEventListener('abort',onAbort,{once:true});
    child.on('error',err=>finish(err));
    child.stdout.on('data',chunk=>{
      length+=chunk.length;
      if (length>4*1024*1024) {
        if (!overflow) {
          overflow=true;
          void killProcessTree(child);
        }
      } else {
        parts.push(chunk);
      }
    });
    child.stderr.on('data',chunk=>{if(errors.length<5) errors.push(chunk);});
    child.stdin.on('error',()=>{});
    child.on('close',(code,exitSignal)=>{
      if (settled || aborted || timedOut) return;
      if (overflow) {
        finish(Object.assign(new Error('本机结果超出回执上限'),{code:'EOVERFLOW'}));
        return;
      }
      if(code!==0 || exitSignal) {
        const reason=exitSignal || Buffer.concat(errors).toString('utf8').slice(-400) || 'exit '+code;
        const hint=name==='browser_workflow'?'请用原单号或原批次核对执行记录。':'先用 office.status 核对同一 job_id。';
        finish(new Error('本机任务未返回回执。'+hint+reason));
        return;
      }
      try { finish(null,JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { finish(new Error('本机结果格式异常，请先检查任务状态。')); }
    });
    child.stdin.end(JSON.stringify(args));
  });
}

const inspectManyPageCache=new Map();

function inspectManyCacheKey(args,sha) {
  const clean={};
  for (const k of Object.keys(args || {}).sort()) {
    if (k==='result_page' || k==='_batch_preview') continue;
    clean[k]=args[k];
  }
  return createHash('sha256').update(JSON.stringify([clean,sha])).digest('hex');
}

function sliceInspectManyPage(raw,sha,okFlag,page={}) {
  if (!page || typeof page!=='object' || Array.isArray(page)) throw new Error('result_page 需要 offset、limit 和可选 sha256');
  const offset=page.offset ?? 0, limit=page.limit ?? 24000;
  if (!Number.isInteger(offset) || offset<0 || offset>raw.length || !Number.isInteger(limit) || limit<1 || limit>30000)
    throw new Error('回执分页位置或长度无效');
  if ((offset || Object.hasOwn(page,'sha256')) && page.sha256!==sha)
    throw new Error('回执内容已变化，请从第一页重新读取');
  const end=Math.min(offset+limit,raw.length);
  return {ok:okFlag,paged:true,format:'json',sha256:sha,offset,next_offset:end<raw.length?end:null,
    total_characters:raw.length,text:raw.slice(offset,end),
    hint:'继续使用相同读取参数，在 result_page 传下一 offset 和本页 sha256。'};
}

export const INSPECT_MANY_MAX_ITEMS=32;
const WORKER_INSPECT_MANY_MAX=6;
const INSPECT_MANY_FANOUT_CONCURRENCY=8;
const OCR_COMPAT_PATH_RE=/\.(?:pdf|png|jpe?g|webp|bmp|tiff?|gif)$/i;

export function resolveSessionQueueKey(session=null,args=null) {
  const cs=typeof session?.chat_session_id==='string' ? session.chat_session_id.trim() : '';
  if (cs && cs!=='default') return cs;
  const sr=typeof session?.run_id==='string' ? session.run_id.trim() : '';
  if (sr) return `run:${sr}`;
  if (cs) return cs;
  const acs=typeof args?.chat_session_id==='string' ? args.chat_session_id.trim() : '';
  if (acs && acs!=='default') return acs;
  const ar=typeof args?.run_id==='string' ? args.run_id.trim() : '';
  if (ar) return `run:${ar}`;
  return acs || '';
}

async function fanOutInspectMany(args,reader,signal,readOptions,{preserveOcr=false}={}) {
  const hasPaths=Object.hasOwn(args,'paths'), hasRequests=Object.hasOwn(args,'requests');
  if (hasPaths===hasRequests) return null;
  let requests;
  if (hasPaths) {
    if (Array.isArray(args.paths) && args.paths.length>INSPECT_MANY_MAX_ITEMS) {
      throw new Error(`可一次预览 1–${INSPECT_MANY_MAX_ITEMS} 个文件或目录`);
    }
    if (!Array.isArray(args.paths) || args.paths.length<2 ||
        !args.paths.every(p=>typeof p==='string' && p.trim())) return null;
    requests=args.paths.map(p=>({path:p}));
  } else {
    if (Array.isArray(args.requests) && args.requests.length>INSPECT_MANY_MAX_ITEMS) {
      throw new Error(`可一次预览 1–${INSPECT_MANY_MAX_ITEMS} 个文件或目录`);
    }
    if (!Array.isArray(args.requests) || args.requests.length<2 ||
        !args.requests.every(r=>r && typeof r==='object' && typeof r.path==='string' && r.path.trim())) return null;
    requests=args.requests;
  }
  // Group identical paths together so multi-sheet reads of the same workbook still share workbook cache.
  const groups=new Map();
  for (let i=0;i<requests.length;i++) {
    const key=requests[i].path.trim().toLowerCase();
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push({index:i,item:requests[i]});
  }
  if (groups.size<2 && requests.length<=WORKER_INSPECT_MANY_MAX) return null;
  const common={};
  const commonKeys=preserveOcr?['find_text','find_id','limit','mode','columns_limit','cell_chars','ocr']:['find_text','find_id','limit','mode','columns_limit','cell_chars'];
  for (const key of commonKeys) {
    if (Object.hasOwn(args,key)) common[key]=args[key];
  }
  const base=args.project_root?{project_root:args.project_root}:{};
  const groupList=[...groups.values()];
  const groupOutputs=new Array(groupList.length);
  let nextGroup=0;
  async function runGroupWorker() {
    while (nextGroup<groupList.length) {
      const gi=nextGroup++;
      const group=groupList[gi];
      if (group.length===1) {
        const {index,item}=group[0];
        const itemArgs={...base,...common,...item};
        if (preserveOcr && common.ocr===true && !Object.hasOwn(item,'ocr') && !OCR_COMPAT_PATH_RE.test(item.path)) {
          delete itemArgs.ocr;
        }
        try {
          const res=await reader.call('inspect',itemArgs,signal,readOptions);
          if (res && typeof res==='object' && res.ok!==false) {
            groupOutputs[gi]=[{index,ok:true,...res}];
          } else {
            groupOutputs[gi]=[{index,path:item.path,ok:false,error:String(res?.error || '读取失败').slice(0,700)}];
          }
        } catch(error) {
          if (signal?.aborted) throw error;
          groupOutputs[gi]=[{index,path:item.path,ok:false,error:String(error?.message || error).slice(0,700)}];
        }
        continue;
      }
      const chunkRows=[];
      for (let off=0;off<group.length;off+=WORKER_INSPECT_MANY_MAX) {
        const slice=group.slice(off,off+WORKER_INSPECT_MANY_MAX);
        const subArgs={...base,...common,requests:slice.map(g=>g.item)};
        try {
          const subRes=await reader.call('inspect_many',subArgs,signal,readOptions);
          if (Array.isArray(subRes?.results) && subRes.results.length===slice.length) {
            chunkRows.push(...subRes.results.map((row,k)=>({...row,index:slice[k].index})));
          } else {
            chunkRows.push(...slice.map(({index,item})=>({index,path:item.path,ok:false,error:String(subRes?.error || '批量读取失败').slice(0,700)})));
          }
        } catch(error) {
          if (signal?.aborted) throw error;
          chunkRows.push(...slice.map(({index,item})=>({index,path:item.path,ok:false,error:String(error?.message || error).slice(0,700)})));
        }
      }
      groupOutputs[gi]=chunkRows;
    }
  }
  await Promise.all(Array.from({length:Math.min(INSPECT_MANY_FANOUT_CONCURRENCY,groupList.length)},runGroupWorker));
  const results=groupOutputs.flat().sort((a,b)=>a.index-b.index);
  const combined={ok:results.every(row=>row.ok),results};
  const inlineLimit=args._batch_preview?64*1024:190_000;
  const raw=JSON.stringify(combined);
  if (!args.result_page && Buffer.byteLength(raw,'utf8')<=inlineLimit) return combined;
  const sha=createHash('sha256').update(raw,'utf8').digest('hex');
  const paged=sliceInspectManyPage(raw,sha,combined.ok,args.result_page || {});
  if (paged.next_offset!==null) {
    const key=inspectManyCacheKey(args,sha);
    const now=Date.now();
    inspectManyPageCache.set(key,{raw,sha,ok:combined.ok,expiresAt:now+300_000});
    for (const [k,v] of inspectManyPageCache) if (now>v.expiresAt || inspectManyPageCache.size>8) inspectManyPageCache.delete(k);
  }
  return paged;
}

function sanitizeKnownEtags(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  const out={};
  let count=0;
  for (const [k,v] of Object.entries(raw)) {
    if (count>=256) break;
    if (typeof k!=='string' || !k.trim() || k.length>1024 || !v || typeof v!=='object' || Array.isArray(v)) continue;
    const entry={};
    if (typeof v.etag==='string' && v.etag.trim() && v.etag.length<=256) {
      entry.etag=v.etag.trim();
    } else if (v.etag && typeof v.etag==='object' && !Array.isArray(v.etag)) {
      const sub={};
      if (typeof v.etag.etag==='string' && v.etag.etag.trim() && v.etag.etag.length<=256) sub.etag=v.etag.etag.trim();
      if (v.etag.mtime_ns!=null && Number.isFinite(Number(v.etag.mtime_ns))) sub.mtime_ns=Number(v.etag.mtime_ns);
      if (v.etag.size!=null && Number.isFinite(Number(v.etag.size))) sub.size=Number(v.etag.size);
      if (typeof v.etag.sha256==='string' && v.etag.sha256.length<=128) sub.sha256=v.etag.sha256;
      if (Object.keys(sub).length) entry.etag=sub;
    }
    if (v.mtime_ns!=null && Number.isFinite(Number(v.mtime_ns))) entry.mtime_ns=Number(v.mtime_ns);
    if (v.size!=null && Number.isFinite(Number(v.size))) entry.size=Number(v.size);
    if (typeof v.sha256==='string' && v.sha256.length<=128) entry.sha256=v.sha256;
    if (Array.isArray(v.ranges)) {
      const cleanRanges=[];
      for (const pair of v.ranges) {
        if (cleanRanges.length>=128) break;
        if (!Array.isArray(pair) || pair.length!==2) continue;
        const s=Number(pair[0]),e=Number(pair[1]);
        if (Number.isInteger(s) && Number.isInteger(e) && s>=1 && e>=s) cleanRanges.push([s,e]);
      }
      if (cleanRanges.length) entry.ranges=cleanRanges;
    }
    if (Number.isInteger(v.total_lines) && v.total_lines>=0) entry.total_lines=v.total_lines;
    if (v.full_file===true) entry.full_file=true;
    if (!entry.etag && (entry.mtime_ns==null || entry.size==null)) continue;
    out[k.trim()]=entry;
    count++;
  }
  return count>0?out:null;
}

function stripEtagSideband(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) {
    return {clean:input,knownEtags:null,forceFull:false};
  }
  const hasKnown=Object.hasOwn(input,'_known_etags');
  const hasForce=Object.hasOwn(input,'_force_full');
  if (!hasKnown && !hasForce) return {clean:input,knownEtags:null,forceFull:false};
  const {_known_etags:rawEtags,_force_full:rawForce,...rest}=input;
  return {
    clean:rest,
    knownEtags:sanitizeKnownEtags(rawEtags),
    forceFull:rawForce===true
  };
}

export async function callOffice(rawName,rawArgs,signal,deps=null,session=null) {
  // Wave 6B C-08: Extract & strip internal _known_etags sideband before route/schema/batch validation (0 MCP Schema change).
  const extractedSideband=stripEtagSideband(rawArgs);
  const effectiveKnownEtags=extractedSideband.knownEtags || sanitizeKnownEtags(session?._known_etags);
  const effectiveForceFull=extractedSideband.forceFull || session?._force_full===true;
  const routed=resolveOfficeRoute(rawName,extractedSideband.clean);
  const name=routed.name;
  const args=name==='verify'?{...routed.args,_verify_session:session?.chat_session_id||'default',
    _browser_instance:session?.browser_instance}:session?.ideView?{...routed.args,_ide_view:true}:routed.args;
  const sessionQueueKey=resolveSessionQueueKey(session,args);
  const queueOptions=sessionQueueKey ? {queueKey:sessionQueueKey,...(session?.run_id?{runId:session.run_id}:{})} : undefined;
  const hintSessionKey=session?.chat_session_id || session?.run_id || 'default';
  const attachEtagSideband=payload=>{
    if (!effectiveKnownEtags && !effectiveForceFull) return payload;
    const out=payload===args?{...payload}:payload;
    if (effectiveKnownEtags) out._known_etags=effectiveKnownEtags;
    if (effectiveForceFull) out._force_full=true;
    return out;
  };
  const runCore=async()=>{
    signal?.throwIfAborted();
    if (name==='tool_help') return toolHelp(args);
    if (!definitions.some(tool=>tool.name===name)) throw new Error('未知办公工具');
    if (name==='batch') {
      const batchSession=(effectiveKnownEtags || effectiveForceFull)
        ? {...(session || {}),...(effectiveKnownEtags?{_known_etags:effectiveKnownEtags}:{}),...(effectiveForceFull?{_force_full:true}:{})}
        : session;
      return await runBatch(args,signal,deps,batchSession);
    }
    const exec=deps?.callExecutor || callExecutor;
    if (name==='wait') {
      const action=args.action || 'start';
      if (!['start','status','cancel','list','extend'].includes(action)) throw new Error('不支持的 wait action：'+action);
      return await exec('watch_'+action,args,signal);
    }
    if (name==='swarm') {
      const action=args.action;
      if (!PUBLIC_SWARM_ACTIONS.includes(action)) {
        throw new Error('不支持的 swarm action：'+String(action ?? ''));
      }
      if (deps?.callExecutor) {
        return await deps.callExecutor('swarm_'+action,args,signal);
      }
      return {
        ok:false,
        phase:'unavailable',
        action,
        error:'office.swarm 需经原生网关（native-gateway.mjs）直通宿主机 SwarmBoard 控制面执行，当前直连 office/server 通道未挂载 SwarmBoard。',
        help_hint:helpHintFor('office.swarm',args)
      };
    }
    if (name==='subagent') {
      return {
        ok:false,
        phase:'unavailable',
        action:String(args.action || 'run'),
        error:'office.subagent 需经原生网关（native-gateway.mjs）直通宿主机 SubagentManager 执行。'
      };
    }
    if (name==='web_fetch') {
      if (args.async_wait===true && args.save_path) {
        return await exec('watch_start',{...args,action:'start',kind:'download_http'},signal);
      }
      const {args:fetchArgs,timeoutMs,capped,hasSavePath}=prepareSyncWebFetch(args);
      const syncTimeoutGuidance=()=>({
        ok:false,
        phase:'timed_out',
        error:`同步下载已超过 ${Math.round(timeoutMs/1000)} 秒上限（<=85s），请改用 async_wait: true 或 office.wait({action:"start", kind:"download_http"}) 进行后台断点续传下载。`,
        suggested_tool:'office.wait',
        suggested_args:{
          action:'start',
          kind:'download_http',
          url:args.url,
          save_path:args.save_path,
          resume:args.resume!==false
        }
      });
      // Give Python's own hard deadline 1.5s margin for >=5s downloads so slow trickles stop cleanly without killing shared --writer.
      const guardMs=hasSavePath && timeoutMs>=5000?Math.min(DEFAULT_WORKER_TIMEOUT_MS-4000,timeoutMs+1500):timeoutMs;
      const syncDeadline=AbortSignal.timeout(guardMs);
      const fetchSignal=signal?AbortSignal.any([signal,syncDeadline]):syncDeadline;
      const targetPool=hasSavePath?(deps?.writer || ensurePools().writer):(deps?.reader || ensurePools().reader);
      try {
        const res=queueOptions
          ? await targetPool.call(name,fetchArgs,fetchSignal,signal,queueOptions)
          : await targetPool.call(name,fetchArgs,fetchSignal,signal);
        if (hasSavePath && res && typeof res==='object' && res.ok===false && typeof res.error==='string' && /下载超过总超时时间|下载超时/.test(res.error)) {
          return syncTimeoutGuidance();
        }
        if (capped && res && typeof res==='object' && res.ok!==false) {
          return {...res,sync_timeout_capped_to_seconds:SYNC_WEB_FETCH_MAX_TIMEOUT_SEC};
        }
        return res;
      } catch(error) {
        if (hasSavePath && syncDeadline.aborted && !signal?.aborted) {
          return syncTimeoutGuidance();
        }
        throw error;
      }
    }
    if (name==='browser_workflow' || name==='browser') {
      return await exec(name,{...args,...(session?.browser_instance?{browser_instance:session.browser_instance}:{})},signal);
    }
    const activePools=(deps && (deps.reader || deps.writer || deps.checks || deps.replWorker))
      ? deps
      : (deps ? {...ensurePools(),...deps} : ensurePools());
    const {reader,imageReaders,ocrReader,writer,fastWriter,launchWriter:rawLaunchWriter,checks,checkControl:rawCheckControl,replWorker,ptyWorker}=activePools;
    const quickWriter=fastWriter || writer;
    const launchWriter=rawLaunchWriter || deps?.openOutputWriter || quickWriter;
    const checkControl=rawCheckControl || checks;
    const invoker=deps?.invoke || invoke;
    const readOptions=queueOptions;
    const writeCall=(pool,opName,opArgs,opts=queueOptions)=>pool.call(opName,opArgs,signal,signal,opts);
    const applyPolicyMeta=(target,rawInput,includeSession=false)=>{
      if (!session || typeof session!=='object') return target;
      const hasPolicy=Boolean(session.policy_mode || (session.policy_v2 && typeof session.policy_v2==='object'));
      const rawChat=includeSession && typeof session.chat_session_id==='string' ? session.chat_session_id.trim() : '';
      const chatSess=(rawChat && rawChat!=='default') ? rawChat.slice(0,256) : '';
      const runId=includeSession && typeof session.run_id==='string' ? session.run_id.trim().slice(0,128) : '';
      if (!hasPolicy && !chatSess && !runId) return target;
      const out=target===rawInput?{...target}:target;
      if (session.policy_mode) out._policy_mode=session.policy_mode;
      if (session.policy_v2 && typeof session.policy_v2==='object') out._policy_v2=session.policy_v2;
      if (chatSess && !out._chat_session_id) out._chat_session_id=chatSess;
      if (runId && !out._run_id) out._run_id=runId;
      if (session.backgroundDiagnostics && (name==='apply_patch' || (name==='files' && target.action==='write_text'))) out._background_diagnostics=true;
      return out;
    };
    const isTaintDowngradeActive=()=>session?.taint_downgrade!==false && session?.policy_v2?.overrides?.taint_downgrade!==false;
    if (name==='exec_pty' || name==='write_stdin') {
      const scoped={...args};
      delete scoped._run_id;
      delete scoped._chat_session_id;
      delete scoped._tainted_external;
      delete scoped._policy_mode;
      delete scoped._policy_v2;
      if (session?.run_id) scoped._run_id=session.run_id;
      if (session?.chat_session_id) scoped._chat_session_id=session.chat_session_id;
      if (isTaintDowngradeActive() && (session?.tainted_external===true || args._tainted_external===true || args.tainted_external===true)) {
        scoped._tainted_external=true;
      }
      applyPolicyMeta(scoped,args);
      const yieldMs=scoped.yield_ms;
      const ptyOptions=Number.isFinite(yieldMs) && yieldMs>0
        ? {timeoutMs:Math.max(92_000,Math.min(360_000,Math.round(yieldMs)+30_000))}
        : undefined;
      const res=await ptyWorker.call(name,scoped,signal,ptyOptions);
      trackPtySessionOutcome(name,scoped,res,session,ptyWorker);
      return res;
    }
    if (name==='read_spill') return await reader.call(name,args,signal,readOptions);
    if (name==='plan') {
      let planArgs=args;
      if (session && typeof session==='object') {
        const hasChatKey=args.chat_key!==undefined && args.chat_key!==null && !(typeof args.chat_key==='string' && !args.chat_key.trim());
        const hasRunId=args.run_id!==undefined && args.run_id!==null && !(typeof args.run_id==='string' && !args.run_id.trim());
        const rawChat=typeof session.chat_session_id==='string'?session.chat_session_id.trim():'';
        const metaChatKey=(rawChat && rawChat!=='default')?rawChat.slice(0,256):null;
        const metaRunId=typeof session.run_id==='string' && session.run_id.trim()?session.run_id.trim():null;
        if ((!hasChatKey && metaChatKey) || (!hasRunId && metaRunId)) {
          planArgs={
            ...args,
            ...(!hasChatKey && metaChatKey ? {chat_key:metaChatKey} : {}),
            ...(!hasRunId && metaRunId ? {run_id:metaRunId} : {})
          };
        }
      }
      const reading=planArgs.action==='get' || (!planArgs.action && !planArgs.steps && planArgs.memory===undefined && planArgs.working_memory===undefined);
      return reading?await reader.call(name,planArgs,signal,readOptions):await writeCall(quickWriter,name,planArgs);
    }
    if (name==='project_context') {
      const pcAct=String(args.action || args.mode || '').toLowerCase();
      if (pcAct==='search_capsules' || pcAct==='task_threads') {
        if (typeof deps?.workspaceRegistry==='function') {
          return await deps.workspaceRegistry({...args,action:pcAct});
        }
        if (typeof deps?.workspaceRegistry?.handle==='function') {
          return await deps.workspaceRegistry.handle({...args,action:pcAct});
        }
        const {createWorkspaceRegistry}=await import('../cua-v2/workspace-registry.mjs');
        const reg=createWorkspaceRegistry();
        return await reg.handle({...args,action:pcAct});
      }
      if (['save_skill','delete_skill','save_rule','delete_rule','append_memory'].includes(pcAct)) {
        return await writeCall(quickWriter,name,args);
      }
    }
    if (name==='files') {
      const reading=['list','find','bulk_summary','archive_list','read_text','read_ranges','read_bytes','grep','symbols'].includes(args.action);
      if (reading) {
        const readPayload=['read_text','read_ranges'].includes(args.action)
          ? attachEtagSideband(applyPolicyMeta(args,args))
          : applyPolicyMeta(args,args);
        return await reader.call(name,readPayload,signal,readOptions);
      }
      const targetWriter=FAST_FILE_WRITES.has(args.action)?quickWriter:writer;
      const sessionId=session?.operation_id && session.run_id && !session.legacy_file_receipt?'run:'+session.run_id:session?.chat_session_id;
      const scopedBase=args.request_id&&sessionId&&sessionId!=='default'?{...args,_action_session:sessionId}:args;
      const scoped=applyPolicyMeta(scopedBase,args,true);
      if(session?.recover_only)return await writeCall(targetWriter,name,{...scoped,_receipt_only:true});
      return await writeCall(targetWriter,name,scoped);
    }
    if (name==='code_context' && (isMutatingGitRequest(args) || ['undo','revert_file','revert_hunk'].includes(String(args.mode || '').toLowerCase()))) {
      return await writeCall(quickWriter,name,applyPolicyMeta(args,args,true));
    }
    if (name==='inspect' && (String(args.mode || '').toLowerCase()==='extract_to_file' || args.output_to_file || args.output_path)) {
      if (args.mode === 'extract_to_file' && args.ocr === true && /\.pdf$/i.test(args.path)) {
        // The extractor checks its 180 s budget between pages. Reserve 30 s to finish the last page and write the receipt.
        return await writeCall(quickWriter,name,args,{...queueOptions,timeoutMs:210_000});
      }
      return await writeCall(quickWriter,name,args);
    }
    if ((name==='inspect' && args.ocr) || (name==='inspect_many' && (args.ocr || args.requests?.some(r=>r?.ocr)))) {
      if (name==='inspect_many') {
        const rawList=Array.isArray(args.paths)?args.paths:(Array.isArray(args.requests)?args.requests:null);
        if (rawList && rawList.length>INSPECT_MANY_MAX_ITEMS) {
          throw new Error(`可一次预览 1–${INSPECT_MANY_MAX_ITEMS} 个文件或目录`);
        }
        if (rawList && rawList.length>WORKER_INSPECT_MANY_MAX) {
          const fannedOcr=await fanOutInspectMany(args,ocrReader,signal,readOptions,{preserveOcr:true});
          if (fannedOcr!==null) return fannedOcr;
        }
      }
      const render=wantsPageImage(name,args) && (!args._batch_preview || args._image_transport);
      return await ocrReader.call(name,render?{...args,_image_transport:true}:args,signal,readOptions);
    }
    if (name==='inspect_many') {
      if (args.result_page?.sha256) {
        const key=inspectManyCacheKey(args,args.result_page.sha256);
        const cached=inspectManyPageCache.get(key);
        if (cached && Date.now()<=cached.expiresAt) {
          return sliceInspectManyPage(cached.raw,cached.sha,cached.ok,args.result_page);
        }
      }
      const fanned=await fanOutInspectMany(args,reader,signal,readOptions);
      if (fanned!==null) return fanned;
    }
    if (wantsPageImage(name,args) && (!args._batch_preview || args._image_transport))
      return await imageReaders.call('inspect',{...args,_image_transport:true},signal,readOptions);
    if (['code_check','code_exec','python_script'].includes(name)) {
      const scoped={...args};
      delete scoped._parent_run_id;
      delete scoped._run_id;
      delete scoped._chat_session_id;
      delete scoped._tainted_external;
      delete scoped._policy_mode;
      delete scoped._policy_v2;
      if (session?.run_id) {
        scoped._parent_run_id=session.run_id;
        scoped._run_id=session.run_id;
      }
      if (session?.chat_session_id) scoped._chat_session_id=session.chat_session_id;
      if (isTaintDowngradeActive() && (session?.tainted_external===true || args._tainted_external===true || args.tainted_external===true)) {
        scoped._tainted_external=true;
      }
      applyPolicyMeta(scoped,args);
      const dynTimeout=computeDynamicWorkerTimeoutMs(scoped);
      if (name==='python_script' && deps?.sdkBridge?.url && deps?.sdkBridge?.token && scoped.enable_tools!==false) {
        scoped._sdk_bridge_url=deps.sdkBridge.url;
        scoped._sdk_bridge_token=deps.sdkBridge.token;
      }
      const callOpts=dynTimeout ? {timeoutMs:dynTimeout} : undefined;
      const subAction=String(scoped.action || '').trim().toLowerCase();
      if (subAction==='status' || subAction==='cancel') {
        const ctrlOpts=(callOpts || queueOptions)
          ? {...(queueOptions || {}), ...(callOpts || {})}
          : undefined;
        return ctrlOpts
          ? await checkControl.call(name,scoped,signal,signal,ctrlOpts)
          : await checkControl.call(name,scoped,signal);
      }
      if (name==='python_script' && isStatefulPythonScript(scoped)) {
        const targetRepl=replWorker || checks;
        const affinityKey=String(
          scoped.session_key
          || (session?.run_id ? `run:${session.run_id}` : '')
          || session?.chat_session_id
          || 'default'
        ).trim() || 'default';
        const replOpts={...(callOpts || {}),affinityKey,queueKey:affinityKey};
        const request=targetRepl.call(name,scoped,signal,signal,replOpts);
        if (targetRepl===pools?.replWorker && (scoped.stateful===true || scoped.action==='repl' || scoped.mode==='stateful')) {
          pendingStatefulReplCalls.add(request);
        }
        let result;
        try { result=await request; }
        finally { pendingStatefulReplCalls.delete(request); }
        if (targetRepl===pools?.replWorker && result?.stateful && Number.isInteger(result.kernel_pid) && result.kernel_pid>0) {
          const created=result._worker_kernel_created ?? null;
          delete result._worker_kernel_created;
          if (result.kernel_recycled || ['timeout','cancelled','crashed'].includes(result.status)) {
            replKernelPids.delete(result.kernel_pid);
          } else {
            replKernelPids.set(result.kernel_pid,{created,seenMs:Date.now()});
          }
        }
        return result;
      }
      const checkOpts=(callOpts || queueOptions)
        ? {...(queueOptions || {}), ...(callOpts || {})}
        : undefined;
      if (name==='python_script' && !isStatefulPythonScript(scoped)
          && typeof checks?.hasIdleSlot==='function' && !checks.hasIdleSlot()
          && typeof replWorker?.hasIdleSlot==='function' && replWorker.hasIdleSlot()) {
        const overflowOpts={...(checkOpts || {}),stateless:true,allowOverflow:true};
        return await replWorker.call(name,scoped,signal,signal,overflowOpts);
      }
      return checkOpts
        ? await checks.call(name,scoped,signal,signal,checkOpts)
        : await checks.call(name,scoped,signal);
    }
    if (name==='query' && args.output_to_file) return await writeCall(quickWriter,name,args);
    if (name==='open_output') return await writeCall(launchWriter,name,args);
    if (FAST_JOB_WRITES.has(name)) return await writeCall(quickWriter,name,applyPolicyMeta(args,args,true));
    if (jobWrites.has(name)) return await writeCall(writer,name,applyPolicyMeta(args,args,true));
    // A lost response from a submitted operation is ambiguous. It cannot use
    // the reader pool's retry through a second worker.
    if (name==='verify') {
      const ocr=verifyNeedsOcr(args);
      if (!isObservationVerify(args)) {
        try {return await invoker(name,args,signal,ocr?{env:VERIFY_OCR_ENV}:undefined);}
        catch(error) {return runSoftStopReceipt(error,signal) || {ok:false,phase:'needs_verification_after_disconnect',error:String(error.message||error)};}
      }
      if (ocr) return await invoker(name,args,signal,{env:VERIFY_OCR_ENV});
    }
    if (pureReads.has(name) && !(name==='verify' && Number(args.wait_seconds)>0)) {
      const mode=name==='code_context' && String(args.mode).toLowerCase();
      const readArgs=mode==='checkpoints' ? applyPolicyMeta(args,args,true)
        : mode==='read' ? attachEtagSideband(args) : args;
      try {return await reader.call(name,readArgs,signal,readOptions);}
      catch (error) {
        if (signal?.aborted || ['RUN_SOFT_STOPPED','ETIMEDOUT','ECLOSED','EOVERFLOW'].includes(error.code)) throw error;
        return await invoker(name,readArgs,signal);
      }
    }
    return await invoker(name,args,signal);
  };
  try {
    const res=await runCore();
    if (res && typeof res==='object' && res.ok!==false) resetSchemaErrorStreak(hintSessionKey,name);
    return res;
  } catch(error) {
    const stopped=runSoftStopReceipt(error,signal);
    if(stopped)return stopped;
    const hint=schemaHintFor(name,args,error.message,null,{sessionKey:hintSessionKey});
    return {ok:false,error:error.message,...(hint || {})};
  }
}

function wantsPageImage(tool,args) {
  return tool==='inspect' && args.mode!=='outline' && args.mode!=='extract_to_file' && !args.output_to_file && !args.output_path && !args.result_page && !args.find_id && !args.find_text &&
    (args.render_page!=null || !args.ocr && /\.(pdf|png|jpe?g|webp|bmp|tiff?|gif)$/i.test(args.path));
}

// Only stable local lookups share one observation inside a contiguous read
// group. Polls, queries with time-dependent expressions and UI actions keep
// their own executions.
function batchLookupKey(step,withImage) {
  if (!['inspect','inspect_many','tool_help','project_context','lookup_records','files'].includes(step.tool)
      || !batchRead(step) || step.args.force_image) return null;
  return JSON.stringify([step.tool,step.args,withImage],(_key,value)=>
    value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
}

export async function runBatch(input,outerSignal,deps=null,session=null) {
  const {project_root,action='run'}=input;
  const statusFn=deps?.batchStatus || batchStatus;
  const beginFn=deps?.beginBatch || beginBatch;
  const execFn=deps?.callExecutor || callExecutor;
  const officeFn=deps?.callOffice || ((toolName,toolArgs,sig)=>callOffice(toolName,toolArgs,sig,deps,session));
  const sessionId=session?.chat_session_id;
  if (['status','cancel'].includes(action)) return statusFn(input,'.batches',sessionId);
  if (action!=='run') throw Error('未知批次操作');
  const stopMode=normalizeBatchStopMode(input.stop_on_error);
  if (!Array.isArray(input.steps) || input.steps.length<1 || input.steps.length>48) throw Error('一次可处理 1–48 个办公步骤');
  const seenStepIds=new Set();
  const steps=input.steps.map(step=>{
    if (!step || typeof step.tool!=='string') return step;
    if (step.id!==undefined) {
      if (typeof step.id!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(step.id) || seenStepIds.has(step.id))
        throw Error('批次步骤编号无效或重复');
      seenStepIds.add(step.id);
    }
    if (step.tool==='git' || step.tool==='office.git') {
      const resolved=resolveOfficeRoute('git',step.args);
      return {...step,tool:resolved.name,args:resolved.args};
    }
    const stripped=normalizeBatchTool(step.tool);
    return stripped!==step.tool?{...step,tool:stripped}:step;
  });
  const batchWindowsDefs={
    'windows.Window':windowTool,
    'windows.App':appTool,
    'windows.Clipboard':mediaTools.find(t=>t.name==='Clipboard'),
    'windows.Screen':mediaTools.find(t=>t.name==='Screen')
  };
  const stepSidebands=new Map();
  const externalSteps=new Set();
  for (let si=0;si<steps.length;si++) {
    const step=steps[si];
    const externalSchema=step?.tool?.startsWith('ext.') && deps?.callExternal?await deps.externalSchema?.(step.tool):null;
    if(externalSchema)externalSteps.add(si);
    if (!step || (!canonicalBatchTools.has(step.tool) && !externalSchema) || !step.args || typeof step.args!=='object' || Array.isArray(step.args))
      throw Error('批次工具或项目范围无效');
    const sb=stripEtagSideband(step.args);
    if (sb.clean!==step.args) {
      step.args=sb.clean;
      stepSidebands.set(si,sb);
    }
    if (Object.hasOwn(step.args,'project_root')) {
      if (typeof step.args.project_root!=='string' || !step.args.project_root.trim() ||
          (project_root!=null && project_root!=='' && step.args.project_root!==project_root)) {
        throw Error('批次工具或项目范围无效');
      }
    }
    const winDef=batchWindowsDefs[step.tool];
    const schema=externalSchema || winDef?.inputSchema ||
      definitions.find(def=>def.name===step.tool).inputSchema;
    const extraAllowed=step.tool==='deliver'?DELIVER_RUNTIME_ALIASES
      :['code_exec','python_script'].includes(step.tool)?new Set(['code']):null;
    const allowsExtraProps=externalSchema?schema.additionalProperties!==false:schema.additionalProperties===true;
    if ((schema.required || []).some(key=>!Object.hasOwn(step.args,key) && !(key==='project_root' && project_root && !externalSchema)) ||
        (!allowsExtraProps && Object.keys(step.args).some(key=>!Object.hasOwn(schema.properties||{},key) && !(extraAllowed && extraAllowed.has(key)))))
      throw Error('批次参数不符合工具定义：'+step.tool);
  }
  const pdfSteps=steps.map(({tool,args},index)=>({index,
    render:args.render_page ?? (args.use_vision || tool==='browser' && args.action==='screenshot' || tool==='windows.Screen' && args.return_image===true?true:null),
    eligible:wantsPageImage(tool,args) || tool==='windows.Window' && ['snapshot','act','run_plan','restore'].includes(args.action) && args.include_snapshot!==false ||
      tool==='windows.App' && args.include_snapshot===true ||
      tool==='windows.Screen' && args.return_image!==false ||
      tool==='windows.Clipboard' && args.action==='read' ||
      tool==='browser' && args.action==='screenshot'}))
    .filter(step=>step.eligible);
  const imageSteps=new Set(pdfSteps.filter(step=>step.render!=null).map(step=>step.index));
  if (imageSteps.size>MAX_RESULT_IMAGES) throw Error('一个批次最多指定三张图片');
  for (const step of pdfSteps) {
    if (imageSteps.size===MAX_RESULT_IMAGES) break;
    imageSteps.add(step.index);
  }
  let delivery=null;
  if (input.request_id && steps.some(step=>step.tool==='deliver')) {
    const readerPool=deps?.reader || ensurePools().reader;
    const batchQueueKey=resolveSessionQueueKey(session,input);
    const batchReadOpts=batchQueueKey?{queueKey:batchQueueKey}:undefined;
    async function identity(step,job,verifyOutputs=false) {
      const args={...(project_root?{project_root}:{}),...step.args,...(job?{_verify_delivery_job:job,_verify_delivery_outputs:verifyOutputs}:{})};
      const value=await readerPool.call('delivery_identity',args,outerSignal,batchReadOpts);
      if (!value.ok) throw Error(value.error || '无法核对批次交付配方');
      return value;
    }
    const canonical=await Promise.all(steps.map(async step=>step.tool==='deliver'?{tool:step.tool,args:await identity(step)}:step));
    delivery={steps:canonical,async verify(results) {
      for (const result of results) {
        const step=steps[result.index];
        if (step?.tool==='deliver' && result.data?.job_id && (result.ok || result.data.phase==='publication_pending'))
          await identity(step,result.data.job_id,result.ok);
      }
    }};
  }
  const ledger=await beginFn(input,'.batches',delivery,sessionId);
  if (ledger?.existing) return ledger.existing;
  const controller=new AbortController();
  const signal=outerSignal?AbortSignal.any([outerSignal,controller.signal]):controller.signal;
  let stopMonitor=null;
  if (ledger) {
    const triggerCancel=()=>{if (!controller.signal.aborted) controller.abort(Error('批次已取消'));};
    if (typeof ledger.watchCancel==='function') {
      stopMonitor=ledger.watchCancel(triggerCancel);
    } else if (typeof ledger.cancelled==='function') {
      const timer=setInterval(()=>{if (ledger.cancelled()) triggerCancel();},500);
      timer.unref?.();
      stopMonitor=()=>clearInterval(timer);
    }
  }
  const results=[],images=[];
  const stepOutputs=new Map();
  const attachmentsByMime=new Map();
  const remainder=()=>steps.slice(results.length).map((step,i)=>({index:results.length+i,...(step.id?{id:step.id}:{}),tool:step.tool}));
  const state=(ok,phase)=>({ok,phase,results,...(images.length?{_images:images}:{}),not_started:remainder()});
  const execute=async(step,index)=>{
    let resolvedStepArgs;
    try {
      resolvedStepArgs=containsBatchTemplate(step.args)?resolveBatchStepArgs(step.args,stepOutputs):step.args;
    } catch(error) {
      return {index,...(step.id?{id:step.id}:{}),tool:step.tool,ok:false,data:{ok:false,error:error.message,phase:'needs_review'}};
    }
    const injectRoot=!externalSteps.has(index) && project_root && !Object.hasOwn(resolvedStepArgs,'project_root') && !['windows.Window','windows.App'].includes(step.tool);
    const args=injectRoot?{...resolvedStepArgs,project_root}:{...resolvedStepArgs};
    const sb=stepSidebands.get(index);
    if (sb?.knownEtags) args._known_etags=sb.knownEtags;
    if (sb?.forceFull) args._force_full=true;
    if (pureReads.has(step.tool)) args._batch_preview=true;
    if (imageSteps.has(index) && step.tool==='inspect') args._image_transport=true;
    let data;
    try {
      if (step.tool==='windows.Window') data=await execFn('window',args,signal);
      else if (step.tool==='windows.App') data=await execFn('application',args,signal);
      else if (step.tool==='windows.Screen') data=await execFn('media',{...args,tool:'Screen'},signal);
      else if (step.tool==='windows.Clipboard') data=await execFn('media',{...args,tool:'Clipboard'},signal);
      else if(externalSteps.has(index))data=await deps.callExternal(step.tool,args,signal,index,MAX_RESULT_IMAGES-images.length);
      else data=await officeFn(step.tool,args,signal);
    }
    catch(error) {data={ok:false,error:error.message,...(batchRead(step)?{}:{phase:'needs_review'})};}
    if (step.tool==='windows.Window' || (step.tool==='windows.App' && data?.snapshot) || step.tool==='browser') {
      if (step.tool!=='browser') compactObservation(data,imageSteps.has(index) && data._image,args.action || args.mode);
      columnarObservation(data);
    }
    const ok=isBatchStepOk(data,{stopOnError:stopMode});
    return {index,...(step.id?{id:step.id}:{}),tool:step.tool,ok,data};
  };
  try {
  while (results.length<steps.length && !signal.aborted && !ledger?.cancelled()) {
    const start=results.length;
    let end=start+1;
    if (batchRead(steps[start])) {
      const groupRefs=new Set([String(start),...(steps[start].id?[steps[start].id]:[])]);
      while (end<steps.length && batchRead(steps[end])) {
        const needed=extractBatchTemplateRefs(steps[end].args);
        let dependsOnGroup=false;
        for (const ref of needed) {
          if (groupRefs.has(ref)) {dependsOnGroup=true;break;}
        }
        if (dependsOnGroup) break;
        groupRefs.add(String(end));
        if (steps[end].id) groupRefs.add(steps[end].id);
        end++;
      }
    } else {
      const firstWriteTargets=await batchWriteKeys(steps[start],project_root);
      if (firstWriteTargets && firstWriteTargets.length>0) {
        const groupTargets=[...firstWriteTargets];
        const groupRefs=new Set([String(start),...(steps[start].id?[steps[start].id]:[])]);
        while (end<steps.length && !batchRead(steps[end]) && (end-start)<4) {
          const needed=extractBatchTemplateRefs(steps[end].args);
          let dependsOnGroup=false;
          for (const ref of needed) {
            if (groupRefs.has(ref)) {dependsOnGroup=true;break;}
          }
          if (dependsOnGroup) break;
          const nextTargets=await batchWriteKeys(steps[end],project_root);
          if (!nextTargets || !nextTargets.length || batchWriteTargetsOverlap(groupTargets,nextTargets)) break;
          groupTargets.push(...nextTargets);
          groupRefs.add(String(end));
          if (steps[end].id) groupRefs.add(steps[end].id);
          end++;
        }
      }
    }
    if (ledger) await ledger.save({...state(false,'needs_review'),in_flight:steps.slice(start,end).map((s,i)=>({index:start+i,tool:s.tool}))});
    if (signal.aborted || ledger?.cancelled()) break;
    const lookups=new Map(),rows=[];
    let next=start;
    async function runNext() {
      while (next<end && !signal.aborted && !ledger?.cancelled()) {
        const index=next++,step=steps[index];
        const key=end-start>1 && !containsBatchTemplate(step.args)?batchLookupKey(step,imageSteps.has(index)):null;
        const existing=key && lookups.get(key);
        if (existing) {
          rows[index-start]=existing.then(row=>({...row,index,...(step.id?{id:step.id}:{})}));
          continue;
        }
        const job=execute(step,index);
        if (key) lookups.set(key,job);
        rows[index-start]=job;
        await job;
      }
    }
    await Promise.all(Array.from({length:Math.min(BATCH_MAX_CONCURRENCY,end-start)},runNext));
    const group=await Promise.all(rows);
    for (const row of group) {
      if (!row.data || typeof row.data!=='object') continue;
      const hasSingle=Boolean(row.data._image);
      const hasMulti=Array.isArray(row.data._images) && row.data._images.length>0;
      if (!hasSingle && !hasMulti) continue;
      const {_image,_images,...info}=row.data;
      const stepImgs=hasMulti?_images:[_image];
      const allowAttach=imageSteps.has(row.index) || hasMulti;
      if (!allowAttach) {
        row.data={...info,image_omitted:true};
        continue;
      }
      const attached=[];
      let omitted=0;
      for (const img of stepImgs) {
        if (!img) continue;
        let byData=attachmentsByMime.get(img.mimeType);
        if (!byData) attachmentsByMime.set(img.mimeType,byData=new Map());
        let position=typeof img.data==='string' && byData.get(img.data);
        if (!position && images.length<MAX_RESULT_IMAGES) {
          position=images.push(img);
          if (typeof img.data==='string') byData.set(img.data,position);
        }
        if (position) attached.push(position);
        else omitted++;
      }
      if (attached.length===1 && !hasMulti) {
        row.data={...info,image_attachment:attached[0]};
      } else if (attached.length>0) {
        row.data={...info,image_attachments:attached,...(omitted?{images_omitted:omitted}:{})};
      } else {
        row.data={...info,image_omitted:true};
      }
    }
    for (const row of group) {
      stepOutputs.set(String(row.index),row.data);
      if (row.id) stepOutputs.set(row.id,row.data);
    }
    results.push(...group);
    if (stopMode!=='never' && group.some(result=>!result.ok)) break;
  }
  const ok=results.length===steps.length && results.every(row=>row.ok);
  const stopper=results.find(row=>!row.ok);
  const stopperPhase=stopper?.data?.phase;
  const batchPhase=ok?'completed'
    :(signal.aborted || ledger?.cancelled() || stopperPhase==='cancelled')?'cancelled'
    :['waiting_external','waiting_for_foreground','awaiting_user','needs_confirmation','publication_pending','timed_out','stopped'].includes(stopperPhase)?stopperPhase
    :'needs_review';
  const final=state(ok,batchPhase);
  const batchEditThrough=[];
  for (const row of results) {
    if (Array.isArray(row?.data?._edit_through) && row.data._edit_through.length) {
      batchEditThrough.push(...row.data._edit_through);
    }
  }
  if (batchEditThrough.length) final._edit_through=batchEditThrough;
  return ledger?await ledger.save(final):final;
  } finally {stopMonitor?.();}
}

export {
  ALL_TOOL_MAP,
  ACTION_PARAM_HINTS,
  ACTION_EXAMPLES,
  NON_SCHEMA_PHASES,
  NON_SCHEMA_ERROR_RE,
  SCHEMA_ERROR_RE,
  toolHelp,
  buildActionExample,
  schemaHintFor,
  resetSchemaErrorStreak,
  narrowExpectedParams,
  closeWorkers as closePools
};

function isMainModule() {
  if (!process.argv[1]) return false;
  const norm=p=>{
    let r;
    try {r=realpathSync(p);} catch {r=resolve(p);}
    return process.platform==='win32'?r.toLowerCase():r;
  };
  return norm(process.argv[1])===norm(fileURLToPath(import.meta.url));
}

async function startOfficeServer() {
  const [
    { Server },
    { StdioServerTransport },
    { CallToolRequestSchema, ListToolsRequestSchema }
  ] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js')
  ]);
  warmOfficePools();
  const server = new Server({name:'Gemini Local Office',version:'1.0.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:definitions}));
  server.setRequestHandler(CallToolRequestSchema,async({params},extra)=>{
    const args=params.arguments || {};
    const {_image,_images,...value}=await callOffice(params.name,args,extra.signal);
    if (value.ok!==false) {
      resetSchemaErrorStreak('stdio',params.name);
    } else if (value.error && !value.expected_params && !value.help_hint) {
      const hint=schemaHintFor(params.name,args,value.error,value,{sessionKey:'stdio'});
      if (hint) Object.assign(value,hint);
    }
    const images=_images || (_image?[_image]:[]);
    const checkResult=params.name==='code_check' && ['failed','no_tests','cancelled','timed_out'].includes(value.phase);
    return withImageEnvelopes({content:[{type:'text',text:JSON.stringify(value)},...images.map(image=>({type:'image',...image}))],
      isError:value.ok===false && !checkResult});
  });
  server.onclose=()=>{void closeWorkers();};
  process.stdin.once('end',()=>{void closeWorkers();});
  await server.connect(new StdioServerTransport());
}

if (isMainModule()) {
  await startOfficeServer();
}
