// Secure Subagent Profile Store with Windows DPAPI (CurrentUser) encryption for API keys.
// Stores non-secret config + DPAPI-encrypted api_key blobs under <runtimeDir>/state/subagent-profiles.json.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { managedPython, resolveDirectPython } from '../office/read-worker.mjs';

const execFileAsync = promisify(execFile);

export const SUBAGENT_PRESETS = Object.freeze([
  {
    preset_id: 'deepseek',
    name: 'DeepSeek (官方)',
    base_url: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    supports_tools: true,
    supports_vision: false,
    requires_key: true
  },
  {
    preset_id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    base_url: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-72B-Instruct',
    supports_tools: true,
    supports_vision: false,
    requires_key: true
  },
  {
    preset_id: 'ollama',
    name: '本地 Ollama',
    base_url: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    supports_tools: true,
    supports_vision: false,
    requires_key: false
  },
  {
    preset_id: 'openrouter',
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
    supports_tools: true,
    supports_vision: true,
    requires_key: true
  },
  {
    preset_id: 'custom',
    name: '自定义 OpenAI 兼容中转站',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    supports_tools: true,
    supports_vision: false,
    requires_key: true
  }
]);

const VALID_BACKENDS = new Set(['auto', 'web_flash', 'openai_compat']);
const VALID_OFFLOAD_MODES = new Set(['off', 'smart', 'strict']);
const IMAGE_MODEL_HINT_RE = /(?:^|[^a-z])(?:gpt-image|dall-e|imagen|flux|midjourney|cogview|kolors|recraft|stable-diffusion|sdxl|seedream|jimeng)(?:$|[^a-z0-9]|-|\.)/i;
const TOOL_HEAVY_ROLES = new Set(['executor', 'code', 'verify', 'extract', 'custom']);
const secretMemoryCache = new Map(); // dpapiBlob -> plaintext

function defaultConfig() {
  return {
    version: 1,
    default_backend: 'auto',
    web_flash_model: '',
    default_profile: '',
    tool_executor_profile: '',
    tool_offload_mode: 'smart',
    role_profiles: {},
    fallback_to_web_flash: true,
    use_for_compaction: false,
    economy_receipts: true,
    profiles: []
  };
}

export function maskApiKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '*'.repeat(Math.max(4, s.length));
  return s.slice(0, 4) + '****' + s.slice(-4);
}

export function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw Error('base_url 不是合法的 HTTP/HTTPS 地址');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Error('base_url 仅支持 http:// 或 https:// 协议');
  }
  return u.toString().replace(/\/+$/, '');
}

function resolvePowerShellBinary() {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const winPs = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (existsSync(winPs)) return winPs;
  const pwsh = join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
  if (existsSync(pwsh)) return pwsh;
  return 'powershell.exe';
}

async function runPythonDpapiFallback(mode, inputB64) {
  const pyCode = [
    'import base64, ctypes, os, sys',
    'from ctypes import wintypes',
    'class BLOB(ctypes.Structure):',
    '    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]',
    'crypt32 = ctypes.windll.crypt32',
    'kernel32 = ctypes.windll.kernel32',
    'crypt32.CryptProtectData.argtypes = [ctypes.POINTER(BLOB), wintypes.LPCWSTR, ctypes.POINTER(BLOB), ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(BLOB)]',
    'crypt32.CryptProtectData.restype = wintypes.BOOL',
    'crypt32.CryptUnprotectData.argtypes = [ctypes.POINTER(BLOB), ctypes.c_void_p, ctypes.POINTER(BLOB), ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(BLOB)]',
    'crypt32.CryptUnprotectData.restype = wintypes.BOOL',
    'kernel32.LocalFree.argtypes = [ctypes.c_void_p]',
    'raw = base64.b64decode(os.environ["GO_DPAPI_IN"])',
    'buf = ctypes.create_string_buffer(raw, len(raw))',
    'in_blob = BLOB(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))',
    'out_blob = BLOB()',
    'ok = crypt32.CryptProtectData(ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)) if sys.argv[1] == "protect" else crypt32.CryptUnprotectData(ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob))',
    'if not ok: raise RuntimeError("Crypt32 DPAPI failed")',
    'try:',
    '    res = ctypes.string_at(out_blob.pbData, out_blob.cbData)',
    'finally:',
    '    kernel32.LocalFree(ctypes.cast(out_blob.pbData, ctypes.c_void_p))',
    'sys.stdout.write(base64.b64encode(res).decode("ascii"))'
  ].join('\n');
  const pySpec = resolveDirectPython(managedPython, { ...process.env, GO_DPAPI_IN: inputB64 });
  const { stdout } = await execFileAsync(
    pySpec.executable || 'python',
    ['-I', '-B', '-c', pyCode, mode],
    {
      env: pySpec.env,
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    }
  );
  return String(stdout || '').trim();
}

