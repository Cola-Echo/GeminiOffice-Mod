// Headless OpenAI-Compatible Subagent Runner (Node.js 24 native fetch, zero extra npm deps).
// Runs multi-step tool-calling loops completely outside Gemini Web UI DOM and returns a compact summary.
// Includes: receipt minification, Auto-Outline gate, ephemeral Tool-Result Masking, read-dedupe,
// and automatic image-generation extraction/saving (chat/completions + /v1/images/generations).
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isCloudMetadataHost, isLanHost, isLoopbackHost } from '../policy.mjs';
import { buildAutoOutlineIfLarge, minifyReceiptText } from './receipt-minifier.mjs';

const IMAGE_MODEL_RE = /(?:^|[^a-z])(?:gpt-image|dall-e|imagen|flux|midjourney|cogview|kolors|recraft|stable-diffusion|sdxl|seedream|jimeng)(?:$|[^a-z0-9]|-|\.)/i;
const DATA_IMAGE_RE = /data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)/gi;
const MD_IMAGE_URL_RE = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/gi;
const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 15000;

function isSafeRemoteImageUrl(rawUrl, allowedOrigin = '') {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { return false; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return false;
  if (isCloudMetadataHost(u.hostname)) return false;
  if (allowedOrigin && u.origin === allowedOrigin) return true;
  if (isLoopbackHost(u.hostname) || isLanHost(u.hostname)) return false;
  return true;
}

async function fetchRemoteImageBytes(rawUrl, {
  fetchImpl = globalThis.fetch,
  signal = null,
  allowedOrigin = '',
  maxBytes = MAX_REMOTE_IMAGE_BYTES,
  timeoutMs = REMOTE_IMAGE_TIMEOUT_MS
} = {}) {
  if (!isSafeRemoteImageUrl(rawUrl, allowedOrigin)) return null;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetchImpl(rawUrl, { method: 'GET', redirect: 'follow', signal: combined });
  if (!res.ok) return null;
  if (res.url && !isSafeRemoteImageUrl(res.url, allowedOrigin)) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const ext = ct.includes('webp') ? 'webp' : (ct.includes('jpeg') || ct.includes('jpg')) ? 'jpg' : ct.includes('gif') ? 'gif' : 'png';
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bufChunk.length;
      if (total > maxBytes) return null;
      chunks.push(bufChunk);
    }
    const buf = Buffer.concat(chunks, total);
    return buf.length > 64 ? { buf, ext } : null;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length <= 64 || buf.length > maxBytes) return null;
  return { buf, ext };
}

function isImageGenRequest(profile, role) {
  return String(role || '').toLowerCase() === 'image' || IMAGE_MODEL_RE.test(String(profile?.model || ''));
}

async function saveGeneratedImageBytes(buf, ext, imageDir, runId, index) {
  await mkdir(imageDir, { recursive: true });
  const cleanExt = ext === 'jpeg' ? 'jpg' : (ext || 'png');
  const filePath = join(imageDir, `${runId}_${index}.${cleanExt}`);
  await writeFile(filePath, buf);
  return filePath;
}

async function extractAndSaveImagesFromMessage(msg, {
  imageDir,
  runId,
  fetchImpl = globalThis.fetch,
  signal = null,
  allowedOrigin = '',
  allowMarkdownRemoteUrls = false
} = {}) {
  const savedPaths = [];
  let text = '';
  const remoteUrls = [];
  const rawContent = msg?.content;

  if (typeof rawContent === 'string') {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    const parts = [];
    for (const block of rawContent) {
      if (typeof block === 'string') parts.push(block);
      else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      else if ((block?.type === 'image_url' || block?.type === 'image') && (block.image_url?.url || block.url)) {
        const u = String(block.image_url?.url || block.url);
        if (u.startsWith('data:image/')) parts.push(u);
        else if (/^https?:\/\//i.test(u)) remoteUrls.push(u);
      }
    }
    text = parts.join('\n');
  }

  if (Array.isArray(msg?.images)) {
    for (const im of msg.images) {
      const u = String(im?.image_url?.url || im?.url || (typeof im === 'string' ? im : ''));
      if (u.startsWith('data:image/')) text += '\n' + u;
      else if (/^https?:\/\//i.test(u)) remoteUrls.push(u);
    }
  }

  // 1. Extract inline base64 data:image/... URIs
  let idx = 0;
  let cleanedText = text;
  const matches = [...text.matchAll(DATA_IMAGE_RE)];
  for (const m of matches) {
    idx++;
    try {
      const ext = m[1].toLowerCase();
      const b64 = m[2].replace(/\s+/g, '');
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > 64) {
        const p = await saveGeneratedImageBytes(buf, ext, imageDir, runId, idx);
        savedPaths.push(p);
        cleanedText = cleanedText.replace(m[0], `[已保存图片: ${p}]`);
      }
    } catch {}
  }

  // 2. Collect markdown remote image URLs ONLY for dedicated image-generation flows
  if (allowMarkdownRemoteUrls) {
    for (const m of cleanedText.matchAll(MD_IMAGE_URL_RE)) {
      if (m[1]) remoteUrls.push(m[1]);
    }
  }
  const uniqueUrls = [...new Set(remoteUrls)].slice(0, 4);
  for (const u of uniqueUrls) {
    idx++;
    try {
      const downloaded = await fetchRemoteImageBytes(u, { fetchImpl, signal, allowedOrigin });
      if (downloaded) {
        const p = await saveGeneratedImageBytes(downloaded.buf, downloaded.ext, imageDir, runId, idx);
        savedPaths.push(p);
      }
    } catch {}
  }

  return { cleanedText, savedPaths };
}

async function tryImagesGenerationsApi({ profile, prompt, imageDir, runId, signal, fetchImpl = globalThis.fetch }) {
  const endpoint = profile.base_url.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '') + '/images/generations';
  const headers = { 'content-type': 'application/json' };
  if (profile.api_key) headers.authorization = `Bearer ${profile.api_key}`;

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: profile.model,
      prompt: String(prompt || '').trim(),
      n: 1,
      response_format: 'b64_json'
    })
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw Error(`/images/generations 返回 HTTP ${res.status}: ${rawText.slice(0, 200)}`);
  }
  const data = JSON.parse(rawText);
  const items = Array.isArray(data?.data) ? data.data : [];
  const savedPaths = [];
  let idx = 0;
  for (const item of items.slice(0, 4)) {
    idx++;
    if (typeof item?.b64_json === 'string' && item.b64_json.length > 64) {
      const buf = Buffer.from(item.b64_json, 'base64');
      savedPaths.push(await saveGeneratedImageBytes(buf, 'png', imageDir, runId, idx));
    } else if (typeof item?.url === 'string' && /^https?:\/\//i.test(item.url)) {
      let allowedOrigin = '';
      try { allowedOrigin = new URL(profile.base_url).origin; } catch {}
      const downloaded = await fetchRemoteImageBytes(item.url, { fetchImpl, signal, allowedOrigin });
      if (downloaded) {
        savedPaths.push(await saveGeneratedImageBytes(downloaded.buf, downloaded.ext || 'png', imageDir, runId, idx));
      }
    }
  }
  return { savedPaths, revisedPrompt: items[0]?.revised_prompt || '' };
}

