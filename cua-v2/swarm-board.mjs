// Persistent local Swarm orchestration hub (Wave 6C/6D, Arbitration G / H / J).
// Stores per-swarm state under office-jobs/.swarms/<swarm_id>/ (roster.json, board.jsonl, leases.json)
// with atomic no-BOM UTF-8 persistence, Zero-Copy 1,200c/2,000c auto-spill, @mention targeted wakeups,
// @all cooldown, ping-pong escalation, path lease isolation, crash/tab-close detection,
// automatic Git worktree isolation/preflight-merge/cleanup, deterministic zero-LLM stall detection,
// and UI monitoring/directive/soft-stop/respawn controls.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const defaultRuntime = fileURLToPath(new URL('../', import.meta.url));

export const SWARM_ID_RE = /^[a-z0-9][a-z0-9_-]{2,47}$/i;
export const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_WORKER_NAMES = new Set(['all', 'coordinator', 'user', 'system']);
export const VALID_ROLES = new Set(['worker', 'verifier', 'investigator']);
export const VALID_WORKSPACES = new Set(['inherit', 'lease', 'worktree']);
export const VALID_POST_KINDS = new Set(['brief', 'claim', 'question', 'result', 'done', 'blocker', 'system', 'directive']);
export const VALID_MERGE_STRATEGIES = new Set(['ff-only', 'no-ff', 'squash', 'patch']);

// Arbitration G Zero-Copy hard limits
export const MAX_POST_INLINE_CHARS = 1200;
export const MAX_BRIEF_INLINE_CHARS = 2000;
export const SPILL_SUMMARY_CHARS = 240;
export const AT_ALL_COOLDOWN_MS = 30_000;
export const PING_PONG_ESCALATION_THRESHOLD = 6;
export const DEFAULT_STALE_MEMBER_TTL_MS = 150_000;
export const DEFAULT_STALL_MS = 90_000;
export const DEFAULT_STALL_COOLDOWN_MS = 120_000;
export const MAX_TOTAL_CONCURRENCY = 5;
export const MAX_ACTIVE_WORKERS_GLOBAL = MAX_TOTAL_CONCURRENCY - 1;
export const MAX_SHARD_TASKS = MAX_ACTIVE_WORKERS_GLOBAL;
const ACTIVE_WORKER_STATES = new Set(['spawning', 'working', 'waiting', 'blocked']);
const BRIEF_FAILURE_CODES = new Set(['worker_model_unavailable', 'hidden_submit_failed', 'brief_delivery_failed']);
export const WORKTREE_DIR_NAME = '.gemini-worktrees';

const DONE_TAG_RE = /^(?:@[a-z0-9][a-z0-9_-]{0,23}\s+)*\[done\]/i;
const GIT_CONFLICT_LINE_RE = /^CONFLICT\s*\([^)]*\):\s*(?:Merge conflict in|.*?\bin)\s+(.+?)\s*$/gim;
const GIT_APPLY_FAIL_RE = /^error:\s*(?:patch failed:\s*(.+?):\d+|(.+?):\s*(?:patch does not apply|already exists in working directory))/gim;

const MENTION_SCAN_RE = /(?:^|[^a-zA-Z0-9_.-])@([a-z0-9][a-z0-9_-]{0,23})\b/gi;
const SEQ_REF_RE = /(?:^|[^a-zA-Z0-9_])#(\d{1,6})\b/g;
const PROGRESS_TEXT_RE = /\b(?:commit\s+[0-9a-f]{7,40}|[0-9a-f]{7,40}\s+committed|PASS\b|FAIL\b|\d+\s+passed|\d+\/\d+\s+PASS|all\s+tests?\s+pass|pytest\b|node\s+--test|exit_code\s*[:=]\s*0)\b/i;

function stripUtf8Bom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

function safeSlice(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, Math.max(0, end));
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeBrowserInstance(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > 96) return null;
  return /^[a-z0-9][a-z0-9._:-]{1,95}$/.test(trimmed) ? trimmed : null;
}

async function retryFs(op) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      await delay(15 * (attempt + 1));
    }
  }
}

