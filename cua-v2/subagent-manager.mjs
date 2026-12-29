// Dual-Mode Subagent Manager:
// - Backend A (web_flash): spawns isolated Gemini Web background tab(s) with the configured model via SwarmBoard plumbing,
//   collects compact conclusion, and tears down automatically (default concurrency <=2, hard max 4).
// - Backend B (openai_compat): runs headless OpenAI-compatible function-calling loop outside browser DOM
//   (default fan-out concurrency 3, hard max 8).
// - Includes: parallel tasks[] fan-out, short-lived read-only cache, headless rollover memo compaction,
//   and visual External MCP config management (<runtimeDir>/state/mcp-servers.json).
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createSubagentProfileStore } from './subagent-profiles.mjs';
import { defaultAllowedToolsForRole, normalizeSubagentRole, normalizeSubagentToolNames, runOpenAICompatSubagent } from './subagent-runner.mjs';
import { createCardStudioController } from './card-studio-api.mjs';

const execFileAsync = promisify(execFile);
const CUSTOM_AGENT_SLUG_RE = /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff._-]{0,47}$/i;

export function parseCustomAgentMarkdown(rawText, slugFallback = '') {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  let meta = {};
  let body = text.trim();
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    body = fm[2].trim();
    for (const line of fm[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k) meta[k] = v;
    }
  }
  const slug = String(meta.slug || slugFallback || meta.name || 'agent').trim();
  const tools = meta.tools
    ? meta.tools.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean)
    : [];
  const baseRole = normalizeSubagentRole(meta.role || 'research').role;
  return {
    slug,
    name: String(meta.name || slug).trim(),
    description: String(meta.description || '').trim(),
    role: baseRole,
    profile: String(meta.profile || '').trim(),
    tools,
    read_only: meta.read_only === 'true' ? true : (meta.read_only === 'false' ? false : null),
    workspace: meta.workspace === 'worktree' ? 'worktree' : 'inherit',
    max_rounds: Number(meta.max_rounds) > 0 ? Math.round(Number(meta.max_rounds)) : 0,
    prompt: body
  };
}

export function serializeCustomAgentMarkdown(def = {}) {
  const lines = ['---'];
  if (def.name) lines.push(`name: ${String(def.name).replace(/[\r\n]/g, ' ').trim()}`);
  if (def.description) lines.push(`description: ${String(def.description).replace(/[\r\n]/g, ' ').trim()}`);
  lines.push(`role: ${normalizeSubagentRole(def.role || 'research').role}`);
  if (def.profile) lines.push(`profile: ${String(def.profile).trim()}`);
  if (Array.isArray(def.tools) && def.tools.length) lines.push(`tools: ${def.tools.join(', ')}`);
  if (typeof def.read_only === 'boolean') lines.push(`read_only: ${def.read_only}`);
  if (def.workspace === 'worktree') lines.push('workspace: worktree');
  if (Number(def.max_rounds) > 0) lines.push(`max_rounds: ${Math.round(Number(def.max_rounds))}`);
  lines.push('---', '', String(def.prompt || '').trim(), '');
  return lines.join('\n');
}

export async function discoverCustomAgents(projectRoot = '') {
  const home = process.env.GEMINI_OFFICE_GLOBAL_HOME
    ? resolve(process.env.GEMINI_OFFICE_GLOBAL_HOME)
    : homedir();
  const dirs = [];
  if (projectRoot) {
    const pr = resolve(projectRoot);
    dirs.push({ scope: 'project', dir: join(pr, '.gemini', 'agents') });
    dirs.push({ scope: 'project', dir: join(pr, '.agents', 'agents') });
  }
  dirs.push({ scope: 'global', dir: join(home, '.gemini', 'agents') });
  dirs.push({ scope: 'global', dir: join(home, '.agents', 'agents') });

  const bySlug = new Map();
  for (const { scope, dir } of dirs) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue;
      const slug = ent.name.slice(0, -3);
      if (bySlug.has(slug.toLowerCase())) continue; // project overrides global
      const fullPath = join(dir, ent.name);
      try {
        const raw = await readFile(fullPath, 'utf8');
        const parsed = parseCustomAgentMarkdown(raw, slug);
        bySlug.set(slug.toLowerCase(), { ...parsed, slug, scope, path: fullPath });
      } catch {}
    }
  }
  return [...bySlug.values()];
}

async function prepareGitWorktree(projectRoot, runId) {
  if (!projectRoot) return null;
  let gitTop = '';
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: projectRoot,
      timeout: 8000,
      windowsHide: true
    });
    gitTop = String(stdout || '').trim();
  } catch {
    return null;
  }
  if (!gitTop) return null;
  const resolvedTop = resolve(gitTop);
  const wtDir = join(tmpdir(), `go-subagent-wt-${runId}`);
  const branchName = `go-subagent/${runId}`;
  try {
    await execFileAsync('git', ['worktree', 'add', '-b', branchName, wtDir, 'HEAD'], {
      cwd: resolvedTop,
      timeout: 20000,
      windowsHide: true
    });
  } catch {
    return null;
  }
  return {
    gitTop: resolvedTop,
    wtDir,
    branchName,
    async collectAndCleanup({ autoApply = false } = {}) {
      let diff = '';
      let changedFiles = [];
      let applied = false;
      let applyError = '';
      try {
        await execFileAsync('git', ['add', '-N', '.'], { cwd: wtDir, timeout: 8000, windowsHide: true }).catch(() => {});
        const st = await execFileAsync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1'], { cwd: wtDir, timeout: 8000, windowsHide: true });
        changedFiles = String(st.stdout || '')
          .split(/\r?\n/)
          .map(l => {
            const raw = l.slice(3).trim();
            const arrowIdx = raw.indexOf(' -> ');
            return arrowIdx >= 0 ? raw.slice(arrowIdx + 4).trim() : raw;
          })
          .filter(Boolean);
        if (changedFiles.length) {
          const df = await execFileAsync('git', ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--binary', 'HEAD'], {
            cwd: wtDir,
            timeout: 20000,
            windowsHide: true,
            maxBuffer: 32 * 1024 * 1024
          });
          diff = String(df.stdout || '');
          if (autoApply && diff.trim()) {
            const patchTmp = join(tmpdir(), `go-wt-patch-${runId}.diff`);
            try {
              await writeFile(patchTmp, diff, 'utf8');
              await execFileAsync('git', ['apply', '--binary', '--check', patchTmp], { cwd: resolvedTop, timeout: 10000, windowsHide: true });
              await execFileAsync('git', ['apply', '--binary', patchTmp], { cwd: resolvedTop, timeout: 10000, windowsHide: true });
              applied = true;
            } catch (err) {
              applyError = String(err?.stderr || err?.message || err).trim().slice(0, 240);
            } finally {
              await unlink(patchTmp).catch(() => {});
            }
          }
        }
      } catch (outerErr) {
        if (!applyError) applyError = String(outerErr?.stderr || outerErr?.message || outerErr).trim().slice(0, 240);
      } finally {
        await execFileAsync('git', ['worktree', 'remove', '--force', wtDir], { cwd: resolvedTop, timeout: 15000, windowsHide: true }).catch(() => {});
        await rm(wtDir, { recursive: true, force: true }).catch(() => {});
        await execFileAsync('git', ['branch', '-D', branchName], { cwd: resolvedTop, timeout: 8000, windowsHide: true }).catch(() => {});
      }
      return {
        changedFiles,
        diff: diff.slice(0, 48000),
        diffTruncated: diff.length > 48000,
        applied,
        ...(applyError ? { applyError } : {})
      };
    }
  };
}

