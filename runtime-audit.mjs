import {createHash} from 'node:crypto';
import {appendFile,mkdir,open,rename,stat,unlink} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const defaultDir=fileURLToPath(new URL('.',import.meta.url));
const AUDIT_TOKEN_RE=/^[A-Za-z0-9_.:-]{1,64}$/;
const TURN_ID_RE=/^[A-Za-z0-9_.:-]{1,96}$/;
const TELEMETRY_HASH_RE=/^[a-f0-9]{8,64}$/i;
const RETRYABLE_FS_CODES=new Set(['EPERM','EBUSY','EACCES','EMFILE','ENFILE','EAGAIN']);
const lastRotateChecks=new Map();

export const TURN_TELEMETRY_FIELDS=Object.freeze([
  'turn_id',
  'receipt_chars_per_round',
  'barrier_rejected_calls',
  'read_cache_hits',
  'cross_handoff_l1_hash',
  'cross_handoff_l2_hash',
  'est_context_tokens',
  'idle_gap_sec',
  'true_idle_gap_sec',
  'dead_weight_ratio',
  'ttft_ms',
  'pre_dispatch_wait_ms', 'gem_static_chars', 'governor_wait_ms', 'read_cache_invalidations', 'read_cache_invalidation_reason',
  'chat_mode',
  'gem_prefix_used',
  'gem_catalog_version',
  'gem_fallback_reason',
  'turn1_static_chars',
  'turn1_dynamic_chars',
  'receipt_spill_count',
  'post_handoff_reread_count'
]);

const INT_TELEMETRY_FIELDS=Object.freeze([
  'round',
  'receipt_chars_per_round',
  'barrier_rejected_calls',
  'read_cache_hits',
  'read_diff_hits',
  'saved_chars_est',
  'est_context_tokens',
  'ttft_ms',
  'pre_dispatch_wait_ms', 'gem_static_chars', 'governor_wait_ms', 'read_cache_invalidations',
  'task_total_rounds',
  'error_retry_rounds',
  'tool_help_rounds',
  'turn1_static_chars',
  'turn1_dynamic_chars',
  'receipt_spill_count',
  'redundant_guide_reinject_count',
  'handoff_count',
  'post_handoff_reread_count'
]);