const DEFAULT_ROLE_TOOLS = Object.freeze({
  research: [
    'office.files', 'office.inspect', 'office.code_context',
    'office.project_context', 'office.web_fetch', 'office.read_spill'
  ],
  extract: [
    'office.files', 'office.inspect', 'office.inspect_many', 'office.query',
    'office.web_fetch', 'office.lookup_records', 'office.resolve_record',
    'office.deliver', 'office.fill_template', 'office.python_script',
    'office.project_context', 'office.read_spill', 'office.tool_help'
  ],
  verify: [
    'office.files', 'office.inspect', 'office.web_fetch', 'office.code_context',
    'office.code_check', 'office.verify', 'office.git', 'office.exec_pty',
    'office.write_stdin', 'office.query', 'office.python_script',
    'office.project_context', 'office.read_spill', 'office.tool_help'
  ],
  code: [
    'office.files', 'office.inspect', 'office.web_fetch', 'office.code_context',
    'office.code_patch', 'office.apply_patch', 'office.code_check', 'office.verify',
    'office.git', 'office.exec_pty', 'office.write_stdin', 'office.python_script',
    'office.project_context', 'office.read_spill', 'office.tool_help'
  ],
  executor: [
    'office.files', 'office.inspect', 'office.inspect_many', 'office.query',
    'office.lookup_records', 'office.resolve_record', 'office.deliver', 'office.fill_template',
    'office.publish', 'office.open_output', 'office.web_fetch', 'office.code_context',
    'office.code_patch', 'office.apply_patch', 'office.code_check', 'office.verify',
    'office.git', 'office.exec_pty', 'office.write_stdin', 'office.python_script',
    'office.project_context', 'office.plan', 'office.browser', 'office.read_spill', 'office.tool_help'
  ],
  custom: [
    'office.files', 'office.inspect', 'office.query', 'office.web_fetch',
    'office.python_script', 'office.code_context', 'office.project_context',
    'office.browser', 'office.read_spill', 'office.tool_help'
  ]
});

const SUBAGENT_TOOL_ALIAS_MAP = Object.freeze({
  fs: ['office.files'],
  files: ['office.files'],
  patch: ['office.apply_patch'],
  edit: ['office.apply_patch'],
  apply_patch: ['office.apply_patch'],
  code_patch: ['office.code_patch'],
  shell: ['office.exec_pty'],
  bash: ['office.exec_pty'],
  terminal: ['office.exec_pty'],
  exec_pty: ['office.exec_pty'],
  write_stdin: ['office.write_stdin'],
  py: ['office.python_script'],
  python: ['office.python_script'],
  python_script: ['office.python_script'],
  git: ['office.git'],
  verify: ['office.code_check', 'office.verify'],
  code_check: ['office.code_check'],
  inspect: ['office.inspect'],
  inspect_many: ['office.inspect_many'],
  query: ['office.query'],
  browser: ['office.browser'],
  plan: ['office.plan'],
  ask_user: ['office.ask_user'],
  askuserquestion: ['office.ask_user'],
  project_context: ['office.project_context'],
  code_context: ['office.code_context'],
  read_spill: ['office.read_spill'],
  tool_help: ['office.tool_help'],
  web_fetch: ['office.web_fetch'],
  deliver: ['office.deliver'],
  fill_template: ['office.fill_template'],
  publish: ['office.publish'],
  open_output: ['office.open_output'],
  lookup_records: ['office.lookup_records'],
  resolve_record: ['office.resolve_record']
});

