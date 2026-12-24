// Web Resilience Module: adaptive pacing, configurable rollover caps, fast-fail thread quarantine,
// snapshot diff advisory, and DOM memory pruning policy.
// Works both in browser content-script isolated world and directly in Node.js unit tests.
(() => {
  'use strict';
  if (globalThis.GeminiOfficeResilience) return;

  const STORAGE_KEY = 'go-web-resilience-v1';

  const PROFILES = Object.freeze({
    conservative: Object.freeze({
      id: 'conservative',
      label: '保守 · 20 轮',
      lowRatioRounds: 20,
      midRatioRounds: 16,
      baseRounds: 16,
      cuaRounds: 12,
      absLowRounds: 22,
      absMidRounds: 18,
      absHighRounds: 15,
      webFaults: 2,
      uploadedImages: 10,
      pacingEnabled: true,
      pacingWindowMs: 60000,
      pacingBurstThreshold: 4,
      pacingBaseMs: 2200,
      pacingStepMs: 600,
      pacingMaxMs: 5000,
      domPruneEnabled: true,
      domKeepFragments: 8
    }),
    balanced: Object.freeze({
      id: 'balanced',
      label: '均衡 · 28 轮',
      lowRatioRounds: 28,
      midRatioRounds: 22,
      baseRounds: 25,
      cuaRounds: 18,
      absLowRounds: 30,
      absMidRounds: 24,
      absHighRounds: 20,
      webFaults: 2,
      uploadedImages: 12,
      pacingEnabled: true,
      pacingWindowMs: 60000,
      pacingBurstThreshold: 6,
      pacingBaseMs: 1500,
      pacingStepMs: 450,
      pacingMaxMs: 4200,
      domPruneEnabled: true,
      domKeepFragments: 12
    }),
    long: Object.freeze({
      id: 'long',
      label: '长会话 · 60 轮',
      lowRatioRounds: 60,
      midRatioRounds: 45,
      baseRounds: 35,
      cuaRounds: 25,
      absLowRounds: 70,
      absMidRounds: 50,
      absHighRounds: 35,
      webFaults: 3,
      uploadedImages: 16,
      pacingEnabled: true,
      pacingWindowMs: 60000,
      pacingBurstThreshold: 8,
      pacingBaseMs: 1200,
      pacingStepMs: 300,
      pacingMaxMs: 3200,
      domPruneEnabled: true,
      domKeepFragments: 20
    })
  });

  function readSavedConfig() {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSavedConfig(cfg) {
    try {
      if (typeof localStorage === 'undefined') return false;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
      return true;
    } catch {
      return false;
    }
  }

  function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  let currentOverrides = readSavedConfig();

  function getConfig() {
    const profileId = PROFILES[currentOverrides?.profile] ? currentOverrides.profile : 'balanced';
    const base = PROFILES[profileId];
    return {
      profile: profileId,
      lowRatioRounds: clampInt(currentOverrides.lowRatioRounds, 8, 120, base.lowRatioRounds),
      midRatioRounds: clampInt(currentOverrides.midRatioRounds, 8, 100, base.midRatioRounds),
      baseRounds: clampInt(currentOverrides.baseRounds, 8, 80, base.baseRounds),
      cuaRounds: clampInt(currentOverrides.cuaRounds, 6, 60, base.cuaRounds),
      absLowRounds: clampInt(currentOverrides.absLowRounds, 8, 120, base.absLowRounds),
      absMidRounds: clampInt(currentOverrides.absMidRounds, 8, 100, base.absMidRounds),
      absHighRounds: clampInt(currentOverrides.absHighRounds, 8, 80, base.absHighRounds),
      webFaults: clampInt(currentOverrides.webFaults, 1, 6, base.webFaults),
      uploadedImages: clampInt(currentOverrides.uploadedImages, 4, 32, base.uploadedImages),
      pacingEnabled: typeof currentOverrides.pacingEnabled === 'boolean' ? currentOverrides.pacingEnabled : base.pacingEnabled,
      pacingWindowMs: clampInt(currentOverrides.pacingWindowMs, 15000, 300000, base.pacingWindowMs),
      pacingBurstThreshold: clampInt(currentOverrides.pacingBurstThreshold, 2, 30, base.pacingBurstThreshold),
      pacingBaseMs: clampInt(currentOverrides.pacingBaseMs, 0, 10000, base.pacingBaseMs),
      pacingStepMs: clampInt(currentOverrides.pacingStepMs, 0, 5000, base.pacingStepMs),
      pacingMaxMs: clampInt(currentOverrides.pacingMaxMs, 500, 15000, base.pacingMaxMs),
      domPruneEnabled: typeof currentOverrides.domPruneEnabled === 'boolean' ? currentOverrides.domPruneEnabled : base.domPruneEnabled,
      domKeepFragments: clampInt(currentOverrides.domKeepFragments, 2, 100, base.domKeepFragments)
    };
  }

  function setConfig(patch = {}) {
    const next = { ...(currentOverrides || {}) };
    if (patch && typeof patch === 'object') {
      if (patch.profile && PROFILES[patch.profile]) {
        // Switching profile resets explicit round overrides unless also passed in patch
        const preset = PROFILES[patch.profile];
        next.profile = preset.id;
        for (const k of ['lowRatioRounds', 'midRatioRounds', 'baseRounds', 'cuaRounds', 'absLowRounds', 'absMidRounds', 'absHighRounds', 'webFaults', 'uploadedImages']) {
          if (patch[k] === undefined) delete next[k];
        }
      }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue;
        next[k] = v;
      }
    }
    currentOverrides = next;
    writeSavedConfig(currentOverrides);
    return getConfig();
  }

  function resetConfig() {
    currentOverrides = { profile: 'balanced' };
    writeSavedConfig(currentOverrides);
    return getConfig();
  }

  // Sliding-window adaptive submit pacing
  const submitTimestamps = [];
  let lastFaultAt = 0;

  function pruneWindow(now, windowMs) {
    const cutoff = now - windowMs;
    while (submitTimestamps.length > 0 && submitTimestamps[0] < cutoff) {
      submitTimestamps.shift();
    }
  }

  function recordSubmit(now = Date.now()) {
    const cfg = getConfig();
    pruneWindow(now, cfg.pacingWindowMs);
    submitTimestamps.push(now);
    return submitTimestamps.length;
  }

  function recordWebFault(now = Date.now()) {
    lastFaultAt = Math.max(lastFaultAt, Number(now) || Date.now());
  }

  function computeSubmitDelayMs(opts = {}) {
    const cfg = getConfig();
    if (!cfg.pacingEnabled) return 0;
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const rng = typeof opts.random === 'function' ? opts.random : Math.random;
    pruneWindow(now, cfg.pacingWindowMs);
    const recentCount = submitTimestamps.length;
    const recentFault = lastFaultAt > 0 && (now - lastFaultAt) < 90000;
    if (recentCount < cfg.pacingBurstThreshold && !recentFault) {
      return 0;
    }
    const excess = Math.max(0, recentCount - cfg.pacingBurstThreshold);
    const base = cfg.pacingBaseMs + excess * cfg.pacingStepMs + (recentFault ? 800 : 0);
    const jitterFactor = 0.8 + 0.4 * Math.max(0, Math.min(1, Number(rng()) || 0));
    return Math.min(cfg.pacingMaxMs, Math.max(0, Math.round(base * jitterFactor)));
  }

  function getPacingStats(now = Date.now()) {
    const cfg = getConfig();
    pruneWindow(now, cfg.pacingWindowMs);
    return {
      recentSubmits: submitTimestamps.length,
      burstThreshold: cfg.pacingBurstThreshold,
      recentFaultActive: lastFaultAt > 0 && (now - lastFaultAt) < 90000,
      lastFaultAt
    };
  }

  // Fast-fail thread quarantine check:
  // If 2+ faults happen consecutively or within a short window on a degraded Gemini thread, trigger early rollover.
  function shouldFastFailRollover(owner, opts = {}) {
    const cfg = getConfig();
    const threshold = Math.max(1, Number(opts.webFaultThreshold) || cfg.webFaults);
    const consecutive = Number(owner?.consecutiveWebFaults) || 0;
    const chatFaults = Number(owner?.chatWebFaults) || 0;
    const httpStatus = Number(opts.httpStatus) || 0;
    // Server 5xx or repeated web_error_bubble hits fast-fail at `threshold` (default 2)
    if (consecutive >= threshold || chatFaults >= threshold) return true;
    if (httpStatus >= 500 && (consecutive >= 2 || chatFaults >= 2)) return true;
    return false;
  }

  // Snapshot diff advisory: recommend diff_only=true when taking back-to-back snapshots of the same target
  const lastSnapshotTargets = new Map();
  function noteSnapshotTarget(targetKey, now = Date.now()) {
    if (!targetKey) return false;
    const prev = lastSnapshotTargets.get(targetKey) || 0;
    lastSnapshotTargets.set(targetKey, now);
    if (lastSnapshotTargets.size > 64) {
      const oldest = lastSnapshotTargets.keys().next().value;
      if (oldest) lastSnapshotTargets.delete(oldest);
    }
    return prev > 0 && (now - prev) < 120000;
  }

  function resetRuntimeState() {
    submitTimestamps.length = 0;
    lastFaultAt = 0;
    lastSnapshotTargets.clear();
  }

  const api = Object.freeze({
    STORAGE_KEY,
    PROFILES,
    getConfig,
    setConfig,
    resetConfig,
    getRolloverCaps: () => {
      const c = getConfig();
      return {
        lowRatioRounds: c.lowRatioRounds,
        midRatioRounds: c.midRatioRounds,
        baseRounds: c.baseRounds,
        cuaRounds: c.cuaRounds,
        absLowRounds: c.absLowRounds,
        absMidRounds: c.absMidRounds,
        absHighRounds: c.absHighRounds,
        webFaults: c.webFaults,
        uploadedImages: c.uploadedImages
      };
    },
    getDomPruneConfig: () => {
      const c = getConfig();
      return {
        enabled: c.domPruneEnabled,
        keepFragments: c.domKeepFragments
      };
    },
    recordSubmit,
    recordWebFault,
    computeSubmitDelayMs,
    getPacingStats,
    shouldFastFailRollover,
    noteSnapshotTarget,
    resetRuntimeState
  });

  globalThis.GeminiOfficeResilience = api;
})();
