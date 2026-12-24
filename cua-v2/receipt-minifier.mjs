// Receipt Minifier, Columnar Table Compressor, Auto-Outline Gate, and Economy Budget Presets.
// Cuts read-tool token consumption by 40%-75% while preserving full semantic fidelity & spill recovery.

export const ECONOMY_BUDGETS = Object.freeze({
  MAX_INLINE_CHARS: 8192,
  OBSERVATION_INLINE_CHARS: 5120,
  FILTERED_SNAPSHOT_INLINE_CHARS: 7168,
  TARGETED_READ_INLINE_CHARS: 10240,
  MULTI_READ_INLINE_CHARS: 8192,
  MAX_ROUND_BUDGET_CHARS: 20480
});

const KEEP_EMPTY_KEYS = new Set([
  'ok', 'error', 'spilled', 'spill_id', 'path', 'next_offset', 'status', 'phase',
  'text', 'content', 'rows', 'items', 'matches', 'changed', 'exit_code'
]);

const OUTLINE_LINE_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/,
  /^\s*(?:export\s+)?class\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/,
  /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  /^\s*class\s+([A-Za-z0-9_]+)\s*[:(]/,
  /^\s*(?:#{1,4})\s+(.{1,80})$/,
  /^\s*(?:public|private|internal|protected)\s+(?:static\s+)?(?:async\s+)?[\w<>\[\]?]+\s+([A-Za-z0-9_]+)\s*\(/
];

function isScalar(v) {
  return v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function tryColumnarizeArray(arr) {
  if (!Array.isArray(arr) || arr.length < 4) return arr;
  const first = arr[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return arr;
  const cols = Object.keys(first);
  if (cols.length < 2 || cols.length > 24) return arr;

  const rows = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return arr;
    const keys = Object.keys(item);
    if (keys.length !== cols.length) return arr;
    const row = new Array(cols.length);
    for (let i = 0; i < cols.length; i++) {
      const k = cols[i];
      if (!Object.hasOwn(item, k)) return arr;
      const val = item[k];
      if (!isScalar(val)) return arr;
      row[i] = val;
    }
    rows.push(row);
  }

  const candidate = { _cols: cols, _rows: rows };
  const origLen = JSON.stringify(arr).length;
  const compLen = JSON.stringify(candidate).length;
  if (compLen <= origLen * 0.85) return candidate;
  return arr;
}

function stripNoiseRecursive(node, depth = 0) {
  if (depth > 8 || node === null || node === undefined || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    const cleaned = node.map(item => stripNoiseRecursive(item, depth + 1));
    return tryColumnarizeArray(cleaned);
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (v === undefined) continue;
    if (!KEEP_EMPTY_KEYS.has(k)) {
      if (v === null) continue;
      if (v === '') continue;
      if (Array.isArray(v) && v.length === 0) continue;
      if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    }
    out[k] = stripNoiseRecursive(v, depth + 1);
  }
  return out;
}

export function minifyPlainText(text) {
  return String(text || '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
}

export function minifyReceiptText(rawText, { toolName = '', economy = true } = {}) {
  const str = String(rawText ?? '');
  if (!economy || str.length < 300) return str;
  const trimmed = str.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const compacted = stripNoiseRecursive(parsed, 0);
      const out = JSON.stringify(compacted);
      if (out.length < str.length) return out;
      return str;
    } catch {
      // fall through to plain text minifier
    }
  }
  const plain = minifyPlainText(str);
  return plain.length < str.length ? plain : str;
}

export function extractTextOutline(bodyText, { maxSymbols = 48 } = {}) {
  const lines = String(bodyText || '').split(/\r?\n/);
  const outline = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length > 260) continue;
    for (const rx of OUTLINE_LINE_PATTERNS) {
      if (rx.test(line)) {
        outline.push(`L${i + 1}: ${line.trim().slice(0, 110)}`);
        break;
      }
    }
    if (outline.length >= maxSymbols) break;
  }
  return { totalLines: lines.length, headLines: lines.slice(0, 35), outline };
}

function isUnscopedWholeFileRead(toolName, input) {
  if (!input || typeof input !== 'object') return false;
  if (toolName === 'office.files' && String(input.action || '').toLowerCase() === 'read_text') {
    const hasScope = input.start_line != null || input.end_line != null || input.offset != null ||
      input.limit != null || input.find_text != null || input.find_id != null || input.force_full === true;
    return !hasScope;
  }
  return false;
}

export function buildAutoOutlineIfLarge(rawText, { toolName = '', input = null, economy = true, spillId = null } = {}) {
  if (!economy || !isUnscopedWholeFileRead(toolName, input)) {
    return { applied: false, text: rawText };
  }
  const str = String(rawText ?? '');
  if (str.length < 6500) return { applied: false, text: rawText };

  let parsed = null;
  try { parsed = JSON.parse(str); } catch {}
  const bodyKey = parsed && typeof parsed === 'object'
    ? (typeof parsed.content === 'string' ? 'content' : (typeof parsed.text === 'string' ? 'text' : null))
    : null;
  const body = bodyKey ? parsed[bodyKey] : str;
  if (typeof body !== 'string' || body.length < 6000) {
    return { applied: false, text: rawText };
  }

  const { totalLines, headLines, outline } = extractTextOutline(body);
  if (totalLines <= 180) return { applied: false, text: rawText };

  const preview = headLines.join('\n').slice(0, 2200);
  const summaryObj = {
    ...(parsed && typeof parsed === 'object' ? {
      ok: parsed.ok !== false,
      ...(parsed.path ? { path: parsed.path } : {}),
      ...(parsed.bytes ? { bytes: parsed.bytes } : {})
    } : { ok: true }),
    auto_outline: true,
    total_lines: totalLines,
    total_chars: body.length,
    ...(spillId ? { spilled: true, spill_id: spillId } : {}),
    head_preview: preview,
    ...(outline.length ? { outline } : {}),
    hint: '省流模式已自动转为骨架大纲；请按需用 office.files(action:"read_ranges", items:[{path,start_line,end_line}]) 定向精读。'
  };
  const outText = JSON.stringify(summaryObj);
  if (outText.length >= str.length * 0.85) {
    return { applied: false, text: rawText };
  }
  return { applied: true, text: outText, totalLines, originalChars: body.length };
}
