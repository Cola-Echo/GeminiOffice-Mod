// Single Source of Truth (SOT) for runtime-policy.json Schema v2 (Wave 6A).
// Unifies policy reading, BOM stripping, lossless v1 + desktop-access.txt migration,
// fail-closed corrupt handling, atomic UTF-8 (no BOM) writes, and desktop-access.txt mirroring.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RUNTIME_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const POLICY_SCHEMA_VERSION = 2;
export const POLICY_FILENAME = 'runtime-policy.json';
export const DESKTOP_ACCESS_FILENAME = 'desktop-access.txt';

export const POLICY_MODES = Object.freeze(['autonomous', 'supervised', 'readonly']);
export const VALID_V2_MODES = new Set(POLICY_MODES);

export const OVERRIDE_KEYS = Object.freeze([
  'confirm_destructive',
  'confirm_finance',
  'confirm_program_exec',
  'allow_protected_read',
  'allow_protected_write',
  'taint_downgrade',
  'require_pre_submit_check',
  'allow_ext_mcp_sensitive'
]);

export const AUTONOMOUS_DEFAULT_OVERRIDES = Object.freeze({
  confirm_destructive: false,
  confirm_finance: false,
  confirm_program_exec: true,
  allow_protected_read: false,
  allow_protected_write: false,
  taint_downgrade: true,
  require_pre_submit_check: false,
  allow_ext_mcp_sensitive: false
});

export const SUPERVISED_DEFAULT_OVERRIDES = Object.freeze({
  confirm_destructive: true,
  confirm_finance: true,
  confirm_program_exec: true,
  allow_protected_read: false,
  allow_protected_write: false,
  taint_downgrade: true,
  require_pre_submit_check: true,
  allow_ext_mcp_sensitive: false
});

export const READONLY_DEFAULT_OVERRIDES = Object.freeze({
  confirm_destructive: true,
  confirm_finance: true,
  confirm_program_exec: true,
  allow_protected_read: false,
  allow_protected_write: false,
  taint_downgrade: true,
  require_pre_submit_check: true,
  allow_ext_mcp_sensitive: false
});

const LEGACY_PERMISSIVE_V1_MODES = new Set([
  '', 'normal', 'standard', 'full', 'background', 'parallel', 'handoff', 'unrestricted', 'trusted', 'supervised'
]);
const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254', '169.254.170.2', 'metadata.google.internal', 'metadata.goog', 'fd00:ec2::254'
]);
const VALID_TOOL_VIEW_MODES = new Set(['tier1', 'full', 'legacy']);
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

export function defaultOverridesForMode(mode) {
  if (mode === 'autonomous') return { ...AUTONOMOUS_DEFAULT_OVERRIDES };
  if (mode === 'readonly') return { ...READONLY_DEFAULT_OVERRIDES };
  return { ...SUPERVISED_DEFAULT_OVERRIDES };
}

export function desktopAccessMirrorForMode(mode, preferredLegacy = null) {
  if (mode === 'autonomous') return 'autonomous';
  if (mode === 'readonly') return 'readonly';
  if (preferredLegacy === 'background') return 'background';
  return 'full';
}