function wrapCallToolForWorktree(baseCallTool, mainRoot, wtDir) {
  if (typeof baseCallTool !== 'function' || !mainRoot || !wtDir) return baseCallTool;
  const normMain = resolve(mainRoot).toLowerCase();
  const remapPath = val => {
    if (typeof val !== 'string' || !val.trim()) return val;
    const raw = val.trim();
    if (/^(?:desktop|downloads|documents|temp):/i.test(raw)) return val;
    if (isAbsolute(raw)) {
      const res = resolve(raw);
      if (res.toLowerCase() === normMain) return wtDir;
      if (res.toLowerCase().startsWith(normMain + '\\') || res.toLowerCase().startsWith(normMain + '/')) {
        return join(wtDir, res.slice(resolve(mainRoot).length + 1));
      }
      return val;
    }
    return join(wtDir, raw);
  };
  return (toolName, rawArgs = {}, toolMeta = {}) => {
    const nextArgs = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? { ...rawArgs } : {};
    for (const key of ['project_root', 'cwd', 'directory', 'path', 'source', 'destination', 'output_path', 'save_path', 'file_path']) {
      if (typeof nextArgs[key] === 'string') nextArgs[key] = remapPath(nextArgs[key]);
    }
    if (!nextArgs.project_root && ['office.files', 'office.code_context', 'office.code_patch', 'office.code_check', 'office.git', 'office.project_context', 'office.verify'].includes(toolName)) {
      nextArgs.project_root = wtDir;
    }
    if (!nextArgs.cwd && ['office.apply_patch', 'office.exec_pty', 'office.code_exec', 'office.python_script'].includes(toolName)) {
      nextArgs.cwd = wtDir;
    }
    if (Array.isArray(nextArgs.paths)) nextArgs.paths = nextArgs.paths.map(remapPath);
    if (Array.isArray(nextArgs.items)) {
      nextArgs.items = nextArgs.items.map(it => {
        if (typeof it === 'string') return remapPath(it);
        if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
        const copy = { ...it };
        for (const k of ['path', 'source', 'destination', 'cwd']) {
          if (typeof copy[k] === 'string') copy[k] = remapPath(copy[k]);
        }
        return copy;
      });
    }
    if (Array.isArray(nextArgs.files)) {
      nextArgs.files = nextArgs.files.map(f => (f && typeof f === 'object' && typeof f.path === 'string') ? { ...f, path: remapPath(f.path) } : f);
    }
    const nextMeta = (toolMeta && typeof toolMeta === 'object') ? { ...toolMeta, project_root: wtDir } : { project_root: wtDir };
    return baseCallTool(toolName, nextArgs, nextMeta);
  };
}

export const PUBLIC_SUBAGENT_ACTIONS = Object.freeze(['run', 'status', 'cancel', 'list']);

const MAX_HISTORY_RUNS = 60;
const MAX_FANOUT_TASKS = 16;
const READONLY_CACHE_TTL_MS = 5 * 60 * 1000;
const READONLY_CACHE_MAX = 32;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

function makeRunId() {
  return 'sub_' + randomBytes(5).toString('hex');
}

async function atomicWriteJson(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
    await rename(tmp, filePath);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

function buildWebFlashBrief({ runId, task, role, allowedTools, maxRounds, outputSchema, readOnly = false }) {
  const isReadOnly = Boolean(readOnly || role === 'research');
  const lines = [
    `[SUBAGENT_TASK run_id=${runId} role=${role}]`,
    `目标：${String(task || '').trim()}`,
    `允许工具：${allowedTools.join(', ')}`,
    `轮次上限：最多 ${maxRounds} 轮。请保持高效，避免重复读取或多余寒暄。`,
    isReadOnly ? '权限约束：本子任务为只读调研/核验，禁止写入文件或执行破坏性命令。' : '权限说明：本子代理已获得独立写入授权，可直接创建/编辑目标文件并运行技能脚本。',
    outputSchema ? `输出格式要求：请在完成汇报中附带 \`\`\`json 代码块，字段符合：${String(outputSchema).slice(0, 500)}` : '',
    '完成后请直接调用 office.swarm({action:"post", kind:"done", text:"<精简中文结论，≤2500字>"}) 将最终结论汇报给 coordinator（无需 post_and_wait），然后立即停止。'
  ];
  return lines.filter(Boolean).join('\n');
}

const BRIEF_FAILURE_CODES = new Set(['worker_model_unavailable', 'hidden_submit_failed', 'brief_delivery_failed']);

function extractFinalPostSummary(posts = [], workerName = 'sub1') {
  const mine = posts.filter(p => String(p?.from || '').toLowerCase() === workerName);
  for (const p of mine) {
    if (p.kind !== 'blocker') continue;
    const text = String(p.text || '');
    const m = text.match(/\[(worker_model_unavailable|hidden_submit_failed|brief_delivery_failed)\]/);
    if (!m) continue;
    const code = m[1];
    const cleanMsg = text.replace(new RegExp(`^@coordinator \\[${code}\\]\\s*`), '').trim() || code;
    throw Object.assign(Error(cleanMsg), { code });
  }
  const chosen = [...mine].reverse().find(p => ['done', 'result', 'summary', 'error'].includes(p.kind));
  const text = String(chosen?.text || chosen?.body || '').trim();
  let structured = null;
  const m = text.match(/```json\s*([\s\S]*?)```/i);
  if (m) {
    try { structured = JSON.parse(m[1].trim()); } catch {}
  }
  return { text, structured, post: chosen };
}

const MTIME_SKIP_DIRS = new Set([
  'node_modules', '.git', 'office-jobs', 'office-python', 'browser-deps',
  'vendor', 'tools', 'licenses', 'state', '.work-profile', '__pycache__', '.venv', 'dist', 'build'
]);

const inflightMtimeProbes = new Map(); // resolvedRoot -> Promise<string>

async function computeProjectMtimeStamp(projectRoot) {
  if (!projectRoot) return '0';
  const resolvedRoot = resolve(projectRoot);
  const memoKey = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const inflight = inflightMtimeProbes.get(memoKey);
  if (inflight) return inflight;
  const probePromise = (async () => {
    try {
      const rootSt = await stat(resolvedRoot);
      let maxMtime = Math.round(rootSt.mtimeMs || 0);
      let fileCount = 0;
      let gitSig = 0;
      let hasGit = false;
      for (const rel of ['.git/index', '.git/HEAD']) {
        try {
          const gs = await stat(join(resolvedRoot, rel));
          hasGit = true;
          gitSig = Math.max(gitSig, Math.round(gs.mtimeMs || 0));
        } catch {}
      }
      // Deep bounded BFS (up to depth 6, <=640 entries) + content-meta rolling hash catches nested edits.
      const hasher = createHash('sha256');
      const queue = [{ dir: resolvedRoot, relDir: '', depth: 0 }];
      let scanned = 0;
      let scanTruncated = false;
      while (queue.length) {
        if (scanned >= 640) { scanTruncated = true; break; }
        const { dir, relDir, depth } = queue.shift();
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
          if (scanned >= 640) { scanTruncated = true; break; }
          if (ent.isDirectory() && MTIME_SKIP_DIRS.has(ent.name)) continue;
          scanned++;
          const full = join(dir, ent.name);
          const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
          try {
            const st = await stat(full);
            const mt = Math.round(st.mtimeMs || 0);
            if (mt > maxMtime) maxMtime = mt;
            fileCount++;
            hasher.update(`${relPath}:${mt}:${st.size || 0}\n`);
            if (ent.isDirectory()) {
              if (depth < 6) queue.push({ dir: full, relDir: relPath, depth: depth + 1 });
              else scanTruncated = true;
            }
          } catch {}
        }
      }
      // For huge Git repositories exceeding the 640-entry BFS cap, fold git porcelain dirty state + dirty file mtimes
      if (scanTruncated && hasGit) {
        try {
          const gst = await execFileAsync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], {
            cwd: resolvedRoot,
            timeout: 2500,
            windowsHide: true,
            maxBuffer: 2 * 1024 * 1024
          });
          const out = String(gst.stdout || '');
          hasher.update('git_status:\n' + out);
          for (const line of out.split(/\r?\n/).slice(0, 64)) {
            const rel = line.slice(3).trim();
            if (!rel) continue;
            const targetRel = rel.includes(' -> ') ? rel.split(' -> ').pop().trim() : rel;
            try {
              const dst = await stat(join(resolvedRoot, targetRel));
              hasher.update(`dirty:${targetRel}:${Math.round(dst.mtimeMs || 0)}:${dst.size || 0}\n`);
            } catch {}
          }
        } catch {}
      }
      return `${maxMtime}:${gitSig}:${fileCount}:${hasher.digest('hex').slice(0, 16)}`;
    } catch {
      return '0';
    }
  })().finally(() => {
    inflightMtimeProbes.delete(memoKey);
  });
  inflightMtimeProbes.set(memoKey, probePromise);
  return probePromise;
}