async function runPowerShellDpapi(mode, inputB64) {
  const psScript = mode === 'protect'
    ? 'Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:GO_DPAPI_IN); $o=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($o))'
    : 'Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:GO_DPAPI_IN); $o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($o))';
  try {
    const { stdout } = await execFileAsync(
      resolvePowerShellBinary(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        env: { ...process.env, GO_DPAPI_IN: inputB64 },
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }
    );
    return String(stdout || '').trim();
  } catch (psErr) {
    try {
      return await runPythonDpapiFallback(mode, inputB64);
    } catch {
      throw psErr;
    }
  }
}

export async function protectSecret(plaintext, { useDpapi = process.platform === 'win32' } = {}) {
  const s = String(plaintext || '');
  if (!s) return '';
  const b64 = Buffer.from(s, 'utf8').toString('base64');
  if (useDpapi) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const protectedB64 = await runPowerShellDpapi('protect', b64);
        if (protectedB64) {
          const blob = 'dpapi:' + protectedB64;
          secretMemoryCache.set(blob, s);
          return blob;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    throw Error(`Windows DPAPI 密钥加密失败，已拒绝明文落盘：${String(lastErr?.message || lastErr || 'unknown')}`);
  }
  const fallback = 'b64:' + b64;
  secretMemoryCache.set(fallback, s);
  return fallback;
}