function sanitizeLanAllowlistBasic(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (!cleaned || cleaned.length > 128 || seen.has(cleaned)) continue;
    const hostPart = cleaned.split('/')[0].replace(/^\[|\]$/g, '');
    if (CLOUD_METADATA_HOSTS.has(hostPart)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function sanitizeToolViewMode(raw) {
  if (typeof raw !== 'string') return 'tier1';
  const low = raw.trim().toLowerCase();
  return VALID_TOOL_VIEW_MODES.has(low) ? low : 'tier1';
}

function sanitizeIsoTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  return trimmed;
}

function mergeOverrides(mode, rawOverrides) {
  const merged = defaultOverridesForMode(mode);
  // Old writers persisted every default. A global boolean cannot approve a command,
  // a credential read or a particular external tool/version.
  if (mode !== 'readonly' && rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
    for (const key of ['confirm_finance', 'confirm_destructive', 'require_pre_submit_check']) {
      if (typeof rawOverrides[key] === 'boolean') {
        merged[key] = rawOverrides[key];
      }
    }
  }
  return merged;
}

export function normalizeV2ModeInput(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = stripBom(raw).trim().toLowerCase();
  if (trimmed === 'autonomous') return { mode: 'autonomous', raw_mode: 'autonomous', legacy_access: 'autonomous' };
  if (trimmed === 'supervised') return { mode: 'supervised', raw_mode: 'supervised', legacy_access: 'full' };
  if (trimmed === 'full' || trimmed === 'trusted') return { mode: 'supervised', raw_mode: trimmed, legacy_access: 'full' };
  if (trimmed === 'background' || trimmed === 'parallel' || trimmed === 'handoff') {
    return { mode: 'supervised', raw_mode: trimmed, legacy_access: 'background' };
  }
  if (trimmed === 'normal' || trimmed === 'standard' || trimmed === 'unrestricted') {
    return { mode: 'supervised', raw_mode: trimmed, legacy_access: null };
  }
  if (trimmed === 'readonly') return { mode: 'readonly', raw_mode: 'readonly', legacy_access: 'readonly' };
  if (trimmed === 'read_only_validation') {
    return { mode: 'readonly', raw_mode: 'read_only_validation', legacy_access: 'readonly' };
  }
  return null;
}

function parseDesktopAccessText(rawText) {
  if (rawText === null || rawText === undefined) {
    return { present: false, value: null, corrupt: false };
  }
  const trimmed = stripBom(rawText).trim().toLowerCase();
  if (!trimmed) return { present: true, value: 'readonly', corrupt: true };
  if (trimmed === 'autonomous') return { present: true, value: 'autonomous', corrupt: false };
  if (trimmed === 'full' || trimmed === 'trusted' || trimmed === 'supervised') {
    return { present: true, value: 'full', corrupt: false };
  }
  if (trimmed === 'background') return { present: true, value: 'background', corrupt: false };
  if (trimmed === 'readonly' || trimmed === 'read_only_validation') {
    return { present: true, value: 'readonly', corrupt: false };
  }
  return { present: true, value: 'readonly', corrupt: true };
}

function makeCorruptPolicy(reason = 'corrupt_policy_json') {
  return {
    schema_version: POLICY_SCHEMA_VERSION,
    mode: 'readonly',
    raw_mode: 'readonly',
    access_mode: 'readonly',
    updated_at: null,
    updated_by: null,
    autonomous_acknowledged_at: null,
    overrides: defaultOverridesForMode('readonly'),
    lan_allowlist: [],
    tool_view_mode: 'tier1',
    corrupt: true,
    corrupt_reason: reason,
    migrated: false,
    source: 'corrupt_fallback'
  };
}

export function normalizePolicyV2(rawPolicy = {}, { desktopAccess = null } = {}) {
  if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
    return makeCorruptPolicy('policy_not_object');
  }
  const accessInfo = typeof desktopAccess === 'string'
    ? parseDesktopAccessText(desktopAccess)
    : { present: false, value: null, corrupt: false };
  const schemaVer = Number(rawPolicy.schema_version);
  const extras = {};
  if (typeof rawPolicy.lan_allowlist_locked === 'boolean') {
    extras.lan_allowlist_locked = rawPolicy.lan_allowlist_locked;
  }
  if (typeof rawPolicy.window_title_contains === 'string' && rawPolicy.window_title_contains.length > 0) {
    extras.window_title_contains = rawPolicy.window_title_contains;
  }
  const lanAllowlist = sanitizeLanAllowlistBasic(rawPolicy.lan_allowlist);
  const toolViewMode = sanitizeToolViewMode(rawPolicy.tool_view_mode);
  const updatedAt = sanitizeIsoTimestamp(rawPolicy.updated_at);
  const updatedBy = typeof rawPolicy.updated_by === 'string' && rawPolicy.updated_by.trim()
    ? rawPolicy.updated_by.trim().slice(0, 64)
    : null;
  const ackAt = sanitizeIsoTimestamp(rawPolicy.autonomous_acknowledged_at);

  // Explicit Schema v2+: runtime-policy.json is the authoritative SOT.
  if (Number.isInteger(schemaVer) && schemaVer >= POLICY_SCHEMA_VERSION) {
    const norm = typeof rawPolicy.mode === 'string' ? normalizeV2ModeInput(rawPolicy.mode) : null;
    if (!norm) return makeCorruptPolicy('invalid_v2_mode');
    const mode = norm.mode;
    const raw_mode = norm.raw_mode;
    let access_mode;
    if (mode === 'autonomous') access_mode = 'autonomous';
    else if (mode === 'readonly') access_mode = 'readonly';
    else access_mode = (norm.legacy_access === 'background' || accessInfo.value === 'background') ? 'background' : 'full';
    return {
      ...extras,
      schema_version: POLICY_SCHEMA_VERSION,
      mode,
      raw_mode,
      access_mode,
      updated_at: updatedAt,
      updated_by: updatedBy,
      autonomous_acknowledged_at: ackAt,
      overrides: mergeOverrides(mode, rawPolicy.overrides),
      lan_allowlist: lanAllowlist,
      tool_view_mode: toolViewMode,
      corrupt: false,
      corrupt_reason: null,
      migrated: false,
      source: 'v2'
    };
  }

  // Legacy v1 (no schema_version or < 2): lossless migration combining desktop-access.txt.
  if (rawPolicy.mode !== undefined && rawPolicy.mode !== null && typeof rawPolicy.mode !== 'string') {
    return makeCorruptPolicy('invalid_v1_mode_type');
  }
  const v1Mode = typeof rawPolicy.mode === 'string' ? stripBom(rawPolicy.mode).trim().toLowerCase() : '';
  let mode;
  let raw_mode;
  let access_mode;
  if (v1Mode === 'readonly' || v1Mode === 'read_only_validation') {
    mode = 'readonly';
    raw_mode = v1Mode;
    access_mode = 'readonly';
  } else if (v1Mode === 'autonomous') {
    if (accessInfo.present && accessInfo.value === 'readonly') {
      mode = 'readonly';
      raw_mode = 'readonly';
      access_mode = 'readonly';
    } else if (accessInfo.present && accessInfo.value === 'full') {
      mode = 'supervised';
      raw_mode = 'supervised';
      access_mode = 'full';
    } else if (accessInfo.present && accessInfo.value === 'background') {
      mode = 'supervised';
      raw_mode = 'supervised';
      access_mode = 'background';
    } else {
      mode = 'autonomous';
      raw_mode = 'autonomous';
      access_mode = 'autonomous';
    }
  } else if (LEGACY_PERMISSIVE_V1_MODES.has(v1Mode)) {
    if (accessInfo.value === 'readonly') {
      mode = 'readonly';
      raw_mode = 'readonly';
      access_mode = 'readonly';
    } else if (['background','parallel','handoff'].includes(v1Mode) || ['full','trusted','supervised'].includes(v1Mode)) {
      mode = 'supervised';
      raw_mode = 'supervised';
      access_mode = ['background','parallel','handoff'].includes(v1Mode) || accessInfo.value === 'background' ? 'background' : 'full';
    } else if (accessInfo.value === 'autonomous') {
      mode = 'autonomous';
      raw_mode = 'autonomous';
      access_mode = 'autonomous';
    } else if (accessInfo.value === 'full') {
      mode = 'supervised';
      raw_mode = 'supervised';
      access_mode = 'full';
    } else if (accessInfo.value === 'background') {
      mode = 'supervised';
      raw_mode = 'supervised';
      access_mode = 'background';
    } else {
      mode = 'supervised';
      raw_mode = v1Mode || 'normal';
      access_mode = 'background';
    }
  } else {
    return makeCorruptPolicy('unknown_v1_mode');
  }

  return {
    ...extras,
    schema_version: POLICY_SCHEMA_VERSION,
    mode,
    raw_mode,
    access_mode,
    updated_at: updatedAt,
    updated_by: updatedBy || 'migration',
    autonomous_acknowledged_at: ackAt,
    overrides: mergeOverrides(mode, rawPolicy.overrides),
    lan_allowlist: lanAllowlist,
    tool_view_mode: toolViewMode,
    corrupt: false,
    corrupt_reason: null,
    migrated: true,
    migrated_from: 'v1',
    source: 'v1_migrated'
  };
}

