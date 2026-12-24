import {settleOptions,watchTimeout} from '../office/watch-options.mjs';
// Native Messaging calls only these guarded office operations. This module never
// accepts a command line, backend address, or executable path from a browser.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {watch} from 'node:fs';
import {lstat,mkdir,open,readdir,readFile,realpath,rename,stat,unlink} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {buildPolicySummary,classifyToolRisk,evaluateToolPolicyGate,hasUninstallerTarget,isAllowed,isDesktopAction,isForegroundAccess,isParallelLaunch,isSafeLoopbackTarget,isUninstallerTarget,loadLanAllowlist,needsDesktopHandoff,readEffectiveRuntimePolicy,READ_ONLY_FILES_ACTIONS,readOnlyOperations,readRuntimePolicyV2} from '../policy.mjs';
import {appendTurnTelemetry,auditRunRef,recordAudit,sanitizeShortReason} from '../runtime-audit.mjs';
import '../auto-insert/native-protocol.js';
import {compactCatalog,isExternalToolName,isTier1Alias,normalizeToolViewMode,resolveToolAlias,runtimeStatusTool,PRIMARY_NATIVE_TOOLS,PUBLIC_SWARM_ACTIONS,PUBLIC_SUBAGENT_ACTIONS,TIER1_PRIMITIVES} from '../tool-catalog.mjs';
import {addResultView,assertResultViewAllowed,createResultViewCache,parseResultView,READ_ONLY_VIEW_ACTIONS,resultViewAllowed,viewResult} from '../result-view.mjs';
import {IMAGE_PROTOCOL,MAX_IMAGE_BYTES,MAX_RESULT_IMAGES,isCanonicalBase64,withImageEnvelopes} from '../image-wire.mjs';
import {createRunJournal} from './run-journal.mjs';
import {createSwarmBoard} from './swarm-board.mjs';
import {ECONOMY_BUDGETS,buildAutoOutlineIfLarge,minifyReceiptText} from './receipt-minifier.mjs';
import {extractPatchedFilePaths,runPostEditDiagnostics} from './code-diagnostics.mjs';
import {createWindowPool,runSoftStopReceipt} from '../office/read-worker.mjs';
import {compactObservation,formatWindowResult,windowTool} from '../office/window-rpc.mjs';
import {columnarObservation,enrichBrowserStepSchema} from '../office/window-schema.mjs';
import {mediaTools} from '../office/media-tools.mjs';
import {appTool,controlTool} from './app-service.mjs';
import {normalizeTabBrowserInstance,tabOwnerKey} from './cua-hud.mjs';

export {tabOwnerKey};

const EXT_TOOL_PARSE_RE=/^ext\.([a-z0-9_-]{1,64})\.([a-zA-Z0-9_.:-]{1,128})$/i;
function parseExternalToolName(fullName) {
  if (typeof fullName!=='string') return null;
  const m=EXT_TOOL_PARSE_RE.exec(fullName.trim());
  if (!m) return null;
  return {server:m[1].toLowerCase(),tool:m[2],fullName:`ext.${m[1].toLowerCase()}.${m[2]}`};
}

const root=fileURLToPath(new URL('../',import.meta.url));
const operationJournal=createRunJournal();
const resolvedRoot=resolve(root);
export {PRIMARY_NATIVE_TOOLS} from '../tool-catalog.mjs';
const primary=PRIMARY_NATIVE_TOOLS;
const DIRECT_TOOLS=new Set([
  'windows.Window','windows.App','windows.Screen','windows.Clipboard','windows.ControlStatus','office.browser','office.wait','office.swarm','office.subagent'
]);
const IMAGE_ENVELOPE_RE=new RegExp(`^\\[\\[${IMAGE_PROTOCOL} \\{[^\\n]+\\}\\]\\]$`);
const IMAGE_FOOTER_PREFIX='截图须以 Gemini 实际收到的图片附件为准';

export const MAX_INLINE_CHARS=16384;
// Tool-class inline caps (Arbitration 4 + Wave 3 + Wave 4B Arbitration A):
// - Unfiltered observation/listing receipts cap at 8 KB;
// - Focused/filtered browser & desktop snapshots get 12 KB;
// - Targeted source/doc/search/read-only batch/spill reads get 32 KB (28-32 KB tier, <= 48-56 KB bubble cap);
// - Other tools keep the standard 16 KB cap.
export const OBSERVATION_INLINE_CHARS=8192;
export const FILTERED_SNAPSHOT_INLINE_CHARS=12288;
export const TARGETED_READ_INLINE_CHARS=28672;
const MULTI_READ_INLINE_CHARS=16384;
export const MAX_ROUND_BUDGET_CHARS=57344;
export const MIN_CALL_BUDGET_CHARS=256;
export const MIN_WAVE_COMPACT_BUDGET_CHARS=128;
const OBSERVATION_CLASS={
  'windows.Window':new Set(['snapshot']),
  'office.browser':new Set(['snapshot']),
  'office.files':new Set(['list']),
  'office.exec_pty':new Set(['logs'])
};
const SNAPSHOT_FILTER_TOOLS=new Set(['windows.Window','office.browser']);
const TARGETED_FILES_ACTIONS=new Set(['read_text','read_ranges','grep','symbols','find','bulk_summary']);
const TARGETED_CODE_CONTEXT_MODES=new Set(['read','symbols','references','diff','tree','outline_dir']);
export const SPILL_MAX_LIMIT=64000;
export const SPILL_MAX_BATCH_REQUESTS=24;
export const SPILL_SEARCH_MAX_MATCHES=500;
export function hasSnapshotFilter(input) {
  if (!input || typeof input!=='object') return false;
  if (typeof input.query==='string' && input.query.trim()) return true;
  if (typeof input.role==='string' && input.role.trim()) return true;
  if (Array.isArray(input.role) && input.role.some(r=>typeof r==='string' && r.trim())) return true;
  if (typeof input.selector==='string' && input.selector.trim()) return true;
  if (input.selector && typeof input.selector==='object' && !Array.isArray(input.selector) && Object.keys(input.selector).length>0) return true;
  if (typeof input.scope==='string' && input.scope.trim()) return true;
  if (typeof input.container_selector==='string' && input.container_selector.trim()) return true;
  if (Array.isArray(input.region_1000) && input.region_1000.length===4) return true;
  if (Array.isArray(input.region) && input.region.length===4) return true;
  if (typeof input.region==='string' && input.region.trim()) return true;
  if (input.region && typeof input.region==='object' && !Array.isArray(input.region) && Object.keys(input.region).length>0) return true;
  if (Number.isInteger(input.root_ref) && input.root_ref>0) return true;
  if (input.diff_only===true || input.in_viewport===true || input.include_viewport_only===true) return true;
  return false;
}
function isReadOnlyBatchInput(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) return false;
  if (typeof globalThis.GeminiOfficeProtocol?.readOnlyCall==='function') {
    return globalThis.GeminiOfficeProtocol.readOnlyCall({name:'office.batch',args:input})===true;
  }
  if (input.action==='status') return true;
  if (!Array.isArray(input.steps) || !input.steps.length) return false;
  return input.steps.every(step=>{
    if (!step || typeof step.tool!=='string') return false;
    const full=step.tool.includes('.')?step.tool:'office.'+step.tool;
    const a=step.args || step.arguments || {};
    if (full==='office.files') return READ_ONLY_FILES_ACTIONS.has(a?.action);
    if (full==='office.inspect' || full==='office.inspect_many' || full==='office.read_spill' || full==='office.status') return true;
    if (full==='office.query') return !a?.output_to_file;
    if (full==='office.code_context') return !['undo','revert_file','revert_hunk'].includes(String(a?.mode || '').toLowerCase()) && (typeof globalThis.GeminiOfficeProtocol?.isReadOnlyGitArgs==='function'?globalThis.GeminiOfficeProtocol.isReadOnlyGitArgs(a):true);
    return false;
  });
}
function isTargetedReadCall(name,input) {
  if (name==='office.read_spill' || name==='office.inspect' || name==='office.inspect_many' || name==='office.query') return true;
  if (name==='office.files' && TARGETED_FILES_ACTIONS.has(input?.action)) return true;
  if (name==='office.code_context' && TARGETED_CODE_CONTEXT_MODES.has(input?.mode)) return true;
  if (name==='office.batch' && isReadOnlyBatchInput(input)) return true;
  return false;
}
let economyModeOverride=null;
export function setEconomyModeOverride(val) {
  economyModeOverride=typeof val==='boolean'?val:null;
}
export function isEconomyReceiptsActive() {
  if (economyModeOverride!==null) return economyModeOverride;
  if (typeof directDispatch?.isEconomyReceipts==='function') return Boolean(directDispatch.isEconomyReceipts());
  return true;
}
export function inlineBudgetFor(name,input) {
  if (name==='office.files' && input?.action==='read_bytes') return DIRECT_WIRE_LIMIT;
  if (name==='office.batch') return 15000;
  if (name==='office.tool_help' && (Array.isArray(input?.tools) || Array.isArray(input?.tool))) return 15000;
  const econ=isEconomyReceiptsActive();
  const maxInline=econ?ECONOMY_BUDGETS.MAX_INLINE_CHARS:MAX_INLINE_CHARS;
  const filteredSnap=econ?ECONOMY_BUDGETS.FILTERED_SNAPSHOT_INLINE_CHARS:FILTERED_SNAPSHOT_INLINE_CHARS;
  const obsInline=econ?ECONOMY_BUDGETS.OBSERVATION_INLINE_CHARS:OBSERVATION_INLINE_CHARS;
  const targetedRead=econ?ECONOMY_BUDGETS.TARGETED_READ_INLINE_CHARS:TARGETED_READ_INLINE_CHARS;
  // A result_view page is already a bounded search excerpt.
  if (input && Object.hasOwn(input,'result_view')) return maxInline;
  if (SNAPSHOT_FILTER_TOOLS.has(name) && input?.action==='snapshot' && hasSnapshotFilter(input)) {
    return filteredSnap;
  }
  if (OBSERVATION_CLASS[name]?.has(input?.action)) return obsInline;
  if (isTargetedReadCall(name,input)) return targetedRead;
  return maxInline;
}
function parseBudgetHint(raw,minFloor=MIN_CALL_BUDGET_CHARS,maxCap=MAX_ROUND_BUDGET_CHARS) {
  if (raw===undefined || raw===null || raw==='') return null;
  const n=Number(raw);
  if (!Number.isFinite(n) || n<=0) return null;
  return Math.max(minFloor,Math.min(maxCap,Math.floor(n)));
}
export function resolveEffectiveInlineBudget(name,input,requestArgs=null) {
  const baseBudget=inlineBudgetFor(name,input);
  if (name==='office.files' && input?.action==='read_bytes') {
    return {budget:baseBudget,baseBudget,tightened:false};
  }
  const spillLargeRequest=name==='office.read_spill' && (
    (Number.isInteger(input?.limit) && input.limit>baseBudget) ||
    (Array.isArray(input?.requests) && input.requests.length>1)
  );
  let effective=baseBudget;
  if (spillLargeRequest) {
    const reqRound=parseBudgetHint(requestArgs?.round_budget_chars,MIN_CALL_BUDGET_CHARS,MAX_ROUND_BUDGET_CHARS);
    const reqMax=Number.isInteger(input?.limit) && input.limit>baseBudget
      ? Math.min(MAX_ROUND_BUDGET_CHARS,input.limit)
      : MAX_ROUND_BUDGET_CHARS;
    effective=reqRound!==null ? Math.min(MAX_ROUND_BUDGET_CHARS,reqRound) : Math.max(baseBudget,reqMax);
  }
  if (!requestArgs || typeof requestArgs!=='object') {
    return {budget:effective,baseBudget,tightened:effective<baseBudget};
  }
  const isBatch=name==='office.batch';
  for (const key of ['call_budget_chars','inline_budget_chars','budget_chars','round_budget_chars']) {
    const hint=parseBudgetHint(requestArgs[key],MIN_CALL_BUDGET_CHARS,MAX_ROUND_BUDGET_CHARS);
    if (hint===null) continue;
    // office.batch aggregates multiple sub-steps into one receipt; don't let equal-split
    // per-call hints strangle it below 14000 unless round_budget_chars itself is tighter.
    if (isBatch && key==='call_budget_chars' && hint<14000) continue;
    if (hint<effective) effective=hint;
  }
  return {budget:effective,baseBudget,tightened:effective<baseBudget};
}
export function computeWaveWaterFillBudgets(items,totalBudget) {
  const shares=new Map();
  if (!Array.isArray(items) || !items.length) return shares;
  const roundMax=isEconomyReceiptsActive()?ECONOMY_BUDGETS.MAX_ROUND_BUDGET_CHARS:MAX_ROUND_BUDGET_CHARS;
  const cappedTotal=parseBudgetHint(totalBudget ?? roundMax,MIN_WAVE_COMPACT_BUDGET_CHARS,roundMax);
  if (cappedTotal===null) {
    for (const item of items) shares.set(item.id,item.maxBudget);
    return shares;
  }
  const normalized=items.map(item=>{
    const maxB=Math.max(MIN_WAVE_COMPACT_BUDGET_CHARS,Math.floor(Number(item.maxBudget) || MAX_INLINE_CHARS));
    const rawLen=Math.max(0,Math.floor(Number(item.rawLen) || 0));
    return {id:item.id,rawLen,maxBudget:maxB,demand:Math.min(rawLen,maxB)};
  });
  const totalDemand=normalized.reduce((sum,it)=>sum+it.demand,0);
  if (totalDemand<=cappedTotal) {
    for (const it of normalized) shares.set(it.id,it.maxBudget);
    return shares;
  }
  const pending=[...normalized].sort((a,b)=>a.demand-b.demand);
  let remaining=cappedTotal;
  while (pending.length) {
    const fair=Math.floor(remaining/pending.length);
    if (pending[0].demand<=fair) {
      const done=pending.shift();
      shares.set(done.id,done.demand);
      remaining=Math.max(0,remaining-done.demand);
    } else {
      const perItem=Math.max(MIN_WAVE_COMPACT_BUDGET_CHARS,fair);
      let extra=Math.max(0,remaining-perItem*pending.length);
      for (const it of pending) {
        const bonus=extra>0?1:0;
        if (bonus) extra--;
        shares.set(it.id,Math.min(it.maxBudget,perItem+bonus));
      }
      break;
    }
  }
  return shares;
}
export const SPILL_HEAD_CHARS=7500;
export const SPILL_TAIL_CHARS=7500;
// ProjectFolderHost.cs ExecutorCall forwards rawResult verbatim as UTF-8 (no .NET JavaScriptSerializer
// escaping of '+'), bounded only by Chrome/C#'s 1,000,000-byte NativeReplyLimit when non-persistent
// and up to 8 MiB pipe / 18 MiB NM 512 KiB transparent chunking in persistent --helper mode.
export const DIRECT_WIRE_LIMIT=985000;
// Conflict #8: Pass receipts <= 7.5 MiB straight through the 8 MiB named pipe + transparent 512 KiB NM
// chunking instead of forcing secondary spool + native_chunk round-trips.
export const PIPE_DIRECT_WIRE_LIMIT=7_500_000;
// 720 KB raw -> 960 KB base64 + ~260 B chunk header (< 1 MB NativeReplyLimit) for relay-background compat.
export const CHUNK_RAW_BYTES=720000;
// Opt-in raw UTF-8 string chunk cap (zero secondary Base64 when negotiated via chunk_encoding:'utf8').
export const CHUNK_UTF8_BYTES=940000;