export function normalizeSubagentToolNames(rawList = []) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const out = [];
  const seen = new Set();
  const push = name => {
    const clean = String(name || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  const protoResolve = globalThis.GeminiOfficeProtocol?.resolveToolAlias;
  for (const item of rawList) {
    const raw = String(item || '').trim();
    if (!raw) continue;
    const low = raw.toLowerCase();
    if (Object.hasOwn(SUBAGENT_TOOL_ALIAS_MAP, low)) {
      for (const mapped of SUBAGENT_TOOL_ALIAS_MAP[low]) push(mapped);
      continue;
    }
    if (typeof protoResolve === 'function') {
      const resolved = protoResolve(raw, {});
      if (resolved?.canonical) {
        push(resolved.canonical);
        continue;
      }
    }
    push(raw);
  }
  return out;
}

const ROLE_ALIASES = Object.freeze({
  research: 'research', researcher: 'research', reader: 'research', explorer: 'research',
  explore: 'research', search: 'research', read: 'research', audit: 'research', investigate: 'research',
  extract: 'extract', extractor: 'extract', parse: 'extract', parser: 'extract', data: 'extract',
  verify: 'verify', verifier: 'verify', tester: 'verify', test: 'verify', qa: 'verify', check: 'verify', review: 'verify', reviewer: 'verify',
  code: 'code', coder: 'code', developer: 'code', dev: 'code', engineer: 'code', edit: 'code', patch: 'code', implement: 'code',
  executor: 'executor', exec: 'executor', tool_executor: 'executor', tools: 'executor', full: 'executor', agent: 'executor', worker: 'executor',
  image: 'image', img: 'image', draw: 'image', paint: 'image',
  custom: 'custom', general: 'custom', auto: 'custom', default: 'custom'
});

export function normalizeSubagentRole(rawRole = 'research') {
  const raw = String(rawRole || 'research').trim().toLowerCase();
  if (Object.hasOwn(ROLE_ALIASES, raw)) {
    return { role: ROLE_ALIASES[raw], normalized: raw !== ROLE_ALIASES[raw], unknown: false, original: raw };
  }
  return { role: 'research', normalized: true, unknown: Boolean(raw), original: raw };
}

const READ_ONLY_ROLES = new Set(['research']);
const FORBIDDEN_RECURSIVE_TOOLS = new Set(['office.subagent', 'office.swarm']);
const DEDUPABLE_READ_TOOLS = new Set([
  'office.files', 'office.inspect', 'office.inspect_many', 'office.query',
  'office.code_context', 'office.lookup_records', 'office.resolve_record', 'office.read_spill'
]);
const READ_ONLY_FILE_ACTIONS = new Set(['list', 'find', 'read_text', 'read_ranges', 'grep', 'bulk_summary', 'symbols', 'stat']);

function isDedupableReadCall(mcpName, args) {
  if (!DEDUPABLE_READ_TOOLS.has(mcpName)) return false;
  if (mcpName === 'office.files') return READ_ONLY_FILE_ACTIONS.has(String(args?.action || '').toLowerCase());
  if (mcpName === 'office.code_context') {
    const m = String(args?.mode || 'overview').toLowerCase();
    if (['undo', 'revert_file', 'revert_hunk'].includes(m)) return false;
    if (typeof globalThis.GeminiOfficeProtocol?.isReadOnlyGitArgs === 'function') {
      return globalThis.GeminiOfficeProtocol.isReadOnlyGitArgs(args);
    }
    return true;
  }
  if (mcpName === 'office.query') return !args?.output_to_file;
  if (mcpName === 'office.inspect') return String(args?.mode || '').toLowerCase() !== 'extract_to_file' && !args?.output_to_file && !args?.output_path;
  return true;
}

function stableSig(mcpName, args) {
  const keys = Object.keys(args || {}).sort();
  const norm = {};
  for (const k of keys) norm[k] = args[k];
  return mcpName + ':' + JSON.stringify(norm);
}

function extractMaskedStubHint(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const bits = [];
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj === 'object') {
      if (typeof obj.ok === 'boolean') bits.push(`ok=${obj.ok}`);
      const p = obj.path || obj.directory || obj.file || obj.cwd;
      if (typeof p === 'string' && p) bits.push(`path=${p.slice(0, 80)}`);
      if (typeof obj.spill_id === 'string' && obj.spill_id) bits.push(`spill_id=${obj.spill_id}`);
      if (Array.isArray(obj.items)) bits.push(`items=${obj.items.length}`);
      else if (Array.isArray(obj.entries)) bits.push(`entries=${obj.entries.length}`);
      else if (Array.isArray(obj.matches)) bits.push(`matches=${obj.matches.length}`);
    }
  } catch {}
  const preview = s.replace(/\s+/g, ' ').slice(0, 200);
  return (bits.length ? bits.join(', ') + ' | ' : '') + preview;
}

export function buildMaskedRequestMessages(messages, currentRound, { keepRecentRounds = 4, minMaskChars = 3500 } = {}) {
  const cutoffRound = currentRound - keepRecentRounds;
  let maskedCount = 0;
  let charsSaved = 0;
  const out = messages.map(m => {
    if (!m || typeof m !== 'object') return m;
    const msgRound = Number(m._goRound) || 0;
    const isMaskCandidate = (m.role === 'tool' || m._goFenceReceipt === true) &&
      msgRound > 0 && msgRound <= cutoffRound &&
      typeof m.content === 'string' && m.content.length > minMaskChars;
    if (isMaskCandidate) {
      const hint = extractMaskedStubHint(m.content);
      const stub = `[已折叠：第 ${msgRound} 轮 ${m._goTool || 'tool'} 回执（原长 ${m.content.length} 字符，可按需重读）摘要: ${hint}]`;
      maskedCount++;
      charsSaved += Math.max(0, m.content.length - stub.length);
      const { _goRound, _goTool, _goFenceReceipt, ...clean } = m;
      return { ...clean, content: stub };
    }
    if (Object.hasOwn(m, '_goRound') || Object.hasOwn(m, '_goTool') || Object.hasOwn(m, '_goFenceReceipt')) {
      const { _goRound, _goTool, _goFenceReceipt, ...clean } = m;
      return clean;
    }
    return m;
  });
  return { messages: out, maskedCount, charsSaved };
}