export async function unprotectSecret(blob) {
  const raw = String(blob || '').trim();
  if (!raw) return '';
  if (secretMemoryCache.has(raw)) return secretMemoryCache.get(raw);
  if (raw.startsWith('dpapi:')) {
    const outB64 = await runPowerShellDpapi('unprotect', raw.slice(6));
    const plain = Buffer.from(outB64, 'base64').toString('utf8');
    secretMemoryCache.set(raw, plain);
    return plain;
  }
  if (raw.startsWith('b64:')) {
    const plain = Buffer.from(raw.slice(4), 'base64').toString('utf8');
    secretMemoryCache.set(raw, plain);
    return plain;
  }
  return raw;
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

export function sanitizeProfileId(raw, fallbackName = '') {
  const base = String(raw || fallbackName || 'profile')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || ('profile-' + randomBytes(3).toString('hex'));
}

export function createSubagentProfileStore({ runtimeDir, useDpapi = process.platform === 'win32' } = {}) {
  const filePath = join(runtimeDir, 'state', 'subagent-profiles.json');
  let cachedConfig = null;

  async function loadRaw() {
    if (cachedConfig) return cachedConfig;
    try {
      const text = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      const base = defaultConfig();
      const rawRoleMap = (parsed?.role_profiles && typeof parsed.role_profiles === 'object' && !Array.isArray(parsed.role_profiles))
        ? parsed.role_profiles
        : {};
      const cleanRoleMap = {};
      for (const [rk, rv] of Object.entries(rawRoleMap)) {
        const k = String(rk || '').trim().toLowerCase();
        const v = String(rv || '').trim();
        if (k && v && k.length <= 32 && v.length <= 80) cleanRoleMap[k] = v;
      }
      cachedConfig = {
        ...base,
        ...(parsed && typeof parsed === 'object' ? parsed : {}),
        default_backend: VALID_BACKENDS.has(parsed?.default_backend) ? parsed.default_backend : base.default_backend,
        web_flash_model: String(parsed?.web_flash_model ?? base.web_flash_model).trim().slice(0, 80),
        default_profile: String(parsed?.default_profile || '').trim(),
        tool_executor_profile: String(parsed?.tool_executor_profile || '').trim(),
        tool_offload_mode: VALID_OFFLOAD_MODES.has(parsed?.tool_offload_mode) ? parsed.tool_offload_mode : base.tool_offload_mode,
        role_profiles: cleanRoleMap,
        fallback_to_web_flash: parsed?.fallback_to_web_flash !== false,
        use_for_compaction: Boolean(parsed?.use_for_compaction),
        economy_receipts: parsed?.economy_receipts !== false,
        profiles: Array.isArray(parsed?.profiles) ? parsed.profiles : []
      };
    } catch {
      cachedConfig = defaultConfig();
    }
    return cachedConfig;
  }

  async function saveRaw(cfg) {
    cachedConfig = cfg;
    await atomicWriteJson(filePath, cfg);
    return cfg;
  }

  function toPublicProfile(p) {
    return {
      id: p.id,
      name: p.name || p.id,
      base_url: p.base_url,
      model: p.model,
      enabled: p.enabled !== false,
      supports_tools: p.supports_tools !== false,
      supports_vision: Boolean(p.supports_vision),
      max_tokens: Number(p.max_tokens) || 4096,
      temperature: Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.2,
      timeout_seconds: Number(p.timeout_seconds) || 600,
      has_api_key: Boolean(p.api_key_encrypted),
      api_key_masked: p.api_key_masked || '',
      updated_at: p.updated_at || null
    };
  }

  async function getPublicConfig() {
    const cfg = await loadRaw();
    return {
      ok: true,
      version: cfg.version,
      default_backend: cfg.default_backend,
      web_flash_model: cfg.web_flash_model,
      default_profile: cfg.default_profile,
      tool_executor_profile: cfg.tool_executor_profile || '',
      tool_offload_mode: VALID_OFFLOAD_MODES.has(cfg.tool_offload_mode) ? cfg.tool_offload_mode : 'smart',
      role_profiles: { ...(cfg.role_profiles || {}) },
      fallback_to_web_flash: cfg.fallback_to_web_flash,
      use_for_compaction: cfg.use_for_compaction,
      economy_receipts: cfg.economy_receipts !== false,
      profiles: cfg.profiles.map(toPublicProfile),
      presets: SUBAGENT_PRESETS
    };
  }

  async function updateSettings(patch = {}) {
    const cfg = await loadRaw();
    const next = { ...cfg };
    if (patch.default_backend !== undefined && VALID_BACKENDS.has(String(patch.default_backend))) {
      next.default_backend = String(patch.default_backend);
    }
    if (patch.web_flash_model !== undefined) {
      next.web_flash_model = String(patch.web_flash_model || '').trim().slice(0, 80);
    }
    if (patch.default_profile !== undefined) {
      next.default_profile = String(patch.default_profile || '').trim();
    }
    if (patch.tool_executor_profile !== undefined) {
      next.tool_executor_profile = String(patch.tool_executor_profile || '').trim().slice(0, 80);
    }
    if (patch.tool_offload_mode !== undefined && VALID_OFFLOAD_MODES.has(String(patch.tool_offload_mode))) {
      next.tool_offload_mode = String(patch.tool_offload_mode);
    }
    if (patch.role_profiles && typeof patch.role_profiles === 'object' && !Array.isArray(patch.role_profiles)) {
      const merged = patch.replace_role_profiles ? {} : { ...(cfg.role_profiles || {}) };
      for (const [rk, rv] of Object.entries(patch.role_profiles)) {
        const k = String(rk || '').trim().toLowerCase();
        if (!k || k.length > 32) continue;
        const v = String(rv ?? '').trim();
        if (!v) delete merged[k];
        else merged[k] = v.slice(0, 80);
      }
      next.role_profiles = merged;
    }
    if (typeof patch.fallback_to_web_flash === 'boolean') {
      next.fallback_to_web_flash = patch.fallback_to_web_flash;
    }
    if (typeof patch.use_for_compaction === 'boolean') {
      next.use_for_compaction = patch.use_for_compaction;
    }
    if (typeof patch.economy_receipts === 'boolean') {
      next.economy_receipts = patch.economy_receipts;
    }
    await saveRaw(next);
    return getPublicConfig();
  }

  async function upsertProfile(input = {}) {
    const cfg = await loadRaw();
    const base_url = normalizeBaseUrl(input.base_url);
    const model = String(input.model || '').trim().slice(0, 120);
    if (!base_url) throw Error('请填写 base_url');
    if (!model) throw Error('请填写 model 名称');
    const id = sanitizeProfileId(input.id, input.name || model);
    const existing = cfg.profiles.find(p => p.id === id) || null;

    let api_key_encrypted = existing?.api_key_encrypted || '';
    let api_key_masked = existing?.api_key_masked || '';
    if (input.clear_api_key === true) {
      api_key_encrypted = '';
      api_key_masked = '';
    } else if (typeof input.api_key === 'string' && input.api_key.trim() !== '') {
      const plain = input.api_key.trim();
      api_key_encrypted = await protectSecret(plain, { useDpapi });
      api_key_masked = maskApiKey(plain);
    }

    const record = {
      id,
      name: String(input.name || existing?.name || id).trim().slice(0, 80),
      base_url,
      model,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? existing.enabled !== false : true),
      supports_tools: input.supports_tools !== undefined ? Boolean(input.supports_tools) : (existing ? existing.supports_tools !== false : true),
      supports_vision: input.supports_vision !== undefined ? Boolean(input.supports_vision) : Boolean(existing?.supports_vision),
      max_tokens: Math.max(256, Math.min(65536, Math.round(Number(input.max_tokens) || existing?.max_tokens || 4096))),
      temperature: Number.isFinite(Number(input.temperature)) ? Math.max(0, Math.min(2, Number(input.temperature))) : (existing?.temperature ?? 0.2),
      timeout_seconds: Math.max(15, Math.min(1800, Math.round(Number(input.timeout_seconds) || existing?.timeout_seconds || 600))),
      api_key_encrypted,
      api_key_masked,
      updated_at: new Date().toISOString()
    };

    const nextProfiles = existing
      ? cfg.profiles.map(p => (p.id === id ? record : p))
      : [...cfg.profiles, record];
    const nextDefault = (input.set_default === true && record.enabled)
      ? record.id
      : (cfg.default_profile || (record.enabled ? record.id : ''));
    const nextToolExec = (input.set_tool_executor === true && record.enabled)
      ? record.id
      : (cfg.tool_executor_profile || (record.enabled && record.supports_tools !== false && !cfg.profiles.some(p => p.enabled !== false && p.supports_tools !== false) ? record.id : ''));
    const nextBackend = (input.default_backend && VALID_BACKENDS.has(String(input.default_backend)))
      ? String(input.default_backend)
      : (input.set_default === true ? 'auto' : cfg.default_backend);
    const nextCompaction = typeof input.use_for_compaction === 'boolean'
      ? input.use_for_compaction
      : cfg.use_for_compaction;
    await saveRaw({
      ...cfg,
      default_backend: nextBackend,
      default_profile: nextDefault,
      tool_executor_profile: nextToolExec,
      use_for_compaction: nextCompaction,
      profiles: nextProfiles
    });
    return { ok: true, profile: toPublicProfile(record), config: await getPublicConfig() };
  }

  async function setProfileEnabled(id, enabled) {
    const cfg = await loadRaw();
    const targetId = String(id || '').trim();
    const hit = cfg.profiles.find(p => p.id === targetId);
    if (!hit) throw Error('未找到指定的模型档案：' + targetId);
    const flag = Boolean(enabled);
    const nextProfiles = cfg.profiles.map(p => (p.id === targetId ? { ...p, enabled: flag, updated_at: new Date().toISOString() } : p));
    const firstActive = nextProfiles.find(p => p.enabled !== false)?.id || '';
    const nextDefault = (!flag && cfg.default_profile === targetId) ? firstActive : (cfg.default_profile || firstActive);
    const firstToolActive = nextProfiles.find(p => p.enabled !== false && p.supports_tools !== false)?.id || '';
    const nextToolExec = (!flag && cfg.tool_executor_profile === targetId) ? firstToolActive : cfg.tool_executor_profile;
    await saveRaw({
      ...cfg,
      default_profile: nextDefault,
      tool_executor_profile: nextToolExec,
      profiles: nextProfiles
    });
    return getPublicConfig();
  }

  async function deleteProfile(id) {
    const cfg = await loadRaw();
    const targetId = String(id || '').trim();
    const nextProfiles = cfg.profiles.filter(p => p.id !== targetId);
    const nextDefault = cfg.default_profile === targetId
      ? (nextProfiles.find(p => p.enabled !== false)?.id || '')
      : cfg.default_profile;
    const nextToolExec = cfg.tool_executor_profile === targetId
      ? (nextProfiles.find(p => p.enabled !== false && p.supports_tools !== false)?.id || '')
      : cfg.tool_executor_profile;
    const nextRoleProfiles = { ...(cfg.role_profiles || {}) };
    for (const [rk, rv] of Object.entries(nextRoleProfiles)) {
      if (rv === targetId) delete nextRoleProfiles[rk];
    }
    await saveRaw({
      ...cfg,
      default_profile: nextDefault,
      tool_executor_profile: nextToolExec,
      role_profiles: nextRoleProfiles,
      profiles: nextProfiles
    });
    return getPublicConfig();
  }

  function matchProfileInPool(pool, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    return pool.find(p =>
      String(p.id || '').toLowerCase() === q ||
      String(p.name || '').toLowerCase() === q ||
      String(p.model || '').toLowerCase() === q
    ) || pool.find(p =>
      String(p.model || '').toLowerCase().includes(q) ||
      String(p.name || '').toLowerCase().includes(q) ||
      String(p.id || '').toLowerCase().includes(q)
    ) || null;
  }

  async function resolveRuntimeProfileCandidates(requestedId = '', {
    requireVision = false,
    requireTools = false,
    role = '',
    includeDisabled = false
  } = {}) {
    const cfg = await loadRaw();
    const pool = includeDisabled ? [...cfg.profiles] : cfg.profiles.filter(p => p.enabled !== false);
    if (!pool.length) return [];

    const roleKey = String(role || '').trim().toLowerCase();
    const explicitReq = String(requestedId || '').trim();
    const roleTarget = (!explicitReq && roleKey && cfg.role_profiles?.[roleKey]) ? String(cfg.role_profiles[roleKey]).trim() : '';
    if (roleTarget.toLowerCase() === 'web_flash') return [];

    const ordered = [];
    const pushUnique = p => {
      if (p && !ordered.some(x => x.id === p.id)) ordered.push(p);
    };

    if (explicitReq) {
      const hit = matchProfileInPool(pool, explicitReq);
      if (!hit) return [];
      pushUnique(hit);
      for (const p of pool) {
        if (p.enabled !== false) pushUnique(p);
      }
    } else {
      if (roleTarget) {
        pushUnique(matchProfileInPool(pool, roleTarget));
      } else if (roleKey === 'image') {
        pushUnique(pool.find(p => IMAGE_MODEL_HINT_RE.test(String(p.model || ''))));
      }
      if ((TOOL_HEAVY_ROLES.has(roleKey) || requireTools) && cfg.tool_executor_profile) {
        if (String(cfg.tool_executor_profile).toLowerCase() === 'web_flash' && !roleTarget) return [];
        pushUnique(matchProfileInPool(pool, cfg.tool_executor_profile));
      }
      if (cfg.default_profile) {
        pushUnique(pool.find(p => p.id === cfg.default_profile));
      }
      for (const p of pool) pushUnique(p);
    }

    let filtered = ordered;
    if (requireVision) {
      filtered = filtered.filter(p => p.supports_vision);
    }
    if (requireTools) {
      const nativeToolCapable = filtered.filter(p => p.supports_tools !== false);
      const fallbackCapable = filtered.filter(p => p.supports_tools === false);
      filtered = [...nativeToolCapable, ...fallbackCapable];
    }

    const hydrated = [];
    for (const p of filtered) {
      const api_key = p.api_key_encrypted ? await unprotectSecret(p.api_key_encrypted) : '';
      hydrated.push({
        ...toPublicProfile(p),
        api_key
      });
    }
    return hydrated;
  }

  async function resolveRuntimeProfile(requestedId = '', opts = {}) {
    const list = await resolveRuntimeProfileCandidates(requestedId, opts);
    return list[0] || null;
  }

  async function testProfile(input = {}, { fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== 'function') throw Error('当前 Node 运行时不支持 fetch');
    let target = null;
    if (input.id && !input.base_url) {
      target = await resolveRuntimeProfile(input.id, { includeDisabled: true });
      if (!target) throw Error('未找到对应的模型档案：' + input.id);
    } else {
      const base_url = normalizeBaseUrl(input.base_url);
      const model = String(input.model || '').trim();
      if (!base_url || !model) throw Error('测试需要填写 base_url 和 model');
      let api_key = typeof input.api_key === 'string' ? input.api_key.trim() : '';
      if (!api_key && input.id) {
        const saved = await resolveRuntimeProfile(input.id, { includeDisabled: true });
        if (saved?.api_key) api_key = saved.api_key;
      }
      target = { base_url, model, api_key, supports_tools: input.supports_tools !== false };
    }

    const endpoint = target.base_url.endsWith('/chat/completions')
      ? target.base_url
      : `${target.base_url}/chat/completions`;
    const headers = { 'content-type': 'application/json' };
    if (target.api_key) headers.authorization = `Bearer ${target.api_key}`;

    const started = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120000);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal: ctl.signal,
        body: JSON.stringify({
          model: target.model,
          messages: [{ role: 'user', content: 'Reply with OK only.' }],
          max_tokens: 256,
          temperature: 0
        })
      });
      const text = await res.text();
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          elapsed_ms: Date.now() - started,
          error: `HTTP ${res.status}: ${text.slice(0, 240)}`
        };
      }
      let data = null;
      try { data = JSON.parse(text); } catch {}
      if (data?.error) {
        return {
          ok: false,
          status: res.status,
          elapsed_ms: Date.now() - started,
          error: String(data.error?.message || JSON.stringify(data.error)).slice(0, 240)
        };
      }
      const msg = data?.choices?.[0]?.message || {};
      const rawContent = msg?.content;
      let reply = Array.isArray(rawContent)
        ? rawContent.map(part => (typeof part === 'string' ? part : (part?.text || ''))).join('')
        : String(rawContent || '');
      if (!reply.trim()) {
        const reasoning = typeof msg?.reasoning_content === 'string'
          ? msg.reasoning_content.trim()
          : '';
        if (reasoning) {
          reply = reasoning.slice(0, 80) || 'OK (reasoning)';
        }
      }
      return {
        ok: true,
        status: res.status,
        elapsed_ms: Date.now() - started,
        model: data?.model || target.model,
        reply: String(reply).trim().slice(0, 120)
      };
    } catch (err) {
      return {
        ok: false,
        elapsed_ms: Date.now() - started,
        error: String(err?.message || err)
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function listApiModels(input = {}, { fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== 'function') throw Error('当前 Node 运行时不支持 fetch');
    let base_url = '';
    let api_key = '';
    if (input.id && !input.base_url) {
      const saved = await resolveRuntimeProfile(input.id, { includeDisabled: true });
      if (!saved) throw Error('未找到对应的模型档案：' + input.id);
      base_url = saved.base_url;
      api_key = saved.api_key || '';
    } else {
      base_url = normalizeBaseUrl(input.base_url);
      if (!base_url) throw Error('请先填写 Base URL');
      api_key = typeof input.api_key === 'string' ? input.api_key.trim() : '';
      if (!api_key && input.id) {
        const saved = await resolveRuntimeProfile(input.id, { includeDisabled: true });
        if (saved?.api_key) api_key = saved.api_key;
      }
    }
    const endpoint = base_url.endsWith('/models')
      ? base_url
      : `${base_url.replace(/\/chat\/completions$/i, '')}/models`;
    const headers = { accept: 'application/json' };
    if (api_key) headers.authorization = `Bearer ${api_key}`;

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetchImpl(endpoint, { method: 'GET', headers, signal: ctl.signal });
      const text = await res.text();
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      const parsed = JSON.parse(text);
      const rawList = Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed?.models) ? parsed.models : []);
      const models = [...new Set(
        rawList
          .map(item => (typeof item === 'string' ? item : (item?.id || item?.name || '')))
          .map(s => String(s || '').trim())
          .filter(Boolean)
      )].sort();
      return { ok: true, count: models.length, models: models.slice(0, 200) };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    filePath,
    isEconomyReceipts: () => (cachedConfig ? cachedConfig.economy_receipts !== false : true),
    getPublicConfig,
    updateSettings,
    upsertProfile,
    setProfileEnabled,
    deleteProfile,
    resolveRuntimeProfile,
    resolveRuntimeProfileCandidates,
    testProfile,
    listApiModels
  };
}