// Conflict #8: Expanded fallback spool with 30s active-pin LRU protection.
export const SPOOL_MAX_ENTRIES=256;
export const SPOOL_HARD_MAX_ENTRIES=512;
export const SPOOL_ACTIVE_PIN_MS=30_000;
// C-02: Refuse low-yield receipt spills (source <= 4096 B or net savings < 1024 B).
export const MIN_WORTHWHILE_SPILL_SAVINGS=1024;
export const MIN_SPILL_SOURCE_BYTES=4096;
const connections=new Map(),spool=new Map();
const SESSION_TAINT_MAX=256;
const SESSION_TAINT_TTL_MS=2*3600*1000;
const sessionTaintMap=new Map();
const LOOPBACK_HOST_RE=/^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i;
const EXTERNAL_TAINT_PATH_RE=/(?:^(?:downloads|wechat):|[/\\](?:downloads|下载|wechat files|wxwork|mail|emails?|outlook|thunderbird|attachments?|inbox)(?:[/\\]|$)|\.(?:eml|msg|mbox)$)/i;
const EXTERNAL_TEMP_URI_RE=/^temp:/i;
const EXTERNAL_ENV_UNTRUSTED_RE=/(?:\$env:(?:userprofile|homeprofile)|%userprofile%|~)[/\\]+(?:downloads|下载|documents[/\\]+wechat files)|(?:\$env:(?:temp|tmp)|%(?:temp|tmp)%)(?:[/\\]|$)/i;
const UNTRUSTED_PROJECT_ROOT_RE=/[/\\](?:downloads|下载|wechat files|wxwork|outlook|thunderbird)(?:[/\\]|$)/i;
const NETWORK_FETCH_CMD_RE=/\b(?:curl(?:\.exe)?|wget(?:\.exe)?|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|bitsadmin|certutil(?:\.exe)?|downloadstring|downloadfile|webclient|urllib(?:\.request)?|urlopen|requests\.(?:get|post|put|patch|delete|head|request|session)|httpx\.(?:get|post|put|patch|delete|head|client|asyncclient)|aiohttp|http\.client|axios\.(?:get|post|request))\b|\b(?:fetch|https?\.get)\s*\(/i;
const HTTP_URL_RE=/\bhttps?:\/\/[^\s"'`<>|;,)\]}]+/gi;
const TRUSTED_SYSTEM_PATH_RE=/^(?:[a-z]:[/\\](?:windows|program files(?: \(x86\))?|programdata)[/\\]|[a-z]:[/\\]users[/\\][^/\\]+[/\\]appdata[/\\](?:local[/\\](?:programs|microsoft[/\\]windowsapps|pnpm|yarn|npm|go|cargo|rustup|geminioffice)|roaming[/\\](?:npm|python|pip))[/\\])/i;
const QUOTED_WIN_PATH_RE=/["']([a-z]:[/\\][^"'\r\n]+)["']/gi;
const BARE_WIN_PATH_RE=/\b([a-z]:[/\\][^\s"'`<>|;,)\]}]+)/gi;
const VIRTUAL_EXT_PATH_RE=/\b((?:downloads|wechat|temp):[^\s"'`<>|;,)\]}]*)/gi;
const UNC_EXT_PATH_RE=/(\\\\[A-Za-z0-9._-]+\\[^\s"'`<>|;,)\]}]+)/g;
const POSIX_EXT_PATH_RE=/(?:^|[\s"'=(])(\/(?:Users|home|tmp|var\/tmp)\/[^\s"'`<>|;,)\]}]+)/g;
const REL_ESCAPE_PATH_RE=/(?:^|[\s"'=(])((?:\.\.[/\\])+[^\s"'`<>|;,)\]}]+)/g;

function isLoopbackUrl(rawUrl) {
  if (typeof rawUrl!=='string' || !rawUrl.trim()) return false;
  try {
    const parsed=new URL(rawUrl.trim());
    return LOOPBACK_HOST_RE.test(parsed.hostname || '');
  } catch {
    return false;
  }
}

function isTrustedProjectRoot(projectRoot) {
  if (typeof projectRoot!=='string' || !projectRoot.trim()) return false;
  return !UNTRUSTED_PROJECT_ROOT_RE.test(projectRoot.trim());
}

function isPathStrictlyInsideProject(rawPath,projectRoot) {
  if (!isTrustedProjectRoot(projectRoot) || typeof rawPath!=='string') return false;
  let p=rawPath.trim().replace(/^["']|["']$/g,'');
  if (!p) return false;
  if (/^(?:downloads|wechat|temp|desktop|documents):/i.test(p)) return false;
  if (/^project:/i.test(p)) p=p.slice(8).replace(/^[/\\]+/,'');
  try {
    const base=resolve(projectRoot.trim());
    const target=isAbsolute(p)?resolve(p):resolve(base,p);
    const normBase=process.platform==='win32'?base.toLowerCase():base;
    const normTarget=process.platform==='win32'?target.toLowerCase():target;
    const rel=relative(normBase,normTarget);
    return !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..\\') && !rel.startsWith('../');
  } catch {
    return false;
  }
}

function classifyPathTaint(rawPath,projectRoot=null) {
  if (typeof rawPath!=='string') return null;
  const p=rawPath.trim().replace(/^["']|["']$/g,'').replace(/[.,;:)\]}]+$/,'');
  if (!p) return null;
  // Arbitration D: never falsely taint reads strictly inside the bound trusted project directory.
  if (isPathStrictlyInsideProject(p,projectRoot)) return null;
  if (EXTERNAL_TAINT_PATH_RE.test(p) || EXTERNAL_TEMP_URI_RE.test(p) || EXTERNAL_ENV_UNTRUSTED_RE.test(p)) {
    return 'external_download_or_mail';
  }
  if (/^\\\\[^\\]+\\[^\\]+/.test(p)) {
    return 'external_untrusted_dir';
  }
  if (isTrustedProjectRoot(projectRoot) && isAbsolute(p) && !TRUSTED_SYSTEM_PATH_RE.test(p)) {
    return 'external_untrusted_dir';
  }
  return null;
}

function detectTextCommandTaint(text,projectRoot,netReason) {
  if (typeof text!=='string' || !text.trim()) return null;
  const urls=text.match(HTTP_URL_RE) || [];
  const hasNonLoopbackUrl=urls.some(u=>!isLoopbackUrl(u));
  const allLoopbackUrls=urls.length>0 && !hasNonLoopbackUrl;
  if (NETWORK_FETCH_CMD_RE.test(text)) {
    if (hasNonLoopbackUrl || !allLoopbackUrls) return netReason;
  }
  if (EXTERNAL_ENV_UNTRUSTED_RE.test(text)) return 'external_download_or_mail';
  const candidates=[];
  const collect=(re)=>{
    re.lastIndex=0;
    let m;
    while ((m=re.exec(text))!==null) {
      if (m[1]) candidates.push(m[1]);
    }
  };
  collect(VIRTUAL_EXT_PATH_RE);
  collect(QUOTED_WIN_PATH_RE);
  collect(BARE_WIN_PATH_RE);
  collect(UNC_EXT_PATH_RE);
  collect(POSIX_EXT_PATH_RE);
  collect(REL_ESCAPE_PATH_RE);
  for (const cand of candidates) {
    const hit=classifyPathTaint(cand,projectRoot);
    if (hit) return hit;
  }
  return null;
}

function taintKeysForMeta(meta={}) {
  const keys=[];
  if (typeof meta?.run_id==='string' && meta.run_id.trim()) keys.push('run:'+meta.run_id.trim());
  if (typeof meta?.chat_session_id==='string' && meta.chat_session_id.trim() && meta.chat_session_id!=='default') {
    keys.push('sess:'+meta.chat_session_id.trim());
  }
  return keys;
}

export function getSessionTaint(meta={}) {
  const now=Date.now();
  for (const key of taintKeysForMeta(meta)) {
    const rec=sessionTaintMap.get(key);
    if (!rec) continue;
    if (now>rec.until) {
      sessionTaintMap.delete(key);
      continue;
    }
    sessionTaintMap.delete(key);
    sessionTaintMap.set(key,rec);
    return rec;
  }
  return null;
}

export function markSessionTaint(meta={},reason='external_input') {
  const keys=taintKeysForMeta(meta);
  if (!keys.length) return false;
  const now=Date.now();
  const entry={reason:String(reason || 'external_input'),at:now,until:now+SESSION_TAINT_TTL_MS};
  for (const key of keys) {
    sessionTaintMap.delete(key);
    sessionTaintMap.set(key,entry);
    while (sessionTaintMap.size>SESSION_TAINT_MAX) {
      const oldest=sessionTaintMap.keys().next().value;
      if (!oldest) break;
      sessionTaintMap.delete(oldest);
    }
  }
  return true;
}

export function detectExternalTaintSource(name,input={},context={}) {
  if (!input || typeof input!=='object') return null;
  const projectRoot=(typeof context?.projectRoot==='string' && context.projectRoot.trim())
    ? context.projectRoot.trim()
    : (typeof input.project_root==='string' && input.project_root.trim() ? input.project_root.trim() : null);
  if (name==='office.web_fetch') {
    if (typeof input.url==='string' && input.url.trim() && !isLoopbackUrl(input.url)) {
      return 'web_fetch_external';
    }
    return null;
  }
  if (name==='office.browser_workflow') {
    const srcUrl=input.source_url || input.target_url || '';
    return srcUrl && isLoopbackUrl(srcUrl) ? null : 'browser_external';
  }
  if (name==='office.browser') {
    const act=String(input.action || '').toLowerCase();
    if (['open','navigate','snapshot','extract','eval','downloads','watch_download','act','run_plan'].includes(act)) {
      if (typeof input.url==='string' && input.url.trim() && isLoopbackUrl(input.url)) return null;
      return 'browser_external';
    }
    return null;
  }
  if (name==='office.recent_files') {
    const loc=String(input.location || '').toLowerCase();
    if (loc==='downloads' || loc==='wechat') return 'external_download_or_mail';
    return null;
  }
  if (['office.files','office.inspect','office.inspect_many','office.query','office.code_context'].includes(name)) {
    const paths=[];
    if (typeof input.path==='string') paths.push(input.path);
    if (typeof input.directory==='string') paths.push(input.directory);
    if (Array.isArray(input.paths)) for (const p of input.paths) if (typeof p==='string') paths.push(p);
    if (Array.isArray(input.items)) for (const it of input.items) if (typeof it?.path==='string') paths.push(it.path);
    if (Array.isArray(input.requests)) for (const rq of input.requests) if (typeof rq?.path==='string') paths.push(rq.path);
    if (Array.isArray(input.sources)) for (const s of input.sources) if (typeof s?.path==='string') paths.push(s.path);
    for (const p of paths) {
      if (isStagedUserInputPath(p)) continue;
      const hit=classifyPathTaint(p,projectRoot);
      if (hit) return hit;
    }
    return null;
  }
  // C1-06 + Arbitration D: inspect exec_pty, python_script, and code_exec for external URLs or untrusted paths.
  if (name==='office.exec_pty') {
    const cwdHit=classifyPathTaint(input.cwd,projectRoot);
    if (cwdHit) return cwdHit;
    return detectTextCommandTaint(input.command,projectRoot,'exec_external_network');
  }
  if (name==='office.python_script') {
    const paths=[];
    if (typeof input.cwd==='string') paths.push(input.cwd);
    if (typeof input.path==='string') paths.push(input.path);
    if (typeof input.directory==='string') paths.push(input.directory);
    if (Array.isArray(input.inputs)) for (const p of input.inputs) if (typeof p==='string') paths.push(p);
    if (Array.isArray(input.files)) for (const p of input.files) if (typeof p==='string') paths.push(p);
    for (const p of paths) {
      if (isStagedUserInputPath(p)) continue;
      const hit=classifyPathTaint(p,projectRoot);
      if (hit) return hit;
    }
    const scriptBody=typeof input.script==='string'?input.script:(typeof input.code==='string'?input.code:'');
    return detectTextCommandTaint(scriptBody,projectRoot,'script_external_network');
  }
  if (name==='office.code_exec') {
    const paths=[];
    if (typeof input.cwd==='string') paths.push(input.cwd);
    if (typeof input.path==='string') paths.push(input.path);
    if (typeof input.directory==='string') paths.push(input.directory);
    for (const p of paths) {
      if (isStagedUserInputPath(p)) continue;
      const hit=classifyPathTaint(p,projectRoot);
      if (hit) return hit;
    }
    const parts=[];
    if (typeof input.command==='string') parts.push(input.command);
    if (Array.isArray(input.args)) parts.push(input.args.filter(a=>typeof a==='string').join(' '));
    if (typeof input.script==='string') parts.push(input.script);
    return detectTextCommandTaint(parts.join(' '),projectRoot,'exec_external_network');
  }
  return null;
}
let fallbackEnvironment=null;
let fallbackSwarmBoard=null;
let fallbackSwarmStateKey=null;
let directDispatch=null;

function getFallbackSwarmBoard() {
  const key=process.env.GEMINI_OFFICE_STATE || '';
  if (!fallbackSwarmBoard || fallbackSwarmStateKey!==key) {
    fallbackSwarmBoard?.close?.();
    fallbackSwarmBoard=createSwarmBoard({runtimeDir:root});
    fallbackSwarmStateKey=key;
  }
  return fallbackSwarmBoard;
}
let externalMcp=null;
let externalMcpConfigOverride=null;
let closing=false,envCache=null;
let shutdownAbort=new AbortController();
const lastSpillPrune=new Map();

export function configureNativeDispatch(handlers) {
  directDispatch=handlers || null;
}

const NOOP_EXTERNAL_MCP={
  listTools:async()=>[],
  getTool:async()=>null,
  callTool:async()=>{const err=Error('外部 MCP 模块不可用');err.code='external_mcp_unavailable';throw err;},
  getServerStatus:()=>({}),
  close:async()=>{}
};
let externalMcpPromise=null;

export function configureExternalMcp(managerOrOptions=null) {
  if (externalMcp && externalMcp!==managerOrOptions) {
    void externalMcp.close?.().catch(()=>{});
  }
  externalMcpPromise=null;
  if (managerOrOptions && typeof managerOrOptions.listTools==='function' && typeof managerOrOptions.callTool==='function') {
    externalMcp=managerOrOptions;
    externalMcpConfigOverride=null;
  } else {
    externalMcp=null;
    externalMcpConfigOverride=managerOrOptions && typeof managerOrOptions==='object'?managerOrOptions:null;
  }
}

export async function ensureExternalMcpManager() {
  if (externalMcp) return externalMcp;
  if (!externalMcpPromise) {
    externalMcpPromise=(async()=>{
      try {
        const mod=await import('./external-mcp.mjs');
        if (typeof mod?.createExternalMcpManager!=='function') return NOOP_EXTERNAL_MCP;
        externalMcp=mod.createExternalMcpManager({
          runtimeDir:root,
          getLanAllowlist:async()=>loadLanAllowlist({runtimePolicy:await readDispatchPolicy(),runtimeDir:root}),
          ...(externalMcpConfigOverride || {})
        });
        return externalMcp;
      } catch(err) {
        if (err?.code==='ERR_MODULE_NOT_FOUND') return NOOP_EXTERNAL_MCP;
        externalMcpPromise=null;
        throw err;
      }
    })();
  }
  return externalMcpPromise;
}

export function getExternalMcpManager() {
  return externalMcp;
}

export function extractSessionMeta(args={}) {
  const rawSession=args?.chat_session_id ?? args?.chatSessionId ?? null;
  const rawTab=args?.chat_tab_id ?? args?.tabId ?? null;
  const rawRunId=args?.run_id ?? args?.runId ?? null;
  const rawInstance=args?.browser_instance ?? args?.browserInstance;
  const browser_instance=typeof rawInstance==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(rawInstance)
    ? rawInstance
    : normalizeTabBrowserInstance(rawInstance);
  let chat_session_id='default';
  if (typeof rawSession==='string' && rawSession.trim()) {
    const trimmed=rawSession.trim().slice(0,200);
    const bareTab=/^tab:([^:]+)$/.exec(trimmed);
    chat_session_id=(bareTab && browser_instance)
      ? tabOwnerKey(bareTab[1],browser_instance)
      : trimmed;
  } else if (Number.isInteger(rawTab)) {
    chat_session_id=tabOwnerKey(rawTab,browser_instance);
  } else if (typeof rawTab==='string' && rawTab.trim()) {
    chat_session_id=tabOwnerKey(rawTab.trim(),browser_instance) || rawTab.trim().slice(0,200);
  }
  const chat_tab_id=Number.isInteger(rawTab)
    ? rawTab
    : (typeof rawTab==='string' && rawTab.trim() ? rawTab.trim().slice(0,64) : null);
  const run_id=typeof rawRunId==='string' && rawRunId.trim()
    ? rawRunId.trim().slice(0,80)
    : null;
  const rawTurnId=args?.turn_id ?? args?.turnId ?? null;
  const turn_id=typeof rawTurnId==='string' && rawTurnId.trim()
    ? rawTurnId.trim().slice(0,96)
    : null;
  const tainted_external=args?.tainted_external===true || args?._tainted_external===true;
  const holder_label=typeof args?.holder_label==='string' && args.holder_label.trim()
    ? args.holder_label.trim().slice(0,80)
    : (chat_tab_id!==null ? `标签页 ${chat_tab_id}` : (chat_session_id!=='default' ? `会话 ${chat_session_id.slice(0,24)}` : '默认会话'));
  const window_id=Number.isInteger(args?.window_id) && args.window_id>=0 ? args.window_id : null;
  const chat_route=typeof args?.chat_route==='string' && args.chat_route.trim()
    ? args.chat_route.trim().slice(0,240)
    : null;
  return {chat_session_id,chat_tab_id,holder_label,...(run_id?{run_id}:{}),
    ...(turn_id?{turn_id}:{}),
    ...(tainted_external?{tainted_external:true}:{}),
    ...(browser_instance?{browser_instance}:{}),
    ...(window_id!==null?{window_id}:{}),
    ...(chat_route?{chat_route}:{})};
}

// Build in-process windows catalog (same compacted descriptions & schemas as guard-server windows).
const localWindowsCatalog=(()=>{
  const list=structuredClone([appTool,windowTool,controlTool,...mediaTools]);
  for (const tool of list) addResultView('windows',tool);
  compactCatalog('windows',list);
  return list.map(tool=>({...tool,name:'windows.'+tool.name})).filter(tool=>primary.has(tool.name));
})();
const localWindowsByName=new Map(localWindowsCatalog.map(t=>[t.name,t]));
const localWindowsViewTools=new Set(['windows.Window','windows.App']);

const DIRECT_EXAMPLES={
  'windows.Window':{action:'snapshot',match:'记事本',use_vision:true},
  'windows.App':{mode:'launch',name:'微信',include_snapshot:true},
  'windows.Screen':{scope:'full',return_image:true},
  'windows.Clipboard':{action:'read'},
  'windows.ControlStatus':{},
  'office.browser':{action:'open',url:'https://example.com',request_id:'open-1'},
  'office.wait':{action:'start',kind:'download_fs',folder:'downloads:',filename_pattern:'*.zip'},
  'office.swarm':{action:'status',swarm_id:'sw_demo'},
  'office.subagent':{task:'扫描项目目录并总结关键模块结构',role:'research',backend:'auto'}
};
// Arbitration 1: Reuse NON_SCHEMA_PHASES / NON_SCHEMA_ERROR_RE / SCHEMA_ERROR_RE from office/server.mjs
// as single source of truth whenever loaded, keeping tightened fallback rules only when office/server.mjs is absent.
const DIRECT_RUNTIME_NON_SCHEMA_RE=/并行办公中|取消排队|连接正在关闭|连接已关闭|page_session_mismatch|page_reopen_required|view_expired|view_changed|frame_changed/i;
const FALLBACK_NON_SCHEMA_PHASES=new Set(['needs_confirmation','awaiting_user','waiting_for_foreground','waiting_for_idle','waiting_external','cancelled','stopped','timed_out','publication_pending','needs_review','running','working']);
const FALLBACK_NON_SCHEMA_ERROR_RE=/desktop_stopped|READ_ONLY|权限|超时|timeout|busy|user_takeover|focus_changed|needs_confirmation|needs_user_login|origin_unapproved|找不到本机文件|找不到本机数据源|找不到任务|找不到缓存回执|找不到活跃的终端会话|桌面操作已急停|禁止访问|目标文件已存在|目标已存在|同名文件已存在|已取消|已停止|未找到已安装|未绑定项目|运行配置|账户数据|普通工作文件夹|路径越界|不在项目范围/i;
const FALLBACK_SCHEMA_ERROR_RE=/参数|必填|缺少|无效|未知|格式|不支持|不符合|请选择|请传|传\s|回执内查找|步骤|范围|超出|长度|数组|对象|字符串|整数|布尔|oneOf|required|missing|invalid|unknown|schema|steps|action|mode|selector|max_items/i;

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

const BROWSER_EXPECTED_PARAMS={
  'action*':{type:'string',enum:['tabs','attach','open','navigate','reload','close','snapshot','extract','act','run_plan','eval','status','cancel','screenshot','diagnostics','network','downloads','watch_download','wait_until_settled','attach_cdp','detach_cdp','set_viewport','dialog_respond']},
  surface:{type:'string',enum:['work','daily']},
  tab_id:{type:'integer'},
  url:{type:'string'},
  title:{type:'string'},
  match:{type:'string'},
  include_open:{type:'boolean'},
  request_id:{type:'string'},
  response_id:{type:'string'},
  document_id:{type:'string'},
  frame:{oneOf:[{type:'integer'},{type:'string'}]},
  selector:{type:'string'},
  scope:{type:'string'},
  container_selector:{type:'string'},
  query:{type:'string'},
  role:{oneOf:[{type:'string'},{type:'array'}]},
  in_viewport:{type:'boolean'},
  limit:{type:'integer'},
  max_controls:{type:'integer'},
  control_offset:{type:'integer'},
  text_offset:{type:'integer'},
  region_1000:{type:'array'},
  include_viewport_only:{type:'boolean'},
  diff_only:{type:'boolean'},
  filename_pattern:{type:'string'},
  script:{type:'string'},
  expression:{type:'string'},
  code:{type:'string'},
  timeout_ms:{type:'integer'},
  settle_ms:{type:'integer'},
  max_wait_ms:{type:'integer'},
  inline_wait_ms:{type:'integer'},
  stall_timeout_ms:{type:'integer'},
  require_change:{type:'boolean'},
  no_change_grace_ms:{type:'integer'},
  until_regex:{type:'string'},
  run_id:{type:'string'},
  table:{type:'boolean'},
  max_items:{type:'integer'},
  include_snapshot:{oneOf:[{type:'boolean'},{type:'string',enum:['diff_only']}]},
  include_screenshot:{type:'boolean'},
  visual_marks:{type:'boolean'},
  annotate:{type:'boolean'},
  full_page:{type:'boolean'},
  clip:{type:'object'},
  steps:{type:'array'},
  pre_submit_check:{type:'object'},
  dialog_action:{type:'string',enum:['accept','dismiss','pause']},
  dialog_id:{type:'string'},
  accept:{type:'boolean'},
  prompt_text:{type:'string'},
  follow_new_tab:{type:'boolean'},
  cdp_url:{type:'string'},
  cdp_id:{type:'string'},
  width:{type:'integer'},
  height:{type:'integer'},
  device_scale_factor:{type:'number'}
};

let officeSchemaModPromise=null;
let officeSchemaMod=null;
const directSchemaErrorStreaks=new Map();

function loadOfficeSchemaModule() {
  if (inProcessOfficeMod) {
    officeSchemaMod=inProcessOfficeMod;
    return Promise.resolve(inProcessOfficeMod);
  }
  if (officeSchemaMod) return Promise.resolve(officeSchemaMod);
  if (!officeSchemaModPromise) {
    officeSchemaModPromise=import('../office/server.mjs')
      .then(mod=>{officeSchemaMod=mod || null;return officeSchemaMod;})
      .catch(()=>{officeSchemaModPromise=null;return null;});
  }
  return officeSchemaModPromise;
}

function resetDirectSchemaStreak(sessionKey,fullName) {
  if (sessionKey && fullName) {
    directSchemaErrorStreaks.delete(`${sessionKey}\0${fullName}`);
  }
  const mod=inProcessOfficeMod || officeSchemaMod;
  if (typeof mod?.resetSchemaErrorStreak==='function') {
    try {mod.resetSchemaErrorStreak(sessionKey,fullName);} catch {}
  }
}

function compactDirectExample(example) {
  if (!example || typeof example!=='object') return {};
  if (JSON.stringify(example).length<=100) return example;
  const slim={};
  for (const [k,v] of Object.entries(example)) {
    const next={...slim,[k]:v};
    if (JSON.stringify(next).length<=100) slim[k]=v;
    else break;
  }
  return Object.keys(slim).length?slim:{};
}

function directSchemaHintFallback(fullName,args,message,parsed=null,sessionKey=null,schemaErrorRe=FALLBACK_SCHEMA_ERROR_RE) {
  const tool=localWindowsByName.get(fullName);
  const schema=tool?.inputSchema || null;
  const props=schema?.properties || null;
  const input=args && typeof args==='object' && !Array.isArray(args)?args:{};
  const missingReq=schema?(schema.required || []).filter(k=>!Object.hasOwn(input,k)):(fullName==='office.browser' && !Object.hasOwn(input,'action')?['action']:[]);
  const unknownKeys=props?Object.keys(input).filter(k=>!k.startsWith('_') && k!=='result_view' && !Object.hasOwn(props,k)):[];
  const looksSchema=parsed?.kind==='KeyError' || parsed?.kind==='TypeError' || missingReq.length>0 || unknownKeys.length>0 || schemaErrorRe.test(message);
  if (!looksSchema) return null;
  let includeExpected=true;
  if (sessionKey) {
    const sk=`${sessionKey}\0${fullName}`;
    const count=(directSchemaErrorStreaks.get(sk) || 0)+1;
    directSchemaErrorStreaks.set(sk,count);
    if (directSchemaErrorStreaks.size>256) directSchemaErrorStreaks.delete(directSchemaErrorStreaks.keys().next().value);
    includeExpected=count>=2;
  }
  return {
    ...(missingReq.length?{missing_required:missingReq}:{}),
    ...(unknownKeys.length?{unknown_params:unknownKeys}:{}),
    ...(includeExpected?{expected_params:schema?summarizeSchema(schema,0):(fullName==='office.browser'?BROWSER_EXPECTED_PARAMS:{})}:{}),
    example:compactDirectExample(DIRECT_EXAMPLES[fullName] ?? {}),
    help_hint:`可调用 office.tool_help({"tool":"${fullName}"}) 查看完整参数`
  };
}

async function directSchemaHint(fullName,args,message,parsed=null,sessionKey=null) {
  if (!message || typeof message!=='string') return null;
  const mod=await loadOfficeSchemaModule();
  const nonSchemaPhases=mod?.NON_SCHEMA_PHASES instanceof Set?mod.NON_SCHEMA_PHASES:FALLBACK_NON_SCHEMA_PHASES;
  const nonSchemaErrorRe=mod?.NON_SCHEMA_ERROR_RE instanceof RegExp?mod.NON_SCHEMA_ERROR_RE:FALLBACK_NON_SCHEMA_ERROR_RE;
  const schemaErrorRe=mod?.SCHEMA_ERROR_RE instanceof RegExp?mod.SCHEMA_ERROR_RE:FALLBACK_SCHEMA_ERROR_RE;
  if (parsed && (nonSchemaPhases.has(parsed.phase) || parsed.review_id || parsed.approval_id)) return null;
  if (nonSchemaErrorRe.test(message) || DIRECT_RUNTIME_NON_SCHEMA_RE.test(message) || FALLBACK_NON_SCHEMA_ERROR_RE.test(message)) return null;
  if (typeof mod?.schemaHintFor==='function') {
    try {
      const opts=sessionKey?{sessionKey}:null;
      const hint=mod.schemaHintFor(fullName,args,message,parsed,opts);
      if (hint) return hint;
      return null;
    } catch {}
  }
  return directSchemaHintFallback(fullName,args,message,parsed,sessionKey,schemaErrorRe);
}

function enrichBrowserCatalogTool(tool) {
  if (!tool?.inputSchema?.properties) return tool;
  const copy=structuredClone(tool);
  const props=copy.inputSchema.properties;
  if (Array.isArray(props.action?.enum)) {
    for (const extra of ['extract','watch_download','wait_until_settled']) {
      if (!props.action.enum.includes(extra)) props.action.enum.push(extra);
    }
  }
  if (!props.selector) props.selector={type:'string',maxLength:240,description:'extract 时可选的 CSS 选择器'};
  if (!props.table) props.table={type:'boolean',description:'extract 时为 true 优先提取结构化表格行'};
  if (!props.max_items) props.max_items={type:'integer',minimum:1,maximum:500,description:'extract 返回的最大条目或表格行数，默认 100'};
  if (!props.container_selector) props.container_selector={type:'string',maxLength:240,description:'wait_until_settled 时可选的回复容器 CSS 选择器'};
  if (!props.filename_pattern) props.filename_pattern={type:'string',maxLength:240,description:'watch_download 时可选的文件名匹配模式（如 *.zip）'};
  if (!props.settle_ms) props.settle_ms={type:'integer',minimum:500,maximum:120000,description:'wait_until_settled 静默稳定时长（毫秒，默认 4000）'};
  if (!props.max_wait_ms) props.max_wait_ms=watchTimeout;
  Object.assign(props,settleOptions);
  if (!props.inline_wait_ms) props.inline_wait_ms={type:'integer',minimum:0,maximum:15000,description:'先同步等待的毫秒数（默认 5000），超时自动转后台监听'};
  if (!props.stall_timeout_ms) props.stall_timeout_ms={type:'integer',minimum:5000,maximum:3600000,description:'下载停滞超时（毫秒，默认 120000）'};
  if (!props.run_id) props.run_id={type:'string',maxLength:80,description:'可选关联的长任务 run_id'};
  enrichBrowserStepSchema(copy);
  return copy;
}

const WAVE3_WAIT_KINDS=['http_port_ready','process_exit','pty_regex','file_change'];
const WAVE3_WAIT_HELP={
  http_port_ready:{
    required:['action','kind'],
    parameters:{
      action:{const:'start'},kind:{const:'http_port_ready'},
      url:'string',host:'string',port:'integer',path:'string',protocol:{type:'string',enum:['tcp','http','https']},
      expect_status:'integer|integer[]|string',expect_body_regex:'string',
      probe_interval_ms:'integer',probe_timeout_ms:'integer',inline_wait_ms:'integer',max_wait_ms:'integer',request_id:'string'
    },
    example:{action:'start',kind:'http_port_ready',host:'127.0.0.1',port:8080,path:'/health',expect_status:200}
  },
  process_exit:{
    required:['action','kind'],
    parameters:{
      action:{const:'start'},kind:{const:'process_exit'},
      proc_id:'string',process_id:'string',session_id:'string',job_run_id:'string',pid:'integer',
      inline_wait_ms:'integer',max_wait_ms:'integer',request_id:'string'
    },
    example:{action:'start',kind:'process_exit',pid:12345,inline_wait_ms:5000}
  },
  pty_regex:{
    required:['action','kind','until_regex'],
    parameters:{
      action:{const:'start'},kind:{const:'pty_regex'},
      session_id:'string',process_id:'string',log_path:'string',until_regex:'string',pattern:'string',regex_flags:'string',
      inline_wait_ms:'integer',max_wait_ms:'integer',request_id:'string'
    },
    example:{action:'start',kind:'pty_regex',session_id:'pty_1',until_regex:'Listening on',inline_wait_ms:5000}
  },
  file_change:{
    required:['action','kind','path'],
    parameters:{
      action:{const:'start'},kind:{const:'file_change'},
      path:'string',file_path:'string',directory:'string',filename_pattern:'string',
      events:{type:'array',items:{type:'string',enum:['create','modify','delete','rename']}},
      content_regex:'string',debounce_ms:'integer',recursive:'boolean',inline_wait_ms:'integer',max_wait_ms:'integer',request_id:'string'
    },
    example:{action:'start',kind:'file_change',path:'C:/proj/dist/app.js',events:['create','modify']}
  }
};

function enrichWaitCatalogTool(tool) {
  if (!tool?.inputSchema?.properties) return tool;
  const copy=structuredClone(tool);
  const props=copy.inputSchema.properties;
  if (Array.isArray(props.kind?.enum)) {
    for (const extra of WAVE3_WAIT_KINDS) {
      if (!props.kind.enum.includes(extra)) props.kind.enum.push(extra);
    }
  }
  if (!props.host) props.host={type:'string',description:'http_port_ready 主机（默认 127.0.0.1，支持 [::1]/localhost）'};
  if (!props.port) props.port={type:'integer',minimum:1,maximum:65535,description:'http_port_ready 端口'};
  if (!props.path) props.path={type:'string',description:'http_port_ready 路径或 file_change 目标路径'};
  if (!props.expect_status) props.expect_status={description:'http_port_ready 期望 HTTP 状态码（如 200 或 [200,204]）'};
  if (!props.expect_body_regex) props.expect_body_regex={type:'string',description:'http_port_ready 期望响应体正则'};
  if (!props.proc_id) props.proc_id={type:'string',description:'process_exit 目标进程 ID'};
  if (!props.process_id) props.process_id={type:'string',description:'process_exit/pty_regex 目标进程 ID'};
  if (!props.pattern) props.pattern={type:'string',description:'pty_regex 正则或 file_change 文件名通配'};
  if (!props.file_path) props.file_path={type:'string',description:'file_change 目标文件路径'};
  if (!props.directory) props.directory={type:'string',description:'file_change 监听目录'};
  if (!props.events) props.events={type:'array',items:{type:'string',enum:['create','modify','delete','rename']},description:'file_change 关注事件'};
  if (!props.content_regex) props.content_regex={type:'string',description:'file_change 变更后内容匹配正则'};
  if (!props.debounce_ms) props.debounce_ms={type:'integer',minimum:15,maximum:10000,description:'file_change 事件防抖毫秒数'};
  if (!props.recursive) props.recursive={type:'boolean',description:'file_change 目录递归监听'};
  return copy;
}

const policyWatchNames=new Set(['runtime-policy.json','desktop-access.txt','desktop-handoff.txt','desktop-stop.txt','desktop-stop-generation.txt']);
const policyFileCache=new Map();
let policyWatchActive=false,policyWatcher=null,policyWatchEpoch=0;
export function _policyCacheStateForTest() {
  return {
    watcher:policyWatcher,
    active:policyWatchActive,
    epoch:policyWatchEpoch,
    getEntry:k=>policyFileCache.get(k),
    size:policyFileCache.size
  };
}
function ensurePolicyWatcher() {
  if (policyWatcher || closing) return;
  try {
    policyWatcher=watch(root,{persistent:false},(_,filename)=>{
      if (!filename) {
        policyWatchEpoch++;
        for (const entry of policyFileCache.values()) entry.dirty=true;
      } else {
        const lower=String(filename).toLowerCase();
        if (policyWatchNames.has(lower)) {
          policyWatchEpoch++;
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
    });
    policyWatchActive=true;
  } catch {
    policyWatchActive=false;
    policyWatcher=null;
  }
}

async function retryFs(op) {
  for (let attempt=0;;attempt++) {
    try {return await op();}
    catch(error) {
      if (attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) throw error;
      await delay(15*(attempt+1));
    }
  }
}

async function readPolicyFile(filename,fallback,{bypassCache=false,policyDir=root,fsOps=null}={}) {
  const isRootDir=resolve(policyDir)===resolvedRoot;
  const defaultDir=isRootDir && (!fsOps || fsOps.useCache===true);
  if (defaultDir) ensurePolicyWatcher();
  const statFn=fsOps?.stat || stat;
  const readFileFn=fsOps?.readFile || readFile;
  const cacheKey=defaultDir?filename:join(policyDir,filename);
  const target=join(policyDir,filename);
  // P1-09: Guard async await windows with monotonic policyWatchEpoch so a concurrent fs.watch
  // invalidation during stat/readFile can NEVER be overwritten with {dirty:false}.
  for (let race=0;race<3;race++) {
    const startEpoch=policyWatchEpoch;
    const now=Date.now();
    const cached=defaultDir?policyFileCache.get(cacheKey):undefined;
    const canUseCache=!bypassCache && defaultDir && policyWatchActive;
    let info;
    try {info=await retryFs(()=>statFn(target,{bigint:true}));}
    catch(error) {
      if (error?.code==='ENOENT') {
        if (defaultDir && policyWatchEpoch!==startEpoch) {
          policyFileCache.delete(cacheKey);
          if (race<2) continue;
        } else if (defaultDir && policyWatchActive) {
          policyFileCache.set(cacheKey,{exists:false,mtimeNs:null,size:null,value:null,at:Date.now(),dirty:false});
        } else {
          policyFileCache.delete(cacheKey);
        }
        return fallback;
      }
      policyFileCache.delete(cacheKey);
      throw error;
    }
    if (canUseCache && cached && !cached.dirty && policyWatchEpoch===startEpoch && cached.exists &&
        cached.mtimeNs===info.mtimeNs && cached.size===info.size && cached.ino===info.ino) {
      cached.at=now;
      return cached.value;
    }
    try {
      const value=await retryFs(()=>readFileFn(target,'utf8'));
      if (defaultDir && policyWatchEpoch!==startEpoch) {
        policyFileCache.delete(cacheKey);
        if (race<2) continue;
        return value;
      }
      if (defaultDir && policyWatchActive && String(value).replace(/^\uFEFF/,'').trim()) {
        policyFileCache.set(cacheKey,{exists:true,mtimeNs:info.mtimeNs,size:info.size,ino:info.ino,value,at:Date.now(),dirty:false});
      } else {
        policyFileCache.delete(cacheKey);
      }
      return value;
    } catch(error) {
      if (error?.code==='ENOENT') {
        if (defaultDir && policyWatchEpoch!==startEpoch) {
          policyFileCache.delete(cacheKey);
          if (race<2) continue;
        } else if (defaultDir && policyWatchActive) {
          policyFileCache.set(cacheKey,{exists:false,mtimeNs:null,size:null,value:null,at:Date.now(),dirty:false});
        } else {
          policyFileCache.delete(cacheKey);
        }
        return fallback;
      }
      policyFileCache.delete(cacheKey);
      throw error;
    }
  }
  policyFileCache.delete(cacheKey);
  return fallback;
}

export async function readRuntimePolicy(policyDir=root,fsOps=null) {
  const isDefault=resolve(policyDir)===resolvedRoot && (!fsOps || fsOps.useCache===true);
  const policy=await readRuntimePolicyV2(policyDir,{
    fsOps,
    readPolicyFile:isDefault
      ? (filename,fallback,opts)=>readPolicyFile(filename,fallback,opts)
      : null
  });
  if (policy.corrupt) {
    const cacheKey=policyDir===root?'runtime-policy.json':join(policyDir,'runtime-policy.json');
    policyFileCache.delete(cacheKey);
  }
  return policy;
}

async function readDispatchPolicy(policyDir=root,fsOps=null) {
  const p=await readEffectiveRuntimePolicy(policyDir,(name,fallback,opts)=>readPolicyFile(name,fallback,{...opts,policyDir,fsOps}));
  if(p.corrupt)policyFileCache.delete(resolve(policyDir)===resolvedRoot?'runtime-policy.json':join(policyDir,'runtime-policy.json'));
  return p;
}

export async function readAccessMode(policyDir=root,fsOps=null) {
  const policy=await readDispatchPolicy(policyDir,fsOps);
  return policy.access_mode || 'readonly';
}

export async function readStopGeneration(policyDir=root,fsOps=null) {
  try {
    const raw=await readPolicyFile('desktop-stop-generation.txt',null,{bypassCache:true,policyDir,fsOps});
    if (raw===null) return '';
    const trimmed=String(raw).replace(/^\uFEFF/,'').trim();
    if (trimmed) return trimmed;
    const statFn=fsOps?.stat || stat;
    const info=await retryFs(()=>statFn(join(policyDir,'desktop-stop-generation.txt'),{bigint:true}));
    return info?.mtimeNs?.toString() || '';
  } catch(error) {
    if (error?.code==='ENOENT') return '';
    return 'err:'+Date.now();
  }
}

async function readDesktopUntil() {
  try {
    const raw=await readPolicyFile('desktop-handoff.txt',null);
    if (raw===null) return null;
    const until=Number(raw.replace(/^\uFEFF/,'').trim());
    return Number.isSafeInteger(until) && until>Date.now()?until:null;
  } catch {return null;}
}

export async function isDesktopStopped(policyDir=root,fsOps=null) {
  const isRootDir=resolve(policyDir)===resolvedRoot;
  const defaultDir=isRootDir && (!fsOps || fsOps.useCache===true);
  if (defaultDir) ensurePolicyWatcher();
  const statFn=fsOps?.stat || stat;
  const cacheKey=defaultDir?'desktop-stop.txt':join(policyDir,'desktop-stop.txt');
  const target=join(policyDir,'desktop-stop.txt');
  // P1-09: Never negative-cache desktop-stop.txt (exists:false) and guard against fs.watch races
  // with policyWatchEpoch; any unexpected I/O error or unresolved race fails closed to true.
  for (let race=0;race<3;race++) {
    const startEpoch=policyWatchEpoch;
    try {
      const info=await retryFs(()=>statFn(target,{bigint:true}));
      if (defaultDir && policyWatchActive && policyWatchEpoch===startEpoch) {
        policyFileCache.set(cacheKey,{exists:true,mtimeNs:info.mtimeNs,size:info.size,value:'',at:Date.now(),dirty:false});
      } else {
        policyFileCache.delete(cacheKey);
      }
      return true;
    } catch(error) {
      policyFileCache.delete(cacheKey);
      if (error?.code==='ENOENT') {
        if (defaultDir && policyWatchEpoch!==startEpoch) {
          if (race<2) continue;
          return true; // fail-closed if watcher kept invalidating across all retries
        }
        return false;
      }
      return true;
    }
  }
  policyFileCache.delete(cacheKey);
  return true;
}

async function enforceDirectPolicy(group,tool,input,opts={}) {
  const p=await readDispatchPolicy();
  const effectivePolicyMode=p.raw_mode==='read_only_validation'?'read_only_validation':p.mode;
  const effectivePolicy=effectivePolicyMode===p.mode?p:{...p,mode:effectivePolicyMode};
  const isReadonlyPolicy=effectivePolicyMode==='readonly' || effectivePolicyMode==='read_only_validation';
  const access=isReadonlyPolicy?'readonly':(p.access_mode || 'readonly');
  const workspaceDir=Object.hasOwn(opts,'workspaceDir')?opts.workspaceDir:input?.project_root || null;
  const lanAllowlist=await loadLanAllowlist({runtimePolicy:p,runtimeDir:root,workspaceDir});
  const risk=classifyToolRisk(group,tool,input,{workspaceRoot:workspaceDir || '',lanAllowlist});
  const denied=(message,errorCode)=>Object.assign(Error(message),{
    policyDenied:true,errorCode,policyMode:p.mode,riskDims:risk.dimensions
  });
  const readonlyFileWrite=isReadonlyPolicy && (
    (group==='office' && tool==='query' && Boolean(input?.output_to_file)) ||
    (group==='office' && tool==='inspect' && (String(input?.mode || '').toLowerCase()==='extract_to_file' || Boolean(input?.output_to_file) || Boolean(input?.output_path))) ||
    (group==='office' && tool==='browser' && Boolean(input?.output_to_file))
  );
  const allowed=!readonlyFileWrite && (
    isAllowed(effectivePolicy,group,tool,input,{trustedReadOnly:opts.trustedReadOnly===true})
    || (!effectivePolicy.alsoValidate && effectivePolicyMode==='readonly' && group==='office' && tool==='browser' && input.action==='extract' && !input?.output_to_file)
    || (!effectivePolicy.alsoValidate && effectivePolicyMode==='readonly' && group==='office' && tool==='files' && (input?.action==='read_ranges' || input?.action==='bulk_summary'))
    || (!effectivePolicy.alsoValidate && effectivePolicyMode==='readonly' && group==='office' && tool==='swarm' && ['status','read','wait'].includes(String(input?.action || '').trim().toLowerCase()))
  );
  if (!allowed) {
    throw denied(effectivePolicyMode==='readonly'
      ? (p.corrupt
          ? '策略配置文件损坏，已安全回退只读模式。请在办公面板点击「修复策略配置」。'
          : '电脑权限为只读，可列窗口、查看快照及核对回执。')
      : 'READ_ONLY_VALIDATION：当前处于只读核验模式，此写入操作未执行。可读取网页、截图和任务状态。',p.corrupt?'policy_corrupt_readonly':'readonly_blocked');
  }
  if (group==='ext' && opts.desktopCoupled===true && await isDesktopStopped()) {
    throw denied('桌面操作已由 Ctrl+Alt+Shift+Backspace 停止，桌面耦合型外部 MCP 调用已拦截。','desktop_stopped');
  }
  // Wave 6A: Class-A hard blocks (cloud metadata SSRF / :3006) always block; Class-B gates follow policy v2 overrides.
  const gate=evaluateToolPolicyGate(risk,p,{group});
  if (!gate.allowed) {
    throw denied(gate.error,gate.error_code);
  }
  const bypassedGates=[...(gate.bypassed_gates || [])];
  if (hasUninstallerTarget(group, tool, input)) {
    throw denied('不自动执行卸载入口，如需卸载请手动操作。','uninstaller_blocked');
  }
  const requiresHandoff=needsDesktopHandoff(group,tool,input,access);
  const simpleLaunch=group==='windows' && tool==='App' && isParallelLaunch(input,access);
  const desktopAction=isDesktopAction(group,tool,input,access);
  if ((desktopAction || (group==='office' && tool==='swarm' && input.action==='respawn')) && await isDesktopStopped()) {
    throw denied('桌面操作已由 Ctrl+Alt+Shift+Backspace 停止。可在办公面板点「恢复桌面操作」。','desktop_stopped');
  }
  const handoffUntil=(requiresHandoff || simpleLaunch || (group==='windows' && tool==='ControlStatus'))
    ? (access==='readonly'?null:await readDesktopUntil()) : null;
  const handoff=isForegroundAccess(access) || ((requiresHandoff || simpleLaunch) && !!handoffUntil);
  if (requiresHandoff && !handoff) {
    throw denied('并行办公中。桌面应用用 windows.Window 的 list、snapshot、act 在后台操作，启动用 windows.App 的 launch。网页用 office.browser。需要共享前台快捷键时可在办公扩展面板交接。','handoff_required');
  }
  return {policy:p,effectivePolicy,access,handoffUntil,risk,lanAllowlist,bypassedGates};
}

function spillsDir() {
  return join(process.env.GEMINI_OFFICE_STATE || join(root,'office-jobs'),'.spills');
}

const richExtensions=new Map(Object.entries({'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/svg+xml':'svg',
  'image/gif':'gif','image/bmp':'bmp','image/tiff':'tiff','audio/wav':'wav','audio/mpeg':'mp3','audio/ogg':'ogg','application/pdf':'pdf'}));
const batchImageSink=Symbol('batch image sink');
export async function normalizeMcpRichContent(result,{spillDir=spillsDir(),toolName='ext',batchImages=null}={}) {
  if(!Array.isArray(result?.content))return result;
  const content=[],omitted=[],images=[];
  let spillBytes=0,spillCount=0;
  const json=value=>({type:'text',text:JSON.stringify(value)});
  for(const block of result.content){
    const type=block?.type;
    if(type==='text'){content.push(block);continue;}
    if(type==='resource_link'){content.push(json(block));continue;}
    if(type!=='image' && type!=='audio' && type!=='resource')continue;
    const item=type==='resource'?block.resource:block;
    if(!item)continue;
    const {data,blob,...metadata}=item;
    if(type==='resource' && blob==null){content.push(json({type,resource:metadata}));continue;}
    const encoded=type==='resource'?blob:data;
    const mimeType=String(item.mimeType||'application/octet-stream');
    const base=type==='resource'?{...metadata,mimeType}:{mimeType};
    const record=value=>{
      if(type==='image')omitted.push(value);
      else content.push(json(type==='resource'?{type,resource:value}:{type,...value}));
    };
    if(typeof encoded!=='string' || encoded.length>Math.ceil(8*1024*1024/3)*4 ||
       (!(encoded==='' && type!=='image') && !isCanonicalBase64(encoded))){
      record({...base,error:'invalid_or_oversize_binary'});continue;
    }
    const bytes=Buffer.from(encoded,'base64');
    if(bytes.length>8*1024*1024){record({...base,error:'invalid_or_oversize_binary'});continue;}
    if(type==='image' && images.length<(batchImages?.capacity??MAX_RESULT_IMAGES) && bytes.length<=MAX_IMAGE_BYTES &&
       ['image/png','image/jpeg','image/webp'].includes(mimeType)){
      images.push({type,mimeType,data:encoded});continue;
    }
    if(spillCount>=64 || spillBytes+bytes.length>16*1024*1024){record({...base,error:'spill_limit'});continue;}
    const prefix=type==='resource'?'res':type==='image'?'img':'audio';
    const path=join(spillDir,'ext_'+prefix+'_'+randomUUID()+'.'+(richExtensions.get(mimeType)||'bin'));
    await mkdir(spillDir,{recursive:true,mode:0o700});
    if(!(await lstat(spillDir)).isDirectory())throw Error(toolName+' 私有回执目录无效');
    const fh=await open(path,'wx',0o600);
    try{await fh.writeFile(bytes);}catch(error){await fh.close();await unlink(path).catch(()=>{});throw error;}
    await fh.close();
    spillBytes+=bytes.length;spillCount++;
    record({...base,path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  if(omitted.length)content.push(json({omitted_images:omitted}));
  if(batchImages){batchImages.images.push(...images);return {...result,content};}
  // Generate envelopes separately so image bookkeeping never rewrites the server's first text block.
  return {...result,content:[...content,...withImageEnvelopes({content:images},{includeBinaryImageBlock:false}).content]};
}

const STAGED_INPUT_MAX_BYTES=16*1024*1024;
const STAGED_INPUT_ID_RE=/^[A-Za-z0-9_-]{4,64}$/;
const STAGED_INPUT_FILE_RE=/^[A-Za-z0-9_-]{4,64}\.txt$/i;
const STAGED_INPUT_TTL_MS=7*24*3600*1000;
const STAGED_INPUT_MAX_FILES=200;
const stagedUploads=new Map();

function inputsDir() {
  return join(process.env.GEMINI_OFFICE_STATE || join(root,'office-jobs'),'.inputs');
}

function isStagedUserInputPath(rawPath) {
  if (typeof rawPath!=='string' || !rawPath.trim()) return false;
  try {
    const target=resolve(rawPath.trim());
    const base=resolve(inputsDir());
    const norm=p=>process.platform==='win32'?p.toLowerCase():p;
    return norm(dirname(target))===norm(base) && STAGED_INPUT_FILE_RE.test(basename(target));
  } catch {
    return false;
  }
}

function stripStagedUserInputRefs(input) {
  if (!input || typeof input!=='object') return {redacted:input,stagedPaths:[]};
  const stagedPaths=[];
  let changed=false;
  const copy={...input};
  if (isStagedUserInputPath(copy.path)) {
    stagedPaths.push(copy.path);
    delete copy.path;
    changed=true;
  }
  if (Array.isArray(copy.paths)) {
    const kept=[];
    for (const p of copy.paths) {
      if (isStagedUserInputPath(p)) {stagedPaths.push(p);changed=true;}
      else kept.push(p);
    }
    if (changed) copy.paths=kept;
  }
  if (Array.isArray(copy.items)) {
    const kept=[];
    for (const it of copy.items) {
      if (it && typeof it==='object' && isStagedUserInputPath(it.path)) {
        stagedPaths.push(it.path);
        changed=true;
      } else {
        kept.push(it);
      }
    }
    if (changed) copy.items=kept;
  }
  return {redacted:changed?copy:input,stagedPaths};
}

async function verifyStagedUserInputFile(rawPath) {
  if (!isStagedUserInputPath(rawPath)) throw Error('本轮仅限已绑定项目内的路径');
  const full=resolve(rawPath.trim());
  const st=await lstat(full);
  if (st.isSymbolicLink() || !st.isFile()) throw Error('暂存输入文件无效');
  const real=await realpath(full);
  if (!isStagedUserInputPath(real)) throw Error('暂存输入文件超出允许目录');
}

async function pruneOldStagedInputs(dir) {
  try {
    const names=await readdir(dir);
    const items=[];
    const now=Date.now();
    for (const name of names) {
      if(/^\.[A-Za-z0-9_-]{4,64}-[a-f0-9-]{36}\.tmp$/.test(name)){
        const path=join(dir,name),st=await lstat(path).catch(()=>null);
        if(st?.isFile()&&now-st.mtimeMs>STAGED_INPUT_TTL_MS)await unlink(path).catch(()=>{});
        continue;
      }
      if (!STAGED_INPUT_FILE_RE.test(name)) continue;
      const full=join(dir,name);
      const st=await stat(full).catch(()=>null);
      if (!st?.isFile()) continue;
      items.push({full,mtimeMs:st.mtimeMs});
    }
    items.sort((a,b)=>a.mtimeMs-b.mtimeMs);
    const excess=Math.max(0,items.length-STAGED_INPUT_MAX_FILES);
    for (let i=0;i<items.length;i++) {
      if (i<excess || now-items[i].mtimeMs>STAGED_INPUT_TTL_MS) {
        await unlink(items[i].full).catch(()=>{});
      }
    }
  } catch {}
}

export async function stageLargeUserInput(args={},scope={}) {
  const text=typeof args?.content==='string'?args.content:(typeof args?.text==='string'?args.text:null);
  if (typeof text!=='string') throw Error('stage_large_input 需要字符串类型的 content/text');
  const bytes=Buffer.byteLength(text,'utf8');
  if (bytes>STAGED_INPUT_MAX_BYTES) throw Error('超大输入内容超过 16 MiB 上限');
  const rawId=typeof args?.input_id==='string'?args.input_id.trim():(typeof args?.id==='string'?args.id.trim():'');
  const id=(rawId && STAGED_INPUT_ID_RE.test(rawId))?rawId:('inp_'+randomBytes(10).toString('hex'));
  const dir=inputsDir();
  await mkdir(dir,{recursive:true});
  const dest=join(dir,id+'.txt');
  const chunked=args.append===true;
  if(chunked&&(!STAGED_INPUT_ID_RE.test(rawId)||!Number.isSafeInteger(args.offset)||args.offset<0||
      bytes===0||bytes>2*1024*1024||args.offset+bytes>STAGED_INPUT_MAX_BYTES||typeof args.final!=='boolean'))
    throw Error('暂存输入分块无效');
  const owner=JSON.stringify([scope.browser_instance,scope.chat_tab_id,scope.run_id,scope.chat_session_id]);
  let upload=stagedUploads.get(dest);
  if(upload&&(upload.busy||!chunked||upload.owner!==owner||args.offset!==upload.bytes))
    throw Error('暂存输入分块与原请求或偏移不符');
  if(!upload){
    if(chunked&&args.offset!==0)throw Error('暂存输入缺少前序分块');
    if(stagedUploads.size>=STAGED_INPUT_MAX_FILES)throw Error('暂存输入队列已满');
    upload={tmp:join(dir,'.'+id+'-'+randomUUID()+'.tmp'),owner,bytes:0,chars:0,lines:0,last:'',
      hash:createHash('sha256'),timer:null,busy:false};
    stagedUploads.set(dest,upload);
  }
  const discard=async()=>{
    stagedUploads.delete(dest);
    await unlink(upload.tmp).catch(()=>{});
  };
  clearTimeout(upload.timer);
  upload.busy=true;
  try {
    // Only the first piece creates the private file. Continuations cannot recreate a missing prefix.
    const fh=await open(upload.tmp,upload.bytes?'r+':'wx',0o600);
    try {
      const data=Buffer.from(text,'utf8');
      let written=0;
      while(written<data.length){
        const part=await fh.write(data,written,data.length-written,upload.bytes+written);
        if(!part.bytesWritten)throw Error('暂存输入写入中断');
        written+=part.bytesWritten;
      }
      upload.hash.update(data);
      upload.bytes+=written;
      upload.chars+=text.length;
      for(let i=0;i<text.length;i++){
        const c=text[i];
        if(c==='\r'||(c==='\n'&&upload.last!=='\r'))upload.lines++;
        upload.last=c;
      }
      if(!chunked||args.final)await fh.sync();
    } finally {await fh.close();}
    if(chunked&&!args.final){
      upload.busy=false;
      upload.timer=setTimeout(()=>void discard(),15*60*1000);
      upload.timer.unref();
      return {ok:true,id,next_offset:upload.bytes};
    }
    await retryFs(()=>rename(upload.tmp,dest));
    stagedUploads.delete(dest);
    void pruneOldStagedInputs(dir);
    const lines=upload.lines+(upload.last&&!['\r','\n'].includes(upload.last)?1:0);
    return {ok:true,id,path:dest,bytes:upload.bytes,chars:upload.chars,lines,sha256:upload.hash.digest('hex'),staged_input:true};
  } catch(error){
    await discard();
    throw error;
  }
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

export function sanitizeSwarmCtx(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return null;
  const swarm_id=typeof raw.swarm_id==='string' && raw.swarm_id.trim() ? raw.swarm_id.trim().slice(0,64) : '';
  const rawWorker=raw.worker_name ?? raw.name ?? raw.agent_id;
  const worker_name=typeof rawWorker==='string' && rawWorker.trim() ? rawWorker.trim().toLowerCase().slice(0,32) : '';
  const rawMode=raw.workspace_mode ?? raw.workspace;
  const normMode=typeof rawMode==='string' ? rawMode.trim().toLowerCase() : '';
  const workspace_mode=['inherit','lease','worktree','coordinator'].includes(normMode) ? normMode : null;
  if (!swarm_id && !worker_name && !workspace_mode) return null;
  return {
    ...(swarm_id?{swarm_id}:{}),
    ...(worker_name?{worker_name}:{}),
    ...(workspace_mode?{workspace_mode}:{})
  };
}

const WORKTREE_NO_PROJECT_ROOT_TOOLS=new Set(['office.swarm','office.subagent','office.tool_help','office.read_spill']);
const WORKTREE_READ_DIR_ACTIONS=new Set(['list','find','grep','bulk_summary','symbols']);

function remapDirToWorktree(rawDir,worktreePath,mainRepoRoots=[]) {
  if (typeof rawDir!=='string' || !rawDir.trim()) return rawDir;
  const trimmed=rawDir.trim();
  if (!isAbsolute(trimmed)) return rawDir;
  const absTarget=resolve(trimmed);
  const absWt=resolve(worktreePath);
  const normTarget=process.platform==='win32'?absTarget.toLowerCase():absTarget;
  const normWt=process.platform==='win32'?absWt.toLowerCase():absWt;
  if (normTarget===normWt) return absWt;
  const relToWt=relative(normWt,normTarget);
  if (relToWt && !isAbsolute(relToWt) && relToWt!=='..' && !relToWt.startsWith('..\\') && !relToWt.startsWith('../')) {
    return absTarget;
  }
  for (const rawMain of mainRepoRoots) {
    if (typeof rawMain!=='string' || !rawMain.trim()) continue;
    const absMain=resolve(rawMain.trim());
    const normMain=process.platform==='win32'?absMain.toLowerCase():absMain;
    if (normTarget===normMain) return absWt;
    const rel=relative(normMain,normTarget);
    if (rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..\\') && !rel.startsWith('../')) {
      const posixRel=rel.replaceAll('\\','/');
      if (posixRel==='.gemini-worktrees' || posixRel.startsWith('.gemini-worktrees/')) continue;
      return join(absWt,rel);
    }
  }
  return rawDir;
}

export function scopeSwarmWorktreeInput(name,input,worktreePath,mainRepoRoots=[]) {
  if (!worktreePath || !input || typeof input!=='object' || Array.isArray(input)) return input;
  if (typeof name!=='string' || !name.startsWith('office.') || WORKTREE_NO_PROJECT_ROOT_TOOLS.has(name)) return input;
  const scoped={...input,project_root:worktreePath};
  if (typeof scoped.cwd==='string' && scoped.cwd.trim()) {
    scoped.cwd=remapDirToWorktree(scoped.cwd,worktreePath,mainRepoRoots);
  } else if (name==='office.apply_patch') {
    scoped.cwd=worktreePath;
  } else if (name==='office.exec_pty') {
    const act=String(scoped.action || 'run').toLowerCase();
    if (act==='run' || act==='start') scoped.cwd=worktreePath;
  }
  if (typeof scoped.directory==='string' && scoped.directory.trim()) {
    scoped.directory=remapDirToWorktree(scoped.directory,worktreePath,mainRepoRoots);
  }
  if (name==='office.files' && WORKTREE_READ_DIR_ACTIONS.has(String(scoped.action || '').toLowerCase()) &&
      typeof scoped.path==='string' && scoped.path.trim() && isAbsolute(scoped.path.trim())) {
    const absPath=resolve(scoped.path.trim());
    const normPath=process.platform==='win32'?absPath.toLowerCase():absPath;
    for (const rawMain of mainRepoRoots) {
      if (typeof rawMain!=='string' || !rawMain.trim()) continue;
      const normMain=process.platform==='win32'?resolve(rawMain.trim()).toLowerCase():resolve(rawMain.trim());
      if (normPath===normMain) {
        scoped.path=worktreePath;
        break;
      }
    }
  }
  if (name==='office.batch' && Array.isArray(scoped.steps)) {
    scoped.steps=scoped.steps.map(step=>{
      if (!step || typeof step!=='object') return step;
      const rawTool=typeof step.tool==='string'?step.tool.trim():'';
      if (!rawTool) return step;
      const full=rawTool.includes('.')?rawTool:'office.'+rawTool;
      if (step.args && typeof step.args==='object' && !Array.isArray(step.args)) {
        return {...step,args:scopeSwarmWorktreeInput(full,step.args,worktreePath,mainRepoRoots)};
      }
      return step;
    });
  }
  return scoped;
}

const SWARM_READ_ONLY_ACTIONS=new Set(['status','read','wait']);
const SWARM_SHELL_REDIR_RE=/(?:^|[\s;|&])(?:1?>>?|&>)\s*["']?([^\s"'|;&<>]+)["']?/g;
const SWARM_SHELL_WRITE_CMD_RE=/\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|rm|mv|cp|touch|tee)\b[^\n|;&]*?(?:-Path\s+|-LiteralPath\s+|-FilePath\s+|-Destination\s+|\s+)(["']?[^-\s"'|;&<>][^\s"'|;&<>]*["']?)/gi;
const SWARM_PY_OPEN_WRITE_RE=/\bopen\s*\(\s*["']([^"'\r\n]+)["']\s*,\s*["'][^"']*[wax+][^"']*["']/g;

export function isSwarmReadOnlyToolCall(name,input={}) {
  if (name==='office.swarm') return true;
  const a=input && typeof input==='object' && !Array.isArray(input) ? input : {};
  if (name==='office.files') return READ_ONLY_FILES_ACTIONS.has(String(a.action || '').toLowerCase());
  if (name==='office.code_patch') return a.preview===true;
  if (name==='office.apply_patch') return a.preview===true || String(a.action || '').toLowerCase()==='checkpoints';
  if (name==='office.code_context') {
    const m=String(a.mode || '').toLowerCase();
    if (['undo','revert_file','revert_hunk'].includes(m)) return false;
    if (['checkpoints','outline_dir','edit_diff'].includes(m)) return true;
    if (typeof globalThis.GeminiOfficeProtocol?.isReadOnlyGitArgs==='function') {
      return globalThis.GeminiOfficeProtocol.isReadOnlyGitArgs(a)===true;
    }
    return true;
  }
  if (name==='office.inspect') {
    return String(a.mode || '').toLowerCase()!=='extract_to_file' && !a.output_to_file && !a.output_path;
  }
  if (name==='office.query') return !a.output_to_file;
  if (name==='office.browser') {
    const act=String(a.action || '').toLowerCase();
    return ['tabs','snapshot','status','diagnostics','screenshot','network','downloads','extract','watch_download','wait_until_settled'].includes(act) && !a.output_to_file;
  }
  if (name==='office.web_fetch') {
    const m=String(a.method || 'GET').toUpperCase();
    return (m==='GET' || m==='HEAD') && !a.save_path && !a.async_wait;
  }
  if (name==='office.exec_pty') return ['list','status','logs'].includes(String(a.action || '').toLowerCase());
  if (name==='office.python_script' || name==='office.code_exec') {
    return String(a.action || '').toLowerCase()==='status';
  }
  if (name==='office.code_check') {
    const act=String(a.action || '').toLowerCase();
    return act==='status' || act==='targets' || ((!act || act==='start') && String(a.target || '').trim().toLowerCase()==='list');
  }
  if (name==='office.git') {
    if (typeof globalThis.GeminiOfficeProtocol?.isReadOnlyGitArgs==='function') {
      return globalThis.GeminiOfficeProtocol.isReadOnlyGitArgs(a)===true;
    }
    const act=String(a.action || a.mode || '').toLowerCase();
    return ['status','diff','log','branch_list','show','blame'].includes(act);
  }
  if (name==='office.batch') {
    if (String(a.action || '').toLowerCase()==='status') return true;
    if (!Array.isArray(a.steps) || !a.steps.length) return false;
    return a.steps.every(step=>{
      if (!step || typeof step.tool!=='string') return false;
      const full=step.tool.includes('.')?step.tool:'office.'+step.tool;
      return isSwarmReadOnlyToolCall(full,step.args || step.arguments || {});
    });
  }
  if (['office.inspect_many','office.read_spill','office.status','office.tool_help','office.recent_files','office.wait'].includes(name)) {
    return name==='office.wait' ? !a.save_path && a.kind!=='download_http' : true;
  }
  if (name==='office.project_context') {
    const act=String(a.action || a.mode || '').toLowerCase();
    return !['save_skill','delete_skill','run_skill','save_rule','delete_rule','append_memory'].includes(act);
  }
  if (typeof globalThis.GeminiOfficeProtocol?.readOnlyCall==='function') {
    return globalThis.GeminiOfficeProtocol.readOnlyCall({name,args:a})===true;
  }
  return false;
}

export function extractSwarmWritePaths(name,input={}) {
  const out=[];
  const seen=new Set();
  const push=raw=>{
    if (typeof raw!=='string') return;
    const cleaned=raw.trim().replace(/^["']|["']$/g,'');
    if (!cleaned || cleaned==='/dev/null' || cleaned==='NUL' || cleaned.length>1024 || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };
  const a=input && typeof input==='object' && !Array.isArray(input) ? input : {};
  if (name==='office.files') {
    const act=String(a.action || '').toLowerCase();
    push(a.path);
    push(a.destination);
    push(a.target);
    push(a.output_path);
    push(a.archive_path);
    if (act==='move' || act==='rename' || act==='trash' || act==='delete' || act==='organize') push(a.source);
    if (Array.isArray(a.paths)) for (const p of a.paths) push(p);
  } else if (name==='office.apply_patch' || name==='office.code_patch') {
    for (const path of globalThis.GeminiOfficeProtocol.fileWritePaths(name,a)||[]) push(path);
    push(a.path);
    if (Array.isArray(a.edits)) for (const e of a.edits) push(e?.path);
  } else if (name==='office.code_context') {
    push(a.path);
    if (Array.isArray(a.paths)) for (const p of a.paths) push(p);
  } else if (name==='office.project_context') {
    const act=String(a.action || a.mode || '').toLowerCase();
    const scope=String(a.scope || '').toLowerCase();
    if (scope!=='global') {
      if (typeof a.document==='string' && !a.document.startsWith('~/')) push(a.document);
      const rawSlug=typeof a.slug==='string'?a.slug.trim():'';
      if (act==='save_skill' || act==='delete_skill') {
        if (rawSlug) push(`.gemini/skills/${rawSlug}/SKILL.md`);
      } else if (act==='save_rule' || act==='delete_rule') {
        if (['GEMINI.md','AGENTS.md','CLAUDE.md','.cursorrules'].includes(rawSlug)) push(rawSlug);
        else if (rawSlug) push(`.gemini/rules/${rawSlug.replace(/\.md$/i,'')}.md`);
      } else if (act==='append_memory') {
        const memSlug=(rawSlug || 'learned-memories').replace(/\.md$/i,'');
        push(`.gemini/rules/${memSlug}.md`);
      }
    }
  } else if (name==='office.git') {
    push(a.path);
    if (Array.isArray(a.paths)) for (const p of a.paths) push(p);
  } else if (['office.deliver','office.fill_template','office.publish','office.query','office.inspect','office.browser','office.web_fetch'].includes(name)) {
    push(a.output_path);
    push(a.save_path);
    push(a.output_to_file);
    push(a.destination);
    if (['office.deliver','office.fill_template','office.publish'].includes(name)) push(a.path);
    if (Array.isArray(a.outputs)) for (const p of a.outputs) push(p);
  } else if (name==='office.python_script' || name==='office.code_exec') {
    push(a.output_path);
    push(a.save_path);
    push(a.path);
    if (Array.isArray(a.outputs)) for (const p of a.outputs) push(p);
    const body=typeof a.script==='string'?a.script:(typeof a.code==='string'?a.code:'');
    if (body) {
      SWARM_PY_OPEN_WRITE_RE.lastIndex=0;
      let m;
      while ((m=SWARM_PY_OPEN_WRITE_RE.exec(body))!==null) push(m[1]);
    }
  } else if (name==='office.exec_pty' || name==='office.write_stdin') {
    const text=[typeof a.command==='string'?a.command:'',typeof a.chars==='string'?a.chars:''].filter(Boolean).join('\n');
    if (text) {
      SWARM_SHELL_REDIR_RE.lastIndex=0;
      let m;
      while ((m=SWARM_SHELL_REDIR_RE.exec(text))!==null) push(m[1]);
      SWARM_SHELL_WRITE_CMD_RE.lastIndex=0;
      while ((m=SWARM_SHELL_WRITE_CMD_RE.exec(text))!==null) push(m[1]);
    }
    push(a.path);
  } else if (name==='office.batch' && Array.isArray(a.steps)) {
    for (const step of a.steps) {
      if (!step || typeof step.tool!=='string') continue;
      const full=step.tool.includes('.')?step.tool:'office.'+step.tool;
      const stepArgs=step.args || step.arguments || {};
      if (!isSwarmReadOnlyToolCall(full,stepArgs)) {
        for (const p of extractSwarmWritePaths(full,stepArgs)) push(p);
      }
    }
  }
  return out;
}

async function pruneOldSpills(dir) {
  const now=Date.now();
  if (now-(lastSpillPrune.get(dir)||0)<300000) return;
  lastSpillPrune.set(dir,now);
  try {
    const pinned=typeof directDispatch?.pinnedSpills==='function'
      ? await directDispatch.pinnedSpills().catch(()=>new Set())
      : await operationJournal.collectPinnedIds().then(r=>r?.spills || new Set()).catch(()=>new Set());
    const names=await readdir(dir);
    const items=[];
    const cutoff=now-24*3600*1000;
    for (const file of names) {
      if (!file.endsWith('.txt')) continue;
      const spillId=file.slice(0,-4);
      if (pinned.has(spillId)) continue;
      const full=join(dir,file);
      try {
        const info=await stat(full);
        if (info.mtimeMs<cutoff) await unlink(full).catch(()=>{});
        else items.push({full,mtime:info.mtimeMs,size:info.size});
      } catch {}
    }
    items.sort((a,b)=>a.mtime-b.mtime);
    let totalBytes=items.reduce((sum,x)=>sum+x.size,0);
    while (items.length>1000 || totalBytes>512*1024*1024) {
      const old=items.shift();
      if (!old) break;
      totalBytes-=old.size;
      await unlink(old.full).catch(()=>{});
    }
  } catch {}
}

async function writeSpillAtomic(text,spillId=randomBytes(12).toString('hex'),dir=spillsDir(),signal=null) {
  await mkdir(dir,{recursive:true});
  const dest=join(dir,spillId+'.txt');
  const tmp=join(dir,'.'+spillId+'-'+randomUUID()+'.tmp');
  try {
    const fh=await open(tmp,'wx',0o600);
    try {
      await fh.writeFile(text,'utf8');
      await fh.sync();
    } finally {await fh.close();}
    await retryFs(()=>{
      signal?.throwIfAborted();
      return rename(tmp,dest);
    });
  } finally {
    await unlink(tmp).catch(err=>{if (err.code!=='ENOENT') throw err;}).catch(()=>{});
  }
  void pruneOldSpills(dir);
  return {spillId,path:dest};
}

const trackedReads=new Map();
const completedTrackedReads=new Map(); // key -> { signature, reply, at }
const COMPLETED_READ_TTL_MS=15*60*1000;
const COMPLETED_READ_MAX=128;
const SLOW_READ_PERSIST_MS=500;

function rememberCompletedRead(key,signature,reply) {
  const now=Date.now();
  completedTrackedReads.delete(key);
  completedTrackedReads.set(key,{signature,reply,at:now});
  for (const [k,v] of completedTrackedReads) {
    if (now-v.at>COMPLETED_READ_TTL_MS || completedTrackedReads.size>COMPLETED_READ_MAX) {
      completedTrackedReads.delete(k);
    } else break;
  }
}

function getCompletedRead(key) {
  const entry=completedTrackedReads.get(key);
  if (!entry) return null;
  if (Date.now()-entry.at>COMPLETED_READ_TTL_MS) {
    completedTrackedReads.delete(key);
    return null;
  }
  return entry;
}

export function trackableRead(name,input){
  if (name==='office.code_context') {
    return String(input?.mode || '').toLowerCase()!=='undo';
  }
  return name==='office.files' && READ_ONLY_FILES_ACTIONS.has(input?.action) ||
    ['office.query','office.project_context','office.recent_files'].includes(name) ||
    name==='windows.App' && input?.mode==='find';
}
const STABLE_CHAT_OWNER_RE=/^chat:\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+)\/[\w-]+$/i;
const DRAFT_OWNER_RE=/^[a-f0-9-]{36}$/i;
const RUN_OWNER_ID_RE=/^[a-zA-Z0-9._-]{1,80}$/;
const RUN_PREFIX_OWNER_RE=/^run:([a-zA-Z0-9._-]{1,80})$/;

function extractTrackedRunId(args) {
  const raw=args?.run_id ?? args?.runId ?? null;
  if (typeof raw==='string') {
    const trimmed=raw.trim();
    if (RUN_OWNER_ID_RE.test(trimmed) && !trimmed.endsWith('.')) return trimmed;
  }
  if (typeof args?.read_owner==='string') {
    const m=RUN_PREFIX_OWNER_RE.exec(args.read_owner.trim());
    if (m && !m[1].endsWith('.')) return m[1];
  }
  return null;
}

function trackedLocationByOwner(args,id) {
  if(typeof args?.read_owner!=='string' || args.read_owner.length>240)
    return null;
  const isStableChat=STABLE_CHAT_OWNER_RE.test(args.read_owner) && !String(id||'').startsWith('rd_draft_');
  const isDraft=DRAFT_OWNER_RE.test(args.read_owner);
  if(!isStableChat && !isDraft) return null;
  if(!isStableChat && !Number.isInteger(args.chat_tab_id)) return null;
  const draftTabKey=isStableChat?null:tabOwnerKey(args.chat_tab_id,args.browser_instance ?? args.browserInstance);
  const hashInput=isStableChat ? [args.read_owner,id] : [draftTabKey,args.read_owner,id];
  const key=createHash('sha256').update(JSON.stringify(hashInput)).digest('hex');
  const dir=join(spillsDir(),'..','.read-jobs');
  return {key,dir,path:join(dir,key+'.txt')};
}

export function trackedLocation(args,id){
  const runId=extractTrackedRunId(args);
  const isDraftId=String(id||'').startsWith('rd_draft_');
  if (runId && !isDraftId) {
    const key=createHash('sha256').update(JSON.stringify(['run:'+runId,id])).digest('hex');
    const dir=join(spillsDir(),'..','.read-jobs');
    return {key,dir,path:join(dir,key+'.txt')};
  }
  const byOwner=trackedLocationByOwner(args,id);
  if (!byOwner) throw Error('请在原工具会话读取该编号');
  return byOwner;
}
async function storedRead(path){
  try{return JSON.parse(await readFile(path,'utf8'));}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function readState(id,phase){
  const ok=phase==='running';
  const note=ok?'读取仍在进行，按原编号查询，先处理已经完成的结果。':
    phase==='interrupted'?'原读取执行器已结束，未获得最终结果。可重新发起这项只读查询。':'当前会话没有该编号的已保存结果。';
  const info={ok,phase,read_id:id,message:note,...(ok?{check:{name:'office.read_spill',arguments:{spill_id:id}}}:{})};
  return {ok,read_id:id,read_state:phase,content:[JSON.stringify(info)]};
}
function awaitWithSignal(promise,signal,onCancel) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason || Error('本机请求已取消'));
  return new Promise((resolve,reject)=>{
    const onAbort=()=>{
      onCancel?.(signal.reason);
      reject(signal.reason || Error('本机请求已取消'));
    };
    signal.addEventListener('abort',onAbort,{once:true});
    promise.then(
      val=>{signal.removeEventListener('abort',onAbort);resolve(val);},
      err=>{signal.removeEventListener('abort',onAbort);reject(err);}
    );
  });
}
function reassembleChunkedReply(reply) {
  if (!reply || !reply.chunk) return reply;
  const entry=spool.get(reply.chunk.id);
  if (!entry) return null;
  try {return JSON.parse(entry.bytes.toString('utf8'));} catch {return null;}
}
async function trackRead(args,run,callerSignal){
  const localShutdownSignal=shutdownAbort.signal;
  callerSignal?.throwIfAborted();
  const id=args.read_id,{key,dir,path}=trackedLocation(args,id);
  const signature=createHash('sha256').update(JSON.stringify([args.name,args.arguments])).digest('hex');
  const active=trackedReads.get(key);
  if(active){
    if(signature!==active.signature)throw Error('后台读取编号已经用于其他参数');
    return awaitWithSignal(active.promise,callerSignal,active.onCallerAbort);
  }
  const memHit=getCompletedRead(key);
  if (memHit) {
    if (memHit.signature!==signature) throw Error('后台读取编号已经用于其他参数');
    return memHit.reply;
  }
  const trackTimeoutMs=resolveRpcTimeoutMs(args?.name,args?.arguments,args?.timeout_ms,args?.deadline_ms);
  const runStop=new AbortController();
  const detachedSignal=AbortSignal.any([AbortSignal.timeout(trackTimeoutMs),localShutdownSignal,runStop.signal]);
  let shouldPersist=false;
  let storedChecked=false;
  let finished=false;
  let inFlightPersisted=false;
  let persistChain=Promise.resolve();
  let slowTimer=null;
  // P1-06: NEVER write the in-flight {signature} placeholder before storedRead(path) confirms
  // there is no existing persisted receipt on disk, and never after run() has finished!
  const markPersistInFlight=()=>{
    shouldPersist=true;
    if (!storedChecked || finished || inFlightPersisted || localShutdownSignal.aborted) return;
    inFlightPersisted=true;
    persistChain=persistChain.then(()=>writeSpillAtomic(JSON.stringify({signature}),key,dir,localShutdownSignal)).catch(()=>{});
  };
  const onCallerAbort=reason=>{
    markPersistInFlight();
    // A disconnected observer can collect the final receipt later. A user
    // stopping the run also cancels its work and invalidates any late result.
    if (reason?.code==='RUN_SOFT_STOPPED') runStop.abort(reason);
  };
  const startedAt=Date.now();

  const promise=(async()=>{
    try {
      const stored=await storedRead(path);
      if (localShutdownSignal.aborted) return readState(id,'interrupted');
      if(stored){
        if(stored.signature!==signature)throw Error('后台读取编号已经用于其他参数');
        const restored=stored.reply || readState(id,'interrupted');
        if (stored.reply) rememberCompletedRead(key,signature,stored.reply);
        return restored;
      }
      storedChecked=true;
      if (shouldPersist || callerSignal?.aborted) {
        markPersistInFlight();
      } else {
        slowTimer=setTimeout(markPersistInFlight,SLOW_READ_PERSIST_MS);
        slowTimer.unref?.();
      }
      let reply;
      try{
        detachedSignal.throwIfAborted();
        reply=await awaitWithSignal(run(detachedSignal),detachedSignal);
      }
      catch(error){
        if (localShutdownSignal.aborted) return readState(id,'interrupted');
        reply=runSoftStopReceipt(error)||{ok:false,content:[JSON.stringify({ok:false,error:String(error.message||error)})]};
      }
      const stopped=runSoftStopReceipt(reply,runStop.signal);
      if (stopped && !localShutdownSignal.aborted) {
        markPersistInFlight();
        await persistChain;
        return stopped;
      }
      finished=true;
      clearTimeout(slowTimer);
      slowTimer=null;
      if (localShutdownSignal.aborted) return readState(id,'interrupted');
      if (reply?.chunk) {
        shouldPersist=true;
        reply=reassembleChunkedReply(reply) || {ok:false,content:[JSON.stringify({ok:false,error:'读取结果超出分块重组范围'})]};
      }
      if (reply?.spill_id) shouldPersist=true;
      const elapsed=Date.now()-startedAt;
      if (shouldPersist || inFlightPersisted || elapsed>SLOW_READ_PERSIST_MS || callerSignal?.aborted) {
        await persistChain;
        if (localShutdownSignal.aborted) return readState(id,'interrupted');
        try {
          await writeSpillAtomic(JSON.stringify({signature,reply}),key,dir,localShutdownSignal);
        } catch (error) {
          if (localShutdownSignal.aborted) return readState(id,'interrupted');
          throw error;
        }
      }
      if (localShutdownSignal.aborted) return readState(id,'interrupted');
      // A run-keyed receipt must never appear in a sibling's chat-only fallback.
      rememberCompletedRead(key,signature,reply);
      return reply;
    } finally {
      finished=true;
      clearTimeout(slowTimer);
      slowTimer=null;
    }
  })();
  const persistNow=()=>{
    markPersistInFlight();
    return persistChain;
  };
  trackedReads.set(key,{signature,promise,persistNow,onCallerAbort});
  const cleanup=()=>{if (trackedReads.get(key)?.promise===promise) trackedReads.delete(key);};
  void promise.then(cleanup,cleanup);
  return awaitWithSignal(promise,callerSignal,onCallerAbort);
}
async function readTrackedResult(args,signal,dispatch){
  const input=args.arguments,id=input.spill_id;
  const primaryLoc=trackedLocation(args,id);
  const candidates=[primaryLoc];
  const seenKeys=new Set([primaryLoc.key]);
  const ownerLoc=trackedLocationByOwner(args,id);
  if (ownerLoc && !seenKeys.has(ownerLoc.key)) {
    seenKeys.add(ownerLoc.key);
    candidates.push(ownerLoc);
  }
  const runId=extractTrackedRunId(args);
  let key=primaryLoc.key;
  let row=null;
  const inspectCandidate=async cand=>{
    const memHit=getCompletedRead(cand.key);
    if (memHit) return {key:cand.key,row:{signature:memHit.signature,reply:memHit.reply}};
    const diskRow=await storedRead(cand.path);
    if (diskRow) return {key:cand.key,row:diskRow};
    if (trackedReads.has(cand.key)) {
      const activeRead=trackedReads.get(cand.key);
      if (typeof activeRead?.persistNow==='function') await activeRead.persistNow().catch(()=>{});
      return {key:cand.key,row:null,running:true};
    }
    return null;
  };
  let runningMatch=false;
  for (const cand of candidates) {
    const hit=await inspectCandidate(cand);
    if (hit) {
      key=hit.key;
      if (hit.row) {row=hit.row;break;}
      if (hit.running) {runningMatch=true;break;}
    }
  }
  // Cross-compaction fallback: if a spill was created under an earlier chat_route of this run_id
  // before run_id keying, authorize read via RunJournal.chat_routes for this run_id.
  if (!row && !runningMatch && runId && !String(id||'').startsWith('rd_draft_')) {
    const savedRun=await operationJournal.get({run_id:runId,tail_lines:0}).catch(()=>null);
    const routes=savedRun?.ok && Array.isArray(savedRun.manifest?.chat_routes)?savedRun.manifest.chat_routes:[];
    for (const route of routes) {
      if (typeof route!=='string' || !route.trim()) continue;
      const routeOwner=route.trim().startsWith('chat:')?route.trim():('chat:'+route.trim());
      const routeLoc=trackedLocationByOwner({read_owner:routeOwner,chat_tab_id:args.chat_tab_id},id);
      if (!routeLoc || seenKeys.has(routeLoc.key)) continue;
      seenKeys.add(routeLoc.key);
      const hit=await inspectCandidate(routeLoc);
      if (hit) {
        key=hit.key;
        if (hit.row) {row=hit.row;break;}
        if (hit.running) {runningMatch=true;break;}
      }
    }
  }
  if(!row?.reply)return readState(id,(runningMatch || trackedReads.has(key))?'running':row?'interrupted':'not_found');
  let storedReply=row.reply;
  if (storedReply.chunk) {
    storedReply=reassembleChunkedReply(storedReply) || {ok:false,content:[JSON.stringify({ok:false,error:'原分块读取缓存已失效，请重新发起只读查询'})]};
  }
  const phase=storedReply.ok?'completed':'failed';
  if(!storedReply.ok||!['offset','limit','query','regex','start_line','end_line','field','line_numbers'].some(k=>Object.hasOwn(input,k)))
    return maybeChunk({...storedReply,read_state:phase,read_id:id},args?.chunk_encoding==='utf8'?{encoding:'utf8'}:{});
  // The ordinary worker supplies the same code-point offsets and search semantics as any other long receipt.
  let source=storedReply.spill_id;
  if(!source){
    const textItems=Array.isArray(storedReply.content)?storedReply.content.filter(c=>typeof c==='string'):[];
    if (!textItems.length) return readState(id,'interrupted');
    source=key.slice(0,24);
    if(!(await stat(join(spillsDir(),source+'.txt')).catch(()=>null)))
      await writeSpillAtomic(textItems.join('\n'),source);
  }
  const page=await nativeRequest('native_call',{...args,arguments:{...input,spill_id:source}},signal,dispatch);
  if(page.ok && Array.isArray(page.content) && typeof page.content[0]==='string'){
    try {
      const data=JSON.parse(page.content[0]);
      page.content[0]=JSON.stringify({...data,spill_id:id});
    } catch {}
  }
  return {...page,read_state:phase,read_id:id};
}

// ============================================================================
// Unified Spill & artifact_ref Resolver (Wave 2 Slice 2B)
// Resolves .spills/, repl_*.txt (.spills/ & legacy .repl-spills/), pty_*.txt,
// .read-jobs/rp_*.txt, rd_* tracked reads (strictly authorized), and artifact_ref handles.
// ============================================================================
const SAFE_SPILL_ID_RE=/^[A-Za-z0-9_-]{1,96}$/;
const TRACKED_SPILL_ID_RE=/^rd_(?:draft_)?[a-f0-9]{32}$/;
const RESULT_PAGE_SPILL_ID_RE=/^rp_[a-f0-9]{8,64}$/i;
const REPL_SPILL_ID_RE=/^repl_[A-Za-z0-9_-]{4,80}$/;
const PTY_SPILL_ID_RE=/^pty_[A-Za-z0-9_-]{4,80}$/;
const CAPSULE_URI_RE=/^capsule:([a-zA-Z0-9._-]{1,80})[/:]([a-zA-Z0-9._-]{1,64})$/;
const BLOB_URI_RE=/^blob:([a-zA-Z0-9._-]{1,80})[/:]([a-f0-9]{64})$/i;
const SAFE_SPILL_DIR_PREFIX_RE=/^(?:\.spills|\.repl-spills|\.read-jobs|\.pty-spills)[\\/]+/i;

export function parseSpillHandle(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) {
    throw Error('需要提供 spill_id');
  }
  const refObj=(input.artifact_ref && typeof input.artifact_ref==='object' && !Array.isArray(input.artifact_ref))
    ? input.artifact_ref
    : (input.spill_id && typeof input.spill_id==='object' && !Array.isArray(input.spill_id) ? input.spill_id : null);
  if (refObj) {
    const kind=typeof refObj.kind==='string'?refObj.kind.trim().toLowerCase():'';
    if (kind==='capsule' && typeof refObj.run_id==='string' && typeof refObj.capsule_id==='string') {
      const r=refObj.run_id.trim(),c=refObj.capsule_id.trim();
      if (!RUN_OWNER_ID_RE.test(r) || r.endsWith('.') || !/^[a-zA-Z0-9._-]{1,64}$/.test(c) || c.endsWith('.')) {
        throw Error('artifact_ref 胶囊引用无效');
      }
      return {kind:'capsule',run_id:r,capsule_id:c,displayId:`capsule:${r}/${c}`};
    }
    if (kind==='blob' && typeof refObj.run_id==='string' && typeof refObj.sha256==='string') {
      const r=refObj.run_id.trim(),s=refObj.sha256.trim().toLowerCase();
      if (!RUN_OWNER_ID_RE.test(r) || r.endsWith('.') || !/^[a-f0-9]{64}$/.test(s)) {
        throw Error('artifact_ref 分块引用无效');
      }
      return {kind:'blob',run_id:r,sha256:s,displayId:`blob:${r}/${s}`};
    }
  }
  const rawCandidate=typeof input.spill_id==='string' && input.spill_id.trim()
    ? input.spill_id
    : (typeof input.artifact_ref==='string' && input.artifact_ref.trim()
      ? input.artifact_ref
      : (refObj ? (refObj.spill_id ?? refObj.id ?? refObj.ref ?? refObj.uri ?? refObj.handle) : null));
  if (typeof rawCandidate!=='string' || !rawCandidate.trim()) {
    throw Error('需要提供 spill_id');
  }
  let cleaned=rawCandidate.trim();
  // Strip canonical URI schemes (artifact_ref:, artifact:, spill:)
  cleaned=cleaned.replace(/^(?:artifact_ref|artifact|spill):(?:\/\/)?/i,'').trim();
  const capMatch=CAPSULE_URI_RE.exec(cleaned);
  if (capMatch) {
    if (capMatch[1].endsWith('.') || capMatch[2].endsWith('.')) throw Error('artifact_ref 胶囊引用无效');
    return {kind:'capsule',run_id:capMatch[1],capsule_id:capMatch[2],displayId:`capsule:${capMatch[1]}/${capMatch[2]}`};
  }
  const blobMatch=BLOB_URI_RE.exec(cleaned);
  if (blobMatch) {
    if (blobMatch[1].endsWith('.')) throw Error('artifact_ref 分块引用无效');
    return {kind:'blob',run_id:blobMatch[1],sha256:blobMatch[2].toLowerCase(),displayId:`blob:${blobMatch[1]}/${blobMatch[2].toLowerCase()}`};
  }
  // Strip ONLY known relative spill directory prefixes (never arbitrary paths or '..')
  cleaned=cleaned.replace(SAFE_SPILL_DIR_PREFIX_RE,'');
  if (cleaned.toLowerCase().endsWith('.txt')) cleaned=cleaned.slice(0,-4);
  if (!SAFE_SPILL_ID_RE.test(cleaned)) {
    throw Error('spill_id 格式无效');
  }
  if (TRACKED_SPILL_ID_RE.test(cleaned)) return {kind:'tracked',id:cleaned,displayId:cleaned};
  if (RESULT_PAGE_SPILL_ID_RE.test(cleaned)) return {kind:'result_page',id:cleaned,displayId:cleaned};
  if (REPL_SPILL_ID_RE.test(cleaned)) return {kind:'repl',id:cleaned,displayId:cleaned};
  if (PTY_SPILL_ID_RE.test(cleaned)) return {kind:'pty',id:cleaned,displayId:cleaned};
  return {kind:'spill',id:cleaned,displayId:cleaned};
}

async function probeContainedSpillFile(baseDir,filename) {
  const resolvedBase=resolve(baseDir);
  const target=resolve(resolvedBase,filename);
  if (dirname(target)!==resolvedBase) return null;
  try {
    const info=await stat(target);
    if (info.isFile()) return target;
  } catch {}
  return null;
}

async function locateUnifiedSpillFile(parsed) {
  const spillsBase=spillsDir();
  const stateBase=resolve(spillsBase,'..');
  const fileName=parsed.id+'.txt';
  const candidates=[];
  if (parsed.kind==='result_page') {
    candidates.push(join(stateBase,'.read-jobs'),spillsBase);
  } else if (parsed.kind==='repl') {
    candidates.push(spillsBase,join(stateBase,'.repl-spills'));
  } else if (parsed.kind==='pty') {
    candidates.push(spillsBase,join(stateBase,'.pty-spills'));
  } else {
    candidates.push(spillsBase);
  }
  for (const dir of candidates) {
    const found=await probeContainedSpillFile(dir,fileName);
    if (found) return found;
  }
  return null;
}

const SPILL_BLOCKED_SEGMENTS=new Set(['__proto__','constructor','prototype']);
const SPILL_UNWRAP_FIELDS=['text','output','stdout','content','preview','rows','stderr'];

function extractSpillField(rawText,fieldPath) {
  if (typeof fieldPath!=='string' || !fieldPath.trim() || fieldPath.length>128) {
    throw Error('field 路径无效');
  }
  // Support both dot-index ("items.0.text") and bracket-index ("items[0].text") notation.
  const normalizedPath=fieldPath.trim().replace(/\[(\d+)\]/g,'.$1').replace(/^\./,'');
  const segs=normalizedPath.split('.');
  if (!segs.length || segs.length>8 || segs.some(s=>!s || SPILL_BLOCKED_SEGMENTS.has(s) || !/^[A-Za-z0-9_-]{1,64}$/.test(s))) {
    throw Error('field 路径包含非法段');
  }
  let parsed;
  try {parsed=JSON.parse(rawText);} catch {
    throw Error('该溢写文件不是 JSON 格式，无法按 field 解包');
  }
  let cur=parsed;
  for (const seg of segs) {
    if (cur==null || typeof cur!=='object') throw Error(`溢写回执中不存在字段路径：${fieldPath}`);
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) throw Error(`溢写回执数组索引无效：${seg}`);
      const idx=Number(seg);
      if (idx<0 || idx>=cur.length) throw Error(`溢写回执数组索引越界：${seg}`);
      cur=cur[idx];
    } else {
      if (!Object.hasOwn(cur,seg)) throw Error(`溢写回执中不存在字段：${fieldPath}`);
      cur=cur[seg];
    }
  }
  return typeof cur==='string'?cur:JSON.stringify(cur,null,2);
}

function autoUnwrapSpillText(rawText) {
  const trimmed=typeof rawText==='string'?rawText.trimStart():'';
  if (!trimmed.startsWith('{')) return {text:rawText,unwrappedField:null};
  let parsed;
  try {parsed=JSON.parse(rawText);} catch {return {text:rawText,unwrappedField:null};}
  if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) return {text:rawText,unwrappedField:null};
  for (const key of SPILL_UNWRAP_FIELDS) {
    if (typeof parsed[key]==='string' && parsed[key].length>0) {
      return {text:parsed[key],unwrappedField:key};
    }
  }
  return {text:rawText,unwrappedField:null};
}

const TOC_MD_HEADING_RE=/^(#{1,6})\s+(.+?)\s*#*$/;
const TOC_PY_DEF_RE=/^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const TOC_JS_DEF_RE=/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const TOC_JS_ARROW_RE=/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/;
const TOC_GO_RUST_DEF_RE=/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|func|struct|enum|trait|impl)\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/;
const TOC_CS_JAVA_DEF_RE=/^(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|final)\s+)+(class|interface|struct|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const TOC_SQL_DEF_RE=/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_"`\[][A-Za-z0-9_."`\[\]]*)/i;
const TOC_DIFF_RE=/^(?:diff --git\s+(.+)|\*\*\*\s+(?:Add|Update|Delete|Move to)\s+File:\s*(.+))$/;
const TOC_SECTION_RE=/^(?:(?:={3,}|-{3,})\s*([^\r\n=-]{2,120}?)\s*(?:={3,}|-{3,})?|\[([^\[\]]{2,80})\]|((?:Page|Slide|Sheet)\s+\d+[^\r\n]{0,80}|第\s*[0-9一二三四五六七八九十百千]+\s*[章节部分页表][^\r\n]{0,80}))$/;

function buildSpillToc(text,{offset=0,limit=12000,rawIsUnwrapped=false,rawText=null}={}) {
  const lines=text.match(/[^\n]*\n|[^\n]+/g) || [];
  const totalLines=lines.length;
  const totalChars=text.length;
  const totalBytes=Buffer.byteLength(text,'utf8');
  const allEntries=[];
  const chunks=[];
  const chunkStride=totalLines>40?Math.max(50,Math.floor(totalLines/24)):50;
  let charOff=0,byteOff=0,inFence=false;
  for (let i=0;i<lines.length;i++) {
    const rawLine=lines[i];
    const lineno=i+1;
    const lineChars=rawLine.length;
    const lineBytes=Buffer.byteLength(rawLine,'utf8');
    const stripped=rawLine.trim();
    if (stripped.startsWith('```') || stripped.startsWith('~~~')) {
      inFence=!inFence;
    } else if (stripped && !inFence) {
      let entry=null,m;
      if ((m=TOC_MD_HEADING_RE.exec(stripped))) {
        entry={kind:'heading',level:m[1].length,title:m[2].trim().slice(0,160),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_PY_DEF_RE.exec(stripped))) {
        entry={kind:'symbol',symbol_kind:m[1]==='def'?'function':'class',title:m[2].slice(0,120),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_JS_DEF_RE.exec(stripped))) {
        entry={kind:'symbol',symbol_kind:m[1].replace(/\*$/,''),title:m[2].slice(0,120),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_JS_ARROW_RE.exec(stripped))) {
        entry={kind:'symbol',symbol_kind:'function',title:m[1].slice(0,120),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_GO_RUST_DEF_RE.exec(stripped))) {
        entry={kind:'symbol',symbol_kind:(m[1]==='fn' || m[1]==='func')?'function':m[1],title:m[2].slice(0,120),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_CS_JAVA_DEF_RE.exec(stripped))) {
        entry={kind:'symbol',symbol_kind:m[1],title:m[2].slice(0,120),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_SQL_DEF_RE.exec(stripped))) {
        entry={kind:'symbol',symbol_kind:m[1].toLowerCase(),title:m[2].slice(0,120),line:lineno,offset:charOff,byte_offset:byteOff};
      } else if ((m=TOC_DIFF_RE.exec(stripped))) {
        const title=(m[1] || m[2] || '').trim().slice(0,160);
        if (title) entry={kind:'section',title,line:lineno,offset:charOff,byte_offset:byteOff};
      } else if (stripped.length<=160 && (m=TOC_SECTION_RE.exec(stripped))) {
        const title=(m[1] || m[2] || m[3] || '').trim().slice(0,160);
        if (title && /[\p{L}\p{N}]/u.test(title)) entry={kind:'section',title,line:lineno,offset:charOff,byte_offset:byteOff};
      }
      if (entry) allEntries.push(entry);
    }
    if ((lineno===1 || (lineno-1)%chunkStride===0) && chunks.length<28) {
      chunks.push({line:lineno,offset:charOff,byte_offset:byteOff,preview:stripped.slice(0,100)});
    }
    charOff+=lineChars;
    byteOff+=lineBytes;
  }
  let jsonSummary=null;
  if (!rawIsUnwrapped && !allEntries.length) {
    const candidate=String(rawText!==null?rawText:text).trimStart();
    if (candidate.startsWith('{') || candidate.startsWith('[')) {
      let parsed=null;
      try {parsed=JSON.parse(candidate);} catch {}
      if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
        const keys=[];
        const summarizeArrayItem=(el,idx)=>{
          if (!el || typeof el!=='object' || Array.isArray(el)) {
            return String(el ?? '').slice(0,90) || `[${idx}]`;
          }
          const primary=el.path || el.relative_path || el.file || el.tool || el.name || el.title || el.id || el.run_id || el.url || '';
          const range=(Number.isInteger(el.start_line) || Number.isInteger(el.end_line))
            ? ` L${el.start_line ?? '?'}-${el.end_line ?? '?'}`
            : '';
          const sub=el.tool && el.id && primary!==el.id ? ` (${el.id})` : '';
          return (String(primary || `[${idx}]`).slice(0,110) + sub + range).trim();
        };
        for (const [k,v] of Object.entries(parsed).slice(0,64)) {
          const valBytes=Buffer.byteLength(JSON.stringify(v),'utf8');
          const vtype=Array.isArray(v)?'array':(v===null?'null':typeof v);
          keys.push({key:k.slice(0,80),type:vtype,bytes:valBytes,...(Array.isArray(v)?{length:v.length}:{})});
          allEntries.push({kind:'json_key',title:k.slice(0,80),value_type:vtype,bytes:valBytes,...(Array.isArray(v)?{length:v.length}:{})});
          if (Array.isArray(v) && v.length>0 && ['items','results','files','matches','entries','records','runs'].includes(k)) {
            const cap=Math.min(v.length,24);
            for (let idx=0;idx<cap;idx++) {
              const el=v[idx];
              const elBytes=Buffer.byteLength(JSON.stringify(el),'utf8');
              allEntries.push({
                kind:'json_item',
                field:`${k}.${idx}`,
                title:summarizeArrayItem(el,idx),
                bytes:elBytes
              });
            }
          }
        }
        jsonSummary={type:'object',key_count:Object.keys(parsed).length,keys};
      } else if (Array.isArray(parsed)) {
        jsonSummary={type:'array',length:parsed.length};
      }
    }
  }
  const totalEntries=allEntries.length;
  const startIdx=Math.min(offset,totalEntries);
  const pagedEntries=[];
  const budget=Math.max(512,Math.min(limit,SPILL_MAX_LIMIT)-512);
  let used=0;
  for (let i=startIdx;i<totalEntries;i++) {
    const item=allEntries[i];
    const itemLen=JSON.stringify(item).length+2;
    if (pagedEntries.length && (pagedEntries.length>=200 || used+itemLen>budget)) break;
    pagedEntries.push(item);
    used+=itemLen;
  }
  const nextIdx=startIdx+pagedEntries.length;
  const hasMore=nextIdx<totalEntries;
  return {
    total_lines:totalLines,
    total_chars:totalChars,
    total_bytes:totalBytes,
    entries:pagedEntries,
    entry_count:pagedEntries.length,
    total_entries:totalEntries,
    offset:startIdx,
    has_more:hasMore,
    next_offset:hasMore?nextIdx:null,
    chunks,
    ...(jsonSummary?{json_summary:jsonSummary}:{})
  };
}

function paginateAndSearchSpillText(rawText,displayId,input,sourceKind='spill') {
  const rawAction=input.action===undefined?'read':input.action;
  if (typeof rawAction!=='string' || !['read','toc'].includes(rawAction.trim().toLowerCase())) {
    throw Error('action 仅支持 read 或 toc');
  }
  const action=rawAction.trim().toLowerCase();
  const offset=input.offset===undefined?0:input.offset;
  const limit=input.limit===undefined?12000:input.limit;
  if (!Number.isInteger(offset) || offset<0) throw Error('offset 需为非负整数');
  if (!Number.isInteger(limit) || limit<1 || limit>SPILL_MAX_LIMIT) throw Error(`limit 需在 1–${SPILL_MAX_LIMIT} 之间`);
  const wantsToc=action==='toc' || input.toc===true;
  const query=input.query ?? input.pattern;
  const searching=!wantsToc && query!==undefined && query!==null && query!=='';
  const hasLineSlice=input.start_line!==undefined || input.end_line!==undefined;
  const hasField=input.field!==undefined && input.field!==null && input.field!=='';
  const artifactRef={v:1,id:displayId,kind:sourceKind,uri:'artifact_ref:'+displayId};

  let text=rawText;
  let unwrappedField=null;
  if (hasField) {
    text=extractSpillField(rawText,input.field);
    unwrappedField=String(input.field).trim();
  } else if (hasLineSlice || wantsToc || searching) {
    const auto=autoUnwrapSpillText(rawText);
    text=auto.text;
    unwrappedField=auto.unwrappedField;
  }

  if (wantsToc) {
    const tocData=buildSpillToc(text,{offset,limit,rawIsUnwrapped:unwrappedField!==null,rawText});
    return {
      ok:true,
      spill_id:displayId,
      action:'toc',
      artifact_ref:artifactRef,
      ...(unwrappedField?{unwrapped_field:unwrappedField}:{}),
      ...tocData
    };
  }

  if (hasLineSlice && !searching) {
    const startLine=input.start_line===undefined?1:input.start_line;
    if (!Number.isInteger(startLine) || startLine<1) throw Error('start_line 需为 >= 1 的整数');
    if (input.end_line!==undefined && (!Number.isInteger(input.end_line) || input.end_line<startLine)) {
      throw Error('end_line 需为 >= start_line 的整数');
    }
    const lineNumbers=input.line_numbers===true;
    let lines=text.split(/\r?\n/);
    let autoFormattedJson=false;
    if (lines.length===1 && text.length>120 && /^[\s]*[\{\[]/.test(text)) {
      try {
        const pretty=JSON.stringify(JSON.parse(text),null,2);
        if (pretty && pretty.includes('\n')) {
          lines=pretty.split('\n');
          autoFormattedJson=true;
        }
      } catch {}
    }
    const totalLines=lines.length;
    const reqEnd=input.end_line===undefined?Math.min(totalLines,startLine+499):Math.min(totalLines,input.end_line);
    const out=[];
    let usedChars=0;
    let lastLine=startLine-1;
    let truncatedByBudget=false;
    if (startLine<=totalLines) {
      for (let ln=startLine;ln<=reqEnd;ln++) {
        const lineStr=lineNumbers?`${ln}: ${lines[ln-1]}`:lines[ln-1];
        const step=lineStr.length+(out.length?1:0);
        if (out.length && usedChars+step>limit) {
          truncatedByBudget=true;
          break;
        }
        if (!out.length && step>limit) {
          out.push(lineStr.slice(0,limit));
          usedChars=limit;
          lastLine=ln;
          truncatedByBudget=ln<reqEnd || lineStr.length>limit;
          break;
        }
        out.push(lineStr);
        usedChars+=step;
        lastLine=ln;
      }
    }
    const hasMore=lastLine<totalLines;
    return {
      ok:true,
      spill_id:displayId,
      artifact_ref:artifactRef,
      ...(unwrappedField?{unwrapped_field:unwrappedField}:{}),
      start_line:startLine,
      end_line:Math.max(startLine-1,lastLine),
      total_lines:totalLines,
      returned_lines:out.length,
      line_numbers:lineNumbers,
      ...(autoFormattedJson?{auto_formatted_json:true}:{}),
      truncated:truncatedByBudget,
      has_more:hasMore,
      next_start_line:hasMore?lastLine+1:null,
      text:out.join('\n')
    };
  }

  if (searching) {
    if (typeof query!=='string' || query.length<1 || query.length>256) throw Error('query 需要 1–256 个字符');
    const useRegex=input.regex===undefined?false:input.regex;
    if (typeof useRegex!=='boolean') throw Error('regex 需要布尔值');
    const matchMode=useRegex?'regex':'substring';
    let pattern;
    try {
      const src=useRegex?query:query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      pattern=new RegExp(src,'giu');
    } catch(err) {
      throw Error(`query 正则表达式无效：${err.message || err}`);
    }
    // Select one coordinate space for every page, including pages past the last hit.
    if (!hasField && unwrappedField && !pattern.test(text)) {
      text=rawText;
      unwrappedField=null;
    }
    if (!/[\uD800-\uDFFF]/.test(text)) {
      const totalChars=text.length;
      pattern.lastIndex=Math.min(offset,totalChars);
      const matches=[];
      let budget=limit,nextOff=null,previous=0,line=1;
      for (;;) {
        const m=pattern.exec(text);
        if (!m) break;
        const start=m.index,end=start+m[0].length;
        const excerpt=text.slice(Math.max(0,start-120),Math.min(totalChars,end+240));
        if (matches.length && (matches.length>=SPILL_SEARCH_MAX_MATCHES || (start!==matches[matches.length-1].offset && excerpt.length>budget))) {
          if (start===matches[matches.length-1].offset) matches.pop();
          nextOff=start;
          break;
        }
        for (let i=previous;i<start;i++) if (text.charCodeAt(i)===10) line++;
        previous=start;
        matches.push({offset:start,end,line,excerpt:excerpt.slice(0,limit)});
        budget-=excerpt.length;
        if (m[0].length===0) {
          if (pattern.lastIndex>=totalChars) break;
          pattern.lastIndex++;
        }
      }
      return {
        ok:true,spill_id:displayId,artifact_ref:artifactRef,
        ...(unwrappedField?{unwrapped_field:unwrappedField}:{}),
        query,match_mode:matchMode,
        offset,limit,total_chars:totalChars,matches,match_count:matches.length,
        has_more:nextOff!==null,next_offset:nextOff
      };
    }
    const cps=Array.from(text);
    const totalChars=cps.length;
    // Map UTF-16 offset <-> codepoint offset for exact Unicode codepoint parity with Python.
    const cpToU16=new Int32Array(totalChars+1);
    let u16=0;
    for (let i=0;i<totalChars;i++) {
      cpToU16[i]=u16;
      u16+=cps[i].length;
    }
    cpToU16[totalChars]=u16;
    const u16ToCp=target=>{
      let lo=0,hi=totalChars;
      while (lo<hi) {
        const mid=(lo+hi)>>1;
        if (cpToU16[mid]<target) lo=mid+1;
        else hi=mid;
      }
      return lo;
    };
    const startCp=Math.min(offset,totalChars);
    pattern.lastIndex=cpToU16[startCp];
    const matches=[];
    let budget=limit,nextOff=null,previousCp=0,line=1;
    for (;;) {
      const m=pattern.exec(text);
      if (!m) break;
      const start=u16ToCp(m.index),end=u16ToCp(m.index+m[0].length);
      const excerpt=cps.slice(Math.max(0,start-120),Math.min(totalChars,end+240)).join('');
      if (matches.length && (matches.length>=SPILL_SEARCH_MAX_MATCHES || (start!==matches[matches.length-1].offset && excerpt.length>budget))) {
        if (start===matches[matches.length-1].offset) matches.pop();
        nextOff=start;
        break;
      }
      for (let i=previousCp;i<start;i++) if (cps[i]==='\n') line++;
      previousCp=start;
      matches.push({offset:start,end,line,excerpt:Array.from(excerpt).slice(0,limit).join('')});
      budget-=excerpt.length;
      if (m[0].length===0) {
        if (pattern.lastIndex>=text.length) break;
        const nextCp=Math.min(totalChars,start+1);
        pattern.lastIndex=cpToU16[nextCp];
      }
    }
    return {
      ok:true,spill_id:displayId,artifact_ref:artifactRef,
      ...(unwrappedField?{unwrapped_field:unwrappedField}:{}),
      query,match_mode:matchMode,
      offset,limit,total_chars:totalChars,matches,match_count:matches.length,
      has_more:nextOff!==null,next_offset:nextOff
    };
  }

  if (!/[\uD800-\uDFFF]/.test(text)) {
    const totalChars=text.length;
    const start=Math.min(offset,totalChars);
    const end=Math.min(totalChars,start+limit);
    return {
      ok:true,spill_id:displayId,artifact_ref:artifactRef,
      ...(unwrappedField?{unwrapped_field:unwrappedField}:{}),
      offset:start,limit,
      total_chars:totalChars,text:text.slice(start,end),
      next_offset:end<totalChars?end:null
    };
  }
  const cps=Array.from(text);
  const totalChars=cps.length;
  const start=Math.min(offset,totalChars);
  const end=Math.min(totalChars,start+limit);
  return {
    ok:true,spill_id:displayId,artifact_ref:artifactRef,
    ...(unwrappedField?{unwrapped_field:unwrappedField}:{}),
    offset:start,limit,
    total_chars:totalChars,text:cps.slice(start,end).join(''),
    next_offset:end<totalChars?end:null
  };
}

async function resolveSingleSpillItem(itemInput,parentArgs,signal,dispatchOverride) {
  const parsed=parseSpillHandle(itemInput);
  if (parsed.kind==='tracked') {
    const normalizedArgs={...parentArgs,arguments:{...itemInput,spill_id:parsed.id}};
    const trackedReply=await readTrackedResult(normalizedArgs,signal,dispatchOverride);
    if (trackedReply && Array.isArray(trackedReply.content) && typeof trackedReply.content[0]==='string') {
      try {
        const obj=JSON.parse(trackedReply.content[0]);
        if (obj && typeof obj==='object' && !Array.isArray(obj)) return obj;
      } catch {}
    }
    return trackedReply?.ok?{ok:true,spill_id:parsed.displayId,text:String(trackedReply.content?.[0] || '')}:{ok:false,spill_id:parsed.displayId,error:'无法读取后台跟踪回执'};
  }
  let text=null;
  if (parsed.kind==='capsule') {
    const callerRun=extractTrackedRunId(parentArgs);
    if (callerRun && callerRun!==parsed.run_id) throw Error('无权跨任务读取该胶囊引用');
    const loaded=await operationJournal.capsuleLoad({run_id:parsed.run_id,capsule_id:parsed.capsule_id});
    if (!loaded?.ok) throw Error(loaded?.error || `找不到压缩胶囊：${parsed.displayId}`);
    text=JSON.stringify(loaded.capsule);
  } else if (parsed.kind==='blob') {
    const callerRun=extractTrackedRunId(parentArgs);
    if (callerRun && callerRun!==parsed.run_id) throw Error('无权跨任务读取该分块引用');
    const part=await operationJournal.handle({action:'get_part',run_id:parsed.run_id,sha256:parsed.sha256});
    text=part.text;
  } else {
    const filePath=await locateUnifiedSpillFile(parsed);
    if (!filePath) throw Error(`找不到缓存回执：${parsed.id}`);
    text=await retryFs(()=>readFile(filePath,'utf8'));
  }
  return paginateAndSearchSpillText(text,parsed.displayId,itemInput,parsed.kind);
}

export async function resolveUnifiedSpill(args,signal,dispatchOverride=null) {
  const started=Date.now();
  const input=args?.arguments && typeof args.arguments==='object' ? args.arguments : {};
  const meta=extractSessionMeta(args || {});
  if (Object.hasOwn(input,'requests')) {
    let allowed=false,outcome='ok',auditResult=null,auditError=null;
    try {
      await enforceDirectPolicy('office','read_spill',input);
      allowed=true;
      if (!Array.isArray(input.requests) || input.requests.length<1 || input.requests.length>SPILL_MAX_BATCH_REQUESTS) {
        throw Error(`requests 需要 1–${SPILL_MAX_BATCH_REQUESTS} 项溢写读取请求`);
      }
      const effBatchBudget=resolveEffectiveInlineBudget('office.read_spill',input,args);
      const perItemDefaultLimit=Math.max(1000,Math.floor(Math.min(48000,effBatchBudget.budget)/input.requests.length));
      const results=[];
      for (let idx=0;idx<input.requests.length;idx++) {
        const rawItem=input.requests[idx];
        if (!rawItem || typeof rawItem!=='object' || Array.isArray(rawItem)) {
          results.push({index:idx,ok:false,error:'requests 每项需要对象'});
          continue;
        }
        const mergedItem={
          ...(input.action!==undefined && rawItem.action===undefined?{action:input.action}:{}),
          ...(input.line_numbers!==undefined && rawItem.line_numbers===undefined?{line_numbers:input.line_numbers}:{}),
          ...(rawItem.limit===undefined?{limit:Math.min(perItemDefaultLimit,input.limit ?? perItemDefaultLimit)}:{}),
          ...rawItem
        };
        try {
          const itemPayload=await resolveSingleSpillItem(mergedItem,args,signal,dispatchOverride);
          results.push({index:idx,...itemPayload});
        } catch(itemErr) {
          results.push({index:idx,ok:false,spill_id:rawItem.spill_id ?? null,error:String(itemErr?.message || itemErr)});
        }
      }
      const batchPayload={
        ok:results.every(r=>r.ok!==false),
        batch:true,
        count:results.length,
        results
      };
      const rawContent=[JSON.stringify(batchPayload)];
      const effBudget=resolveEffectiveInlineBudget('office.read_spill',input,args);
      const deferWave=args?._defer_wave_budget===true && rawContent[0].length<=256*1024;
      const {content,spillId}=deferWave
        ? {content:rawContent,spillId:null}
        : await truncateAndSpillContent(rawContent,'office.read_spill',effBudget.budget,null,effBudget.tightened?{fillBudget:true}:{});
      auditResult={isError:!batchPayload.ok,content:[{type:'text',text:content[0]}]};
      const chunkOpts=args?.chunk_encoding==='utf8'?{encoding:'utf8'}:{};
      return maybeChunk({
        ok:batchPayload.ok,
        content,
        ...(spillId?{spill_id:spillId}:{}),
        ...(deferWave?{_wave_deferred_budget:effBudget.budget}:{})
      },chunkOpts);
    } catch(error) {
      auditError=error;
      outcome=signal?.aborted?'cancelled':(error.policyDenied?'rejected':'tool_error');
      const msg=String(error.message || error);
      auditResult={isError:true,content:[{type:'text',text:JSON.stringify({ok:false,error:msg})}]};
      return {ok:false,content:[JSON.stringify({ok:false,error:msg})]};
    } finally {
      const diag=buildAuditDiagFields(input,auditResult,auditError,'unified_spill_resolver',meta);
      if (outcome==='ok' && ['pending','failed'].includes(diag.business_outcome)) outcome=diag.business_outcome;
      void recordAudit({time:new Date().toISOString(),tool:'office.read_spill',allowed,outcome,elapsed_ms:Date.now()-started,direct:true,...diag}).catch(()=>{});
    }
  }
  let preParsed=null;
  try {preParsed=parseSpillHandle(input);} catch {}
  if (preParsed?.kind==='tracked') {
    await enforceDirectPolicy('office','read_spill',input);
    const normalizedArgs={...args,arguments:{...input,spill_id:preParsed.id}};
    return readTrackedResult(normalizedArgs,signal,dispatchOverride);
  }
  let allowed=false,outcome='ok',auditResult=null,auditError=null;
  try {
    await enforceDirectPolicy('office','read_spill',input);
    allowed=true;
    const payload=await resolveSingleSpillItem(input,args,signal,dispatchOverride);
    const rawContent=[JSON.stringify(payload)];
    const effBudget=resolveEffectiveInlineBudget('office.read_spill',input,args);
    const deferWave=args?._defer_wave_budget===true && rawContent[0].length<=256*1024;
    const {content,spillId}=deferWave
      ? {content:rawContent,spillId:null}
      : await truncateAndSpillContent(rawContent,'office.read_spill',effBudget.budget,null,effBudget.tightened?{fillBudget:true}:{});
    auditResult={isError:false,content:[{type:'text',text:content[0]}]};
    const chunkOpts=args?.chunk_encoding==='utf8'?{encoding:'utf8'}:{};
    return maybeChunk({
      ok:true,
      content,
      ...(spillId?{spill_id:spillId}:{}),
      ...(deferWave?{_wave_deferred_budget:effBudget.budget}:{})
    },chunkOpts);
  } catch(error) {
    auditError=error;
    outcome=signal?.aborted?'cancelled':(error.policyDenied?'rejected':'tool_error');
    const msg=String(error.message || error);
    auditResult={isError:true,content:[{type:'text',text:JSON.stringify({ok:false,error:msg})}]};
    return {ok:false,content:[JSON.stringify({ok:false,error:msg})]};
  } finally {
    const diag=buildAuditDiagFields(input,auditResult,auditError,'unified_spill_resolver',meta);
    if (outcome==='ok' && ['pending','failed'].includes(diag.business_outcome)) outcome=diag.business_outcome;
    void recordAudit({time:new Date().toISOString(),tool:'office.read_spill',allowed,outcome,elapsed_ms:Date.now()-started,direct:true,...diag}).catch(()=>{});
  }
}

function safeHeadSlice(str,len) {
  if (len<=0) return '';
  if (str.length<=len) return str;
  const code=str.charCodeAt(len-1);
  // Avoid splitting a UTF-16 surrogate pair.
  return code>=0xd800 && code<=0xdbff ? str.slice(0,len-1) : str.slice(0,len);
}

function safeTailSlice(str,len) {
  if (len<=0) return '';
  if (str.length<=len) return str;
  const start=str.length-len;
  const code=str.charCodeAt(start);
  // Avoid starting on a UTF-16 low surrogate.
  return code>=0xdc00 && code<=0xdfff ? str.slice(start+1) : str.slice(start);
}

// Size the serialized page, since escaped quotes, controls and paths can take more space than the source text.
function fitText(text,format,budget) {
  let lo=0,hi=Math.min(text.length,budget);
  while(lo<hi){
    const mid=Math.ceil((lo+hi)/2);
    if(JSON.stringify(format(safeHeadSlice(text,mid))).length<=budget)lo=mid;
    else hi=mid-1;
  }
  return format(safeHeadSlice(text,lo));
}

const WORKER_OMITTED_RE=/\r?\n\.\.\.\s*\[omitted[^\n]*\]\s*\.\.\.\r?\n/;
function fitHeadTailText(text,format,budget,spillId) {
  if (JSON.stringify(format(text)).length<=budget) return format(text);
  let headSrc=text,tailSrc=text;
  const match=WORKER_OMITTED_RE.exec(text);
  if (match) {
    headSrc=text.slice(0,match.index);
    tailSrc=text.slice(match.index+match[0].length);
  }
  const sep=`\n... [omitted, spill_id=${spillId}] ...\n`;
  const build=total=>{
    if (total<=0) return '';
    if (!match && total>=text.length) return text;
    let hLen=Math.min(headSrc.length,Math.floor(total/2));
    let tLen=Math.min(tailSrc.length,total-hLen);
    if (hLen+tLen<total) {
      if (hLen<headSrc.length) hLen=Math.min(headSrc.length,total-tLen);
      else if (tLen<tailSrc.length) tLen=Math.min(tailSrc.length,total-hLen);
    }
    if (hLen>0 && tLen>0) return safeHeadSlice(headSrc,hLen)+sep+safeTailSlice(tailSrc,tLen);
    if (hLen>0) return safeHeadSlice(headSrc,hLen);
    return safeTailSlice(tailSrc,tLen);
  };
  const maxChars=Math.min(headSrc.length+tailSrc.length,budget);
  if (JSON.stringify(format(build(2))).length>budget) return fitText(headSrc,format,budget);
  let lo=0,hi=maxChars;
  while (lo<hi) {
    const mid=Math.ceil((lo+hi)/2);
    if (JSON.stringify(format(build(mid))).length<=budget) lo=mid;
    else hi=mid-1;
  }
  return format(build(lo));
}

function fitArraySlice(items,format,budget) {
  if (!Array.isArray(items) || !items.length) return {count:0,out:format([],0)};
  if (JSON.stringify(format(items,items.length)).length<=budget) return {count:items.length,out:format(items,items.length)};
  let lo=0,hi=items.length;
  while (lo<hi) {
    const mid=Math.ceil((lo+hi)/2);
    if (JSON.stringify(format(items.slice(0,mid),mid)).length<=budget) lo=mid;
    else hi=mid-1;
  }
  return {count:lo,out:format(items.slice(0,lo),lo)};
}

function isColumnarTable(obj) {
  return Boolean(obj && typeof obj==='object' && !Array.isArray(obj) && Array.isArray(obj.cols) && Array.isArray(obj.rows));
}

function isSnapshotPayload(obj) {
  if (!obj || typeof obj!=='object' || Array.isArray(obj)) return false;
  if (!(obj.view || obj.hwnd!=null || obj.tab_id!=null)) return false;
  return obj.controls!==undefined || obj.marks!==undefined || obj.added_controls!==undefined ||
    obj.changed_controls!==undefined || Array.isArray(obj.frames) ||
    typeof obj.main_text==='string' || typeof obj.text==='string';
}

const SNAPSHOT_SKELETON_KEYS=[
  'image_receipt_ids','ok','phase','status','kind','surface','origin','url','hwnd','tab_id','view','protocol',
  'title','anchor','size','dpi','coordinate_space','point_1000_space','partial','control_count','unchanged_count',
  'controls_unchanged','diff_mode','marks_drawn','capture_backend','preview_width','preview_height','image_bounds',
  'region_1000','root_ref','advisory_login','tip','scope','text_offset','next_text_offset','main_text_unchanged',
  'skipped_frames','owner_hwnd','image_unchanged','pixel_diff_ratio','encode_skipped','frame_sha256',
  'title_changed','popup_hwnd','uia_partial','error','reason','message','summary','next'
];

function trimSnapshotPayload(snap,budget,spillMeta={}) {
  const out={...spillMeta,truncated:true};
  // Always prioritize essential structural identity fields first.
  const coreKeys=['image_receipt_ids','ok','hwnd','tab_id','view','url','title','anchor','surface','origin',
    'control_count','marks_drawn','size','dpi','diff_mode','partial'];
  const ordered=[...coreKeys,...SNAPSHOT_SKELETON_KEYS.filter(k=>!coreKeys.includes(k))];
  for (const key of ordered) {
    if (!Object.hasOwn(snap,key) || Object.hasOwn(out,key)) continue;
    let val=snap[key];
    if (val===undefined) continue;
    if (key==='next' && typeof val==='string' && val.length>240) val=safeHeadSlice(val,240);
    if (key==='anchor' && val && typeof val==='object' && !Array.isArray(val)) {
      if (JSON.stringify({...out,anchor:val}).length>budget) {
        const slimAnchor={...val,...(typeof val.title==='string'?{title:safeHeadSlice(val.title,80)}:{})};
        if (JSON.stringify({...out,anchor:slimAnchor}).length<=budget) out.anchor=slimAnchor;
        continue;
      }
    }
    if (JSON.stringify({...out,[key]:val}).length<=budget) out[key]=val;
  }
  // Conflict 1 invariant: preserve marks intact ahead of truncating long controls/text lists.
  if (snap.marks!==undefined) {
    if (isColumnarTable(snap.marks)) {
      if (JSON.stringify({...out,marks:snap.marks}).length<=budget) {
        out.marks=snap.marks;
      } else {
        const fitted=fitArraySlice(snap.marks.rows,(rows,n)=>({
          ...out,marks:{cols:snap.marks.cols,rows},
          ...(n<snap.marks.rows.length?{marks_truncated:true,marks_total:snap.marks.rows.length}:{})
        }),budget);
        Object.assign(out,fitted.out);
      }
    } else if (Array.isArray(snap.marks)) {
      if (JSON.stringify({...out,marks:snap.marks}).length<=budget) {
        out.marks=snap.marks;
      } else {
        const fitted=fitArraySlice(snap.marks,(rows,n)=>({
          ...out,marks:rows,
          ...(n<snap.marks.length?{marks_truncated:true,marks_total:snap.marks.length}:{})
        }),budget);
        Object.assign(out,fitted.out);
      }
    }
  }
  // Keep compact browser context (dialogs/status_messages/removed_refs) if small enough.
  // frames[] is trimmed separately below with the main controls budget so daily frames[] snapshots
  // NEVER get dropped to 0 controls.
  for (const ctxKey of ['dialogs','status_messages','removed_refs']) {
    if (!Array.isArray(snap[ctxKey]) || !snap[ctxKey].length) continue;
    const curLen=JSON.stringify(out).length;
    const maxCtxBudget=curLen+Math.max(256,Math.floor((budget-curLen)*0.25));
    const cand={...out,[ctxKey]:snap[ctxKey]};
    if (JSON.stringify(cand).length<=maxCtxBudget) {
      out[ctxKey]=snap[ctxKey];
    } else {
      const fitted=fitArraySlice(snap[ctxKey],rows=>({...out,[ctxKey]:rows}),maxCtxBudget);
      if (fitted.count>0) out[ctxKey]=fitted.out[ctxKey];
    }
  }
  const hasColumnarControls=isColumnarTable(snap.controls);
  const hasArrayControls=Array.isArray(snap.controls);
  const hasTopControls=hasColumnarControls || hasArrayControls;
  const hasFrames=Array.isArray(snap.frames) && snap.frames.length>0;
  const textKey=typeof snap.main_text==='string' && snap.main_text.length?'main_text'
    :(typeof snap.text==='string' && snap.text.length?'text':null);
  const curLen=JSON.stringify(out).length;
  const remaining=Math.max(0,budget-curLen);

  // If both controls and main_text/text exist (e.g. office.browser snapshot), share budget cleanly.
  let controlsBudget=budget;
  if (hasTopControls && hasFrames) {
    // Reserve a fair slice for frames metadata/subframe controls while prioritizing top-level controls.
    controlsBudget=Math.max(curLen+Math.floor(remaining*0.65),budget-Math.min(2048,Math.floor(remaining*0.25)));
  }
  if (hasTopControls && textKey) {
    const fullTextTest={...out,[textKey]:snap[textKey]};
    if (JSON.stringify(fullTextTest).length<=curLen+Math.floor(remaining*0.35)) {
      out[textKey]=snap[textKey];
    } else {
      const textReserve=Math.min(snap[textKey].length+64,Math.floor(remaining*0.35));
      controlsBudget=Math.min(controlsBudget,Math.max(curLen+Math.floor(remaining*0.55),budget-textReserve));
    }
  }

  if (hasColumnarControls) {
    const total=snap.controls.rows.length;
    const fitted=fitArraySlice(snap.controls.rows,(rows,n)=>({
      ...out,
      controls:{cols:snap.controls.cols,rows},
      ...(n<total?{controls_shown:n,controls_total:total,controls_truncated:true}:{})
    }),controlsBudget);
    Object.assign(out,fitted.out);
  } else if (hasArrayControls) {
    const total=snap.controls.length;
    const fitted=fitArraySlice(snap.controls,(rows,n)=>({
      ...out,
      controls:rows,
      ...(n<total?{controls_shown:n,controls_total:total,controls_truncated:true}:{})
    }),controlsBudget);
    Object.assign(out,fitted.out);
  } else if (Array.isArray(snap.added_controls) || Array.isArray(snap.changed_controls)) {
    for (const dk of ['added_controls','changed_controls']) {
      if (!Array.isArray(snap[dk])) continue;
      const total=snap[dk].length;
      const fitted=fitArraySlice(snap[dk],(rows,n)=>({
        ...out,[dk]:rows,
        ...(n<total?{[dk+'_total']:total}:{})
      }),controlsBudget);
      Object.assign(out,fitted.out);
    }
  }

  if (hasFrames) {
    const frameSkeletonKeys=['frame_id','document_id','url','origin','title','name','control_count',
      'total_control_count','next_control_offset','filtered','text_offset','next_text_offset','ok','surface'];
    const trimFrame=(frame,frameBudget)=>{
      if (!frame || typeof frame!=='object') return null;
      if (JSON.stringify(frame).length<=frameBudget) return frame;
      const fOut={truncated:true};
      for (const fk of frameSkeletonKeys) {
        if (!Object.hasOwn(frame,fk) || frame[fk]===undefined) continue;
        if (JSON.stringify({...fOut,[fk]:frame[fk]}).length<=frameBudget) fOut[fk]=frame[fk];
      }
      const fTextKey=typeof frame.main_text==='string' && frame.main_text.length?'main_text'
        :(typeof frame.text==='string' && frame.text.length?'text':null);
      const fCol=isColumnarTable(frame.controls);
      const fArr=Array.isArray(frame.controls);
      const fBaseLen=JSON.stringify(fOut).length;
      const fRem=Math.max(0,frameBudget-fBaseLen);
      let fCtrlBudget=frameBudget;
      if ((fCol || fArr) && fTextKey) {
        const fullTxt={...fOut,[fTextKey]:frame[fTextKey]};
        if (JSON.stringify(fullTxt).length<=fBaseLen+Math.floor(fRem*0.3)) {
          fOut[fTextKey]=frame[fTextKey];
        } else {
          const txtRes=Math.min(frame[fTextKey].length+48,Math.floor(fRem*0.3));
          fCtrlBudget=Math.max(fBaseLen+Math.floor(fRem*0.65),frameBudget-txtRes);
        }
      }
      if (fCol) {
        const total=frame.controls.rows.length;
        const fitted=fitArraySlice(frame.controls.rows,(rows,n)=>({
          ...fOut,
          controls:{cols:frame.controls.cols,rows},
          ...(n<total?{controls_shown:n,controls_total:total,controls_truncated:true}:{})
        }),fCtrlBudget);
        Object.assign(fOut,fitted.out);
      } else if (fArr) {
        const total=frame.controls.length;
        const fitted=fitArraySlice(frame.controls,(rows,n)=>({
          ...fOut,
          controls:rows,
          ...(n<total?{controls_shown:n,controls_total:total,controls_truncated:true}:{})
        }),fCtrlBudget);
        Object.assign(fOut,fitted.out);
      }
      if (fTextKey && !Object.hasOwn(fOut,fTextKey)) {
        const fullCand={...fOut,[fTextKey]:frame[fTextKey]};
        if (JSON.stringify(fullCand).length<=frameBudget) {
          fOut[fTextKey]=frame[fTextKey];
        } else {
          const fitted=fitText(frame[fTextKey],prefix=>({...fOut,[fTextKey]:prefix,[fTextKey+'_truncated']:true}),frameBudget);
          if (fitted[fTextKey]) Object.assign(fOut,fitted);
        }
      }
      return JSON.stringify(fOut).length<=frameBudget ? fOut : null;
    };
    const framesOut=[];
    const maxFramesBudget=textKey && !Object.hasOwn(out,textKey)
      ? Math.max(JSON.stringify(out).length+Math.floor(Math.max(0,budget-JSON.stringify(out).length)*0.75),budget-Math.min(snap[textKey].length+64,Math.floor(remaining*0.25)))
      : budget;
    for (let fi=0;fi<snap.frames.length;fi++) {
      const prefixLen=JSON.stringify({...out,frames:framesOut}).length;
      const avail=maxFramesBudget-prefixLen-16;
      if (avail<120) break;
      const share=fi===0 && snap.frames.length>1 ? Math.max(Math.floor(avail*0.75),avail-512) : avail;
      const trimmed=trimFrame(snap.frames[fi],Math.min(avail,share));
      if (!trimmed) break;
      const cand={...out,frames:[...framesOut,trimmed]};
      if (JSON.stringify(cand).length<=maxFramesBudget) framesOut.push(trimmed);
      else break;
    }
    if (framesOut.length) {
      out.frames=framesOut;
      if (framesOut.length<snap.frames.length) {
        out.frames_shown=framesOut.length;
        out.frames_total=snap.frames.length;
        out.frames_truncated=true;
      }
    }
  }

  if (textKey && !Object.hasOwn(out,textKey)) {
    const fullCand={...out,[textKey]:snap[textKey]};
    if (JSON.stringify(fullCand).length<=budget) {
      out[textKey]=snap[textKey];
    } else {
      const fitted=fitText(snap[textKey],prefix=>({...out,[textKey]:prefix,[textKey+'_truncated']:true}),budget);
      if (fitted[textKey]) Object.assign(out,fitted);
    }
  }
  return JSON.stringify(out).length<=budget ? out : null;
}

const LIST_PAYLOAD_KEYS=['items','files','matches','rows','windows','tabs','results','entries','downloads','requests','records'];
const LIST_EXTRA_META_KEYS=['root','cols','directory','scan_mode','pattern','search_scope','engine','table','sheet','columns','exact_count','query','sources','match_count','url','format'];
const PRIMARY_TEXT_KEYS=['text','content','output','stdout','diff','patch','body','markdown','stderr'];

function extractPrimaryTextField(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  let bestKey=null;
  let bestLen=0;
  for (const k of PRIMARY_TEXT_KEYS) {
    if (typeof value[k]==='string' && value[k].length>=64 && value[k].length>bestLen) {
      bestKey=k;
      bestLen=value[k].length;
    }
  }
  return bestKey;
}

function hitHistogram(value,tool,budget) {
  if (!value || !['office.files','office.code_context'].includes(tool)) return [];
  const hits=new Map();
  const add=(file,line,count=1)=>{
    if(typeof file!=='string'||!file||!Number.isSafeInteger(line)||line<1)return;
    const hit=hits.get(file);
    if(hit){hit.count+=count;hit.first_line=Math.min(hit.first_line,line);}
    else hits.set(file,{file,count,first_line:line});
  };
  if(value.spilled===true&&Array.isArray(value.hit_histogram)){
    for(const hit of value.hit_histogram){
      if(Number.isSafeInteger(hit?.count)&&hit.count>0)add(hit.file,hit.first_line,hit.count);
    }
  }else if(typeof value.rows==='string'&&value.cols==='rel\tline\ttext'){
    for(const row of value.rows.split('\n')){
      const [file,line]=row.split('\t',2);add(file,Number(line));
    }
  }else if(Array.isArray(value.groups)){
    for(const group of value.groups){
      if(Array.isArray(group?.matches))for(const hit of group.matches)add(group.file,hit?.line);
    }
  }else{
    for(const rows of [value.matches,value.definitions,value.references]){
      if(Array.isArray(rows))for(const hit of rows)add(hit?.relative_path||hit?.path||hit?.file,hit?.line);
    }
    if(Array.isArray(value.callers)){
      const key=hit=>JSON.stringify([hit?.path,hit?.line,hit?.column]);
      const oldCalls=new Set((Array.isArray(value.references)?value.references:[]).filter(r=>r?.kind==='call').map(key));
      for(const hit of value.callers)if(!oldCalls.has(key(hit)))add(hit?.path,hit?.line);
    }
  }
  const result=[];
  let size=20;
  for(const hit of [...hits.values()].sort((a,b)=>b.count-a.count)){
    size+=JSON.stringify(hit).length+1;
    if(size>budget*0.3||result.length===24)break;
    result.push(hit);
  }
  return result;
}
function trimListPayload(value,budget,spillMeta) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  const isTsvRows=typeof value.rows==='string' && value.rows.length>0 && (typeof value.cols==='string' || Array.isArray(value.cols));
  const listKey=!isTsvRows?LIST_PAYLOAD_KEYS.find(k=>Array.isArray(value[k]) && value[k].length>0):null;
  if (!isTsvRows && !listKey) return null;
  let out={...receiptControls(value),...spillMeta,truncated:true};
  const metaCap=Math.floor(budget*0.35);
  for (const key of LIST_EXTRA_META_KEYS) {
    if (!Object.hasOwn(value,key) || Object.hasOwn(out,key)) continue;
    const val=value[key];
    if (val===undefined) continue;
    const cand={...out,[key]:val};
    if (JSON.stringify(cand).length<=metaCap) out=cand;
  }
  if (JSON.stringify(out).length>budget) {
    const small={...spillMeta,truncated:true,...(out.next_cursor?{cursor_in_spill:true}:{})};
    for (const key of ['ok','phase','status','total','complete','next_offset','next_cursor','root','cols','directory','path','url','title',...Object.keys(out)]) {
      if (Object.hasOwn(out,key) && !Object.hasOwn(small,key) && JSON.stringify({...small,[key]:out[key]}).length<=budget) {
        small[key]=out[key];
      }
    }
    out=small;
  }
  if (isTsvRows) {
    const lines=value.rows.split('\n');
    const fitted=fitArraySlice(lines,(slice,n)=>({
      ...out,
      ...(Object.hasOwn(out,'cols')?{}:{cols:value.cols}),
      rows:slice.join('\n'),
      items_shown:n,
      items_total:lines.length
    }),budget);
    if (fitted.count<=0) return null;
    return fitted.out;
  }
  const arr=value[listKey];
  const fitted=fitArraySlice(arr,(slice,n)=>({
    ...out,
    [listKey]:slice,
    items_shown:n,
    items_total:arr.length
  }),budget);
  if (fitted.count>0) return fitted.out;
  // Single oversized structured item (e.g. files:[{path,text}]) -> trim its inner text field cleanly instead of double-escaping JSON.
  const first=arr[0];
  const innerKey=extractPrimaryTextField(first);
  if (innerKey) {
    const { [innerKey]: rawInner, ...firstMeta }=first;
    const fittedItem=fitText(rawInner,prefix=>({
      ...out,
      [listKey]:[{...firstMeta,[innerKey]:prefix,[innerKey+'_truncated']:true}],
      items_shown:1,
      items_total:arr.length
    }),budget);
    if (fittedItem?.[listKey]?.[0]?.[innerKey] && JSON.stringify(fittedItem).length<=budget) {
      return fittedItem;
    }
  }
  return null;
}

function compactReadPage(value,budget) {
  if(!value?.spill_id || !Number.isSafeInteger(value.offset))return null;
  if(typeof value.text==='string'){
    return fitText(value.text,text=>({...value,text,next_offset:text.length===value.text.length?
      value.next_offset:value.offset+Array.from(text).length}),budget);
  }
  if(value.action==='toc' && Array.isArray(value.entries)){
    const base={...value};
    const fitted=fitArraySlice(value.entries,(entries,n)=>({
      ...base,
      entries,
      entry_count:n,
      has_more:n<value.entries.length || value.has_more===true,
      next_offset:n<value.entries.length ? value.offset+n : value.next_offset
    }),budget);
    return fitted.out;
  }
  if(!Array.isArray(value.matches) || !value.matches.length)return null;
  let fields=value;
  const make=matches=>({...fields,matches,match_count:matches.length,
    has_more:matches.length<value.matches.length || value.has_more,
    next_offset:value.matches[matches.length]?.offset ?? value.next_offset});
  const first=value.matches[0];
  const one=excerpt=>make([{...first,excerpt,excerpt_truncated:true}]);
  // Small round budgets can be narrower than the echoed search expression.
  if(JSON.stringify(one('')).length>budget)
    fields={ok:value.ok,spill_id:value.spill_id,offset:value.offset,total_chars:value.total_chars};
  let page;
  for(let n=1;n<=value.matches.length;n++){
    const candidate=make(value.matches.slice(0,n));
    if(JSON.stringify(candidate).length>budget)break;
    page=candidate;
  }
  return page || fitText(first.excerpt||'',one,budget);
}

const receiptControlKeys=['ok','phase','status','kind','review_id','approval_id','resume_ticket','request_id','job_id',
  'run_id','session_id','review_kind','surface','origin','url','hwnd','tab_id','view','running','closed','idle_retry','background_possible',
  'verified','target_verified','launched','total','complete','next_offset','next_cursor','scanned_entries','unreadable','stop_reason',
  'offset','sha256','total_chars','cwd','cleared','source_spill_id','watch_id','seq','deadline_at','poll_hint_ms','intervention',
  'cancelled','decision','path','output_path','app_id','file_id','artifact_id','record_id','paged','format',
  'root','cols','exit_code','lines','total_lines','start_line','end_line','mtime_ns','size','etag',
  'checkpoint_id','diagnostics_pending','diagnostics_id','policy_mode',
  'swarm_id','worker_name','agent_id','workspace_mode','head_seq','latest_seq','since_seq','code','owner','brief_seq'];
function receiptControls(value,includeSnapshot=true) {
  const out={};
  if(!value || Array.isArray(value) || typeof value!=='object')return out;
  for(const key of receiptControlKeys){
    if(Object.hasOwn(value,key) && (value[key]===null || ['boolean','number','string'].includes(typeof value[key])))out[key]=value[key];
  }
  for(const key of ['error','reason','message','summary','next','explanation']){
    if(typeof value[key]==='string')out[key]=safeHeadSlice(value[key],220);
  }
  if(typeof value.title==='string')out.title=safeHeadSlice(value.title,140);
  if(Array.isArray(value.image_receipt_ids))out.image_receipt_ids=value.image_receipt_ids.filter(id=>typeof id==='string' && id.length<=36).slice(0,3);
  if(includeSnapshot && value.snapshot && typeof value.snapshot==='object' && !Array.isArray(value.snapshot)){
    const snap=receiptControls(value.snapshot,false);
    if(Object.keys(snap).length)out.snapshot=snap;
  }
  if(Array.isArray(value.steps))out.steps=value.steps.slice(0,16).map(s=>({step:String(s?.step||'').slice(0,140),status:s?.status}));
  return out;
}

export async function truncateAndSpillContent(content,toolName='',budget=MAX_INLINE_CHARS,existingSpill=null,options={}) {
  options.signal?.throwIfAborted();
  if (!Array.isArray(content) || !content.length) return {content,spillId:null};
  const imageEnvelopes=[];
  const imageFooters=[];
  const textBlocks=[];
  for (const item of content) {
    if (typeof item!=='string') continue;
    if (IMAGE_ENVELOPE_RE.test(item)) imageEnvelopes.push(item);
    else if (item.startsWith(IMAGE_FOOTER_PREFIX)) imageFooters.push(item);
    else textBlocks.push(item);
  }
  if (!textBlocks.length) return {content,spillId:null};
  const rawFullText=textBlocks.length===1?textBlocks[0]:textBlocks.join('\n');
  const wrapped=text=>[text,...imageEnvelopes,...imageFooters];
  const econ=isEconomyReceiptsActive() && toolName!=='office.read_spill' && options?.skipMinify!==true;
  if (econ && options?.input) {
    const autoOut=buildAutoOutlineIfLarge(rawFullText,{toolName,input:options.input,economy:true});
    if (autoOut.applied) {
      const outlineSpillId=existingSpill || options.archiveSpillId || randomBytes(12).toString('hex');
      try {
        await writeSpillAtomic(rawFullText,outlineSpillId,spillsDir(),options.signal);
        const withSpill=buildAutoOutlineIfLarge(rawFullText,{toolName,input:options.input,economy:true,spillId:outlineSpillId});
        return {content:wrapped(withSpill.text),spillId:outlineSpillId};
      } catch {
        return {content:wrapped(autoOut.text),spillId:null};
      }
    }
  }
  const fullText=econ?minifyReceiptText(rawFullText,{toolName,economy:true}):rawFullText;
  if (fullText.length<=budget) {
    return {content:fullText!==rawFullText?wrapped(fullText):content,spillId:null};
  }
  let value;
  try{value=JSON.parse(fullText);}catch{}
  if(toolName==='office.read_spill' && textBlocks.length===1){
    const page=compactReadPage(value,budget);
    if(page && JSON.stringify(page).length<=budget && !(value.text?.length && !page.text?.length))
      return {content:wrapped(JSON.stringify(page)),spillId:null};
  }
  if(existingSpill && !(await stat(join(spillsDir(),existingSpill+'.txt')).catch(()=>null))?.isFile())
    throw Error('原始长回执缓存已失效，无法确认完整内容');
  // P2-02: a receipt the worker already spilled (spilled:true + spill_id) is re-capped against the SAME
  // spill file instead of writing a second spill of its preview (no "spill of a spill").
  let workerSpill=null;
  if(value?.spilled===true && typeof value.spill_id==='string' && /^[A-Za-z0-9_-]{8,64}$/.test(value.spill_id) &&
     ((existingSpill && value.spill_id===existingSpill) ||
      (!existingSpill && (await stat(join(spillsDir(),value.spill_id+'.txt')).catch(()=>null))?.isFile())))
    workerSpill=value.spill_id;

  // C-02: Refuse low-yield receipt spills (source <= 4096 B or net savings < 1024 B) unless reusing
  // an existing/worker spill or caller explicitly forces archive.
  const fullBytes=Buffer.byteLength(fullText,'utf8');
  const allowLowYieldSkip=!existingSpill && !workerSpill && options?.forceSpill!==true;
  if (allowLowYieldSkip && fullBytes<=MIN_SPILL_SOURCE_BYTES && fullText.length<=MIN_SPILL_SOURCE_BYTES) {
    return {content,spillId:null};
  }

  const spillId=existingSpill || workerSpill || options.archiveSpillId || randomBytes(12).toString('hex');
  const fullLength=workerSpill && Number.isSafeInteger(value.total_chars)?value.total_chars:
    existingSpill && value?.spill_id===existingSpill && Number.isSafeInteger(value.receipt_chars)
    ?value.receipt_chars:fullText.length;
  const histogram=hitHistogram(value,toolName,budget);
  const spillMeta={
    ...(histogram.length?{hit_histogram:histogram}:{}),
    spilled:true,
    spill_id:spillId,
    receipt_chars:fullLength,
    ...(value?.spill_id && value.spill_id!==spillId?{source_spill_id:value.spill_id}:{})
  };

  const finalizeSpill=async outText=>{
    if (allowLowYieldSkip) {
      const outBytes=Buffer.byteLength(outText,'utf8');
      const savedBytes=fullBytes-outBytes;
      const savedChars=fullText.length-outText.length;
      if (savedBytes<MIN_WORTHWHILE_SPILL_SAVINGS && savedChars<MIN_WORTHWHILE_SPILL_SAVINGS) {
        return {content,spillId:null};
      }
    }
    if (!existingSpill && !workerSpill) {
      await writeSpillAtomic(fullText,spillId,spillsDir(),options.signal);
    }
    return {content:wrapped(outText),spillId};
  };

  // Wave 1 / P2-04 / Arbitration 4: Structure-aware trimming for snapshots & list/TSV receipts.
  // Never string-truncate JSON or drop marks/anchor/cols/view; fill budget with complete rows/items
  // (including structured workerSpill previews so trimListPayload is never skipped!).
  if (textBlocks.length===1 && value && typeof value==='object' && !Array.isArray(value)) {
    if (!workerSpill && isSnapshotPayload(value)) {
      const trimmed=trimSnapshotPayload(value,budget,spillMeta);
      if (trimmed) return finalizeSpill(JSON.stringify(trimmed));
    } else if (!workerSpill && value.snapshot && isSnapshotPayload(value.snapshot)) {
      const outer={...receiptControls(value,false),...spillMeta,truncated:true};
      if (Array.isArray(value.completed) && value.completed.length) {
        const compCap=Math.floor(budget*0.45);
        if (JSON.stringify({...outer,completed:value.completed}).length<=compCap) {
          outer.completed=value.completed;
        } else {
          const fittedComp=fitArraySlice(value.completed,(rows,n)=>({
            ...outer,completed:rows,completed_shown:n,completed_total:value.completed.length
          }),compCap);
          if (fittedComp.count>0) Object.assign(outer,fittedComp.out);
        }
      }
      const outerLen=JSON.stringify(outer).length;
      const snapBudget=budget-outerLen-16;
      if (snapBudget>=400) {
        const subSnap=trimSnapshotPayload(value.snapshot,snapBudget,{});
        if (subSnap) {
          const combined={...outer,snapshot:subSnap};
          if (JSON.stringify(combined).length<=budget) {
            return finalizeSpill(JSON.stringify(combined));
          }
        }
      }
    }
    const listTrimmed=trimListPayload(value,budget,spillMeta);
    if (listTrimmed) return finalizeSpill(JSON.stringify(listTrimmed));
  }

  let meta={...receiptControls(value),...spillMeta,truncated:true};
  if(JSON.stringify(meta).length>budget){
    const small={spilled:true,truncated:true,spill_id:spillId,...(meta.next_cursor?{cursor_in_spill:true}:{})};
    for(const key of ['ok','phase','status','approval_id','review_id','resume_ticket','request_id','source_spill_id','next_offset',
      'receipt_chars','snapshot','image_receipt_ids','kind','surface','origin','url','hwnd','view','title','tab_id','next_cursor','root','cols',...Object.keys(meta)]){
      if(Object.hasOwn(meta,key)&&!Object.hasOwn(small,key)&&JSON.stringify({...small,[key]:meta[key]}).length<=budget)
        small[key]=meta[key];
    }
    meta=small;
  }
  const primaryTextKey=extractPrimaryTextField(value);
  const fillBudget=options?.fillBudget===true || budget<MAX_INLINE_CHARS || Boolean(primaryTextKey && budget<=TARGETED_READ_INLINE_CHARS);
  const previewFloor=fillBudget?budget:Math.max(2048,JSON.stringify(meta).length+512);
  const previewBudget=Math.min(budget,previewFloor);
  const linePreview=workerSpill && typeof value.preview==='string' && Number.isInteger(value.full_end_line);
  if ((linePreview || ['text','content'].includes(primaryTextKey)) && Number.isInteger(meta.start_line) &&
      Number.isInteger(value.full_end_line ?? meta.end_line)) {
    meta.full_end_line=value.full_end_line ?? meta.end_line;
    delete meta.end_line;
    meta=fitText(linePreview?value.preview:value[primaryTextKey],preview=>({
      ...meta,...(preview?{preview,preview_end_line:meta.start_line+preview.split('\n').length-1}:{})
    }),previewBudget);
  } else if (workerSpill && typeof value.preview==='string') {
    // P2-04: preserve BOTH head and tail of workerSpill's preview instead of slicing off the tail.
    const fitted=fitHeadTailText(value.preview,preview=>({...meta,preview}),previewBudget,spillId);
    if (fitted.preview) meta.preview=fitted.preview;
  } else if (toolName==='office.exec_pty' && value && (typeof value.output==='string' || typeof value.stdout==='string')) {
    const logSrc=typeof value.output==='string'?value.output:value.stdout;
    const fitted=fitHeadTailText(logSrc,preview=>({...meta,preview}),previewBudget,spillId);
    if (fitted.preview) meta.preview=fitted.preview;
  } else if (primaryTextKey) {
    // Arbitration 4: extract the raw unescaped string field (text/content/output/stdout/diff/body)
    // instead of stuffing JSON-serialized fullText into preview (eliminating secondary JSON escaping).
    const rawField=value[primaryTextKey];
    const fitted=fitText(rawField,preview=>({...meta,preview}),previewBudget);
    if (fitted.preview) meta.preview=fitted.preview;
  } else {
    const preview=fitText(fullText,prefix=>({...meta,preview:prefix}),previewBudget);
    if(preview.preview)meta.preview=preview.preview;
  }
  return finalizeSpill(JSON.stringify(meta));
}

export function estimateNetJsonBytes(jsonStr) {
  // .NET JavaScriptSerializer escapes + < > & ' as \u00XX (+5 bytes each).
  const bytes=Buffer.byteLength(jsonStr,'utf8');
  let extra=0;
  for (const ch of ['+','<','>','&',"'"]) {
    for (let i=jsonStr.indexOf(ch);i!==-1;i=jsonStr.indexOf(ch,i+1)) extra+=5;
  }
  return bytes+extra+256;
}

export function estimateDirectWireBytes(jsonStr) {
  // ProjectFolderHost.cs ExecutorCall writes rawResult verbatim as UTF-8 with {"id":...,"reply":} wrapper.
  return Buffer.byteLength(jsonStr,'utf8')+256;
}

let mcpSdkPromise=null;
function loadMcpSdk() {
  return mcpSdkPromise ??= Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js')
  ]).then(([{Client},{StdioClientTransport}])=>({Client,StdioClientTransport}));
}

async function connect(group) {
  if (closing) throw Error('办公引擎正在关闭');
  if (!connections.has(group)) {
    let wire=null;
    const entry=(async()=>{
      const {Client,StdioClientTransport}=await loadMcpSdk();
      if (closing) throw Error('办公引擎正在关闭');
      const client=new Client({name:'gemini-office-native',version:'1'});
      wire=new StdioClientTransport({
        command:process.execPath,
        args:[join(root,'guard-server.mjs'),group],
        cwd:root,
        env:{...process.env},
        stderr:'pipe'
      });
      let diag=Buffer.alloc(0);
      wire.stderr?.on('data',b=>{diag=Buffer.concat([diag,b]).subarray(-4096);});
      client.onclose=()=>{if (connections.get(group)===entry) connections.delete(group);};
      try {
        await client.connect(wire,{timeout:25000});
        if (closing) throw Error('办公引擎正在关闭');
        const listed=await client.listTools(undefined,{timeout:25000});
        return {client,tools:listed.tools};
      } catch(err) {
        client.onclose();
        await wire.close().catch(()=>{});
        const extra=diag.length?' '+diag.toString('utf8').trim().slice(-300):'';
        throw extra?Error(String(err.message || err)+extra):err;
      }
    })();
    connections.set(group,entry);
    entry.catch(()=>{if (connections.get(group)===entry) connections.delete(group);});
  }
  return connections.get(group);
}

function utf8BoundaryBack(bytes,pos) {
  let end=pos;
  while (end>0 && end<bytes.length && (bytes[end] & 0xc0)===0x80) end--;
  return end;
}

function sliceUtf8Chunk(bytes,offset,maxJsonBytes) {
  let end=Math.min(offset+CHUNK_UTF8_BYTES,bytes.length);
  end=utf8BoundaryBack(bytes,end);
  if (end<=offset) {
    end=offset+1;
    while (end<bytes.length && (bytes[end] & 0xc0)===0x80) end++;
  }
  let text=bytes.subarray(offset,end).toString('utf8');
  if (Buffer.byteLength(JSON.stringify(text),'utf8')<=maxJsonBytes) return {end,text};
  let lo=offset,hi=end;
  while (lo<hi) {
    const rawMid=Math.floor((lo+hi+1)/2);
    let mid=utf8BoundaryBack(bytes,rawMid);
    if (mid<=lo) {
      mid=rawMid;
      while (mid<hi && (bytes[mid] & 0xc0)===0x80) mid++;
      if (mid>=hi) break;
    }
    const cand=bytes.subarray(offset,mid).toString('utf8');
    if (Buffer.byteLength(JSON.stringify(cand),'utf8')<=maxJsonBytes) {
      lo=mid;text=cand;
    } else {
      hi=mid-1;
    }
  }
  if (lo<=offset) {
    let oneEnd=offset+1;
    while (oneEnd<bytes.length && (bytes[oneEnd] & 0xc0)===0x80) oneEnd++;
    return {end:oneEnd,text:bytes.subarray(offset,oneEnd).toString('utf8')};
  }
  return {end:lo,text:bytes.subarray(offset,lo).toString('utf8')};
}

export function chunk(id,offset) {
  const entry=spool.get(id);
  const now=Date.now();
  if (!entry || now>entry.until || !Number.isInteger(offset) || offset<0 || offset>=entry.bytes.length) {
    if (entry && now>entry.until) spool.delete(id);
    throw Error('回执分块已失效');
  }
  // Conflict #8 + B-13: Refresh LRU position and active-pin timestamp (<30s) on every active chunk read.
  entry.lastReadAt=now;
  spool.delete(id);
  spool.set(id,entry);
  if (entry.encoding==='utf8') {
    const {end,text}=sliceUtf8Chunk(entry.bytes,offset,DIRECT_WIRE_LIMIT-20000);
    const nextOffset=end<entry.bytes.length?end:null;
    const out={
      ok:true,id,encoding:'utf8',offset,next_offset:nextOffset,bytes:entry.bytes.length,
      sha256:entry.sha256,data:text
    };
    if (nextOffset===null) {
      entry.completed=true;
      entry.until=Math.min(entry.until,now+15000);
    }
    return out;
  }
  const end=Math.min(offset+CHUNK_RAW_BYTES,entry.bytes.length);
  const nextOffset=end<entry.bytes.length?end:null;
  const out={
    ok:true,id,offset,next_offset:nextOffset,bytes:entry.bytes.length,
    sha256:entry.sha256,data:entry.bytes.subarray(offset,end).toString('base64')
  };
  // Keep a short grace window after the final chunk so a transport retry succeeds cleanly.
  if (nextOffset===null) {
    entry.completed=true;
    entry.until=Math.min(entry.until,now+15000);
  }
  return out;
}

export function maybeChunk(result,{encoding='base64',directLimit=null,forceLegacyWireLimit=false}={}) {
  const serialized=JSON.stringify(result);
  // Conflict #8: Receipts within the 8 MiB named pipe + transparent 512 KiB NM chunking ceiling
  // pass directly without triggering secondary spool + native_chunk round-trips.
  const effectiveDirectLimit=(Number.isInteger(directLimit) && directLimit>0)
    ? Math.min(PIPE_DIRECT_WIRE_LIMIT,directLimit)
    : (forceLegacyWireLimit===true ? DIRECT_WIRE_LIMIT : PIPE_DIRECT_WIRE_LIMIT);
  if (serialized.length*3+256<=effectiveDirectLimit) return result;
  if (estimateDirectWireBytes(serialized)<=effectiveDirectLimit) return result;
  const bytes=Buffer.from(serialized,'utf8');
  const now=Date.now();
  for (const [id,item] of spool) if (now>item.until) spool.delete(id);
  if (bytes.length>18*1024*1024) throw Error('图片回执超过传输容量，请缩小范围');
  // Conflict #8: 256-slot LRU spool fallback with <30s active-pin protection against concurrent eviction.
  while (spool.size>=SPOOL_MAX_ENTRIES) {
    let victim=null;
    for (const [candId,candItem] of spool) {
      if (candItem.completed) {
        victim=candId;
        break;
      }
    }
    if (!victim) {
      for (const [candId,candItem] of spool) {
        const lastActive=candItem.lastReadAt || candItem.createdAt || 0;
        if ((now-lastActive)>=SPOOL_ACTIVE_PIN_MS) {
          victim=candId;
          break;
        }
      }
    }
    if (!victim) {
      // Every entry is actively being read (<30s): never evict active-pinned entries under hard ceiling.
      if (spool.size<SPOOL_HARD_MAX_ENTRIES) break;
      victim=spool.keys().next().value;
    }
    if (!victim) break;
    spool.delete(victim);
  }
  const id=randomUUID(),sha256=createHash('sha256').update(bytes).digest('hex');
  const enc=encoding==='utf8'?'utf8':'base64';
  spool.set(id,{bytes,sha256,encoding:enc,completed:false,createdAt:now,lastReadAt:now,until:now+120000});
  return {chunk:chunk(id,0)};
}

function checkNativeCall(name,args) {
  if ((!primary.has(name) && !isExternalToolName(name)) || !args || typeof args!=='object' || Array.isArray(args) ||
     Object.keys(args).some(k=>k.startsWith('_'))) throw Error('未知工具或无效参数');
  // Execution safety and 6-dim / 4-tier desktop/command permissions are enforced by
  // in-process policy.mjs (direct/external tools) and guard-server.mjs + program_jobs.py.
}

function availableToolNameSet() {
  const set=new Set(primary);
  if (inProcessOfficeMod && Array.isArray(inProcessOfficeMod.definitions)) {
    const raw=new Set(inProcessOfficeMod.definitions.map(d=>'office.'+d.name));
    if (!raw.has('office.git')) set.delete('office.git');
  }
  return set;
}

const GIT_CODE_CONTEXT_ONLY_MODES=new Set(['overview','read','tree','symbols','outline_dir','references','checkpoints','undo']);
const GIT_DIFF_ONLY_ARG_KEYS=['stat','name_only','base','target','ref','paths'];
function isGitCodeContextRequest(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) return false;
  const mode=typeof input.mode==='string'?input.mode.trim().toLowerCase():'';
  const act=typeof input.action==='string'?input.action.trim().toLowerCase():'';
  const gitAct=typeof input.git_action==='string'?input.git_action.trim().toLowerCase():'';
  if (mode && GIT_CODE_CONTEXT_ONLY_MODES.has(mode)) return true;
  if (!mode && !gitAct && act && GIT_CODE_CONTEXT_ONLY_MODES.has(act)) return true;
  if (mode==='diff' && !act && !gitAct && !GIT_DIFF_ONLY_ARG_KEYS.some(k=>input[k]!==undefined && input[k]!==null && input[k]!==false)) {
    return true;
  }
  return false;
}

export function resolveNativeCallAlias(name,input) {
  const resolved=resolveToolAlias(name,input,availableToolNameSet());
  if (resolved.canonical==='office.git' && isGitCodeContextRequest(resolved.args)) {
    const src=resolved.args && typeof resolved.args==='object' && !Array.isArray(resolved.args) ? resolved.args : {};
    const mode=typeof src.mode==='string'?src.mode.trim().toLowerCase():'';
    const act=typeof src.action==='string'?src.action.trim().toLowerCase():'';
    if (mode) {
      return {...resolved,canonical:'office.code_context',args:{...src,mode}};
    }
    const {action:_a,...rest}=src;
    return {...resolved,canonical:'office.code_context',args:{...rest,mode:act}};
  }
  return resolved;
}

export function injectPlanSessionArgs(planArgs,meta) {
  const base=planArgs && typeof planArgs==='object' && !Array.isArray(planArgs) ? planArgs : {};
  const hasRunId=base.run_id!==undefined && base.run_id!==null && !(typeof base.run_id==='string' && !base.run_id.trim());
  const hasChatKey=base.chat_key!==undefined && base.chat_key!==null && !(typeof base.chat_key==='string' && !base.chat_key.trim());
  const metaRunId=typeof meta?.run_id==='string' && meta.run_id.trim().length>0 ? meta.run_id.trim() : null;
  const rawMetaChat=typeof meta?.chat_session_id==='string' ? meta.chat_session_id.trim() : '';
  const metaChatKey=(rawMetaChat && rawMetaChat!=='default') ? rawMetaChat.slice(0,256) : null;
  const needsRunId=!hasRunId && Boolean(metaRunId);
  const needsChatKey=!hasChatKey && Boolean(metaChatKey);
  if (!needsRunId && !needsChatKey) return base;
  return {
    ...base,
    ...(needsChatKey ? {chat_key:metaChatKey} : {}),
    ...(needsRunId ? {run_id:metaRunId} : {})
  };
}

// A chat supplies a folder key from extension storage. Only the native folder
// registration supplies the actual project path. An empty key selects global tools.
async function externalWorkspace(args) {
  const hasBinding=Object.hasOwn(args,'project_binding');
  const legacyPath=hasBinding?null:args.project_root || args.workspace_dir;
  if (!legacyPath && !args.project_binding) return hasBinding?'':null;
  const spelling=p=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);
  const hash=p=>createHash('sha256').update(spelling(p)).digest('hex');
  const key=hasBinding?args.project_binding:hash(legacyPath);
  const denied=()=>Object.assign(Error('项目文件夹授权已改变，请重新选择项目'),{policyDenied:true,code:'PROJECT_BINDING_CHANGED'});
  if (typeof key!=='string' || !/^[0-9a-f]{64}$/.test(key)) throw denied();
  try {
    const dir=process.env.GEMINI_OFFICE_STATE || join(root,'office-jobs');
    const record=JSON.parse(await readFile(join(dir,'.project-folders',key.slice(0,20)+'.json'),'utf8'));
    if (record.key!==key || !isAbsolute(record.root) || hash(record.root)!==key) throw denied();
    const path=await realpath(record.root);
    if (spelling(path)!==spelling(record.root) || !(await stat(path)).isDirectory()) throw denied();
    return path;
  } catch {throw denied();}
}

async function runExternalMcpTool(name,input,signal,timeoutMs,workspaceDir=null,meta={},request={},deadlineMs=null) {
  const started=Date.now();
  let allowed=false,outcome='ok',auditResult=null,auditError=null,accessModeUsed=undefined;
  let enforcedPolicy=null,enforcedRisk=null,enforcedBypassed=[];
  const parsedExt=parseExternalToolName(name);
  const serverTag=parsedExt?parsedExt.server:'unknown';
  const workerPool='external_mcp:'+serverTag;
  try {
    const manager=await ensureExternalMcpManager();
    const extMeta=await manager.getTool(name,{workspaceDir,signal}).catch(()=>null);
    const extPolicyOpts={
      workspaceDir,
      trustedReadOnly:Boolean(extMeta?.trustedReadOnly && extMeta?.readOnly),
      desktopCoupled:Boolean(extMeta?.desktopCoupled)
    };
    const enforced=await enforceDirectPolicy('ext',name.slice(4),input,extPolicyOpts);
    enforcedPolicy=enforced.policy;
    enforcedRisk=enforced.risk;
    enforcedBypassed=enforced.bypassedGates || [];
    allowed=true;
    accessModeUsed=enforced.access;
    let catalogVersion,approvedTool,beforeDispatch;
    if (Object.hasOwn(request,'project_binding')) {
      const changed=()=>Object.assign(Error('外部工具权限或声明已改变，请刷新目录'),{policyDenied:true,code:'EXT_MCP_CHANGED'});
      const approval=({policy,access,risk,bypassedGates})=>{
        if (policy.mode!=='autonomous' || access!=='autonomous' || !request.external_version ||
            request._swarm_ctx || meta.recover_only || risk.credential_sensitive || risk.destructive ||
            risk.finance || risk.lan_network || risk.outside_workspace || bypassedGates?.length) return;
        const cached=projectTickets.get(request.binding_ticket)?.catalog;
        if (cached?.scope!==catalogScopeKey(request) || cached.policy!==JSON.stringify(policy) ||
            request.known_version && cached.version!==request.known_version) return;
        const matches=cached.tools.filter(t=>t.name===name);
        if (matches.length===1 && matches[0].catalog_version===request.external_version) return matches[0];
      };
      approvedTool=approval(enforced);
      catalogVersion=request.external_version || extMeta?.catalogVersion;
      if (!extMeta || catalogVersion!==extMeta.catalogVersion && !approvedTool ||
          request.read_only_turn && !extMeta.readOnly) throw changed();
      beforeDispatch=async(tool=extMeta,recovered=false)=>{
        signal?.throwIfAborted();
        if (await externalWorkspace(request)!==workspaceDir || request.read_only_turn && !tool.readOnly) throw changed();
        checkNativeCall(name,input);
        const current=await enforceDirectPolicy('ext',name.slice(4),input,{
          workspaceDir,
          trustedReadOnly:Boolean(tool.trustedReadOnly && tool.readOnly),
          desktopCoupled:Boolean(tool.desktopCoupled)
        });
        if (recovered && meta.run_id && (!(await operationJournal.checkOwner(meta.run_id,meta.run_owner)).ok ||
            await operationJournal.isClosed(meta.run_id))) throw changed();
        if (recovered && (!approvedTool || approval(current)!==approvedTool)) throw changed();
        signal?.throwIfAborted();
        return recovered ? approvedTool : undefined;
      };
    }
    const mcpResult=await manager.callTool(name,input,signal,{timeoutMs,...(deadlineMs!=null?{deadlineMs}:{}),workspaceDir,catalogVersion,beforeDispatch,
      approvedTool,observedVersion:extMeta?.catalogVersion,
      run_id:meta.run_id,operation_id:meta.operation_id,recover_only:meta.recover_only});
    if (mcpResult?.isError) outcome='tool_error';
    auditResult=mcpResult;
    return {mcpResult,leaseInfo:null};
  } catch(error) {
    auditError=error;
    outcome=signal?.aborted?'cancelled':(error.policyDenied?'rejected':(allowed?'failed':'rejected'));
    const msg=String(error.message || error);
    const payload={
      ok:false,
      error:msg,
      ...(error.dispatch_state?{dispatch_state:error.dispatch_state,run_id:error.run_id,operation_id:error.operation_id}:{}),
      ...(error.code?{error_code:error.code}:{}),
      ...(error.circuitOpen?{circuit_open:true,retry_after_ms:error.retry_after_ms}:{})
    };
    auditResult={isError:true,content:[{type:'text',text:JSON.stringify(payload)}]};
    return {mcpResult:auditResult,leaseInfo:null};
  } finally {
    const diag=buildAuditDiagFields(input,auditResult,auditError,workerPool,meta,{
      policyMode:enforcedPolicy?.mode || meta?.policy_mode,
      bypassedGates:collectBypassedGates(enforcedBypassed,meta?._gateway_bypassed_gates),
      riskDims:enforcedRisk?.dimensions
    });
    if(diag.business_outcome==='pending' && (outcome==='ok' || outcome==='tool_error')) outcome='pending';
    else if(outcome==='ok' && diag.business_outcome==='failed') outcome='failed';
    void recordAudit({
      time:new Date().toISOString(),
      tool:name,
      allowed,
      outcome,
      elapsed_ms:Date.now()-started,
      direct:true,
      action:'ext_call',
      ...(accessModeUsed?{mode:accessModeUsed}:{}),
      ...diag
    }).catch(()=>{});
  }
}

function collectBypassedGates(...sources) {
  const out=[];
  const seen=new Set();
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const item of src) {
      if (typeof item!=='string') continue;
      const clean=item.trim();
      if (!clean || clean.length>64 || !/^[A-Za-z0-9_.:-]+$/.test(clean) || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length>=16) return out;
    }
  }
  return out;
}

function isConfirmationPayload(obj) {
  if (!obj || typeof obj!=='object' || Array.isArray(obj)) return false;
  const p=typeof obj.phase==='string'?obj.phase.trim().toLowerCase():'';
  const s=typeof obj.status==='string'?obj.status.trim().toLowerCase():'';
  return Boolean((p && CONFIRMATION_PHASES.has(p)) || (s && CONFIRMATION_PHASES.has(s)));
}

function extractInternalAuditMeta(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) {
    return {publicObj:raw,bypassedGates:[],policyMode:undefined,checkpointId:undefined,editThrough:null};
  }
  const bypassedGates=collectBypassedGates(raw._bypassed_gates,raw.bypassed_gates);
  const policyMode=safeAuditEnum(raw.policy_mode || raw._policy_mode);
  const checkpointId=typeof raw.checkpoint_id==='string' && raw.checkpoint_id.trim()
    ? raw.checkpoint_id.trim().slice(0,96)
    : undefined;
  const editThrough=Array.isArray(raw._edit_through) && raw._edit_through.length ? raw._edit_through : null;
  if (Object.hasOwn(raw,'_bypassed_gates') || Object.hasOwn(raw,'_policy_mode') || Object.hasOwn(raw,'_policy_v2')) {
    const {_bypassed_gates:_bg,_policy_mode:_pm,_policy_v2:_pv2,...rest}=raw;
    return {publicObj:rest,bypassedGates,policyMode,checkpointId,editThrough};
  }
  return {publicObj:raw,bypassedGates,policyMode,checkpointId,editThrough};
}

function wrapDirectMcp(raw,toolName) {
  if (!raw || typeof raw!=='object') return {isError:true,content:[{type:'text',text:'本机执行回执无效'}]};
  const extracted=extractInternalAuditMeta(raw);
  const cleanRaw=extracted.publicObj;
  if (toolName==='windows.Window') {
    const formatted=formatWindowResult(cleanRaw,cleanRaw._action,{includeBinaryImageBlock:false});
    if (isConfirmationPayload(cleanRaw) && formatted?.isError) {
      return {...formatted,isError:false};
    }
    return formatted;
  }
  const {_image,_images,...record}=cleanRaw;
  if (toolName==='windows.App' && record.snapshot) {
    compactObservation(record,_image,'snapshot');
    columnarObservation(record);
  } else if (toolName==='office.browser') {
    columnarObservation(record);
  }
  const images=Array.isArray(_images)?_images:(_image?[_image]:[]);
  const content=[{type:'text',text:JSON.stringify(record)},...images.map(img=>({type:'image',...img}))];
  const structured=record.phase==='waiting_external' || record.phase==='needs_intervention' || isConfirmationPayload(record);
  // Native Messaging is a text channel: only the envelope is forwarded, never a 2nd binary copy.
  return withImageEnvelopes({isError:!structured && (!!record.error || record.ok===false),content},{includeBinaryImageBlock:false});
}

const CACHEABLE_WINDOWS_ACTIONS=new Set(READ_ONLY_VIEW_ACTIONS['windows.Window']);
const CACHEABLE_BROWSER_ACTIONS=new Set(READ_ONLY_VIEW_ACTIONS['office.browser']);
const CACHEABLE_OFFICE_FILES_ACTIONS=new Set(READ_ONLY_VIEW_ACTIONS['office.files']);
const directViewCache=createResultViewCache();
function isCacheableDirectView(name,callInput) {
  if (!resultViewAllowed(name,callInput)) return false;
  if (name==='windows.Window') return CACHEABLE_WINDOWS_ACTIONS.has(callInput?.action);
  if (name==='windows.App') return callInput?.mode==='find';
  if (name==='office.browser') return CACHEABLE_BROWSER_ACTIONS.has(callInput?.action);
  return false;
}
function isCacheableOfficeView(name,callInput) {
  if (!resultViewAllowed(name,callInput)) return false;
  if (name==='office.files') return CACHEABLE_OFFICE_FILES_ACTIONS.has(callInput?.action);
  if (name==='office.web_fetch') {
    const rawMethod=callInput?.method;
    const method=rawMethod==null?'GET':(typeof rawMethod==='string'?rawMethod.trim().toUpperCase():'');
    return (method==='GET' || method==='HEAD') && !callInput?.save_path && !callInput?.async_wait;
  }
  return true;
}
function stripImagesForViewCache(mcpResult) {
  if (!mcpResult || typeof mcpResult!=='object' || !Array.isArray(mcpResult.content)) return mcpResult;
  const filtered=mcpResult.content.filter(block=>{
    if (!block || typeof block!=='object') return false;
    if (block.type==='image') return false;
    if (block.type==='text' && typeof block.text==='string' &&
        (IMAGE_ENVELOPE_RE.test(block.text) || block.text.startsWith(IMAGE_FOOTER_PREFIX))) return false;
    return true;
  });
  const {_image,_images,...rest}=mcpResult;
  return {...rest,content:filtered};
}

const SAFE_AUDIT_ENUM_RE=/^[a-z0-9_.-]{1,48}$/i;
function safeAuditEnum(raw,maxLen=32) {
  if (typeof raw!=='string') return undefined;
  const trimmed=raw.trim();
  if (!trimmed || trimmed.length>maxLen || !SAFE_AUDIT_ENUM_RE.test(trimmed)) return undefined;
  return trimmed;
}
const AUDIT_ERROR_KIND_RULES=[
  ['desktop_stopped',/desktop_stopped|Ctrl\+Alt\+Shift\+Backspace|已由.*停止|桌面操作已急停/i],
  ['is_protected_path',/is_protected_path|受保护|运行配置或账户数据|账户数据|普通工作文件夹|credential_access|credential_sensitive|敏感(?:运行|浏览器|目录|凭据)/i],
  ['unbound_project',/unbound_project|未绑定项目|未选择项目|请在项目面板选择|项目文件夹授权已改变|PROJECT_BINDING_CHANGED|请传\s*project_root/i],
  ['needs_confirmation',/needs_confirmation|needs_review|needs_financial_confirmation|needs_destructive_confirmation|awaiting_user|需要(?:批准|确认|复核|审批)/i],
  ['permission_denied',/READ_ONLY|只读|policy_denied|permission_denied|readonly_denied|swarm_readonly_inherit|权限不足|无权|禁止访问|拒绝访问|access is denied|EACCES|EPERM|not_allowed|browser_instance_mismatch/i],
  ['timeout',/超时|timeout|timed_out|ETIMEDOUT|deadline/i],
  ['cancelled',/取消|aborted|cancelled|canceled|已停止|\bstopped\b/i],
  ['file_not_found',/file_not_found|ENOENT|FileNotFoundError|找不到(?:本机)?文件|找不到(?:项目)?(?:子)?目录|找不到(?:本机)?数据源|找不到目标|找不到缓存回执|找不到活跃的终端会话|未找到(?:文件|目标|外部|已安装)|no such file/i],
  ['syntax_error',/syntax_error|SyntaxError|语法错误|JSON.*(?:解析|格式)|ConvertFrom-Json|ParseException|invalid syntax|Unexpected token/i],
  ['schema_validation',/schema_validation|参数无效|参数错误|无效参数|必填|缺少.*参数|需为.*整数|需为布尔|需在.*之间|二选一|三选一|请选择|格式无效|不支持(?:该|后台读取|回执内查找)|未知(?:工具|原生请求)|invalid argument|missing required/i],
  ['busy_or_conflict',/desktop_busy|user_busy|clipboard_conflict|target_in_use|lease_conflict|并行办公中|正在写入|EBUSY|occupied|locked/i],
  ['view_or_focus_drift',/view_expired|view_changed|focus_changed|user_takeover|effect_unconfirmed|target_obscured|window_closed|frame_changed/i],
  ['path_out_of_scope',/路径越界|不在项目范围|位于绑定项目之外|超出指定.*范围|outside.*project/i],
  ['size_or_limit_exceeded',/超过.*(?:上限|容量)|overflow|too large|EOVERFLOW|limit exceeded/i],
  ['already_exists',/已存在|EEXIST|already exists/i],
  ['network_error',/ECONNREFUSED|ECONNRESET|ENOTFOUND|network|连接失败|无法连接|HTTP\s*[45]\d\d/i]
];
export const CONFIRMATION_PHASES=new Set(['needs_confirmation','needs_review','needs_financial_confirmation','needs_destructive_confirmation','needs_user_login','awaiting_user']);
const ERROR_TYPE_KIND_MAP={
  syntaxerror:'syntax_error',
  jsondecodeerror:'syntax_error',
  filenotfounderror:'file_not_found',
  permissionerror:'permission_denied',
  timeouterror:'timeout',
  valueerror:'schema_validation',
  typeerror:'schema_validation',
  fileexistserror:'already_exists'
};
export function classifyAuditError(error,parsedResult=null,rawText='') {
  const errCode=safeAuditEnum(error?.policyDenied?(error.errorCode || error.code):error?.code,48);
  const parsedErrCode=safeAuditEnum(parsedResult?.error_code ?? parsedResult?.code,48);
  const parsedReason=safeAuditEnum(parsedResult?.reason,48);
  const parsedKind=safeAuditEnum(parsedResult?.kind,48);
  const parsedPhase=safeAuditEnum(parsedResult?.phase ?? parsedResult?.status,48);
  const parsedErrType=typeof parsedResult?.error_type==='string'?parsedResult.error_type.trim().toLowerCase():'';
  const rawErr=typeof parsedResult?.error==='string' ? parsedResult.error
    : (typeof parsedResult?.reason==='string' ? parsedResult.reason
      : (typeof parsedResult?.message==='string' ? parsedResult.message
        : (typeof error?.message==='string' ? error.message
          : (typeof rawText==='string' ? rawText : ''))));
  const combinedSignals=[errCode,parsedErrCode,parsedReason,parsedKind,parsedPhase,parsedErrType,rawErr].filter(Boolean).join(' ');

  let error_kind;
  if (parsedPhase && CONFIRMATION_PHASES.has(parsedPhase.toLowerCase())) {
    error_kind='needs_confirmation';
  } else if (error?.name==='AbortError') {
    error_kind='cancelled';
  } else {
    for (const [kind,re] of AUDIT_ERROR_KIND_RULES) {
      if (re.test(combinedSignals)) {
        error_kind=kind;
        break;
      }
    }
  }
  if (!error_kind && error?.policyDenied) error_kind='permission_denied';
  if (!error_kind && (parsedResult?.expected_params || parsedResult?.help_hint)) error_kind='schema_validation';
  if (!error_kind && parsedErrType && ERROR_TYPE_KIND_MAP[parsedErrType]) {
    error_kind=ERROR_TYPE_KIND_MAP[parsedErrType];
  }
  if (!error_kind && parsedKind) error_kind=parsedKind.toLowerCase();
  if (!error_kind && (error || rawErr || parsedResult?.ok===false || (typeof parsedResult?.exit_code==='number' && parsedResult.exit_code!==0))) {
    error_kind='execution_error';
  }

  let error_code;
  if (error?.policyDenied && errCode) error_code=errCode;
  else if (error?.policyDenied) error_code=error_kind==='is_protected_path' || error_kind==='unbound_project' ? error_kind : 'policy_denied';
  else if (errCode) error_code=errCode;
  else if (error?.name==='AbortError') error_code='aborted';
  else if (parsedErrCode) error_code=parsedErrCode;
  else if (parsedReason) error_code=parsedReason;
  else if (parsedKind) error_code=parsedKind;
  else if (rawErr) {
    const prefixMatch=/^([a-z][a-z0-9_.-]{1,47})(?:\s*[:：]|$)/i.exec(rawErr.trim());
    if (prefixMatch) error_code=prefixMatch[1];
  }
  if (!error_code && error_kind) error_code=error_kind;

  const short_reason=sanitizeShortReason(rawErr || (parsedPhase && CONFIRMATION_PHASES.has(parsedPhase.toLowerCase()) ? parsedPhase : '') || error_code || '');
  return {
    ...(error_code?{error_code}:{}),
    ...(error_kind?{error_kind}:{}),
    ...(short_reason?{short_reason}:{})
  };
}
export function extractSafeErrorCode(error,parsedResult,rawText='') {
  return classifyAuditError(error,parsedResult,rawText).error_code;
}
function buildAuditDiagFields(input,mcpResult,error,workerPool,meta,extra=null) {
  const action=safeAuditEnum(input?.action);
  const mode=safeAuditEnum(input?.mode || input?.scope || input?.kind);
  let parsed=null;
  let rawText='';
  if (Array.isArray(mcpResult?.content) && mcpResult.content[0]?.type==='text' && typeof mcpResult.content[0].text==='string') {
    rawText=mcpResult.content[0].text;
    try {
      const p=JSON.parse(rawText);
      if (p && typeof p==='object' && !Array.isArray(p)) parsed=p;
    } catch {}
  }
  const phase=safeAuditEnum(parsed?.phase || parsed?.status);
  const isConfirmation=Boolean((phase && CONFIRMATION_PHASES.has(phase.toLowerCase())) || isConfirmationPayload(parsed));
  let business=globalThis.GeminiOfficeProtocol.receiptState(parsed||{},!mcpResult?.isError&&!error);
  if (isConfirmation) business='pending';
  const errDiag=error||mcpResult?.isError||business==='pending'||business==='failed'
    ? classifyAuditError(error,parsed,parsed?'':rawText)
    : {};
  const run=meta?.run_id||input?.run_id;
  const policyMode=safeAuditEnum(error?.policyMode || extra?.policyMode || parsed?.policy_mode || meta?.policy_mode);
  const bypassedGates=collectBypassedGates(extra?.bypassedGates,parsed?._bypassed_gates,parsed?.bypassed_gates,meta?._gateway_bypassed_gates);
  const riskDims=collectBypassedGates(error?.riskDims,extra?.riskDims);
  const checkpointId=typeof (extra?.checkpointId ?? parsed?.checkpoint_id)==='string' && String(extra?.checkpointId ?? parsed?.checkpoint_id).trim()
    ? String(extra?.checkpointId ?? parsed?.checkpoint_id).trim().slice(0,96)
    : undefined;
  const taintedExternal=meta?.tainted_external===true;
  return {
    transport_outcome:error?'error':'received',business_outcome:business,
    run_ref:auditRunRef(run),
    ...(meta?.turn_id?{turn_id:meta.turn_id}:{}),
    ...(action?{action}:{}),
    ...(mode?{mode}:{}),
    ...(phase?{phase}:{}),
    ...(policyMode?{policy_mode:policyMode}:{}),
    ...(bypassedGates.length?{bypassed_gates:bypassedGates}:{}),
    ...(riskDims.length?{risk_dims:riskDims}:{}),
    ...(taintedExternal?{tainted_external:true}:{}),
    ...(checkpointId?{checkpoint_id:checkpointId}:{}),
    ...(errDiag.error_code?{error_code:errDiag.error_code}:{}),
    ...(errDiag.error_kind?{error_kind:errDiag.error_kind}:{}),
    ...(errDiag.short_reason?{short_reason:errDiag.short_reason}:{}),
    ...(workerPool?{worker_pool:workerPool}:{})
  };
}

export async function bindDailyBrowser(meta,journal=operationJournal) {
  if(meta.run_id && meta.browser_instance && !meta.recover_only){
    const bound=await journal.bindBrowserInstance(meta.run_id,meta.browser_instance,meta.run_owner);
    if (bound && String(bound).toLowerCase()!==String(meta.browser_instance).toLowerCase()) {
      throw Object.assign(
        Error(`browser_instance_mismatch: 任务 ${meta.run_id} 已绑定浏览器实例 ${bound}，拒绝来自不同实例 ${meta.browser_instance} 的路由`),
        {code:'browser_instance_mismatch',policyDenied:true,bound_browser_instance:bound,requested_browser_instance:meta.browser_instance}
      );
    }
    meta.browser_instance=bound || meta.browser_instance;
  }
}
function usesDailyBrowser(tool,input) {
  if(tool==='browser'){
    if(input?.surface)return input.surface==='daily';
    if(Number.isInteger(input?.tab_id))return input.tab_id>=0;
    return ['tabs','attach','status','cancel'].includes(input?.action);
  }
  if(tool==='browser_workflow')return true;
  if(tool==='verify')return Array.isArray(input?.checks) && input.checks.some(check=>check?.kind==='browser_state');
  if(tool==='batch')return Array.isArray(input?.steps) && input.steps.some(step=>usesDailyBrowser(String(step?.tool).replace(/^office\./,''),step?.args));
  return false;
}

async function runDirectTool(dispatch,name,group,tool,input,signal,meta) {
  const started=Date.now();
  let allowed=false,outcome='ok',leaseInfo=null,auditResult=null,auditError=null;
  let enforcedPolicy=null,enforcedRisk=null,enforcedBypassed=[],downstreamBypassed=[],downstreamPolicyMode=undefined,downstreamCheckpointId=undefined;
  const workerPool=name==='office.browser'?'direct_browser':(name==='office.wait'?'direct_wait':(name==='office.swarm'?'direct_swarm':(name==='office.subagent'?'direct_subagent':'direct_windows')));
  try {
    const enforced=await enforceDirectPolicy(group,tool,input);
    const {policy:p,access,handoffUntil}=enforced;
    enforcedPolicy=p;
    enforcedRisk=enforced.risk;
    enforcedBypassed=enforced.bypassedGates || [];
    if(name==='office.browser' && usesDailyBrowser('browser',input)) await bindDailyBrowser(meta);
    allowed=true;
    let callInput=input,view;
    if (group==='windows' && Object.hasOwn(input,'result_view')) {
      if (!localWindowsViewTools.has(name)) throw Error('这个工具不支持回执内查找，请查看其参数说明。');
      if (tool==='App' && input.mode!=='find') throw Error('只有查找应用（mode=find）支持回执内查找。');
      const {result_view,...original}=input;
      assertResultViewAllowed(name,original);
      view=parseResultView(result_view,name);
      callInput=original;
    } else if (name==='office.browser' && Object.hasOwn(input,'result_view')) {
      const {result_view,...original}=input;
      assertResultViewAllowed(name,original);
      view=parseResultView(result_view,name);
      callInput=original;
    }
    const cacheableView=Boolean(view && !view.unfiltered && isCacheableDirectView(name,callInput));
    const viewScope=name==='office.browser' && meta.browser_instance?{...callInput,browser_instance:meta.browser_instance}:callInput;
    if (cacheableView && view.cursor) {
      const cached=directViewCache.get(name,viewScope,view);
      if (cached) {
        const viewed=viewResult(cached,name,callInput,view);
        directViewCache.set(name,viewScope,view,cached,viewed);
        if (viewed?.isError) outcome='tool_error';
        auditResult=cached;
        return {mcpResult:viewed,leaseInfo};
      }
    }
    let mcpResult;
    let rawDirect=null;
    const captureDirectMeta=raw=>{
      rawDirect=raw;
      const ext=extractInternalAuditMeta(raw);
      downstreamBypassed=ext.bypassedGates;
      downstreamPolicyMode=ext.policyMode;
      downstreamCheckpointId=ext.checkpointId;
      return ext.publicObj;
    };
    if (name==='windows.Window') {
      const raw=captureDirectMeta(await dispatch.window(callInput,signal,meta));
      if (raw?.desktop_lease?.queued) leaseInfo=raw.desktop_lease;
      mcpResult=formatWindowResult(raw,callInput.action,{includeBinaryImageBlock:false,verbose:callInput?.verbose===true});
      if (isConfirmationPayload(raw) && mcpResult?.isError) mcpResult={...mcpResult,isError:false};
    } else if (name==='windows.App') {
      const raw=captureDirectMeta(await dispatch.application(callInput,signal,meta));
      if (raw?.desktop_lease?.queued) leaseInfo=raw.desktop_lease;
      mcpResult=wrapDirectMcp(raw,name);
    } else if (name==='windows.Screen' || name==='windows.Clipboard') {
      const raw=captureDirectMeta(await dispatch.media(tool,callInput,signal,meta));
      if (raw?.desktop_lease?.queued) leaseInfo=raw.desktop_lease;
      mcpResult=wrapDirectMcp(raw,name);
    } else if (name==='windows.ControlStatus') {
      const native=captureDirectMeta(await dispatch.control(callInput,signal,meta));
      if (native?.error || native?.ok===false) {
        mcpResult={isError:true,content:[{type:'text',text:JSON.stringify(native)}]};
      } else {
        const status={
          ...native,
          access_mode:access,
          policy_v2:buildPolicySummary(p),
          policy_corrupt:Boolean(p.corrupt),
          desktop_handoff_until:handoffUntil,
          window_input:'target_window',
          parallel_app_launch:p.raw_mode!=='read_only_validation',
          ...(isForegroundAccess(access)?{foreground_ready:!native.desktop_stopped}:access==='background'?{handoff_control:'Gemini 本地办公扩展面板'}:{})
        };
        mcpResult={isError:false,content:[{type:'text',text:JSON.stringify(status)}]};
      }
    } else if (name==='office.browser') {
      const raw=captureDirectMeta(await dispatch.browser(callInput,signal,meta));
      mcpResult=wrapDirectMcp(raw,name);
    } else if (name==='office.wait') {
      const raw=captureDirectMeta(await dispatch.wait(callInput,signal,meta));
      mcpResult=wrapDirectMcp(raw,name);
    } else if (name==='office.swarm') {
      const raw=captureDirectMeta(await dispatch.swarm(callInput,signal,meta));
      mcpResult=wrapDirectMcp(raw,name);
    } else if (name==='office.subagent') {
      const raw=captureDirectMeta(await dispatch.subagent(callInput,signal,meta));
      mcpResult=wrapDirectMcp(raw,name);
    } else {
      throw Error('未知本机直连工具');
    }
    const isConfirmation=isConfirmationPayload(rawDirect);
    if (isConfirmation && mcpResult?.isError) mcpResult={...mcpResult,isError:false};
    const rawMcpResult=mcpResult;
    if (view) mcpResult=viewResult(rawMcpResult,name,callInput,view);
    if (cacheableView) directViewCache.set(name,viewScope,view,stripImagesForViewCache(rawMcpResult),mcpResult);
    const hintSessionKey=meta?.chat_session_id || meta?.run_id || 'default';
    if (isConfirmation) {
      outcome='pending';
    } else if (mcpResult.isError) {
      outcome='tool_error';
      if (Array.isArray(mcpResult.content) && mcpResult.content[0]?.type==='text') {
        const rawText=mcpResult.content[0].text;
        let parsed=null;
        try {parsed=JSON.parse(rawText);} catch {}
        if (isConfirmationPayload(parsed)) {
          mcpResult={...mcpResult,isError:false};
          outcome='pending';
        } else if (parsed && typeof parsed==='object' && !Array.isArray(parsed) && !parsed.expected_params && !parsed.help_hint) {
          const hint=await directSchemaHint(name,callInput,parsed.error || '',parsed,hintSessionKey);
          if (hint) mcpResult={...mcpResult,content:[{...mcpResult.content[0],text:JSON.stringify({...parsed,...hint})},...mcpResult.content.slice(1)]};
        } else if (!parsed) {
          const hint=await directSchemaHint(name,callInput,rawText,null,hintSessionKey);
          if (hint) mcpResult={...mcpResult,content:[{...mcpResult.content[0],text:JSON.stringify({ok:false,error:rawText,...hint})},...mcpResult.content.slice(1)]};
        }
      }
    } else {
      resetDirectSchemaStreak(hintSessionKey,name);
    }
    auditResult=rawMcpResult;
    return {mcpResult,leaseInfo};
  } catch(error) {
    auditError=error;
    outcome=signal?.aborted?'cancelled':(error.policyDenied?'rejected':(allowed?'failed':'rejected'));
    const msg=String(error.message || error);
    const hintSessionKey=meta?.chat_session_id || meta?.run_id || 'default';
    const stopped=runSoftStopReceipt(error,signal);
    if(stopped){
      auditResult={isError:true,content:[{type:'text',text:JSON.stringify(stopped)}]};
      return {mcpResult:auditResult,leaseInfo};
    }
    const hint=error.policyDenied?null:await directSchemaHint(name,input,msg,null,hintSessionKey);
    const text=hint?JSON.stringify({ok:false,error:msg,...hint}):msg;
    auditResult={isError:true,content:[{type:'text',text}]};
    return {mcpResult:auditResult,leaseInfo};
  } finally {
    // Metadata only (6.1 #7); non-sensitive enum fields only, zero business content/URLs/credentials.
    const diag=buildAuditDiagFields(input,auditResult,auditError,workerPool,meta,{
      policyMode:downstreamPolicyMode || enforcedPolicy?.mode || meta?.policy_mode,
      bypassedGates:collectBypassedGates(enforcedBypassed,downstreamBypassed,meta?._gateway_bypassed_gates),
      riskDims:enforcedRisk?.dimensions,
      checkpointId:downstreamCheckpointId
    });
    if(diag.business_outcome==='pending' && (outcome==='ok' || outcome==='tool_error')) outcome='pending';
    else if(outcome==='ok' && diag.business_outcome==='failed') outcome='failed';
    void recordAudit({time:new Date().toISOString(),tool:name,allowed,outcome,elapsed_ms:Date.now()-started,direct:true,...diag}).catch(()=>{});
  }
}

function hasDirectHandler(dispatch,name) {
  if (!dispatch || !DIRECT_TOOLS.has(name)) return false;
  if (name==='windows.Window') return typeof dispatch.window==='function';
  if (name==='windows.App') return typeof dispatch.application==='function';
  if (name==='windows.Screen' || name==='windows.Clipboard') return typeof dispatch.media==='function';
  if (name==='windows.ControlStatus') return typeof dispatch.control==='function';
  if (name==='office.browser') return typeof dispatch.browser==='function';
  if (name==='office.wait') return typeof dispatch.wait==='function';
  if (name==='office.swarm') return typeof dispatch.swarm==='function';
  if (name==='office.subagent') return typeof dispatch.subagent==='function';
  return false;
}

let inProcessOfficePromise=null;
let inProcessOfficeMod=null;
let inProcessOfficeLoaded=null;
const officeViewCache=createResultViewCache();

function loadInProcessOffice() {
  if (closing) return Promise.resolve(null);
  if (inProcessOfficePromise) return inProcessOfficePromise;
  inProcessOfficePromise=(async()=>{
    try {
      const mod=await import('../office/server.mjs');
      if (typeof mod?.callOffice!=='function' || !Array.isArray(mod?.definitions)) return null;
      inProcessOfficeMod=mod;
      if (directDispatch && typeof mod.warmOfficePools==='function') {
        try {mod.warmOfficePools();} catch {}
      }
      const rawDefs=mod.definitions;
      const backendViews=new Set(rawDefs.filter(t=>Object.hasOwn(t.inputSchema?.properties || {},'result_view')).map(t=>t.name));
      const list=structuredClone([...rawDefs,runtimeStatusTool]);
      const viewTools=new Set(list.filter(tool=>addResultView('office',tool)).map(tool=>tool.name));
      compactCatalog('office',list);
      const catalog=list
        .map(tool=>({...tool,name:'office.'+tool.name}))
        .filter(tool=>primary.has(tool.name))
        .map(tool=>tool.name==='office.browser'?enrichBrowserCatalogTool(tool):(tool.name==='office.wait'?enrichWaitCatalogTool(tool):tool));
      const rawNames=new Set(rawDefs.map(t=>t.name));
      const loaded={mod,catalog,rawNames,backendViews,viewTools};
      inProcessOfficeLoaded=loaded;
      return loaded;
    } catch {
      inProcessOfficePromise=null;
      return null;
    }
  })();
  return inProcessOfficePromise;
}

function queueEditDiagnostics(dispatch,meta,tool,input,value) {
  const edit=tool==='apply_patch'||tool==='code_patch'||(tool==='files'&&input.action==='write_text')||
    (tool==='code_context'&&input.mode==='revert_hunk');
  if(!edit||input.preview||input.skip_diagnostics||value.ok===false||value.reused||isConfirmationPayload(value)||
    ['undo','checkpoints'].includes(input.action)||!meta.backgroundDiagnostics)return;
  const paths=extractPatchedFilePaths(value,input.cwd||input.project_root||meta.project_root||'');
  if(!paths.length)return;
  const event={event:'edit_diagnostics',browser_instance:meta.browser_instance,chat_tab_id:meta.chat_tab_id,
    run_id:meta.run_id,chat_route:meta.chat_route,checkpoint_id:value.checkpoint_id,paths,
    diagnostics_id:randomBytes(10).toString('hex'),started_at:Date.now()};
  value.diagnostics_pending=true;
  value.diagnostics_id=event.diagnostics_id;
  void runPostEditDiagnostics(paths).then(
    result=>dispatch.onEditDiagnostics({...event,result}),
    error=>dispatch.onEditDiagnostics({...event,error:error.message})
  );
}

async function runInProcessOfficeTool(officeMod,dispatch,name,tool,input,signal,meta,request={}) {
  meta.backgroundDiagnostics=Boolean(dispatch?.onEditDiagnostics&&meta.browser_instance&&Number.isInteger(meta.chat_tab_id)&&
    (meta.run_id||meta.chat_route)&&!input.skip_diagnostics);
  const started=Date.now();
  let allowed=false,outcome='ok',leaseInfo=null,auditResult=null,auditError=null;
  let enforcedPolicy=null,enforcedRisk=null,enforcedBypassed=[],downstreamBypassed=[],downstreamPolicyMode=undefined,downstreamCheckpointId=undefined;
  try {
    const enforced=(meta.recover_only && tool==='files')
      ? await enforceDirectPolicy('office','status',{})
      : await enforceDirectPolicy('office',tool,input);
    enforcedPolicy=enforced.policy;
    enforcedRisk=enforced.risk;
    enforcedBypassed=enforced.bypassedGates || [];
    if(usesDailyBrowser(tool,input)) await bindDailyBrowser(meta);
    allowed=true;
    let callInput=input,view=null;
    if (Object.hasOwn(input,'result_view') && !officeMod.backendViews.has(tool)) {
      if (!officeMod.viewTools.has(tool)) throw Error('这个工具不支持回执内查找，请查看其参数说明。');
      const {result_view,...original}=input;
      assertResultViewAllowed(name,original);
      view=parseResultView(result_view,name);
      callInput=original;
    }
    const cacheableOfficeView=Boolean(view && !view.unfiltered && isCacheableOfficeView(name,callInput));
    if (cacheableOfficeView && view.cursor) {
      const cached=officeViewCache.get(name,callInput,view);
      if (cached) {
        const viewed=viewResult(cached,name,callInput,view);
        officeViewCache.set(name,callInput,view,cached,viewed);
        if (viewed?.isError) outcome='tool_error';
        auditResult=cached;
        return {mcpResult:viewed,leaseInfo};
      }
    }
    const invokeCore=async(opSignal=signal)=>{
      if (tool==='web_fetch' && callInput?.async_wait===true && callInput?.save_path && typeof dispatch?.wait==='function') {
        return dispatch.wait({...callInput,action:'start',kind:'download_http'},opSignal,meta);
      }
      if (tool==='batch' && dispatch) {
        const batchDeps={
          externalSchema:async stepTool=>{
            if(!isExternalToolName(stepTool))return null;
            const expected=request.batch_external_versions?.[stepTool];
            const cached=projectTickets.get(request.binding_ticket)?.catalog;
            if(!expected || !meta.run_id || !input.request_id || !cached || cached.scope!==catalogScopeKey(request) ||
               !cached.tools.some(t=>t.name===stepTool && t.catalog_version===expected))throw Error('批次外部工具缺少当前目录授权或请求编号');
            const workspaceDir=await externalWorkspace(request);
            const descriptor=await (await ensureExternalMcpManager()).getTool(stepTool,{workspaceDir,signal:opSignal});
            if(descriptor?.catalogVersion!==expected)throw Error('批次外部工具声明已改变');
            return descriptor.inputSchema;
          },
          callExternal:async(stepTool,stepArgs,stepSig,index,capacity)=>{
            const id='batch_'+createHash('sha256').update(JSON.stringify([input.request_id,index])).digest('hex');
            const media={capacity,images:[]};
            const sub=await nativeRequest('native_call',{...request,name:stepTool,arguments:stepArgs,operation_id:id,
              [batchImageSink]:media,external_version:request.batch_external_versions[stepTool],read_id:undefined,reference_targets:undefined},stepSig,dispatch);
            const receipt=sub?.chunk?reassembleChunkedReply(sub):sub;
            if(!receipt)throw Error('批次外部回执缺失');
            return media.images.length?{...receipt,_images:media.images}:receipt;
          },
          callExecutor:(execMethod,execArgs,execSig)=>{
            if (execMethod==='window' && typeof dispatch.window==='function') return dispatch.window(execArgs,execSig,meta);
            if (execMethod==='browser' && typeof dispatch.browser==='function') return dispatch.browser(execArgs,execSig,meta);
            if (execMethod==='application' && typeof dispatch.application==='function') return dispatch.application(execArgs,execSig,meta);
            if (execMethod==='control' && typeof dispatch.control==='function') return dispatch.control(execArgs,execSig,meta);
            if (execMethod==='media' && typeof dispatch.media==='function') {
              return dispatch.media(execArgs?.tool,execArgs,execSig,meta);
            }
            if ((execMethod==='screen' || execMethod==='clipboard') && typeof dispatch.media==='function') {
              return dispatch.media(execMethod==='screen'?'Screen':'Clipboard',execArgs,execSig,meta);
            }
            if (execMethod.startsWith('watch_') && typeof dispatch.wait==='function') {
              return dispatch.wait({...execArgs,action:execMethod.slice(6)},execSig,meta);
            }
            if (execMethod.startsWith('swarm_') && typeof dispatch.swarm==='function') {
              return dispatch.swarm({...execArgs,action:execMethod.slice(6)},execSig,meta);
            }
            throw Error('批处理不支持该本机调用：'+execMethod);
          },
          callOffice:async(stepTool,stepArgs,stepSig)=>{
            if (stepTool==='browser' && typeof dispatch.browser==='function') return dispatch.browser(stepArgs,stepSig,meta);
            if (stepTool==='wait' && typeof dispatch.wait==='function') return dispatch.wait(stepArgs,stepSig,meta);
            if (stepTool==='swarm' && typeof dispatch.swarm==='function') return dispatch.swarm(stepArgs,stepSig,meta);
            if (stepTool==='web_fetch' && stepArgs?.async_wait===true && stepArgs?.save_path && typeof dispatch.wait==='function') {
              return dispatch.wait({...stepArgs,action:'start',kind:'download_http'},stepSig,meta);
            }
            // P2-03 + Wave 4A 1B: Inject session chat_key & run_id for plan steps inside office.batch just like direct office.plan.
            if (stepTool==='plan') {
              return officeMod.mod.callOffice(stepTool,injectPlanSessionArgs(stepArgs,meta),stepSig,null,meta);
            }
            if (stepTool==='project_context') {
              const pcAct=String(stepArgs?.action || stepArgs?.mode || '').toLowerCase();
              if ((pcAct==='search_capsules' || pcAct==='task_threads') && typeof dispatch?.workspaceRegistry==='function') {
                return dispatch.workspaceRegistry({...stepArgs,action:pcAct});
              }
            }
            const result=await officeMod.mod.callOffice(stepTool,stepArgs,stepSig,null,meta);
            queueEditDiagnostics(dispatch,meta,stepTool,stepArgs,result);
            return result;
          }
        };
        return officeMod.mod.callOffice('batch',callInput,opSignal,batchDeps,meta);
      }
      if (tool==='project_context') {
        const pcAct=String(callInput?.action || callInput?.mode || '').toLowerCase();
        if ((pcAct==='search_capsules' || pcAct==='task_threads') && typeof dispatch?.workspaceRegistry==='function') {
          return dispatch.workspaceRegistry({...callInput,action:pcAct});
        }
      }
      if (tool==='plan') {
        return officeMod.mod.callOffice(tool,injectPlanSessionArgs(callInput,meta),opSignal,null,meta);
      }
      if (tool==='python_script' && callInput?.enable_tools!==false && typeof dispatch?.issueSdkBridgeSession==='function') {
        const sdkSession=await dispatch.issueSdkBridgeSession({
          projectRoot:String(callInput?.project_root || meta?.project_root || '').trim(),
          readOnlyTurn:Boolean(meta?.read_only_turn || enforcedPolicy?.mode==='readonly'),
          meta
        });
        try {
          return await officeMod.mod.callOffice(tool,callInput,opSignal,{sdkBridge:sdkSession},meta);
        } finally {
          sdkSession?.revoke?.();
        }
      }
      return officeMod.mod.callOffice(tool,callInput,opSignal,null,meta);
    };
    let raw;
    if (name==='office.open_output' && typeof dispatch?.withDesktopLease==='function') {
      const wrapped=await dispatch.withDesktopLease('office.open_output',callInput,meta,signal,invokeCore);
      raw=wrapped.value;
      if (wrapped.lease?.queued) leaseInfo=wrapped.lease;
    } else {
      raw=await invokeCore(signal);
    }
    const extracted=extractInternalAuditMeta(raw && typeof raw==='object' && !Array.isArray(raw) ? raw : {ok:false,error:'本机执行回执无效'});
    downstreamBypassed=extracted.bypassedGates;
    downstreamPolicyMode=extracted.policyMode;
    downstreamCheckpointId=extracted.checkpointId;
    const editThrough=extracted.editThrough || null;
    const {_image,_images,...value}=extracted.publicObj;
    const hintSessionKey=meta?.chat_session_id || meta?.run_id || 'default';
    const isConfirmation=isConfirmationPayload(value);
    if (!isConfirmation && value.ok===false && value.error && !value.expected_params && !value.help_hint && typeof officeMod.mod.schemaHintFor==='function') {
      const hint=officeMod.mod.schemaHintFor(tool,callInput,value.error,value,{sessionKey:hintSessionKey});
      if (hint) Object.assign(value,hint);
    } else if (value.ok!==false && typeof officeMod.mod.resetSchemaErrorStreak==='function') {
      try {officeMod.mod.resetSchemaErrorStreak(hintSessionKey,name);} catch {}
    }
    queueEditDiagnostics(dispatch,meta,tool,callInput,value);
    const images=Array.isArray(_images)?_images:(_image?[_image]:[]);
    const checkResult=tool==='code_check' && ['failed','no_tests','cancelled','timed_out'].includes(value.phase);
    // S8-03: Confirmation / human-assist phases MUST keep isError: false and outcome: 'pending' (never 'tool_error').
    let mcpResult=withImageEnvelopes({
      content:[{type:'text',text:JSON.stringify(value)},...images.map(image=>({type:'image',...image}))],
      isError:value.ok===false && !checkResult && !isConfirmation
    },{includeBinaryImageBlock:false});
    const viewed=view?viewResult(mcpResult,name,callInput,view):mcpResult;
    if (cacheableOfficeView) officeViewCache.set(name,callInput,view,stripImagesForViewCache(mcpResult),viewed);
    if (isConfirmation) outcome='pending';
    else if (viewed?.isError) outcome='tool_error';
    auditResult=mcpResult;
    return {mcpResult:viewed,leaseInfo,...(editThrough?{editThrough}:{})};
  } catch(error) {
    auditError=error;
    outcome=signal?.aborted?'cancelled':(error.policyDenied?'rejected':(allowed?'failed':'rejected'));
    const msg=String(error.message || error);
    const hintSessionKey=meta?.chat_session_id || meta?.run_id || 'default';
    const stopped=runSoftStopReceipt(error,signal);
    if(stopped){
      auditResult={isError:true,content:[{type:'text',text:JSON.stringify(stopped)}]};
      return {mcpResult:auditResult,leaseInfo};
    }
    const hint=!error.policyDenied && typeof officeMod.mod.schemaHintFor==='function'
      ? officeMod.mod.schemaHintFor(tool,input,msg,null,{sessionKey:hintSessionKey})
      : null;
    const text=hint?JSON.stringify({ok:false,error:msg,...hint}):msg;
    auditResult={isError:true,content:[{type:'text',text}]};
    return {mcpResult:auditResult,leaseInfo};
  } finally {
    const diag=buildAuditDiagFields(input,auditResult,auditError,'in_process_office',meta,{
      policyMode:downstreamPolicyMode || enforcedPolicy?.mode || meta?.policy_mode,
      bypassedGates:collectBypassedGates(enforcedBypassed,downstreamBypassed,meta?._gateway_bypassed_gates),
      riskDims:enforcedRisk?.dimensions,
      checkpointId:downstreamCheckpointId
    });
    if(diag.business_outcome==='pending' && (outcome==='ok' || outcome==='tool_error')) outcome='pending';
    else if(outcome==='ok' && diag.business_outcome==='failed') outcome='failed';
    void recordAudit({time:new Date().toISOString(),tool:name,allowed,outcome,elapsed_ms:Date.now()-started,direct:true,...diag}).catch(()=>{});
  }
}

async function checkHostPermissionsActive(args=null) {
  return typeof args?.host_permissions_active==='boolean' ? args.host_permissions_active : null;
}

const DAILY_CHANNEL_CACHE_TTL_MS=2000;
let dailyChannelCache=null;
let dailyChannelInFlight=null;
export function _resetDailyChannelCacheForTest() {
  dailyChannelCache=null;
  dailyChannelInFlight=null;
}

export async function checkDailyBrowserChannel({browserInstance,readdirFn=readdir,ttlMs=DAILY_CHANNEL_CACHE_TTL_MS,force=false,useCache=undefined}={}) {
  if (process.platform!=='win32') return 'disconnected';
  const cacheEnabled=!force && (typeof useCache==='boolean' ? useCache : readdirFn===readdir);
  const now=Date.now();
  const officeBase=join(root,'office').replace(/[\\/]+$/,'').toUpperCase();
  const prefix='geminiofficebrowser-'+createHash('sha256').update(officeBase,'utf8').digest('hex').slice(0,20);
  const list=async()=>{
    try { return (await readdirFn('\\\\.\\pipe\\')).map(p=>String(p).toLowerCase()).filter(p=>p===prefix || p.startsWith(prefix+'-')); }
    catch { return []; }
  };
  let pipes;
  if (!cacheEnabled) pipes=await list();
  else if (dailyChannelCache && now-dailyChannelCache.at<ttlMs) pipes=dailyChannelCache.value;
  else {
    dailyChannelInFlight??=list().then(value=>{dailyChannelCache={at:Date.now(),value};return value;})
      .finally(()=>{dailyChannelInFlight=null;});
    pipes=await dailyChannelInFlight;
  }
  if(browserInstance) return pipes.includes(prefix+'-'+browserInstance)?'connected':'disconnected';
  return pipes.length>1?'requires_instance':pipes.length?'connected':'disconnected';
}

async function readEnvironment(dispatch,signal) {
  if (envCache && Date.now()-envCache.at<4000) return envCache.data;
  let data;
  if (typeof dispatch?.environment==='function') {
    data=await dispatch.environment(signal);
  } else {
    if (!fallbackEnvironment) fallbackEnvironment=createWindowPool(1,'--window-worker',{env:{GEMINI_WINDOW_OCR_ALLOWED:'0',GEMINI_WINDOW_WORKER_ROLE:'no-ocr'}});
    data=await fallbackEnvironment.call('./cua-v2/win_media.py',{tool:'Environment'},signal,signal,{idempotent:true});
  }
  envCache={at:Date.now(),data};
  return data;
}

// All tabs share this executor. A relay-issued ticket is scoped to a verified
// chat + project selection. An invalidation also reaches requests in worker queues.
const projectTickets=new Map();
function ticketSignal(ticket,revoke=false) {
  if (typeof ticket!=='string' || !/^[a-f0-9-]{36}$/i.test(ticket)) throw Error('聊天绑定凭证无效');
  let entry=projectTickets.get(ticket);
  if (!entry) {
    entry={controller:new AbortController(),last:0};
    projectTickets.set(ticket,entry);
  }
  entry.last=Date.now();
  if (revoke){delete entry.catalog;entry.controller.abort(Error('聊天或项目授权已改变，已取消原队列'));}
  for (const [key,item] of projectTickets) {
    if (item.last<entry.last-24*3600_000) projectTickets.delete(key);
  }
  return entry.controller.signal;
}
const localDescriptorDigests=new WeakMap();
const catalogScopeKey=args=>JSON.stringify([args.browser_instance,args.browser_brand,
  String(args.chat_session_id||'').startsWith('draft:')?tabOwnerKey(args.chat_tab_id,args.browser_instance):args.chat_session_id,args.chat_tab_id,args.project_binding]);
async function verifyBoundPath(path,project){
  // Resolve the closest existing ancestor for new outputs, including junctions.
  // A broken link is an ambiguous destination, even if its spelling is in scope.
  let parent=path;
  for(;;){
    try{await lstat(parent);break;}catch(error){
      const next=dirname(parent);
      if(error.code!=='ENOENT'||parent===next)throw error;
      parent=next;
    }
  }
  const dest=resolve(await realpath(parent),relative(parent,path)),within=relative(project,dest);
  if(isAbsolute(within)||within==='..'||within.startsWith('..\\')||within.startsWith('../'))throw Error('引用的实际文件位于绑定项目之外');
}
function catalogVersion(tools,localTools,args,scope,metadata,policy){
  const hash=createHash('sha256');
  hash.update(JSON.stringify([catalogScopeKey(args),args.binding_ticket,scope.valid,scope.workspaceDir,policy,metadata.environment.access_mode,
    metadata.environment.browser_capabilities,metadata.environment.desktop,metadata.environment.downloads,
    metadata.environment.documents,metadata.environment.temp,
    metadata.environment.desktop_mode,metadata.environment.host_permissions_active,metadata.environment.daily_browser_channel,
    metadata.readonly_operations,metadata.tool_view_mode,metadata.external_pending,metadata.external_mcp_servers]));
  for(const tool of tools){
    let digest=localDescriptorDigests.get(tool);
    if(!digest){
      digest=createHash('sha256').update(JSON.stringify(tool)).digest('hex');
      if(localTools.has(tool))localDescriptorDigests.set(tool,digest);
    }
    hash.update(digest);
  }
  return hash.digest('hex');
}
export const MAX_WAVE_CONCURRENCY=8;
export const MAX_PIPELINED_WAVE_CONCURRENCY=16;
export const MAX_WAVE_CALLS=120;

function clampWaveConcurrency(raw,fallback=MAX_WAVE_CONCURRENCY,maxAllowed=MAX_PIPELINED_WAVE_CONCURRENCY) {
  const n=Number(raw);
  if (!Number.isInteger(n) || n<1) return fallback;
  return Math.min(maxAllowed,n);
}

async function readyCalls(args,signal){
  const cached=projectTickets.get(args.binding_ticket)?.catalog;
  if(!cached||cached.version!==args.known_version||cached.scope!==catalogScopeKey(args))return {ok:true,refresh_catalog:true};
  const {calls,states,running,stable,max_concurrent}=args.schedule||{};
  if(!/^[\w.-]{1,80}$/.test(args.run_id||'')||!Number.isSafeInteger(args.round)||args.round<1||
      !Array.isArray(calls)||calls.length<2||calls.length>MAX_WAVE_CALLS||!states||typeof states!=='object'||Array.isArray(states)||!Array.isArray(running))
    throw Error('本轮调度信息无效');
  const ids=new Set();
  for(const c of calls){
    if(!c||typeof c.id!=='string'||!/^[-\w]{1,64}$/.test(c.id)||Object.hasOwn(Object.prototype,c.id)||c.id==='prototype'||ids.has(c.id)||
        typeof c.name!=='string'||!c.args||typeof c.args!=='object'||Array.isArray(c.args))throw Error('本轮调度调用无效');
    ids.add(c.id);
  }
  if([...Object.keys(states),...running].some(id=>!ids.has(id)))throw Error('调度状态引用了其他批次');
  for(const call of calls){
    for(const ref of Object.values(call.input_refs||{})){
      const entry=states[ref?.call];
      if(entry?.phase==='done'&&(entry.receipt_run!==args.run_id||entry.receipt_round!==args.round))
        throw Error('前序回执不属于当前任务及轮次');
    }
  }
  const policy=await readDispatchPolicy();
  const hostPermMismatch=args.host_permissions_active!==undefined &&
    cached.environment.host_permissions_active!==(args.host_permissions_active??null);
  const capsMismatch=args.browser_capabilities!==undefined &&
    JSON.stringify(cached.environment.browser_capabilities??null)!==JSON.stringify(args.browser_capabilities??null);
  if(cached.policy!==JSON.stringify(policy)||hostPermMismatch||capsMismatch)return {ok:true,refresh_catalog:true};
  const owner=await operationJournal.checkOwner(args.run_id,args.run_owner);
  if(!owner.ok)return owner;
  const project=await externalWorkspace(args);
  signal?.throwIfAborted();
  const defaultConc=calls.length>MAX_WAVE_CONCURRENCY
    ? Math.min(MAX_PIPELINED_WAVE_CONCURRENCY,Math.max(12,calls.length))
    : MAX_WAVE_CONCURRENCY;
  const maxConcurrent=clampWaveConcurrency(max_concurrent ?? args.max_concurrent,defaultConc,MAX_PIPELINED_WAVE_CONCURRENCY);
  const ready=globalThis.GeminiOfficeProtocol.scheduleWave(calls,states,new Set(running),{
    stable:stable===true,maxConcurrent,catalog:cached,environment:cached.environment,project,projectedReceipts:true,runId:args.run_id,round:args.round
  });
  return {ok:true,ready:ready.map(c=>c.id),max_concurrent:maxConcurrent};
}

async function runWithConcurrency(items,concurrency,workerFn) {
  const limit=Math.max(1,Math.min(concurrency,items.length));
  const out=new Array(items.length);
  let cursor=0;
  const runners=Array.from({length:limit},async()=>{
    while (cursor<items.length) {
      const idx=cursor++;
      out[idx]=await workerFn(items[idx],idx);
    }
  });
  await Promise.all(runners);
  return out;
}

async function waveWriteKeys(call,project,office) {
  const input=call.args;
  if (input.preview || input.source || input.destination || call.input_refs || call.recover_only ||
      (input.project_root!=null && (typeof input.project_root!=='string' || relative(project,input.project_root)!==''))) return null;
  const declared=globalThis.GeminiOfficeProtocol.fileWritePaths(call.name,input);
  if (!declared) return null;
  const paths=extractSwarmWritePaths(call.name,input);
  if (declared.some(p=>!paths.includes(p))) return null;
  const keys=await office.fileWriteKeys(paths,project,true);
  if (keys) for (const id of [call.operation_id,input.request_id]) if (id) keys.push('request:'+id);
  return keys;
}

export async function executeWave(args={},signal=undefined,dispatchOverride=null) {
  if (!args || typeof args!=='object' || Array.isArray(args)) throw Error('execute_wave 参数无效');
  const schedule=args.schedule && typeof args.schedule==='object' && !Array.isArray(args.schedule) ? args.schedule : args;
  const rawCalls=schedule.calls;
  const rawStates=schedule.states && typeof schedule.states==='object' && !Array.isArray(schedule.states) ? schedule.states : {};
  const rawRunning=Array.isArray(schedule.running)?schedule.running:[];
  const stable=(schedule.stable ?? args.stable)!==false;
  if (!Array.isArray(rawCalls) || rawCalls.length<1 || rawCalls.length>MAX_WAVE_CALLS) {
    throw Error(`execute_wave 需要 1–${MAX_WAVE_CALLS} 个调用`);
  }
  const defaultConc=rawCalls.length>MAX_WAVE_CONCURRENCY
    ? Math.min(MAX_PIPELINED_WAVE_CONCURRENCY,Math.max(12,rawCalls.length))
    : MAX_WAVE_CONCURRENCY;
  const maxConcurrent=clampWaveConcurrency(args.max_concurrent ?? schedule.max_concurrent,defaultConc,MAX_PIPELINED_WAVE_CONCURRENCY);
  const readsOnly=args.reads_only===true;
  const explicitMultiWave=args.multi_wave;
  const shouldDrainDag=explicitMultiWave===true || (explicitMultiWave!==false && rawCalls.length>maxConcurrent);
  const maxWaves=Number.isInteger(args.max_waves)
    ? Math.max(1,Math.min(MAX_WAVE_CALLS,args.max_waves))
    : (shouldDrainDag?MAX_WAVE_CALLS:1);
  const stopOnError=args.stop_on_error===true;
  const waveRoundBudget=parseBudgetHint(args.round_budget_chars,MIN_WAVE_COMPACT_BUDGET_CHARS,MAX_ROUND_BUDGET_CHARS);

  const ids=new Set();
  const normalizedCalls=[];
  const normalizedById=new Map();
  const waveKnownEtags=sanitizeKnownEtags(args._known_etags ?? schedule._known_etags);
  const waveForceFull=args._force_full===true || schedule._force_full===true;
  const waveSwarmCtx=sanitizeSwarmCtx(args._swarm_ctx ?? schedule._swarm_ctx);
  const callSidebands=new Map();
  for (const c of rawCalls) {
    const rawCallArgs=c?.args ?? c?.arguments;
    if (!c || typeof c.id!=='string' || !/^[-\w]{1,64}$/.test(c.id) || Object.hasOwn(Object.prototype,c.id) || c.id==='prototype' || ids.has(c.id) ||
        typeof c.name!=='string' || !rawCallArgs || typeof rawCallArgs!=='object' || Array.isArray(rawCallArgs)) {
      throw Error('execute_wave 调用项无效');
    }
    ids.add(c.id);
    let cleanCallArgs=rawCallArgs;
    let callKnownEtags=sanitizeKnownEtags(c._known_etags);
    let callForceFull=c._force_full===true;
    let callSwarmCtx=sanitizeSwarmCtx(c._swarm_ctx);
    if (Object.hasOwn(rawCallArgs,'_known_etags') || Object.hasOwn(rawCallArgs,'_force_full') || Object.hasOwn(rawCallArgs,'_swarm_ctx')) {
      const {_known_etags:rawArgEtags,_force_full:rawArgForce,_swarm_ctx:rawArgSwarm,...restArgs}=rawCallArgs;
      cleanCallArgs=restArgs;
      if (!callKnownEtags) callKnownEtags=sanitizeKnownEtags(rawArgEtags);
      if (rawArgForce===true) callForceFull=true;
      if (!callSwarmCtx) callSwarmCtx=sanitizeSwarmCtx(rawArgSwarm);
    }
    const effEtags=callKnownEtags || waveKnownEtags;
    const effForce=callForceFull || waveForceFull;
    const effSwarm=callSwarmCtx || waveSwarmCtx;
    if (effEtags || effForce || effSwarm) {
      callSidebands.set(c.id,{knownEtags:effEtags,forceFull:effForce,swarmCtx:effSwarm});
    }
    const norm={...c,args:cleanCallArgs};
    normalizedCalls.push(norm);
    normalizedById.set(c.id,norm);
  }
  if ([...Object.keys(rawStates),...rawRunning].some(id=>!ids.has(id))) {
    throw Error('调度状态引用了其他批次');
  }

  let effectiveCatalog=args.catalog || null;
  if (args.binding_ticket && args.known_version) {
    const cached=projectTickets.get(args.binding_ticket)?.catalog;
    if (!cached || cached.version!==args.known_version || cached.scope!==catalogScopeKey(args)) {
      return {ok:true,refresh_catalog:true};
    }
    const policy=await readDispatchPolicy();
    const hostPermMismatch=args.host_permissions_active!==undefined &&
      cached.environment.host_permissions_active!==(args.host_permissions_active ?? null);
    const capsMismatch=args.browser_capabilities!==undefined &&
      JSON.stringify(cached.environment.browser_capabilities ?? null)!==JSON.stringify(args.browser_capabilities ?? null);
    if (cached.policy!==JSON.stringify(policy) || hostPermMismatch || capsMismatch) {
      return {ok:true,refresh_catalog:true};
    }
    effectiveCatalog=cached;
  }
  if (args.run_id && args.run_owner) {
    const owner=await operationJournal.checkOwner(args.run_id,args.run_owner);
    if (!owner.ok) return owner;
  }
  const project=Object.hasOwn(args,'project_binding')
    ? await externalWorkspace(args)
    : (typeof args.project_root==='string' && args.project_root.trim()?args.project_root.trim():null);

  if (!effectiveCatalog) {
    const needsOfficeCatalog=normalizedCalls.some(c=>Object.hasOwn(c,'input_refs'));
    const inProc=needsOfficeCatalog?(await loadInProcessOffice().catch(()=>null)):(inProcessOfficeLoaded || inProcessOfficeMod || null);
    effectiveCatalog={
      environment:args.environment || {},
      tools:[...(inProc?.catalog || []),...localWindowsCatalog]
    };
  }
  signal?.throwIfAborted();

  const workingStates={...rawStates};
  const runningSet=new Set(rawRunning);
  const deferredWriteSet=new Set();
  const allReadyIds=[];
  const allResults=[];
  const deferredWriteIds=[];
  let wavesRun=0;

  const inheritEnvelope={};
  for (const key of [
    'run_id','run_owner','binding_ticket','known_version','project_binding',
    'read_only_turn','project_only','read_owner','chat_session_id','chat_tab_id','chat_route',
    'browser_instance','browser_brand','timeout_ms','deadline_ms','chunk_encoding','round',
    'tainted_external','_tainted_external','_swarm_ctx','turn_id','project_root'
  ]) {
    if (Object.hasOwn(args,key) && args[key]!==undefined) inheritEnvelope[key]=args[key];
  }

  const runSingle=async(call,isRead)=>{
    const t0=Date.now();
    const requestedBudget=parseBudgetHint(call.call_budget_chars ?? call.inline_budget_chars ?? call.budget_chars);
    const waveHint=parseBudgetHint(args.call_budget_chars);
    const deferSpill=waveRoundBudget!==null && call.read_id===undefined;
    const targeted=isTargetedReadCall(call.name,call.args);
    const unstableCap=call.name==='office.batch'?15000:12000;
    // When deferSpill is active, computeWaveWaterFillBudgets enforces waveRoundBudget across
    // the entire wave — don't pre-clamp individual calls (like office.batch) by equal-split waveHint.
    const cap=Math.min(
      requestedBudget??Infinity,
      deferSpill?Infinity:(waveHint??Infinity),
      targeted&&rawCalls.length>=3?MULTI_READ_INLINE_CHARS:Infinity,
      isRead&&!stable?unstableCap:Infinity
    );
    const callBudgetHint=Number.isFinite(cap)?cap:undefined;
    const sb=callSidebands.get(call.id);
    const callReq={
      ...inheritEnvelope,
      name:call.name,
      arguments:call.args,
      ...(isExternalToolName(call.name) && args.binding_ticket && args.known_version?{
        external_version:effectiveCatalog.tools.find(t=>t.name===call.name)?.catalog_version||'missing'
      }:{}),
      ...(sb?.knownEtags?{_known_etags:sb.knownEtags}:{}),
      ...(sb?.forceFull?{_force_full:true}:{}),
      ...(sb?.swarmCtx?{_swarm_ctx:sb.swarmCtx}:{}),
      ...(call.read_id!==undefined?{read_id:call.read_id}:{}),
      ...(call.operation_id!==undefined?{operation_id:call.operation_id}:{}),
      ...(call.recover_only!==undefined?{recover_only:call.recover_only}:{}),
      ...(callBudgetHint!==undefined?{call_budget_chars:callBudgetHint}:{}),
      ...(deferSpill?{_defer_wave_budget:true}:{}),
      ...(call.input_refs && Object.hasOwn(args,'project_binding')?{reference_targets:Object.keys(call.input_refs)}:{})
    };
    let res;
    try {
      res=await nativeRequest('native_call',callReq,signal,dispatchOverride);
      if (res?.chunk) {
        const unpacked=reassembleChunkedReply(res);
        if (unpacked) res=unpacked;
      }
    } catch(err) {
      const msg=String(err?.message || err);
      const errorReceipt=runSoftStopReceipt(err,signal) || {ok:false,error:msg};
      res={...errorReceipt,content:[JSON.stringify(errorReceipt)]};
    }
    const ok=res?.ok!==false;
    workingStates[call.id]={
      phase:'done',
      ok,
      ...(Array.isArray(res?.content)?{content:res.content}:res?.code==='RUN_SOFT_STOPPED'?{content:[JSON.stringify(res)]}:{}),
      ...(args.run_id?{receipt_run:args.run_id}:{}),
      ...(Number.isSafeInteger(args.round)?{receipt_round:args.round}:{})
    };
    return {
      id:call.id,
      name:call.name,
      ok,
      read_only:isRead,
      elapsed_ms:Date.now()-t0,
      result:res
    };
  };

  for (let w=0;w<maxWaves;w++) {
    signal?.throwIfAborted();
    const effectiveRunning=deferredWriteSet.size?new Set([...runningSet,...deferredWriteSet]):runningSet;
    const ready=globalThis.GeminiOfficeProtocol.scheduleWave(normalizedCalls,workingStates,effectiveRunning,{
      stable,
      maxConcurrent:maxConcurrent+deferredWriteSet.size,
      catalog:effectiveCatalog,
      environment:effectiveCatalog?.environment || {},
      project,
      projectedReceipts:false,
      runId:args.run_id,
      round:args.round
    });
    if (!ready.length) break;
    wavesRun++;
    for (const c of ready) allReadyIds.push(c.id);

    const readyReads=[];
    const readyWrites=[];
    for (const c of ready) {
      if (globalThis.GeminiOfficeProtocol.pure(c,effectiveCatalog)===true) readyReads.push(c);
      else readyWrites.push(c);
    }

    const waveById=new Map();
    if (readyReads.length) {
      const readOutcomes=await runWithConcurrency(readyReads,maxConcurrent,c=>runSingle(c,true));
      for (const item of readOutcomes) waveById.set(item.id,item);
    }
    if (readsOnly) {
      for (const wCall of readyWrites) {
        if (!deferredWriteSet.has(wCall.id)) {
          deferredWriteSet.add(wCall.id);
          deferredWriteIds.push(wCall.id);
        }
      }
    } else if (readyWrites.length && !(stopOnError && [...waveById.values()].some(item=>!item.ok))) {
      const limit=stopOnError||runningSet.size||!project?1:Math.min(4,maxConcurrent);
      const office=limit>1&&readyWrites.length>1?(await loadInProcessOffice())?.mod:null;
      const remaining=normalizedCalls.filter(c=>workingStates[c.id]?.phase!=='done');
      for (let i=0;i<readyWrites.length;) {
        const group=[],keys=[];
        const start=remaining.indexOf(normalizedById.get(readyWrites[i].id));
        if (office && i+1<readyWrites.length) {
          for (const call of readyWrites.slice(i,i+limit)) {
            if (callSidebands.get(call.id)?.swarmCtx || remaining[start+group.length]?.id!==call.id) break;
            const targets=await waveWriteKeys(call,project,office);
            if (!targets || (keys.length&&office.batchWriteTargetsOverlap(keys,targets))) break;
            keys.push(...targets);
            group.push(call);
          }
        }
        if (!group.length) group.push(readyWrites[i]);
        signal?.throwIfAborted();
        const items=await Promise.all(group.map(call=>runSingle(call,false)));
        for (const item of items) waveById.set(item.id,item);
        i+=group.length;
        if (stopOnError && items.some(item=>!item.ok)) break;
      }
    }

    let waveHadError=false;
    for (const c of ready) {
      const item=waveById.get(c.id);
      if (item) {
        allResults.push(item);
        if (!item.ok) waveHadError=true;
      }
    }
    if (readsOnly && readyReads.length===0) break;
    if (stopOnError && waveHadError) break;
  }

  // Wave 4B / Arbitration A: Single-pass water-filling across all wave results so gateway trims/spills ONCE
  // directly to the caller's round_budget_chars (eliminating secondary native_archive_receipt double-spilling).
  let totalContentChars=0;
  if (waveRoundBudget!==null && allResults.length) {
    const wfItems=allResults.map((item,idx)=>{
      const r=item.result;
      const blocks=Array.isArray(r?.content)?r.content:[];
      let textLen=0;
      for (const b of blocks) {
        if (typeof b!=='string') continue;
        if (IMAGE_ENVELOPE_RE.test(b) || b.startsWith(IMAGE_FOOTER_PREFIX)) continue;
        textLen+=b.length;
      }
      const normCall=normalizedById.get(item.id);
      const maxB=Number.isInteger(r?._wave_deferred_budget)
        ? r._wave_deferred_budget
        : resolveEffectiveInlineBudget(item.name,normCall?.args,normCall).budget;
      return {id:idx,rawLen:textLen,maxBudget:maxB};
    });
    const shares=computeWaveWaterFillBudgets(wfItems,waveRoundBudget);
    await runWithConcurrency(allResults,4,async(item,idx)=>{
      signal?.throwIfAborted();
      const r=item.result;
      if (!r || typeof r!=='object')return;
      if (Object.hasOwn(r,'_wave_deferred_budget')) delete r._wave_deferred_budget;
      if (!Array.isArray(r.content) || !r.content.length)return;
      const share=shares.get(idx);
      if (Number.isInteger(share) && share>0) {
        let existingSpill=null;
        if (typeof r.spill_id==='string' && /^[A-Za-z0-9_-]{8,64}$/.test(r.spill_id) &&
            (await stat(join(spillsDir(),r.spill_id+'.txt')).catch(()=>null))?.isFile()) {
          existingSpill=r.spill_id;
        }
        const packed=await truncateAndSpillContent(r.content,item.name,share,existingSpill,{fillBudget:true,signal,input:item.args});
        r.content=packed.content;
        if (packed.spillId) r.spill_id=packed.spillId;
      }
      for (const b of r.content) {
        if (typeof b==='string' && !IMAGE_ENVELOPE_RE.test(b) && !b.startsWith(IMAGE_FOOTER_PREFIX)) {
          totalContentChars+=b.length;
        }
      }
    });
  } else {
    for (const item of allResults) {
      if (item?.result && Object.hasOwn(item.result,'_wave_deferred_budget')) {
        delete item.result._wave_deferred_budget;
      }
    }
  }

  const remaining=normalizedCalls.filter(c=>!workingStates[c.id] && !runningSet.has(c.id)).map(c=>c.id);
  const chunkOpts=args?.chunk_encoding==='utf8'?{encoding:'utf8'}:{};
  return maybeChunk({
    ok:allResults.every(r=>r.ok),
    ready:allReadyIds,
    executed:allResults.map(r=>r.id),
    results:allResults,
    max_concurrent:maxConcurrent,
    waves_executed:wavesRun,
    ...(waveRoundBudget!==null?{budget_applied:waveRoundBudget,water_filled:true,total_content_chars:totalContentChars}:{}),
    ...(deferredWriteIds.length?{deferred_writes:deferredWriteIds}:{}),
    ...(remaining.length?{remaining}:{})
  },chunkOpts);
}
export async function nativeRequest(method,args,signal,dispatchOverride=null) {
  try {
    return await dispatchNativeRequest(method,args,signal,dispatchOverride);
  } catch(error) {
    // A tracked read may outlive this observer. Preserve ordinary disconnects
    // as rejections, while an explicit RUN_SOFT_STOPPED still gets its receipt.
    const stopped=runSoftStopReceipt(error,method==='native_call'&&args?.read_id?undefined:signal);
    if(stopped)return stopped;
    throw error;
  }
}

async function dispatchNativeRequest(method,args,signal,dispatchOverride) {
  if (method==='native_media') {
    const {nativeMedia}=await import('./media-relay.mjs');
    return nativeMedia(args,signal);
  }
  if (method==='native_catalog' && args.catalog_mode==='release_scope') {
    ticketSignal(args.binding_ticket,true);
    return {ok:true};
  }
  if (args.binding_ticket) {
    const scope=ticketSignal(args.binding_ticket);
    scope.throwIfAborted();
    signal=signal?AbortSignal.any([scope,signal]):scope;
  }
  const dispatch=dispatchOverride || directDispatch;
  if(method==='execute_wave')return executeWave(args,signal,dispatchOverride);
  if(method==='native_stage_input'){
    const meta=await stageLargeUserInput(args);
    return {ok:true,content:[JSON.stringify(meta)],staged_input:meta,...meta};
  }
  if(method==='native_catalog'&&args.catalog_mode==='ready_calls')return readyCalls(args,signal);
  if(method==='native_archive_receipt'){
    const archive=async item=>{
      signal?.throwIfAborted();
      const {text,name,budget,spill_id,archive_key}=item;
      const archName=resolveNativeCallAlias(name,{}).canonical||name;
      if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>2*1024*1024||(!primary.has(archName)&&!isExternalToolName(archName))||
         !Number.isInteger(budget)||budget<256||budget>TARGETED_READ_INLINE_CHARS||(spill_id!=null&&!/^[A-Za-z0-9_-]{8,64}$/.test(spill_id)))
        throw Error('回执归档参数无效');
      const archiveSpillId=typeof archive_key==='string'&&/^[a-f0-9-]{36}$/.test(archive_key)
        ?createHash('sha256').update(archive_key).update('\0').update(text).digest('hex').slice(0,32):null;
      const archived=archiveSpillId&&(await stat(join(spillsDir(),archiveSpillId+'.txt')).catch(()=>null))?.isFile();
      const existing=spill_id||(archived?archiveSpillId:null);
      const packed=await truncateAndSpillContent([text],archName,budget,existing,{fillBudget:true,archiveSpillId,signal});
      return {ok:true,text:packed.content[0],spill_id:packed.spillId||null};
    };
    if(!Array.isArray(args.archive_ids))return archive(args);
    if(!args.archive_ids.length||args.archive_ids.length>4)throw Error('归档批次大小无效');
    const results=await Promise.all(args.archive_ids.map(async item=>{
      try{return {call_id:item.call_id,...await archive(item)};}
      catch(error){signal?.throwIfAborted();return {call_id:item?.call_id,ok:false,error:error.message};}
    }));
    return {ok:true,results};
  }
  if (method==='turn_telemetry') {
    const entry=await appendTurnTelemetry({
      ...(args && typeof args==='object' && !Array.isArray(args)?args:{}),
      ...(typeof args?.run_id==='string' && args.run_id.trim()?{run_ref:auditRunRef(args.run_id.trim())}:{})
    });
    return {ok:true,recorded:true,entry};
  }
  if (method==='native_chunk') return chunk(args.id,args.offset);
  if (method==='native_catalog') {
    const scope=await externalWorkspace(args).then(workspaceDir=>({workspaceDir,valid:true}),()=>({workspaceDir:'',valid:false}));
    const {workspaceDir}=scope;
    const externalView=async()=>{
      const manager=await ensureExternalMcpManager();
      const options={workspaceDir,signal};
      if (manager.catalogView) return manager.catalogView({...options,wait:args.catalog_mode!=='available',
        server:args.catalog_mode==='server'?String(args.server||''):null});
      const tools=await manager.listTools(options);
      return {tools,servers:Object.keys(manager.getServerStatus?.(options)||{})};
    };
    const [inProcessOffice,windows,header,daily_browser_channel,host_permissions_active,external]=await Promise.all([
      loadInProcessOffice(),
      dispatch?null:connect('windows'),
      readEnvironment(dispatch,signal),
      checkDailyBrowserChannel({browserInstance:args.browser_instance}),
      checkHostPermissionsActive(args),
      scope.valid?externalView().catch(()=>({})):{}
    ]);
    let officeTools;
    if (inProcessOffice) {
      officeTools=inProcessOffice.catalog;
    } else {
      const office=await connect('office');
      officeTools=office.tools
        .map(tool=>({...tool,name:'office.'+tool.name}))
        .filter(tool=>primary.has(tool.name))
        .map(tool=>tool.name==='office.browser'?enrichBrowserCatalogTool(tool):(tool.name==='office.wait'?enrichWaitCatalogTool(tool):tool));
    }
    // Serve windows.* tool catalog directly in-process when direct dispatch is wired,
    // eliminating the idle guard-server(windows) + windows-bridge.mjs processes.
    const windowsTools=dispatch
      ? localWindowsCatalog
      : windows.tools.map(tool=>({...tool,name:'windows.'+tool.name})).filter(tool=>primary.has(tool.name));
    // Read permissions after the live backends settle, even when device information was cached.
    const policy=await readDispatchPolicy();
    const rawAccess=policy.access_mode || 'readonly';
    const effectiveMode=policy.raw_mode==='read_only_validation'?'read_only_validation':policy.mode;
    const enforcedReadonly=effectiveMode==='readonly' || effectiveMode==='read_only_validation';
    const access=enforcedReadonly?'readonly':rawAccess;
    const effective=effectiveMode===policy.mode?policy:{...policy,mode:effectiveMode};
    // External MCP tools are federated strictly at runtime (never written to local-schema.js / Conflict 5).
    // Arbitration 6 Phase A: deterministic lexicographical sort for stable prompt prefixes.
    const tools=[...officeTools,...windowsTools,...(external.tools||[])].sort((a,b)=>{
      const an=String(a?.name || ''),bn=String(b?.name || '');
      return an<bn?-1:(an>bn?1:0);
    });
    const readonly_operations=readOnlyOperations(effective,tools);
    const finalAccess=readonly_operations?'readonly':access;
    const desktop_mode=isForegroundAccess(finalAccess)?'full':finalAccess==='readonly'?'readonly':(header?.desktop_mode || 'parallel');
    const policySummary=buildPolicySummary(policy);
    const extServerNames=[...(external.servers||[])].sort();
    const metadata={
      ok:true,
      host_file_baseline:true,
      capabilities:{file_baseline:true,host_file_baseline:true,host_image_store:true,execute_wave:true,max_wave_concurrency:MAX_WAVE_CONCURRENCY,max_pipelined_wave_concurrency:MAX_PIPELINED_WAVE_CONCURRENCY,max_wave_calls:MAX_WAVE_CALLS,unified_spill_resolver:true,etag_lease:true,edit_through:true,stage_large_input:true,swarm:true},
      environment:{...header,access_mode:finalAccess,desktop_mode,policy_mode:policy.mode,policy_corrupt:Boolean(policy.corrupt),policy_overrides:policySummary.overrides,daily_browser_channel,host_permissions_active,
        ...(typeof args.all_sites_enabled==='boolean'?{all_sites_enabled:args.all_sites_enabled}:{}),
        ...(args.browser_instance?{browser_instance:args.browser_instance,browser_brand:args.browser_brand,
          browser_capabilities:args.browser_capabilities}: {})},
      policy_v2:policySummary,
      policy_overrides:policySummary.overrides,
      policy_corrupt:Boolean(policy.corrupt),
      autonomous_acknowledged_at:policy.autonomous_acknowledged_at ?? null,
      readonly_operations,
      ...(policy?.tool_view_mode?{tool_view_mode:normalizeToolViewMode(policy.tool_view_mode)}:{}),
      ...(extServerNames.length?{external_mcp_servers:extServerNames}:{}),
      ...(external.pending?.length?{external_pending:external.pending}:{}),
      ...(typeof dispatch?.getSubagentSummary==='function'?{subagent_summary:await dispatch.getSubagentSummary().catch(()=>null)}:{}),
      ...(Object.hasOwn(args,'project_binding')?{project_binding:scope.valid?args.project_binding:null}:{})
    };
    const catalog_version=catalogVersion(tools,new Set([...(inProcessOffice?.catalog||[]),...localWindowsCatalog]),
      args,scope,metadata,effective);
    const ticket=projectTickets.get(args.binding_ticket);
    if(ticket&&scope.valid){
      signal?.throwIfAborted();
      ticket.catalog={version:catalog_version,scope:catalogScopeKey(args),policy:JSON.stringify(policy),environment:metadata.environment,tools};
    }
    return {...metadata,catalog_version,...(ticket&&scope.valid?{schedule_version:1}:{}),
      ...(args.known_version===catalog_version?{tools_unchanged:true}:{tools})};
  }
  if (method!=='native_call') throw Error('未知原生请求');
  const rawName=args?.name;
  let rawInput=args?.arguments;
  // Wave 6B: Internal >48K user input staging sideband via existing native_call channel (0 MCP Schema change).
  if ((rawName==='office.files' || rawName==='files') && rawInput && typeof rawInput==='object' && !Array.isArray(rawInput) &&
      (rawInput._stage_large_input===true || rawInput._spill_user_input===true)) {
    const meta=await stageLargeUserInput(rawInput,args);
    return {ok:true,content:[JSON.stringify(meta)],staged_input:meta};
  }
  let argTainted=args?.tainted_external===true || args?._tainted_external===true;
  let argKnownEtags=sanitizeKnownEtags(args?._known_etags);
  let argForceFull=args?._force_full===true;
  let argSwarmCtx=sanitizeSwarmCtx(args?._swarm_ctx);
  // SC2-17 + Wave 6B C-08 + Wave 6C Swarm: Strip frontend-injected internal sideband keys
  // (_tainted_external, _known_etags, _force_full, _swarm_ctx) from arguments BEFORE checkNativeCall
  // rejects '_' keys, and promote them into top-level internal metadata.
  if (rawInput && typeof rawInput==='object' && !Array.isArray(rawInput) &&
      (Object.hasOwn(rawInput,'_tainted_external') || Object.hasOwn(rawInput,'_known_etags') ||
       Object.hasOwn(rawInput,'_force_full') || Object.hasOwn(rawInput,'_swarm_ctx'))) {
    if (rawInput._tainted_external===true) argTainted=true;
    if (Object.hasOwn(rawInput,'_known_etags')) {
      const cleanedEtags=sanitizeKnownEtags(rawInput._known_etags);
      if (cleanedEtags) argKnownEtags=cleanedEtags;
    }
    if (rawInput._force_full===true) argForceFull=true;
    if (Object.hasOwn(rawInput,'_swarm_ctx')) {
      const cleanedSwarm=sanitizeSwarmCtx(rawInput._swarm_ctx);
      if (!argSwarmCtx && cleanedSwarm) argSwarmCtx=cleanedSwarm;
    }
    const {_tainted_external:_ignoredTaint,_known_etags:_ignoredEtags,_force_full:_ignoredForce,_swarm_ctx:_ignoredSwarm,...cleanedRaw}=rawInput;
    rawInput=cleanedRaw;
  }
  if (rawName==='git' || rawName==='office.git') {
    await loadInProcessOffice().catch(()=>{});
  }
  const aliasResolved=resolveNativeCallAlias(rawName,rawInput);
  const name=aliasResolved.canonical;
  let input=aliasResolved.args;
  if (name==='office.swarm' && !PUBLIC_SWARM_ACTIONS.includes(input?.action)) throw Error('不支持的公共 swarm action');
  if (name==='office.subagent' && input?.action && !PUBLIC_SUBAGENT_ACTIONS.includes(String(input.action).trim().toLowerCase())) throw Error('不支持的 subagent action');
  const origInputProjectRoot=typeof input?.project_root==='string' && input.project_root.trim() ? input.project_root.trim() : null;
  let resolvedBoundWorkspace=null;
  if (Object.hasOwn(args,'project_binding')) {
    resolvedBoundWorkspace=await externalWorkspace(args);
  }
  // Wave 6D: Authoritative Worktree routing isolation — when a call carries _swarm_ctx for a
  // worktree member, automatically scope project_root / cwd / directory / batch steps to member.worktree_path
  // so concurrent workers editing, patching, running Git, PTY, or REPL stay 100% physically isolated.
  let swarmWorktreeRoot=null;
  let resolvedSwarmWorkspace=null;
  if (argSwarmCtx?.swarm_id && argSwarmCtx?.worker_name && name!=='office.swarm') {
    const wsResolver=typeof dispatch?.resolveSwarmWorkspace==='function'
      ? dispatch.resolveSwarmWorkspace
      : (ctx=>getFallbackSwarmBoard().resolveMemberWorkspace(ctx));
    resolvedSwarmWorkspace=await Promise.resolve(wsResolver({
      swarm_id:argSwarmCtx.swarm_id,
      worker_name:argSwarmCtx.worker_name
    })).catch(()=>null);
    if (!resolvedSwarmWorkspace || !['inherit','lease','worktree','coordinator'].includes(resolvedSwarmWorkspace.workspace_mode) ||
        ['stopped','killed'].includes(resolvedSwarmWorkspace.state) ||
        (resolvedSwarmWorkspace.workspace_mode==='worktree' && !resolvedSwarmWorkspace.worktree_path))
      throw Error('蜂群成员工作区绑定无效');
    if (resolvedSwarmWorkspace?.workspace_mode==='worktree' &&
        typeof resolvedSwarmWorkspace.worktree_path==='string' &&
        resolvedSwarmWorkspace.worktree_path.trim()) {
      swarmWorktreeRoot=resolve(resolvedSwarmWorkspace.worktree_path.trim());
      argSwarmCtx={
        ...argSwarmCtx,
        workspace_mode:'worktree',
        worktree_path:swarmWorktreeRoot
      };
      const mainRepoRoots=[
        resolvedSwarmWorkspace.git_repo_root,
        resolvedSwarmWorkspace.project_root,
        resolvedBoundWorkspace
      ].filter(Boolean);
      input=scopeSwarmWorktreeInput(name,input,swarmWorktreeRoot,mainRepoRoots);
    } else {
      argSwarmCtx={...argSwarmCtx,workspace_mode:resolvedSwarmWorkspace.workspace_mode};
    }
  }
  const swarmInheritReadOnly=argSwarmCtx?.workspace_mode==='inherit';
  const limitedBoard=name==='office.swarm' && (swarmInheritReadOnly || args.read_only_turn);
  const ownBoard=limitedBoard && globalThis.GeminiOfficeProtocol.ownSwarmBoardCall(argSwarmCtx,input);
  if (limitedBoard && argSwarmCtx && !ownBoard) throw Error('本轮只读，限本工作组公告板');
  if (ownBoard && ['post','post_and_wait'].includes(input.action)) {
    const boundCtx=sanitizeSwarmCtx(args._swarm_ctx);
    if (!boundCtx?.worker_name || boundCtx.swarm_id!==argSwarmCtx.swarm_id) throw Error('缺少当前成员的公告板授权');
    const query={action:'status',swarm_id:boundCtx.swarm_id,details:true};
    const board=dispatch?.swarm ? await dispatch.swarm(query,signal,args) : await getFallbackSwarmBoard().status(query);
    const member=board?.members?.find(m=>m.name===boundCtx.worker_name);
    if (board?.status!=='active' || !member?.registered_at || member.soft_stopped ||
        ['killed','stopped'].includes(member.state) ||
        (args.chat_tab_id!=null && member.tab_id!==args.chat_tab_id) ||
        (args.browser_instance && member.browser_instance && args.browser_instance!==member.browser_instance))
      throw Error('公告板成员授权已失效');
    const spelling=p=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);
    const roots=[board.project_root,member.worktree_path].filter(Boolean).map(spelling);
    if ([resolvedBoundWorkspace,origInputProjectRoot,args.project_root].filter(Boolean).some(p=>!roots.includes(spelling(p))))
      throw Error('公告板与当前工作区不符');
  }
  if (ownBoard) {
    // The direct handler must receive the same board and author that passed the grant.
    input={...input,swarm_id:argSwarmCtx.swarm_id,worker_name:argSwarmCtx.worker_name,from:argSwarmCtx.worker_name};
  }
  const superimposeReadOnlyTurn=swarmInheritReadOnly && name!=='office.swarm';
  const normalizedArgs=(name===rawName && input===args?.arguments && !argTainted && !argKnownEtags && !argForceFull && !argSwarmCtx && !superimposeReadOnlyTurn && !swarmWorktreeRoot)
    ? args
    : {
        ...args,
        name,
        arguments:input,
        ...(swarmWorktreeRoot?{project_root:swarmWorktreeRoot}:{}),
        ...(argTainted?{tainted_external:true}:{}),
        ...(argKnownEtags?{_known_etags:argKnownEtags}:{}),
        ...(argForceFull?{_force_full:true}:{}),
        ...(argSwarmCtx?{_swarm_ctx:argSwarmCtx}:{}),
        ...(superimposeReadOnlyTurn?{read_only_turn:true}:{})
      };
  checkNativeCall(name,input);
  // Wave 6C Arbitration H: Deterministic Swarm workspace write isolation (zero confirmation dialogs).
  // Runs before generic read_only_turn so inherit/lease/worktree violations always return structured
  // swarm_readonly_inherit / lease_conflict codes without popping any user prompt.
  if (argSwarmCtx && name!=='office.swarm') {
    const swarmProjectRoot=swarmWorktreeRoot || resolvedBoundWorkspace ||
      (typeof args?.project_root==='string' && args.project_root.trim() ? args.project_root.trim() : null) ||
      (typeof input?.project_root==='string' && input.project_root.trim() ? input.project_root.trim() : null);
    let needsWriteCheck=!isSwarmReadOnlyToolCall(name,input);
    if (isExternalToolName(name) && swarmInheritReadOnly) {
      const extTool=await ensureExternalMcpManager()
        .then(m=>m.getTool(name,{workspaceDir:swarmProjectRoot,signal}))
        .catch(()=>null);
      needsWriteCheck=extTool?.readOnly!==true;
    }
    if (needsWriteCheck) {
      const writePaths=extractSwarmWritePaths(name,input);
      const checker=typeof dispatch?.checkSwarmWriteAccess==='function'
        ? dispatch.checkSwarmWriteAccess
        : (ctx=>getFallbackSwarmBoard().checkWriteAccess(ctx));
      const accessCheck=await checker({
        swarm_id:argSwarmCtx.swarm_id,
        worker_name:argSwarmCtx.worker_name,
        workspace_mode:argSwarmCtx.workspace_mode,
        paths:writePaths,
        project_root:swarmProjectRoot,
        tool:name,
        action:typeof input?.action==='string'?input.action:null
      });
      if (accessCheck && accessCheck.allowed===false) {
        const errPayload={
          ok:false,
          code:accessCheck.code || 'lease_conflict',
          ...(accessCheck.owner!==undefined?{owner:accessCheck.owner}:{}),
          ...(accessCheck.path!==undefined?{path:accessCheck.path}:{}),
          ...(accessCheck.conflicting_lease?{conflicting_lease:accessCheck.conflicting_lease}:{}),
          ...(Array.isArray(accessCheck.owned_paths)?{owned_paths:accessCheck.owned_paths}:{}),
          ...(accessCheck.swarm_id?{swarm_id:accessCheck.swarm_id}:{}),
          ...(accessCheck.worker_name?{worker_name:accessCheck.worker_name}:{}),
          ...(accessCheck.workspace_mode?{workspace_mode:accessCheck.workspace_mode}:{}),
          tool:name,
          error:accessCheck.error || (accessCheck.code==='swarm_readonly_inherit'
            ? '蜂群只读隔离：workspace=inherit 禁止写入'
            : '路径租约冲突：拒绝越界写入')
        };
        return {ok:false,...errPayload,content:[JSON.stringify(errPayload)]};
      }
    }
  }
  if ((args.read_only_turn || superimposeReadOnlyTurn) && !ownBoard && !isExternalToolName(name) &&
      !globalThis.GeminiOfficeProtocol.readOnlyCall({name,args:input})) {
    throw Error('本轮只读，操作未派发');
  }
  if (Object.hasOwn(args,'project_binding')) {
    const workspace=resolvedBoundWorkspace;
    const effectiveWorkspace=swarmWorktreeRoot || workspace;
    if (workspace && !isExternalToolName(name) && origInputProjectRoot) {
      const normOrig=resolve(origInputProjectRoot).toLowerCase();
      const allowedRoots=[workspace,swarmWorktreeRoot,resolvedSwarmWorkspace?.git_repo_root]
        .filter(Boolean)
        .map(p=>resolve(p).toLowerCase());
      if (!allowedRoots.includes(normOrig)) {
        throw Error('调用指定的项目与当前聊天的绑定不符');
      }
    }

    if(args.project_only===true&&!args.recover_only){
      const env=projectTickets.get(args.binding_ticket)?.catalog?.environment||{};
      const isPureRead=globalThis.GeminiOfficeProtocol.readOnlyCall({name,args:input});
      const {redacted,stagedPaths}=isPureRead?stripStagedUserInputRefs(input):{redacted:input,stagedPaths:[]};
      if (stagedPaths.length) {
        await Promise.all([...new Set(stagedPaths)].map(p=>verifyStagedUserInputFile(p)));
      }
      const paths=globalThis.GeminiOfficeProtocol.scopedInput({name,args:redacted},{...env,project:effectiveWorkspace,projectOnly:true});
      await Promise.all([...new Set(paths)].map(path=>verifyBoundPath(path,effectiveWorkspace)));
    }
    if(args.reference_targets!==undefined&&!args.recover_only){
      const cached=projectTickets.get(args.binding_ticket)?.catalog;
      if(!args.run_id||!Number.isSafeInteger(args.round)||!cached||cached.version!==args.known_version||cached.scope!==catalogScopeKey(args))
        throw Error('引用所属的任务、项目或工具目录已改变');
      const paths=globalThis.GeminiOfficeProtocol.checkedReferenceTargets({name,args:input},args.reference_targets,{
        catalog:cached,environment:cached.environment,project:effectiveWorkspace,projectOnly:args.project_only===true});
      await Promise.all(paths.map(path=>verifyBoundPath(path,effectiveWorkspace)));
      signal?.throwIfAborted();
    }
  }
  const chunkOpts=args?.chunk_encoding==='utf8'?{encoding:'utf8'}:{};
  if(name==='office.read_spill'){
    return resolveUnifiedSpill(normalizedArgs,signal,dispatchOverride);
  }
  if(args.read_id){
    if(!/^rd_(?:draft_)?[a-f0-9]{32}$/.test(args.read_id) || !trackableRead(name,input))throw Error('此操作不支持后台读取');
    const dot=name.indexOf('.');
    await enforceDirectPolicy(name.slice(0,dot),name.slice(dot+1),input);
    const reply=await trackRead(normalizedArgs,detachedSignal=>executeNativeCall({...normalizedArgs,read_id:undefined},args.binding_ticket?AbortSignal.any([detachedSignal,ticketSignal(args.binding_ticket)]):detachedSignal,dispatch),signal);
    return maybeChunk(reply,chunkOpts);
  }
  if (name==='office.swarm' && ['respawn','soft_stop'].includes(input.action) && !dispatch?.swarm) {
    // The host owns the active requests, run stops, and browser event channel.
    const {callExecutor}=await import('./executor-client.mjs');
    return callExecutor('native_call',normalizedArgs,signal);
  }
  return maybeChunk(await executeNativeCall(normalizedArgs,signal,dispatch),chunkOpts);
}

export const HEAVY_WRITER_TOOLS=new Set(['office.deliver','office.fill_template','office.resume','office.publish']);
export const HEAVY_FILES_ACTIONS=new Set(['compress','extract','copy','move']);
export const DYNAMIC_SCRIPT_TOOLS=new Set(['office.python_script','office.code_exec','office.code_check']);
export const DYNAMIC_SCRIPT_MIN_TIMEOUT_MS=160000;
export const DYNAMIC_SCRIPT_MAX_TIMEOUT_MS=360000;
export const DYNAMIC_SCRIPT_MARGIN_MS=30000;
export const MIN_RPC_TIMEOUT_MS=5000;
export const MAX_RPC_TIMEOUT_MS=640000;
export const DEFAULT_MCP_TIMEOUT_MS=135000;
export const HEAVY_MCP_TIMEOUT_MS=620000;
export const GUARD_HOP_MARGIN_MS=10000;

export function resolveDynamicHeavyTimeoutMs(name,input) {
  if (name==='office.inspect' && input?.mode==='extract_to_file' && input.ocr===true && /\.pdf$/i.test(input.path)) return 240000;
  if (name==='office.subagent') {
    const act=String(input?.action || 'run').trim().toLowerCase();
    if (act==='run' && input?.async!==true) {
      const sec=Number(input?.timeout_seconds);
      const requestedMs=Number.isFinite(sec) && sec>0 ? Math.round(sec*1000) : 600000;
      return Math.min(HEAVY_MCP_TIMEOUT_MS,Math.max(240000,requestedMs+20000));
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

export function isHeavyWriterCall(name,input) {
  if (HEAVY_WRITER_TOOLS.has(name)) return true;
  if (name==='office.files' && HEAVY_FILES_ACTIONS.has(input?.action)) return true;
  if (name==='office.batch' && Array.isArray(input?.steps)) {
    return input.steps.some(step=>{
      if (!step || typeof step.tool!=='string') return false;
      const full=step.tool.includes('.')?step.tool:'office.'+step.tool;
      return isHeavyWriterCall(full,step.args);
    });
  }
  return false;
}

export function clampRpcTimeoutMs(raw,fallback=DEFAULT_MCP_TIMEOUT_MS) {
  const n=Number(raw);
  if (!Number.isFinite(n) || n<=0) return fallback;
  return Math.max(MIN_RPC_TIMEOUT_MS,Math.min(MAX_RPC_TIMEOUT_MS,Math.round(n)));
}

export function resolveRpcTimeoutMs(name,input,rawTimeoutMs=null,rawDeadlineMs=null) {
  const dynamicTimeout=resolveDynamicHeavyTimeoutMs(name,input);
  const fallback=isHeavyWriterCall(name,input)?HEAVY_MCP_TIMEOUT_MS:(dynamicTimeout ?? DEFAULT_MCP_TIMEOUT_MS);
  let timeoutMs=(rawTimeoutMs==null || rawTimeoutMs==='')?fallback:clampRpcTimeoutMs(rawTimeoutMs,fallback);
  if (rawDeadlineMs!=null && rawDeadlineMs!=='' && Number.isFinite(Number(rawDeadlineMs))) {
    const remaining=clampRpcTimeoutMs(Math.max(1,Math.round(Number(rawDeadlineMs)-Date.now())),MIN_RPC_TIMEOUT_MS);
    timeoutMs=Math.min(timeoutMs,remaining);
  }
  return timeoutMs;
}

async function handleToolHelpDynamic(input,signal,workspaceDir=null) {
  const rawQuery=typeof input?.tool==='string'?input.tool.trim():(typeof input?.name==='string'?input.name.trim():'');
  const serverQuery=/^ext\.([a-z0-9][a-z0-9_-]{0,31})\.\*$/.exec(rawQuery);
  if (serverQuery) {
    await enforceDirectPolicy('office','tool_help',input,{workspaceDir});
    const manager=await ensureExternalMcpManager();
    const options={workspaceDir,signal,server:serverQuery[1]};
    const tools=manager.catalogView?(await manager.catalogView(options)).tools:await manager.listTools(options);
    const names=tools.filter(t=>t.name.startsWith('ext.'+serverQuery[1]+'.')).map(t=>({
      name:t.name,description:t.description||'',readOnly:t.scheduling?.readOnly===true,required:t.inputSchema?.required||[]
    }));
    return {isError:false,content:[{type:'text',text:JSON.stringify({ok:true,external_tools:names})}]};
  }
  if (rawQuery && isExternalToolName(rawQuery)) {
    const started=Date.now();
    await enforceDirectPolicy('office','tool_help',input,{workspaceDir});
    const ext=await (await ensureExternalMcpManager()).getTool(rawQuery,{workspaceDir,signal});
    const body=ext
      ? {
          ok:true,
          tool:ext.fullName,
          external:true,
          server:ext.server,
          original_name:ext.originalName,
          description:ext.description || '',
          required:Array.isArray(ext.inputSchema?.required)?ext.inputSchema.required:[],
          parameters:summarizeSchema(ext.inputSchema || {type:'object',properties:{}},0),
          example:{}
        }
      : {ok:false,error:'未找到外部 MCP 工具：'+rawQuery};
    void recordAudit({
      time:new Date().toISOString(),tool:'office.tool_help',allowed:true,outcome:body.ok?'ok':'tool_error',
      elapsed_ms:Date.now()-started,direct:true,action:'ext_help',worker_pool:'external_mcp'
    }).catch(()=>{});
    return {isError:!body.ok,content:[{type:'text',text:JSON.stringify(body)}]};
  }
  const kindQuery=typeof input?.kind==='string'?input.kind.trim():'';
  if ((rawQuery==='office.wait' || rawQuery==='wait') && Object.hasOwn(WAVE3_WAIT_HELP,kindQuery)) {
    await enforceDirectPolicy('office','tool_help',input,{workspaceDir});
    const spec=WAVE3_WAIT_HELP[kindQuery];
    return {
      isError:false,
      content:[{type:'text',text:JSON.stringify({
        ok:true,tool:'office.wait',...(rawQuery==='wait'?{alias:'wait'}:{}),action:'start',kind:kindQuery,...spec
      })}]
    };
  }
  return null;
}

async function executeNativeCall(args,signal,dispatch) {
  const {name}=args;
  let input=args.arguments;
  const meta=extractSessionMeta(args);
  meta.ideView=args.ide_view===true && (
    (name==='office.code_context' && ['edit_diff','checkpoints'].includes(input.mode)) ||
    (name==='office.exec_pty' && ['logs','list'].includes(input.action)) ||
    (name==='office.files' && ['read_text','find'].includes(input.action))
  );
  if (name==='office.swarm' && ['respawn','soft_stop'].includes(input.action)) {
    meta.recovery_project=Object.hasOwn(args,'project_binding') ? await externalWorkspace(args) : args.project_root || null;
  }
  if(name==='office.swarm' && typeof args.preferred_model==='string')meta.preferred_model=args.preferred_model.slice(0,80);
  if (args._known_etags && typeof args._known_etags==='object' && !Array.isArray(args._known_etags)) {
    meta._known_etags=args._known_etags;
  }
  if (args._force_full===true) {
    meta._force_full=true;
  }
  if (args._swarm_ctx && typeof args._swarm_ctx==='object' && !Array.isArray(args._swarm_ctx)) {
    meta._swarm_ctx=args._swarm_ctx;
  }
  if (typeof args.chat_route==='string' && args.chat_route.trim() && !meta.chat_route) {
    meta.chat_route=args.chat_route.trim().slice(0,240);
  }
  if (meta.tainted_external===true) {
    markSessionTaint(meta,'client_meta');
  }
  let taintProjectRoot=null;
  if (typeof args?._swarm_ctx?.worktree_path==='string' && args._swarm_ctx.worktree_path.trim()) {
    taintProjectRoot=args._swarm_ctx.worktree_path.trim();
  } else if (Object.hasOwn(args,'project_binding') && args.project_binding) {
    taintProjectRoot=await externalWorkspace(args).catch(()=>null);
  } else if (typeof args.project_root==='string' && args.project_root.trim()) {
    taintProjectRoot=args.project_root.trim();
  } else if (typeof input?.project_root==='string' && input.project_root.trim()) {
    taintProjectRoot=input.project_root.trim();
  }
  if (taintProjectRoot) {
    if (args?._swarm_ctx?.worktree_path || !meta.project_root) {
      meta.project_root=taintProjectRoot;
    }
  }
  const autoTaintReason=detectExternalTaintSource(name,input,{projectRoot:taintProjectRoot});
  if (autoTaintReason) {
    markSessionTaint(meta,autoTaintReason);
    meta.tainted_external=true;
  } else if (getSessionTaint(meta)) {
    meta.tainted_external=true;
  }
  // Wave 6A: Always preserve tainted_external for audit provenance, but consult policy.overrides.taint_downgrade
  // to decide whether downstream downgrade is active, and forward compact policy summary to tool payloads.
  const currentPolicyV2=await readDispatchPolicy();
  const policySummary=buildPolicySummary(currentPolicyV2);
  const taintDowngradeActive=currentPolicyV2.overrides?.taint_downgrade!==false;
  meta.policy_v2=policySummary;
  meta.policy_mode=currentPolicyV2.mode;
  meta.taint_downgrade=taintDowngradeActive;
  if (meta.tainted_external===true && !taintDowngradeActive) {
    meta._gateway_bypassed_gates=['taint_downgrade'];
  }
  if(args.run_owner)meta.run_owner=args.run_owner;
  if(meta.run_id&&!args.recover_only){
    const owned=await operationJournal.checkOwner(meta.run_id,args.run_owner);
    if(!owned.ok)return owned;
    if(await operationJournal.isClosed(meta.run_id))return {ok:false,closed:true,error:'run_closed',content:[JSON.stringify({ok:false,phase:'run_closed',dispatch_state:'not_dispatched'})]};
  }
  if(args.operation_id || args.recover_only){
    if(!/^[\w.-]{1,80}$/.test(meta.run_id||'') || typeof args.operation_id!=='string' || !args.operation_id ||
       args.operation_id.length>160 || !(isExternalToolName(name) || name==='office.files' || name==='office.wait'))
      throw Error('操作回执与任务不匹配');
    meta.operation_id=args.operation_id;
    meta.recover_only=args.recover_only===true;
    if(meta.recover_only&&name==='office.files'&&args.legacy_file_receipt===true)meta.legacy_file_receipt=true;
    if(!isExternalToolName(name)){
      if(input.request_id&&input.request_id!==args.operation_id)throw Error('工具请求编号与操作编号不符');
      if(!meta.recover_only&&await operationJournal.isClosed(meta.run_id))
        return {ok:false,run_id:meta.run_id,operation_id:meta.operation_id,content:[JSON.stringify({ok:false,phase:'run_closed',dispatch_state:'not_dispatched'})]};
    }
    if(name==='office.files')input={...input,request_id:input.request_id||meta.operation_id};
    if(name==='office.wait'){
      const request_id=input.request_id||meta.operation_id;
      input=meta.recover_only?{action:'status',request_id,run_id:meta.run_id}:
        {...input,request_id,run_id:meta.run_id};
    }
  }
  const dot=name.indexOf('.');
  const group=dot>=0?name.slice(0,dot):'office';
  const tool=dot>=0?name.slice(dot+1):name;
  const mcpTimeout=resolveRpcTimeoutMs(name,input,args?.timeout_ms,args?.deadline_ms);
  const guardTimeout=Math.max(MIN_RPC_TIMEOUT_MS,mcpTimeout-GUARD_HOP_MARGIN_MS);
  const guardDeadlineMs=Date.now()+guardTimeout;
  const guardMeta={_meta:{timeout_ms:guardTimeout,deadline_ms:guardDeadlineMs}};
  // Tool arguments may name a document path, never the federation configuration to load.
  const workspaceDir=isExternalToolName(name)||name==='office.tool_help'?await externalWorkspace(args):null;

  let r,leaseInfo=null,editThrough=null;
  if (isExternalToolName(name)) {
    const ext=await runExternalMcpTool(name,input,signal,guardTimeout,workspaceDir,meta,args,guardDeadlineMs);
    r=await normalizeMcpRichContent(ext.mcpResult,{toolName:name,batchImages:args[batchImageSink]});
    leaseInfo=ext.leaseInfo;
  } else if (name==='office.tool_help') {
    const dynamicHelp=await handleToolHelpDynamic(input,signal,workspaceDir);
    if (dynamicHelp) {
      r=dynamicHelp;
    } else {
      // Rewrite Tier-1 alias query (e.g. tool_help({tool:'shell'})) before delegating to backend tool_help.
      const rawQuery=typeof input?.tool==='string'?input.tool.trim():(typeof input?.name==='string'?input.name.trim():'');
      let helpInput=input;
      let queriedAlias=null;
      if (rawQuery && isTier1Alias(rawQuery)) {
        let mapped=resolveNativeCallAlias(rawQuery,input);
        // Help accepts "action" for either an action or a mode. Resolve the same
        // backing tool that would handle that selector in an actual call.
        if(mapped.alias==='desktop'&&mapped.canonical==='windows.Window'&&input.action&&!input.mode){
          const byMode=resolveNativeCallAlias(rawQuery,{mode:input.action});
          if(byMode.canonical==='windows.App')mapped=byMode;
        }
        if (mapped.canonical) {
          queriedAlias=rawQuery;
          helpInput={...input,tool:mapped.canonical};
          if(mapped.alias==='desktop'&&input.action){
            helpInput.action=mapped.args.action??mapped.args.mode??mapped.args.scope??input.action;
          }
          if (Object.hasOwn(helpInput,'name')) delete helpInput.name;
        }
      }
      const inProcessOffice=await loadInProcessOffice();
      if (inProcessOffice && inProcessOffice.rawNames.has('tool_help')) {
        const direct=await runInProcessOfficeTool(inProcessOffice,dispatch,name,tool,helpInput,signal,meta);
        r=direct.mcpResult;
      } else {
        const {client,tools}=await connect(group);
        if (!tools.some(t=>t.name===tool)) throw Error('本机尚未提供该工具');
        r=await client.callTool({name:tool,arguments:helpInput,...guardMeta},undefined,{signal,timeout:mcpTimeout});
      }
      // Enrich tool_help with alias metadata & live external MCP tool names without coupling to local-schema.js.
      if (Array.isArray(r?.content) && r.content[0]?.type==='text') {
        try {
          const parsedHelp=JSON.parse(r.content[0].text);
          if (parsedHelp && typeof parsedHelp==='object' && !Array.isArray(parsedHelp)) {
            let changed=false;
            if (queriedAlias) {parsedHelp.alias=queriedAlias;changed=true;}
            if (!rawQuery) {
              const extList=await ensureExternalMcpManager().then(m=>m.listTools({workspaceDir,signal})).catch(()=>[]);
              if (extList.length) {parsedHelp.external_tools=extList.map(t=>t.name);changed=true;}
              parsedHelp.tier1_aliases=TIER1_PRIMITIVES.map(p=>p.alias);
              changed=true;
            }
            if (changed) {
              r={...r,content:[{...r.content[0],text:JSON.stringify(parsedHelp)},...r.content.slice(1)]};
            }
          }
        } catch {}
      }
    }
  } else if (hasDirectHandler(dispatch,name)) {
    const direct=await runDirectTool(dispatch,name,group,tool,input,signal,meta);
    r=direct.mcpResult;
    leaseInfo=direct.leaseInfo;
  } else if (name==='office.swarm') {
    const fallbackSwarmDispatch={
      swarm:(callInput,_opSignal,callMeta)=>{
        const act=String(callInput?.action || '').trim().toLowerCase();
        const sc=callMeta?._swarm_ctx || null;
        const enriched={
          ...callInput,
          ...(callMeta?.preferred_model && ['create','spawn'].includes(act) ? {preferred_model:callMeta.preferred_model} : {}),
          ...(callMeta?.browser_instance && !callInput?.browser_instance ? {browser_instance:callMeta.browser_instance} : {}),
          ...(Number.isInteger(callMeta?.chat_tab_id) && callInput?.chat_tab_id===undefined ? {chat_tab_id:callMeta.chat_tab_id} : {}),
          ...(callMeta?.chat_route && !callInput?.chat_route ? {chat_route:callMeta.chat_route} : {}),
          ...(callMeta?.run_id && !callInput?.run_id ? {run_id:callMeta.run_id} : {}),
          ...(callMeta?.project_root && !callInput?.project_root ? {project_root:callMeta.project_root} : {}),
          ...(!callInput?.swarm_id && sc?.swarm_id ? {swarm_id:sc.swarm_id} : {}),
          ...(!callInput?.from && !callInput?.worker_name && sc?.worker_name && ['post','post_and_wait','wait','claim_files','read','heartbeat'].includes(act)
            ? {from:sc.worker_name,worker_name:sc.worker_name}
            : {})
        };
        return getFallbackSwarmBoard().handleAction(act,enriched,callMeta);
      }
    };
    const direct=await runDirectTool(fallbackSwarmDispatch,name,group,tool,input,signal,meta);
    r=direct.mcpResult;
    leaseInfo=direct.leaseInfo;
  } else if (name==='office.ask_user') {
    const rawQs=Array.isArray(input?.questions)?input.questions:(input?.question?[{question:input.question,options:input.options,multi_select:input.multi_select||input.is_multi_select}]:[]);
    r={
      isError:false,
      content:[{
        type:'text',
        text:JSON.stringify({
          ok:false,
          phase:'needs_user_input',
          questions:rawQs,
          message:'office.ask_user 需要在浏览器扩展页面内交互确认。'
        })
      }]
    };
  } else if (name==='office.runtime_status') {
    const policy=await readDispatchPolicy().catch(()=>({mode:'normal'}));
    const subSummary=typeof dispatch?.getSubagentSummary==='function'
      ? await dispatch.getSubagentSummary().catch(()=>null)
      : null;
    let manifestVersion='1.0.0';
    try {
      const mf=JSON.parse(await readFile(join(root,'auto-insert','manifest.json'),'utf8'));
      if (mf?.version) manifestVersion=String(mf.version);
    } catch {}
    r={
      isError:false,
      content:[{
        type:'text',
        text:JSON.stringify({
          ok:true,
          version:manifestVersion,
          mode:'in_process_executor',
          node_version:process.version,
          platform:process.platform,
          runtime_dir:root,
          policy_mode:policy?.mode || 'normal',
          read_only_turn:Boolean(meta?.read_only_turn),
          project_root:meta?.project_root || null,
          image_transport:'inline_base64_and_local_path',
          capabilities:[
            'office.subagent','office.ask_user','office.apply_patch','office.python_script',
            'office.exec_pty','office.browser','office.swarm','office_tools_sdk'
          ],
          subagent:subSummary || undefined
        })
      }]
    };
  } else if (group==='office') {
    const inProcessOffice=await loadInProcessOffice();
    if (inProcessOffice && inProcessOffice.rawNames.has(tool)) {
      const direct=await runInProcessOfficeTool(inProcessOffice,dispatch,name,tool,input,signal,meta,args);
      r=direct.mcpResult;
      leaseInfo=direct.leaseInfo;
      if (Array.isArray(direct.editThrough) && direct.editThrough.length) editThrough=direct.editThrough;
    } else {
      if(meta.operation_id && name==='office.files')throw Error('文件回执执行器暂不可用，请按原编号恢复');
      const invokeOffice=async(opSignal=signal)=>{
        const {client,tools}=await connect(group);
        if (!tools.some(t=>t.name===tool)) throw Error('本机尚未提供该工具');
        const forwardedInput=tool==='plan'?injectPlanSessionArgs(input,meta):input;
        return client.callTool({name:tool,arguments:forwardedInput,...guardMeta},undefined,{signal:opSignal,timeout:mcpTimeout});
      };
      if (name==='office.open_output' && typeof dispatch?.withDesktopLease==='function') {
        const wrapped=await dispatch.withDesktopLease('office.open_output',input,meta,signal,invokeOffice);
        r=wrapped.value;
        if (wrapped.lease?.queued) leaseInfo=wrapped.lease;
      } else {
        r=await invokeOffice(signal);
      }
    }
  } else {
    const invokeMcp=async(opSignal=signal)=>{
      const {client,tools}=await connect(group);
      if (!tools.some(t=>t.name===tool)) throw Error('本机尚未提供该工具');
      return client.callTool({name:tool,arguments:input,...guardMeta},undefined,{signal:opSignal,timeout:mcpTimeout});
    };
    r=await invokeMcp(signal);
  }

  // Ensure any raw image blocks are wrapped once without double-enveloping.
  if (Array.isArray(r?.content) && r.content.some(c=>c.type==='image') &&
      !r.content.some(c=>c.type==='text' && IMAGE_ENVELOPE_RE.test(c.text || ''))) {
    r=withImageEnvelopes(r,{includeBinaryImageBlock:false});
  }
  const rawContent=Array.isArray(r?.content)?r.content.filter(c=>c.type==='text').map(c=>c.text):[];
  let receipt;
  try {receipt=JSON.parse(rawContent[0]);} catch {}
  const ok=!r?.isError && receipt?.ok!==false;
  if(!ok){
    const stopped=runSoftStopReceipt(receipt,signal);
    if(stopped)return stopped;
  }
  let mediaAttachment;
  if (ok && name==='office.inspect' && input.mode==='full' && !input.ocr && !input.find_text && !input.find_id &&
      input.render_page==null && !input.result_view && currentPolicyV2.mode==='autonomous' &&
      args.project_binding && args.binding_ticket && args.run_id && typeof receipt?.path==='string') {
    const {nativeMedia}=await import('./media-relay.mjs');
    const binding=ticketSignal(args.binding_ticket);
    const project=await externalWorkspace(args);
    const allowed=async()=>!binding.aborted && (await readDispatchPolicy()).mode==='autonomous' &&
      await externalWorkspace(args)===project && !binding.aborted;
    mediaAttachment=await nativeMedia.authorize(args,receipt.path,project,process.env.GEMINI_OFFICE_STATE || join(root,'office-jobs'),allowed)
      .catch(()=>null);
  }
  if (!editThrough && Array.isArray(receipt?._edit_through) && receipt._edit_through.length) {
    editThrough=receipt._edit_through;
  }

  // Keep oversized text recoverable while leaving image envelopes intact.
  // Daily-tab local file uploads stream 384 KiB base64 chunks via office.files(read_bytes)
  // (kept inline up to DIRECT_WIRE_LIMIT); Wave 4B honors caller round_budget_chars / call_budget_chars
  // in a single pass so gateway trims/spills ONCE with zero double-spilling.
  const effBudget=resolveEffectiveInlineBudget(name,input,args);
  const rawTextLen=rawContent.reduce((sum,item)=>{
    if (typeof item!=='string' || IMAGE_ENVELOPE_RE.test(item) || item.startsWith(IMAGE_FOOTER_PREFIX)) return sum;
    return sum+item.length;
  },0);
  const deferWave=args?._defer_wave_budget===true && rawTextLen<=256*1024;
  const {content,spillId}=deferWave||meta.ideView
    ? {content:rawContent,spillId:null}
    : await truncateAndSpillContent(rawContent,name,effBudget.budget,null,{...(effBudget.tightened?{fillBudget:true}:{}),input});
  return {
    ok,
    content,
    ...(editThrough?{_edit_through:editThrough}:{}),
    ...(mediaAttachment?{media_attachments:[mediaAttachment]}:{}),
    ...(autoTaintReason && ok ? {tainted_external:true,taint_downgrade:taintDowngradeActive} : {}),
    ...(meta.operation_id?{run_id:meta.run_id,operation_id:meta.operation_id}:{}),
    ...(spillId?{spill_id:spillId}:{}),
    ...(deferWave?{_wave_deferred_budget:effBudget.budget}:{}),
    ...(leaseInfo?.queued?{queued:true,position:leaseInfo.position,lease_position:leaseInfo.position,holder_label:leaseInfo.holder_label,desktop_lease:leaseInfo}:{})
  };
}

export async function closeNative() {
  closing=true;envCache=null;dailyChannelCache=null;dailyChannelInFlight=null;spool.clear();completedTrackedReads.clear();
  sessionTaintMap.clear();
  directViewCache.clear();officeViewCache.clear();directSchemaErrorStreaks.clear();
  try {shutdownAbort.abort(Error('办公引擎正在关闭'));} catch {}
  shutdownAbort=new AbortController();
  if (policyWatcher) {try {policyWatcher.close();} catch {} policyWatcher=null;policyWatchActive=false;}
  policyFileCache.clear();
  const officeMod=inProcessOfficeMod;
  inProcessOfficePromise=null;inProcessOfficeMod=null;inProcessOfficeLoaded=null;
  const tasks=[];
  if (externalMcp) {
    const ext=externalMcp;
    externalMcp=null;
    externalMcpPromise=null;
    tasks.push(Promise.resolve().then(()=>ext.close()));
  } else {
    externalMcpPromise=null;
  }
  if (officeMod) {
    tasks.push(Promise.resolve().then(()=>(officeMod.closeWorkers || officeMod.closePools)?.()));
  }
  if (fallbackEnvironment) {
    const fb=fallbackEnvironment;
    fallbackEnvironment=null;
    tasks.push(Promise.resolve().then(()=>fb.close()));
  }
  if (fallbackSwarmBoard) {
    const sb=fallbackSwarmBoard;
    fallbackSwarmBoard=null;
    fallbackSwarmStateKey=null;
    tasks.push(Promise.resolve().then(()=>sb.close()));
  }
  for (const entry of connections.values()) {
    tasks.push(entry.then(({client})=>client.close()).catch(()=>{}));
  }
  connections.clear();
  if (tasks.length) {
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise(resolve=>setTimeout(resolve,1500).unref())
    ]);
  }
}