function createSemaphore(limit = 2) {
  const cap = Math.max(1, Math.round(Number(limit) || 2));
  let active = 0;
  const waiters = [];
  const release = () => {
    active = Math.max(0, active - 1);
    while (waiters.length && active < cap) {
      const next = waiters.shift();
      if (next && !next.done) {
        next.done = true;
        active++;
        next.resolve();
      }
    }
  };
  return async function withSlot(signal, fn) {
    if (signal?.aborted) throw signal.reason || Object.assign(Error('操作已取消'), { code: 'subagent_cancelled' });
    if (active < cap) {
      active++;
    } else {
      await new Promise((resolve, reject) => {
        const entry = { done: false, resolve };
        const onAbort = () => {
          if (entry.done) return;
          entry.done = true;
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(signal.reason || Object.assign(Error('操作已取消'), { code: 'subagent_cancelled' }));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        entry.resolve = () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        };
        waiters.push(entry);
      });
    }
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

async function runWithConcurrency(items, limit, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function createSubagentManager({
  runtimeDir,
  swarmBoard = null,
  callTool,
  listTools,
  fetchImpl = globalThis.fetch,
  useDpapi = process.platform === 'win32',
  onEmitEvent = null
} = {}) {
  const profileStore = createSubagentProfileStore({ runtimeDir, useDpapi });
  const cardStudio = createCardStudioController({ runtimeDir, profileStore, fetchImpl });
  const extMcpPath = join(runtimeDir, 'state', 'mcp-servers.json');
  const runs = new Map(); // runId -> record
  const activeControllers = new Map(); // runId -> AbortController
  const readonlyCache = new Map(); // hash -> { at, mtimeStamp, result }
  const webFlashFallbackSemaphore = createSemaphore(2);

  function pruneOldRuns() {
    if (runs.size <= MAX_HISTORY_RUNS) return;
    const keys = [...runs.keys()];
    for (let i = 0; i < keys.length - MAX_HISTORY_RUNS; i++) {
      const k = keys[i];
      if (!activeControllers.has(k)) runs.delete(k);
    }
  }

  function snapshotRun(rec) {
    if (!rec) return null;
    return {
      run_id: rec.run_id,
      status: rec.status,
      role: rec.role,
      backend: rec.backend,
      task_preview: rec.task_preview,
      round: rec.round || 0,
      max_rounds: rec.max_rounds,
      current_tool: rec.current_tool || '',
      tokens_used: rec.tokens_used || 0,
      started_at: rec.started_at,
      finished_at: rec.finished_at || null,
      elapsed_ms: rec.finished_at ? (rec.finished_at - rec.started_at) : (Date.now() - rec.started_at),
      ...(rec.result ? { result: rec.result } : {}),
      ...(rec.error ? { error: rec.error } : {})
    };
  }

  // Lightweight metadata snapshot for action:"list" (avoids dumping full summaries & tool_traces and triggering spill).
  function snapshotRunSummary(rec) {
    if (!rec) return null;
    const sum = typeof rec.result?.summary === 'string' ? rec.result.summary : '';
    return {
      run_id: rec.run_id,
      status: rec.status,
      role: rec.role,
      backend: rec.backend,
      task_preview: rec.task_preview,
      round: rec.round || 0,
      max_rounds: rec.max_rounds,
      current_tool: rec.current_tool || '',
      tokens_used: rec.tokens_used || 0,
      elapsed_ms: rec.finished_at ? (rec.finished_at - rec.started_at) : (Date.now() - rec.started_at),
      ok: rec.result ? Boolean(rec.result.ok) : (rec.status === 'running' ? null : false),
      ...(sum ? { summary_preview: sum.slice(0, 160), summary_chars: sum.length } : {}),
      ...(rec.error ? { error: String(rec.error).slice(0, 160) } : {})
    };
  }

  async function runViaWebFlash({
    runId, task, role, allowedTools, maxRounds, timeoutMs, outputSchema, projectRoot, meta, signal, preferredModel,
    readOnlyTurn = false, requestedWorktree = false, autoApply = true
  }) {
    if (!swarmBoard || typeof swarmBoard.handleAction !== 'function') {
      throw Error('当前服务未挂载 SwarmBoard，无法启动网页子代理');
    }
    const isReadOnly = Boolean(readOnlyTurn || role === 'research');
    if (requestedWorktree && !isReadOnly && !projectRoot) {
      throw Object.assign(
        Error('请求了 Git Worktree 独立工作树隔离，但当前未绑定项目目录（project_root），已中止任务以保护主工作区。'),
        { code: 'worktree_isolation_failed' }
      );
    }
    const workspaceMode = isReadOnly
      ? 'inherit'
      : (requestedWorktree ? 'worktree' : 'lease');
    const startedAt = Date.now();
    const sessionMeta = meta && typeof meta === 'object' ? meta : {};
    const chatTabId = Number.isInteger(sessionMeta.chat_tab_id) ? sessionMeta.chat_tab_id : null;
    const chatRoute = (typeof sessionMeta.chat_route === 'string' && sessionMeta.chat_route.trim())
      ? sessionMeta.chat_route.trim()
      : (typeof sessionMeta.chat_session_id === 'string' && sessionMeta.chat_session_id.startsWith('chat:')
        ? sessionMeta.chat_session_id.slice(5)
        : null);
    const browserInstance = typeof sessionMeta.browser_instance === 'string' && sessionMeta.browser_instance.trim()
      ? sessionMeta.browser_instance.trim()
      : null;
    const windowId = Number.isInteger(sessionMeta.window_id) && sessionMeta.window_id >= 0
      ? sessionMeta.window_id
      : null;
    const parentRunId = typeof sessionMeta.run_id === 'string' && sessionMeta.run_id.trim()
      ? sessionMeta.run_id.trim()
      : null;
    const routingArgs = {
      ...(browserInstance ? { browser_instance: browserInstance } : {}),
      ...(windowId !== null ? { window_id: windowId } : {}),
      ...(chatTabId !== null ? { chat_tab_id: chatTabId } : {}),
      ...(chatRoute ? { chat_route: chatRoute } : {}),
      ...(parentRunId ? { run_id: parentRunId } : {})
    };
    const caller = {
      ...sessionMeta,
      ...routingArgs,
      project_root: projectRoot || sessionMeta.project_root || ''
    };
    const workerName = 'sub1';
    const created = await swarmBoard.handleAction('create', {
      title: `Subagent(${role}): ${String(task || '').slice(0, 40)}`,
      goal: String(task || '').slice(0, 200),
      preferred_model: preferredModel,
      ephemeral_subagent: true,
      ...routingArgs,
      ...(projectRoot ? { project_root: projectRoot } : {})
    }, caller);
    if (!created?.ok || !created?.swarm_id) {
      throw Error(created?.error || '创建临时子代理蜂群失败');
    }
    const swarmId = created.swarm_id;
    try {
      const brief = buildWebFlashBrief({
        runId, task, role, allowedTools,
        maxRounds: Number(maxRounds) > 0 ? maxRounds : 20,
        outputSchema,
        readOnly: isReadOnly
      });
      const spawned = await swarmBoard.handleAction('spawn', {
        swarm_id: swarmId,
        name: workerName,
        role: `subagent-${role}`,
        brief,
        workspace: workspaceMode,
        ...(workspaceMode === 'lease' ? { owned_paths: ['**'] } : {}),
        preferred_model: preferredModel,
        ...routingArgs,
        ...(projectRoot ? { project_root: projectRoot } : {}),
        ...(isReadOnly ? { read_only: true } : {})
      }, caller);
      if (!spawned?.ok) {
        if (workspaceMode === 'worktree') {
          throw Object.assign(Error(spawned?.error || '创建网页子代理 Git Worktree 失败'), { code: 'worktree_isolation_failed' });
        }
        throw Error(spawned?.error || '拉起网页子代理标签页失败');
      }

      const deadline = startedAt + timeoutMs;
      let cursor = Number(spawned.seq || spawned.brief_seq || spawned.head_seq || 0);
      let finalSummary = null;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw Object.assign(Error('网页子代理已取消'), { code: 'subagent_cancelled' });
        }
        const readRes = await swarmBoard.handleAction('read', {
          swarm_id: swarmId,
          since: cursor,
          limit: 20
        }, caller);
        const posts = Array.isArray(readRes?.posts) ? readRes.posts : [];
        for (const p of posts) {
          const s = Number(p?.seq);
          if (Number.isFinite(s) && s > cursor) cursor = s;
        }
        const summary = extractFinalPostSummary(posts, workerName);
        if (summary.post && summary.post.kind !== 'summary') {
          finalSummary = summary;
          break;
        }
        const st = await swarmBoard.handleAction('status', { swarm_id: swarmId }, caller);
        const member = Array.isArray(st?.members) ? st.members.find(m => m.name === workerName) : null;
        if (member && (['killed', 'stopped', 'failed', 'done'].includes(member.state) || member.done === true || member.completed === true)) {
          const allRead = await swarmBoard.handleAction('read', { swarm_id: swarmId, limit: 20 }, caller);
          finalSummary = extractFinalPostSummary(allRead?.posts || [], workerName);
          break;
        }
        if (member && member.state === 'blocked' && BRIEF_FAILURE_CODES.has(member.stop_reason)) {
          const allRead = await swarmBoard.handleAction('read', { swarm_id: swarmId, limit: 20 }, caller).catch(() => null);
          extractFinalPostSummary(allRead?.posts || [], workerName);
          throw Object.assign(Error(`网页子代理首轮启动失败 (${member.stop_reason})`), { code: member.stop_reason });
        }
        const sleepMs = Math.min(1200, Math.max(150, deadline - Date.now()));
        if (sleepMs > 0) {
          await delay(sleepMs, undefined, signal ? { signal } : undefined).catch(() => {});
        }
      }

      if (!finalSummary) {
        const allRead = await swarmBoard.handleAction('read', { swarm_id: swarmId, limit: 20 }, caller).catch(() => null);
        finalSummary = extractFinalPostSummary(allRead?.posts || [], workerName);
      }

      const completed = Boolean(finalSummary.text) && finalSummary.post.kind !== 'error';
      const warnings = finalSummary.text ? [] : ['网页子代理未在超时前返回 done 回执'];
      let worktreeMerge = null;
      if (workspaceMode === 'worktree' && completed && autoApply !== false) {
        const merged = await swarmBoard.handleAction('merge', {
          swarm_id: swarmId,
          name: workerName,
          strategy: 'patch'
        }, caller).catch(err => ({ ok: false, error: String(err?.message || err) }));
        worktreeMerge = merged;
        if (merged && merged.ok === false && merged.code !== 'no_changes') {
          warnings.push(`Worktree 补丁合入提示：${merged.error || merged.code}`);
        }
      }

      const text = finalSummary?.text || '网页子代理超时或未提交最终汇总。';
      return {
        ok: completed,
        partial: !finalSummary?.text,
        run_id: runId,
        backend_used: `web_flash:${preferredModel}`,
        role,
        swarm_id: swarmId,
        workspace_mode: workspaceMode,
        elapsed_ms: Date.now() - startedAt,
        summary: text.slice(0, 3600),
        ...(finalSummary?.structured ? { structured_data: finalSummary.structured } : {}),
        ...(worktreeMerge ? { worktree_merge: worktreeMerge } : {}),
        warnings
      };
    } finally {
      await swarmBoard.handleAction('kill', { swarm_id: swarmId, reason: 'subagent_finished' }, caller).catch(() => {});
    }
  }

  async function inferProjectRootFromTask(task) {
    const m = String(task || '').match(/(?:项目(?:目录|根目录)?|工作区|project_root)\s*[:：=]?\s*[`"'「“]?([A-Za-z]:[\\/][^\s`"'」”<>|?*，。；、！？)）\]]+)/i);
    if (!m) return '';
    try {
      const candidate = resolve(m[1]);
      if (candidate.length <= 3 || /^[a-z]:\\(?:windows|program files)/i.test(candidate)) return '';
      const st = await stat(candidate).catch(() => null);
      return st?.isDirectory() ? candidate : '';
    } catch {
      return '';
    }
  }

  const SUBAGENT_MUTATING_TOOLS = new Set([
    'office.apply_patch', 'office.code_patch', 'office.exec_pty', 'office.python_script',
    'office.deliver', 'office.fill_template', 'office.publish'
  ]);
  const SUBAGENT_TASK_READONLY_RE = /(?:只读|暂不修改|不要修改|严禁写入|不修改原文件|\bread[- ]only\b)/i;
  const SUBAGENT_TASK_WRITE_RE = /(?:修改|写入|编辑|创建|新建|打包|补丁|初始化|保存并导出|apply_patch|write_text|save_project|"action"\s*:\s*"(?:init|pack|save_project)"|action:\s*['"](?:init|pack|save_project)['"])/i;

  async function executeSingleRun(args = {}, signal = null, meta = null) {
    const task = String(args.task || '').trim();
    if (!task) return { ok: false, error: '请提供明确的 subagent task 描述' };

    const rawProjectRoot = String(args.project_root || meta?.project_root || '').trim();
    const projectRoot = rawProjectRoot || await inferProjectRootFromTask(task);
    const customAgents = await discoverCustomAgents(projectRoot).catch(() => []);
    const reqAgentKey = String(args.agent || args.role || '').trim().toLowerCase();
    const matchedAgent = reqAgentKey
      ? customAgents.find(a => a.slug.toLowerCase() === reqAgentKey || a.name.toLowerCase() === reqAgentKey)
      : null;

    const hasExplicitRole = typeof args.role === 'string' && args.role.trim().length > 0;
    const roleNorm = matchedAgent
      ? { role: matchedAgent.role, normalized: false, unknown: false, original: reqAgentKey }
      : normalizeSubagentRole(args.role || 'research');
    let role = roleNorm.role;
    const explicitMaxRounds = Number(args.max_rounds || matchedAgent?.max_rounds);
    const hasExplicitMaxRounds = Number.isFinite(explicitMaxRounds) && explicitMaxRounds > 0;
    const explicitTimeoutSec = Number(args.timeout_seconds);
    const hasExplicitTimeout = Number.isFinite(explicitTimeoutSec) && explicitTimeoutSec > 0;
    const hasExplicitAllowedTools = (Array.isArray(args.allowed_tools) && args.allowed_tools.length > 0)
      || Boolean(matchedAgent?.tools?.length);
    let allowedTools = Array.isArray(args.allowed_tools) && args.allowed_tools.length
      ? normalizeSubagentToolNames(args.allowed_tools)
      : (matchedAgent?.tools?.length ? normalizeSubagentToolNames(matchedAgent.tools) : defaultAllowedToolsForRole(role));
    if (!hasExplicitRole && !matchedAgent && args.read_only !== true && !meta?.read_only_turn) {
      const hasMutatingTool = hasExplicitAllowedTools && allowedTools.some(t => SUBAGENT_MUTATING_TOOLS.has(t));
      const looksLikeWriteTask = !SUBAGENT_TASK_READONLY_RE.test(task) && SUBAGENT_TASK_WRITE_RE.test(task);
      if (hasMutatingTool || looksLikeWriteTask) {
        role = 'executor';
        if (!hasExplicitAllowedTools) allowedTools = defaultAllowedToolsForRole('executor');
      }
    }
    const outputSchema = typeof args.output_schema === 'string'
      ? args.output_schema
      : (args.output_schema && typeof args.output_schema === 'object' ? JSON.stringify(args.output_schema) : '');

    const pubCfg = await profileStore.getPublicConfig();
    const preferredModel = pubCfg.web_flash_model || String(args.preferred_model || '').trim() || 'Flash';
    const roleBoundTarget = String(pubCfg.role_profiles?.[role] || '').trim();
    const roleForcesWebFlash = !args.profile && !matchedAgent?.profile && roleBoundTarget.toLowerCase() === 'web_flash';
    const reqBackend = String(
      args.backend || (roleForcesWebFlash ? 'web_flash' : (pubCfg.default_backend || 'auto'))
    ).trim().toLowerCase();
    const reqProfileId = String(args.profile || matchedAgent?.profile || '').trim();
    const requireVision = Boolean(args.requires_vision);

    let chosenBackend = reqBackend;
    let runtimeCandidates = [];
    let runtimeProfile = null;
    const requireTools = role === 'executor' || role === 'code';
    if (reqBackend === 'openai_compat') {
      runtimeCandidates = await profileStore.resolveRuntimeProfileCandidates(reqProfileId, { requireVision, requireTools, role });
      runtimeProfile = runtimeCandidates[0] || null;
      if (!runtimeProfile) {
        const avail = (pubCfg.profiles || []).filter(p => p.enabled !== false).map(p => `${p.name} (${p.model})`).join('、');
        return {
          ok: false,
          code: 'subagent_profile_missing',
          available_profiles: (pubCfg.profiles || []).filter(p => p.enabled !== false).map(p => ({ id: p.id, name: p.name, model: p.model })),
          error: reqProfileId
            ? `未找到已启用的 OpenAI 兼容档案 "${reqProfileId}"。当前已启用：${avail || '无'}。`
            : '尚未配置或启用任何 OpenAI 兼容模型档案，请在设置面板「子代理」中添加或启用，或改用 backend:"web_flash"。'
        };
      }
    } else if (reqBackend === 'auto') {
      runtimeCandidates = await profileStore.resolveRuntimeProfileCandidates(reqProfileId, { requireVision, requireTools, role });
      runtimeProfile = runtimeCandidates[0] || null;
      chosenBackend = runtimeProfile ? 'openai_compat' : 'web_flash';
    } else if (reqBackend !== 'web_flash') {
      return { ok: false, error: `不支持的 subagent backend: ${reqBackend}（可选 auto / web_flash / openai_compat）` };
    }

    // Short-lived read-only result cache (keyed by backend/profile/model + 2-level project mtime stamp)
    const cacheEligible = role === 'research' && args.no_cache !== true && args.async !== true;
    let cacheKey = '';
    let mtimeStamp = '0';
    if (cacheEligible) {
      mtimeStamp = await computeProjectMtimeStamp(projectRoot);
      const effectiveModel = chosenBackend === 'openai_compat'
        ? (runtimeProfile?.model || '')
        : preferredModel;
      cacheKey = createHash('sha256')
        .update(JSON.stringify({
          role,
          task,
          projectRoot,
          allowedTools: [...allowedTools].sort(),
          outputSchema,
          backend: chosenBackend,
          profile: runtimeProfile?.id || '',
          model: effectiveModel
        }))
        .digest('hex');
      const hit = readonlyCache.get(cacheKey);
      if (hit && hit.mtimeStamp === mtimeStamp && (Date.now() - hit.at) < READONLY_CACHE_TTL_MS) {
        return { ...hit.result, cached: true };
      }
    }

    const isOpenAICompat = chosenBackend === 'openai_compat';
    const defaultOpenAIRounds = (role === 'research' || role === 'extract')
      ? 16
      : (role === 'verify' ? 20 : (role === 'code' ? 48 : (role === 'executor' ? 80 : 28)));
    const maxRounds = isOpenAICompat
      ? (hasExplicitMaxRounds ? Math.max(1, Math.min(500, Math.round(explicitMaxRounds))) : defaultOpenAIRounds)
      : Math.max(1, Math.min(60, Math.round(hasExplicitMaxRounds ? explicitMaxRounds : 20)));
    const timeoutMs = isOpenAICompat
      ? Math.max(15000, Math.min(3600000, Math.round((hasExplicitTimeout ? explicitTimeoutSec : 600) * 1000)))
      : Math.max(15000, Math.min(600000, Math.round((hasExplicitTimeout ? explicitTimeoutSec : 480) * 1000)));

    const runId = makeRunId();
    const ctl = new AbortController();
    activeControllers.set(runId, ctl);
    const combinedSignal = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;

    const record = {
      run_id: runId,
      status: 'running',
      role,
      backend: chosenBackend === 'openai_compat' ? `openai_compat:${runtimeProfile.id}` : `web_flash:${preferredModel}`,
      task_preview: task.slice(0, 140),
      round: 0,
      max_rounds: maxRounds,
      current_tool: '',
      tokens_used: 0,
      started_at: Date.now(),
      finished_at: null,
      result: null,
      error: null
    };
    runs.set(runId, record);
    pruneOldRuns();
    onEmitEvent?.({ type: 'subagent_started', ...snapshotRun(record) });

    const workPromise = (async () => {
      try {
        let res;
        let fellBackToWebFlash = false;
        const subReadOnlyTurn = Boolean(meta?.read_only_turn || args.read_only || matchedAgent?.read_only === true);
        const requestedWorktree = (args.workspace === 'worktree' || args.isolate_worktree === true || matchedAgent?.workspace === 'worktree')
          && !subReadOnlyTurn;
        if (chosenBackend === 'openai_compat') {
          if (requestedWorktree && !projectRoot) {
            throw Object.assign(
              Error('请求了 Git Worktree 独立工作树隔离，但当前未绑定项目目录（project_root），已中止任务以保护主工作区。'),
              { code: 'worktree_isolation_failed' }
            );
          }
          const wtHandle = requestedWorktree ? await prepareGitWorktree(projectRoot, runId) : null;
          if (requestedWorktree && !wtHandle) {
            throw Object.assign(
              Error('无法创建 Git Worktree 独立工作树（请确认项目为已初始化且包含至少一次提交的 Git 仓库），已中止任务以避免回退污染主目录。'),
              { code: 'worktree_isolation_failed' }
            );
          }
          const effectiveRoot = wtHandle ? wtHandle.wtDir : projectRoot;
          const effectiveCallTool = wtHandle ? wrapCallToolForWorktree(callTool, projectRoot, wtHandle.wtDir) : callTool;
          const failoverPool = (args.no_failover === true || !runtimeCandidates.length)
            ? [runtimeProfile]
            : runtimeCandidates;
          const failoverWarnings = [];
          try {
            let lastApiErr = null;
            for (let cIdx = 0; cIdx < failoverPool.length; cIdx++) {
              const candidateProfile = failoverPool[cIdx];
              const leftMs = timeoutMs - (Date.now() - record.started_at);
              if (cIdx > 0 && (combinedSignal.aborted || leftMs < 12000)) break;
              record.backend = `openai_compat:${candidateProfile.id}`;
              try {
                res = await runOpenAICompatSubagent({
                  runId,
                  task,
                  role,
                  agentName: matchedAgent?.name || '',
                  customPrompt: matchedAgent?.prompt || '',
                  profile: candidateProfile,
                  allowedTools,
                  includeExternalMcp: !hasExplicitAllowedTools && role === 'executor',
                  maxRounds,
                  timeoutMs: Math.max(12000, leftMs),
                  outputSchema,
                  projectRoot: effectiveRoot,
                  readOnlyTurn: Boolean(meta?.read_only_turn || args.read_only || matchedAgent?.read_only === true),
                  economyReceipts: pubCfg.economy_receipts !== false,
                  imageOutputDir: join(runtimeDir, 'office-jobs', 'subagent-images'),
                  meta: wtHandle ? { ...(meta || {}), project_root: wtHandle.wtDir } : meta,
                  callTool: effectiveCallTool,
                  listTools,
                  signal: combinedSignal,
                  fetchImpl,
                  onProgress: ev => {
                    if (ev?.round) record.round = ev.round;
                    if (ev?.tool) record.current_tool = ev.tool;
                    onEmitEvent?.({ type: 'subagent_progress', ...ev });
                  }
                });
                lastApiErr = null;
                break;
              } catch (candErr) {
                lastApiErr = candErr;
                const nextCand = failoverPool[cIdx + 1];
                if (nextCand && !combinedSignal.aborted) {
                  failoverWarnings.push(
                    `模型 ${candidateProfile.name} 调用异常（${String(candErr?.message || candErr).slice(0, 100)}），已自动顺延切换至已启用模型 ${nextCand.name}`
                  );
                }
              }
            }
            if (lastApiErr) throw lastApiErr;
            if (failoverWarnings.length) {
              res.warnings = [...failoverWarnings, ...(res.warnings || [])];
              res.failover_used = true;
            }
            if (res?.usage?.total_tokens) record.tokens_used = res.usage.total_tokens;
            if (wtHandle) {
              const isCompleteSuccess = Boolean(res?.ok === true && !res?.partial);
              const allowAutoApply = Boolean(args.auto_apply_worktree === true && isCompleteSuccess);
              const wtOut = await wtHandle.collectAndCleanup({ autoApply: allowAutoApply });
              res.worktree_isolated = true;
              res.worktree_changed_files = wtOut.changedFiles;
              if (wtOut.diff) res.worktree_diff = wtOut.diff;
              if (wtOut.diffTruncated) res.worktree_diff_truncated = true;
              if (args.auto_apply_worktree === true) {
                res.worktree_applied = wtOut.applied;
                if (!isCompleteSuccess && wtOut.changedFiles.length > 0) {
                  res.worktree_skipped_partial = true;
                  res.warnings = [
                    ...(res.warnings || []),
                    '子代理未完整收敛（达到轮次/超时/错误熔断上限），已阻止不完整成果自动合入主工作区，请审阅 worktree_diff 后按需手工应用。'
                  ];
                } else if (wtOut.applyError) {
                  res.warnings = [...(res.warnings || []), `Worktree 补丁合入提示：${wtOut.applyError}`];
                }
              }
            }
          } catch (err) {
            if (wtHandle) await wtHandle.collectAndCleanup({ autoApply: false }).catch(() => {});
            const canFallback = reqBackend === 'auto' && pubCfg.fallback_to_web_flash && swarmBoard && !combinedSignal.aborted && err?.code !== 'worktree_isolation_failed';
            if (!canFallback) throw err;
            const elapsedMs = Date.now() - record.started_at;
            if (timeoutMs - elapsedMs < 15000) {
              throw Error(`OpenAI 兼容接口失败且剩余超时预算不足（已耗 ${Math.round(elapsedMs / 1000)}s），取消网页模型回退：${String(err?.message || err).slice(0, 140)}`);
            }
            const remainingTimeoutMs = Math.min(timeoutMs - elapsedMs, 480000);
            fellBackToWebFlash = true;
            record.backend = `web_flash:${preferredModel}`;
            res = await webFlashFallbackSemaphore(combinedSignal, () => {
              const afterQueueLeft = timeoutMs - (Date.now() - record.started_at);
              if (afterQueueLeft < 15000) {
                throw Error(`回退网页模型排队后剩余超时预算不足（剩余 ${Math.max(0, Math.round(afterQueueLeft / 1000))}s），已中止回退`);
              }
              const afterQueueRemaining = Math.min(afterQueueLeft, remainingTimeoutMs);
              return runViaWebFlash({
                runId, task, role, allowedTools, maxRounds, timeoutMs: afterQueueRemaining, outputSchema, projectRoot, meta,
                signal: combinedSignal,
                preferredModel,
                readOnlyTurn: subReadOnlyTurn,
                requestedWorktree,
                autoApply: args.auto_apply !== false
              });
            });
            res.warnings = [
              `OpenAI 兼容接口调用失败已自动回退网页模型 ${preferredModel}：${String(err?.message || err).slice(0, 140)}`,
              ...(res.warnings || [])
            ];
          }
        } else {
          res = await runViaWebFlash({
            runId, task, role, allowedTools, maxRounds, timeoutMs, outputSchema, projectRoot, meta,
            signal: combinedSignal,
            preferredModel,
            readOnlyTurn: subReadOnlyTurn,
            requestedWorktree,
            autoApply: args.auto_apply !== false
          });
        }
        if (combinedSignal.aborted || record.status === 'cancelled') {
          record.status = 'cancelled';
        } else {
          record.status = res.ok ? 'completed' : 'failed';
        }
        record.finished_at = record.finished_at || Date.now();
        record.result = res;
        if (cacheEligible && !fellBackToWebFlash && res.ok && !res.partial) {
          readonlyCache.set(cacheKey, { at: Date.now(), mtimeStamp, result: res });
          if (readonlyCache.size > READONLY_CACHE_MAX) {
            const oldest = readonlyCache.keys().next().value;
            if (oldest) readonlyCache.delete(oldest);
          }
        }
        onEmitEvent?.({ type: 'subagent_finished', ...snapshotRun(record) });
        return res;
      } catch (err) {
        record.status = combinedSignal.aborted ? 'cancelled' : 'failed';
        record.finished_at = Date.now();
        record.error = String(err?.message || err);
        onEmitEvent?.({ type: 'subagent_failed', ...snapshotRun(record) });
        return {
          ok: false,
          run_id: runId,
          status: record.status,
          backend_used: record.backend,
          ...(typeof err?.code === 'string' ? { code: err.code } : {}),
          ...(err?.code === 'worker_model_unavailable' ? { requested_model: preferredModel } : {}),
          error: record.error
        };
      } finally {
        activeControllers.delete(runId);
      }
    })();

    if (args.async === true) {
      void workPromise.catch(() => {});
      return {
        ok: true,
        async: true,
        run_id: runId,
        status: 'running',
        backend: record.backend,
        hint: `子代理已在后台启动，可用 office.subagent({action:"status",run_id:"${runId}"}) 查询进度或等待完成。`
      };
    }

    return workPromise;
  }

  async function executeFanOut(args = {}, signal = null, meta = null) {
    const inputTasks = Array.isArray(args.tasks) ? args.tasks : [];
    const droppedTasks = Math.max(0, inputTasks.length - MAX_FANOUT_TASKS);
    const rawTasks = inputTasks
      .slice(0, MAX_FANOUT_TASKS)
      .map(item => (typeof item === 'string' ? { task: item } : (item && typeof item === 'object' ? item : { task: '' })));
    if (!rawTasks.length) return { ok: false, error: 'tasks 数组不能为空' };

    const pubCfg = await profileStore.getPublicConfig();
    const hasOpenAI = Boolean(await profileStore.resolveRuntimeProfile(args.profile || ''));
    const requestedBackend = String(args.backend || pubCfg.default_backend || 'auto').trim().toLowerCase();
    const usesWebFlash = requestedBackend === 'web_flash' || (requestedBackend === 'auto' && !hasOpenAI);

    // Protect Gemini Web account from 429: web_flash defaults to 2 (hard cap 4); openai_compat defaults to 3 (hard cap 8).
    const defaultConc = usesWebFlash ? 2 : 3;
    const hardMaxConc = usesWebFlash ? 4 : 8;
    const concurrency = Math.max(1, Math.min(hardMaxConc, Math.round(Number(args.max_concurrency) || defaultConc)));

    // Dynamic per-task summary budget: smaller fan-outs preserve full conclusions without chopping mid-sentence.
    const summaryCap = rawTasks.length <= 2 ? 3600 : (rawTasks.length <= 4 ? 3000 : (rawTasks.length <= 8 ? 2000 : 1400));

    const startedAt = Date.now();
    const outerTimeoutSec = Number(args.timeout_seconds);
    const outerBudgetSec = Number.isFinite(outerTimeoutSec) && outerTimeoutSec > 20 ? outerTimeoutSec : 480;
    // Per-child soft timeout leaves 10s headroom so one slow child never aborts completed sibling results!
    const defaultChildTimeoutSec = Math.max(25, Math.min(outerBudgetSec - 10, 300));

    const items = await runWithConcurrency(rawTasks, concurrency, async (item, idx) => {
      const reqItemSec = Number(item.timeout_seconds);
      const childSec = Number.isFinite(reqItemSec) && reqItemSec >= 15
        ? Math.min(outerBudgetSec - 8, reqItemSec)
        : defaultChildTimeoutSec;
      const childCtl = new AbortController();
      const childTimer = setTimeout(() => childCtl.abort(Object.assign(Error(`子任务 ${item.id || idx + 1} 超时 (${childSec}s)`), { code: 'subagent_child_timeout' })), childSec * 1000);
      const childSignal = signal ? AbortSignal.any([signal, childCtl.signal]) : childCtl.signal;
      const subArgs = {
        ...args,
        tasks: undefined,
        async: false,
        task: item.task,
        role: item.role || args.role || 'research',
        backend: item.backend || args.backend || pubCfg.default_backend || 'auto',
        profile: item.profile || args.profile || '',
        allowed_tools: item.allowed_tools || args.allowed_tools,
        max_rounds: item.max_rounds ?? args.max_rounds,
        timeout_seconds: childSec,
        output_schema: item.output_schema || args.output_schema,
        requires_vision: item.requires_vision ?? args.requires_vision
      };
      try {
        const res = await executeSingleRun(subArgs, childSignal, meta);
        const rawSummary = String(res?.summary || res?.error || '');
        const truncated = rawSummary.length > summaryCap;
        const finalSummary = truncated
          ? `${rawSummary.slice(0, summaryCap)}\n…[已截断 ${rawSummary.length - summaryCap} 字，完整结论见 subagent({action:"status",run_id:"${res?.run_id || ''}"})]`
          : rawSummary;
        return {
          index: idx,
          id: item.id || `task_${idx + 1}`,
          run_id: res?.run_id || null,
          ok: Boolean(res?.ok),
          cached: Boolean(res?.cached),
          backend_used: res?.backend_used || '',
          rounds_used: res?.rounds_used || 0,
          summary: finalSummary,
          ...(res?.code ? { code: res.code } : {}),
          ...(!res?.ok && res?.error ? { error: res.error } : {}),
          ...(truncated ? { summary_truncated: true, summary_chars: rawSummary.length } : {}),
          ...(res?.structured_data ? { structured_data: res.structured_data } : {})
        };
      } catch (err) {
        return {
          index: idx,
          id: item.id || `task_${idx + 1}`,
          run_id: null,
          ok: false,
          timed_out: childCtl.signal.aborted && !signal?.aborted,
          error: String(err?.message || err).slice(0, 300),
          summary: ''
        };
      } finally {
        clearTimeout(childTimer);
      }
    });

    const succeeded = items.filter(x => x.ok).length;
    const warnings = droppedTasks > 0
      ? [`tasks 共 ${inputTasks.length} 项，超出单批上限 ${MAX_FANOUT_TASKS}，已忽略最后 ${droppedTasks} 项`]
      : [];
    return {
      ok: succeeded > 0,
      partial: succeeded > 0 && succeeded < items.length,
      batch: true,
      concurrency_used: concurrency,
      total: items.length,
      succeeded,
      failed: items.length - succeeded,
      elapsed_ms: Date.now() - startedAt,
      ...(warnings.length ? { warnings } : {}),
      results: items
    };
  }

  async function compactMemoHeadless(args = {}) {
    const pubCfg = await profileStore.getPublicConfig();
    if (!pubCfg.use_for_compaction && args.force !== true) {
      return { ok: false, skipped: true, reason: 'compaction_disabled' };
    }
    const profile = await profileStore.resolveRuntimeProfile(args.profile || '');
    if (!profile) {
      return { ok: false, skipped: true, reason: 'no_openai_profile' };
    }
    const transcript = String(args.transcript || '').trim();
    if (!transcript) {
      return { ok: false, error: 'transcript 不能为空' };
    }
    const endpoint = profile.base_url.endsWith('/chat/completions')
      ? profile.base_url
      : `${profile.base_url}/chat/completions`;
    const headers = { 'content-type': 'application/json' };
    if (profile.api_key) headers.authorization = `Bearer ${profile.api_key}`;

    const prompt = [
      '请将以下对话与工具回执记录压缩为严格 JSON 交接摘要，仅输出 JSON 对象，包含 5 个数组字段：',
      'constraints（硬约束与用户要求）、facts（已核实事实/路径/关键数值）、dead_ends（已证实无效路径）、decisions（已确定决策）、next（下一步待办）。',
      '每条不超过 120 字，总条数不超过 22 条，严禁编造原文中不存在的数字或路径。',
      '--- 原文开始 ---',
      transcript.slice(0, 60000),
      '--- 原文结束 ---'
    ].join('\n');

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 25000);
    const started = Date.now();
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal: ctl.signal,
        body: JSON.stringify({
          model: profile.model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 1800,
          temperature: 0.1
        })
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      const data = JSON.parse(text);
      const rawContent = String(data?.choices?.[0]?.message?.content || '').trim();
      const jsonMatch = rawContent.match(/```json\s*([\s\S]*?)```/i);
      const parsed = JSON.parse((jsonMatch ? jsonMatch[1] : rawContent).trim());
      return {
        ok: true,
        backend_used: `openai_compat:${profile.id}`,
        elapsed_ms: Date.now() - started,
        memo: {
          constraints: Array.isArray(parsed.constraints) ? parsed.constraints.slice(0, 8) : [],
          facts: Array.isArray(parsed.facts) ? parsed.facts.slice(0, 8) : [],
          dead_ends: Array.isArray(parsed.dead_ends) ? parsed.dead_ends.slice(0, 6) : [],
          decisions: Array.isArray(parsed.decisions) ? parsed.decisions.slice(0, 6) : [],
          next: Array.isArray(parsed.next) ? parsed.next.slice(0, 6) : []
        }
      };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  // External MCP config management (<runtimeDir>/state/mcp-servers.json)
  async function loadExtMcpRaw() {
    try {
      const raw = await readFile(extMcpPath, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      return {
        enabled: parsed?.enabled !== false,
        mcpServers: (parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers))
          ? parsed.mcpServers
          : {}
      };
    } catch {
      return { enabled: true, mcpServers: {} };
    }
  }

  async function handleExtMcpControl(method, args = {}) {
    if (method === 'ext_mcp_get_config') {
      const cfg = await loadExtMcpRaw();
      const servers = Object.entries(cfg.mcpServers).map(([name, def]) => ({
        name,
        enabled: def?.enabled !== false,
        transport: def?.transport || (def?.url ? 'http' : 'stdio'),
        command: def?.command || '',
        args: Array.isArray(def?.args) ? def.args : [],
        url: def?.url || '',
        read_only: def?.read_only === true
      }));
      return { ok: true, enabled: cfg.enabled, path: extMcpPath, servers };
    }
    if (method === 'ext_mcp_set_enabled') {
      const cfg = await loadExtMcpRaw();
      cfg.enabled = args.enabled !== false;
      await atomicWriteJson(extMcpPath, cfg);
      return handleExtMcpControl('ext_mcp_get_config');
    }
    if (method === 'ext_mcp_upsert_server') {
      const name = String(args.name || '').trim().toLowerCase();
      if (!SERVER_NAME_RE.test(name)) {
        return { ok: false, error: 'MCP 名称须为 1-32 位字母/数字/下划线/连字符' };
      }
      const transport = String(args.transport || (args.url ? 'http' : 'stdio')).trim().toLowerCase();
      if (transport !== 'stdio' && transport !== 'http') {
        return { ok: false, error: 'transport 仅支持 stdio 或 http' };
      }
      const entry = {
        enabled: args.enabled !== false,
        transport,
        read_only: Boolean(args.read_only)
      };
      if (transport === 'stdio') {
        const cmd = String(args.command || '').trim();
        if (!cmd) return { ok: false, error: 'stdio 模式必须填写 command（如 npx / python / node）' };
        entry.command = cmd;
        entry.args = Array.isArray(args.args)
          ? args.args.map(String)
          : String(args.args || '').trim().split(/\s+/).filter(Boolean);
        if (args.cwd && typeof args.cwd === 'string') entry.cwd = args.cwd.trim();
      } else {
        const url = String(args.url || '').trim();
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'http 模式必须填写合法的 http(s):// URL' };
        entry.url = url;
      }
      const cfg = await loadExtMcpRaw();
      cfg.mcpServers[name] = entry;
      await atomicWriteJson(extMcpPath, cfg);
      return handleExtMcpControl('ext_mcp_get_config');
    }
    if (method === 'ext_mcp_delete_server') {
      const name = String(args.name || '').trim().toLowerCase();
      const cfg = await loadExtMcpRaw();
      delete cfg.mcpServers[name];
      await atomicWriteJson(extMcpPath, cfg);
      return handleExtMcpControl('ext_mcp_get_config');
    }
    return { ok: false, error: '未知外部 MCP 配置指令：' + method };
  }

  async function handleAction(args = {}, signal = null, meta = null) {
    const action = String(args?.action || 'run').trim().toLowerCase();
    if (!PUBLIC_SUBAGENT_ACTIONS.includes(action)) {
      return { ok: false, error: `不支持的 subagent action: ${action}（支持 ${PUBLIC_SUBAGENT_ACTIONS.join('/')}）` };
    }
    if (action === 'run') {
      if (Array.isArray(args.tasks) && args.tasks.length > 0) {
        return executeFanOut(args, signal, meta);
      }
      return executeSingleRun(args, signal, meta);
    }
    if (action === 'list') {
      return {
        ok: true,
        runs: [...runs.values()].slice(-20).reverse().map(snapshotRunSummary),
        hint: '完整结论与 tool_trace 请用 subagent({action:"status", run_id}) 查询。'
      };
    }
    const runId = String(args?.run_id || '').trim();
    if (!runId) return { ok: false, error: '请提供 run_id' };
    const rec = runs.get(runId);
    if (!rec) return { ok: false, error: `未找到子代理任务：${runId}` };
    if (action === 'status') {
      return { ok: true, ...snapshotRun(rec) };
    }
    if (action === 'cancel') {
      if (rec.status === 'completed' || rec.status === 'failed') {
        return { ok: true, run_id: runId, cancelled: false, already_finished: true, status: rec.status };
      }
      if (rec.status === 'cancelled') {
        return { ok: true, run_id: runId, cancelled: false, idempotent: true, status: 'cancelled' };
      }
      const ctl = activeControllers.get(runId);
      if (ctl) ctl.abort();
      rec.status = 'cancelled';
      rec.finished_at = rec.finished_at || Date.now();
      return { ok: true, run_id: runId, cancelled: Boolean(ctl), status: rec.status };
    }
    return { ok: false, error: '未知操作' };
  }

  async function handleCustomAgentControl(method, args = {}) {
    const projectRoot = String(args.project_root || '').trim();
    const home = process.env.GEMINI_OFFICE_GLOBAL_HOME
      ? resolve(process.env.GEMINI_OFFICE_GLOBAL_HOME)
      : homedir();
    if (method === 'subagent_list_custom_agents') {
      const agents = await discoverCustomAgents(projectRoot);
      return { ok: true, agents };
    }
    if (method === 'subagent_save_custom_agent') {
      const rawSlug = String(args.slug || args.name || '').trim().replace(/\s+/g, '-');
      if (!CUSTOM_AGENT_SLUG_RE.test(rawSlug)) {
        return { ok: false, error: '子代理标识须为 1-48 位中英文、数字、下划线或连字符' };
      }
      const scope = args.scope === 'project' && projectRoot ? 'project' : 'global';
      const targetDir = scope === 'project'
        ? join(resolve(projectRoot), '.gemini', 'agents')
        : join(home, '.gemini', 'agents');
      await mkdir(targetDir, { recursive: true });
      const filePath = join(targetDir, `${rawSlug}.md`);
      const md = serializeCustomAgentMarkdown({
        name: args.name || rawSlug,
        description: args.description || '',
        role: args.role || 'research',
        profile: args.profile || '',
        tools: Array.isArray(args.tools)
          ? args.tools
          : String(args.tools || '').split(/[,;\s]+/).map(s => s.trim()).filter(Boolean),
        read_only: typeof args.read_only === 'boolean' ? args.read_only : undefined,
        workspace: args.workspace === 'worktree' ? 'worktree' : 'inherit',
        max_rounds: Number(args.max_rounds) || 0,
        prompt: args.prompt || ''
      });
      await writeFile(filePath, md, 'utf8');
      return { ok: true, slug: rawSlug, scope, path: filePath, agents: await discoverCustomAgents(projectRoot) };
    }
    if (method === 'subagent_delete_custom_agent') {
      const rawSlug = String(args.slug || '').trim();
      if (!CUSTOM_AGENT_SLUG_RE.test(rawSlug)) return { ok: false, error: '子代理标识无效' };
      const scope = args.scope === 'project' && projectRoot ? 'project' : 'global';
      const targetDir = scope === 'project'
        ? join(resolve(projectRoot), '.gemini', 'agents')
        : join(home, '.gemini', 'agents');
      await unlink(join(targetDir, `${rawSlug}.md`)).catch(() => {});
      return { ok: true, slug: rawSlug, agents: await discoverCustomAgents(projectRoot) };
    }
    return { ok: false, error: '未知自定义子代理操作：' + method };
  }

  async function handleControl(method, args = {}) {
    if (method === 'subagent_get_config') return profileStore.getPublicConfig();
    if (method === 'subagent_save_config') return profileStore.updateSettings(args);
    if (method === 'subagent_upsert_profile') return profileStore.upsertProfile(args);
    if (method === 'subagent_set_profile_enabled') return profileStore.setProfileEnabled(args.id, args.enabled);
    if (method === 'subagent_delete_profile') return profileStore.deleteProfile(args.id);
    if (method === 'subagent_test_profile') return profileStore.testProfile(args, { fetchImpl });
    if (method === 'subagent_list_api_models') return profileStore.listApiModels(args, { fetchImpl });
    if (method === 'subagent_list_runs') return handleAction({ action: 'list' });
    if (method === 'subagent_cancel_run') return handleAction({ action: 'cancel', run_id: args.run_id });
    if (method === 'subagent_compact_memo') return compactMemoHeadless(args);
    if (method === 'subagent_list_custom_agents' || method === 'subagent_save_custom_agent' || method === 'subagent_delete_custom_agent') {
      return handleCustomAgentControl(method, args);
    }
    if (method.startsWith('ext_mcp_')) return handleExtMcpControl(method, args);
    if (method.startsWith('card_studio_')) return cardStudio.handleControl(method, args);
    return { ok: false, error: '未知 subagent 控制指令：' + method };
  }

  async function getCatalogSummary() {
    const cfg = await profileStore.getPublicConfig();
    const enabledProfiles = (cfg.profiles || []).filter(p => p.enabled !== false);
    const toolCand = await profileStore.resolveRuntimeProfile('', { role: 'executor', requireTools: true });
    return {
      default_backend: cfg.default_backend,
      default_profile: cfg.default_profile || '',
      tool_executor_profile: toolCand?.id || cfg.tool_executor_profile || '',
      tool_executor_model: toolCand?.model || '',
      tool_offload_mode: toolCand ? (cfg.tool_offload_mode || 'smart') : 'off',
      web_flash_model: cfg.web_flash_model || 'Flash',
      profiles: enabledProfiles
        .slice(0, 12)
        .map(p => ({
          id: p.id,
          name: p.name,
          model: p.model,
          tools: p.supports_tools !== false,
          vision: Boolean(p.supports_vision)
        }))
    };
  }

  return {
    profileStore,
    cardStudio,
    isEconomyReceipts: () => profileStore.isEconomyReceipts(),
    hasActiveWork: () => activeControllers.size > 0 || Boolean(cardStudio?.hasActiveJobs?.()),
    getCatalogSummary,
    handleAction,
    handleControl
  };
}
