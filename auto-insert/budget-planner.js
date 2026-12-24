// Pure, zero-DOM Round Receipt Budget & Water-Fill Allocator extracted from native-mcp-engine.js.
// Loaded right before native-mcp-engine.js in manifest.json and directly testable in Node.js.
(() => {
  'use strict';
  if (globalThis.GeminiOfficeBudget) return;

  const ROUND_RECEIPT_LIMIT_HIGH = 49152;
  const ROUND_RECEIPT_LIMIT_MID = 36864;
  const ROUND_RECEIPT_LIMIT_LOW = 24576;
  const MAX_ARCHIVE_RECEIPT_BUDGET = 28672;
  const DEFAULT_MAX_CALLS_PER_ROUND = 16;

  function resolveRoundReceiptLimit(ctxRatio = 0, ctxSt = null, deadWeightRatio = 0) {
    const limit = Number(ctxSt?.limit ?? ctxSt?.maxTokens) || 0;
    const rawTotal = ctxSt?.total ?? ctxSt?.estTokens;
    const total = rawTotal !== undefined && rawTotal !== null
      ? Number(rawTotal)
      : (limit > 0 && Number.isFinite(Number(ctxRatio)) ? Math.round(Number(ctxRatio) * limit) : NaN);
    if (limit >= 800000 && Number.isFinite(total) && total >= 0) {
      const tier = total < 100000 ? 0 : total < 200000 ? 1 : 2;
      const heavy = Number(deadWeightRatio) >= 0.35;
      return [49152, 24576, 16384][Math.min(2, tier + Number(heavy))];
    }
    const r = Number(ctxRatio);
    if (!Number.isFinite(r) || r < 0.45) return ROUND_RECEIPT_LIMIT_HIGH;
    if (r < 0.65) return ROUND_RECEIPT_LIMIT_MID;
    return ROUND_RECEIPT_LIMIT_LOW;
  }

  function computeRemainingRoundBudget(owner, pendingCount = 1, totalPendingInRound = 0, opts = {}) {
    const ctxSt = opts.ctxSt ?? globalThis.GeminiOfficeWorkspace?.context?.state ?? null;
    const ctxRatio = ctxSt && ctxSt.limit > 0 ? (ctxSt.total / ctxSt.limit) : 0;
    const deadWeight = typeof opts.deadWeightRatio === 'number' ? opts.deadWeightRatio : 0;
    const effectiveLimit = resolveRoundReceiptLimit(ctxRatio, ctxSt, deadWeight);
    const maxCalls = Number.isInteger(opts.maxCallsPerRound) && opts.maxCallsPerRound > 0
      ? opts.maxCallsPerRound
      : DEFAULT_MAX_CALLS_PER_ROUND;
    let used = 1200; // anchor + footer + wrapper reserve
    for (const entry of Object.values(owner?.calls || {})) {
      if (entry?.phase === 'done') {
        if (typeof entry.compactText === 'string') {
          used += entry.compactText.length + 64;
        } else if (Array.isArray(entry.content)) {
          for (const item of entry.content) {
            if (typeof item === 'string') used += item.length;
          }
          used += 64;
        }
      }
    }
    const totalRemaining = Math.max(1024, effectiveLimit - used);
    const waveCount = Math.max(1, Math.min(maxCalls, Math.round(Number(pendingCount) || 1)));
    const allPending = Math.max(waveCount, Math.min(maxCalls, Math.round(Number(totalPendingInRound) || waveCount)));
    const proportionalBudget = allPending > waveCount
      ? Math.max(1024, Math.floor(totalRemaining * (waveCount / allPending)))
      : totalRemaining;
    const perCall = Math.max(512, Math.min(allPending >= 3 ? 16384 : MAX_ARCHIVE_RECEIPT_BUDGET, Math.floor(totalRemaining / allPending)));
    return {
      effectiveLimit,
      roundBudgetChars: proportionalBudget,
      callBudgetChars: perCall,
      totalRemainingChars: totalRemaining
    };
  }

  function resolveCallDispatchBudget(callName, budgetHint, opts = {}) {
    const isBatch = callName === 'office.batch' || opts.hasBatch === true;
    const stable = opts.stable !== false;
    const floor = isBatch ? Math.min(Number(budgetHint?.totalRemainingChars) || 15000, 15000) : 0;
    const roundBudgetChars = Math.max(Number(budgetHint?.roundBudgetChars) || 1024, floor);
    const baseCall = Number(budgetHint?.callBudgetChars) || 1024;
    const callBudgetChars = isBatch
      ? Math.max(baseCall, floor)
      : (stable ? baseCall : Math.min(12000, baseCall));
    return { roundBudgetChars, callBudgetChars };
  }

  function computeWaterFillBudgets(items, totalBudget) {
    let remBudget = Math.max(0, Math.floor(Number(totalBudget) || 0));
    const sorted = [...(items || [])].sort((a, b) => a.contentLen - b.contentLen);
    const allocations = new Map();
    let i = 0;
    while (i < sorted.length) {
      const remCount = sorted.length - i;
      const level = Math.floor(remBudget / remCount);
      if (sorted[i].contentLen <= level) {
        allocations.set(sorted[i].id, { keep: true, budget: sorted[i].contentLen });
        remBudget -= sorted[i].contentLen;
        i++;
      } else {
        for (let j = i; j < sorted.length; j++) {
          const share = Math.floor(remBudget / (sorted.length - j));
          const capped = Math.max(256, Math.min(MAX_ARCHIVE_RECEIPT_BUDGET, share));
          allocations.set(sorted[j].id, { keep: false, budget: capped });
          remBudget = Math.max(0, remBudget - capped);
        }
        break;
      }
    }
    return allocations;
  }

  globalThis.GeminiOfficeBudget = Object.freeze({
    ROUND_RECEIPT_LIMIT_HIGH,
    ROUND_RECEIPT_LIMIT_MID,
    ROUND_RECEIPT_LIMIT_LOW,
    MAX_ARCHIVE_RECEIPT_BUDGET,
    resolveRoundReceiptLimit,
    computeRemainingRoundBudget,
    resolveCallDispatchBudget,
    computeWaterFillBudgets
  });
})();
