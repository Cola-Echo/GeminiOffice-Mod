// Ephemeral localhost-only IPC Bridge Server for Python Code-Mode (`office_tools` SDK).
// Allows a single `office.python_script` invocation to orchestrate loops/filters across
// multiple local office tools while staying 100% inside policy.mjs & cua-risk-policy.json.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';

export const SDK_ALLOWED_TOOLS = Object.freeze(new Set([
  'office.files',
  'office.inspect',
  'office.inspect_many',
  'office.query',
  'office.lookup_records',
  'office.resolve_record',
  'office.code_context',
  'office.project_context',
  'office.git',
  'office.recent_files',
  'office.read_spill',
  'office.browser',
  'office.subagent',
  'office.deliver',
  'office.fill_template',
  'office.verify'
]));

const FORBIDDEN_TOOLS = new Set(['office.python_script', 'office.code_exec', 'office.exec_pty', 'office.swarm']);
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function extractText(mcpResult) {
  if (!mcpResult) return '';
  if (typeof mcpResult === 'string') return mcpResult;
  if (Array.isArray(mcpResult.content)) {
    return mcpResult.content
      .map(item => (typeof item === 'string' ? item : (item?.type === 'text' ? item.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  try { return JSON.stringify(mcpResult); } catch { return String(mcpResult); }
}

export function createSdkBridgeServer({ callTool } = {}) {
  if (typeof callTool !== 'function') {
    throw Error('createSdkBridgeServer requires a callTool(name, args, meta, signal) callback');
  }

  const sessions = new Map(); // token -> { projectRoot, readOnlyTurn, maxCalls, calls, expiresAt, meta }
  let server = null;
  let listenUrl = '';
  let startPromise = null;

  function findSession(authHeader) {
    const raw = String(authHeader || '');
    if (!raw.startsWith('Bearer ')) return null;
    const tok = raw.slice(7).trim();
    if (!tok) return null;
    for (const [key, sess] of sessions.entries()) {
      if (safeTokenEqual(key, tok)) {
        if (Date.now() > sess.expiresAt) {
          sessions.delete(key);
          return null;
        }
        return sess;
      }
    }
    return null;
  }

  async function handleRequest(req, res) {
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (req.method !== 'POST' || req.url !== '/call') {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      return;
    }

    const sess = findSession(req.headers.authorization);
    if (!sess) {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false, error: 'unauthorized_or_expired_sdk_token' }));
      return;
    }

    const chunks = [];
    let total = 0;
    try {
      for await (const ch of req) {
        total += ch.length;
        if (total > MAX_BODY_BYTES) {
          res.statusCode = 413;
          res.end(JSON.stringify({ ok: false, error: 'request_too_large' }));
          return;
        }
        chunks.push(ch);
      }
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: 'read_failed' }));
      return;
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
      return;
    }

    const rawTool = String(body?.tool || '').trim();
    const toolName = rawTool.includes('.') ? rawTool : `office.${rawTool}`;
    if (FORBIDDEN_TOOLS.has(toolName) || !SDK_ALLOWED_TOOLS.has(toolName)) {
      res.statusCode = 403;
      res.end(JSON.stringify({
        ok: false,
        error: `Python office_tools SDK 不允许调用工具 ${toolName}`
      }));
      return;
    }

    if (sess.calls >= sess.maxCalls) {
      res.statusCode = 429;
      res.end(JSON.stringify({
        ok: false,
        error: `单次 Python 脚本 SDK 调用次数已达上限（${sess.maxCalls} 次），已触发防死循环熔断`
      }));
      return;
    }
    sess.calls++;

    const toolArgs = (body?.args && typeof body.args === 'object' && !Array.isArray(body.args))
      ? { ...body.args }
      : {};
    if (sess.projectRoot && !toolArgs.project_root &&
        ['office.files', 'office.code_context', 'office.project_context', 'office.git', 'office.subagent'].includes(toolName)) {
      toolArgs.project_root = sess.projectRoot;
    }

    const subMeta = {
      ...(sess.meta && typeof sess.meta === 'object' ? sess.meta : {}),
      sdk_bridge: true,
      ...(sess.readOnlyTurn ? { read_only_turn: true } : {})
    };

    try {
      const mcpRes = await callTool(toolName, toolArgs, subMeta, null);
      const isError = Boolean(mcpRes?.isError);
      const text = extractText(mcpRes);
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      res.statusCode = 200;
      res.end(JSON.stringify({
        ok: !isError,
        isError,
        tool: toolName,
        call_index: sess.calls,
        max_calls: sess.maxCalls,
        data: parsed,
        text: parsed === null ? text : undefined
      }));
    } catch (err) {
      res.statusCode = 200;
      res.end(JSON.stringify({
        ok: false,
        isError: true,
        tool: toolName,
        call_index: sess.calls,
        error: String(err?.message || err)
      }));
    }
  }

  async function ensureStarted() {
    if (listenUrl) return listenUrl;
    if (startPromise) return startPromise;
    startPromise = new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        void handleRequest(req, res).catch(() => {
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.end(JSON.stringify({ ok: false, error: 'internal_sdk_bridge_error' }));
          }
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref?.();
        const addr = server.address();
        listenUrl = `http://127.0.0.1:${addr.port}/call`;
        resolve(listenUrl);
      });
    });
    return startPromise;
  }

  async function issueSession({
    projectRoot = '',
    readOnlyTurn = false,
    maxCalls = 40,
    ttlMs = 300000,
    meta = null
  } = {}) {
    const url = await ensureStarted();
    const token = randomBytes(24).toString('hex');
    const clampedMax = Math.max(1, Math.min(80, Math.round(Number(maxCalls) || 40)));
    const expiresAt = Date.now() + Math.max(15000, Math.min(600000, Number(ttlMs) || 300000));
    sessions.set(token, {
      projectRoot: String(projectRoot || '').trim(),
      readOnlyTurn: Boolean(readOnlyTurn),
      maxCalls: clampedMax,
      calls: 0,
      expiresAt,
      meta
    });
    // Opportunistic cleanup of expired tokens
    const now = Date.now();
    for (const [k, s] of sessions.entries()) {
      if (now > s.expiresAt) sessions.delete(k);
    }
    return {
      url,
      token,
      revoke: () => { sessions.delete(token); }
    };
  }

  async function close() {
    sessions.clear();
    if (!server) return;
    const srv = server;
    server = null;
    listenUrl = '';
    startPromise = null;
    await new Promise(resolve => srv.close(() => resolve()));
  }

  return {
    ensureStarted,
    issueSession,
    close
  };
}