export function resolvePolicyFromTexts(policyText, desktopAccessText = null) {
  const accessInfo = parseDesktopAccessText(desktopAccessText);
  if (policyText === null || policyText === undefined) {
    let mode = 'supervised';
    let access_mode = 'background';
    if (accessInfo.value === 'autonomous') {
      mode = 'autonomous';
      access_mode = 'autonomous';
    } else if (accessInfo.value === 'readonly') {
      mode = 'readonly';
      access_mode = 'readonly';
    } else if (accessInfo.value === 'full') {
      mode = 'supervised';
      access_mode = 'full';
    }
    return {
      schema_version: POLICY_SCHEMA_VERSION,
      mode,
      raw_mode: mode === 'supervised' ? 'normal' : mode,
      access_mode,
      updated_at: null,
      updated_by: 'migration',
      autonomous_acknowledged_at: null,
      overrides: defaultOverridesForMode(mode),
      lan_allowlist: [],
      tool_view_mode: 'tier1',
      corrupt: false,
      corrupt_reason: null,
      migrated: true,
      migrated_from: 'missing_policy_file',
      source: 'desktop_access_fallback'
    };
  }
  const cleanJson = stripBom(policyText).trim();
  if (!cleanJson) {
    return makeCorruptPolicy('empty_policy_file');
  }
  let parsed;
  try {
    parsed = JSON.parse(cleanJson);
  } catch {
    return makeCorruptPolicy('invalid_json');
  }
  return normalizePolicyV2(parsed, { desktopAccess: desktopAccessText });
}