export function defaultAllowedToolsForRole(role = 'research') {
  const key = normalizeSubagentRole(role).role;
  return [...(DEFAULT_ROLE_TOOLS[key] || DEFAULT_ROLE_TOOLS.research)];
}

export function encodeToolName(mcpName) {
  return String(mcpName || '').replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function slimJsonSchema(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 5) return node;
  if (Array.isArray(node)) return node.map(item => slimJsonSchema(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'description' && depth >= 1) continue;
    if (k === 'description' && typeof v === 'string') {
      out[k] = v.slice(0, 120);
      continue;
    }
    out[k] = slimJsonSchema(v, depth + 1);
  }
  return out;
}

function buildOpenAITools(allowedNames, allDefinitions = []) {
  const byName = new Map();
  for (const def of allDefinitions) {
    if (def?.name) byName.set(def.name, def);
  }
  const tools = [];
  const reverseMap = new Map();
  for (const mcpName of allowedNames) {
    if (FORBIDDEN_RECURSIVE_TOOLS.has(mcpName)) continue;
    const safeName = encodeToolName(mcpName);
    reverseMap.set(safeName, mcpName);
    const def = byName.get(mcpName);
    const rawParams = (def?.inputSchema && typeof def.inputSchema === 'object')
      ? slimJsonSchema(def.inputSchema, 0)
      : { type: 'object', properties: {}, additionalProperties: true };
    tools.push({
      type: 'function',
      function: {
        name: safeName,
        description: String(def?.description || mcpName).slice(0, 180),
        parameters: rawParams
      }
    });
  }
  // Built-in zero-overhead abortable sleep tool for polling long remote jobs (e.g. ComfyUI / async APIs)
  reverseMap.set('sleep', 'sleep');
  tools.push({
    type: 'function',
    function: {
      name: 'sleep',
      description: '暂停等待指定秒数（1-120秒），用于轮询 ComfyUI 出图、构建或远程异步任务，避免高频空转。',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', minimum: 1, maximum: 120 }
        },
        required: ['seconds']
      }
    }
  });
  return { tools, reverseMap };
}

function extractMcpText(mcpResult) {
  if (!mcpResult) return '';
  if (typeof mcpResult === 'string') return mcpResult;
  if (Array.isArray(mcpResult.content)) {
    const parts = [];
    for (const item of mcpResult.content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item?.type === 'image') {
        parts.push('[image omitted in headless subagent]');
      }
    }
    return parts.join('\n');
  }
  try {
    return JSON.stringify(mcpResult);
  } catch {
    return String(mcpResult);
  }
}

function parseJsonFenceToolCalls(content) {
  const text = String(content || '');
  const calls = [];
  const re = /```(?:json|tool_call)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    try {
      const obj = JSON.parse(m[1].trim());
      const items = Array.isArray(obj) ? obj : [obj];
      for (const item of items) {
        if (item && typeof item.tool === 'string') {
          calls.push({
            id: 'fence_' + (calls.length + 1),
            name: item.tool,
            args: (item.args && typeof item.args === 'object') ? item.args : {}
          });
        }
      }
    } catch {
      // ignore non-tool json blocks
    }
  }
  return calls;
}

function tryExtractStructuredJson(text) {
  const str = String(text || '').trim();
  if (!str) return null;
  if (str.startsWith('{') && str.endsWith('}')) {
    try { return JSON.parse(str); } catch {}
  }
  const m = str.match(/```json\s*([\s\S]*?)```/i);
  if (m) {
    try { return JSON.parse(m[1].trim()); } catch {}
  }
  return null;
}

function buildSystemPrompt({ role, agentName = '', customPrompt = '', projectRoot, outputSchema, supportsTools, allowedNames }) {
  const lines = [
    '你是 Gemini 本地办公系统的独立子代理（Subagent），负责在隔离上下文中高效完成单一子任务，并向主协调者返回精简、可核验的结论。',
    agentName ? `角色：${role}（专属子代理：${agentName}）` : `角色：${role}`,
    projectRoot
      ? `项目根目录：${projectRoot}（相对路径基于此目录解析）`
      : '项目根目录：当前未绑定项目（P=-），严禁传相对路径 "."，调用 office.files / office.code_context 等工具时必须使用绝对路径（或 desktop: / downloads: / documents: / temp: 虚拟路径前缀）！',
    customPrompt ? `专属子代理职责与约束：\n${String(customPrompt).trim().slice(0, 8000)}` : '',
    '执行原则：',
    '1. 尽量合并读取：查 Git 改动优先用 office.code_context({mode:"log"|"show"|"diff"})，多文件读取优先用 office.files({action:"read_ranges",items:[...]}) 合批，避免逐个单文件读取或重复查看。',
    '2. 仅依据工具真实回执作答，严禁编造数据、路径或测试结果。',
    '3. 等待远程耗时任务（如 ComfyUI 出图、异步接口）时，先调 sleep({seconds:10}) 再查询，勿连续高频空转轮询。',
    '4. 完成任务后直接输出简明中文总结（控制在 2500 字以内），列出关键结论、引用文件路径和未解决风险。'
  ];
  if (outputSchema) {
    lines.push(`5. 最终回复中请包含一个 \`\`\`json 代码块，字段符合要求：${String(outputSchema).slice(0, 600)}`);
  }
  if (!supportsTools) {
    lines.push(
      `可用工具（通过 \`\`\`json {"tool":"工具名","args":{...}} \`\`\` 发起调用）：${allowedNames.join(', ')}`
    );
  }
  return lines.filter(Boolean).join('\n');
}