async function staleDiskLock(lockFile, staleMs) {
  const file = await open(lockFile, 'r');
  try {
    const info = await file.stat();
    let owner;
    try { owner = JSON.parse(await file.readFile('utf8')); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    return Number.isInteger(owner?.pid) && owner.pid > 0 ? !isPidAlive(owner.pid) : Date.now() - info.mtimeMs > staleMs;
  } finally { await file.close(); }
}

async function writeAtomicUtf8(target, content, { fsync = true } = {}) {
  const dir = join(target, '..');
  await mkdir(dir, { recursive: true });
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fh = await open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(content, 'utf8');
      if (fsync) await fh.sync();
    } finally {
      await fh.close();
    }
    await retryFs(() => rename(tmp, target));
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function readJsonNoBom(filePath) {
  const raw = await readFile(filePath, 'utf8');
  return JSON.parse(stripUtf8Bom(raw));
}

export function isValidWorkerName(name) {
  if (typeof name !== 'string') return false;
  if (!MEMBER_NAME_RE.test(name)) return false;
  if (RESERVED_WORKER_NAMES.has(name)) return false;
  if (name.startsWith('coordinator-')) return false;
  return true;
}

export function isValidMemberIdentifier(name) {
  if (typeof name !== 'string') return false;
  if (name === 'coordinator' || name === 'user' || name === 'system') return true;
  return isValidWorkerName(name);
}

export function parseMentions(text, explicitMentions = null) {
  const out = [];
  const seen = new Set();
  const add = raw => {
    if (typeof raw !== 'string') return;
    const clean = raw.trim().replace(/^@+/, '').toLowerCase();
    if (!clean) return;
    if (clean !== 'all' && !MEMBER_NAME_RE.test(clean)) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  if (Array.isArray(explicitMentions)) {
    for (const m of explicitMentions) add(m);
  }
  if (typeof text === 'string' && text) {
    MENTION_SCAN_RE.lastIndex = 0;
    let match;
    while ((match = MENTION_SCAN_RE.exec(text)) !== null) {
      add(match[1]);
    }
  }
  return out;
}

export function parseSeqRefs(text, explicitRefs = null, maxSeq = Infinity) {
  const out = [];
  const seen = new Set();
  const add = raw => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n >= maxSeq || seen.has(n)) return;
    seen.add(n);
    out.push(n);
  };
  if (Array.isArray(explicitRefs)) {
    for (const r of explicitRefs) add(r);
  }
  if (typeof text === 'string' && text) {
    SEQ_REF_RE.lastIndex = 0;
    let match;
    while ((match = SEQ_REF_RE.exec(text)) !== null) {
      add(Number(match[1]));
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

// ============================================================================
// Path Normalization & Exact Glob/Prefix Overlap Engine (Arbitration H)
// ============================================================================

const GLOB_META_RE = /[*?]/;

export function normalizeLeasePath(rawPath, projectRoot = null) {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim().replace(/^["']|["']$/g, '');
  if (!p) return '';
  p = p.replace(/^project:/i, '');
  p = p.replaceAll('\\', '/');

  const hasGlob = GLOB_META_RE.test(p);
  const winDrive = /^[a-zA-Z]:\//.test(p);
  const uncPath = p.startsWith('//');

  if ((winDrive || uncPath || (!hasGlob && isAbsolute(p))) && projectRoot) {
    try {
      const base = resolve(projectRoot);
      const basePosix = base.replaceAll('\\', '/').replace(/\/+$/, '');
      const normBase = process.platform === 'win32' ? basePosix.toLowerCase() : basePosix;
      if (!hasGlob) {
        const absTarget = resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
        const normTarget = process.platform === 'win32' ? absTarget.toLowerCase() : absTarget;
        if (normTarget === normBase) return '.';
        if (normTarget.startsWith(normBase + '/')) {
          p = absTarget.slice(basePosix.length + 1);
        } else {
          p = absTarget;
        }
      } else {
        const cleanedAbs = p.replace(/\/+/g, '/').replace(/\/+$/, '');
        const normAbs = process.platform === 'win32' ? cleanedAbs.toLowerCase() : cleanedAbs;
        if (normAbs.startsWith(normBase + '/')) {
          p = cleanedAbs.slice(basePosix.length + 1);
        } else {
          p = cleanedAbs;
        }
      }
    } catch {}
  }

  // Normalize redundant slashes and leading ./
  p = p.replace(/\/+/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);

  // Resolve internal '.' and '..' segments cleanly when not escaping root
  const parts = p.split('/');
  const resolved = [];
  const isAbsLike = /^[a-zA-Z]:$/.test(parts[0] || '') || p.startsWith('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg && i === 0 && p.startsWith('/')) {
      resolved.push('');
      continue;
    }
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length > (isAbsLike ? 1 : 0) && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else {
        resolved.push('..');
      }
      continue;
    }
    resolved.push(seg);
  }
  let normalized = resolved.join('/');
  if (!normalized && p === '.') normalized = '.';
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}

function normalizeForCompare(s) {
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function segmentMatch(str, pat) {
  // Exact single-segment glob matching (* and ?, no /)
  const s = normalizeForCompare(str);
  const p = normalizeForCompare(pat);
  const m = s.length;
  const n = p.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (let j = 1; j <= n; j++) {
    if (p[j - 1] === '*') dp[j] = dp[j - 1];
  }
  for (let i = 1; i <= m; i++) {
    const next = new Uint8Array(n + 1);
    for (let j = 1; j <= n; j++) {
      if (p[j - 1] === '*') {
        next[j] = next[j - 1] || dp[j];
      } else if (p[j - 1] === '?' || p[j - 1] === s[i - 1]) {
        next[j] = dp[j - 1];
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

function segmentsIntersect(segA, segB) {
  // Exact non-empty language intersection between two single-segment globs (* and ?)
  const a = normalizeForCompare(segA);
  const b = normalizeForCompare(segB);
  const m = a.length;
  const n = b.length;
  // Memoized DP: can a[i..] and b[j..] match a common string?
  const memo = new Int8Array((m + 1) * (n + 1));
  const solve = (i, j) => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;
    let ok = false;
    if (i === m && j === n) {
      ok = true;
    } else if (i < m && a[i] === '*') {
      // '*' matches empty (advance i) or consumes 1 char from b (if b[j] exists)
      ok = solve(i + 1, j) || (j < n && (b[j] === '*' ? solve(i, j + 1) : solve(i, j + 1)));
    } else if (j < n && b[j] === '*') {
      ok = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n) {
      if (a[i] === '?' || b[j] === '?' || a[i] === b[j]) {
        ok = solve(i + 1, j + 1);
      }
    }
    memo[idx] = ok ? 1 : -1;
    return ok;
  };
  return solve(0, 0);
}

function splitPathSegments(normPath) {
  if (!normPath || normPath === '.') return [];
  return normPath.split('/').filter((seg, idx) => seg !== '' || idx === 0);
}

function matchSegmentLists(pathSegs, patSegs) {
  const m = pathSegs.length;
  const n = patSegs.length;
  const memo = new Int8Array((m + 1) * (n + 1));
  const solve = (i, j) => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;
    let ok = false;
    if (i === m && j === n) {
      ok = true;
    } else if (j < n && patSegs[j] === '**') {
      ok = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n) {
      if (segmentMatch(pathSegs[i], patSegs[j])) ok = solve(i + 1, j + 1);
    }
    memo[idx] = ok ? 1 : -1;
    return ok;
  };
  return solve(0, 0);
}

function intersectSegmentLists(segsA, segsB) {
  const m = segsA.length;
  const n = segsB.length;
  const memo = new Int8Array((m + 1) * (n + 1));
  const solve = (i, j) => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;
    let ok = false;
    if (i === m && j === n) {
      ok = true;
    } else if (i < m && segsA[i] === '**') {
      ok = solve(i + 1, j) || (j < n && solve(i, j + 1));
    } else if (j < n && segsB[j] === '**') {
      ok = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n) {
      if (segmentsIntersect(segsA[i], segsB[j])) ok = solve(i + 1, j + 1);
    }
    memo[idx] = ok ? 1 : -1;
    return ok;
  };
  return solve(0, 0);
}

export function pathMatchesLeasePattern(rawPath, rawPattern, projectRoot = null) {
  const normPath = normalizeLeasePath(rawPath, projectRoot);
  const normPat = normalizeLeasePath(rawPattern, projectRoot);
  if (!normPath || !normPat) return false;
  if (normPat === '.' || normPat === '**' || normPat === '**/*') return true;
  if (normPath === normPat) return true;
  if (!GLOB_META_RE.test(normPat)) {
    return normPath.startsWith(normPat + '/');
  }
  const pathSegs = splitPathSegments(normPath);
  const patSegs = splitPathSegments(normPat);
  if (matchSegmentLists(pathSegs, patSegs)) return true;
  // Also allow directory-glob suffix `dir/**` to match `dir` itself
  if (patSegs.length >= 2 && patSegs[patSegs.length - 1] === '**') {
    if (matchSegmentLists(pathSegs, patSegs.slice(0, -1))) return true;
  }
  return false;
}

export function leasePatternsOverlap(rawA, rawB, projectRoot = null) {
  const a = normalizeLeasePath(rawA, projectRoot);
  const b = normalizeLeasePath(rawB, projectRoot);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === '.' || b === '.' || a === '**' || b === '**' || a === '**/*' || b === '**/*') return true;

  const aHasGlob = GLOB_META_RE.test(a);
  const bHasGlob = GLOB_META_RE.test(b);
  if (!aHasGlob && !bHasGlob) {
    return a.startsWith(b + '/') || b.startsWith(a + '/');
  }

  // Treat a literal lease `src/api` as covering both `src/api` and `src/api/**`.
  const segsA = splitPathSegments(a);
  const segsB = splitPathSegments(b);
  const variantsA = aHasGlob ? [segsA] : [segsA, [...segsA, '**']];
  const variantsB = bHasGlob ? [segsB] : [segsB, [...segsB, '**']];
  for (const va of variantsA) {
    for (const vb of variantsB) {
      if (intersectSegmentLists(va, vb)) return true;
    }
  }
  return false;
}

// ============================================================================
// Git Worktree & Cross-Process Repository Mutex Helpers (Wave 6D)
// ============================================================================

const diskLockQueues = new Map();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function runGit(cwd, gitArgs, { timeoutMs = 30_000 } = {}) {
  const argv = ['-c', 'core.longpaths=true', ...gitArgs];
  try {
    const { stdout, stderr } = await execFileAsync('git', argv, {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C'
      }
    });
    return { ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (err) {
    const stdout = String(err?.stdout ?? '');
    const stderr = String(err?.stderr ?? '');
    const code = typeof err?.code === 'number' ? err.code : 1;
    return {
      ok: false,
      code,
      stdout,
      stderr,
      error: (stderr || stdout || err?.message || 'git command failed').trim()
    };
  }
}

async function canonicalPathKey(p) {
  const resolved = await realpath(p).catch(() => resolve(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function resolveGitRepoInfo(projectRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    return { ok: false, code: 'missing_project_root', error: '缺少 Git 仓库路径 project_root' };
  }
  const absRoot = resolve(projectRoot.trim());
  const topRes = await runGit(absRoot, ['rev-parse', '--show-toplevel'], { timeoutMs: 10_000 });
  if (!topRes.ok || !topRes.stdout.trim()) {
    return {
      ok: false,
      code: 'not_a_git_repo',
      error: `目录不是有效的 Git 仓库：${absRoot}`
    };
  }
  const repoRoot = resolve(topRes.stdout.trim().split(/\r?\n/)[0].trim());
  const commonRes = await runGit(repoRoot, ['rev-parse', '--git-common-dir'], { timeoutMs: 10_000 });
  const rawCommon = commonRes.ok && commonRes.stdout.trim()
    ? commonRes.stdout.trim().split(/\r?\n/)[0].trim()
    : '.git';
  const commonDir = isAbsolute(rawCommon) ? resolve(rawCommon) : resolve(repoRoot, rawCommon);
  const headRes = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 10_000 });
  if (!headRes.ok || !headRes.stdout.trim()) {
    return {
      ok: false,
      code: 'git_no_head',
      repo_root: repoRoot,
      common_dir: commonDir,
      error: 'Git 仓库尚无任何提交（HEAD 不存在），无法创建 worktree'
    };
  }
  const headCommit = headRes.stdout.trim().split(/\r?\n/)[0].trim();
  const lockKey = await canonicalPathKey(commonDir);
  return { ok: true, repoRoot, commonDir, headCommit, lockKey };
}

export async function ensureGitExclude(commonDir, pattern = `${WORKTREE_DIR_NAME}/`) {
  const infoDir = join(commonDir, 'info');
  const excludeFile = join(infoDir, 'exclude');
  await mkdir(infoDir, { recursive: true });
  let existing = '';
  try {
    existing = stripUtf8Bom(await readFile(excludeFile, 'utf8'));
  } catch {}
  const normalizedTarget = pattern.replace(/\/+$/, '');
  const lines = existing.split(/\r?\n/);
  const alreadyPresent = lines.some(raw => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return false;
    return line === pattern || line === normalizedTarget || line === `/${pattern}` || line === `/${normalizedTarget}`;
  });
  if (alreadyPresent) return { updated: false, excludeFile };
  const prefix = existing.length === 0 ? '' : (existing.endsWith('\n') ? '' : '\n');
  const nextContent = `${existing}${prefix}${pattern}\n`;
  await writeAtomicUtf8(excludeFile, nextContent, { fsync: false });
  return { updated: true, excludeFile };
}

function isSafeWorktreeChildPath(repoRoot, swarmId, candidatePath) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return false;
  if (typeof swarmId !== 'string' || !SWARM_ID_RE.test(swarmId)) return false;
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  const expectedParent = resolve(repoRoot, WORKTREE_DIR_NAME, swarmId);
  const absCand = resolve(candidatePath);
  const normParent = process.platform === 'win32' ? expectedParent.toLowerCase() : expectedParent;
  const normCand = process.platform === 'win32' ? absCand.toLowerCase() : absCand;
  const rel = relative(normParent, normCand);
  if (!rel || rel === '.' || rel === '..' || isAbsolute(rel) || rel.startsWith('..\\') || rel.startsWith('../')) {
    return false;
  }
  return true;
}

async function getGitAuthorFlags(repoRoot) {
  const [nameRes, emailRes] = await Promise.all([
    runGit(repoRoot, ['config', 'user.name'], { timeoutMs: 5_000 }),
    runGit(repoRoot, ['config', 'user.email'], { timeoutMs: 5_000 })
  ]);
  const flags = [];
  if (!nameRes.ok || !nameRes.stdout.trim()) flags.push('-c', 'user.name=Gemini Office Swarm');
  if (!emailRes.ok || !emailRes.stdout.trim()) flags.push('-c', 'user.email=swarm@gemini-office.local');
  return flags;
}

async function extractConflictFiles(repoRoot, fallbackOutput = '') {
  const found = new Set();
  const diffU = await runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'], { timeoutMs: 10_000 });
  if (diffU.ok && diffU.stdout) {
    for (const line of diffU.stdout.split(/\r?\n/)) {
      const f = line.trim();
      if (f) found.add(f);
    }
  }
  if (found.size === 0) {
    const st = await runGit(repoRoot, ['status', '--porcelain'], { timeoutMs: 10_000 });
    if (st.ok && st.stdout) {
      for (const line of st.stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const code = line.slice(0, 2);
        if (['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD'].includes(code)) {
          const f = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
          if (f) found.add(f);
        }
      }
    }
  }
  if (found.size === 0 && typeof fallbackOutput === 'string' && fallbackOutput) {
    GIT_CONFLICT_LINE_RE.lastIndex = 0;
    let m;
    while ((m = GIT_CONFLICT_LINE_RE.exec(fallbackOutput)) !== null) {
      const f = String(m[1] || '').trim();
      if (f) found.add(f);
    }
    GIT_APPLY_FAIL_RE.lastIndex = 0;
    while ((m = GIT_APPLY_FAIL_RE.exec(fallbackOutput)) !== null) {
      const f = String(m[1] || m[2] || '').trim();
      if (f) found.add(f);
    }
  }
  return [...found].sort();
}

async function getChangedFilesSummary(repoRoot, fromCommit, toCommit) {
  const [nameStatRes, shortStatRes] = await Promise.all([
    runGit(repoRoot, ['diff', '--name-status', `${fromCommit}..${toCommit}`], { timeoutMs: 15_000 }),
    runGit(repoRoot, ['diff', '--shortstat', `${fromCommit}..${toCommit}`], { timeoutMs: 15_000 })
  ]);
  const changed_files = [];
  const file_changes = [];
  if (nameStatRes.ok && nameStatRes.stdout) {
    for (const rawLine of nameStatRes.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      const status = (parts[0] || '').trim();
      const filePath = (parts[parts.length - 1] || '').trim();
      if (filePath) {
        changed_files.push(filePath);
        file_changes.push({ status, path: filePath });
      }
    }
  }
  const diff_stat = shortStatRes.ok ? shortStatRes.stdout.trim() : '';
  return { changed_files, file_changes, diff_stat };
}

// ============================================================================
// SwarmBoard Hub Factory
// ============================================================================

export function createSwarmBoard({
  stateDir = null,
  runtimeDir = defaultRuntime,
  watchEngine = null,
  onWake = null,
  onEmitEvent = null,
  atAllCooldownMs = AT_ALL_COOLDOWN_MS,
  pingPongThreshold = PING_PONG_ESCALATION_THRESHOLD,
  staleMemberTtlMs = DEFAULT_STALE_MEMBER_TTL_MS
} = {}) {
  const baseState = () => stateDir || process.env.GEMINI_OFFICE_STATE || join(runtimeDir, 'office-jobs');
  const swarmsRoot = () => join(baseState(), '.swarms');
  const spillsRoot = () => join(baseState(), '.spills');
  const gitLocksRoot = () => join(baseState(), '.git-repo-locks');
  const swarmDir = swarmId => join(swarmsRoot(), swarmId);

  const cache = new Map(); // swarm_id -> { roster, leases, posts }

  function withSwarmLock(swarmId, fn) {
    return withDiskLock(join(baseState(), '.swarm-locks'), 'roster:' + swarmId.toLowerCase(), fn);
  }

  function withAdmissionLock(fn) {
    return withDiskLock(join(baseState(), '.swarm-locks'), 'admission', fn)
      .catch(error => ({ ok: false, code: error.code || 'swarm_admission_unavailable', error: String(error.message) }));
  }

  function withMemberAdmission(swarmId, fn) {
    return withAdmissionLock(() => withSwarmLock(swarmId, fn));
  }

  function rosterInstance(roster) {
    return normalizeBrowserInstance(roster.browser_instance || roster.members?.coordinator?.browser_instance);
  }

  // Read the committed rosters under the admission lock, including older boards with no browser binding.
  async function checkAdmission(roster, args, requested) {
    const supplied = normalizeBrowserInstance(args.browser_instance || args._browser_instance);
    const bound = rosterInstance(roster);
    if (supplied && bound && bound !== supplied)
      return { ok: false, code: 'swarm_instance_mismatch', error: '浏览器实例与蜂群绑定不匹配' };
    const instance = bound || supplied;
    const entries = await readdir(swarmsRoot(), { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const counts = new Map();
    for (const entry of entries) {
      if (!entry.isDirectory() || !validateSwarmId(entry.name)) continue;
      let stored;
      try { stored = await readJsonNoBom(join(swarmDir(entry.name), 'roster.json')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (stored.swarm_id !== entry.name || typeof stored.members !== 'object' || !stored.members)
        throw new Error('蜂群成员名册不可用');
      if (stored.status !== 'active') continue;
      const key = rosterInstance(stored) || (stored.swarm_id === roster.swarm_id ? instance : null);
      const workers = Object.entries(stored.members).filter(([name, member]) => name !== 'coordinator' && ACTIVE_WORKER_STATES.has(member?.state)).length;
      counts.set(key, (counts.get(key) || 0) + workers);
    }
    const unbound = counts.get(null) || 0;
    counts.delete(null);
    const active = unbound + (instance ? counts.get(instance) || 0 : Math.max(0, ...counts.values()));
    return active + requested > MAX_ACTIVE_WORKERS_GLOBAL ? {
      ok: false, code: 'swarm_concurrency_limit', max_total: MAX_TOTAL_CONCURRENCY,
      max_workers: MAX_ACTIVE_WORKERS_GLOBAL, active_workers: active
    } : null;
  }

  async function withGitRepoLock(commonDir, fn, options) {
    return withDiskLock(gitLocksRoot(), await canonicalPathKey(commonDir), fn, { waitMs: 15_000, busyCode: 'git_repo_busy', ...options });
  }

  async function withDiskLock(lockDir, key, fn, { waitMs = 240_000, staleLockMs = 60_000, busyCode = 'swarm_board_busy' } = {}) {
    const digest = createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
    const lockFile = join(lockDir, `${digest}.swarm.lock`);
    const prev = diskLockQueues.get(lockFile) || Promise.resolve();
    const run = prev.then(async () => {
      await mkdir(lockDir, { recursive: true });
      const deadline = Date.now() + Math.max(500, waitMs);
      let acquired = false;
      while (!acquired) {
        try {
          const fh = await open(lockFile, 'wx', 0o600);
          try {
            await fh.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now(), key }), 'utf8');
          } finally {
            await fh.close();
          }
          acquired = true;
        } catch (err) {
          if (err?.code !== 'EEXIST' && err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
          // Break stale cross-process lock if owner PID is gone or lock expired
          try {
            if (await staleDiskLock(lockFile, staleLockMs)) {
              await withDiskLock(lockDir, key + ':reap', async () => {
                if (await staleDiskLock(lockFile, staleLockMs)) await retryFs(() => unlink(lockFile));
              }, { waitMs, staleLockMs, busyCode });
              continue;
            }
          } catch {}
          if (Date.now() >= deadline) {
            const busyErr = new Error('蜂群状态正在被其他操作使用，请稍后重试');
            busyErr.code = busyCode;
            throw busyErr;
          }
          await delay(25);
        }
      }
      try {
        return await fn();
      } finally {
        await unlink(lockFile).catch(() => {});
      }
    });
    const release = () => {
      if (diskLockQueues.get(lockFile) === tail) diskLockQueues.delete(lockFile);
    };
    const tail = run.then(release, release);
    diskLockQueues.set(lockFile, tail);
    return run;
  }

  async function cleanupSingleWorktreeUnlocked(repoRoot, commonDir, swarmId, { worktreePath, branch }) {
    const result = { removedWorktree: false, deletedBranch: false };
    if (!repoRoot) return result;
    const expectedPrefix = `swarm/${swarmId}/`;
    if (worktreePath && isSafeWorktreeChildPath(repoRoot, swarmId, worktreePath)) {
      const rmRes = await runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], { timeoutMs: 20_000 });
      if (rmRes.ok) result.removedWorktree = true;
      // Ensure leftover directory is gone if git worktree remove failed (e.g. broken metadata or locked files)
      try {
        const ls = await lstat(worktreePath).catch(() => null);
        if (ls && !ls.isSymbolicLink()) {
          await retryFs(() => rm(worktreePath, { recursive: true, force: true }));
          result.removedWorktree = true;
        }
      } catch {}
    }
    await runGit(repoRoot, ['worktree', 'prune'], { timeoutMs: 15_000 });
    if (typeof branch === 'string' && branch.startsWith(expectedPrefix)) {
      const verifyBr = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], { timeoutMs: 10_000 });
      if (verifyBr.ok) {
        const delBr = await runGit(repoRoot, ['branch', '-D', branch], { timeoutMs: 15_000 });
        if (delBr.ok) result.deletedBranch = true;
      }
    }
    return result;
  }

  async function pruneEmptyWorktreeDirs(repoRoot, swarmId) {
    if (!repoRoot || !swarmId) return;
    const swarmWtDir = join(repoRoot, WORKTREE_DIR_NAME, swarmId);
    const parentWtDir = join(repoRoot, WORKTREE_DIR_NAME);
    try {
      const entries = await readdir(swarmWtDir).catch(() => null);
      if (entries && entries.length === 0) await rmdir(swarmWtDir).catch(() => {});
    } catch {}
    try {
      const parentEntries = await readdir(parentWtDir).catch(() => null);
      if (parentEntries && parentEntries.length === 0) await rmdir(parentWtDir).catch(() => {});
    } catch {}
  }

  // A killed swarm retains ownership of a failed cleanup until Git confirms it.
  // The delayed retry only removes a clean, merged worktree still on the recorded branch.
  async function cleanupKilledWorktrees(roster, members, now, retry) {
    const result = { cleaned_worktrees: [], deleted_branches: [], cleanup_warnings: [] };
    const swarmId = roster.swarm_id;
    const groups = new Map();
    const warn = (member, error) => {
      const warning = { name: member.name, code: error.code || 'worktree_cleanup_failed',
        error: String(error.message || error).slice(0, 500) };
      member.pending_worktree_cleanup = { last_attempt_at: now, ...warning };
      result.cleanup_warnings.push(warning);
    };
    for (const member of members) {
      const repo = member.git_repo_root || roster.git_repo_root || roster.project_root;
      if (!repo || !isValidWorkerName(member.name)) {
        warn(member, new Error('工作树缺少有效的仓库或成员名称'));
        continue;
      }
      const common = member.git_common_dir || roster.git_common_dir || join(repo, '.git');
      if (!groups.has(common)) groups.set(common, { repo, members: [] });
      groups.get(common).members.push(member);
    }
    for (const [common, group] of groups) {
      const repo = group.repo;
      try {
        await withGitRepoLock(common, async () => {
          const git = async (cwd, args) => {
            const reply = await runGit(cwd, args, { timeoutMs: 20_000 });
            if (!reply.ok) throw new Error(reply.error);
            return reply.stdout.trim();
          };
          await git(repo, ['rev-parse','--git-dir']);
          for (const member of group.members) {
            try {
              const expected = join(await realpath(repo), WORKTREE_DIR_NAME, swarmId, member.name);
              const path = member.worktree_path || expected;
              const branch = member.branch || `swarm/${swarmId}/${member.name}`;
              if (relative(expected, resolve(path)) || branch !== `swarm/${swarmId}/${member.name}`) {
                throw new Error('记录的工作树或分支与成员不匹配');
              }
              const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
              if (info) {
                if (!info.isDirectory() || info.isSymbolicLink() || relative(expected, await realpath(path)) ||
                    relative(expected, resolve(await git(path, ['rev-parse','--show-toplevel']))) ||
                    await git(path, ['symbolic-ref','--short','HEAD']) !== branch) {
                  throw new Error('工作树当前的路径或分支与记录不匹配');
                }
              }
              const ref = 'refs/heads/' + branch;
              const found = await runGit(repo, ['show-ref','--verify','--quiet',ref]);
              if (!found.ok && (found.code !== 1 || found.stderr.trim())) throw new Error(found.error);
              if (retry && found.ok) await git(repo, ['merge-base','--is-ancestor',ref,'HEAD']);
              let registered = Boolean(info);
              if (!info) {
                const records = (await git(repo, ['worktree','list','--porcelain','-z'])).split('\0\0');
                const record = records.map(row=>row.split('\0')).find(row=>
                  row[0].startsWith('worktree ') && !relative(expected,resolve(row[0].slice(9))));
                if (record && !record.includes('branch '+ref)) throw new Error('原工作树位置已登记为其他分支');
                registered = Boolean(record);
              }
              if (registered) {
                await git(repo, ['worktree','remove',...(retry ? [] : ['--force']),path]);
                result.cleaned_worktrees.push(path);
              }
              if (found.ok) {
                await git(repo, ['branch',retry ? '-d' : '-D',branch]);
                result.deleted_branches.push(branch);
              }
              member.worktree_cleaned_at = now;
              delete member.pending_worktree_cleanup;
            } catch (error) {
              warn(member, error);
            }
          }
          await pruneEmptyWorktreeDirs(repo, swarmId);
        });
      } catch (error) {
        for (const member of group.members) if (!member.worktree_cleaned_at) warn(member, error);
      }
    }
    return result;
  }

  async function retryPendingWorktreeCleanup(swarmId, now = Date.now(), dryRun = false) {
    return withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (bundle?.roster.status !== 'killed') return { pending: 0, cleaned_worktrees: [], cleanup_warnings: [] };
      const pending = Object.values(bundle.roster.members || {}).filter(m => m?.pending_worktree_cleanup);
      const due = pending.filter(m => now - (m.pending_worktree_cleanup.last_attempt_at || bundle.roster.closed_at) >= 600_000);
      if (dryRun || !due.length) return { pending: pending.length, cleaned_worktrees: [], cleanup_warnings: [] };
      const done = await cleanupKilledWorktrees(bundle.roster, due, now, true);
      await saveRosterUnlocked(bundle);
      return { ...done, pending: pending.filter(m => m.pending_worktree_cleanup).length };
    });
  }

  function validateSwarmId(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!SWARM_ID_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return '';
    return trimmed;
  }

  async function loadSwarmUnlocked(swarmId) {
    const id = validateSwarmId(swarmId);
    if (!id) return null;
    const dir = swarmDir(id);
    const rosterFile = join(dir, 'roster.json');
    const leasesFile = join(dir, 'leases.json');
    if (cache.has(id)) {
      const cached = cache.get(id);
      const [rSt, lSt] = await Promise.all([
        stat(rosterFile).catch(() => null),
        stat(leasesFile).catch(() => null)
      ]);
      const rMtime = rSt?.mtimeMs ?? 0;
      const lMtime = lSt?.mtimeMs ?? 0;
      if (rSt && rMtime === cached._rosterMtimeMs && rSt.ino === cached._rosterIno &&
          lMtime === cached._leasesMtimeMs && lSt?.ino === cached._leasesIno) {
        return cached;
      }
      if (!rSt) {
        cache.delete(id);
        return null;
      }
    }
    let roster;
    try {
      roster = await readJsonNoBom(rosterFile);
    } catch {
      return null;
    }
    if (!roster || typeof roster !== 'object' || roster.swarm_id !== id) return null;
    let leases = { swarm_id: id, updated_at: roster.updated_at || Date.now(), entries: [] };
    try {
      const parsedLeases = await readJsonNoBom(leasesFile);
      if (parsedLeases && typeof parsedLeases === 'object' && Array.isArray(parsedLeases.entries)) {
        leases = parsedLeases;
      }
    } catch {}
    const posts = [];
    try {
      const rawBoard = stripUtf8Bom(await readFile(join(dir, 'board.jsonl'), 'utf8'));
      for (const line of rawBoard.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.seq)) {
            posts.push(parsed);
          }
        } catch {}
      }
    } catch {}
    posts.sort((a, b) => a.seq - b.seq);
    if (posts.length > 0) {
      const maxSeq = posts[posts.length - 1].seq;
      if (!Number.isInteger(roster.head_seq) || roster.head_seq < maxSeq) {
        roster.head_seq = maxSeq;
      }
    } else if (!Number.isInteger(roster.head_seq)) {
      roster.head_seq = 0;
    }
    if (!roster.recovery_owner && roster.members?.coordinator) {
      const { tab_id, browser_instance, chat_route } = roster.members.coordinator;
      roster.recovery_owner = { tab_id, browser_instance, chat_route };
    }
    if (!roster.ping_pong || typeof roster.ping_pong !== 'object') {
      roster.ping_pong = {};
    }
    const [rStAfter, lStAfter] = await Promise.all([
      stat(rosterFile).catch(() => null),
      stat(leasesFile).catch(() => null)
    ]);
    const bundle = {
      roster,
      leases,
      posts,
      _rosterMtimeMs: rStAfter?.mtimeMs ?? 0,
      _rosterIno: rStAfter?.ino,
      _leasesIno: lStAfter?.ino,
      _leasesMtimeMs: lStAfter?.mtimeMs ?? 0
    };
    cache.set(id, bundle);
    return bundle;
  }

  async function saveRosterUnlocked(bundle) {
    bundle.roster.updated_at = Date.now();
    const target = join(swarmDir(bundle.roster.swarm_id), 'roster.json');
    await writeAtomicUtf8(target, JSON.stringify(bundle.roster, null, 2));
    const st = await stat(target).catch(() => null);
    bundle._rosterMtimeMs = st?.mtimeMs ?? 0;
    bundle._rosterIno = st?.ino;
  }

  async function saveLeasesUnlocked(bundle) {
    bundle.leases.updated_at = Date.now();
    const target = join(swarmDir(bundle.roster.swarm_id), 'leases.json');
    await writeAtomicUtf8(target, JSON.stringify(bundle.leases, null, 2));
    const st = await stat(target).catch(() => null);
    bundle._leasesMtimeMs = st?.mtimeMs ?? 0;
    bundle._leasesIno = st?.ino;
  }

  async function appendBoardPostUnlocked(bundle, post) {
    const dir = swarmDir(bundle.roster.swarm_id);
    await mkdir(dir, { recursive: true });
    await retryFs(() => appendFile(join(dir, 'board.jsonl'), JSON.stringify(post) + '\n', 'utf8'));
    bundle.posts.push(post);
    bundle.roster.head_seq = post.seq;
  }

  async function writeSwarmSpill(swarmId, seqNum, fullText) {
    const spillId = `swarm_${swarmId}_${seqNum}`;
    const target = join(spillsRoot(), `${spillId}.txt`);
    await writeAtomicUtf8(target, fullText, { fsync: true });
    return { spillId, path: target };
  }

  function emitHostEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.event === 'swarm_board_event' || payload.event === 'swarm_wake') {
      const cachedRoster = cache.get(payload.swarm_id)?.roster;
      if (payload.event === 'swarm_board_event' && !Object.hasOwn(payload, 'coordinator_tab_id')) {
        payload = { ...payload, coordinator_tab_id: cachedRoster?.coordinator_tab_id ?? null };
      }
      if (cachedRoster?.ephemeral_subagent === true && !Object.hasOwn(payload, 'ephemeral_subagent')) {
        payload = { ...payload, ephemeral_subagent: true };
      }
    }
    try {
      if (typeof onEmitEvent === 'function') onEmitEvent(payload);
      else if (typeof watchEngine?.broadcastEvent === 'function') watchEngine.broadcastEvent(payload);
    } catch {}
  }

  function computeMemberCounts(roster) {
    const members = Object.values(roster?.members || {}).filter(Boolean);
    const workers = members.filter(m => m.name !== 'coordinator');
    return {
      total: workers.length,
      done: workers.filter(m => m.completed === true && m.state !== 'killed').length,
      working: workers.filter(m => m.state === 'working').length,
      spawning: workers.filter(m => m.state === 'spawning').length,
      waiting: workers.filter(m => m.state === 'waiting').length,
      blocked: workers.filter(m => m.state === 'blocked').length,
      stopped: workers.filter(m => m.state === 'stopped').length,
      killed: workers.filter(m => m.state === 'killed').length
    };
  }

  function resolveLastActivityAt(bundle) {
    const rosterTs = Number(bundle?.roster?.last_activity_at || 0);
    let postTs = 0;
    const posts = bundle?.posts || [];
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i];
      if (!p || p.stall === true) continue;
      if (Number.isFinite(Number(p.ts)) && Number(p.ts) > 0) {
        postTs = Number(p.ts);
        break;
      }
    }
    const createdTs = Number(bundle?.roster?.created_at || 0);
    return Math.max(rosterTs, postTs, createdTs, 0);
  }

  function buildStallInfo(bundle, nowMs = Date.now(), stallMs = DEFAULT_STALL_MS, ttlMs = staleMemberTtlMs) {
    const members = Object.values(bundle?.roster?.members || {}).filter(Boolean);
    const workers = members.filter(m => m.name !== 'coordinator');
    const unfinished = workers.filter(m => m.state !== 'killed' && !m.completed);
    const active = unfinished.filter(m => m.state === 'working' || m.state === 'spawning');
    const stalledWorkers = active.length > 0 && active.every(m => {
      const started = m.respawned_at || m.registered_at || m.spawned_at || bundle.roster.created_at;
      const lastProgress = Math.max(started, m.last_progress_at ||
        bundle.posts.findLast(p => p.from === m.name)?.ts || 0);
      return nowMs - (m.last_heartbeat_at || started) > ttlMs ||
        (m.state === 'working' && nowMs - lastProgress > 180_000);
    });
    const lastActivityAt = resolveLastActivityAt(bundle);
    const idleMs = lastActivityAt > 0 ? Math.max(0, nowMs - lastActivityAt) : 0;
    const stalled = Boolean(
      bundle?.roster?.status === 'active' &&
      workers.length > 0 &&
      unfinished.length > 0 &&
      (stalledWorkers || (!active.length && (idleMs > stallMs ||
        unfinished.some(m => m.stop_reason === 'heartbeat_timeout'))))
    );
    return {
      stalled,
      idle_ms: idleMs,
      last_activity_at: lastActivityAt || null,
      last_stall_at: Number(bundle?.roster?.last_stall_at || 0) || null,
      last_stall_seq: Number.isInteger(bundle?.roster?.last_stall_seq) ? bundle.roster.last_stall_seq : null,
      stall_count: Number.isInteger(bundle?.roster?.stall_count) ? bundle.roster.stall_count : 0,
      unfinished_members: unfinished.map(m => m.name)
    };
  }

  async function readControlBrief(m) {
    if (m.brief_spill_id === `swarm_${m.swarm_id}_${m.brief_seq}`) {
      return readFile(join(spillsRoot(),m.brief_spill_id+'.txt'),'utf8');
    }
    return m.brief || '';
  }
  function buildMemberPublicView(m, options = {}) {
    const preview = m.brief ? safeSlice(m.brief, options.compact ? 24 : 80) : '';
    const basic = {name:m.name,state:m.state,workspace_mode:m.workspace_mode,
      ...(m.role !== 'worker' && m.role !== 'coordinator' ? {role:m.role} : {}),
      ...(m.brief_seq ? {brief_seq:m.brief_seq} : {}),
      ...(preview ? {brief_preview:preview} : {}),
      ...(options.include_brief && m.brief ? {brief:m.brief} : {})};
    if (options.compact) return {...basic,...(m.completed ? {done:true} : {}),
      ...(m.stop_reason ? {stop_reason:m.stop_reason} : {})};
    return {
      ...basic,
      swarm_id: m.swarm_id,
      role: m.role,
      owned_paths: Array.isArray(m.owned_paths) ? [...m.owned_paths] : [],
      ...(m.worktree_path ? { worktree_path: m.worktree_path } : {}),
      ...(m.branch ? { branch: m.branch } : {}),
      ...(m.base_commit ? { base_commit: m.base_commit } : {}),
      ...(m.merge_commit ? { merge_commit: m.merge_commit } : {}),
      ...(m.merge_strategy ? { merge_strategy: m.merge_strategy } : {}),
      ...(m.merged_at ? { merged_at: m.merged_at } : {}),
      ...(m.gem_id ? { gem_id: m.gem_id } : {}),
      tab_id: Number.isInteger(m.tab_id) ? m.tab_id : null,
      ...(Number.isInteger(m.last_tab_id) ? { last_tab_id: m.last_tab_id } : {}),
      chat_route: m.chat_route || null,
      run_id: m.run_id || null,
      browser_instance: m.browser_instance || null,
      tokens: Number.isFinite(Number(m.tokens)) ? Number(m.tokens) : 0,
      rounds: Number.isFinite(Number(m.rounds)) ? Number(m.rounds) : 0,
      total_calls: m.total_calls || 0,
      fault_count: m.fault_count || 0,
      last_fault: m.last_fault || null,
      done: Boolean(m.completed),
      ...(m.completed_at ? { completed_at: m.completed_at } : {}),
      soft_stopped: Boolean(m.soft_stopped),
      control_version: m.control_version || 0,
      respawn_count: Number.isInteger(m.respawn_count) ? m.respawn_count : 0,
      last_seq_seen: Number.isInteger(m.last_seq_seen) ? m.last_seq_seen : 0,
      ...(m.state === 'waiting' ? {
        waiting_since_seq: Number.isInteger(m.waiting_since_seq) ? m.waiting_since_seq : 0,
        waiting_mentions_only: m.waiting_mentions_only !== false,
        waiting_watch_id: m.waiting_watch_id || null
      } : {}),
      spawned_at: m.spawned_at || null,
      registered_at: m.registered_at || null,
      last_heartbeat_at: m.last_heartbeat_at || null,
      heartbeat_age_s: m.last_heartbeat_at ? Math.max(0, Math.floor((Date.now() - m.last_heartbeat_at) / 1000)) : null,
      ...(m.stop_reason ? { stop_reason: m.stop_reason } : {}),
      updated_at: m.updated_at || null
    };
  }

  function checkLeaseConflictsUnlocked(bundle, workerName, candidatePaths) {
    const projectRoot = bundle.roster.project_root || null;
    const normalized = [];
    for (const raw of candidatePaths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const norm = normalizeLeasePath(raw, projectRoot);
      if (!norm) continue;
      if (norm === '..' || norm.startsWith('../')) {
        return {
          ok: false,
          code: 'invalid_lease_path',
          path: raw,
          error: `路径租约不允许目录穿越：${raw}`
        };
      }
      normalized.push({ raw: raw.trim(), norm });
    }
    if (!normalized.length) return { ok: true, normalized: [] };

    // Compare against all other active (non-killed) members' leases
    const members = bundle.roster.members || {};
    for (const entry of bundle.leases.entries || []) {
      const owner = entry.owner;
      if (!owner || owner === workerName) continue;
      const ownerRec = members[owner];
      if (ownerRec && ownerRec.state === 'killed') continue;
      for (const cand of normalized) {
        if (leasePatternsOverlap(cand.norm, entry.pattern, projectRoot)) {
          return {
            ok: false,
            code: 'lease_conflict',
            owner: '@' + owner,
            path: cand.norm,
            original_path: cand.raw,
            conflicting_lease: entry.pattern,
            error: `路径租约冲突：${cand.norm} 与 @${owner} 已占有的 ${entry.pattern} 重叠`
          };
        }
      }
    }
    return { ok: true, normalized };
  }

  function mergeLeasesForWorkerUnlocked(bundle, workerName, normalizedPaths) {
    const existingForWorker = new Set(
      (bundle.leases.entries || []).filter(e => e.owner === workerName).map(e => e.pattern)
    );
    const now = Date.now();
    for (const item of normalizedPaths) {
      if (!existingForWorker.has(item.norm)) {
        existingForWorker.add(item.norm);
        bundle.leases.entries.push({
          owner: workerName,
          pattern: item.norm,
          raw: item.raw,
          claimed_at: now
        });
      }
    }
    const member = bundle.roster.members[workerName];
    if (member) {
      member.owned_paths = [...existingForWorker];
      member.updated_at = now;
    }
    return [...existingForWorker];
  }

  function removeLeasesForWorkerUnlocked(bundle, workerName) {
    bundle.leases.entries = (bundle.leases.entries || []).filter(e => e.owner !== workerName);
    const member = bundle.roster.members[workerName];
    if (member) {
      member.owned_paths = [];
    }
  }

  function pairKey(a, b) {
    return a < b ? `${a}<->${b}` : `${b}<->${a}`;
  }

  function hasProgressSignal({ kind, files, fullText }) {
    if (kind === 'done' || kind === 'brief') return true;
    if (Array.isArray(files) && files.some(f => typeof f === 'string' && f.trim())) return true;
    if (typeof fullText === 'string' && PROGRESS_TEXT_RE.test(fullText)) return true;
    return false;
  }

  async function appendPostAndCollectWakesUnlocked(bundle, {
    from = 'coordinator',
    text = '',
    mentions: explicitMentions = null,
    kind = 'result',
    refs: explicitRefs = null,
    files = null,
    bypassCooldown = false,
    isStallPost = false,
    nowMs = null,
    meta = null
  }) {
    const cleanFrom = typeof from === 'string' && from.trim() ? from.trim().toLowerCase() : 'coordinator';
    if (!isValidMemberIdentifier(cleanFrom)) {
      return { ok: false, code: 'invalid_sender', error: `无效的发帖者名称：${from}` };
    }
    const cleanKind = typeof kind === 'string' && VALID_POST_KINDS.has(kind.trim().toLowerCase())
      ? kind.trim().toLowerCase()
      : 'result';
    const fullText = typeof text === 'string' ? text : '';
    if (!fullText.trim()) {
      return { ok: false, code: 'empty_post', error: '消息板发帖正文不能为空' };
    }

    const now = (nowMs !== null && nowMs !== undefined && Number.isFinite(Number(nowMs)))
      ? Number(nowMs)
      : Date.now();
    const mentions = parseMentions(fullText, explicitMentions);

    // Arbitration G: @all restricted to coordinator/user/system with 30s cooldown
    if (mentions.includes('all')) {
      if (!['coordinator', 'user', 'system'].includes(cleanFrom)) {
        return {
          ok: false,
          code: 'swarm_at_all_forbidden',
          error: '仅 coordinator 或 user 可发起 @all 全员广播，请改用具体 @worker 名称定向唤醒'
        };
      }
      if (!bypassCooldown && cleanFrom !== 'system') {
        const lastAtAll = Number(bundle.roster.last_at_all_at || 0);
        const elapsed = now - lastAtAll;
        if (lastAtAll > 0 && elapsed < atAllCooldownMs) {
          const retryAfterMs = Math.max(1, atAllCooldownMs - elapsed);
          return {
            ok: false,
            code: 'at_all_cooldown',
            retry_after_ms: retryAfterMs,
            error: `@all 广播处于 30s 冷却期内（剩余 ${Math.ceil(retryAfterMs / 1000)}s），请定向 @ 具体成员或稍后再试`
          };
        }
        bundle.roster.last_at_all_at = now;
      }
    }

    // Anti-infinite ping-pong tracker for peer-to-peer worker pairs
    let escalatedToCoordinator = false;
    const escalatedPairs = [];
    const cleanFiles = Array.isArray(files)
      ? [...new Set(files.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim()).slice(0, 32))]
      : [];
    const isDonePost = cleanKind === 'done' || DONE_TAG_RE.test(fullText.trim());
    const progressed = isDonePost || hasProgressSignal({ kind: cleanKind, files: cleanFiles, fullText });
    if (!['coordinator', 'user', 'system'].includes(cleanFrom)) {
      const peerTargets = mentions.filter(m => m !== cleanFrom && !['all', 'coordinator', 'user', 'system'].includes(m));
      for (const peer of peerTargets) {
        const pk = pairKey(cleanFrom, peer);
        const prevCount = Number(bundle.roster.ping_pong?.[pk]?.count || 0);
        if (progressed) {
          bundle.roster.ping_pong[pk] = { count: 0, last_from: cleanFrom, updated_at: now };
        } else {
          const nextCount = prevCount + 1;
          bundle.roster.ping_pong[pk] = { count: nextCount, last_from: cleanFrom, updated_at: now };
          if (nextCount > pingPongThreshold) {
            escalatedToCoordinator = true;
            escalatedPairs.push({ pair: pk, count: nextCount });
            if (!mentions.includes('coordinator')) mentions.push('coordinator');
          }
        }
      }
    }

    const nextSeq = (Number.isInteger(bundle.roster.head_seq) ? bundle.roster.head_seq : 0) + 1;
    const refs = parseSeqRefs(fullText, explicitRefs, nextSeq);

    // Arbitration G Zero-Copy hard cap: 1,200c regular / 2,000c brief -> auto-spill to .spills/swarm_<id>_<seq>.txt
    const inlineLimit = cleanKind === 'brief' ? MAX_BRIEF_INLINE_CHARS : MAX_POST_INLINE_CHARS;
    let bodyText = fullText;
    let spillId = null;
    let spilled = false;
    if (fullText.length > inlineLimit) {
      const sp = await writeSwarmSpill(bundle.roster.swarm_id, nextSeq, fullText);
      spillId = sp.spillId;
      spilled = true;
      bodyText = safeSlice(fullText, SPILL_SUMMARY_CHARS);
    }

    const post = {
      seq: nextSeq,
      swarm_id: bundle.roster.swarm_id,
      from: cleanFrom,
      kind: cleanKind,
      mentions,
      ...(refs.length ? { refs } : {}),
      ...(cleanFiles.length ? { files: cleanFiles } : {}),
      text: bodyText,
      ...(isStallPost ? { stall: true } : {}),
      ...(spilled ? {
        spilled: true,
        spill_id: spillId,
        total_chars: fullText.length,
        inline_limit: inlineLimit
      } : {}),
      ...(escalatedToCoordinator ? {
        escalated_to_coordinator: true,
        ping_pong_escalated: true,
        escalated_pairs: escalatedPairs
      } : {}),
      ts: now
    };

    await appendBoardPostUnlocked(bundle, post);
    if (!isStallPost) {
      bundle.roster.last_activity_at = Math.max(Number(bundle.roster.last_activity_at || 0), now);
    }

    // Update sender's last_seq_seen, completion/blocker flags & heartbeat
    const senderRec = bundle.roster.members?.[cleanFrom];
    if (senderRec) {
      senderRec.last_seq_seen = nextSeq;
      senderRec.last_progress_at = now;
      senderRec.last_heartbeat_at = now;
      senderRec.updated_at = now;
      if (meta?.browser_instance) senderRec.browser_instance = meta.browser_instance;
      if (Number.isInteger(meta?.chat_tab_id)) senderRec.tab_id = meta.chat_tab_id;
      if (meta?.chat_route) senderRec.chat_route = meta.chat_route;
      if (meta?.run_id) senderRec.run_id = meta.run_id;
      if (cleanFrom !== 'coordinator') {
        if (isDonePost) {
          senderRec.completed = true;
          senderRec.completed_at = now;
          if (senderRec.state === 'blocked') {
            senderRec.state = 'working';
            senderRec.stop_reason = null;
          }
        } else if (cleanKind === 'blocker' && ACTIVE_WORKER_STATES.has(senderRec.state)) {
          const briefErrMatch = String(fullText || '').trim().match(/^@coordinator \[(worker_model_unavailable|hidden_submit_failed|brief_delivery_failed)\]/);
          senderRec.state = 'blocked';
          senderRec.stop_reason = briefErrMatch
            ? briefErrMatch[1]
            : (BRIEF_FAILURE_CODES.has(senderRec.stop_reason) ? senderRec.stop_reason : 'blocker');
        }
      }
    }

    // Determine exact targeted wakeup set (never broadcast storm!)
    const wakeTargets = [];
    for (const member of Object.values(bundle.roster.members || {})) {
      if (!member || member.name === cleanFrom) continue;
      if (member.state === 'killed' || member.state === 'stopped' || member.state === 'spawning') continue;

      const isMentioned = mentions.includes(member.name) || mentions.includes('all');
      const isWaiting = member.state === 'waiting';
      const wantsWake = isWaiting
        ? (member.waiting_mentions_only !== false ? isMentioned : true)
        : isMentioned;

      if (!wantsWake) continue;

      const sinceSeq = isWaiting
        ? (Number.isInteger(member.waiting_since_seq) ? member.waiting_since_seq : (member.last_seq_seen || 0))
        : (Number.isInteger(member.last_seq_seen) ? member.last_seq_seen : 0);

      const incrementalPosts = bundle.posts.filter(p => p.seq > sinceSeq);
      const prevWatchId = isWaiting ? (member.waiting_watch_id || null) : null;

      if (isWaiting || member.state === 'blocked') {
        member.state = 'working';
        member.waiting_watch_id = null;
        member.waiting_since_seq = null;
        if (member.stop_reason === 'blocker') member.stop_reason = null;
        member.last_seq_seen = nextSeq;
        member.updated_at = now;
      }
      if (member.completed && ['directive', 'brief', 'question'].includes(cleanKind)) {
        member.completed = false;
      }

      if (bundle.roster.ephemeral_subagent === true && member.name === 'coordinator') {
        continue;
      }
      wakeTargets.push({
        swarm_id: bundle.roster.swarm_id,
        name: member.name,
        worker_name: member.name,
        agent_id: member.name,
        watch_id: prevWatchId,
        has_active_watch: Boolean(prevWatchId),
        was_waiting: isWaiting,
        tab_id: Number.isInteger(member.tab_id) ? member.tab_id : null,
        chat_tab_id: Number.isInteger(member.tab_id) ? member.tab_id : null,
        route: member.chat_route || null,
        chat_route: member.chat_route || null,
        run_id: member.run_id || null,
        browser_instance: member.browser_instance || bundle.roster.browser_instance || null,
        since: sinceSeq,
        since_seq: sinceSeq,
        head_seq: nextSeq,
        latest_seq: nextSeq,
        trigger_seq: nextSeq,
        from: cleanFrom,
        posts: incrementalPosts,
        reason: isStallPost ? 'stall' : (isMentioned ? 'mention' : 'board_post')
      });
    }

    await saveRosterUnlocked(bundle);
    const counts = computeMemberCounts(bundle.roster);
    return {
      ok: true,
      post,
      is_done_post: isDonePost,
      counts,
      head_seq: nextSeq,
      latest_seq: nextSeq,
      wakeTargets,
      escalated_to_coordinator: escalatedToCoordinator
    };
  }

  async function dispatchWakes(swarmId, post, wakeTargets, boardBrowserInstance = null) {
    if (!Array.isArray(wakeTargets) || !wakeTargets.length) return;
    // 1. Settle matching watch-engine `swarm_board` watches in <1ms (zero polling)
    const watchTargets = wakeTargets.filter(t => t.has_active_watch || t.was_waiting);
    if (watchTargets.length > 0) {
      if (typeof onWake === 'function') {
        try { await onWake(swarmId, post, watchTargets); } catch {}
      } else if (typeof watchEngine?.notifySwarmBoard === 'function') {
        try { await watchEngine.notifySwarmBoard(swarmId, post, watchTargets); } catch {}
      }
    }
    // 2. Emit targeted `swarm_wake` event frames (unicast by browser_instance)
    for (const t of wakeTargets) {
      const targetInst = normalizeBrowserInstance(t.browser_instance || boardBrowserInstance);
      emitHostEvent({
        event: 'swarm_wake',
        swarm_id: swarmId,
        name: t.name,
        worker_name: t.worker_name,
        agent_id: t.agent_id,
        ...(Number.isInteger(t.tab_id) ? { tab_id: t.tab_id, chat_tab_id: t.tab_id } : {}),
        ...(t.chat_route ? { route: t.chat_route, chat_route: t.chat_route } : {}),
        ...(t.run_id ? { run_id: t.run_id } : {}),
        ...(t.watch_id ? { watch_id: t.watch_id } : {}),
        has_active_watch: t.has_active_watch,
        since: t.since_seq,
        since_seq: t.since_seq,
        head_seq: t.head_seq,
        latest_seq: t.latest_seq,
        trigger_seq: t.trigger_seq,
        from: t.from,
        posts: t.posts,
        reason: t.reason,
        ...(targetInst ? { browser_instance: targetInst } : {}),
        ts: Date.now()
      });
    }
  }

  // ---- Public Actions ----

  async function create(args = {}, caller) {
    const rawId = typeof args.swarm_id === 'string' && args.swarm_id.trim() ? args.swarm_id.trim() : '';
    const swarmId = rawId ? validateSwarmId(rawId) : `sw_${randomBytes(6).toString('hex')}`;
    if (!swarmId) {
      return { ok: false, code: 'invalid_swarm_id', error: 'swarm_id 格式无效（需 3–48 位字母/数字/_/-）' };
    }
    return withSwarmLock(swarmId, async () => {
      const existing = await loadSwarmUnlocked(swarmId);
      if (existing && existing.roster.status !== 'active' &&
          Object.values(existing.roster.members || {}).some(member => member?.pending_worktree_cleanup))
        return { ok: false, code: 'worktree_cleanup_pending', error: '原蜂群工作树尚待清理' };
      if (existing && existing.roster.status === 'active') {
        if (promoteRecoveryRoute(existing.roster, caller || args)) await saveRosterUnlocked(existing);
        return {
          ok: true,
          already_exists: true,
          swarm_id: swarmId,
          title: existing.roster.title,
          status: existing.roster.status,
          head_seq: existing.roster.head_seq,
          latest_seq: existing.roster.head_seq,
          members: Object.values(existing.roster.members).map(buildMemberPublicView)
        };
      }
      const now = Date.now();
      const browserInstance = normalizeBrowserInstance(args.browser_instance || args._browser_instance);
      const coordTabId = Number.isInteger(args.coordinator_tab_id)
        ? args.coordinator_tab_id
        : (Number.isInteger(args.chat_tab_id) ? args.chat_tab_id : (Number.isInteger(args.tab_id) ? args.tab_id : null));
      const coordRoute = typeof (args.coordinator_route || args.chat_route || args.route) === 'string'
        ? String(args.coordinator_route || args.chat_route || args.route).trim().slice(0, 240)
        : null;
      const coordRunId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim().slice(0, 80) : null;
      const gemId = typeof args.gem_id === 'string' && args.gem_id.trim() ? args.gem_id.trim().slice(0, 128) : null;
      const projectRoot = typeof args.project_root === 'string' && args.project_root.trim() ? resolve(args.project_root.trim()) : null;
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 160) : `Swarm ${swarmId}`;
      const accountScope = typeof args.account_scope === 'string' && args.account_scope.trim() ? args.account_scope.trim().slice(0, 32) : null;
      const windowId = Number.isInteger(args.window_id) ? args.window_id : null;

      const coordinator = {
        swarm_id: swarmId,
        name: 'coordinator',
        role: 'coordinator',
        state: 'working',
        workspace_mode: 'coordinator',
        owned_paths: [],
        gem_id: gemId,
        tab_id: coordTabId,
        chat_route: coordRoute,
        run_id: coordRunId,
        browser_instance: browserInstance,
        last_seq_seen: 0,
        spawned_at: now,
        registered_at: now,
        last_heartbeat_at: now,
        updated_at: now
      };

      const roster = {
        schema_version: 1,
        swarm_id: swarmId,
        title,
        status: 'active',
        project_root: projectRoot,
        gem_id: gemId,
        preferred_model: String(args.preferred_model || '').trim().slice(0,80),
        ...(args.ephemeral_subagent === true ? { ephemeral_subagent: true } : {}),
        browser_instance: browserInstance,
        coordinator_tab_id: coordTabId,
        coordinator_route: coordRoute,
        ...(accountScope ? { account_scope: accountScope } : {}),
        window_id: windowId,
        head_seq: 0,
        last_at_all_at: 0,
        last_activity_at: now,
        last_stall_at: 0,
        last_stall_seq: null,
        stall_count: 0,
        ping_pong: {},
        members: { coordinator },
        recovery_owner: caller ? {tab_id:caller.chat_tab_id ?? null, browser_instance:caller.browser_instance || null,
          chat_route:caller.chat_route || null} : {tab_id:coordTabId, browser_instance:browserInstance, chat_route:coordRoute},
        created_at: now,
        updated_at: now,
        closed_at: null
      };
      const leases = { swarm_id: swarmId, updated_at: now, entries: [] };
      const bundle = { roster, leases, posts: [] };

      await mkdir(swarmDir(swarmId), { recursive: true });
      await saveRosterUnlocked(bundle);
      await saveLeasesUnlocked(bundle);
      await writeAtomicUtf8(join(swarmDir(swarmId), 'board.jsonl'), '', { fsync: false });
      cache.set(swarmId, bundle);

      const counts = computeMemberCounts(roster);
      if (browserInstance) {
        emitHostEvent({
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: 'create',
          status: 'active',
          seq: 0,
          from: 'coordinator',
          member: 'coordinator',
          counts,
          members_summary: counts,
          ...(coordTabId !== null ? { tab_id: coordTabId } : {}),
          browser_instance: browserInstance,
          ts: now
        });
      }

      return {
        ok: true,
        swarm_id: swarmId,
        title,
        status: 'active',
        project_root: projectRoot,
        gem_id: gemId,
        head_seq: 0,
        latest_seq: 0,
        members: [buildMemberPublicView(coordinator)]
      };
    });
  }

  async function spawn(args = {}, replacingNonce = null) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'spawn 需要有效的 swarm_id' };
    }
    const baseName = typeof (args.name ?? args.worker_name) === 'string'
      ? String(args.name ?? args.worker_name).trim()
      : '';
    if (!baseName) {
      return { ok: false, code: 'missing_worker_name', error: 'spawn 需要提供有效的成员名称 name' };
    }
    const rawTasks = Array.isArray(args.tasks) && args.tasks.length > 0 ? args.tasks : null;
    if (rawTasks && rawTasks.length > MAX_SHARD_TASKS) {
      return withMemberAdmission(swarmId, async () => {
        const bundle = await loadSwarmUnlocked(swarmId);
        if (!bundle) return { ok: false, code: 'swarm_not_found' };
        return checkAdmission(bundle.roster, args, rawTasks.length);
      });
    }

    const targets = rawTasks
      ? rawTasks.map((t, idx) => {
          const shardName = `${baseName}-${idx + 1}`;
          const taskText = typeof t === 'string' ? t : (typeof t?.brief === 'string' ? t.brief : (typeof t?.task === 'string' ? t.task : ''));
          const shardOwned = Array.isArray(t?.owned_paths) ? t.owned_paths : null;
          return { name: shardName, taskText, shardOwned };
        })
      : [{ name: baseName, taskText: '', shardOwned: null }];

    for (const t of targets) {
      if (!isValidWorkerName(t.name)) {
        return {
          ok: false,
          code: 'invalid_worker_name',
          name: t.name,
          error: `成员名称无效：${t.name}（须匹配 ^[a-z0-9][a-z0-9_-]{0,23}$，且禁止 all / coordinator / coordinator-*）`
        };
      }
    }

    const rawRole = typeof args.role === 'string' ? args.role.trim().toLowerCase() : 'worker';
    const role = VALID_ROLES.has(rawRole) ? rawRole : 'worker';
    const rawWorkspace = typeof (args.workspace ?? args.workspace_mode) === 'string'
      ? String(args.workspace ?? args.workspace_mode).trim().toLowerCase()
      : '';
    const hasTopOwned = Array.isArray(args.owned_paths) && args.owned_paths.length > 0;
    const workspaceMode = rawWorkspace
      ? (VALID_WORKSPACES.has(rawWorkspace) ? rawWorkspace : '')
      : (hasTopOwned ? 'lease' : 'inherit');
    if (!workspaceMode) {
      return {
        ok: false,
        code: 'invalid_workspace_mode',
        error: `不支持的 workspace 模式：${rawWorkspace}（支持 inherit / lease / worktree）`
      };
    }

    const sharedBrief = typeof args.brief === 'string' ? args.brief.trim() : '';
    if (!sharedBrief && !targets.every(t => t.taskText.trim())) {
      return { ok: false, code: 'missing_brief', error: 'spawn 需要提供任务简报 brief' };
    }

    let postEvents = [];
    const spawnEvents = [];
    let counts;
    const res = await withMemberAdmission(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (bundle.roster.status !== 'active') {
        return { ok: false, code: 'swarm_closed', error: `蜂群 ${swarmId} 已结束 (${bundle.roster.status})` };
      }

      const admission = await checkAdmission(bundle.roster, args, targets.length);
      if (admission) return admission;
      // Update coordinator routing metadata if caller passed fresher values
      // Preserve the stored owner of a legacy board before updating its display/routing fields.
      if (!bundle.roster.recovery_owner) {
        const coord = bundle.roster.members.coordinator;
        bundle.roster.recovery_owner = {tab_id:coord?.tab_id, browser_instance:coord?.browser_instance, chat_route:coord?.chat_route};
      }
      const callerInst = rosterInstance(bundle.roster) || normalizeBrowserInstance(args.browser_instance || args._browser_instance);
      if (typeof args.preferred_model === 'string' && args.preferred_model.trim())
        bundle.roster.preferred_model = args.preferred_model.trim().slice(0,80);
      if (callerInst && !bundle.roster.browser_instance) bundle.roster.browser_instance = callerInst;
      const senderTab = Number.isInteger(args.coordinator_tab_id) ? args.coordinator_tab_id : args.chat_tab_id;
      const coordTabId = bundle.roster.coordinator_tab_id ?? senderTab;
      if (Number.isInteger(coordTabId)) {
        bundle.roster.coordinator_tab_id = coordTabId;
        if (bundle.roster.members.coordinator) bundle.roster.members.coordinator.tab_id = coordTabId;
      }
      if (senderTab === coordTabId && typeof args.chat_route === 'string' && args.chat_route.trim() && bundle.roster.members.coordinator) {
        bundle.roster.coordinator_route = args.chat_route.trim();
        bundle.roster.members.coordinator.chat_route = args.chat_route.trim();
      }

      // Pre-validate all target names & lease paths atomically before mutating anything
      const prepared = [];
      const stagedLeasePatterns = [];
      const projectRoot = bundle.roster.project_root || null;
      for (const t of targets) {
        const existing = bundle.roster.members[t.name];
        if (replacingNonce && (existing?.nonce !== replacingNonce || existing.state !== 'killed')) {
          return {ok:false, code:'member_changed', name:t.name, error:'成员已被重新派生'};
        }
        if (existing?.pending_worktree_cleanup) {
          return { ok: false, code: 'worktree_cleanup_pending', name: t.name, error: '原工作树尚待清理' };
        }
        if (existing && existing.state !== 'killed' && existing.state !== 'stopped') {
          return {
            ok: false,
            code: 'member_already_exists',
            name: t.name,
            error: `成员 @${t.name} 已存在且处于 ${existing.state} 状态`
          };
        }
        const rawOwned = t.shardOwned || (!rawTasks && hasTopOwned ? args.owned_paths : []);
        if (workspaceMode === 'inherit' && rawOwned.length > 0) {
          return {
            ok: false,
            code: 'swarm_readonly_inherit',
            name: t.name,
            error: `只读模式 workspace=inherit 不允许声明写入租约 owned_paths`
          };
        }
        let normalizedOwned = [];
        if (workspaceMode === 'lease' && rawOwned.length > 0) {
          const chk = checkLeaseConflictsUnlocked(bundle, t.name, rawOwned);
          if (!chk.ok) return chk;
          // Also check cross-shard overlap within this batch
          for (const item of chk.normalized) {
            for (const prev of stagedLeasePatterns) {
              if (prev.owner !== t.name && leasePatternsOverlap(item.norm, prev.norm, projectRoot)) {
                return {
                  ok: false,
                  code: 'lease_conflict',
                  owner: '@' + prev.owner,
                  path: item.norm,
                  conflicting_lease: prev.norm,
                  error: `分片租约冲突：${item.norm} 与同批 @${prev.owner} 的 ${prev.norm} 重叠`
                };
              }
            }
          }
          for (const item of chk.normalized) stagedLeasePatterns.push({ owner: t.name, norm: item.norm });
          normalizedOwned = chk.normalized;
        }
        const combinedBrief = t.taskText
          ? (sharedBrief ? `${sharedBrief}\n\n[分片任务] ${t.taskText}` : t.taskText)
          : sharedBrief;
        prepared.push({ ...t, normalizedOwned, combinedBrief, worktreePath: null, branch: null, baseCommit: null });
      }

      // Wave 6D: Automatic Git worktree creation (single worker & tasks[] sharding) with
      // -c core.longpaths=true, repo mutex serialization, .git/info/exclude, and atomic rollback on failure.
      let worktreeRepoInfo = null;
      if (workspaceMode === 'worktree') {
        const effectiveRoot = bundle.roster.project_root ||
          (typeof args.project_root === 'string' && args.project_root.trim() ? resolve(args.project_root.trim()) : null);
        if (!effectiveRoot) {
          return {
            ok: false,
            code: 'missing_project_root',
            error: 'worktree 模式要求蜂群绑定有效的 Git 仓库 project_root'
          };
        }
        const gitInfo = await resolveGitRepoInfo(effectiveRoot);
        if (!gitInfo.ok) return gitInfo;
        worktreeRepoInfo = gitInfo;
        if (!bundle.roster.project_root) bundle.roster.project_root = effectiveRoot;
        bundle.roster.git_repo_root = gitInfo.repoRoot;
        bundle.roster.git_common_dir = gitInfo.commonDir;

        const baseRef = typeof args.base_ref === 'string' && args.base_ref.trim() ? args.base_ref.trim() : null;
        const createdBatch = [];
        try {
          const wtResult = await withGitRepoLock(gitInfo.commonDir, async () => {
            await ensureGitExclude(gitInfo.commonDir, `${WORKTREE_DIR_NAME}/`);
            let baseCommit = gitInfo.headCommit;
            if (baseRef) {
              const refRes = await runGit(gitInfo.repoRoot, ['rev-parse', '--verify', `${baseRef}^{commit}`], { timeoutMs: 10_000 });
              if (!refRes.ok || !refRes.stdout.trim()) {
                return { ok: false, code: 'invalid_base_ref', error: `无效的基线引用 base_ref：${baseRef}` };
              }
              baseCommit = refRes.stdout.trim().split(/\r?\n/)[0].trim();
            }
            const swarmWtParent = join(gitInfo.repoRoot, WORKTREE_DIR_NAME, swarmId);
            await mkdir(swarmWtParent, { recursive: true });

            for (const item of prepared) {
              const wtPath = join(swarmWtParent, item.name);
              const branch = `swarm/${swarmId}/${item.name}`;
              const prevRec = bundle.roster.members[item.name];
              if (prevRec && (prevRec.state === 'killed' || prevRec.state === 'stopped')) {
                await cleanupSingleWorktreeUnlocked(gitInfo.repoRoot, gitInfo.commonDir, swarmId, {
                  worktreePath: prevRec.worktree_path || wtPath,
                  branch: prevRec.branch || branch
                });
              }
              const addRes = await runGit(
                gitInfo.repoRoot,
                ['worktree', 'add', '-b', branch, wtPath, baseCommit],
                { timeoutMs: 45_000 }
              );
              if (!addRes.ok) {
                for (const created of createdBatch.reverse()) {
                  await cleanupSingleWorktreeUnlocked(gitInfo.repoRoot, gitInfo.commonDir, swarmId, created);
                }
                await pruneEmptyWorktreeDirs(gitInfo.repoRoot, swarmId);
                return {
                  ok: false,
                  code: 'worktree_create_failed',
                  name: item.name,
                  branch,
                  worktree_path: wtPath,
                  error: `创建 Git worktree 失败 (@${item.name}): ${addRes.error}`
                };
              }
              createdBatch.push({ worktreePath: wtPath, branch });
              item.worktreePath = wtPath;
              item.branch = branch;
              item.baseCommit = baseCommit;
            }
            return { ok: true };
          });
          if (!wtResult.ok) return wtResult;
        } catch (err) {
          return {
            ok: false,
            code: err?.code || 'worktree_create_failed',
            error: String(err?.message || err)
          };
        }
      }

      const now = Date.now();
      const effectiveGemId = (typeof args.gem_id === 'string' && args.gem_id.trim())
        ? args.gem_id.trim().slice(0, 128)
        : (bundle.roster.gem_id || null);
      if (bundle.roster.window_id == null && Number.isInteger(args.window_id))
        bundle.roster.window_id = args.window_id;
      const effectiveWindowId = bundle.roster.window_id ?? null;
      const effectiveAccountScope = bundle.roster.account_scope ||
        (typeof args.account_scope === 'string' ? args.account_scope.trim().slice(0, 32) : '') || null;

      const spawnedMembers = [];
      promoteRecoveryRoute(bundle.roster, args);

      for (const item of prepared) {
        const nonce = randomBytes(12).toString('hex');
        const memberRec = {
          swarm_id: swarmId,
          name: item.name,
          role,
          state: 'spawning',
          workspace_mode: workspaceMode,
          owned_paths: [],
          worktree_path: item.worktreePath || null,
          branch: item.branch || null,
          base_commit: item.baseCommit || null,
          ...(worktreeRepoInfo ? {
            git_repo_root: worktreeRepoInfo.repoRoot,
            git_common_dir: worktreeRepoInfo.commonDir
          } : {}),
          gem_id: effectiveGemId,
          brief: safeSlice(item.combinedBrief, MAX_BRIEF_INLINE_CHARS),
          brief_seq: null,
          nonce,
          tab_id: null,
          last_tab_id: null,
          chat_route: null,
          run_id: null,
          browser_instance: callerInst,
          tokens: 0,
          rounds: 0,
          completed: false,
          completed_at: null,
          soft_stopped: false,
          respawn_count: 0,
          last_seq_seen: bundle.roster.head_seq || 0,
          waiting_since_seq: null,
          waiting_mentions_only: true,
          waiting_watch_id: null,
          spawned_at: now,
          registered_at: null,
          last_heartbeat_at: now,
          updated_at: now
        };
        bundle.roster.members[item.name] = memberRec;
        removeLeasesForWorkerUnlocked(bundle, item.name);
        if (workspaceMode === 'lease' && item.normalizedOwned.length > 0) {
          mergeLeasesForWorkerUnlocked(bundle, item.name, item.normalizedOwned);
        }

        // Post public brief on the shared message board (Arbitration G: brief <= 2,000c inline, auto-spills if larger)
        const briefText = item.combinedBrief.startsWith(`@${item.name}`)
          ? item.combinedBrief
          : `@${item.name} ${item.combinedBrief}`;
        const posted = await appendPostAndCollectWakesUnlocked(bundle, {
          from: 'coordinator',
          text: briefText,
          mentions: [item.name],
          kind: 'brief'
        });
        if (posted.ok) {
          memberRec.brief_seq = posted.post.seq;
          memberRec.brief = posted.post.text;
          if (posted.post.spill_id) memberRec.brief_spill_id = posted.post.spill_id;
          postEvents.push({ post: posted.post, wakeTargets: posted.wakeTargets });
        }

        const spawnEv = {
          event: 'swarm_spawn_tab',
          swarm_id: swarmId,
          name: item.name,
          worker_name: item.name,
          role,
          brief: briefText,
          project_root: memberRec.worktree_path || projectRoot || '',
          board_project_root: projectRoot || '',
          preferred_model: bundle.roster.preferred_model || '',
          ...(memberRec.brief_spill_id ? { brief_spill_id: memberRec.brief_spill_id } : {}),
          brief_seq: memberRec.brief_seq,
          gem_id: effectiveGemId,
          workspace: workspaceMode,
          workspace_mode: workspaceMode,
          owned_paths: [...memberRec.owned_paths],
          ...(memberRec.worktree_path ? { worktree_path: memberRec.worktree_path } : {}),
          ...(memberRec.branch ? { branch: memberRec.branch } : {}),
          ...(memberRec.base_commit ? { base_commit: memberRec.base_commit } : {}),
          nonce,
          coordinator_tab_id: Number.isInteger(bundle.roster.coordinator_tab_id) ? bundle.roster.coordinator_tab_id : null,
          coordinator_route: bundle.roster.coordinator_route || null,
          ...(effectiveWindowId !== null ? { window_id: effectiveWindowId } : {}),
          ...(effectiveAccountScope ? { account_scope: effectiveAccountScope } : {}),
          ...(callerInst ? { browser_instance: callerInst } : {}),
          ts: now
        };
        spawnEvents.push(spawnEv);
        spawnedMembers.push(buildMemberPublicView(memberRec,{compact:args.details!==true,include_brief:args.include_brief===true}));
        if(args.include_brief===true)spawnedMembers.at(-1).brief=briefText;
      }

      await saveLeasesUnlocked(bundle);
      await saveRosterUnlocked(bundle);
      counts = computeMemberCounts(bundle.roster);

      if (rawTasks) {
        return {
          ok: true,
          swarm_id: swarmId,
          sharded: true,
          spawned: spawnedMembers,
          head_seq: bundle.roster.head_seq
        };
      }
      return {
        ok: true,
        swarm_id: swarmId,
        member: spawnedMembers[0],
        brief_seq: spawnedMembers[0].brief_seq,
        head_seq: bundle.roster.head_seq
      };
    });

    if (res.ok) {
      for (const pe of postEvents) {
        await dispatchWakes(swarmId, pe.post, pe.wakeTargets, spawnEvents[0]?.browser_instance || null);
      }
      for (const sev of spawnEvents) {
        emitHostEvent(sev);
        if (sev.browser_instance) {
          emitHostEvent({
            event: 'swarm_board_event',
            swarm_id: swarmId,
            kind: 'spawn',
            status: 'active',
            seq: sev.brief_seq || res.head_seq,
            from: 'coordinator',
            member: sev.name,
            counts,
            ...(Number.isInteger(sev.coordinator_tab_id) ? { tab_id: sev.coordinator_tab_id } : {}),
            browser_instance: sev.browser_instance,
            ts: Date.now()
          });
        }
      }
    }
    return res;
  }

  async function status(args = {}, caller) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'status 需要有效的 swarm_id' };
    }
    return withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (caller && promoteRecoveryRoute(bundle.roster, caller)) await saveRosterUnlocked(bundle);
      const members = Object.values(bundle.roster.members || {}).map(m=>buildMemberPublicView(m,{compact:args.details!==true}));
      if(args.include_brief===true){
        for(const m of members)if(m.brief_seq)m.brief=await readControlBrief(bundle.roster.members[m.name]);
      }
      if(args.details!==true){
        const receipt={ok:true,swarm_id:swarmId,status:bundle.roster.status,head_seq:bundle.roster.head_seq,
          members,counts:computeMemberCounts(bundle.roster)};
        if (args.include_brief !== true && members.length <= 6) {
          for (const limit of [16, 8, 4, 1]) {
            if (Buffer.byteLength(JSON.stringify(receipt)) <= 1200) break;
            for (const m of members) {
              if (m.brief_preview) m.brief_preview = safeSlice(m.brief_preview, limit);
              if (m.stop_reason) m.stop_reason = safeSlice(m.stop_reason, limit);
            }
          }
        }
        return receipt;
      }
      const workers = members.filter(m => m.name !== 'coordinator');
      const counts = computeMemberCounts(bundle.roster);
      return {
        ok: true,
        swarm_id: swarmId,
        title: bundle.roster.title,
        status: bundle.roster.status,
        project_root: bundle.roster.project_root || null,
        gem_id: bundle.roster.gem_id || null,
        head_seq: bundle.roster.head_seq || 0,
        latest_seq: bundle.roster.head_seq || 0,
        post_count: bundle.posts.length,
        active_workers: workers.filter(m => m.state === 'working' || m.state === 'spawning').length,
        waiting_workers: workers.filter(m => m.state === 'waiting').length,
        stopped_workers: workers.filter(m => m.state === 'stopped').length,
        counts,
        members_summary: counts,
        stall: buildStallInfo(bundle),
        members,
        leases: (bundle.leases.entries || []).map(e => ({ owner: e.owner, pattern: e.pattern, claimed_at: e.claimed_at })),
        created_at: bundle.roster.created_at,
        updated_at: bundle.roster.updated_at,
        closed_at: bundle.roster.closed_at || null
      };
    });
  }

  async function post(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'post 需要有效的 swarm_id' };
    }
    const from = args.from || args.worker_name || args.sender || 'coordinator';
    const meta = {
      browser_instance: normalizeBrowserInstance(args.browser_instance || args._browser_instance),
      chat_tab_id: Number.isInteger(args.chat_tab_id) ? args.chat_tab_id : (Number.isInteger(args.tab_id) ? args.tab_id : null),
      chat_route: typeof (args.chat_route || args.route) === 'string' ? String(args.chat_route || args.route).trim() : null,
      run_id: typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : null
    };

    let boardInst = null;
    let swarmStatus = 'active';
    let coordinatorTabId;
    const res = await withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (bundle.roster.status !== 'active') {
        return { ok: false, code: 'swarm_closed', error: `蜂群 ${swarmId} 已结束 (${bundle.roster.status})` };
      }
      boardInst = bundle.roster.browser_instance || meta.browser_instance || null;
      swarmStatus = bundle.roster.status;
      coordinatorTabId = bundle.roster.coordinator_tab_id;
      if (String(from).replace(/^@/, '').toLowerCase() === 'coordinator') promoteRecoveryRoute(bundle.roster, args);
      return appendPostAndCollectWakesUnlocked(bundle, {
        from,
        text: args.text,
        mentions: args.mentions,
        kind: args.kind,
        refs: args.refs,
        files: args.files,
        bypassCooldown: args._bypass_cooldown === true,
        meta
      });
    });

    if (res.ok) {
      await dispatchWakes(swarmId, res.post, res.wakeTargets, boardInst);
      if (boardInst) {
        const evKind = res.is_done_post
          ? 'done'
          : (res.post.kind === 'blocker' ? 'blocked' : 'post');
        emitHostEvent({
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: evKind,
          coordinator_tab_id: coordinatorTabId,
          post_kind: res.post.kind,
          status: swarmStatus,
          seq: res.post.seq,
          from: res.post.from,
          member: res.post.from,
          post: res.post,
          counts: res.counts,
          members_summary: res.counts,
          ...(meta.chat_tab_id !== null ? { tab_id: meta.chat_tab_id } : {}),
          browser_instance: boardInst,
          ts: Date.now()
        });
      }
      return {
        ok: true,
        swarm_id: swarmId,
        post: res.post,
        seq: res.post.seq,
        spilled: Boolean(res.post.spilled),
        ...(res.post.spill_id ? { spill_id: res.post.spill_id } : {}),
        head_seq: res.head_seq,
        latest_seq: res.latest_seq,
        counts: res.counts,
        woke_members: res.wakeTargets.map(t => t.name),
        ...(res.escalated_to_coordinator ? { escalated_to_coordinator: true } : {})
      };
    }
    return res;
  }

  async function read(args = {}, caller) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'read 需要有效的 swarm_id' };
    }
    return withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (caller && promoteRecoveryRoute(bundle.roster, caller)) await saveRosterUnlocked(bundle);
      const headSeq = bundle.roster.head_seq || 0;
      const limit = clampInt(args.limit, 20, 1, 50);

      let posts;
      let hasMore = false;
      if (Array.isArray(args.seqs) && args.seqs.length > 0) {
        const wanted = new Set(args.seqs.map(Number).filter(n => Number.isInteger(n) && n >= 1));
        posts = bundle.posts.filter(p => wanted.has(p.seq));
      } else if (args.since !== undefined && args.since !== null && Number.isInteger(Number(args.since)) && Number(args.since) >= 0) {
        const since = Number(args.since);
        const matched = bundle.posts.filter(p => p.seq > since);
        hasMore = matched.length > limit;
        posts = matched.slice(0, limit);
      } else {
        const total = bundle.posts.length;
        hasMore = total > limit;
        posts = total > limit ? bundle.posts.slice(total - limit) : [...bundle.posts];
      }

      // Optionally update reader's last_seq_seen
      const readerName = typeof (args.worker_name || args.from) === 'string' ? String(args.worker_name || args.from).trim().toLowerCase() : '';
      if (readerName && bundle.roster.members?.[readerName] && posts.length > 0) {
        const maxSeen = posts[posts.length - 1].seq;
        if (maxSeen > (bundle.roster.members[readerName].last_seq_seen || 0)) {
          bundle.roster.members[readerName].last_seq_seen = maxSeen;
          await saveRosterUnlocked(bundle);
        }
      }

      return {
        ok: true,
        swarm_id: swarmId,
        head_seq: headSeq,
        latest_seq: headSeq,
        posts,
        has_more: hasMore
      };
    });
  }

  async function wait(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'wait 需要有效的 swarm_id' };
    }
    const memberName = String(args.worker_name || args.agent_id || args.from || args.name || 'coordinator').trim().toLowerCase();
    if (!isValidMemberIdentifier(memberName)) {
      return { ok: false, code: 'invalid_worker_name', error: `无效的等待成员名称：${memberName}` };
    }
    const mentionsOnly = args.mentions_only !== false;
    const browserInst = normalizeBrowserInstance(args.browser_instance || args._browser_instance);
    const chatTabId = Number.isInteger(args.chat_tab_id) ? args.chat_tab_id : (Number.isInteger(args.tab_id) ? args.tab_id : null);
    const chatRoute = typeof (args.chat_route || args.route) === 'string' && String(args.chat_route || args.route).trim()
      ? String(args.chat_route || args.route).trim().slice(0, 240)
      : null;
    const runId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim().slice(0, 80) : null;

    let cancelPrevWatchId = null;
    const outcome = await withMemberAdmission(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (bundle.roster.status !== 'active') {
        return { ok: false, code: 'swarm_closed', error: `蜂群 ${swarmId} 已结束 (${bundle.roster.status})` };
      }
      const member = bundle.roster.members?.[memberName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${memberName}` };
      }
      if (member.state === 'killed') {
        return { ok: false, code: 'member_killed', error: `成员 @${memberName} 已被销毁` };
      }

      if (member.state === 'stopped') {
        if (member.soft_stopped) return { ok: false, code: 'member_stopped' };
        if (memberName !== 'coordinator') {
          const admission = await checkAdmission(bundle.roster, args, 1);
          if (admission) return admission;
        }
      }
      const now = Date.now();
      const headSeq = bundle.roster.head_seq || 0;
      const since = (args.since !== undefined && args.since !== null && Number.isInteger(Number(args.since)) && Number(args.since) >= 0)
        ? Number(args.since)
        : (Number.isInteger(member.last_seq_seen) ? member.last_seq_seen : headSeq);

      // Update member routing fields if supplied
      if (memberName === 'coordinator') promoteRecoveryRoute(bundle.roster, args);
      if (browserInst) member.browser_instance = browserInst;
      if (chatTabId !== null) member.tab_id = chatTabId;
      if (chatRoute) member.chat_route = chatRoute;
      if (runId && !member.soft_stopped) member.run_id = runId;
      member.last_heartbeat_at = now;

      // Check if matching unread messages ALREADY exist (zero race condition!)
      const unreadAfterSince = bundle.posts.filter(p => p.seq > since);
      const triggerPost = unreadAfterSince.find(p => {
        if (p.from === memberName) return false;
        if (!mentionsOnly) return true;
        return Array.isArray(p.mentions) && (p.mentions.includes(memberName) || p.mentions.includes('all'));
      });

      if (triggerPost) {
        cancelPrevWatchId = member.waiting_watch_id || null;
        member.state = 'working';
        member.waiting_watch_id = null;
        member.waiting_since_seq = null;
        member.last_seq_seen = headSeq;
        member.updated_at = now;
        await saveRosterUnlocked(bundle);
        return {
          ok: true,
          phase: 'completed',
          woke: true,
          immediate: true,
          swarm_id: swarmId,
          agent_id: memberName,
          worker_name: memberName,
          since,
          since_seq: since,
          head_seq: headSeq,
          latest_seq: headSeq,
          trigger_seq: triggerPost.seq,
          from: triggerPost.from,
          posts: unreadAfterSince
        };
      }

      // Park in zero-polling waiting state backed by watch-engine `swarm_board`
      cancelPrevWatchId = member.waiting_watch_id || null;
      const effectiveInst = member.browser_instance || bundle.roster.browser_instance || null;
      const effectiveTabId = Number.isInteger(member.tab_id) ? member.tab_id : null;
      const effectiveRoute = member.chat_route || null;
      const effectiveRunId = member.run_id || null;

      let watchInfo = null;
      if (watchEngine && typeof watchEngine.start === 'function') {
        watchInfo = await watchEngine.start({
          kind: 'swarm_board',
          swarm_id: swarmId,
          agent_id: memberName,
          worker_name: memberName,
          since,
          mentions_only: mentionsOnly,
          inline_wait_ms: 0,
          ...(args.max_wait_ms != null ? { max_wait_ms: args.max_wait_ms } : {}),
          ...(effectiveRunId ? { run_id: effectiveRunId } : {}),
          ...(effectiveRoute ? { chat_route: effectiveRoute } : {}),
          ...(effectiveTabId !== null ? { chat_tab_id: effectiveTabId } : {}),
          ...(effectiveInst ? { browser_instance: effectiveInst } : {}),
          ...(args.request_id ? { request_id: args.request_id } : {})
        });
      }

      member.state = 'waiting';
      member.waiting_since_seq = since;
      member.waiting_mentions_only = mentionsOnly;
      member.waiting_watch_id = watchInfo?.watch_id || null;
      member.updated_at = now;
      await saveRosterUnlocked(bundle);

      return {
        ok: true,
        phase: 'waiting_external',
        status: watchInfo?.status || 'running',
        watch_id: watchInfo?.watch_id || null,
        kind: 'swarm_board',
        seq: watchInfo?.seq ?? 0,
        deadline_at: watchInfo?.deadline_at || null,
        summary: `等待蜂群 ${swarmId} 消息（${mentionsOnly ? '@' + memberName : '全部'}，since #${since}）`,
        swarm_id: swarmId,
        agent_id: memberName,
        worker_name: memberName,
        since,
        since_seq: since,
        mentions_only: mentionsOnly,
        head_seq: headSeq,
        latest_seq: headSeq
      };
    });

    if (cancelPrevWatchId && watchEngine && typeof watchEngine.cancel === 'function') {
      void watchEngine.cancel({ watch_id: cancelPrevWatchId }).catch(() => {});
    }
    return outcome;
  }

  async function postAndWait(args = {}) {
    const postRes = await post(args);
    if (!postRes.ok) return postRes;
    const waitSince = (args.since !== undefined && args.since !== null && Number.isInteger(Number(args.since)) && Number(args.since) >= 0)
      ? Number(args.since)
      : postRes.seq;
    const waitRes = await wait({ ...args, since: waitSince });
    return {
      ...waitRes,
      posted: postRes.post,
      post_seq: postRes.seq,
      woke_members: postRes.woke_members,
      ...(postRes.escalated_to_coordinator ? { escalated_to_coordinator: true } : {})
    };
  }

  async function claimFiles(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'claim_files 需要有效的 swarm_id' };
    }
    const workerName = String(args.worker_name || args.from || args.name || '').trim().toLowerCase();
    if (!isValidMemberIdentifier(workerName)) {
      return { ok: false, code: 'invalid_worker_name', error: `无效的成员名称：${workerName}` };
    }
    const rawPaths = Array.isArray(args.owned_paths)
      ? args.owned_paths
      : (Array.isArray(args.paths) ? args.paths : []);
    if (!rawPaths.length) {
      return { ok: false, code: 'missing_owned_paths', error: 'claim_files 需要提供非空的 owned_paths 列表' };
    }

    return withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (bundle.roster.status !== 'active') {
        return { ok: false, code: 'swarm_closed', error: `蜂群 ${swarmId} 已结束 (${bundle.roster.status})` };
      }
      const member = bundle.roster.members?.[workerName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${workerName}` };
      }
      if (member.state === 'killed') {
        return { ok: false, code: 'member_killed', error: `成员 @${workerName} 已被销毁` };
      }
      if (member.workspace_mode === 'inherit') {
        return {
          ok: false,
          code: 'swarm_readonly_inherit',
          swarm_id: swarmId,
          worker_name: workerName,
          workspace_mode: 'inherit',
          error: `成员 @${workerName} 为只读 workspace=inherit，禁止申请写入文件租约`
        };
      }
      const check = checkLeaseConflictsUnlocked(bundle, workerName, rawPaths);
      if (!check.ok) {
        return { ...check, swarm_id: swarmId, worker_name: workerName };
      }
      const owned = mergeLeasesForWorkerUnlocked(bundle, workerName, check.normalized);
      await saveLeasesUnlocked(bundle);
      await saveRosterUnlocked(bundle);
      if (bundle.roster.browser_instance) {
        emitHostEvent({
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: 'claim_files',
          seq: bundle.roster.head_seq || 0,
          from: workerName,
          member: workerName,
          browser_instance: bundle.roster.browser_instance,
          ts: Date.now()
        });
      }
      return {
        ok: true,
        swarm_id: swarmId,
        worker_name: workerName,
        owned_paths: owned,
        leases: bundle.leases.entries.map(e => ({ owner: e.owner, pattern: e.pattern }))
      };
    });
  }

  async function checkWriteAccess({
    swarm_id: rawSwarmId,
    worker_name: rawWorker,
    paths = [],
    workspace_mode: fallbackMode = null,
    project_root: callerProjectRoot = null,
    tool = null
  } = {}) {
    const swarmId = validateSwarmId(rawSwarmId);
    const workerName = typeof rawWorker === 'string' ? rawWorker.trim().toLowerCase() : '';
    const candidatePaths = Array.isArray(paths)
      ? paths.filter(p => typeof p === 'string' && p.trim())
      : (typeof paths === 'string' && paths.trim() ? [paths.trim()] : []);

    // Fast path if caller is explicitly inherit and swarm isn't loaded yet
    let bundle = null;
    if (swarmId) {
      bundle = await withSwarmLock(swarmId, () => loadSwarmUnlocked(swarmId));
    }
    const member = bundle?.roster?.members?.[workerName] || null;
    const effectiveMode = member?.workspace_mode || (typeof fallbackMode === 'string' ? fallbackMode.trim().toLowerCase() : null);

    if (effectiveMode === 'inherit') {
      return {
        allowed: false,
        code: 'swarm_readonly_inherit',
        swarm_id: swarmId || null,
        worker_name: workerName || null,
        workspace_mode: 'inherit',
        path: candidatePaths[0] || null,
        ...(tool ? { tool } : {}),
        error: `蜂群只读隔离：@${workerName || 'worker'} 处于 workspace=inherit 模式，禁止写入操作${tool ? ` (${tool})` : ''}`
      };
    }

    if (member && member.state === 'killed') {
      return {
        allowed: false,
        code: 'member_killed',
        swarm_id: swarmId,
        worker_name: workerName,
        workspace_mode: effectiveMode,
        error: `蜂群成员 @${workerName} 已被销毁，禁止继续写入`
      };
    }

    const projectRoot = bundle?.roster?.project_root || callerProjectRoot || null;

    if (effectiveMode === 'lease') {
      const ownPatterns = Array.isArray(member?.owned_paths) ? member.owned_paths : [];
      const allLeases = Array.isArray(bundle?.leases?.entries) ? bundle.leases.entries : [];
      const activeMembers = bundle?.roster?.members || {};

      if (candidatePaths.length === 0) {
        // Unscoped mutating command (e.g. generic write without identifiable path) in lease mode:
        // allow only if worker holds at least one lease and no direct path violation was detected.
        if (ownPatterns.length === 0) {
          return {
            allowed: false,
            code: 'lease_conflict',
            owner: 'unclaimed',
            path: '',
            owned_paths: [],
            swarm_id: swarmId || null,
            worker_name: workerName || null,
            workspace_mode: 'lease',
            error: `@${workerName} 尚未声明任何 owned_paths 租约，禁止写入；请先调用 office.swarm(action="claim_files")`
          };
        }
        return { allowed: true, workspace_mode: 'lease', owned_paths: ownPatterns };
      }

      for (const rawPath of candidatePaths) {
        const norm = normalizeLeasePath(rawPath, projectRoot);
        if (!norm) continue;
        // 1. Check if another active member owns this path -> explicit lease_conflict with @owner!
        for (const entry of allLeases) {
          if (!entry.owner || entry.owner === workerName) continue;
          const ownerRec = activeMembers[entry.owner];
          if (ownerRec && ownerRec.state === 'killed') continue;
          if (pathMatchesLeasePattern(norm, entry.pattern, projectRoot)) {
            return {
              allowed: false,
              code: 'lease_conflict',
              owner: '@' + entry.owner,
              path: norm,
              original_path: rawPath,
              conflicting_lease: entry.pattern,
              owned_paths: ownPatterns,
              swarm_id: swarmId || null,
              worker_name: workerName || null,
              workspace_mode: 'lease',
              error: `路径租约冲突：${norm} 已被 @${entry.owner} 独占租约 (${entry.pattern})，拒绝越界写入`
            };
          }
        }
        // 2. Check if path falls within THIS worker's owned_paths
        const covered = ownPatterns.some(pat => pathMatchesLeasePattern(norm, pat, projectRoot));
        if (!covered) {
          return {
            allowed: false,
            code: 'lease_conflict',
            owner: 'unclaimed',
            path: norm,
            original_path: rawPath,
            owned_paths: ownPatterns,
            swarm_id: swarmId || null,
            worker_name: workerName || null,
            workspace_mode: 'lease',
            error: `路径租约越界：${norm} 不在 @${workerName} 的 owned_paths (${ownPatterns.join(', ') || '空'}) 范围内，请先 claim_files 或转交负责成员`
          };
        }
      }
      return { allowed: true, workspace_mode: 'lease', owned_paths: ownPatterns };
    }

    if (effectiveMode === 'worktree') {
      if (member?.worktree_path && candidatePaths.length > 0) {
        const wtBase = resolve(member.worktree_path);
        const normWt = process.platform === 'win32' ? wtBase.toLowerCase() : wtBase;
        for (const rawPath of candidatePaths) {
          if (isAbsolute(rawPath)) {
            const absTarget = resolve(rawPath);
            const normTarget = process.platform === 'win32' ? absTarget.toLowerCase() : absTarget;
            const rel = relative(normWt, normTarget);
            if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) {
              return {
                allowed: false,
                code: 'lease_conflict',
                owner: 'outside_worktree',
                path: rawPath,
                swarm_id: swarmId || null,
                worker_name: workerName || null,
                workspace_mode: 'worktree',
                error: `Worktree 隔离越界：${rawPath} 位于 @${workerName} 独立工作树之外`
              };
            }
          }
        }
      }
      return { allowed: true, workspace_mode: 'worktree' };
    }

    // Coordinator or non-worker member: still guard against clobbering an active worker's exclusive lease
    if (bundle && workerName === 'coordinator' && candidatePaths.length > 0) {
      const allLeases = Array.isArray(bundle.leases?.entries) ? bundle.leases.entries : [];
      const activeMembers = bundle.roster?.members || {};
      for (const rawPath of candidatePaths) {
        const norm = normalizeLeasePath(rawPath, projectRoot);
        if (!norm) continue;
        for (const entry of allLeases) {
          if (!entry.owner || entry.owner === 'coordinator') continue;
          const ownerRec = activeMembers[entry.owner];
          if (!ownerRec || ownerRec.state === 'killed' || ownerRec.state === 'stopped') continue;
          if (pathMatchesLeasePattern(norm, entry.pattern, projectRoot)) {
            return {
              allowed: false,
              code: 'lease_conflict',
              owner: '@' + entry.owner,
              path: norm,
              original_path: rawPath,
              conflicting_lease: entry.pattern,
              swarm_id: swarmId,
              worker_name: workerName,
              workspace_mode: 'coordinator',
              error: `路径租约冲突：${norm} 正由活跃成员 @${entry.owner} 独占修改，请先等待其完工或 kill 释放租约`
            };
          }
        }
      }
    }

    return { allowed: true, workspace_mode: effectiveMode || null };
  }

  async function merge(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'merge 需要有效的 swarm_id' };
    }
    const workerName = String(args.name || args.worker_name || '').trim().toLowerCase();
    if (!workerName) {
      return { ok: false, code: 'missing_worker_name', error: 'merge 需要指定要合并的成员 name' };
    }
    const rawStrat = typeof args.merge_strategy === 'string' ? args.merge_strategy.trim().toLowerCase() : 'no-ff';
    const mergeStrategy = VALID_MERGE_STRATEGIES.has(rawStrat) ? rawStrat : 'no-ff';
    const autoCommit = args.auto_commit !== false;

    let boardInst = null;
    let mergeEvent = null;

    const outcome = await withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      boardInst = bundle.roster.browser_instance || normalizeBrowserInstance(args.browser_instance);
      const member = bundle.roster.members?.[workerName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${workerName}` };
      }
      if (member.workspace_mode === 'inherit') {
        return {
          ok: true,
          swarm_id: swarmId,
          worker_name: workerName,
          workspace_mode: 'inherit',
          merged: false,
          noop: true,
          message: `成员 @${workerName} 为只读 inherit 模式，无独立工作分支需要合并。`
        };
      }
      if (member.workspace_mode === 'lease') {
        return {
          ok: true,
          swarm_id: swarmId,
          worker_name: workerName,
          workspace_mode: 'lease',
          merged: false,
          direct_in_workspace: true,
          owned_paths: [...(member.owned_paths || [])],
          message: `成员 @${workerName} 使用路径租约 (lease) 模式直接修改主工作区，无需分支合并；请核验其改动文件并运行测试。`
        };
      }

      const branch = member.branch || `swarm/${swarmId}/${workerName}`;
      const worktreePath = member.worktree_path || null;
      const baseRoot = member.git_repo_root || bundle.roster.git_repo_root || bundle.roster.project_root ||
        (typeof args.project_root === 'string' && args.project_root.trim() ? resolve(args.project_root.trim()) : null);
      if (!baseRoot) {
        return {
          ok: false,
          code: 'missing_project_root',
          swarm_id: swarmId,
          worker_name: workerName,
          branch,
          worktree_path: worktreePath,
          error: '缺少主仓库路径，无法执行 worktree 合并'
        };
      }
      const gitInfo = await resolveGitRepoInfo(baseRoot);
      if (!gitInfo.ok) {
        return { ...gitInfo, swarm_id: swarmId, worker_name: workerName, branch, worktree_path: worktreePath };
      }
      const { repoRoot, commonDir } = gitInfo;

      try {
        return await withGitRepoLock(commonDir, async () => {
          // Guard against already in-progress merge in main working tree
          const existingMergeHead = await runGit(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeoutMs: 5_000 });
          if (existingMergeHead.ok) {
            return {
              ok: false,
              code: 'repo_merge_in_progress',
              swarm_id: swarmId,
              worker_name: workerName,
              branch,
              worktree_path: worktreePath,
              error: '主工作树当前存在未完成的 Git 合并（MERGE_HEAD），请先处理后再执行蜂群合并'
            };
          }

          const authorFlags = await getGitAuthorFlags(repoRoot);
          let autoCommitted = false;

          // If worker left uncommitted changes inside its worktree, commit them onto its isolated branch first
          if (autoCommit && worktreePath) {
            const wtStat = await stat(worktreePath).catch(() => null);
            if (wtStat?.isDirectory()) {
              const wtStatus = await runGit(worktreePath, ['status', '--porcelain'], { timeoutMs: 15_000 });
              if (wtStatus.ok && wtStatus.stdout.trim()) {
                const addRes = await runGit(worktreePath, ['add', '-A'], { timeoutMs: 20_000 });
                if (!addRes.ok) {
                  return {
                    ok: false,
                    code: 'worktree_autocommit_failed',
                    swarm_id: swarmId,
                    worker_name: workerName,
                    branch,
                    worktree_path: worktreePath,
                    error: `自动暂存 worktree 改动失败：${addRes.error}`
                  };
                }
                const commitRes = await runGit(
                  worktreePath,
                  [...authorFlags, 'commit', '-m', `swarm(${swarmId}/${workerName}): auto-commit worktree changes`],
                  { timeoutMs: 20_000 }
                );
                if (!commitRes.ok) {
                  return {
                    ok: false,
                    code: 'worktree_autocommit_failed',
                    swarm_id: swarmId,
                    worker_name: workerName,
                    branch,
                    worktree_path: worktreePath,
                    error: `自动提交 worktree 改动失败：${commitRes.error}`
                  };
                }
                autoCommitted = true;
              }
            }
          }

          const verifyBranch = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], { timeoutMs: 10_000 });
          if (!verifyBranch.ok) {
            return {
              ok: false,
              code: 'branch_not_found',
              swarm_id: swarmId,
              worker_name: workerName,
              branch,
              worktree_path: worktreePath,
              error: `未找到成员分支 ${branch}`
            };
          }

          const preHeadRes = await runGit(repoRoot, ['rev-parse', 'HEAD'], { timeoutMs: 10_000 });
          const preMergeHead = preHeadRes.ok ? preHeadRes.stdout.trim().split(/\r?\n/)[0].trim() : gitInfo.headCommit;

          const aheadRes = await runGit(repoRoot, ['rev-list', '--count', `HEAD..${branch}`], { timeoutMs: 10_000 });
          const commitsAhead = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) : 1;
          if (Number.isInteger(commitsAhead) && commitsAhead === 0) {
            return {
              ok: true,
              swarm_id: swarmId,
              worker_name: workerName,
              workspace_mode: 'worktree',
              merge_strategy: mergeStrategy,
              merged: false,
              already_up_to_date: true,
              merge_commit: preMergeHead,
              branch,
              worktree_path: worktreePath,
              base_commit: member.base_commit || null,
              changed_files: [],
              file_changes: [],
              diff_stat: '',
              message: `分支 ${branch} 无新增提交，主仓已包含全部改动。`
            };
          }

          const abortMergeCleanly = async () => {
            const hasMh = await runGit(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeoutMs: 5_000 });
            if (hasMh.ok) {
              const ab = await runGit(repoRoot, ['merge', '--abort'], { timeoutMs: 15_000 });
              if (!ab.ok) {
                await runGit(repoRoot, ['reset', '--merge'], { timeoutMs: 15_000 });
              }
            } else {
              const conflicted = await extractConflictFiles(repoRoot);
              if (conflicted.length > 0) {
                await runGit(repoRoot, ['reset', '--merge'], { timeoutMs: 15_000 });
              }
            }
          };

          const buildConflictPayload = (conflictFiles, extra = {}) => ({
            ok: false,
            code: 'merge_conflict',
            swarm_id: swarmId,
            worker_name: workerName,
            workspace_mode: 'worktree',
            merge_strategy: mergeStrategy,
            conflict_files: conflictFiles,
            branch,
            worktree_path: worktreePath,
            base_commit: member.base_commit || null,
            ...extra,
            error: `合并冲突 (${conflictFiles.length} 个文件: ${conflictFiles.join(', ') || '未知'})；已自动执行 git merge --abort 100% 复原主工作树，请由 @coordinator 协调解决`
          });

          const preflightNoFfMerge = async () => {
            const pf = await runGit(repoRoot, ['merge', '--no-commit', '--no-ff', branch], { timeoutMs: 30_000 });
            if (pf.ok) return { ok: true, output: `${pf.stdout}\n${pf.stderr}` };
            const combinedOut = `${pf.stdout}\n${pf.stderr}`;
            const conflictFiles = await extractConflictFiles(repoRoot, combinedOut);
            const hasMh = await runGit(repoRoot, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeoutMs: 5_000 });
            const looksConflict = conflictFiles.length > 0 || hasMh.ok || /\bCONFLICT\b|Automatic merge failed/i.test(combinedOut);
            await abortMergeCleanly();
            if (looksConflict) {
              return { ok: false, conflict: true, conflictFiles, output: combinedOut };
            }
            return {
              ok: false,
              conflict: false,
              code: /local changes|untracked working tree files|would be overwritten/i.test(combinedOut)
                ? 'dirty_working_tree'
                : 'merge_preflight_failed',
              error: (pf.error || combinedOut || 'git merge 预检失败').trim()
            };
          };

          if (mergeStrategy === 'no-ff') {
            const pf = await preflightNoFfMerge();
            if (!pf.ok) {
              if (pf.conflict) return buildConflictPayload(pf.conflictFiles);
              return {
                ok: false,
                code: pf.code,
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: pf.error
              };
            }
            const commitMsg = `Merge branch '${branch}' (swarm ${swarmId}/${workerName})`;
            const cm = await runGit(repoRoot, [...authorFlags, 'commit', '--no-edit', '-m', commitMsg], { timeoutMs: 20_000 });
            if (!cm.ok) {
              await abortMergeCleanly();
              return {
                ok: false,
                code: 'merge_commit_failed',
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: `合并提交失败并已回滚：${cm.error}`
              };
            }
          } else if (mergeStrategy === 'ff-only') {
            const ancRes = await runGit(repoRoot, ['merge-base', '--is-ancestor', 'HEAD', branch], { timeoutMs: 10_000 });
            if (!ancRes.ok) {
              // Run lossless preflight to distinguish real content conflicts vs pure divergence
              const pf = await preflightNoFfMerge();
              if (pf.ok) {
                await abortMergeCleanly();
                return {
                  ok: false,
                  code: 'ff_only_diverged',
                  swarm_id: swarmId,
                  worker_name: workerName,
                  workspace_mode: 'worktree',
                  merge_strategy: mergeStrategy,
                  conflict_files: [],
                  branch,
                  worktree_path: worktreePath,
                  base_commit: member.base_commit || null,
                  error: `主仓 HEAD 已偏离 ${branch}，无法执行 ff-only 合并（无文件冲突，请改用 no-ff 或 squash）`
                };
              }
              if (pf.conflict) return buildConflictPayload(pf.conflictFiles, { reason: 'not_fast_forward' });
              return {
                ok: false,
                code: pf.code,
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: pf.error
              };
            }
            const ffRes = await runGit(repoRoot, ['merge', '--ff-only', branch], { timeoutMs: 30_000 });
            if (!ffRes.ok) {
              await abortMergeCleanly();
              return {
                ok: false,
                code: 'ff_only_failed',
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: `ff-only 合并失败：${ffRes.error}`
              };
            }
          } else if (mergeStrategy === 'squash') {
            // Preflight with --no-commit --no-ff first so conflicts cleanly abort via git merge --abort
            const pf = await preflightNoFfMerge();
            if (!pf.ok) {
              if (pf.conflict) return buildConflictPayload(pf.conflictFiles);
              return {
                ok: false,
                code: pf.code,
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: pf.error
              };
            }
            await abortMergeCleanly();
            const sqRes = await runGit(repoRoot, ['merge', '--squash', branch], { timeoutMs: 30_000 });
            if (!sqRes.ok) {
              const conflictFiles = await extractConflictFiles(repoRoot, `${sqRes.stdout}\n${sqRes.stderr}`);
              await runGit(repoRoot, ['reset', '--merge'], { timeoutMs: 15_000 });
              return buildConflictPayload(conflictFiles);
            }
            const commitMsg = `Squash merge branch '${branch}' (swarm ${swarmId}/${workerName})`;
            const cm = await runGit(repoRoot, [...authorFlags, 'commit', '-m', commitMsg], { timeoutMs: 20_000 });
            if (!cm.ok) {
              await runGit(repoRoot, ['reset', '--merge'], { timeoutMs: 15_000 });
              return {
                ok: false,
                code: 'merge_commit_failed',
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: `squash 提交失败并已回滚：${cm.error}`
              };
            }
          } else if (mergeStrategy === 'patch') {
            const mbRes = await runGit(repoRoot, ['merge-base', 'HEAD', branch], { timeoutMs: 10_000 });
            const patchBase = (mbRes.ok && mbRes.stdout.trim())
              ? mbRes.stdout.trim().split(/\r?\n/)[0].trim()
              : (member.base_commit || preMergeHead);
            const diffRes = await runGit(repoRoot, ['diff', '--binary', `${patchBase}..${branch}`], { timeoutMs: 30_000 });
            if (!diffRes.ok) {
              return {
                ok: false,
                code: 'patch_generate_failed',
                swarm_id: swarmId,
                worker_name: workerName,
                branch,
                worktree_path: worktreePath,
                error: `生成补丁失败：${diffRes.error}`
              };
            }
            if (!diffRes.stdout) {
              return {
                ok: true,
                swarm_id: swarmId,
                worker_name: workerName,
                workspace_mode: 'worktree',
                merge_strategy: mergeStrategy,
                merged: false,
                already_up_to_date: true,
                merge_commit: preMergeHead,
                branch,
                worktree_path: worktreePath,
                changed_files: [],
                file_changes: [],
                diff_stat: ''
              };
            }
            const patchFile = join(swarmDir(swarmId), `merge-${workerName}-${randomUUID().slice(0, 8)}.patch`);
            await writeAtomicUtf8(patchFile, diffRes.stdout, { fsync: false });
            try {
              const chkRes = await runGit(repoRoot, ['apply', '--check', patchFile], { timeoutMs: 20_000 });
              if (!chkRes.ok) {
                let conflictFiles = await extractConflictFiles(repoRoot, `${chkRes.stdout}\n${chkRes.stderr}`);
                if (conflictFiles.length === 0) {
                  const pf = await preflightNoFfMerge();
                  if (pf.ok) await abortMergeCleanly();
                  else if (pf.conflict) conflictFiles = pf.conflictFiles;
                }
                return buildConflictPayload(conflictFiles);
              }
              const applyRes = await runGit(repoRoot, ['apply', '--index', patchFile], { timeoutMs: 20_000 });
              if (!applyRes.ok) {
                await runGit(repoRoot, ['reset', '--merge'], { timeoutMs: 15_000 });
                const conflictFiles = await extractConflictFiles(repoRoot, `${applyRes.stdout}\n${applyRes.stderr}`);
                return buildConflictPayload(conflictFiles);
              }
              const commitMsg = `Apply patch from branch '${branch}' (swarm ${swarmId}/${workerName})`;
              const cm = await runGit(repoRoot, [...authorFlags, 'commit', '-m', commitMsg], { timeoutMs: 20_000 });
              if (!cm.ok) {
                await runGit(repoRoot, ['reset', '--merge'], { timeoutMs: 15_000 });
                return {
                  ok: false,
                  code: 'merge_commit_failed',
                  swarm_id: swarmId,
                  worker_name: workerName,
                  branch,
                  worktree_path: worktreePath,
                  error: `patch 提交失败并已回滚：${cm.error}`
                };
              }
            } finally {
              await unlink(patchFile).catch(() => {});
            }
          }

          const postHeadRes = await runGit(repoRoot, ['rev-parse', 'HEAD'], { timeoutMs: 10_000 });
          const mergeCommit = postHeadRes.ok ? postHeadRes.stdout.trim().split(/\r?\n/)[0].trim() : preMergeHead;
          const summary = await getChangedFilesSummary(repoRoot, preMergeHead, mergeCommit);
          const now = Date.now();
          member.merged_at = now;
          member.merge_commit = mergeCommit;
          member.merge_strategy = mergeStrategy;
          member.updated_at = now;
          bundle.roster.last_activity_at = Math.max(Number(bundle.roster.last_activity_at || 0), now);
          await saveRosterUnlocked(bundle);
          const counts = computeMemberCounts(bundle.roster);
          mergeEvent = {
            event: 'swarm_board_event',
            swarm_id: swarmId,
            kind: 'merge',
            status: bundle.roster.status,
            seq: bundle.roster.head_seq || 0,
            from: 'coordinator',
            member: workerName,
            merge_commit: mergeCommit,
            changed_files: summary.changed_files,
            counts,
            members_summary: counts,
            ...(boardInst ? { browser_instance: boardInst } : {}),
            ts: now
          };

          return {
            ok: true,
            swarm_id: swarmId,
            worker_name: workerName,
            workspace_mode: 'worktree',
            merge_strategy: mergeStrategy,
            merged: true,
            merge_commit: mergeCommit,
            branch,
            worktree_path: worktreePath,
            base_commit: member.base_commit || null,
            ...(autoCommitted ? { auto_committed: true } : {}),
            changed_files: summary.changed_files,
            file_changes: summary.file_changes,
            diff_stat: summary.diff_stat
          };
        });
      } catch (err) {
        return {
          ok: false,
          code: err?.code || 'merge_failed',
          swarm_id: swarmId,
          worker_name: workerName,
          branch,
          worktree_path: worktreePath,
          error: String(err?.message || err)
        };
      }
    });

    if (outcome.ok && mergeEvent && boardInst) {
      emitHostEvent(mergeEvent);
    }
    return outcome;
  }

  async function kill(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'kill 需要有效的 swarm_id' };
    }
    const targetName = typeof (args.name ?? args.worker_name) === 'string'
      ? String(args.name ?? args.worker_name).trim().toLowerCase()
      : '';
    const killWholeSwarm = !targetName || targetName === 'all';
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 80) : 'killed';

    const watchesToCancel = [];
    const closeTabEvents = [];
    let killedNonce = null;
    let boardInst = null;

    const res = await withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      boardInst = bundle.roster.browser_instance || normalizeBrowserInstance(args.browser_instance);
      const now = Date.now();
      const killedNames = [];
      const worktreeCleanupQueue = [];

      const queueWorktreeCleanup = member => {
        if (!member || member.name === 'coordinator') return;
        if (member.workspace_mode !== 'worktree' && !member.worktree_path && !member.branch) return;
        if (member.worktree_cleaned_at && !killWholeSwarm) return;
        worktreeCleanupQueue.push(member);
      };

      const killMember = member => {
        if (!member) return;
        if (member.state === 'killed') {
          if (killWholeSwarm && !member.worktree_cleaned_at) queueWorktreeCleanup(member);
          return;
        }
        if (member.waiting_watch_id) watchesToCancel.push(member.waiting_watch_id);
        const tabId = Number.isInteger(member.tab_id) ? member.tab_id :
          (Number.isInteger(member.last_tab_id) ? member.last_tab_id : null);
        const memberInst = member.browser_instance || boardInst;
        if (tabId !== null && member.name !== 'coordinator') {
          closeTabEvents.push({
            event: 'swarm_close_tab',
            swarm_id: swarmId,
            name: member.name,
            worker_name: member.name,
            tab_id: tabId,
            nonce: Number.isInteger(member.tab_id) ? member.nonce : (member.last_tab_nonce || member.nonce),
            ...(member.chat_route ? { chat_route: member.chat_route } : {}),
            reason,
            ...(memberInst ? { browser_instance: memberInst } : {}),
            ts: now
          });
        }
        member.state = 'killed';
        member.killed_at = now;
        member.stop_reason = reason;
        member.waiting_watch_id = null;
        member.waiting_since_seq = null;
        if (tabId !== null) member.last_tab_id = tabId;
        member.tab_id = null;
        member.updated_at = now;
        member.previous_owned_paths = [...(member.owned_paths || [])];
        removeLeasesForWorkerUnlocked(bundle, member.name);
        killedNames.push(member.name);
        queueWorktreeCleanup(member);
      };

      if (killWholeSwarm) {
        for (const member of Object.values(bundle.roster.members || {})) {
          if (member.name === 'coordinator') {
            if (member.waiting_watch_id) {
              watchesToCancel.push(member.waiting_watch_id);
              member.waiting_watch_id = null;
            }
            member.state = 'stopped';
            member.updated_at = now;
            continue;
          }
          killMember(member);
        }
        bundle.leases.entries = [];
        bundle.roster.status = 'killed';
        bundle.roster.closed_at = now;
      } else {
        const member = bundle.roster.members?.[targetName];
        if (!member) {
          return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${targetName}` };
        }
        if (targetName === 'coordinator') {
          return { ok: false, code: 'cannot_kill_coordinator', error: '请省略 name 或传 name="all" 以关闭整个蜂群' };
        }
        killedNonce = member.nonce;
        killMember(member);
      }

      // Persist the cleanup intent before removing registered worktrees.
      if (worktreeCleanupQueue.length > 0) {
        bundle.roster.worktree_cleanup_tracked = true;
        for (const m of worktreeCleanupQueue) {
          m.pending_worktree_cleanup = { last_attempt_at: now };
        }
      }
      await saveLeasesUnlocked(bundle);
      await saveRosterUnlocked(bundle);
      const cleanup = await cleanupKilledWorktrees(bundle.roster, worktreeCleanupQueue, now, false);
      if (worktreeCleanupQueue.length) await saveRosterUnlocked(bundle);
      const counts = computeMemberCounts(bundle.roster);

      return {
        ok: true,
        swarm_id: swarmId,
        swarm_status: bundle.roster.status,
        killed: killedNames,
        ...cleanup,
        counts,
        close_tab_events: closeTabEvents
      };
    });

    if (res.ok) {
      if (watchEngine && typeof watchEngine.cancel === 'function') {
        await Promise.allSettled(watchesToCancel.map(wid => watchEngine.cancel({ watch_id: wid })));
      }
      for (const ev of closeTabEvents) {
        emitHostEvent(ev);
      }
      if (boardInst) {
        emitHostEvent({
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: 'kill',
          status: res.swarm_status,
          seq: 0,
          from: 'coordinator',
          member: killWholeSwarm ? 'all' : targetName,
          ...(killedNonce ? {nonce:killedNonce} : {}),
          counts: res.counts,
          members_summary: res.counts,
          browser_instance: boardInst,
          ts: Date.now()
        });
      }
    }
    return res;
  }

  async function registerTab(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'register_tab 需要有效的 swarm_id' };
    }
    const workerName = String(args.worker_name || args.name || '').trim().toLowerCase();
    if (!isValidMemberIdentifier(workerName)) {
      return { ok: false, code: 'invalid_worker_name', error: `无效的成员名称：${workerName}` };
    }
    const tabId = Number.isInteger(args.tab_id) ? args.tab_id : (Number.isInteger(args.chat_tab_id) ? args.chat_tab_id : null);
    const chatRoute = typeof (args.chat_route || args.route) === 'string' && String(args.chat_route || args.route).trim()
      ? String(args.chat_route || args.route).trim().slice(0, 240)
      : null;
    const runId = typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim().slice(0, 80) : null;
    const browserInst = normalizeBrowserInstance(args.browser_instance || args._browser_instance);
    const nonce = typeof args.nonce === 'string' ? args.nonce.trim() : '';

    return withMemberAdmission(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      const member = bundle.roster.members?.[workerName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${workerName}` };
      }
      if (bundle.roster.status !== 'active' || member.state === 'killed') {
        return { ok: false, code: member.state === 'killed' ? 'member_killed' : 'swarm_inactive', killed: true, teardown: true };
      }
      if (member.nonce && (nonce || member.respawn_count) && member.nonce !== nonce) {
        return { ok: false, code: 'nonce_mismatch', teardown: true };
      }
      if (browserInst && member.browser_instance && member.browser_instance !== browserInst) {
        return { ok: false, code: 'tab_mismatch', teardown: true };
      }
      const now = Date.now();
      if (tabId !== null) {
        if (Number.isInteger(member.tab_id) && member.tab_id !== tabId)
          return { ok: false, code: 'tab_mismatch', teardown: true };
      }
      if (workerName !== 'coordinator' && member.state === 'stopped' && !member.soft_stopped) {
        const admission = await checkAdmission(bundle.roster, args, 1);
        if (admission) return admission;
      }
      if (workerName === 'coordinator') promoteRecoveryRoute(bundle.roster, args, true);
      if (tabId !== null) {
        member.tab_id = tabId;
        member.heartbeat_tracked = true;
      }
      if (chatRoute) member.chat_route = chatRoute;
      if (runId) member.run_id = runId;
      if (browserInst) member.browser_instance = browserInst;
      if (typeof args.gem_id === 'string' && args.gem_id.trim()) member.gem_id = args.gem_id.trim().slice(0, 128);
      if (member.state === 'spawning' || (member.state === 'stopped' && !member.soft_stopped)) {
        member.state = 'working';
        member.last_progress_at = now;
        member.soft_stopped = false;
        member.stop_reason = null;
      }
      member.registered_at = member.registered_at || now;
      member.last_heartbeat_at = now;
      member.updated_at = now;
      bundle.roster.last_activity_at = Math.max(Number(bundle.roster.last_activity_at || 0), now);
      await saveRosterUnlocked(bundle);

      const counts = computeMemberCounts(bundle.roster);
      const effectiveInst = member.browser_instance || bundle.roster.browser_instance || null;
      if (effectiveInst) {
        emitHostEvent({
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: 'member_registered',
          status: bundle.roster.status,
          seq: bundle.roster.head_seq || 0,
          from: workerName,
          member: workerName,
          counts,
          members_summary: counts,
          ...(tabId !== null ? { tab_id: tabId } : {}),
          browser_instance: effectiveInst,
          ts: now
        });
      }

      const sinceSeq = Number.isInteger(member.last_seq_seen) ? member.last_seq_seen : 0;
      const pendingPosts = bundle.posts.filter(p => p.seq > sinceSeq).slice(-20);
      const pubMember = buildMemberPublicView(member);
      return {
        ok: true,
        swarm_id: swarmId,
        worker_name: workerName,
        name: workerName,
        tab_id: Number.isInteger(member.tab_id) ? member.tab_id : null,
        member: pubMember,
        project_root: member.worktree_path || bundle.roster.project_root || '',
        board_project_root: bundle.roster.project_root || '',
        preferred_model: bundle.roster.preferred_model || '',
        brief: await readControlBrief(member),
        ...(member.brief_spill_id ? { brief_spill_id: member.brief_spill_id } : {}),
        brief_seq: member.brief_seq ?? null,
        workspace: member.workspace_mode,
        workspace_mode: member.workspace_mode,
        owned_paths: [...(member.owned_paths || [])],
        ...(member.worktree_path ? { worktree_path: member.worktree_path } : {}),
        ...(member.branch ? { branch: member.branch } : {}),
        ...(member.base_commit ? { base_commit: member.base_commit } : {}),
        gem_id: member.gem_id || bundle.roster.gem_id || null,
        head_seq: bundle.roster.head_seq || 0,
        latest_seq: bundle.roster.head_seq || 0,
        pending_posts: pendingPosts,
        recent_posts: pendingPosts
      };
    });
  }

  async function heartbeat(args = {}) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'heartbeat 需要有效的 swarm_id' };
    }
    const workerName = String(args.worker_name || args.name || '').trim().toLowerCase();
    if (!isValidMemberIdentifier(workerName)) {
      return { ok: false, code: 'invalid_worker_name', error: `无效的成员名称：${workerName}` };
    }
    let stateChangedEvent = null;
    const res = await withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      const member = bundle.roster.members?.[workerName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `未找到成员 @${workerName}` };
      }
      const now = Date.now();
      const prevState = member.state;
      if (bundle.roster.status !== 'active' || prevState === 'killed') {
        return { ok: false, code: 'swarm_inactive', killed: true, teardown: true };
      }
      const tabId = Number.isInteger(args.tab_id) ? args.tab_id : (Number.isInteger(args.chat_tab_id) ? args.chat_tab_id : null);
      const inst = normalizeBrowserInstance(args.browser_instance || args._browser_instance);
      if (((args.nonce || member.respawn_count) && member.nonce && args.nonce !== member.nonce) ||
          (args.coordinator_probe && (member.tab_id !== tabId || !inst || inst !== member.browser_instance)) ||
          (inst && member.browser_instance && inst !== member.browser_instance) ||
          (tabId !== null && Number.isInteger(member.tab_id) && tabId !== member.tab_id)) {
        return { ok: false, code: 'tab_mismatch', teardown: true };
      }
      member.last_heartbeat_at = now;
      member.heartbeat_tracked = true;
      member.updated_at = now;
      if (tabId !== null && prevState !== 'stopped') member.tab_id = tabId;
      const route = typeof (args.chat_route || args.route) === 'string' && String(args.chat_route || args.route).trim()
        ? String(args.chat_route || args.route).trim().slice(0, 240)
        : null;
      if (route && prevState !== 'stopped') {
        if (workerName === 'coordinator') promoteRecoveryRoute(bundle.roster, args, true);
        member.chat_route = route;
      }
      if (prevState !== 'stopped' && typeof args.run_id === 'string' && args.run_id.trim()) member.run_id = args.run_id.trim().slice(0, 80);
      if (inst) member.browser_instance = inst;
      if (Number.isInteger(args.last_seq_seen) && args.last_seq_seen > (member.last_seq_seen || 0)) {
        member.last_seq_seen = args.last_seq_seen;
      }
      if (Number.isSafeInteger(args.last_seq_seen) && args.last_seq_seen >= 0)
        member.last_ack_seq = Math.max(member.last_ack_seq || 0,args.last_seq_seen);
      if (args.tokens !== null && args.tokens !== undefined && Number.isFinite(Number(args.tokens)) && Number(args.tokens) >= 0) {
        if (Number(args.tokens) > (member.tokens || 0)) member.last_progress_at = now;
        member.tokens = Math.max(member.tokens || 0, Math.round(Number(args.tokens)));
      }
      if (args.rounds !== null && args.rounds !== undefined && Number.isFinite(Number(args.rounds)) && Number(args.rounds) >= 0) {
        if (Number(args.rounds) > (member.rounds || 0)) member.last_progress_at = now;
        member.rounds = Math.max(member.rounds || 0, Math.round(Number(args.rounds)));
      }
      if (Number.isSafeInteger(args.total_calls) && args.total_calls > (member.total_calls || 0)) {
        member.total_calls = args.total_calls;
        member.last_progress_at = now;
      }
      if (Number.isSafeInteger(args.fault_count) && args.fault_count >= (member.fault_count || 0)) {
        member.fault_count = args.fault_count;
        if (args.last_fault) member.last_fault = String(args.last_fault).slice(0,120);
      }
      const reqState = typeof args.state === 'string' ? args.state.trim().toLowerCase() : '';
      if (reqState === 'blocked' && member.state !== 'killed' && member.state !== 'stopped') {
        member.state = 'blocked';
        member.stop_reason = typeof args.stop_reason === 'string' && args.stop_reason.trim()
          ? args.stop_reason.trim().slice(0, 120)
          : (typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 120) : 'needs_user_assist');
      } else if (reqState === 'working' && member.state === 'blocked') {
        member.state = 'working';
        member.stop_reason = null;
      }
      await saveRosterUnlocked(bundle);
      if (member.state !== prevState) {
        const counts = computeMemberCounts(bundle.roster);
        const evInst = member.browser_instance || bundle.roster.browser_instance || null;
        if (evInst) {
          stateChangedEvent = {
            event: 'swarm_board_event',
            swarm_id: swarmId,
            kind: member.state === 'blocked' ? 'blocked' : 'status',
            status: bundle.roster.status,
            seq: bundle.roster.head_seq || 0,
            from: workerName,
            member: workerName,
            member_state: member.state,
            ...(member.stop_reason ? { stop_reason: member.stop_reason } : {}),
            counts,
            members_summary: counts,
            browser_instance: evInst,
            ts: now
          };
        }
      }
      return {
        ok: true,
        swarm_id: swarmId,
        worker_name: workerName,
        state: member.state,
        soft_stopped: Boolean(member.soft_stopped),
        control_version: member.control_version || 0,
        tokens: member.tokens || 0,
        rounds: member.rounds || 0,
        head_seq: bundle.roster.head_seq || 0,
        latest_seq: bundle.roster.head_seq || 0,
        ts: now
      };
    });
    if (stateChangedEvent) emitHostEvent(stateChangedEvent);
    return res;
  }

  async function discoverSwarmIds() {
    const ids = new Set(cache.keys());
    try {
      const entries = await readdir(swarmsRoot(), { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isDirectory() && SWARM_ID_RE.test(ent.name)) ids.add(ent.name);
      }
    } catch {}
    return [...ids];
  }

  async function markTabClosed(browserInstanceOrArgs, tabIdArg = null) {
    let browserInst = null;
    let tabId = null;
    let explicitSwarmId = '';
    let explicitWorker = '';
    let reason = 'tab_closed';
    if (browserInstanceOrArgs && typeof browserInstanceOrArgs === 'object') {
      browserInst = normalizeBrowserInstance(browserInstanceOrArgs.browser_instance || browserInstanceOrArgs._browser_instance);
      tabId = Number.isInteger(browserInstanceOrArgs.tab_id)
        ? browserInstanceOrArgs.tab_id
        : (Number.isInteger(browserInstanceOrArgs.chat_tab_id) ? browserInstanceOrArgs.chat_tab_id : null);
      explicitSwarmId = validateSwarmId(browserInstanceOrArgs.swarm_id);
      explicitWorker = typeof (browserInstanceOrArgs.worker_name || browserInstanceOrArgs.name) === 'string'
        ? String(browserInstanceOrArgs.worker_name || browserInstanceOrArgs.name).trim().toLowerCase()
        : '';
      if (typeof browserInstanceOrArgs.reason === 'string' && browserInstanceOrArgs.reason.trim()) {
        reason = browserInstanceOrArgs.reason.trim().slice(0, 80);
      }
    } else {
      browserInst = normalizeBrowserInstance(browserInstanceOrArgs);
      tabId = Number.isInteger(tabIdArg) ? tabIdArg : null;
    }

    if (tabId === null && !(explicitSwarmId && explicitWorker)) {
      return { ok: true, affected: [] };
    }

    const candidateSwarms = explicitSwarmId ? [explicitSwarmId] : await discoverSwarmIds();
    const affected = [];

    for (const sid of candidateSwarms) {
      const postWakes = [];
      const watchesToCancel = [];
      let boardInst = null;
      let latestCounts = null;
      let latestStatus = 'active';
      let coordinatorTabId;
      await withSwarmLock(sid, async () => {
        const bundle = await loadSwarmUnlocked(sid);
        if (!bundle || bundle.roster.status !== 'active') return;
        boardInst = bundle.roster.browser_instance || browserInst;
        coordinatorTabId = bundle.roster.coordinator_tab_id;
        latestStatus = bundle.roster.status;
        const now = Date.now();
        let mutated = false;

        for (const member of Object.values(bundle.roster.members || {})) {
          if (!member || member.name === 'coordinator') continue;
          if (member.state === 'killed') continue;

          const matchExplicit = Boolean(explicitSwarmId && explicitWorker && member.name === explicitWorker);
          if (reason === 'spawn_tab_failed' && member.state !== 'spawning') continue;
          if (explicitWorker && explicitWorker !== member.name) continue;
          if ((browserInstanceOrArgs?.nonce || (member.respawn_count && matchExplicit)) && member.nonce &&
              browserInstanceOrArgs?.nonce !== member.nonce) continue;
          if (matchExplicit && ((tabId !== null && member.tab_id !== tabId) ||
              (browserInst && member.browser_instance && member.browser_instance !== browserInst))) continue;
          const matchTab = tabId !== null && member.tab_id === tabId &&
            (!browserInst || !member.browser_instance || member.browser_instance === browserInst);
          if (!matchExplicit && !matchTab) continue;
          if (member.state === 'stopped') {
            if (Number.isInteger(member.tab_id)) {
              member.last_tab_id = member.tab_id;
              member.last_tab_nonce = member.nonce;
              member.tab_id = null;
              member.updated_at = now;
              mutated = true;
            }
            continue;
          }

          if (member.waiting_watch_id) watchesToCancel.push(member.waiting_watch_id);
          member.state = 'stopped';
          member.stopped_at = now;
          member.stop_reason = reason;
          member.waiting_watch_id = null;
          member.waiting_since_seq = null;
          if (Number.isInteger(member.tab_id)) {
            member.last_tab_id = member.tab_id;
            member.last_tab_nonce = member.nonce;
          }
          member.tab_id = null;
          member.updated_at = now;
          mutated = true;

          const sysPost = await appendPostAndCollectWakesUnlocked(bundle, {
            from: 'system',
            kind: 'blocker',
            mentions: ['coordinator'],
            text: `@coordinator 成员 ${member.name} 的标签页已关闭，状态已标为 stopped。`,
            bypassCooldown: true
          });
          if (sysPost.ok) {
            postWakes.push({ post: sysPost.post, wakeTargets: sysPost.wakeTargets });
          }
          affected.push({ swarm_id: sid, worker_name: member.name, state: 'stopped', reason });
        }

        if (mutated) {
          latestCounts = computeMemberCounts(bundle.roster);
          await saveRosterUnlocked(bundle);
        }
      });

      if (watchEngine && typeof watchEngine.cancel === 'function' && watchesToCancel.length) {
        await Promise.allSettled(watchesToCancel.map(wid => watchEngine.cancel({ watch_id: wid })));
      }
      for (const pw of postWakes) {
        await dispatchWakes(sid, pw.post, pw.wakeTargets, boardInst);
      }
      if (boardInst && postWakes.length) {
        for (const item of affected.filter(a => a.swarm_id === sid)) {
          emitHostEvent({
            coordinator_tab_id: coordinatorTabId,
            event: 'swarm_board_event',
            swarm_id: sid,
            kind: 'member_stopped',
            status: latestStatus,
            seq: postWakes[postWakes.length - 1]?.post?.seq || 0,
            from: 'system',
            member: item.worker_name,
            post: postWakes[postWakes.length - 1]?.post || null,
            ...(latestCounts ? { counts: latestCounts, members_summary: latestCounts } : {}),
            browser_instance: boardInst,
            ts: Date.now()
          });
        }
      }
    }

    return { ok: true, affected };
  }

  async function sweepStaleMembers({
    now = Date.now(),
    ttlMs = staleMemberTtlMs,
    requireHeartbeatTracked = false
  } = {}) {
    const effectiveTtl = clampInt(ttlMs, DEFAULT_STALE_MEMBER_TTL_MS, 1000, 24 * 3600 * 1000);
    const swarmIds = await discoverSwarmIds();
    const stopped = [];

    for (const sid of swarmIds) {
      const postWakes = [];
      const watchesToCancel = [];
      let boardInst = null;
      let latestCounts = null;
      let latestStatus = 'active';

      let coordinatorTabId;
      await withSwarmLock(sid, async () => {
        const bundle = await loadSwarmUnlocked(sid);
        if (!bundle || bundle.roster.status !== 'active') return;
        boardInst = bundle.roster.browser_instance || null;
        latestStatus = bundle.roster.status;
        coordinatorTabId = bundle.roster.coordinator_tab_id;
        let mutated = false;

        for (const member of Object.values(bundle.roster.members || {})) {
          if (!member || member.name === 'coordinator') continue;
          if (!ACTIVE_WORKER_STATES.has(member.state)) continue;
          if (requireHeartbeatTracked && member.state !== 'spawning' && !member.heartbeat_tracked &&
              !(member.registered_at && Number.isInteger(member.tab_id))) continue;
          const lastTs = Number(member.last_heartbeat_at || member.registered_at || member.spawned_at || 0);
          if (!lastTs || (now - lastTs) <= effectiveTtl) continue;

          if (member.waiting_watch_id) watchesToCancel.push(member.waiting_watch_id);
          member.state = 'stopped';
          member.stopped_at = now;
          member.stop_reason = 'heartbeat_timeout';
          member.waiting_watch_id = null;
          member.waiting_since_seq = null;
          if (Number.isInteger(member.tab_id)) {
            member.last_tab_id = member.tab_id;
            member.last_tab_nonce = member.nonce;
          }
          member.tab_id = null;
          member.updated_at = now;
          mutated = true;

          const sysPost = await appendPostAndCollectWakesUnlocked(bundle, {
            from: 'system',
            kind: 'blocker',
            mentions: ['coordinator'],
            text: `@coordinator 成员 ${member.name} 心跳超时 (${Math.round((now - lastTs) / 1000)}s 无响应)，状态已自动标记为 stopped。`,
            bypassCooldown: true
          });
          if (sysPost.ok) {
            postWakes.push({ post: sysPost.post, wakeTargets: sysPost.wakeTargets });
          }
          stopped.push({ swarm_id: sid, worker_name: member.name, reason: 'heartbeat_timeout' });
        }

        if (mutated) {
          latestCounts = computeMemberCounts(bundle.roster);
          await saveRosterUnlocked(bundle);
        }
      });

      if (watchEngine && typeof watchEngine.cancel === 'function' && watchesToCancel.length) {
        await Promise.allSettled(watchesToCancel.map(wid => watchEngine.cancel({ watch_id: wid })));
      }
      for (const pw of postWakes) {
        await dispatchWakes(sid, pw.post, pw.wakeTargets, boardInst);
      }
      if (boardInst && postWakes.length) {
        for (const item of stopped.filter(s => s.swarm_id === sid)) {
          emitHostEvent({
            coordinator_tab_id: coordinatorTabId,
            event: 'swarm_board_event',
            swarm_id: sid,
            kind: 'member_stopped',
            status: latestStatus,
            seq: postWakes[postWakes.length - 1]?.post?.seq || 0,
            from: 'system',
            member: item.worker_name,
            post: postWakes[postWakes.length - 1]?.post || null,
            ...(latestCounts ? { counts: latestCounts, members_summary: latestCounts } : {}),
            browser_instance: boardInst,
            ts: Date.now()
          });
        }
      }
    }

    return { ok: true, stopped };
  }

  // Wave 6D: Deterministic zero-LLM Stall Detector.
  // Use the same progress, heartbeat and idle clocks for the public status and coordinator wake.
  async function detectStalls(nowMsOrOpts = Date.now(), optsArg = {}) {
    let nowMs = Date.now();
    let opts = optsArg && typeof optsArg === 'object' ? optsArg : {};
    if (nowMsOrOpts && typeof nowMsOrOpts === 'object') {
      opts = nowMsOrOpts;
      const rawNow = opts.nowMs ?? opts.now;
      if (rawNow !== null && rawNow !== undefined && Number.isFinite(Number(rawNow))) nowMs = Number(rawNow);
    } else if (nowMsOrOpts !== null && nowMsOrOpts !== undefined && Number.isFinite(Number(nowMsOrOpts))) {
      nowMs = Number(nowMsOrOpts);
    }
    const stallMs = clampInt(opts.stallMs, DEFAULT_STALL_MS, 1000, 24 * 3600 * 1000);
    const cooldownMs = clampInt(opts.cooldownMs, DEFAULT_STALL_COOLDOWN_MS, 1000, 24 * 3600 * 1000);
    const swarmIds = await discoverSwarmIds();
    const stalled = [];

    for (const sid of swarmIds) {
      let wakeBundle = null;
      let boardInst = null;
      let stallEvent = null;

      await withSwarmLock(sid, async () => {
        const bundle = await loadSwarmUnlocked(sid);
        if (!bundle || bundle.roster.status !== 'active') return;
        const members = Object.values(bundle.roster.members || {}).filter(Boolean);
        const workers = members.filter(m => m.name !== 'coordinator');
        if (workers.length === 0) return;

        const unfinished = workers.filter(m => m.state !== 'killed' && !m.completed);
        const stallInfo = buildStallInfo(bundle, nowMs, stallMs, opts.ttlMs ?? staleMemberTtlMs);
        if (!stallInfo.stalled) return;
        const idleMs = stallInfo.idle_ms;

        const lastStallAt = Number(bundle.roster.last_stall_at || 0);
        if (lastStallAt > 0 && (nowMs - lastStallAt) < cooldownMs) return;

        boardInst = bundle.roster.browser_instance || null;
        // Omit leading '@' on worker names so parseMentions ONLY wakes @coordinator (never wakes sleeping workers).
        const unfinishedSummary = unfinished.map(m => `${m.name}(${m.state})`).join(', ');
        const idleSec = Math.round(idleMs / 1000);
        const text = `@coordinator [stall] 蜂群停滞检测：${unfinished.length} 位未完成成员 (${unfinishedSummary}) 缺少进展或心跳，距上次消息板活动已 ${idleSec}s，请介入协调、重拉或终止。`;

        const sysPost = await appendPostAndCollectWakesUnlocked(bundle, {
          from: 'system',
          kind: 'system',
          mentions: ['coordinator'],
          text,
          bypassCooldown: true,
          isStallPost: true,
          nowMs
        });
        if (!sysPost.ok) return;

        bundle.roster.last_stall_at = nowMs;
        bundle.roster.last_stall_seq = sysPost.post.seq;
        bundle.roster.stall_count = (Number.isInteger(bundle.roster.stall_count) ? bundle.roster.stall_count : 0) + 1;
        await saveRosterUnlocked(bundle);

        const counts = computeMemberCounts(bundle.roster);
        stallInfo.last_stall_at = nowMs;
        stallInfo.last_stall_seq = sysPost.post.seq;
        stallInfo.stall_count = bundle.roster.stall_count;
        wakeBundle = { post: sysPost.post, wakeTargets: sysPost.wakeTargets };
        stallEvent = {
          event: 'swarm_board_event',
          coordinator_tab_id: bundle.roster.coordinator_tab_id,
          swarm_id: sid,
          kind: 'stall',
          status: bundle.roster.status,
          seq: sysPost.post.seq,
          from: 'system',
          member: 'coordinator',
          post: sysPost.post,
          counts,
          members_summary: counts,
          stall: stallInfo,
          ...(boardInst ? { browser_instance: boardInst } : {}),
          ts: nowMs
        };
        stalled.push({
          swarm_id: sid,
          seq: sysPost.post.seq,
          idle_ms: idleMs,
          unfinished: unfinished.map(m => m.name),
          woke_coordinator: sysPost.wakeTargets.some(t => t.name === 'coordinator'),
          post: sysPost.post
        });
      });

      if (wakeBundle) {
        await dispatchWakes(sid, wakeBundle.post, wakeBundle.wakeTargets, boardInst);
      }
      if (stallEvent && boardInst) {
        emitHostEvent(stallEvent);
      }
    }

    return { ok: true, checked: swarmIds.length, stalled };
  }

  // Wave 6D: Human UI directive post (@user interjection waking any @worker / @coordinator / @all)
  async function userPost(args = {}) {
    return post({
      ...args,
      from: 'user',
      kind: typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : 'directive'
    });
  }

  function recoveryPromotion(roster, caller, registered = false) {
    const ctx = caller._swarm_ctx;
    if (roster.status !== 'active' || ctx && (ctx.worker_name !== 'coordinator' || ctx.swarm_id !== roster.swarm_id))
      return null;
    const owner = roster.recovery_owner || roster.members.coordinator;
    const draft = /^(\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+))\/?$/.exec(owner?.chat_route || '');
    const route = String(caller.chat_route || caller.route || '').trim();
    const chat = /^(\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+))\/[\w-]+\/?$/.exec(route);
    const root = caller.project_root ?? (registered ? roster.project_root : null);
    const tab = caller.chat_tab_id ?? caller.tab_id ?? caller.coordinator_tab_id;
    return draft && chat && draft[1] === chat[1] && Number.isInteger(tab) && owner.tab_id === tab &&
      Boolean(roster.project_root && root && relative(roster.project_root, root) === '') &&
      Boolean(owner.browser_instance && owner.browser_instance === normalizeBrowserInstance(caller.browser_instance || caller._browser_instance))
      ? route : null;
  }

  function promoteRecoveryRoute(roster, caller, registered = false) {
    const route = recoveryPromotion(roster, caller, registered);
    if (route) {
      const owner = roster.recovery_owner || roster.members.coordinator;
      roster.recovery_owner = { tab_id: owner.tab_id, browser_instance: owner.browser_instance, chat_route: route };
      roster.coordinator_route = route;
      roster.members.coordinator.chat_route = route;
    }
    return Boolean(route);
  }

  function checkRecoveryOwner(roster, caller) {
    const owner = roster.recovery_owner || roster.members.coordinator;
    const ctx = caller._swarm_ctx;
    if (!owner?.browser_instance || owner.browser_instance !== caller.browser_instance ||
        !Number.isInteger(owner.tab_id) || owner.tab_id !== caller.chat_tab_id ||
        !((/^\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+)\/[\w-]+\/?$/.test(owner.chat_route || '') &&
          owner.chat_route === caller.chat_route) || recoveryPromotion(roster, caller)) ||
        (ctx && (ctx.worker_name !== 'coordinator' || ctx.swarm_id !== roster.swarm_id)) ||
        roster.members.coordinator?.state === 'stopped' || roster.members.coordinator?.state === 'killed' ||
        relative(roster.project_root || '.', caller.project_root || '.') !== '' ||
        Boolean(roster.project_root) !== Boolean(caller.project_root)) {
      return {ok:false, code:'swarm_recovery_forbidden', error:'仅本工作组已绑定项目的协调者可控制成员'};
    }
    return null;
  }

  // Per-member soft stop / resume preserves the worktree and tab binding.
  async function softStopMember(args = {}, caller) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'soft_stop_member 需要有效的 swarm_id' };
    }
    const workerName = String(args.name || args.worker_name || '').trim().toLowerCase();
    if (!workerName) {
      return { ok: false, code: 'missing_worker_name', error: 'soft_stop_member 需要指定成员 name' };
    }
    const shouldStop = args.resume === true ? false : args.stopped !== false;
    const reason = typeof args.reason === 'string' && args.reason.trim()
      ? args.reason.trim().slice(0, 80)
      : (caller ? 'coordinator_soft_stop' : shouldStop ? 'user_soft_stop' : 'user_resume');

    let cancelWatchId = null;
    let boardEvent = null;

    const withControlLock = shouldStop ? withSwarmLock : withMemberAdmission;
    const outcome = await withControlLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (caller) {
        const denied = checkRecoveryOwner(bundle.roster, caller);
        if (denied) return denied;
      }
      const member = Object.hasOwn(bundle.roster.members, workerName) && bundle.roster.members[workerName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${workerName}` };
      }
      if (bundle.roster.status !== 'active' || member.state === 'killed') {
        return { ok: false, code: 'member_killed', error: `成员 @${workerName} 已被销毁，无法软停或恢复` };
      }

      if (caller && member.browser_instance !== caller.browser_instance) {
        return {ok:false, code:'member_scope_mismatch', error:'成员浏览器绑定不匹配'};
      }
      if (caller && member.run_id && Object.values(bundle.roster.members).some(m => m !== member && m.run_id === member.run_id)) {
        return {ok:false, code:'ambiguous_member_run', error:'此任务编号同时绑定了其他成员'};
      }
      if (caller && member.soft_stopped && member.state === 'stopped') {
        if (promoteRecoveryRoute(bundle.roster, caller)) await saveRosterUnlocked(bundle);
        return {ok:true, swarm_id:swarmId, name:workerName, worker_name:workerName, state:'stopped', stopped:true,
          unchanged:true, coordinator_paused:member.coordinator_paused===true, run_id:member.run_id, nonce:member.nonce,
          chat_route:member.chat_route, browser_instance:member.browser_instance, tab_id:member.tab_id,
          control_version:member.control_version, reason:member.stop_reason};
      }
      if (!shouldStop && workerName !== 'coordinator' && member.state === 'stopped') {
        const admission = await checkAdmission(bundle.roster, args, 1);
        if (admission) return admission;
      }
      if (caller) promoteRecoveryRoute(bundle.roster, caller);
      const now = Date.now();
      member.control_version = (member.control_version || 0) + 1;
      if (shouldStop) {
        if (member.waiting_watch_id) cancelWatchId = member.waiting_watch_id;
        member.state = 'stopped';
        member.stopped_at = now;
        member.stop_reason = reason;
        member.soft_stopped = true;
        member.coordinator_paused = Boolean(caller);
        member.waiting_watch_id = null;
        member.waiting_since_seq = null;
        member.updated_at = now;
      } else {
        if (member.state === 'stopped' || member.state === 'blocked') {
          member.state = 'working';
        }
        member.soft_stopped = false;
        member.stop_reason = null;
        member.last_heartbeat_at = now;
        member.last_progress_at = now;
        member.updated_at = now;
      }
      await saveRosterUnlocked(bundle);

      const counts = computeMemberCounts(bundle.roster);
      const evInst = member.browser_instance || bundle.roster.browser_instance || null;
      if (evInst) {
        boardEvent = {
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: shouldStop ? 'member_stopped' : 'status',
          status: bundle.roster.status,
          seq: bundle.roster.head_seq || 0,
          from: caller ? 'coordinator' : 'user',
          member: workerName,
          member_state: member.state,
          ...(caller ? {nonce:member.nonce, control_version:member.control_version} : {}),
          reason,
          counts,
          members_summary: counts,
          ...(Number.isInteger(member.tab_id) ? { tab_id: member.tab_id } : {}),
          browser_instance: evInst,
          ts: now
        };
      }

      return {
        ok: true,
        swarm_id: swarmId,
        name: workerName,
        worker_name: workerName,
        state: member.state,
        stopped: shouldStop,
        control_version: member.control_version,
        nonce: member.nonce,
        reason,
        run_id: member.run_id || null,
        tab_id: Number.isInteger(member.tab_id) ? member.tab_id : null,
        chat_route: member.chat_route || null,
        browser_instance: evInst,
        worktree_path: member.worktree_path || null,
        branch: member.branch || null,
        counts,
        member: buildMemberPublicView(member)
      };
    });

    if (cancelWatchId && watchEngine && typeof watchEngine.cancel === 'function') {
      void watchEngine.cancel({ watch_id: cancelWatchId }).catch(() => {});
    }
    if (boardEvent) emitHostEvent(boardEvent);
    return outcome;
  }

  async function ensureRespawnWorktree(roster, member) {
    const fail = { ok: false, code: 'worktree_unavailable', error: '原成员工作树路径或分支不可用' };
    const repo = member.git_repo_root || roster.git_repo_root || roster.project_root;
    const branch = `swarm/${roster.swarm_id}/${member.name}`;
    if (!repo || !member.worktree_path || branch !== member.branch ||
        relative(join(repo, WORKTREE_DIR_NAME, roster.swarm_id, member.name), member.worktree_path)) return fail;
    const info = await resolveGitRepoInfo(repo);
    if (!info.ok || relative(info.repoRoot, repo)) return fail;
    const savedCommon = member.git_common_dir || roster.git_common_dir;
    if (savedCommon && await canonicalPathKey(savedCommon) !== info.lockKey) return fail;
    return withGitRepoLock(info.commonDir, async () => {
      const realRepo = await realpath(repo);
      let parent = realRepo;
      for (const segment of [WORKTREE_DIR_NAME, roster.swarm_id]) {
        parent = join(parent, segment);
        await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
        if (relative(parent, await realpath(parent)) || (await lstat(parent)).isSymbolicLink()) return fail;
      }
      const path = join(parent, member.name);
      const node = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (node && (!node.isDirectory() || node.isSymbolicLink() || relative(path, await realpath(path)))) return fail;
      if (!node) {
        const listed = await runGit(repo, ['worktree', 'list', '--porcelain', '-z']);
        if (!listed.ok) return fail;
        let registered = false;
        for (const record of listed.stdout.split('\0\0')) {
          const [location, ...fields] = record.split('\0');
          if (!location?.startsWith('worktree ')) continue;
          const samePath = relative(path, location.slice(9)) === '';
          const sameBranch = fields.includes('branch refs/heads/' + branch);
          if (samePath !== sameBranch || (samePath && fields.some(f => /^locked(?: |$)/.test(f)))) return fail;
          if (samePath) registered = true;
        }
        const tip = await runGit(repo, ['rev-parse', '--verify', 'refs/heads/' + branch]);
        const argv = ['worktree', 'add'];
        if (registered) argv.push('--force');
        if (tip.ok) argv.push(path, branch);
        else {
          if (!/^[a-f0-9]{40,64}$/i.test(member.base_commit || '')) return fail;
          argv.push('-b', branch, path, member.base_commit);
        }
        if (!(await runGit(repo, argv, { timeoutMs: 45_000 })).ok) return fail;
      }
      const [top, head, common] = await Promise.all([
        runGit(path, ['rev-parse', '--show-toplevel']), runGit(path, ['symbolic-ref', '--quiet', 'HEAD']),
        runGit(path, ['rev-parse', '--git-common-dir'])
      ]);
      return top.ok && !relative(path, top.stdout.trim()) && head.ok && head.stdout.trim() === 'refs/heads/' + branch &&
        common.ok && await canonicalPathKey(resolve(path, common.stdout.trim())) === info.lockKey ? null : fail;
    });
  }

  // Wave 6D: Respawn a stopped member in-place with a fresh nonce, preserving worktree_path / history / brief
  async function respawnMember(args = {}, caller) {
    const swarmId = validateSwarmId(args.swarm_id);
    if (!swarmId) {
      return { ok: false, code: 'missing_swarm_id', error: 'respawn_member 需要有效的 swarm_id' };
    }
    const workerName = String(args.name || args.worker_name || '').trim().toLowerCase();
    if (!workerName) {
      return { ok: false, code: 'missing_worker_name', error: 'respawn_member 需要指定成员 name' };
    }
    if (workerName === 'coordinator') {
      return { ok: false, code: 'cannot_respawn_coordinator', error: '不支持重拉 coordinator，请指定具体 worker 名称' };
    }

    let spawnEv = null;
    let boardEv = null;

    const outcome = await withMemberAdmission(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${swarmId}` };
      }
      if (caller) {
        const denied = checkRecoveryOwner(bundle.roster, caller);
        if (denied) return denied;
      }
      if (bundle.roster.status !== 'active') {
        return { ok: false, code: 'swarm_closed', error: `蜂群 ${swarmId} 已结束 (${bundle.roster.status})` };
      }
      const member = Object.hasOwn(bundle.roster.members, workerName) && bundle.roster.members[workerName];
      if (!member) {
        return { ok: false, code: 'member_not_found', error: `蜂群 ${swarmId} 中未找到成员 @${workerName}` };
      }
      if (member.state === 'killed') {
        if (args.replace === true) {
          return {replacingNonce:member.nonce, replacement:{
            swarm_id:swarmId, name:member.name, role:member.role, workspace:member.workspace_mode,
            owned_paths:member.previous_owned_paths || [], brief:await readControlBrief(member),
            base_ref:member.base_commit, gem_id:member.gem_id, browser_instance:member.browser_instance || rosterInstance(bundle.roster),
            window_id:bundle.roster.window_id ?? args.window_id
          }};
        }
        return { ok: false, code: 'member_killed', error: `成员 @${workerName} 已被销毁，请使用 spawn 重新派生` };
      }
      if (member.state !== 'stopped' && args.force !== true) {
        return {
          ok: false,
          code: 'member_not_stopped',
          state: member.state,
          error: `成员 @${workerName} 当前处于 ${member.state} 状态，仅 stopped 成员支持原地重拉续跑`
        };
      }

      const admission = await checkAdmission(bundle.roster, caller || args, ACTIVE_WORKER_STATES.has(member.state) ? 0 : 1);
      if (admission) return admission;
      if (caller) {
        if ((member.soft_stopped && !member.coordinator_paused) || caller.manuallyPaused?.(member.run_id,member.nonce)) {
          return {ok:false,code:'manual_stop_active',error:'此成员由用户暂停，需先在面板恢复'};
        }
        if (member.run_id && Object.values(bundle.roster.members).some(m=>m!==member && m.run_id===member.run_id)) {
          return {ok:false,code:'ambiguous_member_run',error:'此任务编号同时绑定了其他成员'};
        }
        if (member.browser_instance !== caller.browser_instance || !['inherit','lease','worktree'].includes(member.workspace_mode)) {
          return {ok:false,code:'member_scope_mismatch',error:'原成员权限绑定不完整'};
        }
      }
      if (member.workspace_mode === 'worktree') {
        const unavailable = await ensureRespawnWorktree(bundle.roster, member);
        if (unavailable) return unavailable;
      }

      const now = Date.now();
      const prevRunId = member.run_id || null;
      if (caller && prevRunId) await caller.retirePreviousRun?.(member);
      if (caller) promoteRecoveryRoute(bundle.roster, caller);
      const nonce = randomBytes(12).toString('hex');
      const effectiveInst = normalizeBrowserInstance(args.browser_instance || args._browser_instance) ||
        member.browser_instance || bundle.roster.browser_instance || null;
      const effectiveGemId = member.gem_id || bundle.roster.gem_id || null;
      const senderWindow = caller?.window_id ?? args.window_id;
      if (bundle.roster.window_id == null && Number.isInteger(senderWindow))
        bundle.roster.window_id = senderWindow;
      const effectiveWindowId = bundle.roster.window_id ?? null;
      const effectiveAccountScope = bundle.roster.account_scope || null;

      if (Number.isInteger(member.tab_id)) member.last_tab_nonce = member.nonce;
      member.nonce = nonce;
      member.run_id = null;
      member.state = 'spawning';
      member.soft_stopped = false;
      member.stop_reason = null;
      member.completed = false;
      member.waiting_watch_id = null;
      member.waiting_since_seq = null;
      if (Number.isInteger(member.tab_id)) member.last_tab_id = member.tab_id;
      member.tab_id = null;
      member.browser_instance = effectiveInst;
      member.respawned_at = now;
      member.respawn_count = (Number.isInteger(member.respawn_count) ? member.respawn_count : 0) + 1;
      member.last_heartbeat_at = now;
      member.updated_at = now;
      bundle.roster.last_activity_at = Math.max(Number(bundle.roster.last_activity_at || 0), now);
      await saveRosterUnlocked(bundle);

      const counts = computeMemberCounts(bundle.roster);
      spawnEv = {
        event: 'swarm_spawn_tab',
        swarm_id: swarmId,
        name: workerName,
        worker_name: workerName,
        role: member.role,
        respawn: true,
        project_root: member.worktree_path || bundle.roster.project_root || '',
        board_project_root: bundle.roster.project_root || '',
        preferred_model: bundle.roster.preferred_model || '',
        respawn_count: member.respawn_count,
        brief: await readControlBrief(member),
        ...(member.brief_spill_id ? { brief_spill_id: member.brief_spill_id } : {}),
        brief_seq: member.brief_seq ?? null,
        last_seq_seen: Number.isInteger(member.last_seq_seen) ? member.last_seq_seen : 0,
        gem_id: effectiveGemId,
        workspace: member.workspace_mode,
        workspace_mode: member.workspace_mode,
        owned_paths: [...(member.owned_paths || [])],
        ...(member.worktree_path ? { worktree_path: member.worktree_path } : {}),
        ...(member.branch ? { branch: member.branch } : {}),
        ...(member.base_commit ? { base_commit: member.base_commit } : {}),
        nonce,
        coordinator_tab_id: Number.isInteger(bundle.roster.coordinator_tab_id) ? bundle.roster.coordinator_tab_id : null,
        coordinator_route: bundle.roster.coordinator_route || null,
        ...(effectiveWindowId !== null ? { window_id: effectiveWindowId } : {}),
        ...(effectiveAccountScope ? { account_scope: effectiveAccountScope } : {}),
        ...(effectiveInst ? { browser_instance: effectiveInst } : {}),
        ts: now
      };
      if (effectiveInst) {
        boardEv = {
          event: 'swarm_board_event',
          swarm_id: swarmId,
          kind: 'respawn',
          status: bundle.roster.status,
          seq: bundle.roster.head_seq || 0,
          from: 'user',
          member: workerName,
          counts,
          members_summary: counts,
          browser_instance: effectiveInst,
          ts: now
        };
      }

      return {
        ok: true,
        swarm_id: swarmId,
        name: workerName,
        worker_name: workerName,
        respawned: true,
        nonce,
        prev_run_id: prevRunId,
        member: buildMemberPublicView(member),
        spawn_event: spawnEv,
        counts,
        head_seq: bundle.roster.head_seq || 0,
        latest_seq: bundle.roster.head_seq || 0
      };
    });

    if (outcome.replacement) {
      const replaced = await spawn(outcome.replacement, outcome.replacingNonce);
      return replaced.ok ? {...replaced, respawned:true} : replaced;
    }
    if (outcome.ok) {
      if (spawnEv) emitHostEvent(spawnEv);
      if (boardEv) emitHostEvent(boardEv);
    }
    return outcome;
  }

  // Wave 6D: Compact UI overview of the active (or requested) swarm
  async function getOverview(args = {}) {
    const requestedId = typeof args.swarm_id === 'string' && args.swarm_id.trim()
      ? validateSwarmId(args.swarm_id)
      : '';
    const boardLimit = clampInt(args.board_limit ?? args.limit, 30, 1, 100);
    const listRes = await list({ active_only: false });
    const allSwarms = listRes.ok ? listRes.swarms : [];
    const activeSwarms = allSwarms.filter(s => s.status === 'active');

    let targetId = requestedId;
    if (!targetId) {
      targetId = activeSwarms[0]?.swarm_id || '';
    }
    if (!targetId) {
      const emptyCounts = { total: 0, done: 0, working: 0, spawning: 0, waiting: 0, blocked: 0, stopped: 0, killed: 0 };
      return {
        ok: true,
        has_active_swarm: false,
        swarm_id: null,
        title: null,
        status: null,
        project_root: null,
        gem_id: null,
        head_seq: 0,
        latest_seq: 0,
        members: [],
        posts: [],
        counts: emptyCounts,
        members_summary: emptyCounts,
        stall: { stalled: false, idle_ms: 0, last_activity_at: null, last_stall_at: null, last_stall_seq: null, stall_count: 0, unfinished_members: [] },
        swarms: allSwarms
      };
    }

    return withSwarmLock(targetId, async () => {
      const bundle = await loadSwarmUnlocked(targetId);
      if (!bundle) {
        return { ok: false, code: 'swarm_not_found', error: `未找到蜂群 ${targetId}`, swarms: allSwarms };
      }
      const members = Object.values(bundle.roster.members || {}).map(buildMemberPublicView);
      const counts = computeMemberCounts(bundle.roster);
      const stall = buildStallInfo(bundle, Date.now());
      const posts = bundle.posts.length > boardLimit
        ? bundle.posts.slice(bundle.posts.length - boardLimit)
        : [...bundle.posts];
      return {
        ok: true,
        has_active_swarm: bundle.roster.status === 'active',
        swarm_id: targetId,
        title: bundle.roster.title,
        status: bundle.roster.status,
        project_root: bundle.roster.project_root || null,
        gem_id: bundle.roster.gem_id || null,
        head_seq: bundle.roster.head_seq || 0,
        latest_seq: bundle.roster.head_seq || 0,
        members,
        posts,
        counts,
        members_summary: counts,
        stall,
        leases: (bundle.leases.entries || []).map(e => ({ owner: e.owner, pattern: e.pattern, claimed_at: e.claimed_at })),
        created_at: bundle.roster.created_at,
        updated_at: bundle.roster.updated_at,
        closed_at: bundle.roster.closed_at || null,
        swarms: allSwarms
      };
    });
  }

  // Wave 6D: Authoritative workspace resolver for native-gateway worktree routing isolation
  async function resolveMemberWorkspace({ swarm_id: rawSwarmId, worker_name: rawWorker } = {}) {
    const swarmId = validateSwarmId(rawSwarmId);
    const workerName = typeof rawWorker === 'string' ? rawWorker.trim().toLowerCase() : '';
    if (!swarmId || !workerName) return null;
    return withSwarmLock(swarmId, async () => {
      const bundle = await loadSwarmUnlocked(swarmId);
      if (!bundle) return null;
      const member = bundle.roster.members?.[workerName];
      if (!member) return null;
      return {
        ok: true,
        swarm_id: swarmId,
        worker_name: workerName,
        state: member.state,
        workspace_mode: member.workspace_mode || null,
        worktree_path: member.worktree_path || null,
        branch: member.branch || null,
        base_commit: member.base_commit || null,
        project_root: bundle.roster.project_root || null,
        git_repo_root: member.git_repo_root || bundle.roster.git_repo_root || null
      };
    });
  }

  function list(args = {}) {
    return args.reconcile === true ? withAdmissionLock(() => collectSwarms(args)) : collectSwarms(args);
  }

  async function collectSwarms(args) {
    const activeOnly = args.active_only === true;
    const instance = args.reconcile === true ? normalizeBrowserInstance(args.browser_instance) : null;
    const knownSwarms = Array.isArray(args.known_swarm_ids) ? new Set(args.known_swarm_ids) : null;
    const repairs = [];
    if (instance) {
      const admission = await checkAdmission({}, { browser_instance: instance }, 0);
      if (admission) return admission;
    }
    const ids = await discoverSwarmIds();
    const swarms = [];
    for (const sid of ids) {
      const bundle = await withSwarmLock(sid, () => loadSwarmUnlocked(sid));
      if (!bundle) continue;
      if (instance) {
        if (rosterInstance(bundle.roster) !== instance) continue;
        if (bundle.roster.status !== 'active' && knownSwarms && !knownSwarms.has(sid)) continue;
        for (const m of Object.values(bundle.roster.members)) {
          if ((m.browser_instance || instance) !== instance) continue;
          const base = {swarm_id:sid,worker_name:m.name,nonce:m.nonce,browser_instance:instance};
          if (m.name !== 'coordinator' && (m.state === 'killed' || bundle.roster.status !== 'active')) {
            repairs.push({...base,event:'swarm_close_tab',tab_id:m.tab_id ?? m.last_tab_id,
              nonce:m.tab_id == null ? (m.last_tab_nonce || m.nonce) : m.nonce,chat_route:m.chat_route});
          } else if (m.state === 'spawning') {
            repairs.push({...base,event:'swarm_spawn_tab',brief:await readControlBrief(m),brief_seq:m.brief_seq,role:m.role,
              workspace_mode:m.workspace_mode,owned_paths:m.owned_paths,project_root:m.worktree_path || bundle.roster.project_root,
              worktree_path:m.worktree_path,board_project_root:bundle.roster.project_root,
              preferred_model:bundle.roster.preferred_model,gem_id:m.gem_id,window_id:bundle.roster.window_id,
              account_scope:bundle.roster.account_scope,coordinator_route:bundle.roster.coordinator_route,
              coordinator_tab_id:bundle.roster.coordinator_tab_id});
          } else if (bundle.roster.status === 'active' && m.state !== 'stopped' && Number.isInteger(m.tab_id)) {
            repairs.push({...base,event:'swarm_reconcile_wakes',tab_id:m.tab_id,chat_route:m.chat_route,
              since:m.last_ack_seq ?? m.brief_seq ?? 0,head_seq:bundle.roster.head_seq});
          }
        }
      }
      if (activeOnly && bundle.roster.status !== 'active') continue;
      const members = Object.values(bundle.roster.members || {});
      const workers = members.filter(m => m.name !== 'coordinator');
      const counts = computeMemberCounts(bundle.roster);
      swarms.push({
        swarm_id: sid,
        title: bundle.roster.title,
        status: bundle.roster.status,
        project_root: bundle.roster.project_root || null,
        gem_id: bundle.roster.gem_id || null,
        head_seq: bundle.roster.head_seq || 0,
        worker_count: workers.length,
        active_workers: workers.filter(m => m.state === 'working' || m.state === 'spawning').length,
        waiting_workers: workers.filter(m => m.state === 'waiting').length,
        counts,
        created_at: bundle.roster.created_at,
        updated_at: bundle.roster.updated_at,
        closed_at: bundle.roster.closed_at || null
      });
    }
    swarms.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    return { ok: true, swarms, ...(instance ? {repairs} : {}) };
  }

  function activeSwarmIds() {
    const out = [];
    for (const [sid, bundle] of cache) {
      if (bundle?.roster?.status === 'active') out.push(sid);
    }
    return out;
  }

  async function handleAction(action, args = {}, caller) {
    const act = String(action || args?.action || '').trim().toLowerCase();
    switch (act) {
      case 'create': return create(args, caller);
      case 'soft_stop':
      case 'respawn': {
        if (!isValidWorkerName(args.name)) return {ok:false, code:'invalid_worker_name', error:'请指定单个 worker 的 name'};
        const target = {swarm_id:args.swarm_id, name:args.name};
        return act === 'soft_stop' ? softStopMember(target, caller || {}) : respawnMember(target, caller || {});
      }
      case 'spawn': return spawn(args);
      case 'status': return status(args, caller);
      case 'post': return post(args);
      case 'user_post': return userPost(args);
      case 'read': return read(args, caller);
      case 'wait': return wait(args);
      case 'post_and_wait': return postAndWait(args);
      case 'claim_files': return claimFiles(args);
      case 'merge': return merge(args);
      case 'kill': return kill(args);
      case 'soft_stop_member': return softStopMember(args);
      case 'respawn_member': return respawnMember(args);
      case 'get_overview':
      case 'overview': return getOverview(args);
      case 'detect_stalls': return detectStalls(args?.now_ms ?? args?.now ?? Date.now(), args);
      case 'register_tab': return registerTab(args);
      case 'tab_closed': return markTabClosed(args);
      case 'heartbeat': return heartbeat(args);
      case 'list': return list(args);
      default:
        return { ok: false, code: 'unknown_swarm_action', error: `未知的蜂群操作：${act || '(empty)'}` };
    }
  }

  function close() {
    cache.clear();
  }

  return {
    create,
    spawn,
    status,
    post,
    user_post: userPost,
    userPost,
    read,
    wait,
    post_and_wait: postAndWait,
    postAndWait,
    claim_files: claimFiles,
    claimFiles,
    merge,
    kill,
    retryPendingWorktreeCleanup,
    soft_stop_member: softStopMember,
    softStopMember,
    respawn_member: respawnMember,
    respawnMember,
    get_overview: getOverview,
    getOverview,
    detectStalls,
    resolveMemberWorkspace,
    register_tab: registerTab,
    registerTab,
    tab_closed: markTabClosed,
    markTabClosed,
    heartbeat,
    list,
    checkWriteAccess,
    sweepStaleMembers,
    activeSwarmIds,
    handleAction,
    close
  };
}