async function retryTransientFs(op, attempts = 5) {
  for (let i = 0; ; i++) {
    try {
      return await op();
    } catch (error) {
      if (i >= attempts - 1 || !RETRYABLE_FS_CODES.has(error?.code)) throw error;
      await delay(15 * (i + 1));
    }
  }
}

async function readOptionalUtf8(filePath, readFileFn = readFile) {
  try {
    const text = await retryTransientFs(() => readFileFn(filePath, 'utf8'));
    return { exists: true, ok: true, text };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ok: true, text: null };
    return { exists: false, ok: false, text: null, error };
  }
}

export async function readRuntimePolicyV2(runtimeRoot = DEFAULT_RUNTIME_ROOT, options = {}) {
  const dir = resolve(runtimeRoot || DEFAULT_RUNTIME_ROOT);
  const readFileFn = options?.fsOps?.readFile || readFile;
  const readViaHook = typeof options?.readPolicyFile === 'function' ? options.readPolicyFile : null;

  for (let attempt = 0; attempt < 3; attempt++) {
    let policyRes;
    let accessRes;
    if (readViaHook) {
      try {
        const [pText, aText] = await Promise.all([
          readViaHook(POLICY_FILENAME, null, { bypassCache: attempt > 0, policyDir: dir, fsOps: options?.fsOps || null }),
          readViaHook(DESKTOP_ACCESS_FILENAME, null, { bypassCache: attempt > 0, policyDir: dir, fsOps: options?.fsOps || null })
        ]);
        policyRes = { exists: pText !== null, ok: true, text: pText };
        accessRes = { exists: aText !== null, ok: true, text: aText };
      } catch {
        if (attempt < 2) {
          await delay(20 * (attempt + 1));
          continue;
        }
        return makeCorruptPolicy('io_error');
      }
    } else {
      [policyRes, accessRes] = await Promise.all([
        readOptionalUtf8(join(dir, POLICY_FILENAME), readFileFn),
        readOptionalUtf8(join(dir, DESKTOP_ACCESS_FILENAME), readFileFn)
      ]);
    }

    if (!policyRes.ok || !accessRes.ok) {
      if (attempt < 2) {
        await delay(20 * (attempt + 1));
        continue;
      }
      return makeCorruptPolicy('io_error');
    }

    const resolved = resolvePolicyFromTexts(
      policyRes.exists ? policyRes.text : null,
      accessRes.exists ? accessRes.text : null
    );
    // Retry briefly if JSON looks mid-write corrupt on first attempts.
    if (resolved.corrupt && attempt < 2) {
      await delay(20 * (attempt + 1));
      continue;
    }
    return resolved;
  }
  return makeCorruptPolicy('retry_exhausted');
}