export async function runOpenAICompatSubagent({
  runId,
  task,
  role = 'research',
  agentName = '',
  customPrompt = '',
  profile,
  allowedTools = null,
  includeExternalMcp = undefined,
  maxRounds = 0,
  timeoutMs = 600000,
  maxReceiptChars = 6000,
  economyReceipts = true,
  imageOutputDir = '',
  outputSchema = '',
  projectRoot = '',
  readOnlyTurn = false,
  meta = null,
  callTool,
  listTools,
  signal = null,
  fetchImpl = globalThis.fetch,
  onProgress = null
}) {
  if (!profile?.base_url || !profile?.model) {
    throw Error('缺少有效的 OpenAI 兼容模型档案（base_url / model）');
  }
  if (typeof callTool !== 'function') {
    throw Error('Subagent Runner 缺少 callTool 回调');
  }
  if (typeof fetchImpl !== 'function') {
    throw Error('当前 Node 运行时不支持 fetch');
  }

  const startedAt = Date.now();
  const rawMaxRounds = Number(maxRounds);
  const effectiveMaxRounds = (Number.isFinite(rawMaxRounds) && rawMaxRounds > 0)
    ? Math.max(1, Math.min(500, Math.round(rawMaxRounds)))
    : 48;
  const effectiveTimeoutMs = Math.max(15000, Math.min(3600000, Number(timeoutMs) || 600000));
  const deadlineAt = startedAt + effectiveTimeoutMs;
  const forceReadOnly = Boolean(readOnlyTurn || READ_ONLY_ROLES.has(String(role || '').toLowerCase()));
  const effectiveImageDir = imageOutputDir || join(projectRoot || process.cwd(), 'office-jobs', 'subagent-images');
  let profileOrigin = '';
  try { profileOrigin = new URL(profile.base_url).origin; } catch {}

  // Dedicated fast-path for image-generation models (e.g. gpt-image-*, dall-e-*, flux, imagen)
  // Tries chat/completions without tools first (extracting base64/URL images to local .png),
  // and falls back cleanly to POST /v1/images/generations if needed.
  if (isImageGenRequest(profile, role)) {
    const endpoint = profile.base_url.endsWith('/chat/completions')
      ? profile.base_url
      : `${profile.base_url}/chat/completions`;
    const headers = { 'content-type': 'application/json' };
    if (profile.api_key) headers.authorization = `Bearer ${profile.api_key}`;
    let chatErr = null;
    let chatCleanedText = '';
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: profile.model,
          messages: [{ role: 'user', content: String(task || '').trim() }]
        })
      });
      const raw = await res.text();
      if (!res.ok) throw Error(`HTTP ${res.status}: ${raw.slice(0, 220)}`);
      const data = JSON.parse(raw);
      const msg = data?.choices?.[0]?.message;
      const extracted = await extractAndSaveImagesFromMessage(msg, {
        imageDir: effectiveImageDir,
        runId,
        fetchImpl,
        signal,
        allowedOrigin: profileOrigin,
        allowMarkdownRemoteUrls: true
      });
      chatCleanedText = extracted.cleanedText;
      if (extracted.savedPaths.length > 0) {
        return {
          ok: true,
          run_id: runId,
          backend_used: `openai_compat:${profile.id}`,
          model: data?.model || profile.model,
          role: 'image',
          rounds_used: 1,
          tool_calls_used: 0,
          elapsed_ms: Date.now() - startedAt,
          artifacts: extracted.savedPaths,
          image_paths: extracted.savedPaths,
          summary: `已通过 ${profile.model} 生成图片并保存至本地：${extracted.savedPaths.join(', ')}${chatCleanedText ? '\n' + chatCleanedText.slice(0, 600) : ''}`,
          warnings: []
        };
      }
    } catch (err) {
      chatErr = err;
    }
    try {
      const gen = await tryImagesGenerationsApi({
        profile,
        prompt: task,
        imageDir: effectiveImageDir,
        runId,
        signal,
        fetchImpl
      });
      if (gen.savedPaths.length > 0) {
        return {
          ok: true,
          run_id: runId,
          backend_used: `openai_compat:${profile.id}`,
          model: profile.model,
          role: 'image',
          rounds_used: 1,
          tool_calls_used: 0,
          elapsed_ms: Date.now() - startedAt,
          artifacts: gen.savedPaths,
          image_paths: gen.savedPaths,
          summary: `已通过 ${profile.model} (/images/generations) 生成图片并保存至本地：${gen.savedPaths.join(', ')}`,
          warnings: []
        };
      }
    } catch (genErr) {
      if (chatCleanedText) {
        return {
          ok: true,
          run_id: runId,
          backend_used: `openai_compat:${profile.id}`,
          model: profile.model,
          role: 'image',
          rounds_used: 1,
          tool_calls_used: 0,
          elapsed_ms: Date.now() - startedAt,
          summary: chatCleanedText.slice(0, 2400),
          warnings: [`未解析到可保存的图片文件（/images/generations 回退失败：${String(genErr?.message || genErr)}）`]
        };
      }
      throw Error(`生图失败：chat/completions(${String(chatErr?.message || '无图片返回')})；images/generations(${String(genErr?.message || genErr)})`);
    }
  }

  const hasCustomAllowedTools = Array.isArray(allowedTools) && allowedTools.length > 0;
  const requestedTools = hasCustomAllowedTools
    ? normalizeSubagentToolNames(allowedTools)
    : [...defaultAllowedToolsForRole(role)];
  if (hasCustomAllowedTools) {
    if (!requestedTools.includes('office.read_spill')) requestedTools.push('office.read_spill');
    if (!requestedTools.includes('office.tool_help')) requestedTools.push('office.tool_help');
  }
  if (role === 'research' && /\bpython\b/i.test(String(task || '')) && !requestedTools.includes('office.python_script')) {
    requestedTools.push('office.python_script');
  }

  const allDefs = typeof listTools === 'function' ? await listTools().catch(() => []) : [];
  const shouldIncludeExt = includeExternalMcp !== undefined ? Boolean(includeExternalMcp) : (!hasCustomAllowedTools && role === 'executor');
  if (shouldIncludeExt && role === 'executor' && Array.isArray(allDefs)) {
    for (const def of allDefs) {
      if (typeof def?.name === 'string' && def.name.startsWith('ext.')) {
        requestedTools.push(def.name);
      }
    }
  }
  const cleanAllowedTools = [...new Set(requestedTools.filter(t => !FORBIDDEN_RECURSIVE_TOOLS.has(t)))];
  const { tools, reverseMap } = buildOpenAITools(cleanAllowedTools, allDefs);

  const endpoint = profile.base_url.endsWith('/chat/completions')
    ? profile.base_url
    : `${profile.base_url}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  if (profile.api_key) headers.authorization = `Bearer ${profile.api_key}`;

  const messages = [
    {
      role: 'system',
      content: buildSystemPrompt({
        role,
        agentName,
        customPrompt,
        projectRoot,
        outputSchema,
        supportsTools: profile.supports_tools !== false,
        allowedNames: cleanAllowedTools
      })
    },
    { role: 'user', content: String(task || '').trim() }
  ];

  let totalChars = messages[0].content.length + messages[1].content.length;
  let roundsUsed = 0;
  let totalToolCalls = 0;
  let consecutiveSameError = 0;
  let consecutiveErrorRounds = 0;
  let lastErrorSig = '';
  const warnings = [];
  const toolTrace = [];
  const seenReads = new Map(); // stableSig -> { round }
  const usageTotals = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let totalMaskedCharsSaved = 0;
  let dedupeHits = 0;

  while (roundsUsed < effectiveMaxRounds) {
    if (signal?.aborted) {
      throw Object.assign(Error('子代理任务已取消'), { code: 'subagent_cancelled' });
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 1000) {
      warnings.push('达到超时上限，提前汇总已有结果');
      break;
    }

    roundsUsed++;
    onProgress?.({ run_id: runId, phase: 'thinking', round: roundsUsed, max_rounds: Number.isFinite(effectiveMaxRounds) ? effectiveMaxRounds : 0 });

    const MASK_KEEP_RECENT = 4;
    const MASK_MIN_CHARS = 3500;
    const masked = buildMaskedRequestMessages(messages, roundsUsed, { keepRecentRounds: MASK_KEEP_RECENT, minMaskChars: MASK_MIN_CHARS });
    totalMaskedCharsSaved += masked.charsSaved;

    const reqMessages = [...masked.messages];
    if (Number.isFinite(effectiveMaxRounds) && effectiveMaxRounds >= 3 && roundsUsed >= effectiveMaxRounds - 1) {
      const left = effectiveMaxRounds - roundsUsed + 1;
      reqMessages.push({
        role: 'user',
        content: `[轮次提醒] 仅剩 ${left} 轮（第 ${roundsUsed}/${effectiveMaxRounds} 轮），请停止新探索，立刻基于已读取信息输出最终汇总结论。`
      });
    }

    const reqBody = {
      model: profile.model,
      messages: reqMessages,
      max_tokens: Number(profile.max_tokens) || 4096,
      temperature: Number.isFinite(Number(profile.temperature)) ? Number(profile.temperature) : 0.2
    };
    if (profile.supports_tools !== false && tools.length > 0) {
      reqBody.tools = tools;
      reqBody.tool_choice = 'auto';
    }

    const roundCtl = new AbortController();
    const roundTimeout = Math.min(remainingMs, (Number(profile.timeout_seconds) || 120) * 1000);
    const timer = setTimeout(() => roundCtl.abort(), roundTimeout);
    const onParentAbort = () => roundCtl.abort();
    signal?.addEventListener?.('abort', onParentAbort, { once: true });

    let data;
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal: roundCtl.signal,
        body: JSON.stringify(reqBody)
      });
      const rawText = await res.text();
      if (!res.ok) {
        const err = Error(`OpenAI 兼容接口返回 HTTP ${res.status}: ${rawText.slice(0, 240)}`);
        err.code = 'openai_http_error';
        err.status = res.status;
        throw err;
      }
      data = JSON.parse(rawText);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onParentAbort);
    }

    if (data?.usage) {
      usageTotals.prompt_tokens += Number(data.usage.prompt_tokens) || 0;
      usageTotals.completion_tokens += Number(data.usage.completion_tokens) || 0;
      usageTotals.total_tokens += Number(data.usage.total_tokens) || 0;
    }

    const msg = data?.choices?.[0]?.message;
    if (!msg) {
      throw Error('模型返回为空（缺少 choices[0].message）');
    }

    const assistantText = typeof msg.content === 'string' ? msg.content : '';
    totalChars += assistantText.length;

    // Collect tool calls (native function calling or JSON-fence fallback)
    let pendingCalls = [];
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      messages.push({
        role: 'assistant',
        content: assistantText || null,
        tool_calls: msg.tool_calls
      });
      for (const tc of msg.tool_calls) {
        const safeName = tc?.function?.name || '';
        const mcpName = reverseMap.get(safeName) || safeName.replace(/__/g, '.');
        let parsedArgs = {};
        try {
          parsedArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = {};
        }
        pendingCalls.push({
          id: tc.id || ('call_' + (totalToolCalls + pendingCalls.length + 1)),
          mcpName,
          args: parsedArgs,
          nativeToolCall: true
        });
      }
    } else if (profile.supports_tools === false) {
      const fenceCalls = parseJsonFenceToolCalls(assistantText);
      messages.push({ role: 'assistant', content: assistantText });
      for (const fc of fenceCalls) {
        pendingCalls.push({
          id: fc.id,
          mcpName: fc.name,
          args: fc.args,
          nativeToolCall: false
        });
      }
    } else {
      messages.push({ role: 'assistant', content: assistantText });
    }

    // No tool calls => final answer reached! Also extract & save any inline base64 images (remote markdown URLs disallowed here to prevent SSRF).
    if (pendingCalls.length === 0) {
      const imgExtracted = await extractAndSaveImagesFromMessage(msg, {
        imageDir: effectiveImageDir,
        runId,
        fetchImpl,
        signal,
        allowedOrigin: profileOrigin,
        allowMarkdownRemoteUrls: false
      });
      const finalBody = imgExtracted.savedPaths.length > 0 ? imgExtracted.cleanedText : assistantText;
      const trimmedSummary = finalBody.length > 3600
        ? finalBody.slice(0, 3600) + '\n...(已截断)'
        : finalBody;
      const structured = tryExtractStructuredJson(finalBody);
      return {
        ok: true,
        run_id: runId,
        backend_used: `openai_compat:${profile.id}`,
        model: data?.model || profile.model,
        role,
        rounds_used: roundsUsed,
        tool_calls_used: totalToolCalls,
        elapsed_ms: Date.now() - startedAt,
        usage: usageTotals,
        summary: trimmedSummary,
        ...(imgExtracted.savedPaths.length ? { artifacts: imgExtracted.savedPaths, image_paths: imgExtracted.savedPaths } : {}),
        ...(structured ? { structured_data: structured } : {}),
        tool_trace: toolTrace.slice(-20),
        warnings
      };
    }

    // Execute tool calls through host gateway + policy
    const fenceResults = [];
    let roundErrorCount = 0;
    for (const tc of pendingCalls) {
      totalToolCalls++;
      onProgress?.({ run_id: runId, phase: 'tool', round: roundsUsed, tool: tc.mcpName });

      let resultText = '';
      let isErr = false;
      if (tc.mcpName === 'sleep') {
        const secs = Math.max(1, Math.min(120, Number(tc.args?.seconds) || 10));
        await new Promise((resolve, reject) => {
          if (signal?.aborted) { reject(Object.assign(Error('子代理任务已取消'), { code: 'subagent_cancelled' })); return; }
          const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAb); resolve(); }, secs * 1000);
          const onAb = () => { clearTimeout(t); reject(Object.assign(Error('子代理任务已取消'), { code: 'subagent_cancelled' })); };
          signal?.addEventListener?.('abort', onAb, { once: true });
        });
        resultText = JSON.stringify({ ok: true, slept_seconds: secs });
      } else if (FORBIDDEN_RECURSIVE_TOOLS.has(tc.mcpName)) {
        isErr = true;
        resultText = JSON.stringify({ ok: false, error: '子代理内部禁止递归调用 subagent/swarm' });
      } else if (!cleanAllowedTools.includes(tc.mcpName)) {
        isErr = true;
        resultText = JSON.stringify({ ok: false, error: `工具 ${tc.mcpName} 不在当前子代理白名单中` });
      } else {
        try {
          const callArgs = { ...(tc.args || {}) };
          if (projectRoot && !callArgs.project_root && ['office.files', 'office.code_context', 'office.code_patch', 'office.code_check', 'office.git', 'office.project_context'].includes(tc.mcpName)) {
            callArgs.project_root = projectRoot;
          }
          const dedupable = isDedupableReadCall(tc.mcpName, callArgs);
          const rSig = dedupable ? stableSig(tc.mcpName, callArgs) : '';
          const priorRead = rSig ? seenReads.get(rSig) : null;
          // Break amnesia deadlock: if the earlier read was already masked out of context, allow re-reading!
          const stillVisibleInContext = priorRead && ((roundsUsed - priorRead.round) < 4 || (priorRead.chars || 0) <= 3500);
          if (priorRead && stillVisibleInContext) {
            dedupeHits++;
            resultText = JSON.stringify({
              ok: true,
              deduped: true,
              hint: `重复读取：与第 ${priorRead.round} 轮 ${tc.mcpName} 结果一致且仍在上下文中，请直接复用已有信息。`
            });
          } else {
            const subMeta = {
              ...(meta && typeof meta === 'object' ? meta : {}),
              subagent_run_id: runId,
              subagent_role: role,
              ...(forceReadOnly ? { read_only_turn: true } : {})
            };
            const mcpRes = await callTool(tc.mcpName, callArgs, subMeta, signal);
            isErr = Boolean(mcpRes?.isError);
            resultText = extractMcpText(mcpRes);
            if (!isErr && economyReceipts) {
              const outlined = buildAutoOutlineIfLarge(resultText, { toolName: tc.mcpName, input: callArgs, economy: true });
              resultText = outlined.applied
                ? outlined.text
                : minifyReceiptText(resultText, { toolName: tc.mcpName, economy: true });
            }
            const mutatesWorkspace = tc.mcpName === 'office.code_patch'
              || (tc.mcpName === 'office.files' && !READ_ONLY_FILE_ACTIONS.has(String(callArgs?.action || '').toLowerCase()))
              || (tc.mcpName === 'office.code_context' && ['undo', 'revert_file', 'revert_hunk'].includes(String(callArgs?.mode || '').toLowerCase()));
            if (!isErr && mutatesWorkspace) seenReads.clear();
            if (!isErr && rSig) seenReads.set(rSig, { round: roundsUsed, chars: resultText.length });
          }
        } catch (err) {
          isErr = true;
          resultText = JSON.stringify({ ok: false, error: String(err?.message || err) });
        }
      }

      if (resultText.length > maxReceiptChars) {
        resultText = resultText.slice(0, maxReceiptChars) + `\n...[回执已截断，原长 ${resultText.length} 字符]`;
      }
      totalChars += resultText.length;
      toolTrace.push({ round: roundsUsed, tool: tc.mcpName, ok: !isErr, chars: resultText.length });

      if (isErr) {
        roundErrorCount++;
        const sig = tc.mcpName + ':' + resultText.slice(0, 120);
        if (sig === lastErrorSig) consecutiveSameError++;
        else { lastErrorSig = sig; consecutiveSameError = 1; }
      } else {
        consecutiveSameError = 0;
        lastErrorSig = '';
      }

      if (tc.nativeToolCall) {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: resultText,
          _goRound: roundsUsed,
          _goTool: tc.mcpName
        });
      } else {
        fenceResults.push(`[${tc.mcpName}] ${resultText}`);
      }
    }

    if (fenceResults.length > 0) {
      messages.push({
        role: 'user',
        content: '工具执行回执：\n' + fenceResults.join('\n\n'),
        _goRound: roundsUsed,
        _goTool: pendingCalls.map(c => c.mcpName).join(','),
        _goFenceReceipt: true
      });
    }

    if (roundErrorCount === pendingCalls.length && pendingCalls.length > 0) {
      consecutiveErrorRounds++;
    } else {
      consecutiveErrorRounds = 0;
    }

    if (consecutiveSameError >= 6 || consecutiveErrorRounds >= 8) {
      warnings.push(`连续 ${Math.max(consecutiveSameError, consecutiveErrorRounds)} 轮工具报错，触发死循环保护停止`);
      break;
    }
    if (roundErrorCount > 0 && roundsUsed === effectiveMaxRounds) {
      warnings.push('达到最大轮次上限');
    }
  }

  // Force Wrap-up synthesis (tool-less final LLM pass) so hitting max_rounds/breaker never wastes collected evidence!
  let wrappedUpSummary = '';
  let wrappedUp = false;
  if (!signal?.aborted && totalToolCalls > 0) {
    try {
      onProgress?.({ run_id: runId, phase: 'wrapping_up', round: roundsUsed, max_rounds: Number.isFinite(effectiveMaxRounds) ? effectiveMaxRounds : 0 });
      const maskedFinal = buildMaskedRequestMessages(messages, roundsUsed + 1, { keepRecentRounds: 3, minMaskChars: 600 });
      const wrapMessages = [
        ...maskedFinal.messages,
        {
          role: 'user',
          content: '已达轮次上限，严禁再调用任何工具。请立刻基于以上已读取的全部工具回执，输出精简、可核验的中文总结（列出关键发现、涉及文件路径和尚未覆盖项，控制在 2500 字以内）。'
        }
      ];
      const wrapCtl = new AbortController();
      const wrapTimer = setTimeout(() => wrapCtl.abort(), 45000);
      const onWrapAbort = () => wrapCtl.abort();
      signal?.addEventListener?.('abort', onWrapAbort, { once: true });
      try {
        const wrapRes = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          signal: wrapCtl.signal,
          body: JSON.stringify({
            model: profile.model,
            messages: wrapMessages,
            max_tokens: Number(profile.max_tokens) || 4096,
            temperature: 0.2
          })
        });
        if (wrapRes.ok) {
          const wrapData = await wrapRes.json().catch(() => null);
          if (wrapData?.usage) {
            usageTotals.prompt_tokens += Number(wrapData.usage.prompt_tokens) || 0;
            usageTotals.completion_tokens += Number(wrapData.usage.completion_tokens) || 0;
            usageTotals.total_tokens += Number(wrapData.usage.total_tokens) || 0;
          }
          const rawWrap = wrapData?.choices?.[0]?.message?.content;
          if (typeof rawWrap === 'string' && rawWrap.trim()) {
            wrappedUpSummary = rawWrap.trim();
            wrappedUp = true;
          }
        }
      } finally {
        clearTimeout(wrapTimer);
        signal?.removeEventListener?.('abort', onWrapAbort);
      }
    } catch {
      // Fall back gracefully if wrap-up network call fails
    }
  }

  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
  const finalSummary = wrappedUpSummary
    ? wrappedUpSummary.slice(0, 4200)
    : (lastAssistant
        ? lastAssistant.content.slice(0, 3200)
        : `子代理已执行 ${roundsUsed} 轮（${totalToolCalls} 次工具调用），因达到轮次/预算/熔断上限提前结束。`);
  const structuredData = tryExtractStructuredJson(finalSummary);
  return {
    ok: true,
    partial: true,
    wrapped_up: wrappedUp,
    run_id: runId,
    backend_used: `openai_compat:${profile.id}`,
    model: profile.model,
    role,
    rounds_used: roundsUsed,
    tool_calls_used: totalToolCalls,
    elapsed_ms: Date.now() - startedAt,
    usage: usageTotals,
    summary: finalSummary,
    ...(structuredData ? { structured_data: structuredData } : {}),
    tool_trace: toolTrace.slice(-20),
    warnings
  };
}