export function sanitizeAuditToken(value) {
  if (typeof value!=='string') return undefined;
  const trimmed=value.trim();
  if (!trimmed || !AUDIT_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed;
}

const SHORT_REASON_MAX_LEN=96;
const SHORT_REASON_SECRET_HEADER_RE=/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SHORT_REASON_SECRET_PREFIX_RE=/\b(?:sk|pk|ghp|gho|ghu|ghs|xox[baprs]|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}\b/g;
const SHORT_REASON_SECRET_KV_RE=/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|authorization|cookie)\b\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi;
const SHORT_REASON_URL_RE=/\b(?:https?|ftp|file):\/\/[^\s"'<>|;,)\]}]+/gi;
const SHORT_REASON_EMAIL_RE=/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SHORT_REASON_WIN_PATH_RE=/[A-Za-z]:[\\/][^\s"'<>|;,)\]}]+/g;
const SHORT_REASON_UNC_PATH_RE=/\\\\[^\s"'<>|;,)\]}]+/g;
const SHORT_REASON_POSIX_PATH_RE=/(^|[\s(:=：])\/(?:Users|home|var|etc|tmp|opt|mnt|root|Volumes)\/[^\s"'<>|;,)\]}]+/g;
const SHORT_REASON_OPAQUE_ID_RE=/\b[A-Za-z0-9+/_-]{32,}=*\b/g;
const SHORT_REASON_LONG_NUM_RE=/\b\d{8,}\b/g;

export function sanitizeShortReason(value,maxLen=SHORT_REASON_MAX_LEN) {
  if (typeof value!=='string') return undefined;
  const cap=Number.isInteger(maxLen) && maxLen>0 ? Math.min(maxLen,SHORT_REASON_MAX_LEN) : SHORT_REASON_MAX_LEN;
  const firstLine=value.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g,' ').split(/\r?\n/)[0] || '';
  const scrubbed=firstLine
    .replace(SHORT_REASON_SECRET_HEADER_RE,'<secret>')
    .replace(SHORT_REASON_SECRET_PREFIX_RE,'<secret>')
    .replace(SHORT_REASON_SECRET_KV_RE,'<redacted>')
    .replace(SHORT_REASON_URL_RE,'<url>')
    .replace(SHORT_REASON_EMAIL_RE,'<email>')
    .replace(SHORT_REASON_WIN_PATH_RE,'<path>')
    .replace(SHORT_REASON_UNC_PATH_RE,'<path>')
    .replace(SHORT_REASON_POSIX_PATH_RE,'$1<path>')
    .replace(SHORT_REASON_OPAQUE_ID_RE,'<id>')
    .replace(SHORT_REASON_LONG_NUM_RE,'<num>')
    .replace(/\s+/g,' ')
    .trim();
  if (!scrubbed) return undefined;
  return scrubbed.length>cap ? scrubbed.slice(0,cap).trimEnd() : scrubbed;
}

function sanitizeTurnId(value) {
  if (typeof value!=='string') return undefined;
  const trimmed=value.trim();
  if (!trimmed || !TURN_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeTelemetryHash(value) {
  if (typeof value!=='string') return undefined;
  const trimmed=value.trim().toLowerCase();
  if (!trimmed || !TELEMETRY_HASH_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeAuditTokenArray(value,maxItems=24) {
  if (!Array.isArray(value)) return undefined;
  const out=[];
  const seen=new Set();
  for (const item of value) {
    const clean=sanitizeAuditToken(item);
    if (clean===undefined || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length>=maxItems) break;
  }
  return out.length?out:undefined;
}

export function auditRunRef(run) {
  return typeof run==='string' && run ? createHash('sha256').update(run).digest('hex').slice(0,24) : undefined;
}

export function resolveAuditPaths(env=process.env) {
  const stateDir=typeof env?.GEMINI_OFFICE_STATE==='string'?env.GEMINI_OFFICE_STATE.trim():'';
  const dir=stateDir?resolve(stateDir):defaultDir;
  return {
    dir,
    file:join(dir,'runtime-audit.jsonl'),
    lock:join(dir,'runtime-audit.rotation.lock'),
    rotated:i=>join(dir,'runtime-audit.'+i+'.jsonl')
  };
}

export function sanitizeAuditEntry(entry) {
  const src=entry && typeof entry==='object' && !Array.isArray(entry)?entry:{};
  const out={};
  if (typeof src.time==='string' && src.time.trim()) out.time=src.time.trim().slice(0,40);
  else out.time=new Date().toISOString();
  const tool=sanitizeAuditToken(src.tool);
  if (tool!==undefined) out.tool=tool;
  else if (typeof src.tool==='string') out.tool=src.tool.trim().replace(/[^A-Za-z0-9_.:-]/g,'_').slice(0,64) || 'unknown';
  if (typeof src.allowed==='boolean') out.allowed=src.allowed;
  const outcome=sanitizeAuditToken(src.outcome);
  if (outcome!==undefined) out.outcome=outcome;
  if (typeof src.elapsed_ms==='number' && Number.isFinite(src.elapsed_ms)) {
    out.elapsed_ms=Math.max(0,Math.round(src.elapsed_ms));
  }
  if (typeof src.direct==='boolean') out.direct=src.direct;
  if(/^[a-f0-9]{24}$/.test(src.run_ref||''))out.run_ref=src.run_ref;
  else if (typeof src.run_id==='string' && src.run_id.trim()) {
    const derived=auditRunRef(src.run_id.trim());
    if (derived) out.run_ref=derived;
  }
  for (const field of [
    'action','mode','phase','error_code','error_kind','worker_pool',
    'transport_outcome','business_outcome','event_type','handoff_reason',
    'chat_mode','gem_catalog_version','gem_fallback_reason',
    'policy_mode','approval_decision'
  ]) {
    const clean=sanitizeAuditToken(src[field]);
    if (clean!==undefined) out[field]=clean;
  }
  const checkpointId=sanitizeTurnId(src.checkpoint_id);
  if (checkpointId!==undefined) out.checkpoint_id=checkpointId;
  const bypassedGates=sanitizeAuditTokenArray(src.bypassed_gates,24);
  if (bypassedGates!==undefined) out.bypassed_gates=bypassedGates;
  const riskDims=sanitizeAuditTokenArray(src.risk_dims,16);
  if (riskDims!==undefined) out.risk_dims=riskDims;
  if (typeof src.tainted_external==='boolean') {
    out.tainted_external=src.tainted_external;
  }
  const shortReason=sanitizeShortReason(src.short_reason);
  if (shortReason!==undefined) out.short_reason=shortReason;
  // Wave 2 (SC1-17 / SC2-22) & Wave 6A (S8-02 / C-05 / S8-03): Optional end-to-end turn correlation, Gem prefix & policy audit telemetry fields.
  const turnId=sanitizeTurnId(src.turn_id);
  if (['invalidated','row_count_dropped','row_edited','row_removed','user_history_edit'].includes(src.read_cache_invalidation_reason)) {
    out.read_cache_invalidation_reason=src.read_cache_invalidation_reason;
  }
  if (turnId!==undefined) out.turn_id=turnId;
  for (const field of ['cross_handoff_l1_hash','cross_handoff_l2_hash']) {
    const cleanHash=sanitizeTelemetryHash(src[field]);
    if (cleanHash!==undefined) out[field]=cleanHash;
  }
  for (const field of INT_TELEMETRY_FIELDS) {
    const val=src[field];
    if (typeof val==='number' && Number.isFinite(val)) {
      out[field]=Math.max(0,Math.round(val));
    }
  }
  if (typeof src.idle_gap_sec==='number' && Number.isFinite(src.idle_gap_sec)) {
    out.idle_gap_sec=Math.max(0,Math.round(src.idle_gap_sec*1000)/1000);
  }
  if (typeof src.true_idle_gap_sec==='number' && Number.isFinite(src.true_idle_gap_sec)) {
    out.true_idle_gap_sec=Math.max(0,Math.round(src.true_idle_gap_sec*1000)/1000);
  }
  if (typeof src.dead_weight_ratio==='number' && Number.isFinite(src.dead_weight_ratio)) {
    out.dead_weight_ratio=Math.min(1,Math.max(0,Math.round(src.dead_weight_ratio*10000)/10000));
  }
  if (typeof src.wave_batch_ratio==='number' && Number.isFinite(src.wave_batch_ratio)) {
    out.wave_batch_ratio=Math.min(1,Math.max(0,Math.round(src.wave_batch_ratio*10000)/10000));
  }
  if (typeof src.same_chat_prefix_immutable==='boolean') {
    out.same_chat_prefix_immutable=src.same_chat_prefix_immutable;
  }
  if (typeof src.gem_prefix_used==='boolean') {
    out.gem_prefix_used=src.gem_prefix_used;
  }
  return out;
}

async function renameRetry(from,to) {
  for (let attempt=0;;attempt++) {
    try {await rename(from,to);return;}
    catch(error) {
      if (error?.code==='ENOENT') return;
      if (attempt>=5 || !RETRYABLE_FS_CODES.has(error?.code)) throw error;
      await new Promise(r=>setTimeout(r,20*Math.pow(2,attempt)));
    }
  }
}

async function appendRetry(targetFile,line,{appendImpl=appendFile,attempts=6,baseDelayMs=20}={}) {
  let dirEnsured=false;
  for (let attempt=0;;attempt++) {
    try {
      await appendImpl(targetFile,line,'utf8');
      return;
    } catch(error) {
      if (error?.code==='ENOENT' && !dirEnsured) {
        dirEnsured=true;
        await mkdir(dirname(targetFile),{recursive:true}).catch(()=>{});
        continue;
      }
      if (attempt>=attempts-1 || !RETRYABLE_FS_CODES.has(error?.code)) throw error;
      const backoff=Math.min(500,baseDelayMs*Math.pow(2,attempt));
      await new Promise(r=>setTimeout(r,backoff));
    }
  }
}

async function rotate(paths) {
  const now=Date.now();
  const prevCheck=lastRotateChecks.get(paths.file) || 0;
  if (now-prevCheck<30000) return;
  if (lastRotateChecks.size>64) lastRotateChecks.clear();
  lastRotateChecks.set(paths.file,now);
  if (((await stat(paths.file).catch(()=>null))?.size || 0)<8*1024*1024) return;
  let owner;
  try {owner=await open(paths.lock,'wx');}
  catch(error) {
    if (error?.code!=='EEXIST') throw error;
    const info=await stat(paths.lock).catch(()=>null);
    if (info && now-info.mtimeMs>300000) await unlink(paths.lock).catch(()=>{});
    return;
  }
  try {
    if (((await stat(paths.file).catch(()=>null))?.size || 0)<8*1024*1024) return;
    for (let i=3;i>=1;i--) {
      const source=i===1?paths.file:paths.rotated(i-1);
      await renameRetry(source,paths.rotated(i));
    }
  } finally {await owner.close();await unlink(paths.lock).catch(()=>{});}
}

export async function recordAudit(entry,options={}) {
  const paths=resolveAuditPaths(options?.env || process.env);
  const safe=sanitizeAuditEntry(entry);
  await mkdir(paths.dir,{recursive:true}).catch(()=>{});
  await rotate(paths).catch(()=>{});
  await appendRetry(paths.file,JSON.stringify(safe)+'\n',options);
  return safe;
}

export async function appendTurnTelemetry(entry={},options={}) {
  const src=entry && typeof entry==='object' && !Array.isArray(entry)?entry:{};
  const payload={
    ...src,
    event_type:src.event_type || 'turn_telemetry',
    tool:src.tool || 'turn.telemetry',
    outcome:src.outcome || 'ok'
  };
  return recordAudit(payload,options);
}

export function summarizeTurnTelemetry(entries=[]) {
  const list=Array.isArray(entries)?entries:[];
  const ttfts=[];
  const l1Hashes=new Set();
  const l2Hashes=new Set();
  let receiptSum=0,receiptCount=0;
  let barrierRejected=0,readCacheHits=0,readDiffHits=0,savedChars=0;
  let turnCount=0;
  for (const raw of list) {
    if (!raw || typeof raw!=='object') continue;
    const isTelemetry=raw.event_type==='turn_telemetry' || raw.turn_id!==undefined || raw.ttft_ms!==undefined || raw.receipt_chars_per_round!==undefined;
    if (!isTelemetry) continue;
    turnCount++;
    if (typeof raw.ttft_ms==='number' && Number.isFinite(raw.ttft_ms) && raw.ttft_ms>=0) ttfts.push(raw.ttft_ms);
    if (typeof raw.receipt_chars_per_round==='number' && Number.isFinite(raw.receipt_chars_per_round)) {
      receiptSum+=raw.receipt_chars_per_round;
      receiptCount++;
    }
    if (typeof raw.barrier_rejected_calls==='number' && Number.isFinite(raw.barrier_rejected_calls)) barrierRejected+=raw.barrier_rejected_calls;
    if (typeof raw.read_cache_hits==='number' && Number.isFinite(raw.read_cache_hits)) readCacheHits+=raw.read_cache_hits;
    if (typeof raw.read_diff_hits==='number' && Number.isFinite(raw.read_diff_hits)) readDiffHits+=raw.read_diff_hits;
    if (typeof raw.saved_chars_est==='number' && Number.isFinite(raw.saved_chars_est)) savedChars+=raw.saved_chars_est;
    if (typeof raw.cross_handoff_l1_hash==='string' && raw.cross_handoff_l1_hash) l1Hashes.add(raw.cross_handoff_l1_hash);
    if (typeof raw.cross_handoff_l2_hash==='string' && raw.cross_handoff_l2_hash) l2Hashes.add(raw.cross_handoff_l2_hash);
  }
  ttfts.sort((a,b)=>a-b);
  const pct=p=>ttfts.length?ttfts[Math.min(ttfts.length-1,Math.floor((ttfts.length-1)*p))]:null;
  return {
    turns:turnCount,
    ttft_samples:ttfts.length,
    ttft_median_ms:pct(0.5),
    ttft_p95_ms:pct(0.95),
    avg_receipt_chars:receiptCount?Math.round(receiptSum/receiptCount):0,
    barrier_rejected_calls:barrierRejected,
    read_cache_hits:readCacheHits,
    read_diff_hits:readDiffHits,
    saved_chars_est:savedChars,
    unique_l1_hashes:l1Hashes.size,
    unique_l2_hashes:l2Hashes.size
  };
}