export function readRuntimePolicyV2Sync(runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  const dir = resolve(runtimeRoot || DEFAULT_RUNTIME_ROOT);
  let policyText = null;
  let accessText = null;
  try {
    policyText = readFileSync(join(dir, POLICY_FILENAME), 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') return makeCorruptPolicy('io_error');
  }
  try {
    accessText = readFileSync(join(dir, DESKTOP_ACCESS_FILENAME), 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') return makeCorruptPolicy('io_error');
  }
  return resolvePolicyFromTexts(policyText, accessText);
}

async function writeAtomicUtf8NoBom(targetPath, text) {
  const dir = resolve(targetPath, '..');
  await mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${randomUUID().slice(0, 12)}.tmp`;
  const cleanText = stripBom(text);
  const buf = Buffer.from(cleanText, 'utf8');
  try {
    const fh = await open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(buf);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await retryTransientFs(() => rename(tmpPath, targetPath));
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

export function serializeRuntimePolicyV2(policy) {
  const doc = {
    schema_version: POLICY_SCHEMA_VERSION,
    mode: VALID_V2_MODES.has(policy.mode) ? policy.mode : 'readonly',
    updated_at: policy.updated_at || new Date().toISOString(),
    updated_by: policy.updated_by || 'executor',
    autonomous_acknowledged_at: policy.autonomous_acknowledged_at ?? null,
    overrides: mergeOverrides(policy.mode, policy.overrides),
    lan_allowlist: sanitizeLanAllowlistBasic(policy.lan_allowlist),
    tool_view_mode: sanitizeToolViewMode(policy.tool_view_mode)
  };
  if (typeof policy.lan_allowlist_locked === 'boolean') {
    doc.lan_allowlist_locked = policy.lan_allowlist_locked;
  }
  if (typeof policy.window_title_contains === 'string' && policy.window_title_contains.length > 0) {
    doc.window_title_contains = policy.window_title_contains;
  }
  return doc;
}

export async function writeRuntimePolicyV2(runtimeRoot = DEFAULT_RUNTIME_ROOT, patch = {}) {
  const dir = resolve(runtimeRoot || DEFAULT_RUNTIME_ROOT);
  const current = await readRuntimePolicyV2(dir);
  const inputPatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};

  let nextMode = current.mode;
  let preferredLegacyAccess = current.access_mode === 'background' ? 'background' : null;
  if (inputPatch.mode !== undefined && inputPatch.mode !== null && inputPatch.mode !== '') {
    const norm = normalizeV2ModeInput(String(inputPatch.mode));
    if (!norm) {
      throw Object.assign(new Error(`无效的策略模式: ${String(inputPatch.mode)}`), { code: 'INVALID_POLICY_MODE' });
    }
    nextMode = norm.mode;
    if (norm.legacy_access === 'background') preferredLegacyAccess = 'background';
    else if (norm.legacy_access === 'full' || norm.legacy_access === 'autonomous' || norm.legacy_access === 'readonly') {
      preferredLegacyAccess = norm.legacy_access;
    }
  }
  if (typeof inputPatch.desktop_access === 'string' && inputPatch.desktop_access.trim()) {
    const low = inputPatch.desktop_access.trim().toLowerCase();
    if (low === 'background' || low === 'full') preferredLegacyAccess = low;
  }

  const modeChanged = nextMode !== current.mode || current.corrupt || inputPatch.reset_overrides === true;
  const baseOverrides = modeChanged
    ? defaultOverridesForMode(nextMode)
    : mergeOverrides(nextMode, current.overrides);
  const nextOverrides = mergeOverrides(nextMode, { ...baseOverrides, ...(inputPatch.overrides || {}) });

  const nowIso = new Date().toISOString();
  let ackAt = current.autonomous_acknowledged_at ?? null;
  if (Object.hasOwn(inputPatch, 'autonomous_acknowledged_at')) {
    ackAt = sanitizeIsoTimestamp(inputPatch.autonomous_acknowledged_at);
  } else if (inputPatch.acknowledge_autonomous === true) {
    ackAt = nowIso;
  }

  const updatedBy = typeof inputPatch.updated_by === 'string' && inputPatch.updated_by.trim()
    ? inputPatch.updated_by.trim().slice(0, 64)
    : 'executor';

  const lanAllowlist = Array.isArray(inputPatch.lan_allowlist)
    ? sanitizeLanAllowlistBasic(inputPatch.lan_allowlist)
    : sanitizeLanAllowlistBasic(current.lan_allowlist);

  const toolViewMode = Object.hasOwn(inputPatch, 'tool_view_mode')
    ? sanitizeToolViewMode(inputPatch.tool_view_mode)
    : sanitizeToolViewMode(current.tool_view_mode);

  const doc = serializeRuntimePolicyV2({
    mode: nextMode,
    updated_at: nowIso,
    updated_by: updatedBy,
    autonomous_acknowledged_at: ackAt,
    overrides: nextOverrides,
    lan_allowlist: lanAllowlist,
    tool_view_mode: toolViewMode,
    ...(typeof inputPatch.lan_allowlist_locked === 'boolean'
      ? { lan_allowlist_locked: inputPatch.lan_allowlist_locked }
      : (typeof current.lan_allowlist_locked === 'boolean' ? { lan_allowlist_locked: current.lan_allowlist_locked } : {})),
    ...(typeof inputPatch.window_title_contains === 'string'
      ? { window_title_contains: inputPatch.window_title_contains }
      : (typeof current.window_title_contains === 'string' ? { window_title_contains: current.window_title_contains } : {}))
  });

  const mirrorAccess = desktopAccessMirrorForMode(nextMode, preferredLegacyAccess);
  await writeAtomicUtf8NoBom(join(dir, POLICY_FILENAME), JSON.stringify(doc, null, 2) + '\n');
  await writeAtomicUtf8NoBom(join(dir, DESKTOP_ACCESS_FILENAME), mirrorAccess + '\n');

  return {
    ...doc,
    raw_mode: doc.mode,
    access_mode: mirrorAccess,
    corrupt: false,
    corrupt_reason: null,
    migrated: false,
    source: 'v2'
  };
}

export async function repairRuntimePolicyV2(runtimeRoot = DEFAULT_RUNTIME_ROOT, patch = {}) {
  const dir = resolve(runtimeRoot || DEFAULT_RUNTIME_ROOT);
  const policyPath = join(dir, POLICY_FILENAME);
  const current = await readRuntimePolicyV2(dir);
  let backupPath = null;
  if (current.corrupt) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const cand = join(dir, `${POLICY_FILENAME}.corrupt.${stamp}.bak`);
    try {
      await copyFile(policyPath, cand);
      backupPath = cand;
    } catch {}
  }
  const repaired = await writeRuntimePolicyV2(dir, {
    mode: patch?.mode || current.access_mode,
    updated_by: patch?.updated_by || 'repair',
    ...(patch && typeof patch === 'object' ? patch : {}),
    repair: true
  });
  return { ...repaired, repaired: true, ...(backupPath ? { backup_path: backupPath } : {}) };
}

export function buildPolicySummary(policyV2) {
  const p = policyV2 && typeof policyV2 === 'object' ? policyV2 : makeCorruptPolicy('missing_policy');
  const mode = VALID_V2_MODES.has(p.mode) ? p.mode : 'readonly';
  const access_mode = p.access_mode || desktopAccessMirrorForMode(mode);
  return {
    schema_version: POLICY_SCHEMA_VERSION,
    mode,
    access_mode,
    corrupt: Boolean(p.corrupt),
    ...(p.corrupt_reason ? { corrupt_reason: p.corrupt_reason } : {}),
    autonomous_acknowledged_at: p.autonomous_acknowledged_at ?? null,
    overrides: mergeOverrides(mode, p.overrides),
    tool_view_mode: sanitizeToolViewMode(p.tool_view_mode)
  };
}

export default {
  DEFAULT_RUNTIME_ROOT,
  POLICY_SCHEMA_VERSION,
  POLICY_FILENAME,
  DESKTOP_ACCESS_FILENAME,
  POLICY_MODES,
  VALID_V2_MODES,
  OVERRIDE_KEYS,
  AUTONOMOUS_DEFAULT_OVERRIDES,
  SUPERVISED_DEFAULT_OVERRIDES,
  READONLY_DEFAULT_OVERRIDES,
  stripBom,
  defaultOverridesForMode,
  desktopAccessMirrorForMode,
  normalizeV2ModeInput,
  normalizePolicyV2,
  resolvePolicyFromTexts,
  readRuntimePolicyV2,
  readRuntimePolicyV2Sync,
  serializeRuntimePolicyV2,
  writeRuntimePolicyV2,
  repairRuntimePolicyV2,
  buildPolicySummary
};
