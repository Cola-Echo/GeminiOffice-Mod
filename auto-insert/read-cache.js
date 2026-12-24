// Wave 6B (Arbitration J + C-08): Standalone Read Cache, Line-Interval Subtraction,
// Multi-Hunk Unified Diff, Edit-Through Write-Back Cache & _known_etags Lease Client.
// Loaded in manifest.json BEFORE native-mcp-engine.js; zero DOM innerHTML, zero external deps.
(() => {
  if (globalThis.GeminiOfficeReadCache) return;

  const CHAT_SEEN_MAX_ROUNDS = 40;
  const CHAT_SEEN_MAX_ENTRIES = 256;
  const CHAT_SEEN_MAX_BYTES = 16 * 1024 * 1024;
  const CHAT_SEEN_INDEX_KEY = 'go-chat-seen-digest-v1';
  const CHAT_SEEN_INDEX_MAX_CHATS = 16;
  const CHAT_SEEN_INDEX_MAX_PER_CHAT = 64;
  const READ_PAYLOAD_FIELDS = new Set([
    'controls', 'marks', 'main_text', 'text', 'content', 'rows', 'items',
    'entries', 'matches', 'results', 'records', 'output', 'files',
    'parameters', 'lines', 'ranges', 'preview', 'sheets'
  ]);
  const LINE_NUM_PREFIX_RE = /^\d+\| /;
  const DEDUP_STUB_STRIP_KEYS = [
    'encoding', 'bytes', 'size', 'mtime_ns', 'mtime', 'etag', 'sha256',
    'file_sha256', 'total_chars', 'total_lines', 'next_line', 'offset',
    'next_offset', 'ok', 'index', 'truncated', 'line_count', 'chars',
    'etag_lease_hit', 'unchanged', '_edit_through'
  ];

  const stripLineNumPrefix = line => typeof line === 'string' ? line.replace(LINE_NUM_PREFIX_RE, '') : '';
  const stripLineNumPrefixesInText = str => typeof str === 'string' ? str.split('\n').map(stripLineNumPrefix).join('\n') : '';

  const defaultCanonicalOutput = p => String(p || '').replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  const normSlashLower = p => String(p || '').trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

  function defaultStableValue(_key, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  }

  function fastDigestHash(str) {
    const s = String(str || '');
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + '_' + s.length;
  }

  function parseCompactEtagString(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const parts = s.split(':');
    if (parts.length >= 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
      return {
        etag: s,
        mtime_ns: parts[0],
        size: Number(parts[1]),
        ...(parts[2] ? { sha16: parts[2].toLowerCase() } : {})
      };
    }
    return { etag: s };
  }

  function extractFileEtag(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (typeof obj.post_etag === 'string' && obj.post_etag.trim()) {
      return normalizePostEtag(obj.post_etag);
    }
    if (obj.post_etag && typeof obj.post_etag === 'object') {
      return normalizePostEtag(obj.post_etag);
    }
    const rawMtime = obj.mtime_ns ?? obj.mtimeNs ?? obj.mtime ?? obj.etag?.mtime_ns ?? null;
    const rawSize = obj.size ?? obj.bytes ?? obj.etag?.size ?? null;
    const sha = obj.file_sha256 ?? obj.sha256 ?? obj.etag?.sha256 ?? null;
    const etagStr = typeof obj.etag === 'string' && obj.etag.trim() ? obj.etag.trim() : '';
    const parsed = etagStr ? parseCompactEtagString(etagStr) : null;
    if (rawMtime == null && rawSize == null && !sha && !etagStr) return null;
    // IMPORTANT: 19-digit mtime_ns JSON numbers exceed JS Number.MAX_SAFE_INTEGER (2^53-1) and lose precision!
    // Always prefer the exact lossless decimal string parsed from `etag` ("mtime_ns:size:sha16") when available.
    const mtime = parsed?.mtime_ns != null ? parsed.mtime_ns : rawMtime;
    const size = parsed?.size != null ? parsed.size : rawSize;
    return {
      ...(mtime != null ? { mtime_ns: mtime } : {}),
      ...(size != null ? { size } : {}),
      ...(typeof sha === 'string' && sha ? { sha256: sha } : {}),
      ...(etagStr ? { etag: etagStr } : {})
    };
  }

  function normalizePostEtag(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
      const parsed = parseCompactEtagString(raw);
      return parsed ? {
        etag: parsed.etag,
        ...(parsed.mtime_ns != null ? { mtime_ns: parsed.mtime_ns } : {}),
        ...(parsed.size != null ? { size: parsed.size } : {})
      } : null;
    }
    if (typeof raw === 'object') {
      return extractFileEtag(raw);
    }
    return null;
  }

  function formatKnownEtagString(etagObj) {
    if (!etagObj) return '';
    if (typeof etagObj === 'string') return etagObj.trim();
    if (typeof etagObj.etag === 'string' && etagObj.etag.trim()) return etagObj.etag.trim();
    if (etagObj.mtime_ns != null && etagObj.size != null) {
      const sha = typeof etagObj.sha256 === 'string' && etagObj.sha256 ? ':' + etagObj.sha256.slice(0, 16) : '';
      return `${etagObj.mtime_ns}:${etagObj.size}${sha}`;
    }
    if (typeof etagObj.sha256 === 'string' && etagObj.sha256) return etagObj.sha256;
    return '';
  }

  function etagStringsCompatible(a, b) {
    if (!a || !b) return true;
    if (a === b) return true;
    // Allow stat-only "mtime:size" to match full "mtime:size:sha16" prefix.
    if (a.startsWith(b + ':') || b.startsWith(a + ':')) return true;
    return false;
  }

  function etagsConflict(prevEtag, curEtag) {
    if (!prevEtag || !curEtag) return false;
    if (prevEtag.sha256 && curEtag.sha256 && prevEtag.sha256 !== curEtag.sha256) return true;
    if (prevEtag.etag && curEtag.etag) {
      if (!etagStringsCompatible(prevEtag.etag, curEtag.etag)) return true;
      // Exact/compatible canonical etag strings already verify mtime_ns + size (+ sha16) without float64 loss!
      return false;
    }
    if (prevEtag.mtime_ns != null && curEtag.mtime_ns != null && String(prevEtag.mtime_ns) !== String(curEtag.mtime_ns)) {
      const aNum = Number(prevEtag.mtime_ns), bNum = Number(curEtag.mtime_ns);
      const unsafeFloat = (typeof prevEtag.mtime_ns === 'number' && !Number.isSafeInteger(prevEtag.mtime_ns)) ||
        (typeof curEtag.mtime_ns === 'number' && !Number.isSafeInteger(curEtag.mtime_ns));
      if (!(unsafeFloat && Number.isFinite(aNum) && Number.isFinite(bNum) && Math.abs(aNum - bNum) <= 1024)) {
        return true;
      }
    }
    if (prevEtag.size != null && curEtag.size != null && Number(prevEtag.size) !== Number(curEtag.size)) return true;
    return false;
  }

  function stripFullHitStubMeta(obj, keepSha = false) {
    if (!obj || typeof obj !== 'object') return obj;
    for (const k of DEDUP_STUB_STRIP_KEYS) {
      if (!keepSha || (k !== 'sha256' && k !== 'file_sha256')) delete obj[k];
    }
    return obj;
  }

  function stripEditThroughFromReceipt(rawJsonStr) {
    if (typeof rawJsonStr !== 'string' || !rawJsonStr.includes('_edit_through')) return rawJsonStr;
    const trimmed = rawJsonStr.trimStart();
    if (!trimmed.startsWith('{')) return rawJsonStr;
    try {
      const obj = JSON.parse(rawJsonStr);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Object.hasOwn(obj, '_edit_through')) return rawJsonStr;
      delete obj._edit_through;
      return JSON.stringify(obj);
    } catch {
      return rawJsonStr;
    }
  }

  function slimReadReceiptForLlm(call, rawJsonStr) {
    if (typeof rawJsonStr !== 'string' || !rawJsonStr.startsWith('{')) return rawJsonStr;
    const cleaned = rawJsonStr.includes('_edit_through') ? stripEditThroughFromReceipt(rawJsonStr) : rawJsonStr;
    if (call?.args?.result_view === 'full') return cleaned;
    const name = String(call?.name || '');
    const isFilesRead = name === 'office.files' && ['read_text', 'read_ranges'].includes(call?.args?.action);
    const isCodeRead = name === 'office.code_context' && call?.args?.mode === 'read';
    if (!isFilesRead && !isCodeRead) return cleaned;
    let obj;
    try { obj = JSON.parse(cleaned); } catch { return cleaned; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.ok === false) return cleaned;
    const stripMeta = rec => {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec) || rec.ok === false) return;
      const ref = rec.unchanged_from;
      if (ref?.round && !ref.splices && !ref.diffs && (!ref.fields?.length ||
          ref.fields.length === 1 && ['text', 'content'].includes(ref.fields[0]))) {
        const range = ref.covered_ranges?.[0];
        const start = range?.source_range?.[0] ?? range?.start_line ?? rec.start_line;
        const end = range?.source_range?.[1] ?? range?.end_line ?? rec.end_line;
        rec.seen = (ref.token ? ref.token + '/' : '') + 'r' + ref.round +
          (ref.call_id ? '/' + ref.call_id : '') + (start && end ? '#L' + start + '-' + end : '');
        if (ref.covered_ranges && (ref.covered_ranges.length > 1 || range?.line_shift || ref.uncovered_ranges))
          rec.covered_ranges = ref.covered_ranges;
        if (ref.uncovered_ranges) rec.uncovered_ranges = ref.uncovered_ranges;
        delete rec.unchanged_from;
      }
      delete rec.bytes;
      delete rec.mtime_ns;
      delete rec.mtime;
      delete rec.etag;
      delete rec.index;
      delete rec._edit_through;
      if (!isCodeRead) { delete rec.sha256; delete rec.file_sha256; }
      if (rec.total_lines != null) { delete rec.size; delete rec.total_chars; }
      delete rec.encoding;
      delete rec.offset;
      delete rec.next_offset;
      if (rec.ok === true) delete rec.ok;
    };
    stripMeta(obj);
    for (const arrKey of ['items', 'files', 'results', 'ranges']) {
      const arr = obj[arrKey];
      if (!Array.isArray(arr) || !arr.length) continue;
      for (const it of arr) stripMeta(it);
      // Lift common directory prefix into top-level root when >=2 multi-file entries share a path prefix.
      if (arr.length >= 2 && !obj.root) {
        const normPaths = arr.map(it => typeof it?.path === 'string' ? it.path.replaceAll('\\', '/') : '').filter(Boolean);
        if (normPaths.length === arr.length && normPaths.every(p => p.includes('/'))) {
          let prefix = normPaths[0].slice(0, normPaths[0].lastIndexOf('/') + 1);
          for (let i = 1; i < normPaths.length && prefix; i++) {
            while (prefix && !normPaths[i].startsWith(prefix)) {
              const cut = prefix.slice(0, -1).lastIndexOf('/');
              prefix = cut >= 0 ? prefix.slice(0, cut + 1) : '';
            }
          }
          if (prefix.length >= 8) {
            obj.root = prefix.slice(0, -1);
            for (const it of arr) {
              if (typeof it?.path === 'string') {
                const np = it.path.replaceAll('\\', '/');
                if (np.startsWith(prefix)) it.path = np.slice(prefix.length);
              }
            }
          }
        }
      }
    }
    try {
      const slimmed = JSON.stringify(obj);
      return slimmed.length <= cleaned.length ? slimmed : cleaned;
    } catch {
      return cleaned;
    }
  }

  function resolveLiftedItemPath(itemPath, rootPrefix) {
    const raw = String(itemPath || '').trim();
    if (!raw) return '';
    if (!rootPrefix) return raw;
    if (/^[A-Za-z]:[\\/]|^\//.test(raw)) return raw;
    const cleanRoot = String(rootPrefix).replace(/[\\/]+$/, '');
    return cleanRoot ? cleanRoot + '/' + raw.replace(/^[\\/]+/, '') : raw;
  }

  function mergeLineRanges(ranges) {
    if (!Array.isArray(ranges) || !ranges.length) return [];
    const sorted = ranges
      .filter(r => Array.isArray(r) && Number.isFinite(Number(r[0])) && Number.isFinite(Number(r[1])) && Number(r[1]) >= Number(r[0]) && Number(r[0]) >= 1)
      .map(r => [Math.floor(Number(r[0])), Math.floor(Number(r[1]))])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (!sorted.length) return [];
    const merged = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const cur = sorted[i];
      const last = merged[merged.length - 1];
      if (cur[0] <= last[1] + 1) {
        if (cur[1] > last[1]) last[1] = cur[1];
      } else {
        merged.push(cur);
      }
    }
    return merged;
  }

  function normalizeLineShifts(rawShifts) {
    if (!Array.isArray(rawShifts) || !rawShifts.length) return [];
    const list = [];
    for (const s of rawShifts) {
      if (!s || typeof s !== 'object') continue;
      const oldStart = Math.floor(Number(s.old_start ?? s.oldStart ?? 0));
      const oldCount = Math.max(0, Math.floor(Number(s.old_count ?? s.oldCount ?? 0)));
      const newStart = Math.floor(Number(s.new_start ?? s.newStart ?? oldStart));
      const newCount = Math.max(0, Math.floor(Number(s.new_count ?? s.newCount ?? 0)));
      if (!Number.isFinite(oldStart) || oldStart < 1) continue;
      list.push({ old_start: oldStart, old_count: oldCount, new_start: newStart, new_count: newCount });
    }
    list.sort((a, b) => a.old_start - b.old_start);
    return list;
  }

  // Apply Edit-Through line shifts to a single cached line segment.
  // Preserves untouched pre-hunk and shifted post-hunk slices, invalidating only edited hunk lines.
  function applyLineShiftsToSegment(seg, shifts, nextEtag) {
    if (!seg || !Array.isArray(seg.lines) || !seg.lines.length) return [];
    const segStart = seg.start;
    const segEnd = seg.end;
    if (!shifts.length) {
      return [{ ...seg, etag: nextEtag || seg.etag }];
    }
    // Build surviving pieces by walking shifts in old-line ascending order.
    const out = [];
    let cursorOld = segStart;
    let cumDelta = 0;
    for (const sh of shifts) {
      const hunkOldStart = sh.old_start;
      const hunkOldEnd = sh.old_count > 0 ? (sh.old_start + sh.old_count - 1) : (sh.old_start - 1);
      const delta = sh.new_count - sh.old_count;
      // If shift is completely before this segment, just accumulate line offset delta.
      if (sh.old_count > 0 ? hunkOldEnd < segStart : hunkOldStart <= segStart) {
        cumDelta += delta;
        continue;
      }
      // Pure insertion strictly after this segment -> segment unaffected by this and later shifts.
      if (hunkOldStart > segEnd) {
        break;
      }
      // Emit surviving prefix before this hunk (with current cumDelta).
      const safeBeforeEnd = sh.old_count > 0 ? Math.min(segEnd, hunkOldStart - 1) : Math.min(segEnd, hunkOldStart - 1);
      if (safeBeforeEnd >= cursorOld) {
        const sliceLines = seg.lines.slice(cursorOld - segStart, safeBeforeEnd - segStart + 1);
        const newStart = cursorOld + cumDelta;
        const newEnd = safeBeforeEnd + cumDelta;
        if (newStart >= 1 && sliceLines.length === (newEnd - newStart + 1)) {
          out.push({
            ...seg,
            start: newStart,
            origStart: (seg.origStart ?? seg.start) + (cursorOld - segStart),
            end: newEnd,
            lines: sliceLines,
            etag: nextEtag || seg.etag,
            bytes: sliceLines.reduce((n, l) => n + l.length + 1, 0) * 2,
            editShifted: cumDelta !== 0 || seg.editShifted === true
          });
        }
      }
      // Advance cursorOld past the invalidated hunk lines (if old_count > 0) or stay at insertion point (if old_count === 0).
      if (sh.old_count > 0) {
        cursorOld = Math.max(cursorOld, hunkOldEnd + 1);
      } else {
        cursorOld = Math.max(cursorOld, hunkOldStart);
      }
      cumDelta += delta;
      if (cursorOld > segEnd) break;
    }
    // Emit surviving tail after the last overlapping shift.
    if (cursorOld <= segEnd) {
      const sliceLines = seg.lines.slice(cursorOld - segStart, segEnd - segStart + 1);
      const newStart = cursorOld + cumDelta;
      const newEnd = segEnd + cumDelta;
      if (newStart >= 1 && sliceLines.length === (newEnd - newStart + 1)) {
        out.push({
          ...seg,
          start: newStart,
          origStart: (seg.origStart ?? seg.start) + (cursorOld - segStart),
          end: newEnd,
          lines: sliceLines,
          etag: nextEtag || seg.etag,
          bytes: sliceLines.reduce((n, l) => n + l.length + 1, 0) * 2,
          editShifted: cumDelta !== 0 || seg.editShifted === true
        });
      }
    }
    return out;
  }

  // One contiguous edit is easy to apply to a confirmed original without
  // guessing at row identity. Keep table headers and other metadata exact.
  function readSplice(before, after) {
    let unit;
    if (typeof before === 'string' && typeof after === 'string') {
      unit = 'lines'; before = before.split('\n'); after = after.split('\n');
    } else if (Array.isArray(before) && Array.isArray(after)) {
      unit = 'items';
    } else if (Array.isArray(before?.rows) && Array.isArray(after?.rows)) {
      const { rows: oldRows, ...oldHeader } = before, { rows: newRows, ...newHeader } = after;
      if (JSON.stringify(oldHeader) !== JSON.stringify(newHeader)) return null;
      unit = 'rows'; before = oldRows; after = newRows;
    } else return null;
    const equal = (left, right) => left === right || typeof left === 'object' && typeof right === 'object' && JSON.stringify(left) === JSON.stringify(right);
    let start = 0, tail = 0;
    const limit = Math.min(before.length, after.length);
    while (start < limit && equal(before[start], after[start])) start++;
    while (tail < limit - start && equal(before[before.length - 1 - tail], after[after.length - 1 - tail])) tail++;
    if (!start && !tail) return null;
    return { unit, start, remove: before.length - start - tail, insert: after.slice(start, after.length - tail) };
  }

  // Multi-Hunk Unified Diff via trimmed Myers O(ND) diff (100% lossless line-level reconstruction).
  function computeMultiHunkUnifiedDiff(beforeStr, afterStr, contextLines = 2) {
    if (typeof beforeStr !== 'string' || typeof afterStr !== 'string' || beforeStr === afterStr) return null;
    const oldLines = beforeStr.split('\n');
    const newLines = afterStr.split('\n');
    const totalLines = Math.max(oldLines.length, newLines.length);
    if (totalLines < 4 || totalLines > 12000) return null;
    let prefix = 0, suffix = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
    while (suffix < minLen - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
    const A = oldLines.slice(prefix, oldLines.length - suffix);
    const B = newLines.slice(prefix, newLines.length - suffix);
    const N = A.length, M = B.length;
    if (N === 0 && M === 0) return null;
    const maxD = Math.min(600, Math.floor(totalLines * 0.35) + 6);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;
    for (let d = 0; d <= maxD; d++) {
      trace.push(new Int32Array(v));
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while (x < N && y < M && A[x] === B[y]) { x++; y++; }
        v[offset + k] = x;
        if (x >= N && y >= M) { foundD = d; break; }
      }
      if (foundD >= 0) break;
    }
    if (foundD < 0) return null;
    const midOps = [];
    let x = N, y = M;
    for (let d = foundD; d > 0; d--) {
      const prevV = trace[d];
      const k = x - y;
      let prevK;
      if (k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1])) prevK = k + 1;
      else prevK = k - 1;
      const prevX = prevV[offset + prevK];
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        midOps.push({ type: '=', a: prefix + x - 1, b: prefix + y - 1 });
        x--; y--;
      }
      if (x === prevX) {
        midOps.push({ type: '+', b: prefix + y - 1 });
        y--;
      } else {
        midOps.push({ type: '-', a: prefix + x - 1 });
        x--;
      }
    }
    while (x > 0 && y > 0) {
      midOps.push({ type: '=', a: prefix + x - 1, b: prefix + y - 1 });
      x--; y--;
    }
    midOps.reverse();
    const ops = [];
    const leadCtx = Math.min(prefix, contextLines);
    for (let i = prefix - leadCtx; i < prefix; i++) ops.push({ type: '=', a: i, b: i });
    for (const op of midOps) ops.push(op);
    const trailCtx = Math.min(suffix, contextLines);
    for (let i = 0; i < trailCtx; i++) ops.push({ type: '=', a: oldLines.length - suffix + i, b: newLines.length - suffix + i });
    let curOld = prefix - leadCtx, curNew = prefix - leadCtx;
    let deleted = 0, inserted = 0;
    const editIndices = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      op.oldLine = curOld;
      op.newLine = curNew;
      if (op.type === '=') { curOld++; curNew++; }
      else if (op.type === '-') { curOld++; deleted++; editIndices.push(i); }
      else { curNew++; inserted++; editIndices.push(i); }
    }
    if (!editIndices.length) return null;
    const changedRatio = Math.max(deleted, inserted) / Math.max(1, totalLines);
    if (changedRatio >= 0.30) return null;
    const groups = [];
    let gStart = editIndices[0], gEnd = editIndices[0];
    for (let i = 1; i < editIndices.length; i++) {
      if (editIndices[i] - gEnd <= contextLines * 2 + 1) {
        gEnd = editIndices[i];
      } else {
        groups.push([gStart, gEnd]);
        gStart = gEnd = editIndices[i];
      }
    }
    groups.push([gStart, gEnd]);
    const chunks = [];
    for (const [es, ee] of groups) {
      const hs = Math.max(0, es - contextLines);
      const he = Math.min(ops.length - 1, ee + contextLines);
      let oldCount = 0, newCount = 0;
      const bodyLines = [];
      for (let i = hs; i <= he; i++) {
        const op = ops[i];
        if (op.type === '=') { oldCount++; newCount++; bodyLines.push(' ' + oldLines[op.a]); }
        else if (op.type === '-') { oldCount++; bodyLines.push('-' + oldLines[op.a]); }
        else { newCount++; bodyLines.push('+' + newLines[op.b]); }
      }
      const firstOp = ops[hs];
      const oldStart = oldCount === 0 ? firstOp.oldLine : (firstOp.oldLine + 1);
      const newStart = newCount === 0 ? firstOp.newLine : (firstOp.newLine + 1);
      chunks.push('@@ -' + oldStart + ',' + oldCount + ' +' + newStart + ',' + newCount + ' @@\n' + bodyLines.join('\n'));
    }
    const patch = chunks.join('\n');
    if (patch.length >= afterStr.length * 0.45) return null;
    return { patch, hunks: groups.length, changedRatio };
  }

  function create(deps = {}) {
    const chatRouteRe = deps.chatRouteRe || /^(?:\/u\/\d+)?\/(?:app|gem\/[\w-]+)\/[\w-]+\/?$/;
    const canonicalChatRouteKey = deps.canonicalChatRouteKey || (r => String(r || '').replace(/\/+$/, ''));
    const canonicalOutput = deps.canonicalOutput || defaultCanonicalOutput;
    const stableValue = deps.stableValue || defaultStableValue;
    const postedCharacters = deps.postedCharacters || (s => String(s || '').replace(/\s+/g, ''));
    const spacedPostedCharacters = deps.spacedPostedCharacters || (s => String(s || '').replace(/\s+/g, ' ').trim());
    const queryContains = deps.queryContains || (() => false);
    const receiptUserText = deps.receiptUserText || (row => row?.querySelector?.('user-query')?.textContent || '');
    const storedCall = deps.storedCall || (entry => ({ name: entry?.name || '', args: {} }));
    const getProtocol = () => deps.protocol || globalThis.GeminiOfficeProtocol;
    const getCatalog = () => typeof deps.getCatalog === 'function' ? deps.getCatalog() : null;
    const getRoundReceiptLimit = () => typeof deps.getRoundReceiptLimit === 'function' ? deps.getRoundReceiptLimit() : 49152;
    const updateLocalStorageMapCrdt = deps.updateLocalStorageMapCrdt || null;
    const getDocument = () => deps.document || (typeof document !== 'undefined' ? document : null);
    const getLocation = () => deps.location || (typeof location !== 'undefined' ? location : { pathname: '' });
    const getChrome = () => deps.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const getNavigator = () => deps.navigator || (typeof navigator !== 'undefined' ? navigator : null);

    // chatKey -> { route, seq, peakRowCount, invalidatedAtSeq, entries, fileIntervals, digestIndex }
    const chatSeenArtifacts = new Map();

    function hasVirtualScrollViewport() {
      try {
        const doc = getDocument();
        return Boolean(doc?.querySelector('cdk-virtual-scroll-viewport,[data-virtualized="1"],[data-virtual-scroll="1"],[data-virtual-scroll="true"]'));
      } catch {
        return false;
      }
    }

    function buildSeenDigestSnapshot(onlyChatKey = '') {
      const out = {};
      const chatEntries = onlyChatKey && chatSeenArtifacts.has(onlyChatKey)
        ? [[onlyChatKey, chatSeenArtifacts.get(onlyChatKey)]]
        : [...chatSeenArtifacts.entries()].filter(([k, b]) => chatRouteRe.test(k) && b?.digestIndex?.size > 0).slice(-CHAT_SEEN_INDEX_MAX_CHATS);
      for (const [chatKey, b] of chatEntries) {
        if (!chatRouteRe.test(chatKey) || !b?.digestIndex?.size) continue;
        const items = {};
        for (const [ek, rec] of [...b.digestIndex.entries()].slice(-CHAT_SEEN_INDEX_MAX_PER_CHAT)) {
          items[ek] = rec;
        }
        out[chatKey] = { seq: b.seq || 0, at: Date.now(), items };
      }
      return out;
    }

    function persistChatSeenDigestIndex(onlyChatKey = '', deletedKeys = []) {
      try {
        const ch = getChrome();
        if (!ch?.storage?.local?.set) return;
        const updates = buildSeenDigestSnapshot(onlyChatKey);
        const delList = Array.isArray(deletedKeys) ? deletedKeys.filter(Boolean) : [];
        const nav = getNavigator();
        if (delList.length && !(nav && nav?.locks?.request)) {
          const fullNow = buildSeenDigestSnapshot('');
          for (const dk of delList) delete fullNow[dk];
          void Promise.resolve(ch.storage.local.set({ [CHAT_SEEN_INDEX_KEY]: fullNow })).catch(() => {});
          return;
        }
        if (typeof updateLocalStorageMapCrdt === 'function') {
          void updateLocalStorageMapCrdt(CHAT_SEEN_INDEX_KEY, updates, delList, CHAT_SEEN_INDEX_MAX_CHATS, 'at');
        } else {
          void Promise.resolve(ch.storage.local.set({ [CHAT_SEEN_INDEX_KEY]: buildSeenDigestSnapshot('') })).catch(() => {});
        }
      } catch {}
    }

    function chatSeenKeyFor(owner) {
      const r = owner?.route || getLocation()?.pathname || '';
      if (chatRouteRe.test(r)) return canonicalChatRouteKey(r);
      return 'draft:' + (owner?.token || owner?.runId || canonicalChatRouteKey(r));
    }

    function getChatSeenBucket(key, createBucket = false) {
      let b = chatSeenArtifacts.get(key);
      if (!b && createBucket) {
        b = { route: key, seq: 0, peakRowCount: 0, invalidatedAtSeq: 0, entries: new Map(), fileIntervals: new Map(), digestIndex: new Map() };
        chatSeenArtifacts.set(key, b);
      }
      return b || null;
    }

    function hydrateChatSeenDigestIndex(saved) {
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
      for (const [chatKey, rawBucket] of Object.entries(saved).slice(-CHAT_SEEN_INDEX_MAX_CHATS)) {
        if (!chatRouteRe.test(chatKey) || !rawBucket || typeof rawBucket !== 'object') continue;
        const b = getChatSeenBucket(canonicalChatRouteKey(chatKey), true);
        b.seq = Math.max(b.seq, Number(rawBucket.seq) || 0);
        if (rawBucket.items && typeof rawBucket.items === 'object') {
          for (const [ek, rec] of Object.entries(rawBucket.items).slice(-CHAT_SEEN_INDEX_MAX_PER_CHAT)) {
            if (rec && typeof rec === 'object' && !b.digestIndex.has(ek)) {
              b.digestIndex.set(ek, rec);
            }
          }
        }
      }
    }

    function migrateChatSeenArtifacts(fromKey, toRoute) {
      if (!fromKey || !toRoute || !chatRouteRe.test(toRoute)) return;
      const toKey = canonicalChatRouteKey(toRoute);
      if (fromKey === toKey) return;
      const src = chatSeenArtifacts.get(fromKey);
      if (!src) return;
      chatSeenArtifacts.delete(fromKey);
      const dst = getChatSeenBucket(toKey, true);
      dst.seq = Math.max(dst.seq, src.seq);
      dst.peakRowCount = Math.max(dst.peakRowCount, src.peakRowCount);
      for (const [k, rec] of src.entries) {
        rec.route = toRoute;
        dst.entries.set(k, rec);
      }
      for (const [fk, frec] of src.fileIntervals) {
        frec.route = toRoute;
        for (const seg of frec.segments || []) seg.route = toRoute;
        for (const snap of frec.preEditSnapshots || []) snap.route = toRoute;
        dst.fileIntervals.set(fk, frec);
      }
      for (const [dk, drec] of src.digestIndex) {
        dst.digestIndex.set(dk, { ...drec, route: toRoute });
      }
      persistChatSeenDigestIndex(toKey);
    }

    function invalidateChatSeenArtifacts(routeOrKey, reason = 'invalidated') {
      const key = chatRouteRe.test(routeOrKey || '') ? canonicalChatRouteKey(routeOrKey) : String(routeOrKey || '');
      const b = chatSeenArtifacts.get(key);
      if (!b) return;
      if (b.entries.size || b.fileIntervals.size || b.digestIndex.size) deps.onInvalidation?.(key, reason);
      b.entries.clear();
      b.fileIntervals.clear();
      b.digestIndex.clear();
      b.invalidatedAtSeq = b.seq;
      const doc = getDocument();
      b.peakRowCount = doc ? doc.querySelectorAll('.conversation-container').length : 0;
      b.lastInvalidatedReason = reason;
      persistChatSeenDigestIndex('', chatRouteRe.test(key) ? [key] : []);
    }

    function enforceChatSeenLru() {
      let totalEntries = 0, totalBytes = 0;
      const all = [];
      for (const [bucketKey, b] of chatSeenArtifacts.entries()) {
        for (const [entryKey, rec] of b.entries.entries()) {
          totalEntries++;
          totalBytes += rec.bytes || 0;
          all.push({ bucketKey, b, entryKey, rec, kind: 'entry' });
        }
        for (const [fileKey, frec] of b.fileIntervals.entries()) {
          totalBytes += frec.bytes || 0;
          all.push({ bucketKey, b, entryKey: fileKey, rec: frec, kind: 'interval' });
        }
      }
      if (totalEntries <= CHAT_SEEN_MAX_ENTRIES && totalBytes <= CHAT_SEEN_MAX_BYTES) return;
      all.sort((x, y) => (x.rec.lastUsedAt || 0) - (y.rec.lastUsedAt || 0));
      for (const item of all) {
        if (totalEntries <= CHAT_SEEN_MAX_ENTRIES && totalBytes <= CHAT_SEEN_MAX_BYTES) break;
        if (item.kind === 'entry') {
          item.b.entries.delete(item.entryKey);
          totalEntries--;
          totalBytes -= item.rec.bytes || 0;
        } else {
          item.b.fileIntervals.delete(item.entryKey);
          totalBytes -= item.rec.bytes || 0;
        }
        if (item.b.entries.size === 0 && item.b.fileIntervals.size === 0 && chatSeenArtifacts.size > 16) {
          chatSeenArtifacts.delete(item.bucketKey);
        }
      }
    }

    function countChatSeenArtifacts() {
      let n = 0;
      for (const b of chatSeenArtifacts.values()) n += b.entries.size;
      return n;
    }

    function resolvePathForKey(owner, rawPath, projectRootHint = '') {
      const p = String(rawPath || '').trim();
      if (!p) return '';
      if (/^[A-Za-z]:[\\/]|^\\\\|^\//.test(p)) return p;
      const root = String(projectRootHint || owner?.project || '').trim();
      if (!root) return p;
      return root.replace(/[\\/]+$/, '') + '/' + p.replace(/^[\\/]+/, '');
    }

    function findMatchingFileIntervals(bucket, owner, rawPath, projectRootHint = '') {
      if (!bucket || !rawPath) return [];
      const resolved = resolvePathForKey(owner, rawPath, projectRootHint);
      const normCanon = canonicalOutput(resolved);
      const normRawCanon = canonicalOutput(rawPath);
      const normSlash = normSlashLower(resolved);
      const rawSlash = normSlashLower(rawPath);
      const directKey = 'fileint:' + JSON.stringify([owner?.project || '', normCanon]);
      const matched = [];
      const seen = new Set();
      const push = (fk, frec) => {
        if (!frec || seen.has(fk)) return;
        seen.add(fk);
        matched.push([fk, frec]);
      };
      if (bucket.fileIntervals.has(directKey)) {
        push(directKey, bucket.fileIntervals.get(directKey));
      }
      for (const [fk, frec] of bucket.fileIntervals.entries()) {
        if (seen.has(fk)) continue;
        const fp = frec?.path || '';
        const fpSlash = normSlashLower(fp);
        if (fp === normCanon || fp === normRawCanon || fpSlash === normSlash || fpSlash === rawSlash) {
          push(fk, frec);
        } else if (rawSlash && !/^[a-z]:\//.test(rawSlash) && fpSlash.endsWith('/' + rawSlash)) {
          push(fk, frec);
        } else if (fpSlash && !/^[a-z]:\//.test(fpSlash) && normSlash.endsWith('/' + fpSlash)) {
          push(fk, frec);
        }
      }
      return matched;
    }

    function isCachedEntryValidForDom(bucket, source, owner) {
      const doc = getDocument();
      const curRowCount = doc ? doc.querySelectorAll('.conversation-container').length : 0;
      const virtualViewport = hasVirtualScrollViewport();
      // Red Line 3: Detect genuine history truncation / deletion (abnormal row-count drop in non-virtualized DOM).
      if (bucket.peakRowCount > 0 && curRowCount < bucket.peakRowCount && !virtualViewport && bucket.peakRowCount <= 8) {
        invalidateChatSeenArtifacts(bucket.route, 'row_count_dropped');
        return false;
      }
      if (curRowCount > bucket.peakRowCount) bucket.peakRowCount = curRowCount;
      const row = source.row;
      if (row && row.isConnected) {
        if (row.getAttribute?.('data-go-virt') === '1' || row.querySelector?.('[data-go-virt-placeholder="1"]')) return true;
        const liveText = postedCharacters(receiptUserText(row));
        if (liveText === source.printed) return true;
        // Red Line 3: Normal DOM virtual-scroll collapse empties .query-text or leaves only the receipt anchor -> KEEP HIT!
        const anchorNorm = source.anchor ? postedCharacters(source.anchor) : '';
        const looksVirtualizedCollapse = !liveText || liveText === anchorNorm ||
          (liveText.length < 96 && (liveText.startsWith('本地回执 ') || (source.anchor && queryContains(row, source.anchor))));
        if (looksVirtualizedCollapse) return true;
        // Row stayed connected, yet its text was mutated to different non-anchor content -> genuine user history edit!
        invalidateChatSeenArtifacts(bucket.route, 'row_edited');
        return false;
      }
      // Disconnected row: retain hit under virtual scrolling (viewport marker, deep chat > 8 rounds,
      // or monotonic row growth matching rounds elapsed), otherwise fall back to full on abnormal row deletion.
      const expectedMinRows = (source.domRowCountAtRecord || 0) + Math.max(1, bucket.seq - (source.seq || 0));
      if (virtualViewport || bucket.seq > 8 || curRowCount >= expectedMinRows) {
        return true;
      }
      invalidateChatSeenArtifacts(bucket.route, 'row_removed');
      return false;
    }

    function extractSingleFileLineSpan(owner, call, data) {
      const name = String(call?.name || '');
      const isSingleRead = (name === 'office.files' && (call?.args?.action === 'read_text' || call?.args?.action === 'read_ranges') && !Array.isArray(call?.args?.paths) && !Array.isArray(call?.args?.items)) ||
        (name === 'office.code_context' && call?.args?.mode === 'read' && !Array.isArray(call?.args?.paths) && !Array.isArray(call?.args?.items)) ||
        (name.startsWith('ext.') && /(?:read_file|read_text)$/i.test(name));
      if (!isSingleRead || !data || typeof data !== 'object' || Array.isArray(data)) return null;
      const fp = data.path || call?.args?.path;
      if (typeof fp !== 'string' || !fp.trim()) return null;
      const textField = typeof data.text === 'string' ? 'text' : (typeof data.content === 'string' ? 'content' : '');
      if (!textField) return null;
      const rawStart = data.start_line ?? call?.args?.start_line;
      // C-01: Never confuse read_text char offset with 1-based line number.
      if (rawStart == null && Number(call?.args?.offset) > 0) return null;
      const textVal = data[textField];
      const rawLines = textVal.split('\n');
      const startLine = Number(rawStart ?? 1) || 1;
      const rawEnd = Number(data.end_line ?? call?.args?.end_line ?? 0);
      const lines = (rawEnd >= startLine && rawLines.length === rawEnd - startLine + 2 && rawLines[rawLines.length - 1] === '')
        ? rawLines.slice(0, -1)
        : rawLines;
      const endLine = rawEnd >= startLine ? rawEnd : (startLine + lines.length - 1);
      const normPath = canonicalOutput(fp.trim());
      const rawTotalLines = Number(data.total_lines ?? 0);
      const totalLines = Number.isInteger(rawTotalLines) && rawTotalLines > 0 ? rawTotalLines : 0;
      const fullFile = startLine === 1 && (
        (totalLines > 0 && endLine >= totalLines) ||
        (data.truncated === false && data.next_line == null && data.next_offset == null && !call?.args?.end_line && !call?.args?.line_count)
      );
      return {
        fileKey: 'fileint:' + JSON.stringify([owner?.project || '', normPath]),
        normPath,
        textField,
        textVal,
        lines,
        startLine,
        endLine,
        totalLines,
        fullFile,
        etag: extractFileEtag(data)
      };
    }

    function extractMultiItemPayload(call, data) {
      const name = String(call?.name || '');
      const isMulti = (name === 'office.files' && (call?.args?.action === 'read_ranges' || Array.isArray(call?.args?.items) || Array.isArray(call?.args?.paths))) ||
        (name === 'office.code_context' && call?.args?.mode === 'read' && (Array.isArray(call?.args?.paths) || Array.isArray(call?.args?.items))) ||
        name === 'office.inspect_many';
      if (!isMulti || !data || typeof data !== 'object' || Array.isArray(data)) return null;
      for (const field of ['results', 'files', 'items', 'ranges']) {
        const arr = data[field];
        if (!Array.isArray(arr) || !arr.length) continue;
        if (arr.some(it => it && typeof it === 'object' && typeof (it.path || it.file) === 'string')) {
          return { arrayField: field, items: arr, isInspect: name === 'office.inspect_many' };
        }
      }
      return null;
    }

    function multiItemArtifactKey(owner, call, item, isInspect = false) {
      const fp = String(item?.path || item?.file || '').trim();
      if (!fp) return '';
      const normPath = canonicalOutput(fp);
      if (isInspect) {
        return 'inspect:' + JSON.stringify([owner?.project || '', normPath, call?.name || 'office.inspect_many']);
      }
      const rawStart = item?.start_line;
      const startLine = rawStart != null ? (Number(rawStart) || 1) : 1;
      const charOffset = (rawStart == null && Number(item?.offset) > 0) ? Number(item.offset) : 0;
      const textStr = typeof item?.text === 'string' ? item.text : (typeof item?.content === 'string' ? item.content : '');
      const lineCount = textStr ? textStr.split('\n').length : 0;
      const endLine = Number(item?.end_line) || (lineCount > 0 ? startLine + lineCount - 1 : 0);
      return 'file:' + JSON.stringify(charOffset ? [owner?.project || '', normPath, startLine, endLine, 'off:' + charOffset] : [owner?.project || '', normPath, startLine, endLine]);
    }

    function recordFileIntervalSegment(bucket, owner, span, meta) {
      if (!bucket || !span || span.startLine < 1 || span.endLine < span.startLine) return;
      let frec = bucket.fileIntervals.get(span.fileKey);
      if (!frec) {
        frec = {
          fileKey: span.fileKey,
          path: span.normPath,
          route: owner.route,
          etag: span.etag || null,
          totalLines: span.totalLines || 0,
          fullFile: span.fullFile === true,
          segments: [],
          preEditSnapshots: [],
          bytes: 0,
          lastUsedAt: meta.now
        };
        bucket.fileIntervals.set(span.fileKey, frec);
      } else if (etagsConflict(frec.etag, span.etag)) {
        frec.segments = [];
        frec.preEditSnapshots = [];
        frec.hasEditThrough = false;
        frec.bytes = 0;
        frec.etag = span.etag;
        frec.totalLines = span.totalLines || 0;
        frec.fullFile = span.fullFile === true;
      } else {
        if (span.etag) frec.etag = { ...(frec.etag || {}), ...span.etag };
        if (span.totalLines > 0) frec.totalLines = span.totalLines;
        if (span.fullFile === true) frec.fullFile = true;
      }
      frec.route = owner.route;
      frec.lastUsedAt = meta.now;
      const segBytes = span.textVal.length * 2;
      frec.segments.push({
        start: span.startLine,
        origStart: span.startLine,
        end: span.endLine,
        lines: span.lines,
        round: owner.round,
        token: owner.token,
        callId: meta.callId,
        route: owner.route,
        row: meta.row,
        anchor: meta.anchor,
        printed: meta.printed,
        domRowCountAtRecord: meta.domRowCount,
        seq: bucket.seq,
        etag: span.etag || null,
        bytes: segBytes
      });
      if (frec.segments.length > 24) {
        const dropped = frec.segments.shift();
        frec.bytes = Math.max(0, frec.bytes - (dropped?.bytes || 0));
      }
      frec.bytes = (frec.bytes || 0) + segBytes;
    }

    // C-08: Edit-Through Write-Back Cache — consume backend _edit_through metadata after
    // apply_patch / code_patch / write_text so cached line intervals shift instead of wiping out,
    // and pre-edit snapshots remain available for cross-offset computeMultiHunkUnifiedDiff().
    function applyWriteUpdate(owner, editThroughList) {
      if (!owner || !Array.isArray(editThroughList) || !editThroughList.length) return { updated: 0, shiftedFiles: 0, overwrittenFiles: 0 };
      const chatKey = chatSeenKeyFor(owner);
      const bucket = getChatSeenBucket(chatKey, false);
      if (!bucket || !bucket.fileIntervals.size) return { updated: 0, shiftedFiles: 0, overwrittenFiles: 0 };
      const now = Date.now();
      let updated = 0, shiftedFiles = 0, overwrittenFiles = 0;
      for (const item of editThroughList) {
        if (!item || typeof item !== 'object') continue;
        const rawPath = String(item.path || item.file || '').trim();
        const relPath = String(item.rel_path || item.relPath || '').trim();
        if (!rawPath && !relPath) continue;
        const matched = rawPath ? findMatchingFileIntervals(bucket, owner, rawPath) : [];
        if (relPath) {
          const byRel = findMatchingFileIntervals(bucket, owner, relPath);
          const seenKeys = new Set(matched.map(([fk]) => fk));
          for (const pair of byRel) if (!seenKeys.has(pair[0])) matched.push(pair);
        }
        if (!matched.length) continue;
        const deleted = item.deleted === true;
        const nextEtag = deleted ? null : normalizePostEtag(item.post_etag ?? item.etag ?? item);
        const fullOverwrite = deleted || item.full_overwrite === true || item.fullOverwrite === true;
        const shifts = deleted ? [] : normalizeLineShifts(item.line_shifts ?? item.lineShifts);
        const totalDelta = shifts.reduce((acc, s) => acc + (s.new_count - s.old_count), 0);
        for (const [fk, frec] of matched) {
          if (deleted) {
            frec.segments = [];
            frec.preEditSnapshots = [];
            frec.bytes = 0;
            frec.etag = null;
            frec.totalLines = 0;
            frec.fullFile = false;
            frec.hasEditThrough = false;
            bucket.fileIntervals.delete(fk);
            overwrittenFiles++;
            updated++;
            continue;
          }
          // Snapshot current contiguous pre-edit segments before mutating so cross-offset re-reads can emit unified diffs!
          if (Array.isArray(frec.segments) && frec.segments.length) {
            frec.preEditSnapshots = Array.isArray(frec.preEditSnapshots) ? frec.preEditSnapshots : [];
            const sortedSegs = [...frec.segments].filter(s => Array.isArray(s.lines) && s.lines.length >= 4);
            for (const seg of sortedSegs.slice(-4)) {
              const snapText = seg.lines.join('\n');
              frec.preEditSnapshots.push({
                start: seg.start,
                end: seg.end,
                origStart: seg.origStart ?? seg.start,
                text: snapText,
                round: seg.round,
                token: seg.token,
                callId: seg.callId,
                route: seg.route,
                row: seg.row,
                anchor: seg.anchor,
                printed: seg.printed,
                domRowCountAtRecord: seg.domRowCountAtRecord,
                seq: seg.seq,
                postEtag: nextEtag,
                lineShifts: shifts
              });
            }
            if (frec.preEditSnapshots.length > 6) {
              frec.preEditSnapshots = frec.preEditSnapshots.slice(-6);
            }
          }
          if (nextEtag) frec.etag = nextEtag;
          frec.lastUsedAt = now;
          frec.hasEditThrough = true;
          if (fullOverwrite || !shifts.length) {
            frec.segments = [];
            frec.bytes = 0;
            frec.fullFile = false;
            overwrittenFiles++;
          } else {
            const shifted = [];
            let nextBytes = 0;
            for (const seg of frec.segments || []) {
              const pieces = applyLineShiftsToSegment(seg, shifts, nextEtag);
              for (const piece of pieces) {
                shifted.push(piece);
                nextBytes += piece.bytes || 0;
              }
            }
            frec.segments = shifted.slice(-24);
            frec.bytes = nextBytes;
            if (frec.totalLines > 0) frec.totalLines = Math.max(0, frec.totalLines + totalDelta);
            frec.fullFile = false;
            shiftedFiles++;
          }
          updated++;
        }
      }
      if (updated > 0) enforceChatSeenLru();
      return { updated, shiftedFiles, overwrittenFiles };
    }

    // C-08: Build _known_etags lease map for read_text / read_ranges / code_context(read).
    function buildKnownEtagsForCall(owner, call, effectiveArgs = null) {
      if (!owner || !call) return null;
      const args = effectiveArgs || call.args || {};
      const name = String(call.name || '');
      const isFilesRead = name === 'office.files' && (args.action === 'read_text' || args.action === 'read_ranges');
      const isCodeRead = name === 'office.code_context' && args.mode === 'read';
      if (!isFilesRead && !isCodeRead) return null;
      if (args.force_fresh === true || args.force_full === true || args.result_view === 'full') return null;
      const bucket = getChatSeenBucket(chatSeenKeyFor(owner), false);
      if (!bucket || !bucket.fileIntervals.size) return null;

      const candidatePaths = [];
      const addPath = p => { if (typeof p === 'string' && p.trim()) candidatePaths.push(p.trim()); };
      addPath(args.path);
      if (Array.isArray(args.paths)) for (const p of args.paths) addPath(p);
      if (Array.isArray(args.items)) {
        for (const it of args.items) {
          if (typeof it === 'string') addPath(it);
          else if (it && typeof it === 'object') addPath(it.path || it.file);
        }
      }
      if (!candidatePaths.length) return null;

      const projRoot = args.project_root || owner.project || '';
      const known = {};
      for (const rawPath of candidatePaths) {
        const matched = findMatchingFileIntervals(bucket, owner, rawPath, projRoot);
        if (!matched.length) continue;
        const [, frec] = matched[0];
        const etagStr = formatKnownEtagString(frec.etag);
        if (!etagStr) continue;
        const rawRanges = [];
        for (const seg of frec.segments || []) {
          if (seg.route !== owner.route) continue;
          if (seg.token === owner.token && seg.round >= owner.round) continue;
          if (bucket.seq - seg.seq > CHAT_SEEN_MAX_ROUNDS) continue;
          if (etagsConflict(seg.etag, frec.etag)) continue;
          if (!isCachedEntryValidForDom(bucket, seg, owner)) continue;
          rawRanges.push([seg.start, seg.end]);
        }
        const merged = mergeLineRanges(rawRanges);
        if (!merged.length) continue;
        const leaseEntry = {
          etag: etagStr,
          ranges: merged,
          ...(frec.totalLines > 0 ? { total_lines: frec.totalLines } : {}),
          ...(frec.fullFile ? { full_file: true } : {})
        };
        const resolvedSlash = normSlashLower(resolvePathForKey(owner, rawPath, projRoot));
        if (resolvedSlash) known[resolvedSlash] = leaseEntry;
        const rawSlash = normSlashLower(rawPath);
        if (rawSlash && rawSlash !== resolvedSlash && /^[a-z]:\//.test(rawSlash)) {
          known[rawSlash] = leaseEntry;
        }
      }
      return Object.keys(known).length ? known : null;
    }

    function coveredRange(seg, start, end, owner) {
      const shift = seg.start - (seg.origStart ?? seg.start);
      return {
        start_line: start, end_line: end, round: seg.round, call_id: seg.callId,
        ...(seg.token !== owner.token ? { token: seg.token } : {}),
        ...(shift ? { source_range: [start - shift, end - shift], line_shift: shift } : {})
      };
    }

    // Build compact references to the previously printed lines.
    function assembleEtagLeaseStub(bucket, owner, item, fallbackPath = '') {
      const fp = String(item?.path || item?.file || fallbackPath || '').trim();
      const sLine = Number(item?.start_line ?? 1) || 1;
      const eLine = Number(item?.end_line ?? sLine) || sLine;
      const matched = fp ? findMatchingFileIntervals(bucket, owner, fp) : [];
      let primary = null;
      const coveredRanges = [];
      let estChars = 0;
      if (matched.length) {
        const [, frec] = matched[0];
        const validSegs = (frec.segments || []).filter(seg =>
          seg.route === owner.route &&
          !(seg.token === owner.token && seg.round >= owner.round) &&
          bucket.seq - seg.seq <= CHAT_SEEN_MAX_ROUNDS
        );
        const reqLen = Math.max(1, eLine - sLine + 1);
        let i = 0;
        while (i < reqLen) {
          const lineNo = sLine + i;
          let hitSeg = null;
          for (let s = validSegs.length - 1; s >= 0; s--) {
            const seg = validSegs[s];
            if (lineNo >= seg.start && lineNo <= seg.end) { hitSeg = seg; break; }
          }
          if (hitSeg) {
            const rStart = lineNo;
            while (i < reqLen) {
              const ln = sLine + i;
              if (ln < hitSeg.start || ln > hitSeg.end) break;
              const lineStr = hitSeg.lines?.[ln - hitSeg.start] || '';
              estChars += lineStr.length + 1;
              i++;
            }
            const rEnd = sLine + i - 1;
            const cr = coveredRange(hitSeg, rStart, rEnd, owner);
            coveredRanges.push(cr);
            if (!primary) primary = cr;
          } else {
            i++;
          }
        }
        frec.lastUsedAt = Date.now();
      }
      const stub = {
        ...(item.sha256 ? { sha256: item.sha256 } : {}),
        ...(fp ? { path: fp } : {}),
        ...(item?.start_line != null ? { start_line: sLine } : {}),
        ...(item?.end_line != null ? { end_line: eLine } : {}),
        unchanged_from: primary ? {
          round: primary.round,
          ...(primary.token ? { token: primary.token } : {}),
          call_id: primary.call_id,
          fields: ['text'],
          ...(coveredRanges.length > 1 || primary.line_shift ? { covered_ranges: coveredRanges } : {})
        } : {
          etag_lease_hit: true,
          fields: ['text']
        }
      };
      const stubJson = JSON.stringify(stub);
      const savedChars = Math.max(estChars > 0 ? (estChars - stubJson.length) : 0, Math.max(0, (eLine - sLine + 1) * 40 - stubJson.length));
      return { stub, stubJson, savedChars, coveredRanges };
    }

    // Attempt cross-offset multi-hunk unified diff against preEditSnapshots for Edit-Through re-reads!
    function tryCrossOffsetUnifiedDiff(bucket, owner, span, rawLen) {
      const frec = bucket.fileIntervals.get(span.fileKey);
      if (!frec || !frec.hasEditThrough || !Array.isArray(frec.preEditSnapshots) || !frec.preEditSnapshots.length) return null;
      if (etagsConflict(frec.etag, span.etag)) return null;
      const curNormalized = stripLineNumPrefixesInText(span.textVal);
      for (let i = frec.preEditSnapshots.length - 1; i >= 0; i--) {
        const snap = frec.preEditSnapshots[i];
        if (!snap || snap.route !== owner.route) continue;
        if (snap.token === owner.token && snap.round >= owner.round) continue;
        if (bucket.seq - snap.seq > CHAT_SEEN_MAX_ROUNDS) continue;
        if (!isCachedEntryValidForDom(bucket, snap, owner)) continue;
        // Require significant line overlap so diffing is meaningful and fast.
        const overlapStart = Math.max(snap.start, span.startLine);
        const overlapEnd = Math.min(snap.end, span.endLine);
        const overlapLines = Math.max(0, overlapEnd - overlapStart + 1);
        const reqLines = Math.max(1, span.endLine - span.startLine + 1);
        if (overlapLines < Math.min(4, reqLines) || overlapLines / reqLines < 0.55) continue;
        const priorNormalized = stripLineNumPrefixesInText(snap.text);
        if (priorNormalized === curNormalized) continue;
        const multiDiff = computeMultiHunkUnifiedDiff(priorNormalized, curNormalized, 2);
        if (!multiDiff || !multiDiff.patch) continue;
        const diffLen = JSON.stringify(multiDiff.patch).length;
        if (diffLen + 100 >= rawLen) continue;
        const baseStart = snap.origStart ?? snap.start;
        return {
          snap,
          baseRange: [baseStart, baseStart + snap.end - snap.start],
          patch: multiDiff.patch,
          hunks: multiDiff.hunks
        };
      }
      return null;
    }

    function computeLineIntervalSubtraction(bucket, owner, span) {
      const frec = bucket.fileIntervals.get(span.fileKey);
      if (!frec || !frec.segments.length) return null;
      if (etagsConflict(frec.etag, span.etag)) {
        frec.segments = [];
        frec.preEditSnapshots = [];
        frec.hasEditThrough = false;
        frec.bytes = 0;
        frec.etag = span.etag;
        return null;
      }
      const validSegs = [];
      for (const seg of frec.segments) {
        if (seg.route !== owner.route) continue;
        if (seg.token === owner.token && seg.round >= owner.round) continue;
        if (bucket.seq - seg.seq > CHAT_SEEN_MAX_ROUNDS) continue;
        if (etagsConflict(seg.etag, span.etag)) continue;
        if (!isCachedEntryValidForDom(bucket, seg, owner)) return null;
        validSegs.push(seg);
      }
      if (!validSegs.length) return null;
      const reqLen = span.endLine - span.startLine + 1;
      if (reqLen <= 0 || reqLen > span.lines.length + 2) return null;
      // Map each requested line to covering segment & verify content equality (100% lossless even without ETag!)
      const lineCover = new Array(reqLen).fill(null);
      let coveredCount = 0;
      let usedEditShifted = false;
      for (let i = 0; i < reqLen; i++) {
        const lineNo = span.startLine + i;
        const curLine = span.lines[i];
        for (let s = validSegs.length - 1; s >= 0; s--) {
          const seg = validSegs[s];
          if (lineNo >= seg.start && lineNo <= seg.end) {
            const cachedLine = seg.lines[lineNo - seg.start];
            // C-01: Normalize optional "N| " line-number prefixes before comparison so read_text and read_ranges interoperate.
            if (stripLineNumPrefix(cachedLine) !== stripLineNumPrefix(curLine)) {
              // File content changed without ETag update -> invalidate stale intervals and fall back to full read!
              frec.segments = [];
              frec.bytes = 0;
              return null;
            }
            lineCover[i] = seg;
            if (seg.editShifted) usedEditShifted = true;
            coveredCount++;
            break;
          }
        }
      }
      if (coveredCount === 0) return null;
      const coveredRanges = [];
      const uncoveredRanges = [];
      let i = 0;
      while (i < reqLen) {
        if (lineCover[i]) {
          const seg = lineCover[i];
          const rStart = span.startLine + i;
          while (i < reqLen && lineCover[i] === seg) i++;
          const rEnd = span.startLine + i - 1;
          coveredRanges.push(coveredRange(seg, rStart, rEnd, owner));
        } else {
          const uStart = span.startLine + i;
          while (i < reqLen && !lineCover[i]) i++;
          const uEnd = span.startLine + i - 1;
          uncoveredRanges.push([uStart, uEnd]);
        }
      }
      frec.lastUsedAt = Date.now();
      return { coveredCount, coveredRanges, uncoveredRanges, primary: coveredRanges[0], usedEditShifted };
    }

    function observationArgs(call) {
      const args = { ...call.args };
      for (const key of ['timeout_ms', 'timeout_seconds', 'limit', 'max_items', 'max_matches', 'resolution', 'use_vision', 'use_ocr', 'high_res', 'force_image', '_known_etags']) delete args[key];
      return args;
    }

    function canonicalArtifactKey(owner, call, data) {
      const name = String(call?.name || '');
      const isFileRead = (name === 'office.files' && (call?.args?.action === 'read_text' || call?.args?.action === 'read_ranges') && !Array.isArray(call?.args?.paths) && !Array.isArray(call?.args?.items)) ||
        (name === 'office.code_context' && call?.args?.mode === 'read' && !Array.isArray(call?.args?.paths) && !Array.isArray(call?.args?.items)) ||
        (name.startsWith('ext.') && /(?:read_file|read_text)$/i.test(name));
      const fp = isFileRead ? (data?.path || call?.args?.path) : '';
      if (isFileRead && typeof fp === 'string' && fp.trim()) {
        const normPath = canonicalOutput(fp.trim());
        // C-01: Only trust start_line; never mistake read_text char offset for line number.
        const rawStart = data?.start_line ?? call?.args?.start_line;
        const startLine = rawStart != null ? (Number(rawStart) || 1) : 1;
        const charOffset = (rawStart == null && Number(call?.args?.offset) > 0) ? Number(call.args.offset) : 0;
        const rawEnd = data?.end_line ?? call?.args?.end_line ??
          (Number.isFinite(Number(call?.args?.line_count)) ? startLine + Number(call.args.line_count) - 1 : 0);
        const endLine = Number(rawEnd) || 0;
        return 'file:' + JSON.stringify(charOffset ? [owner?.project || '', normPath, startLine, endLine, 'off:' + charOffset] : [owner?.project || '', normPath, startLine, endLine]);
      }
      const resolvedAccessMode = owner?.accessMode || getCatalog()?.environment?.access_mode || '';
      const target = [data?.path, data?.url, data?.tab_id, data?.surface, data?.hwnd, data?.window_instance ?? data?.anchor?.instance];
      return JSON.stringify([owner?.project, resolvedAccessMode, call?.name, observationArgs(call), target], stableValue);
    }

    function reusableRead(owner, call, entry) {
      const protocol = getProtocol();
      if (!protocol?.pure?.(call) || entry?.ok !== true || entry.compactText !== undefined || entry.readPending ||
        call.name === 'office.read_spill' || call.args?.result_view === 'full' || call.args?.force_fresh === true ||
        call.args?.include_snapshot === 'always' || call.args?.force_image) return null;
      const raw = entry.content?.[0];
      if (typeof raw !== 'string' || raw.length < 384 || raw.length > getRoundReceiptLimit()) return null;
      let data;
      try { data = JSON.parse(raw); } catch { return null; }
      if (!data || typeof data !== 'object' || Array.isArray(data) || 'unchanged_from' in data ||
        !['answered', 'verified'].includes(protocol.receiptState(data, entry.ok))) return null;
      const fields = Object.entries(data).filter(([key, value]) => READ_PAYLOAD_FIELDS.has(key) && value != null && JSON.stringify(value).length >= 256);
      if (!fields.length) return null;
      const key = canonicalArtifactKey(owner, call, data);
      return { key, fields, data, raw };
    }

    function rememberDeliveredReads(owner, row, rowText, pending) {
      const protocol = getProtocol();
      const body = pending?.body;
      if (typeof body !== 'string' || !body || pending.repair) return;
      const printed = postedCharacters(rowText);
      const anchor = '本地回执 ' + owner.token + '-' + owner.round;
      const anchorPosted = postedCharacters(anchor);
      const exactMatch = printed === postedCharacters(body) || printed === spacedPostedCharacters(body);
      // C-01: Relax strict full-string check when Gemini DOM collapses long receipts — verify head/tail anchor.
      const anchorMatch = Boolean(printed && anchorPosted && (printed.startsWith(anchorPosted) || printed.includes(anchorPosted)) &&
        (printed.endsWith(anchorPosted) || queryContains(row, anchor)));
      if (!exactMatch && !anchorMatch) return;
      const chatKey = chatSeenKeyFor(owner);
      const bucket = getChatSeenBucket(chatKey, true);
      bucket.seq++;
      const doc = getDocument();
      const domRowCount = doc ? doc.querySelectorAll('.conversation-container').length : 0;
      if (domRowCount > bucket.peakRowCount) bucket.peakRowCount = domRowCount;
      // Prune entries beyond 40-round chat lookback window.
      for (const [k, rec] of bucket.entries.entries()) {
        if (bucket.seq - rec.seq > CHAT_SEEN_MAX_ROUNDS) bucket.entries.delete(k);
      }
      for (const [fk, frec] of bucket.fileIntervals.entries()) {
        frec.segments = (frec.segments || []).filter(seg => bucket.seq - seg.seq <= CHAT_SEEN_MAX_ROUNDS);
        if (Array.isArray(frec.preEditSnapshots)) {
          frec.preEditSnapshots = frec.preEditSnapshots.filter(snap => bucket.seq - snap.seq <= CHAT_SEEN_MAX_ROUNDS);
        }
        if (!frec.segments.length && !(frec.preEditSnapshots && frec.preEditSnapshots.length)) bucket.fileIntervals.delete(fk);
      }
      const now = Date.now();
      let added = false;
      const registerDeliveredItem = (itemKey, itemObj, itemFields, itemEtag, callId, rawStr) => {
        const fieldsMap = new Map();
        let bytes = 0;
        for (const [fk, fv] of itemFields) {
          const ser = JSON.stringify(fv);
          fieldsMap.set(fk, ser);
          bytes += ser.length * 2;
        }
        bucket.entries.set(itemKey, {
          key: itemKey,
          route: owner.route,
          seq: bucket.seq,
          round: owner.round,
          token: owner.token,
          callId,
          row,
          anchor,
          printed,
          domRowCountAtRecord: domRowCount,
          etag: itemEtag,
          bytes,
          fields: fieldsMap,
          lastUsedAt: now
        });
        bucket.digestIndex.set(itemKey, {
          seq: bucket.seq,
          round: owner.round,
          token: owner.token,
          callId,
          anchor,
          ...(itemEtag ? { etag: itemEtag } : {}),
          payloadHash: fastDigestHash(rawStr || JSON.stringify(itemObj)),
          at: now
        });
        added = true;
      };
      const registerUncoveredSpan = (span, postedObj, callId, etag) => {
        const postedText = typeof postedObj?.[span.textField] === 'string' ? postedObj[span.textField] : '';
        const uRanges = postedObj?.uncovered_ranges ?? postedObj?.unchanged_from?.uncovered_ranges;
        if (postedObj.next_column_offset > 0) return false;
        if (postedText && Array.isArray(uRanges) && uRanges.length === 1) {
          const [uStart, uEnd] = uRanges[0];
          const uLines = postedText.split('\n');
          if (uEnd >= uStart && uLines.length === uEnd - uStart + 1) {
            recordFileIntervalSegment(bucket, owner, { ...span, startLine: uStart, endLine: uEnd, lines: uLines, textVal: postedText, etag: etag || span.etag }, { callId, row, anchor, printed, domRowCount, now });
            added = true;
            return true;
          }
        }
        if (Array.isArray(postedObj.segments) && Array.isArray(uRanges)) {
          for (const piece of postedObj.segments) {
            if (typeof piece?.text !== 'string' || !uRanges.some(r => r[0] === piece.start_line && r[1] === piece.end_line)) continue;
            registerUncoveredSpan({ ...span, textField: 'text' }, { ...piece, uncovered_ranges: [[piece.start_line, piece.end_line]] }, callId, etag);
          }
        }
        return false;
      };
      for (const id of pending.ids || []) {
        const entry = owner.calls[id];
        if (!entry || entry.ok !== true || entry.readPending) continue;
        const call = storedCall(entry);
        if (!protocol?.pure?.(call) || call.name === 'office.read_spill' || call.args?.result_view === 'full' ||
          call.args?.force_fresh === true || call.args?.include_snapshot === 'always' || call.args?.force_image) continue;
        // C-01: Directly parse the actual delivered <function_result call_id="..."> block from pending.body
        // so partial-dedup multi-file batches and compacted receipts still register every delivered non-deduped item!
        const blockRe = new RegExp('<function_result call_id="' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '">\\n([\\s\\S]*?)\\n</function_result>');
        const blockMatch = body.match(blockRe);
        if (!blockMatch?.[1]) continue;
        const deliveredStr = blockMatch[1].replace(/&lt;\/function_result&gt;/gi, '</function_result>');
        let postedObj = null;
        try { postedObj = JSON.parse(deliveredStr); } catch { continue; }
        if (!postedObj || typeof postedObj !== 'object' || Array.isArray(postedObj)) continue;
        if (postedObj.ok === false || postedObj.archived === true || postedObj.spill_truncated === true || postedObj.same_result_as) continue;
        let rawData = null;
        try {
          const raw0 = entry.content?.[0];
          if (typeof raw0 === 'string' && raw0.trimStart().startsWith('{')) rawData = JSON.parse(raw0);
        } catch {}
        if (!['answered', 'verified'].includes(protocol.receiptState(rawData || postedObj, entry.ok))) continue;
        const liftedRoot = typeof postedObj.root === 'string' && postedObj.root.trim() ? postedObj.root.trim() : '';
        // 1. Multi-item payload (items / files / results / ranges)
        const postedMulti = extractMultiItemPayload(call, postedObj);
        if (postedMulti) {
          const rawMulti = rawData ? extractMultiItemPayload(call, rawData) : null;
          const rawItems = rawMulti?.items || [];
          for (let idx = 0; idx < postedMulti.items.length; idx++) {
            const postedItem = postedMulti.items[idx];
            if (!postedItem || typeof postedItem !== 'object' || postedItem.ok === false || postedItem.spilled || postedItem.spill_truncated ||
                (postedObj.spilled && (postedItem.truncated || postedItem.text == null && postedItem.content == null))) continue;
            const rawItem = rawItems[idx] && typeof rawItems[idx] === 'object' ? rawItems[idx] : null;
            const fullPath = resolveLiftedItemPath(postedItem.path || postedItem.file || rawItem?.path || rawItem?.file || '', liftedRoot);
            if (!fullPath) continue;
            const itemWithPath = { ...postedItem, path: fullPath };
            const itemEtag = extractFileEtag(rawItem) || extractFileEtag(postedItem);
            if ('unchanged_from' in postedItem || 'seen' in postedItem || Array.isArray(postedItem.uncovered_ranges)) {
              if (!postedMulti.isInspect) {
                const textField = typeof postedItem.text === 'string' ? 'text' : (typeof postedItem.content === 'string' ? 'content' : '');
                if (textField || Array.isArray(postedItem.segments)) {
                  const normPath = canonicalOutput(fullPath);
                  registerUncoveredSpan({
                    fileKey: 'fileint:' + JSON.stringify([owner?.project || '', normPath]),
                    normPath, textField, etag: itemEtag
                  }, postedItem, id, itemEtag);
                }
              }
              continue;
            }
            const itemKey = multiItemArtifactKey(owner, call, itemWithPath, postedMulti.isInspect);
            if (!itemKey) continue;
            const itemFields = Object.entries(itemWithPath).filter(([fk, fv]) => READ_PAYLOAD_FIELDS.has(fk) && fv != null && JSON.stringify(fv).length >= 128);
            if (!itemFields.length) continue;
            registerDeliveredItem(itemKey, itemWithPath, itemFields, itemEtag, id, JSON.stringify(itemWithPath));
            if (!postedMulti.isInspect) {
              const textField = typeof itemWithPath.text === 'string' ? 'text' : (typeof itemWithPath.content === 'string' ? 'content' : '');
              const rawStart = itemWithPath.start_line ?? rawItem?.start_line;
              const hasCharOffset = rawStart == null && Number(itemWithPath.offset ?? rawItem?.offset) > 0;
              if (textField && !hasCharOffset) {
                const textVal = itemWithPath[textField];
                const lines = textVal.split('\n');
                const startLine = Number(rawStart ?? 1) || 1;
                const rawEnd = Number(itemWithPath.end_line ?? rawItem?.end_line ?? 0);
                const endLine = rawEnd >= startLine ? rawEnd : (startLine + lines.length - 1);
                const itemTotalLines = Number(itemWithPath.total_lines ?? rawItem?.total_lines ?? 0);
                const totalLines = Number.isInteger(itemTotalLines) && itemTotalLines > 0 ? itemTotalLines : 0;
                const fullFile = startLine === 1 && ((totalLines > 0 && endLine >= totalLines) || (itemWithPath.truncated === false && rawItem?.truncated === false && itemWithPath.next_line == null && rawItem?.next_line == null));
                recordFileIntervalSegment(bucket, owner, {
                  fileKey: 'fileint:' + JSON.stringify([owner?.project || '', canonicalOutput(fullPath)]),
                  normPath: canonicalOutput(fullPath),
                  textField, textVal, lines, startLine, endLine, totalLines, fullFile, etag: itemEtag
                }, { callId: id, row, anchor, printed, domRowCount, now });
              }
            }
          }
          if (!postedObj.spilled && postedMulti.items.every(it => it && typeof it === 'object' && !it.spilled && !it.spill_truncated && !('seen' in it) && !('unchanged_from' in it))) {
            const outerFields = Object.entries(rawData || postedObj).filter(([fk, fv]) => READ_PAYLOAD_FIELDS.has(fk) && fv != null && JSON.stringify(fv).length >= 256);
            if (outerFields.length) {
              const outerKey = canonicalArtifactKey(owner, call, rawData || postedObj);
              registerDeliveredItem(outerKey, rawData || postedObj, outerFields, extractFileEtag(rawData) || extractFileEtag(postedObj), id, deliveredStr);
            }
          }
          continue;
        }
        // 2. Single-item / single-file payload
        if (postedObj.spilled === true) continue;
        const rawEtag = extractFileEtag(rawData) || extractFileEtag(postedObj);
        if ('unchanged_from' in postedObj || 'seen' in postedObj || Array.isArray(postedObj.uncovered_ranges)) {
          const raw = rawData || postedObj;
          const span = extractSingleFileLineSpan(owner, call, Array.isArray(raw.segments) ? { ...raw, text: '' } : raw);
          if (span) registerUncoveredSpan(span, postedObj, id, rawEtag);
          continue;
        }
        const singleFields = Object.entries(postedObj).filter(([fk, fv]) => READ_PAYLOAD_FIELDS.has(fk) && fv != null && JSON.stringify(fv).length >= 256);
        if (!singleFields.length) continue;
        const singleWithPath = liftedRoot && postedObj.path ? { ...postedObj, path: resolveLiftedItemPath(postedObj.path, liftedRoot) } : postedObj;
        const singleKey = canonicalArtifactKey(owner, call, rawData || singleWithPath);
        registerDeliveredItem(singleKey, singleWithPath, singleFields, rawEtag, id, deliveredStr);
        const singleSpan = extractSingleFileLineSpan(owner, call, singleWithPath);
        if (singleSpan) {
          recordFileIntervalSegment(bucket, owner, { ...singleSpan, etag: rawEtag || singleSpan.etag }, { callId: id, row, anchor, printed, domRowCount, now });
        }
      }
      if (added) {
        enforceChatSeenLru();
        persistChatSeenDigestIndex(chatRouteRe.test(chatKey) ? chatKey : '');
      }
    }

    function readDelta(owner, call, entry) {
      const chatKey = chatSeenKeyFor(owner);
      const bucket = getChatSeenBucket(chatKey, false);
      if (!bucket || (!bucket.entries.size && !bucket.fileIntervals.size)) return '';
      // Explicit escape hatches: force_fresh clears cached entry & intervals; result_view:'full' bypasses delta.
      if (call?.args?.force_fresh === true) {
        try {
          const raw = entry?.content?.[0];
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
          if (parsed && typeof parsed === 'object') {
            bucket.entries.delete(canonicalArtifactKey(owner, call, parsed));
            const sp = extractSingleFileLineSpan(owner, call, parsed);
            if (sp) bucket.fileIntervals.delete(sp.fileKey);
            const mi = extractMultiItemPayload(call, parsed);
            if (mi) {
              for (const it of mi.items) {
                const ik = multiItemArtifactKey(owner, call, it, mi.isInspect);
                if (ik) bucket.entries.delete(ik);
                const fp = String(it?.path || it?.file || '').trim();
                if (fp) bucket.fileIntervals.delete('fileint:' + JSON.stringify([owner?.project || '', canonicalOutput(fp)]));
              }
            }
          }
        } catch {}
        return '';
      }

      // C-08: Fast path for backend zero-disk-read etag_lease_hit: true (which omits `text` and is < 384B)!
      const rawStr0 = entry?.content?.[0];
      if (entry?.ok === true && entry.compactText === undefined && !entry.readPending &&
        typeof rawStr0 === 'string' && (rawStr0.includes('etag_lease_hit') || rawStr0.includes('"covered_ranges"'))) {
        let parsedLease = null;
        try { parsedLease = JSON.parse(rawStr0); } catch {}
        if (parsedLease && typeof parsedLease === 'object' && !Array.isArray(parsedLease) && !parsedLease.spilled) {
          const isLease = it => !it?.spilled && (it?.etag_lease_hit === true ||
            (Array.isArray(it?.covered_ranges?.[0]) && Array.isArray(it.uncovered_ranges) && !it.unchanged_from));
          const renderLease = item => {
            if (item.etag_lease_hit === true) return assembleEtagLeaseStub(bucket, owner, item, call?.args?.path);
            const covered = [];
            let savedChars = 0;
            for (const [start, end] of item.covered_ranges) {
              const hit = assembleEtagLeaseStub(bucket, owner, { path: item.path, start_line: start, end_line: end }, call?.args?.path);
              // A local segment can expire while the backend is reading. Retain its numeric ranges verbatim.
              const matchedLines = hit.coveredRanges.reduce((n, r) => n + r.end_line - r.start_line + 1, 0);
              if (matchedLines !== end - start + 1) return { stub: item, savedChars: 0 };
              covered.push(...hit.coveredRanges);
              savedChars += hit.savedChars;
            }
            if (!covered.length) return { stub: item, savedChars: 0 };
            const stub = { ...item };
            delete stub.covered_ranges;
            delete stub.uncovered_ranges;
            const { round, token, call_id } = covered[0];
            stub.unchanged_from = { round, token, call_id, fields: [], covered_ranges: covered, uncovered_ranges: item.uncovered_ranges };
            return { stub, savedChars };
          };
          if (isLease(parsedLease)) {
            const { stub, savedChars } = renderLease(parsedLease);
            if (stub === parsedLease) return JSON.stringify(stub);
            owner.roundReadCacheHits = (owner.roundReadCacheHits || 0) + 1;
            owner.roundSavedCharsEst = (owner.roundSavedCharsEst || 0) + savedChars;
            return JSON.stringify(stub);
          }
          const leaseMulti = extractMultiItemPayload(call, parsedLease);
          if (leaseMulti && leaseMulti.items.some(isLease)) {
            let leaseHits = 0, leaseSaved = 0;
            const nextLeaseItems = leaseMulti.items.map(it => {
              if (!isLease(it)) return it;
              const { stub, savedChars } = renderLease(it);
              if (stub === it) return it;
              leaseHits++;
              leaseSaved += savedChars;
              return stub;
            });
            if (leaseHits > 0) {
              owner.roundReadCacheHits = (owner.roundReadCacheHits || 0) + leaseHits;
              owner.roundSavedCharsEst = (owner.roundSavedCharsEst || 0) + leaseSaved;
              const rebuilt = { ...parsedLease, [leaseMulti.arrayField]: nextLeaseItems };
              // Fall through to dedup any remaining non-lease items if the payload is large enough.
              const rebuiltStr = JSON.stringify(rebuilt);
              if (nextLeaseItems.every(it => it && 'unchanged_from' in it)) {
                return rebuiltStr;
              }
              // Replace entry content copy transiently for remaining items below.
              const subEntry = { ...entry, content: [rebuiltStr] };
              const further = readDelta(owner, call, subEntry);
              return further || rebuiltStr;
            }
          }
        }
      }

      const read = reusableRead(owner, call, entry);
      if (!read) return '';

      const applySingleItemDiff = (itemData, itemFields, source, isFileKey) => {
        const same = [], splices = {}, diffs = {}, current = { ...itemData };
        for (const [key, value] of itemFields) {
          let prior = source.fields.get(key);
          if (prior === undefined && isFileKey) {
            const altKey = key === 'text' ? 'content' : (key === 'content' ? 'text' : '');
            if (altKey) prior = source.fields.get(altKey);
          }
          if (prior === undefined) continue;
          const full = JSON.stringify(value);
          if (full === prior || (isFileKey && typeof value === 'string' && stripLineNumPrefixesInText(value) === stripLineNumPrefixesInText(JSON.parse(prior)))) {
            same.push(key);
          } else {
            const priorVal = JSON.parse(prior);
            const edit = readSplice(priorVal, value);
            const editLen = edit ? JSON.stringify(edit).length : Infinity;
            const multiDiff = (typeof priorVal === 'string' && typeof value === 'string')
              ? computeMultiHunkUnifiedDiff(priorVal, value, 2) : null;
            const diffLen = multiDiff ? JSON.stringify(multiDiff.patch).length : Infinity;
            if (multiDiff && multiDiff.hunks >= 2 && (diffLen < editLen || editLen + 120 >= full.length) && diffLen + 120 < full.length) {
              diffs[key] = multiDiff.patch;
            } else if (edit && editLen + 120 < full.length) {
              splices[key] = edit;
            } else if (multiDiff && diffLen + 120 < full.length) {
              diffs[key] = multiDiff.patch;
            } else {
              continue;
            }
          }
          delete current[key];
        }
        const changedSplice = Object.keys(splices).length > 0;
        const changedDiff = Object.keys(diffs).length > 0;
        if (!same.length && !changedSplice && !changedDiff) return null;
        if (isFileKey && !changedSplice && !changedDiff && same.length > 0) {
          stripFullHitStubMeta(current, call.name === 'office.code_context');
        }
        current.unchanged_from = {
          round: source.round,
          ...(source.token !== owner.token ? { token: source.token } : {}),
          call_id: source.callId,
          fields: same,
          ...(changedSplice ? { splices } : {}),
          ...(changedDiff ? { diffs } : {})
        };
        return { current, changedSplice, changedDiff };
      };

      // 1. Exact artifact key hit (single-file or whole-call)
      const source = bucket.entries.get(read.key);
      if (source) {
        if (source.route === owner.route && !(source.token === owner.token && source.round >= owner.round)) {
          if (bucket.seq - source.seq > CHAT_SEEN_MAX_ROUNDS) {
            bucket.entries.delete(read.key);
          } else if (isCachedEntryValidForDom(bucket, source, owner)) {
            const res = applySingleItemDiff(read.data, read.fields, source, read.key.startsWith('file:'));
            if (res) {
              const json = JSON.stringify(res.current);
              if (json.length + 80 < read.raw.length) {
                source.lastUsedAt = Date.now();
                const saved = Math.max(0, read.raw.length - json.length);
                owner.roundSavedCharsEst = (owner.roundSavedCharsEst || 0) + saved;
                if (res.changedSplice || res.changedDiff) owner.roundReadDiffHits = (owner.roundReadDiffHits || 0) + 1;
                else owner.roundReadCacheHits = (owner.roundReadCacheHits || 0) + 1;
                return json;
              }
            }
          }
        }
      }

      // 2. Single-file line-range interval subtraction + Edit-Through cross-offset Unified Diff
      const singleSpan = extractSingleFileLineSpan(owner, call, read.data);
      if (singleSpan && bucket.fileIntervals.has(singleSpan.fileKey)) {
        const sub = computeLineIntervalSubtraction(bucket, owner, singleSpan);
        const crossDiff = (!sub || sub.uncoveredRanges.length > 0)
          ? tryCrossOffsetUnifiedDiff(bucket, owner, singleSpan, read.raw.length)
          : null;
        let subCandidateJson = '';
        if (sub && sub.coveredCount > 0) {
          const current = { ...read.data };
          if (sub.uncoveredRanges.length === 0) {
            delete current[singleSpan.textField];
            stripFullHitStubMeta(current, call.name === 'office.code_context');
            current.unchanged_from = {
              round: sub.primary.round,
              ...(sub.primary.token ? { token: sub.primary.token } : {}),
              call_id: sub.primary.call_id,
              fields: [singleSpan.textField],
              covered_ranges: sub.coveredRanges
            };
          } else {
            const pieces = sub.uncoveredRanges.map(([uStart, uEnd]) =>
              singleSpan.lines.slice(uStart - singleSpan.startLine, uEnd - singleSpan.startLine + 1).join('\n')
            );
            if (sub.uncoveredRanges.length === 1) {
              current[singleSpan.textField] = pieces[0];
              current.start_line = sub.uncoveredRanges[0][0];
              current.end_line = sub.uncoveredRanges[0][1];
            } else {
              current[singleSpan.textField] = sub.uncoveredRanges
                .map(([uStart, uEnd], idx) => '--- L' + uStart + '-L' + uEnd + ' ---\n' + pieces[idx])
                .join('\n');
            }
            current.unchanged_from = {
              round: sub.primary.round,
              ...(sub.primary.token ? { token: sub.primary.token } : {}),
              call_id: sub.primary.call_id,
              fields: [],
              covered_ranges: sub.coveredRanges,
              uncovered_ranges: sub.uncoveredRanges
            };
          }
          const cand = JSON.stringify(current);
          if (cand.length + 40 < read.raw.length) subCandidateJson = cand;
        }
        let diffCandidateJson = '';
        if (crossDiff) {
          const diffObj = { ...read.data };
          delete diffObj[singleSpan.textField];
          diffObj.unchanged_from = {
            round: crossDiff.snap.round,
            ...(crossDiff.snap.token !== owner.token ? { token: crossDiff.snap.token } : {}),
            call_id: crossDiff.snap.callId,
            fields: [],
            diffs: { [singleSpan.textField]: crossDiff.patch },
            ...(singleSpan.startLine !== crossDiff.baseRange[0] || singleSpan.endLine !== crossDiff.baseRange[1]
              ? { base_range: crossDiff.baseRange } : {})
          };
          const cand = JSON.stringify(diffObj);
          if (cand.length + 60 < read.raw.length) diffCandidateJson = cand;
        }
        // Prefer unified diff when it beats interval subtraction OR when interval subtraction had uncovered edited hunks;
        // always prefer 100% covered stub when uncoveredRanges === 0.
        const pickDiff = Boolean(diffCandidateJson && (
          !subCandidateJson ||
          (sub && sub.uncoveredRanges.length > 0 && diffCandidateJson.length <= subCandidateJson.length + 64)
        ));
        if (pickDiff) {
          const saved = Math.max(0, read.raw.length - diffCandidateJson.length);
          owner.roundSavedCharsEst = (owner.roundSavedCharsEst || 0) + saved;
          owner.roundReadDiffHits = (owner.roundReadDiffHits || 0) + 1;
          return diffCandidateJson;
        }
        if (subCandidateJson) {
          const saved = Math.max(0, read.raw.length - subCandidateJson.length);
          owner.roundSavedCharsEst = (owner.roundSavedCharsEst || 0) + saved;
          if (sub.usedEditShifted && sub.uncoveredRanges.length > 0) {
            owner.roundReadDiffHits = (owner.roundReadDiffHits || 0) + 1;
          } else {
            owner.roundReadCacheHits = (owner.roundReadCacheHits || 0) + 1;
          }
          return subCandidateJson;
        }
      }

      // 3. Multi-file / multi-item per-item dedup (read_ranges, code_context read paths, files items, inspect_many)
      const multi = extractMultiItemPayload(call, read.data);
      if (multi) {
        let dedupedItems = 0, diffedItems = 0;
        const nextItems = multi.items.map(item => {
          if (!item || typeof item !== 'object' || item.ok === false || 'unchanged_from' in item) return item;
          const itemKey = multiItemArtifactKey(owner, call, item, multi.isInspect);
          const itemFields = Object.entries(item).filter(([fk, fv]) => READ_PAYLOAD_FIELDS.has(fk) && fv != null && JSON.stringify(fv).length >= 128);
          if (!itemKey || !itemFields.length) return item;
          const itemSrc = bucket.entries.get(itemKey);
          if (itemSrc && itemSrc.route === owner.route && !(itemSrc.token === owner.token && itemSrc.round >= owner.round) &&
            bucket.seq - itemSrc.seq <= CHAT_SEEN_MAX_ROUNDS && isCachedEntryValidForDom(bucket, itemSrc, owner)) {
            const itemRawLen = JSON.stringify(item).length;
            const res = applySingleItemDiff(item, itemFields, itemSrc, itemKey.startsWith('file:'));
            if (res && JSON.stringify(res.current).length + 40 < itemRawLen) {
              itemSrc.lastUsedAt = Date.now();
              if (res.changedSplice || res.changedDiff) diffedItems++;
              else dedupedItems++;
              return res.current;
            }
          }
          if (!multi.isInspect) {
            const fp = String(item.path || item.file || '').trim();
            const textField = typeof item.text === 'string' ? 'text' : (typeof item.content === 'string' ? 'content' : '');
            const rawStart = item.start_line;
            const hasCharOffset = rawStart == null && Number(item.offset) > 0;
            if (fp && textField && !hasCharOffset) {
              const textVal = item[textField];
              const lines = textVal.split('\n');
              const startLine = Number(rawStart ?? 1) || 1;
              const rawEnd = Number(item.end_line ?? 0);
              const endLine = rawEnd >= startLine ? rawEnd : (startLine + lines.length - 1);
              const itemSpan = {
                fileKey: 'fileint:' + JSON.stringify([owner?.project || '', canonicalOutput(fp)]),
                normPath: canonicalOutput(fp),
                textField, textVal, lines, startLine, endLine, etag: extractFileEtag(item)
              };
              if (bucket.fileIntervals.has(itemSpan.fileKey)) {
                const itemRawLen = JSON.stringify(item).length;
                const sub = computeLineIntervalSubtraction(bucket, owner, itemSpan);
                const crossDiff = (!sub || sub.uncoveredRanges.length > 0)
                  ? tryCrossOffsetUnifiedDiff(bucket, owner, itemSpan, itemRawLen)
                  : null;
                let subItem = null;
                if (sub && sub.coveredCount > 0) {
                  const nextItem = { ...item };
                  if (sub.uncoveredRanges.length === 0) {
                    delete nextItem[textField];
                    stripFullHitStubMeta(nextItem, call.name === 'office.code_context');
                    nextItem.unchanged_from = {
                      round: sub.primary.round,
                      ...(sub.primary.token ? { token: sub.primary.token } : {}),
                      call_id: sub.primary.call_id,
                      fields: [textField],
                      covered_ranges: sub.coveredRanges
                    };
                  } else {
                    const pieces = sub.uncoveredRanges.map(([uStart, uEnd]) =>
                      lines.slice(uStart - startLine, uEnd - startLine + 1).join('\n')
                    );
                    if (sub.uncoveredRanges.length === 1) {
                      nextItem[textField] = pieces[0];
                      nextItem.start_line = sub.uncoveredRanges[0][0];
                      nextItem.end_line = sub.uncoveredRanges[0][1];
                    } else {
                      nextItem[textField] = sub.uncoveredRanges
                        .map(([uStart, uEnd], idx) => '--- L' + uStart + '-L' + uEnd + ' ---\n' + pieces[idx])
                        .join('\n');
                    }
                    nextItem.unchanged_from = {
                      round: sub.primary.round,
                      ...(sub.primary.token ? { token: sub.primary.token } : {}),
                      call_id: sub.primary.call_id,
                      fields: [],
                      covered_ranges: sub.coveredRanges,
                      uncovered_ranges: sub.uncoveredRanges
                    };
                  }
                  if (JSON.stringify(nextItem).length + 40 < itemRawLen) subItem = nextItem;
                }
                let diffItem = null;
                if (crossDiff) {
                  const dObj = { ...item };
                  delete dObj[textField];
                  dObj.unchanged_from = {
                    round: crossDiff.snap.round,
                    ...(crossDiff.snap.token !== owner.token ? { token: crossDiff.snap.token } : {}),
                    call_id: crossDiff.snap.callId,
                    fields: [],
                    diffs: { [textField]: crossDiff.patch },
                    ...(startLine !== crossDiff.baseRange[0] || endLine !== crossDiff.baseRange[1]
                      ? { base_range: crossDiff.baseRange } : {})
                  };
                  if (JSON.stringify(dObj).length + 60 < itemRawLen) diffItem = dObj;
                }
                if (diffItem && (!subItem || (sub && sub.uncoveredRanges.length > 0 && JSON.stringify(diffItem).length <= JSON.stringify(subItem).length + 64))) {
                  diffedItems++;
                  return diffItem;
                }
                if (subItem) {
                  if (sub.usedEditShifted && sub.uncoveredRanges.length > 0) diffedItems++;
                  else dedupedItems++;
                  return subItem;
                }
              }
            }
          }
          return item;
        });
        if (dedupedItems > 0 || diffedItems > 0) {
          const current = { ...read.data, [multi.arrayField]: nextItems };
          const json = JSON.stringify(current);
          if (json.length + 60 < read.raw.length) {
            const saved = Math.max(0, read.raw.length - json.length);
            owner.roundSavedCharsEst = (owner.roundSavedCharsEst || 0) + saved;
            if (diffedItems > 0) owner.roundReadDiffHits = (owner.roundReadDiffHits || 0) + diffedItems;
            if (dedupedItems > 0) owner.roundReadCacheHits = (owner.roundReadCacheHits || 0) + dedupedItems;
            return json;
          }
        }
      }
      return '';
    }

    return {
      chatSeenArtifacts,
      CHAT_SEEN_MAX_ROUNDS,
      CHAT_SEEN_MAX_ENTRIES,
      CHAT_SEEN_MAX_BYTES,
      CHAT_SEEN_INDEX_KEY,
      chatSeenKeyFor,
      getChatSeenBucket,
      buildSeenDigestSnapshot,
      persistChatSeenDigestIndex,
      hydrateChatSeenDigestIndex,
      migrateChatSeenArtifacts,
      invalidateChatSeenArtifacts,
      enforceChatSeenLru,
      countChatSeenArtifacts,
      extractSingleFileLineSpan,
      extractMultiItemPayload,
      multiItemArtifactKey,
      canonicalArtifactKey,
      recordFileIntervalSegment,
      computeLineIntervalSubtraction,
      rememberDeliveredReads,
      readDelta,
      slimReadReceiptForLlm,
      stripEditThroughFromReceipt,
      applyWriteUpdate,
      buildKnownEtagsForCall,
      computeMultiHunkUnifiedDiff,
      readSplice
    };
  }

  globalThis.GeminiOfficeReadCache = {
    create,
    CHAT_SEEN_MAX_ROUNDS,
    CHAT_SEEN_MAX_ENTRIES,
    CHAT_SEEN_MAX_BYTES,
    CHAT_SEEN_INDEX_KEY,
    CHAT_SEEN_INDEX_MAX_CHATS,
    CHAT_SEEN_INDEX_MAX_PER_CHAT,
    READ_PAYLOAD_FIELDS,
    LINE_NUM_PREFIX_RE,
    DEDUP_STUB_STRIP_KEYS,
    fastDigestHash,
    stripLineNumPrefix,
    stripLineNumPrefixesInText,
    extractFileEtag,
    normalizePostEtag,
    formatKnownEtagString,
    etagsConflict,
    stripFullHitStubMeta,
    stripEditThroughFromReceipt,
    slimReadReceiptForLlm,
    resolveLiftedItemPath,
    mergeLineRanges,
    normalizeLineShifts,
    applyLineShiftsToSegment,
    readSplice,
    computeMultiHunkUnifiedDiff,
    observationArgs(call) {
      const args = { ...call?.args };
      for (const key of ['timeout_ms', 'timeout_seconds', 'limit', 'max_items', 'max_matches', 'resolution', 'use_vision', 'use_ocr', 'high_res', 'force_image', '_known_etags']) delete args[key];
      return args;
    }
  };
})();
