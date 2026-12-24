// Wave 6B (Arbitration J + C-07): Standalone Turn Telemetry, TTFT / trueIdleGapSec
// & True In-Context Dead-Weight Ledger (errors, stale reads, superseded snapshots, superseded discovery).
// Loaded in manifest.json BEFORE native-mcp-engine.js; zero DOM innerHTML, zero external deps.
(() => {
  if (globalThis.GeminiOfficeTelemetry) return;

  const ERROR_OR_APPROVAL_PHASES = new Set([
    'error', 'failed', 'denied', 'rejected', 'timeout', 'cancelled', 'aborted',
    'needs_confirmation', 'needs_destructive_confirmation', 'needs_financial_confirmation',
    'needs_review', 'review', 'blocked', 'risk_blocked'
  ]);

  const normPathLower = p => String(p || '').trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();

  function ensureDeadWeightLedger(owner) {
    if (!owner || typeof owner !== 'object') return null;
    if (!owner.deadWeightLedger || typeof owner.deadWeightLedger !== 'object' || Array.isArray(owner.deadWeightLedger)) {
      const existingChars = Math.max(0, Math.round(Number(owner.deadWeightChars) || 0));
      owner.deadWeightLedger = {
        errors: 0,
        staleReads: 0,
        supersededSnapshots: 0,
        supersededDiscovery: 0,
        total: existingChars
      };
    }
    return owner.deadWeightLedger;
  }

  function addDeadWeight(owner, category, chars) {
    const delta = Math.max(0, Math.round(Number(chars) || 0));
    if (!owner || typeof owner !== 'object' || delta <= 0) return 0;
    const ledger = ensureDeadWeightLedger(owner);
    if (category && Object.hasOwn(ledger, category) && category !== 'total') {
      ledger[category] = (Number(ledger[category]) || 0) + delta;
    }
    ledger.total = (Number(ledger.total) || 0) + delta;
    owner.deadWeightChars = Math.max((Number(owner.deadWeightChars) || 0) + delta, ledger.total);
    return delta;
  }

  // Category 1: Tool failures / denials / approval-error receipts actually injected into Gemini context.
  function recordErrorReceiptDeadWeight(owner, deliveredChars) {
    return addDeadWeight(owner, 'errors', deliveredChars);
  }

  // Category 2: Previously read file bodies invalidated (marked STALE) by a subsequent edit.
  function recordStaleFileReadDeadWeight(owner, readFileEntry, optChars) {
    if (!owner) return 0;
    const rawChars = (readFileEntry && typeof readFileEntry === 'object')
      ? Number(readFileEntry.chars)
      : Number(optChars);
    const chars = Number.isFinite(rawChars) && rawChars > 0 ? rawChars : 1200;
    return addDeadWeight(owner, 'staleReads', chars);
  }

  // Category 3: Older CUA / browser / screen snapshot replaced by a newer snapshot of the same target.
  function recordSnapshotAndSupersededDeadWeight(owner, targetKey, deliveredChars, round) {
    if (!owner || !targetKey || !(deliveredChars > 0)) return 0;
    const map = (owner._liveSnapshots && typeof owner._liveSnapshots === 'object' && !Array.isArray(owner._liveSnapshots))
      ? owner._liveSnapshots
      : (owner._liveSnapshots = {});
    const prev = map[targetKey];
    let deadAdded = 0;
    if (prev && Number(prev.chars) > 0 && Number(prev.round || 0) < Number(round || 0)) {
      deadAdded = addDeadWeight(owner, 'supersededSnapshots', prev.chars);
    }
    map[targetKey] = { chars: Math.round(deliveredChars), round: Number(round) || 1 };
    const keys = Object.keys(map);
    if (keys.length > 24) {
      keys.sort((a, b) => (map[a]?.round || 0) - (map[b]?.round || 0));
      while (keys.length > 24) delete map[keys.shift()];
    }
    return deadAdded;
  }

  // Category 4: Exploration receipts (grep/list/find/tree/bulk_summary/outline_dir) superseded by targeted file reads.
  function recordDiscoveryReceipt(owner, info) {
    if (!owner || !info || !(info.chars > 0)) return;
    const list = Array.isArray(owner._liveDiscovery) ? owner._liveDiscovery : (owner._liveDiscovery = []);
    list.push({
      round: Number(info.round) || 1,
      chars: Math.round(info.chars),
      dir: normPathLower(info.dir || ''),
      paths: Array.isArray(info.paths) ? info.paths.map(normPathLower).filter(Boolean).slice(0, 32) : [],
      superseded: false
    });
    if (list.length > 24) owner._liveDiscovery = list.slice(-24);
  }

  function supersedeDiscoveryByFileReads(owner, readPaths, currentRound) {
    if (!owner || !Array.isArray(owner._liveDiscovery) || !owner._liveDiscovery.length) return 0;
    const normReads = (Array.isArray(readPaths) ? readPaths : []).map(normPathLower).filter(Boolean);
    if (!normReads.length) return 0;
    let totalAdded = 0;
    for (const disc of owner._liveDiscovery) {
      if (!disc || disc.superseded || Number(disc.round || 0) >= Number(currentRound || 0)) continue;
      let matched = false;
      if (disc.paths.length) {
        for (const rp of normReads) {
          if (disc.paths.some(dp => rp === dp || rp.endsWith('/' + dp) || dp.endsWith('/' + rp))) {
            matched = true;
            break;
          }
        }
      }
      if (!matched && disc.dir) {
        for (const rp of normReads) {
          if (rp.startsWith(disc.dir + '/') || rp === disc.dir) {
            matched = true;
            break;
          }
        }
      }
      if (matched) {
        disc.superseded = true;
        totalAdded += addDeadWeight(owner, 'supersededDiscovery', disc.chars);
      }
    }
    // Prune superseded records older than 12 rounds to keep checkpoints compact.
    owner._liveDiscovery = owner._liveDiscovery.filter(d => d && (!d.superseded || (Number(currentRound || 0) - Number(d.round || 0)) <= 4)).slice(-24);
    return totalAdded;
  }

  function extractSnapshotTargetKey(call, parsed) {
    const name = String(call?.name || '');
    const args = call?.args || {};
    if (name === 'windows.Window' && ['snapshot', 'read_text', 'list'].includes(args.action)) {
      const hwnd = parsed?.hwnd ?? args.hwnd ?? '';
      return 'win:' + args.action + ':' + (hwnd || args.match || 'any');
    }
    if (name === 'windows.Screen') {
      return 'screen:' + (parsed?.hwnd ?? args.hwnd ?? args.scope ?? 'full');
    }
    if (name === 'office.browser' && ['snapshot', 'screenshot', 'extract', 'tabs'].includes(args.action)) {
      const tabId = parsed?.tab_id ?? args.tab_id ?? '';
      const surface = parsed?.surface ?? args.surface ?? 'default';
      return 'browser:' + args.action + ':' + surface + ':' + tabId;
    }
    return '';
  }

  function extractDiscoveryMetadata(call, parsed, deliveredChars, round) {
    const name = String(call?.name || '');
    const args = call?.args || {};
    const isFilesDisc = name === 'office.files' && ['list', 'find', 'grep', 'search_text', 'bulk_summary'].includes(args.action);
    const isCodeDisc = name === 'office.code_context' && ['tree', 'outline_dir', 'symbols', 'references'].includes(args.mode);
    if (!isFilesDisc && !isCodeDisc) return null;
    const dir = args.directory || args.path || parsed?.directory || parsed?.root || '';
    const paths = [];
    const pushP = p => { if (typeof p === 'string' && p.trim()) paths.push(p.trim()); };
    for (const arrKey of ['items', 'files', 'matches', 'results', 'entries']) {
      const arr = parsed?.[arrKey];
      if (!Array.isArray(arr)) continue;
      for (const it of arr.slice(0, 32)) {
        if (typeof it === 'string') {
          const m = it.match(/^([^:\n]+?):\d+:/);
          pushP(m ? m[1] : it);
        } else if (it && typeof it === 'object') {
          pushP(it.path || it.file || it.rel_path);
        }
      }
    }
    return { round, chars: deliveredChars, dir, paths };
  }

  function extractBodyReadPaths(call, parsed) {
    const name = String(call?.name || '');
    const args = call?.args || {};
    const isRead = (name === 'office.files' && ['read_text', 'read_ranges'].includes(args.action)) ||
      (name === 'office.code_context' && args.mode === 'read') ||
      (name.startsWith('ext.') && /(?:read_file|read_text)$/i.test(name));
    if (!isRead) return [];
    const out = [];
    const pushP = p => { if (typeof p === 'string' && p.trim()) out.push(p.trim()); };
    pushP(parsed?.path || args.path);
    for (const arr of [args.paths, args.items, parsed?.items, parsed?.files, parsed?.results]) {
      if (!Array.isArray(arr)) continue;
      for (const it of arr) {
        if (typeof it === 'string') pushP(it);
        else if (it && typeof it === 'object') pushP(it.path || it.file);
      }
    }
    return out;
  }

  // Called when a round's final receipt messages are actually delivered into Gemini's chat context.
  // Measures ONLY genuinely injected characters (m.body.length), NEVER unsent archived/trimmed deltas.
  function recordDeliveredReceiptDeadWeight(owner, calls, messages) {
    if (!owner || !Array.isArray(messages) || !messages.length) return 0;
    const callById = new Map((Array.isArray(calls) ? calls : []).map(c => [c?.id, c]));
    const round = Number(owner.round) || 1;
    let added = 0;
    const readPathsInRound = [];
    for (const m of messages) {
      if (!m || typeof m.body !== 'string' || !m.body.length) continue;
      const call = callById.get(m.id);
      const entry = m.entry || owner.calls?.[m.id];
      const deliveredChars = m.body.length;
      let parsed = null;
      const raw0 = entry?.content?.[0];
      if (typeof raw0 === 'string' && raw0.trimStart().startsWith('{')) {
        try { parsed = JSON.parse(raw0); } catch {}
      }
      // 1. Error / denial / approval-error receipts actually injected into context
      const phase = String(parsed?.phase || parsed?.status || entry?.phase || '').toLowerCase();
      const isFailure = entry?.ok === false || parsed?.ok === false || Boolean(parsed?.error_code) || ERROR_OR_APPROVAL_PHASES.has(phase);
      if (isFailure) {
        added += recordErrorReceiptDeadWeight(owner, deliveredChars);
        continue;
      }
      if (!call) continue;
      // 3. Superseded CUA / browser / screen snapshots
      const snapKey = extractSnapshotTargetKey(call, parsed);
      if (snapKey) {
        added += recordSnapshotAndSupersededDeadWeight(owner, snapKey, deliveredChars, round);
        continue;
      }
      // 4a. Record exploration receipts (grep / list / find / tree / bulk_summary / outline_dir)
      const discMeta = extractDiscoveryMetadata(call, parsed, deliveredChars, round);
      if (discMeta) {
        recordDiscoveryReceipt(owner, discMeta);
        continue;
      }
      // 4b. Collect targeted body reads to supersede prior exploration receipts
      const bodyPaths = extractBodyReadPaths(call, parsed);
      if (bodyPaths.length) readPathsInRound.push(...bodyPaths);
    }
    if (readPathsInRound.length) {
      added += supersedeDiscoveryByFileReads(owner, readPathsInRound, round);
    }
    return added;
  }

  function computeOwnerDeadWeightRatio(owner, totalTokens = 0) {
    if (owner && Number.isFinite(Number(owner.deadWeightRatio)) && Number(owner.deadWeightRatio) >= 0) {
      return Math.max(0, Math.min(1, Number(owner.deadWeightRatio)));
    }
    const ledgerTotal = Number(owner?.deadWeightLedger?.total) || 0;
    const dwChars = Math.max(Number(owner?.deadWeightChars) || 0, ledgerTotal);
    if (dwChars <= 0 || !(totalTokens > 0)) return null;
    const estDwTokens = Math.round(dwChars / 3);
    return Math.max(0, Math.min(1, estDwTokens / totalTokens));
  }

  function create(deps = {}) {
    const canonicalChatRouteKey = deps.canonicalChatRouteKey || (r => String(r || '').replace(/\/+$/, ''));
    const makeTurnId = deps.makeTurnId || ((owner, r) => (owner?.runId || owner?.token || 'turn') + ':r' + (Number(r ?? owner?.round) || 1));
    const lastRouteActivityAt = deps.lastRouteActivityAt || new Map();
    const getNetSensor = () => deps.netSensor || null;
    const getProtocol = () => deps.protocol || globalThis.GeminiOfficeProtocol;
    const getLocation = () => deps.location || (typeof location !== 'undefined' ? location : { pathname: '' });
    const getContextState = () => typeof deps.getContextState === 'function'
      ? deps.getContextState()
      : globalThis.GeminiOfficeWorkspace?.context?.state;
    const ask = typeof deps.ask === 'function' ? deps.ask : null;

    let lastTurnTelemetry = null;
    const recentTurnTelemetry = [];

    function getRoundMetric(owner, round = owner?.round || 1, createRec = false) {
      if (!owner || typeof owner !== 'object') return null;
      const r = Number(round) || 1;
      if (!owner.roundMetrics || typeof owner.roundMetrics !== 'object') {
        if (!createRec) return null;
        owner.roundMetrics = {};
      }
      let rec = owner.roundMetrics[r];
      if (!rec && createRec) {
        rec = {
          round: r,
          submitAt: 0,
          streamStartAt: 0,
          firstChunkAt: 0,
          streamEndAt: 0,
          ttftMs: null,
          receiptChars: 0,
          idleGapSec: null,
          trueIdleGapSec: null
        };
        owner.roundMetrics[r] = rec;
        const keys = Object.keys(owner.roundMetrics).map(Number).sort((a, b) => a - b);
        while (keys.length > 8) delete owner.roundMetrics[keys.shift()];
      }
      return rec || null;
    }

    function markTurnSubmitted(owner, submitAt = Date.now(), receiptChars = 0, opts = null) {
      if (!owner || typeof owner !== 'object') return;
      const routeKey = canonicalChatRouteKey(owner.route || getLocation()?.pathname);
      const prevAt = lastRouteActivityAt.get(routeKey) || owner.lastActivityAt || 0;
      const idleGapSec = prevAt > 0 ? Math.max(0, Math.round((submitAt - prevAt) / 1000)) : 0;
      const cleanChars = Math.max(0, Math.round(Number(receiptChars) || 0));
      const curRound = Number(owner.round) || 1;
      if (opts?.forNextRound === true) {
        // P0-3: Preserve current round's TTFT & first-chunk timing until round k settles & emits telemetry;
        // seed next round (k+1)'s submitAt separately so round k+1 gets accurate TTFT and true_idle_gap_sec.
        const curM = getRoundMetric(owner, curRound, true);
        curM.receiptChars = cleanChars;
        if (!curM.streamEndAt) {
          const fallbackEnd = owner.lastStreamEndAt || curM.firstChunkAt || curM.streamStartAt || submitAt;
          if (fallbackEnd > 0) {
            curM.streamEndAt = fallbackEnd;
            if (!owner.lastStreamEndAt || fallbackEnd > owner.lastStreamEndAt) owner.lastStreamEndAt = fallbackEnd;
          }
        }
        if (curM.idleGapSec === null || curM.idleGapSec === undefined) curM.idleGapSec = idleGapSec;
        const nextM = getRoundMetric(owner, curRound + 1, true);
        if (!nextM.firstChunkAt) nextM.submitAt = submitAt;
        nextM.receiptChars = 0;
        const prevEndAt = curM.streamEndAt || owner.lastStreamEndAt || 0;
        if (prevEndAt > 0 && submitAt >= prevEndAt) {
          nextM.trueIdleGapSec = Math.max(0, Math.round((submitAt - prevEndAt) / 1000));
          if (nextM.idleGapSec === null || nextM.idleGapSec === undefined) nextM.idleGapSec = nextM.trueIdleGapSec;
        }
        owner.roundIdleGapSec = curM.idleGapSec;
        owner.lastReceiptChars = cleanChars;
        owner.lastActivityAt = submitAt;
        lastRouteActivityAt.set(routeKey, submitAt);
        if (lastRouteActivityAt.size > 64) lastRouteActivityAt.delete(lastRouteActivityAt.keys().next().value);
        return;
      }
      const m = getRoundMetric(owner, curRound, true);
      m.submitAt = submitAt;
      m.httpDispatchAt = 0;
      m.httpFirstChunkAt = 0;
      m.firstChunkAt = 0;
      m.ttftMs = null;
      m.receiptChars = cleanChars;
      m.idleGapSec = idleGapSec;
      const prevEndAt = owner.lastStreamEndAt || 0;
      m.trueIdleGapSec = prevEndAt > 0 && submitAt >= prevEndAt ? Math.max(0, Math.round((submitAt - prevEndAt) / 1000)) : idleGapSec;
      owner.roundSubmitAt = submitAt;
      owner.roundFirstByteAt = 0;
      owner.roundTtftMs = null;
      owner.roundTurnId = makeTurnId(owner);
      owner.roundIdleGapSec = idleGapSec;
      owner.lastReceiptChars = cleanChars;
      owner.lastActivityAt = submitAt;
      lastRouteActivityAt.set(routeKey, submitAt);
      if (lastRouteActivityAt.size > 64) lastRouteActivityAt.delete(lastRouteActivityAt.keys().next().value);
    }

    function ensureRoundStreamEndFallback(owner, round = owner?.round || 1, endAt = Date.now()) {
      if (!owner || typeof owner !== 'object') return;
      const r = Number(round) || 1;
      const m = getRoundMetric(owner, r, true);
      if (!m.streamStartAt) {
        const baseStart = m.firstChunkAt || m.submitAt || (r === (Number(owner.round) || 1) ? (owner.roundSubmitAt || owner.lastSubmitDispatchedAt || 0) : 0) || owner.startedAt || endAt;
        if (baseStart > 0) m.streamStartAt = baseStart;
      }
      if (!m.streamEndAt) {
        m.streamEndAt = Math.max(m.streamStartAt || 0, endAt);
      }
      if (!owner.lastStreamEndAt || m.streamEndAt > owner.lastStreamEndAt) {
        owner.lastStreamEndAt = m.streamEndAt;
      }
      if (m.trueIdleGapSec === null || m.trueIdleGapSec === undefined) {
        const prevEnd = r > 1 ? (getRoundMetric(owner, r - 1, false)?.streamEndAt || 0) : 0;
        if (prevEnd > 0 && m.streamStartAt >= prevEnd) {
          m.trueIdleGapSec = Math.max(0, Math.round((m.streamStartAt - prevEnd) / 1000));
        }
      }
    }

    function recordFirstResponseByte(owner, at = Date.now(), targetRound = null, streamStartedAt = 0) {
      if (!owner || typeof owner !== 'object') return;
      const round = Number(targetRound) || Number(owner.round) || 1;
      const m = getRoundMetric(owner, round, true);
      if (streamStartedAt > 0 && at >= streamStartedAt && !m.httpFirstChunkAt) {
        m.httpDispatchAt = streamStartedAt;
        m.httpFirstChunkAt = at;
        m.ttftMs = Math.round(at - streamStartedAt);
      } else if (m.firstChunkAt > 0) return;
      if (!m.streamStartAt) m.streamStartAt = streamStartedAt || m.submitAt || (round === (Number(owner.round) || 1) ? (owner.roundSubmitAt || owner.lastSubmitDispatchedAt || 0) : 0) || at;
      m.firstChunkAt ||= at;
      if (!m.httpFirstChunkAt) m.ttftMs = null;
      if (round === (Number(owner.round) || 1)) {
        owner.roundFirstByteAt = at;
        owner.roundTtftMs = m.ttftMs;
      }
      const sensor = getNetSensor();
      if (sensor) {
        sensor.firstChunkAt = at;
        sensor.lastTtftMs = m.ttftMs;
      }
    }

    function buildTurnTelemetry(owner, extra = {}) {
      const ctxSt = getContextState();
      const estCtxTokens = Math.max(0, Math.round(Number(ctxSt?.total) || 0));
      const totalDisp = Number(owner?.roundTotalDispatchedCalls) || 0;
      const waveDisp = Number(owner?.roundWaveDispatchedCalls) || 0;
      const waveRatio = totalDisp > 0 ? Math.round((waveDisp / totalDisp) * 1000) / 1000 : 0;
      const round = Number(owner?.round) || 1;
      const m = getRoundMetric(owner, round, false);
      const prevM = round > 1 ? getRoundMetric(owner, round - 1, false) : null;
      const dispatch = m?.httpDispatchAt;
      const submitAt = m?.submitAt || owner?.roundSubmitAt;
      const ttftMs = dispatch > 0 && m.httpFirstChunkAt >= dispatch ? Math.round(m.httpFirstChunkAt - dispatch) : null;
      const isTerminalEvent = extra.event_type === 'turn_complete';
      const rawReceiptChars = extra.receipt_chars_per_round !== undefined
        ? extra.receipt_chars_per_round
        : (isTerminalEvent ? 0 : (m?.receiptChars ?? owner?.lastReceiptChars ?? 0));
      const prevStreamEndAt = prevM?.streamEndAt || 0;
      const computedTrueGap = (m?.streamStartAt > 0 && prevStreamEndAt > 0 && m.streamStartAt >= prevStreamEndAt)
        ? Math.max(0, Math.round((m.streamStartAt - prevStreamEndAt) / 1000))
        : (Number.isFinite(m?.trueIdleGapSec) ? m.trueIdleGapSec
          : (m?.submitAt > 0 && prevStreamEndAt > 0 && m.submitAt >= prevStreamEndAt
            ? Math.max(0, Math.round((m.submitAt - prevStreamEndAt) / 1000))
            : null));
      const idleGapVal = extra.idle_gap_sec !== undefined
        ? extra.idle_gap_sec
        : (m?.idleGapSec ?? (computedTrueGap !== null ? computedTrueGap : (owner?.roundIdleGapSec ?? 0)));
      const cleanIdleGap = Math.max(0, Math.round(Number(idleGapVal) || 0));
      const trueIdleGap = computedTrueGap !== null ? computedTrueGap : cleanIdleGap;
      const rawDwChars = Math.max(Number(owner?.deadWeightChars) || 0, Number(owner?.deadWeightLedger?.total) || 0);
      const rawDwRatio = computeOwnerDeadWeightRatio(owner, estCtxTokens);
      const deadWeightRatio = rawDwRatio !== null ? Math.round(rawDwRatio * 10000) / 10000 : 0;
      const protocol = getProtocol();
      const payload = {
        turn_id: String(extra.turn_id || owner?.roundTurnId || makeTurnId(owner)).slice(0, 64),
        run_id: String(owner?.runId || '').slice(0, 64),
        round,
        event_type: String(extra.event_type || 'turn_telemetry').slice(0, 48),
        receipt_chars_per_round: Math.max(0, Math.round(Number(rawReceiptChars) || 0)),
        barrier_rejected_calls: Math.max(0, Math.round(Number(owner?.roundBarrierRejectedCalls) || 0)),
        read_cache_hits: Math.max(0, Math.round(Number(owner?.roundReadCacheHits) || 0)),
        read_cache_invalidations: owner?.roundReadCacheInvalidations ?? null,
        read_cache_invalidation_reason: owner?.roundReadCacheInvalidationReason ?? null,
        read_diff_hits: Math.max(0, Math.round(Number(owner?.roundReadDiffHits) || 0)),
        saved_chars_est: Math.max(0, Math.round(Number(owner?.roundSavedCharsEst) || 0)),
        receipt_spill_count: Math.max(0, Math.round(Number(owner?.roundReceiptSpillCount) || 0)),
        wave_batch_ratio: waveRatio,
        read_wave_batch_ratio: Math.round(1000*(owner?.roundBatchedReads||0)/
          Math.max(1,(owner?.roundBatchedReads||0)+(owner?.roundSingleReads||0)))/1000,
        dead_weight_ratio: deadWeightRatio,
        dead_weight_chars: Math.max(0, Math.round(rawDwChars)),
        turn1_static_chars: Math.max(0, Math.round(Number(owner?.turn1StaticChars) || 0)),
        turn1_dynamic_chars: Math.max(0, Math.round(Number(owner?.turn1DynamicChars) || 0)),
        post_handoff_reread_count: Math.max(0, Math.round(Number(owner?.postHandoffRereadCount) || 0)),
        cross_handoff_l1_hash: String(owner?.crossHandoffL1Hash || '').slice(0, 64),
        cross_handoff_l2_hash: String(owner?.crossHandoffL2Hash || '').slice(0, 64),
        est_context_tokens: estCtxTokens,
        idle_gap_sec: cleanIdleGap,
        true_idle_gap_sec: trueIdleGap,
        ttft_ms: ttftMs,
        pre_dispatch_wait_ms: submitAt > 0 && dispatch >= submitAt ? Math.round(dispatch - submitAt) : null,
        gem_static_chars: owner?.gemStaticChars ?? null,
        governor_wait_ms: m?.governorWaitMs ?? null,
        chat_mode: protocol?.parseGemRoute?.(owner?.route || getLocation()?.pathname) ? 'gem' : 'app',
        ...(owner?.gemPrefixUsed === true ? { gem_prefix_used: true, ...(owner?.gemCatalogVersion ? { gem_catalog_version: String(owner.gemCatalogVersion).slice(0, 32) } : {}) } : {}),
        ...(owner?.gemPrefixUsed === false && owner?.gemFallbackReason ? { gem_prefix_used: false, gem_fallback_reason: String(owner.gemFallbackReason).slice(0, 48) } : {}),
        ...(extra.handoff_reason ? { handoff_reason: String(extra.handoff_reason).slice(0, 48) } : {})
      };
      return payload;
    }

    function emitTurnTelemetry(owner, extra = {}) {
      if (!owner || typeof owner !== 'object') return null;
      try {
        const payload = buildTurnTelemetry(owner, extra);
        lastTurnTelemetry = payload;
        recentTurnTelemetry.push(payload);
        if (recentTurnTelemetry.length > 32) recentTurnTelemetry.shift();
        owner.roundTelemetrySent = owner.round;
        const now = Date.now();
        owner.lastActivityAt = now;
        lastRouteActivityAt.set(canonicalChatRouteKey(owner.route || getLocation()?.pathname), now);
        if (ask) {
          const p = ask('turn_telemetry', payload);
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
        return payload;
      } catch {
        return null;
      }
    }

    return {
      getRoundMetric,
      markTurnSubmitted,
      ensureRoundStreamEndFallback,
      recordFirstResponseByte,
      buildTurnTelemetry,
      emitTurnTelemetry,
      ensureDeadWeightLedger,
      addDeadWeight,
      recordErrorReceiptDeadWeight,
      recordStaleFileReadDeadWeight,
      recordSnapshotAndSupersededDeadWeight,
      recordDiscoveryReceipt,
      supersedeDiscoveryByFileReads,
      recordDeliveredReceiptDeadWeight,
      computeOwnerDeadWeightRatio,
      get lastTurnTelemetry() { return lastTurnTelemetry; },
      get recentTurnTelemetry() { return recentTurnTelemetry; }
    };
  }

  globalThis.GeminiOfficeTelemetry = {
    create,
    ERROR_OR_APPROVAL_PHASES,
    ensureDeadWeightLedger,
    addDeadWeight,
    recordErrorReceiptDeadWeight,
    recordStaleFileReadDeadWeight,
    recordSnapshotAndSupersededDeadWeight,
    recordDiscoveryReceipt,
    supersedeDiscoveryByFileReads,
    recordDeliveredReceiptDeadWeight,
    computeOwnerDeadWeightRatio
  };
})();
