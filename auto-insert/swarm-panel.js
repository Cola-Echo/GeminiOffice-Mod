// Wave 6D (Arbitration J / Red Line 4): Standalone Zero-innerHTML Web Gemini Swarm Monitor Drawer.
// Loaded in manifest.json BEFORE workspace-panel.js; 100% zero innerHTML/outerHTML/insertAdjacentHTML,
// zero polling when collapsed, zero background focus stealing (tab focus ONLY on explicit user click).
(() => {
  'use strict';
  if (globalThis.GeminiOfficeSwarmPanel) return;

  const REFRESH_INTERVAL_MS = 3000;
  const BACKOFF_TICK_MS = 1000;
  const BOARD_LIMIT = 30;
  const MAX_POST_PREVIEW_CHARS = 280;
  const EVENT_REFRESH_DEBOUNCE_MS = 220;

  const STATE_META = Object.freeze({
    working: Object.freeze({ label: '工作中', color: '#188038', darkColor: '#81c995' }),
    spawning: Object.freeze({ label: '启动中', color: '#188038', darkColor: '#81c995' }),
    waiting: Object.freeze({ label: '等待中', color: '#1a73e8', darkColor: '#8ab4f8' }),
    blocked: Object.freeze({ label: '受阻', color: '#d93025', darkColor: '#f28b82' }),
    stopped: Object.freeze({ label: '已停机', color: '#d97706', darkColor: '#fdd663' }),
    killed: Object.freeze({ label: '已结束', color: '#70757a', darkColor: '#9aa0a6' }),
    done: Object.freeze({ label: '已完成', color: '#188038', darkColor: '#81c995' })
  });

  const KIND_LABELS = Object.freeze({
    brief: '简报',
    claim: '认领',
    question: '提问',
    result: '结果',
    done: '完成',
    blocker: '受阻',
    blocked: '受阻',
    directive: '指令',
    stall: '停滞',
    system: '系统'
  });

  const ROLE_LABELS = Object.freeze({
    coordinator: '主控',
    worker: '工作节点',
    verifier: '验证节点',
    investigator: '探查节点'
  });

  const PANEL_CSS = [
    '.go-swarm-drawer{box-sizing:border-box;font:12px/1.45 var(--go-font,system-ui,sans-serif);color:var(--go-ink,#1f1f1f);pointer-events:auto;position:relative;}',
    '.go-swarm-drawer[hidden],.go-swarm-drawer [hidden]{display:none !important;}',
    '.go-swarm-toggle-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;min-height:30px;padding:4px 11px;border:1px solid var(--go-edge,#dde3ea);border-radius:999px;background:var(--go-surface,#f0f4f9);color:var(--go-ink,#1f1f1f);font:500 12px/1.3 var(--go-font,system-ui,sans-serif);cursor:pointer;box-shadow:var(--go-shadow-sm,0 2px 8px rgba(0,0,0,.08));max-width:260px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
    '.go-swarm-toggle-btn:hover{background:var(--go-surface-high,#e3e8ef);}',
    '.go-swarm-toggle-btn[data-alert="blocked"]{border-color:#d93025;color:#b3261e;}',
    '.go-swarm-toggle-btn[data-alert="stall"]{border-color:#d97706;color:#b06000;}',
    '.go-swarm-body{box-sizing:border-box;position:fixed;right:18px;top:calc(var(--go-top,65px) + 40px);width:min(440px,calc(100vw - 24px));max-height:min(76dvh,620px,calc(100dvh - var(--go-top,65px) - 108px));display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--go-edge,#dde3ea);border-radius:14px;background:var(--go-bg,#ffffff);color:var(--go-ink,#1f1f1f);box-shadow:var(--go-shadow,0 6px 24px rgba(0,0,0,.14));overflow:hidden;}',
    '.go-swarm-header{display:flex;flex-direction:column;gap:6px;padding-bottom:8px;border-bottom:1px solid var(--go-line,#e8ecf1);}',
    '.go-swarm-title-row:active{cursor:grabbing;}',
    '.go-swarm-title-row{cursor:grab;touch-action:none;user-select:none;display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;}',
    '.go-swarm-title-group{display:flex;align-items:center;gap:6px;min-width:0;flex:1;flex-wrap:wrap;}',
    '.go-swarm-title{margin:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px;}',
    '.go-swarm-id{font:11px/1.2 ui-monospace,Consolas,monospace;color:var(--go-muted,#444746);background:var(--go-surface,#f0f4f9);padding:2px 6px;border-radius:6px;}',
    '.go-swarm-status-badge{font-size:11px;font-weight:600;padding:2px 7px;border-radius:999px;background:var(--go-accent-soft,#e8f0fe);color:var(--go-on-accent-soft,#1967d2);}',
    '.go-swarm-status-badge[data-status="stalled"]{background:var(--go-warn-soft,#fef7e0);color:var(--go-warn,#b06000);}',
    '.go-swarm-status-badge[data-status="blocked"]{background:var(--go-danger-soft,#fce8e6);color:var(--go-danger,#b3261e);}',
    '.go-swarm-status-badge[data-status="killed"]{background:var(--go-surface,#f0f4f9);color:var(--go-muted,#5f6368);}',
    '.go-swarm-status-badge[data-status="completed"]{background:#e6f4ea;color:#137333;}',
    '.go-swarm-header-actions{display:flex;align-items:center;gap:4px;flex-shrink:0;}',
    '.go-swarm-btn{appearance:none;border:1px solid var(--go-edge,#dde3ea);border-radius:8px;background:var(--go-surface,#f0f4f9);color:var(--go-ink,#1f1f1f);padding:3px 8px;font:500 11px/1.3 var(--go-font,system-ui,sans-serif);cursor:pointer;white-space:nowrap;}',
    '.go-swarm-btn:hover:not(:disabled){background:var(--go-surface-high,#e3e8ef);}',
    '.go-swarm-btn:disabled{opacity:.48;cursor:default;}',
    '.go-swarm-btn-primary{background:light-dark(#1a5fcb,#a8c7fa);border-color:transparent;color:light-dark(#fff,#062e6f);}',
    '.go-swarm-btn-primary:hover:not(:disabled){background:light-dark(#185abc,#c3d8ff);}',
    '.go-swarm-btn-danger{background:var(--go-danger-soft,#fce8e6);border-color:rgba(217,48,37,.3);color:var(--go-danger,#b3261e);}',
    '.go-swarm-btn-danger:hover:not(:disabled){background:var(--go-danger-soft-hover,#f9d5d1);}',
    '.go-swarm-stats-row,.go-swarm-gov-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;}',
    '.go-swarm-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;background:var(--go-surface,#f0f4f9);color:var(--go-muted,#444746);}',
    '.go-swarm-chip[data-tone="ok"]{background:#e6f4ea;color:#137333;}',
    '.go-swarm-chip[data-tone="info"]{background:var(--go-accent-soft,#e8f0fe);color:var(--go-on-accent-soft,#1967d2);}',
    '.go-swarm-chip[data-tone="warn"]{background:var(--go-warn-soft,#fef7e0);color:var(--go-warn,#b06000);}',
    '.go-swarm-chip[data-tone="danger"]{background:var(--go-danger-soft,#fce8e6);color:var(--go-danger,#b3261e);font-weight:600;}',
    '.go-swarm-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex-shrink:0;background:#70757a;}',
    '.go-swarm-dot[data-state="working"],.go-swarm-dot[data-state="spawning"],.go-swarm-dot[data-state="done"]{background:#188038;}',
    '.go-swarm-dot[data-state="waiting"]{background:#1a73e8;}',
    '.go-swarm-dot[data-state="blocked"]{background:#d93025;}',
    '.go-swarm-dot[data-state="stopped"]{background:#d97706;}',
    '.go-swarm-dot[data-state="killed"]{background:#70757a;}',
    '.go-swarm-scroll{display:flex;flex-direction:column;gap:8px;overflow:auto;flex:1;min-height:0;padding-right:2px;}',
    '.go-swarm-section-title{margin:0 0 4px;font-size:11px;font-weight:600;color:var(--go-muted,#444746);display:flex;align-items:center;justify-content:space-between;}',
    '.go-swarm-member-list,.go-swarm-board-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:5px;}',
    '.go-swarm-member{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border:1px solid var(--go-line,#e8ecf1);border-radius:10px;background:var(--go-surface-low,#f8fafd);}',
    '.go-swarm-member[data-state="blocked"]{border-color:rgba(217,48,37,.45);background:var(--go-danger-soft,#fce8e6);}',
    '.go-swarm-member[data-state="stopped"]{border-color:rgba(217,119,6,.38);}',
    '.go-swarm-member-top{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;}',
    '.go-swarm-member-ident{display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap;}',
    '.go-swarm-member-name{font-weight:600;font-size:12px;}',
    '.go-swarm-member-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--go-muted,#444746);}',
    '.go-swarm-isolation{font:11px/1.25 ui-monospace,Consolas,monospace;padding:1px 5px;border-radius:5px;background:var(--go-surface,#f0f4f9);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.go-swarm-member-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;}',
    '.go-swarm-board-list{max-height:190px;overflow:auto;padding-right:2px;}',
    '.go-swarm-post{padding:5px 7px;border:1px solid var(--go-line,#e8ecf1);border-radius:8px;background:var(--go-surface-low,#f8fafd);display:flex;flex-direction:column;gap:3px;}',
    '.go-swarm-post[data-kind="stall"],.go-swarm-post[data-kind="blocker"],.go-swarm-post[data-kind="blocked"]{border-color:rgba(217,119,6,.45);}',
    '.go-swarm-post-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11px;}',
    '.go-swarm-post-seq{font:600 11px/1.2 ui-monospace,Consolas,monospace;color:var(--go-accent-text,#1a73e8);}',
    '.go-swarm-post-from{font-weight:600;}',
    '.go-swarm-post-mentions{color:var(--go-accent-text,#1a73e8);font-weight:500;}',
    '.go-swarm-post-kind{font-size:10px;padding:1px 5px;border-radius:999px;background:var(--go-surface,#f0f4f9);color:var(--go-muted,#444746);}',
    '.go-swarm-post-text{margin:0;font-size:11.5px;line-height:1.4;white-space:pre-wrap;word-break:break-word;}',
    '.go-swarm-post-spill{align-self:flex-start;appearance:none;border:1px dashed var(--go-edge,#c7cdd6);border-radius:6px;background:transparent;color:var(--go-accent-text,#1a73e8);font:10.5px/1.2 ui-monospace,Consolas,monospace;padding:1px 6px;cursor:pointer;}',
    '.go-swarm-compose{display:flex;gap:5px;align-items:center;padding-top:6px;border-top:1px solid var(--go-line,#e8ecf1);}',
    '.go-swarm-select{box-sizing:border-box;border:1px solid var(--go-edge,#dde3ea);border-radius:8px;background:var(--go-surface,#f0f4f9);color:var(--go-ink,#1f1f1f);padding:4px 6px;font:11.5px/1.3 var(--go-font,system-ui,sans-serif);max-width:118px;}',
    '.go-swarm-input{box-sizing:border-box;flex:1;min-width:0;border:1px solid var(--go-edge,#dde3ea);border-radius:8px;background:var(--go-bg,#ffffff);color:var(--go-ink,#1f1f1f);padding:4px 8px;font:12px/1.35 var(--go-font,system-ui,sans-serif);}',
    '.go-swarm-compose>*{min-height:32px;font-size:12px;}',
    '.go-swarm-compose>:focus-visible{outline:2px solid light-dark(#1a5fcb,#a8c7fa);outline-offset:1px;}',
    '@media(max-width:420px){.go-swarm-compose{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;}.go-swarm-compose .go-swarm-input{width:100%;}.go-swarm-compose .go-swarm-select{grid-column:1/-1;max-width:100%;min-width:0;}}',
    '@media(pointer:coarse){.go-swarm-compose>*{min-height:44px;}}',
    '.go-swarm-feedback{margin:0;font-size:11px;color:var(--go-muted,#444746);min-height:15px;}',
    '.go-swarm-empty{margin:4px 0;font-size:11.5px;color:var(--go-muted,#5f6368);}'
  ].join('\n');

  function el(doc, tag, text, cls) {
    const node = doc.createElement(tag);
    if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
    if (cls) node.className = cls;
    return node;
  }

  function formatTokens(n) {
    const num = Number(n) || 0;
    if (num >= 1000000) return (num / 1000000).toFixed(2) + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
    return String(Math.max(0, Math.round(num)));
  }

  function formatTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
      const d = new Date(n);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return hh + ':' + mm + ':' + ss;
    } catch {
      return '';
    }
  }

  function normalizeState(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'working' || s === 'running' || s === 'active') return 'working';
    if (s === 'spawning' || s === 'starting') return 'spawning';
    if (s === 'waiting' || s === 'idle' || s === 'sleeping') return 'waiting';
    if (s === 'blocked' || s === 'needs_user_login' || s === 'input_required') return 'blocked';
    if (s === 'stopped' || s === 'paused') return 'stopped';
    if (s === 'killed' || s === 'terminated') return 'killed';
    if (s === 'done' || s === 'completed') return 'done';
    return 'waiting';
  }

  function normalizeMember(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name || raw.worker_name || '').trim();
    if (!name) return null;
    const role = String(raw.role || (name === 'coordinator' ? 'coordinator' : 'worker')).trim().toLowerCase();
    const state = normalizeState(raw.state);
    const workspaceMode = String(raw.workspace_mode || raw.workspace || (role === 'coordinator' ? 'coordinator' : 'inherit')).trim().toLowerCase();
    const ownedPaths = Array.isArray(raw.owned_paths)
      ? raw.owned_paths.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim())
      : [];
    const branch = typeof raw.branch === 'string' ? raw.branch.trim() : '';
    const worktreePath = typeof raw.worktree_path === 'string' ? raw.worktree_path.trim() : '';
    const tabId = Number.isInteger(raw.tab_id) ? raw.tab_id : (Number.isInteger(raw.tabId) ? raw.tabId : null);
    const chatRoute = typeof (raw.chat_route || raw.route) === 'string' ? String(raw.chat_route || raw.route).trim() : '';
    const runId = typeof raw.run_id === 'string' ? raw.run_id.trim() : '';
    const tokens = Number(raw.tokens ?? raw.total_tokens ?? raw.context_tokens ?? raw.token_count ?? 0) || 0;
    const rounds = Number(raw.rounds ?? raw.round ?? raw.turn_count ?? 0) || 0;
    const stopReason = String(raw.stop_reason || raw.blocked_reason || raw.reason || '').trim();
    return {
      name,
      worker_name: name,
      role,
      state,
      done: raw.done === true || state === 'done',
      workspace_mode: workspaceMode,
      branch,
      worktree_path: worktreePath,
      owned_paths: ownedPaths,
      tab_id: tabId,
      chat_route: chatRoute,
      run_id: runId,
      tokens,
      rounds,
      last_fault:String(raw.last_fault||''),
      fault_count:Number(raw.fault_count)||0,
      heartbeat_age_s:Number.isFinite(raw.heartbeat_age_s) ? raw.heartbeat_age_s : null,
      stop_reason: stopReason,
      last_heartbeat_at: Number(raw.last_heartbeat_at) || 0
    };
  }

  function normalizePost(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const seq = Number(raw.seq);
    if (!Number.isFinite(seq) || seq <= 0) return null;
    const from = String(raw.from || raw.author || 'system').replace(/^@+/, '').trim() || 'system';
    const mentions = Array.isArray(raw.mentions)
      ? raw.mentions.map(m => String(m || '').replace(/^@+/, '').trim()).filter(Boolean)
      : [];
    const kind = String(raw.kind || 'result').trim().toLowerCase();
    const text = String(raw.text ?? raw.summary ?? '').trim();
    const spillId = typeof raw.spill_id === 'string' ? raw.spill_id.trim() : '';
    const ts = Number(raw.ts) || 0;
    return { seq: Math.floor(seq), from, mentions, kind, text, spill_id: spillId, ts };
  }

  function computeCounts(members, explicitCounts) {
    const counts = { total: 0, done: 0, working: 0, waiting: 0, blocked: 0, stopped: 0, killed: 0 };
    if (Array.isArray(members) && members.length > 0) {
      for (const m of members) {
        if (!m) continue;
        if (m.state === 'killed') {
          counts.killed++;
          continue;
        }
        if (m.role !== 'coordinator') counts.total++;
        if (m.done || m.state === 'done') counts.done++;
        if (m.state === 'working' || m.state === 'spawning') counts.working++;
        else if (m.state === 'blocked') counts.blocked++;
        else if (m.state === 'stopped') counts.stopped++;
        else counts.waiting++;
      }
      return counts;
    }
    if (explicitCounts && typeof explicitCounts === 'object') {
      return {
        total: Number(explicitCounts.total) || 0,
        done: Number(explicitCounts.done ?? explicitCounts.completed) || 0,
        working: (Number(explicitCounts.working) || 0) + (Number(explicitCounts.spawning) || 0),
        waiting: Number(explicitCounts.waiting) || 0,
        blocked: Number(explicitCounts.blocked) || 0,
        stopped: Number(explicitCounts.stopped) || 0,
        killed: Number(explicitCounts.killed) || 0
      };
    }
    return counts;
  }

  function normalizeGovernor(raw) {
    const g = raw && typeof raw === 'object' ? raw : {};
    const maxConcurrency = Number(g.maxConcurrency ?? g.current_max_concurrency ?? g.max_concurrency ?? 4) || 4;
    const baseMaxConcurrency = Number(g.baseMaxConcurrency ?? g.base_max_concurrency ?? maxConcurrency) || maxConcurrency;
    const activeStreams = Math.max(0, Number(g.active ?? g.activeCount ?? 0) || 0);
    const activeCount = Math.max(0, Number(g.submit_slots ?? activeStreams) || 0);
    const queuedCount = Math.max(0, Number(g.queuedCount ?? g.queued ?? 0) || 0);
    const backoffUntilMs = Math.max(0, Number(g.backoffUntilMs ?? g.backoff_until ?? 0) || 0);
    const backoffLevel = Math.max(0, Number(g.backoffLevel ?? g.backoff_level ?? 0) || 0);
    const inFlightSlots = Array.isArray(g.inFlightSlots)
      ? g.inFlightSlots
      : (Array.isArray(g.in_flight_slots) ? g.in_flight_slots : []);
    return {
      maxConcurrency,
      baseMaxConcurrency,
      activeCount,
      activeStreams,
      queuedCount,
      backoffUntilMs,
      backoffLevel,
      inFlightSlots
    };
  }

  function normalizeOverview(rawRes, selectedSwarmId) {
    const res = rawRes && typeof rawRes === 'object' ? rawRes : {};
    const swarms = Array.isArray(res.swarms) ? res.swarms.filter(s => s && typeof s === 'object') : [];
    let src = res;
    if (!res.swarm_id && (res.swarm || res.active_swarm || res.overview)) {
      src = res.swarm || res.active_swarm || res.overview || res;
    }
    if (!src.swarm_id && swarms.length > 0) {
      src = (selectedSwarmId && swarms.find(s => s.swarm_id === selectedSwarmId))
        || swarms.find(s => s.status === 'active')
        || swarms[0];
    }
    const swarmId = String(src.swarm_id || src.id || '').trim();
    const rawMembers = Array.isArray(src.members)
      ? src.members
      : (src.members && typeof src.members === 'object' ? Object.values(src.members) : []);
    const members = rawMembers.map(normalizeMember).filter(Boolean);
    members.sort((a, b) => {
      if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
      if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
      return a.name.localeCompare(b.name);
    });
    const rawPosts = Array.isArray(src.posts)
      ? src.posts
      : (Array.isArray(src.board) ? src.board : (Array.isArray(res.posts) ? res.posts : []));
    const postMap = new Map();
    for (const p of rawPosts) {
      const np = normalizePost(p);
      if (np) postMap.set(np.seq, np);
    }
    const posts = [...postMap.values()].sort((a, b) => a.seq - b.seq).slice(-BOARD_LIMIT);
    const counts = computeCounts(members, src.counts || src.members_summary || res.counts || res.members_summary);
    const stallRaw = (src.stall && typeof src.stall === 'object') ? src.stall : ((res.stall && typeof res.stall === 'object') ? res.stall : {});
    const stall = {
      stalled: stallRaw.stalled === true,
      idle_ms: Math.max(0, Number(stallRaw.idle_ms) || 0),
      last_activity_at: Number(stallRaw.last_activity_at) || 0,
      last_stall_seq: Number(stallRaw.last_stall_seq) || 0
    };
    const status = String(src.status || (swarmId ? 'active' : 'idle')).trim().toLowerCase();
    const hasActiveSwarm = typeof res.has_active_swarm === 'boolean'
      ? res.has_active_swarm
      : Boolean(swarmId && status !== 'killed' && status !== 'idle');
    const headSeq = Math.max(
      Number(src.head_seq ?? src.latest_seq ?? res.head_seq ?? 0) || 0,
      posts.length ? posts[posts.length - 1].seq : 0
    );
    const governor = normalizeGovernor(res.governor || res.submit_governor || src.governor);
    return {
      ok: res.ok !== false,
      error: res.ok === false ? String(res.error || '') : '',
      hasActiveSwarm,
      swarmId,
      title: String(src.title || (swarmId ? ('蜂群 ' + swarmId) : 'Swarm 蜂群监控')),
      status,
      headSeq,
      members,
      posts,
      counts,
      stall,
      governor,
      swarms: swarms.map(s => ({
        swarm_id: String(s.swarm_id || s.id || ''),
        title: String(s.title || s.swarm_id || ''),
        status: String(s.status || 'active')
      })).filter(s => s.swarm_id)
    };
  }

  function normalizeBridge(rawBridge) {
    const b = rawBridge && typeof rawBridge === 'object' ? rawBridge : {};
    const sendRuntime = msg => {
      if (typeof b.sendMessage === 'function') return Promise.resolve(b.sendMessage(msg));
      if (typeof globalThis.chrome?.runtime?.sendMessage === 'function') {
        return Promise.resolve(globalThis.chrome.runtime.sendMessage(msg));
      }
      return Promise.resolve({ ok: false, error: 'runtime_unavailable' });
    };
    const sendSwarm = payload => {
      if (typeof b.sendSwarm === 'function') return Promise.resolve(b.sendSwarm(payload));
      return sendRuntime({ type: 'gemini-office:swarm', ...payload });
    };
    return {
      getOverview: opts => typeof b.getOverview === 'function'
        ? Promise.resolve(b.getOverview(opts || {}))
        : sendSwarm({ op: 'swarm_get_overview', ...(opts || {}) }),
      userPost: opts => typeof b.userPost === 'function'
        ? Promise.resolve(b.userPost(opts || {}))
        : sendSwarm({ op: 'swarm_user_post', from: 'user', kind: 'directive', ...(opts || {}) }),
      softStopMember: opts => typeof b.softStopMember === 'function'
        ? Promise.resolve(b.softStopMember(opts || {}))
        : sendSwarm({ op: 'swarm_soft_stop_member', ...(opts || {}) }),
      respawnMember: opts => typeof b.respawnMember === 'function'
        ? Promise.resolve(b.respawnMember(opts || {}))
        : sendSwarm({ op: 'swarm_respawn_member', ...(opts || {}) }),
      recoverMember: opts => typeof b.recoverMember === 'function' ? Promise.resolve(b.recoverMember(opts))
        : sendSwarm({op:'swarm_recover_member',...opts}),
      kill: opts => typeof b.kill === 'function'
        ? Promise.resolve(b.kill(opts || {}))
        : sendSwarm({ op: 'swarm_kill', ...(opts || {}) }),
      focusMemberTab: opts => typeof b.focusMemberTab === 'function'
        ? Promise.resolve(b.focusMemberTab(opts || {}))
        : sendSwarm({ op: 'swarm_focus_member_tab', ...(opts || {}) }),
      subscribePanel: opts => typeof b.subscribePanel === 'function'
        ? Promise.resolve(b.subscribePanel(opts || {}))
        : sendSwarm({ op: 'swarm_panel_subscribe', ...(opts || {}) }),
      unsubscribePanel: () => typeof b.unsubscribePanel === 'function'
        ? Promise.resolve(b.unsubscribePanel())
        : sendSwarm({ op: 'swarm_panel_unsubscribe' }),
      now: typeof b.now === 'function' ? b.now : (() => Date.now()),
      setInterval: typeof b.setInterval === 'function' ? b.setInterval : ((fn, ms) => setInterval(fn, ms)),
      clearInterval: typeof b.clearInterval === 'function' ? b.clearInterval : (id => clearInterval(id)),
      setTimeout: typeof b.setTimeout === 'function' ? b.setTimeout : ((fn, ms) => setTimeout(fn, ms)),
      clearTimeout: typeof b.clearTimeout === 'function' ? b.clearTimeout : (id => clearTimeout(id)),
      pollIntervalMs: Number.isFinite(Number(b.pollIntervalMs)) && Number(b.pollIntervalMs) > 0
        ? Math.floor(Number(b.pollIntervalMs))
        : REFRESH_INTERVAL_MS,
      backoffTickMs: Number.isFinite(Number(b.backoffTickMs)) && Number(b.backoffTickMs) > 0
        ? Math.floor(Number(b.backoffTickMs))
        : BACKOFF_TICK_MS,
      onActiveChange: typeof b.onActiveChange === 'function' ? b.onActiveChange : null,
      alwaysShowToggle: b.alwaysShowToggle === true
    };
  }

  function create() {
    let hostEl = null;
    let bridge = normalizeBridge(null);
    let doc = null;
    let destroyed = false;
    let expanded = false;
    let selectedSwarmId = '';
    let inFlightRefresh = null;
    let overviewVerified = false;
    let composeSwarmId = '';
    let sending = false;
    let pollTimer = null;
    let backoffTickTimer = null;
    let debounceRefreshTimer = null;
    let feedbackTimer = null;

    let state = normalizeOverview({ ok: true, has_active_swarm: false, status: 'idle', members: [], posts: [] }, '');
    let feedbackText = '';
    let lastActiveNotified = null;

    // DOM refs (built once on mount, updated in place so compose input/selection never lose state)
    let rootEl = null;
    let styleEl = null;
    let toggleBtn = null;
    let toggleDot = null;
    let toggleText = null;
    let toggleCaret = null;
    let bodyEl = null;
    let setVisible;
    let titleEl = null;
    let idEl = null;
    let swarmSelect = null;
    let statusBadge = null;
    let refreshBtn = null;
    let killAllBtn = null;
    let closeBtn = null;
    let statsRow = null;
    let govRow = null;
    let govChip = null;
    let backoffChip = null;
    let stallChip = null;
    let membersHeadingCount = null;
    let membersList = null;
    let boardHeading = null;
    let boardList = null;
    let targetSelect = null;
    let composeInput = null;
    let composeSendBtn = null;
    let feedbackEl = null;

    function clearPollTimer() {
      if (pollTimer !== null) {
        bridge.clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function clearBackoffTimer() {
      if (backoffTickTimer !== null) {
        bridge.clearInterval(backoffTickTimer);
        backoffTickTimer = null;
      }
    }

    function clearDebounceRefresh() {
      if (debounceRefreshTimer !== null) {
        bridge.clearTimeout(debounceRefreshTimer);
        debounceRefreshTimer = null;
      }
    }

    function clearFeedbackTimer() {
      if (feedbackTimer !== null) {
        bridge.clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
    }

    function setFeedback(msg, ttlMs = 4500) {
      feedbackText = String(msg || '');
      clearFeedbackTimer();
      if (feedbackEl) feedbackEl.textContent = feedbackText;
      if (feedbackText && ttlMs > 0) {
        const snap = feedbackText;
        feedbackTimer = bridge.setTimeout(() => {
          feedbackTimer = null;
          if (feedbackText === snap) {
            feedbackText = '';
            if (feedbackEl) feedbackEl.textContent = '';
          }
        }, ttlMs);
        feedbackTimer?.unref?.();
      }
    }

    function notifyActiveVisibility() {
      const active = Boolean(state.hasActiveSwarm && state.swarmId && state.status !== 'killed');
      if (rootEl) {
        rootEl.dataset.active = active ? '1' : '0';
        rootEl.dataset.expanded = expanded ? '1' : '0';
        rootEl.hidden = !active && !expanded && !bridge.alwaysShowToggle;
      }
      if (lastActiveNotified !== active) {
        lastActiveNotified = active;
        try { bridge.onActiveChange?.(active, state); } catch {}
      }
    }

    function syncBackoffDisplayAndTimer() {
      const gov = state.governor || normalizeGovernor(null);
      const remMs = Math.max(0, (Number(gov.backoffUntilMs) || 0) - bridge.now());
      const remSec = Math.ceil(remMs / 1000);
      if (govChip) {
        const qSuffix = gov.queuedCount > 0 ? (' · 排队 ' + gov.queuedCount) : '';
        govChip.textContent = '活跃 ' + gov.activeStreams + '/5 · 错峰提交 ' + gov.activeCount + '/' + gov.maxConcurrency + qSuffix;
        govChip.dataset.tone = remSec > 0 ? 'warn' : (gov.activeCount >= gov.maxConcurrency ? 'info' : '');
        if (gov.inFlightSlots.length > 0) {
          const names = gov.inFlightSlots.map(s => s.worker_name || s.workerName || ('tab:' + s.tab_id)).join(', ');
          govChip.title = '在飞提交槽：' + names;
        } else {
          govChip.title = '全局 429 错峰令牌桶状态';
        }
      }
      if (backoffChip) {
        if (remSec > 0) {
          backoffChip.hidden = false;
          backoffChip.textContent = '429 退避 ' + remSec + 's';
          backoffChip.dataset.backoffSec = String(remSec);
        } else {
          backoffChip.hidden = true;
          backoffChip.textContent = '';
          backoffChip.dataset.backoffSec = '0';
        }
      }
      // Run 1s countdown ticker ONLY when expanded AND actively backing off (0 timers when collapsed or idle!)
      if (expanded && !destroyed && remSec > 0) {
        if (backoffTickTimer === null) {
          backoffTickTimer = bridge.setInterval(() => {
            if (!expanded || destroyed) {
              clearBackoffTimer();
              return;
            }
            syncBackoffDisplayAndTimer();
          }, bridge.backoffTickMs);
          backoffTickTimer?.unref?.();
        }
      } else {
        clearBackoffTimer();
      }
    }

    function syncPollTimer() {
      if (expanded && !destroyed) {
        if (pollTimer === null) {
          pollTimer = bridge.setInterval(() => {
            if (!expanded || destroyed) {
              clearPollTimer();
              return;
            }
            void refresh({ silent: true }).catch(() => {});
          }, bridge.pollIntervalMs);
          pollTimer?.unref?.();
        }
      } else {
        clearPollTimer();
        clearBackoffTimer();
        clearDebounceRefresh();
      }
    }

    function renderTogglePill() {
      if (!toggleBtn || !toggleDot || !toggleText || !toggleCaret) return;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleCaret.textContent = expanded ? '▾' : '▸';
      const c = state.counts;
      if (!state.swarmId || state.status === 'idle') {
        toggleDot.dataset.state = 'killed';
        toggleText.textContent = '蜂群监控';
        delete toggleBtn.dataset.alert;
        return;
      }
      if (c.blocked > 0) {
        toggleDot.dataset.state = 'blocked';
        toggleBtn.dataset.alert = 'blocked';
        toggleText.textContent = '蜂群 · 受阻 ' + c.blocked + ' · 活跃 ' + c.working;
      } else if (state.stall?.stalled) {
        toggleDot.dataset.state = 'stopped';
        toggleBtn.dataset.alert = 'stall';
        toggleText.textContent = '蜂群 · 停滞告警 [stall]';
      } else if (state.status === 'completed') {
        toggleDot.dataset.state = 'done';
        delete toggleBtn.dataset.alert;
        toggleText.textContent = '蜂群 · 已完成 ' + c.done + '/' + Math.max(c.total, c.done);
      } else if (state.status === 'killed') {
        toggleDot.dataset.state = 'killed';
        delete toggleBtn.dataset.alert;
        toggleText.textContent = '蜂群 · 已终止';
      } else {
        toggleDot.dataset.state = c.working > 0 ? 'working' : 'waiting';
        delete toggleBtn.dataset.alert;
        toggleText.textContent = '蜂群 · ' + c.working + ' 活跃 / ' + c.waiting + ' 等待';
      }
    }

    function renderHeader() {
      if (!titleEl || !idEl || !statusBadge || !statsRow) return;
      titleEl.textContent = state.title || 'Swarm 蜂群监控';
      titleEl.title = state.title || '';
      idEl.textContent = state.swarmId || '未连接';
      idEl.hidden = !state.swarmId;

      if (swarmSelect) {
        const list = state.swarms || [];
        if (list.length > 1) {
          swarmSelect.hidden = false;
          const prevVal = selectedSwarmId || state.swarmId;
          swarmSelect.replaceChildren();
          for (const sw of list) {
            const opt = el(doc, 'option', sw.title + ' (' + sw.swarm_id + ')');
            opt.value = sw.swarm_id;
            swarmSelect.append(opt);
          }
          if (list.some(s => s.swarm_id === prevVal)) swarmSelect.value = prevVal;
        } else {
          swarmSelect.hidden = true;
        }
      }

      const c = state.counts;
      let statusKey = state.status || 'idle';
      let statusText = '空闲';
      if (state.status === 'killed') {
        statusKey = 'killed';
        statusText = '已终止';
      } else if (state.status === 'completed') {
        statusKey = 'completed';
        statusText = '已完成';
      } else if (c.blocked > 0) {
        statusKey = 'blocked';
        statusText = '存在受阻';
      } else if (state.stall?.stalled) {
        statusKey = 'stalled';
        statusText = '停滞 [stall]';
      } else if (state.swarmId) {
        statusKey = 'active';
        statusText = '运行中';
      }
      statusBadge.textContent = statusText;
      statusBadge.dataset.status = statusKey;

      if (killAllBtn) {
        killAllBtn.disabled = !state.swarmId || state.status === 'killed';
      }

      statsRow.replaceChildren();
      const buckets = [
        ['working', '活跃', c.working, c.working > 0 ? 'ok' : ''],
        ['waiting', '等待', c.waiting, c.waiting > 0 ? 'info' : ''],
        ['blocked', '受阻', c.blocked, c.blocked > 0 ? 'danger' : ''],
        ['stopped', '停机', c.stopped, c.stopped > 0 ? 'warn' : '']
      ];
      if (c.killed > 0) buckets.push(['killed', '结束', c.killed, '']);
      for (const [key, label, val, tone] of buckets) {
        const chip = el(doc, 'span', '', 'go-swarm-chip');
        chip.dataset.goSwarmCount = key;
        if (tone) chip.dataset.tone = tone;
        const dot = el(doc, 'span', '', 'go-swarm-dot');
        dot.dataset.state = key;
        const txt = el(doc, 'span', label + ' ' + val);
        chip.append(dot, txt);
        statsRow.append(chip);
      }

      if (stallChip) {
        if (state.stall?.stalled) {
          stallChip.hidden = false;
          const idleSec = Math.round((Number(state.stall.idle_ms) || 0) / 1000);
          stallChip.textContent = idleSec > 0 ? ('停滞告警 · 空闲 ' + idleSec + 's') : '停滞告警 [stall]';
        } else {
          stallChip.hidden = true;
          stallChip.textContent = '';
        }
      }
      syncBackoffDisplayAndTimer();
    }

    function formatIsolationText(member) {
      const mode = member.workspace_mode || 'inherit';
      if (mode === 'coordinator') return { text: 'coordinator (主控)', title: '主控协调窗口' };
      if (mode === 'worktree') {
        const detail = member.branch || member.worktree_path || 'isolated';
        const title = [member.branch ? ('分支: ' + member.branch) : '', member.worktree_path ? ('路径: ' + member.worktree_path) : ''].filter(Boolean).join(' | ');
        return { text: 'worktree · ' + detail, title: title || 'worktree 隔离' };
      }
      if (mode === 'lease') {
        const joined = member.owned_paths?.length ? member.owned_paths.join(', ') : '未声明路径';
        return { text: 'lease · ' + joined, title: '租约路径: ' + joined };
      }
      return { text: 'inherit (只读)', title: '共享只读工作区' };
    }

    function wireAsyncButton(btn, fn) {
      btn.onclick = async e => {
        e.preventDefault();
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          await fn(e);
        } catch (err) {
          setFeedback(String(err?.message || err || '操作失败'));
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
      };
    }

    function renderMembers() {
      if (!membersList) return;
      if (membersHeadingCount) membersHeadingCount.textContent = String(state.members.length);
      membersList.replaceChildren();
      if (!state.members.length) {
        membersList.append(el(doc, 'li', '当前没有蜂群成员。', 'go-swarm-empty'));
        return;
      }
      for (const m of state.members) {
        const li = el(doc, 'li', '', 'go-swarm-member');
        li.dataset.goSwarmMember = m.name;
        li.dataset.state = m.state;

        const top = el(doc, 'div', '', 'go-swarm-member-top');
        const ident = el(doc, 'div', '', 'go-swarm-member-ident');
        const dot = el(doc, 'span', '', 'go-swarm-dot');
        dot.dataset.goSwarmDot = m.state;
        dot.dataset.state = m.state;
        const stInfo = STATE_META[m.state] || STATE_META.waiting;
        dot.title = stInfo.label;

        const nameSpan = el(doc, 'span', '@' + m.name, 'go-swarm-member-name');
        const roleBadge = el(doc, 'span', ROLE_LABELS[m.role] || m.role, 'go-swarm-post-kind');
        const stateLabel = el(doc, 'span', stInfo.label, 'go-swarm-post-kind');
        stateLabel.dataset.goSwarmMemberState = m.state;
        ident.append(dot, nameSpan, roleBadge, stateLabel);

        const metrics = el(doc, 'span', formatTokens(m.tokens) + ' tok · ' + m.rounds + ' 轮', 'go-swarm-member-meta');
        metrics.dataset.goSwarmMetrics = '1';
        top.append(ident, metrics);

        const metaRow = el(doc, 'div', '', 'go-swarm-member-meta');
        const iso = formatIsolationText(m);
        const isoEl = el(doc, 'span', iso.text, 'go-swarm-isolation');
        isoEl.dataset.goSwarmIsolation = m.workspace_mode;
        isoEl.title = iso.title;
        metaRow.append(isoEl);
        if(m.last_heartbeat_at || m.heartbeat_age_s !== null){
          const age=m.last_heartbeat_at ? Math.max(0,Math.floor((bridge.now()-m.last_heartbeat_at)/1000)) : m.heartbeat_age_s;
          metaRow.append(el(doc,'span','心跳 '+age+' 秒前','go-swarm-chip'));
        }
        metaRow.append(el(doc,'span','故障 '+m.fault_count+(m.last_fault?' · '+m.last_fault:''),'go-swarm-chip'));
        const slots=(state.governor?.inFlightSlots||[]).filter(s=>s.swarm_id===state.swarmId&&s.worker_name===m.name);
        for(const slot of slots)metaRow.append(el(doc,'span','提交槽位 '+slot.slot_id,'go-swarm-chip'));
        if (m.stop_reason) {
          const reasonEl = el(doc, 'span', '原因: ' + m.stop_reason, 'go-swarm-chip');
          reasonEl.dataset.tone = m.state === 'blocked' ? 'danger' : 'warn';
          metaRow.append(reasonEl);
        }

        const actRow = el(doc, 'div', '', 'go-swarm-member-actions');
        const isKilled = m.state === 'killed';
        const isCoord = m.role === 'coordinator' || m.name === 'coordinator';
        const isStopped = m.state === 'stopped';

        const focusBtn = el(doc, 'button', '跳转', 'go-swarm-btn');
        focusBtn.type = 'button';
        focusBtn.dataset.goSwarmAction = 'focus';
        focusBtn.dataset.member = m.name;
        focusBtn.disabled = isKilled || (m.tab_id === null && !m.chat_route);
        focusBtn.title = '切换到 @' + m.name + ' 所在标签页';
        wireAsyncButton(focusBtn, async () => {
          const res = await bridge.focusMemberTab({
            swarm_id: state.swarmId,
            name: m.name,
            worker_name: m.name,
            ...(m.tab_id !== null ? { tab_id: m.tab_id } : {}),
            ...(m.chat_route ? { chat_route: m.chat_route } : {})
          });
          if (res?.ok === false) {
            setFeedback(res.error || '未能跳转到 @' + m.name + ' 标签页');
          } else {
            setFeedback('已跳转至 @' + m.name + ' 标签页');
          }
        });
        actRow.append(focusBtn);

        if (!isCoord) {
          const stopBtn = el(doc, 'button', isStopped ? '恢复' : '暂停', 'go-swarm-btn');
          stopBtn.type = 'button';
          stopBtn.dataset.goSwarmAction = 'soft-stop';
          stopBtn.dataset.mode = isStopped ? 'resume' : 'stop';
          stopBtn.dataset.member = m.name;
          stopBtn.disabled = isKilled;
          stopBtn.title = isStopped ? ('恢复 @' + m.name + ' 执行') : ('单窗软停 @' + m.name + '（不影响其他窗口）');
          wireAsyncButton(stopBtn, async () => {
            const res = await bridge.softStopMember({
              swarm_id: state.swarmId,
              name: m.name,
              worker_name: m.name,
              resume: isStopped
            });
            if (res?.ok === false) {
              setFeedback(res.error || (isStopped ? '恢复失败' : '软停失败'));
            } else {
              setFeedback(isStopped ? ('已恢复 @' + m.name) : ('已软停 @' + m.name));
              await refresh({ silent: true });
            }
          });

          const respawnBtn = el(doc, 'button', '重拉续跑', 'go-swarm-btn');
          respawnBtn.type = 'button';
          respawnBtn.dataset.goSwarmAction = 'respawn';
          respawnBtn.dataset.member = m.name;
          respawnBtn.disabled = !isStopped && !isKilled;
          respawnBtn.title = isKilled ? ('使用原简报重新派生 @' + m.name) : ('保留原工作树与历史简报重新拉起 @' + m.name);
          wireAsyncButton(respawnBtn, async () => {
            const res = await bridge.respawnMember({
              ...(isKilled ? {replace:true} : {}),
              swarm_id: state.swarmId,
              name: m.name,
              worker_name: m.name
            });
            if (res?.ok === false) {
              setFeedback(res.error || '重拉续跑失败');
            } else {
              setFeedback('已重拉续跑 @' + m.name);
              await refresh({ silent: true });
            }
          });

          const killBtn = el(doc, 'button', '结束', 'go-swarm-btn go-swarm-btn-danger');
          killBtn.type = 'button';
          killBtn.dataset.goSwarmAction = 'kill';
          killBtn.dataset.member = m.name;
          killBtn.disabled = isKilled;
          killBtn.title = '永久结束并清理 @' + m.name;
          wireAsyncButton(killBtn, async () => {
            const res = await bridge.kill({
              swarm_id: state.swarmId,
              name: m.name,
              worker_name: m.name
            });
            if (res?.ok === false) {
              setFeedback(res.error || '结束成员失败');
            } else {
              setFeedback('已结束 @' + m.name);
              await refresh({ silent: true });
            }
          });

          const recoverBtn=el(doc,'button','释放卡住槽位 / 重试简报','go-swarm-btn');
          recoverBtn.type='button';
          recoverBtn.dataset.goSwarmAction='recover';
          recoverBtn.dataset.member=m.name;
          recoverBtn.disabled=isKilled||isStopped||!Number.isInteger(m.tab_id);
          wireAsyncButton(recoverBtn,async()=>{
            const res=await bridge.recoverMember({swarm_id:state.swarmId,worker_name:m.name});
            setFeedback(!res?.ok?(res?.error||res?.reason||'恢复未完成'):
              (res.dispatched?'已重新提交简报':'已释放槽位，简报已发送'));
            await refresh({silent:true});
          });
          actRow.append(stopBtn, respawnBtn, recoverBtn, killBtn);
        }

        li.append(top, metaRow, actRow);
        membersList.append(li);
      }
    }

    function renderBoard() {
      if (!boardList) return;
      const posts = state.posts.slice(-BOARD_LIMIT);
      if (boardHeading) {
        const headSuffix = state.headSeq > 0 ? (' · #' + state.headSeq) : '';
        boardHeading.textContent = '实时消息板（最新 ' + posts.length + '/' + BOARD_LIMIT + ' 条' + headSuffix + '）';
      }
      const nearBottom = boardList.scrollHeight - boardList.scrollTop - boardList.clientHeight < 28;
      boardList.replaceChildren();
      if (!posts.length) {
        boardList.append(el(doc, 'li', '暂无消息板记录。', 'go-swarm-empty'));
        return;
      }
      for (const p of posts) {
        const li = el(doc, 'li', '', 'go-swarm-post');
        li.dataset.goSwarmPostSeq = String(p.seq);
        li.dataset.kind = p.kind;

        const head = el(doc, 'div', '', 'go-swarm-post-head');
        const seqSpan = el(doc, 'span', '#' + p.seq, 'go-swarm-post-seq');
        seqSpan.dataset.goSwarmSeq = String(p.seq);
        const fromSpan = el(doc, 'span', '@' + p.from, 'go-swarm-post-from');
        fromSpan.dataset.goSwarmFrom = p.from;
        const kindBadge = el(doc, 'span', KIND_LABELS[p.kind] || p.kind, 'go-swarm-post-kind');
        kindBadge.dataset.goSwarmKind = p.kind;
        head.append(seqSpan, fromSpan);
        if (p.mentions.length) {
          const mSpan = el(doc, 'span', '→ ' + p.mentions.map(x => '@' + x).join(' '), 'go-swarm-post-mentions');
          mSpan.dataset.goSwarmMentions = p.mentions.join(',');
          head.append(mSpan);
        }
        head.append(kindBadge);
        const tsStr = formatTime(p.ts);
        if (tsStr) head.append(el(doc, 'span', tsStr, 'go-swarm-member-meta'));

        const preview = p.text.length > MAX_POST_PREVIEW_CHARS
          ? (p.text.slice(0, MAX_POST_PREVIEW_CHARS) + '…')
          : p.text;
        const textP = el(doc, 'p', preview, 'go-swarm-post-text');
        textP.dataset.goSwarmText = '1';
        if (p.text.length > MAX_POST_PREVIEW_CHARS) textP.title = p.text;

        li.append(head, textP);
        if (p.spill_id) {
          const spillBtn = el(doc, 'button', 'spill: ' + p.spill_id, 'go-swarm-post-spill');
          spillBtn.type = 'button';
          spillBtn.dataset.goSwarmSpill = p.spill_id;
          spillBtn.title = '点击复制 spill_id（可经 office.read_spill 查看全文）';
          spillBtn.onclick = async e => {
            e.preventDefault();
            try {
              if (globalThis.navigator?.clipboard?.writeText) {
                await globalThis.navigator.clipboard.writeText(p.spill_id);
              }
              setFeedback('已复制 spill_id: ' + p.spill_id, 3000);
            } catch {
              setFeedback('spill_id: ' + p.spill_id, 3000);
            }
          };
          li.append(spillBtn);
        }
        boardList.append(li);
      }
      if (nearBottom) {
        boardList.scrollTop = boardList.scrollHeight;
      }
    }

    function composeTargets() {
      const names = new Set(['all']);
      for (const m of state.members) {
        if (!['killed', 'stopped', 'spawning'].includes(m.state)) names.add(m.name.toLowerCase());
      }
      return names;
    }

    function syncComposeControls() {
      const inactive = !state.swarmId || state.status !== 'active' || selectedSwarmId !== state.swarmId;
      composeInput.disabled = inactive;
      targetSelect.disabled = inactive || sending;
      composeSendBtn.disabled = inactive || sending || !targetSelect.value;
      composeSendBtn.textContent = sending ? '发送中…' : targetSelect.value === 'all' ? '发送给全体' : '发送';
    }

    function renderComposeTargets() {
      if (!targetSelect) return;
      // An empty value after a roster change is deliberate. Never reset it to broadcast on a later poll.
      const prev = targetSelect.options.length ? targetSelect.value : 'all';
      const changed = composeSwarmId && composeSwarmId !== state.swarmId;
      composeSwarmId = state.swarmId;
      const names = composeTargets();
      const next = !changed && names.has(prev) ? prev : '';
      if (prev && !next) {
        const reason = changed ? '蜂群已切换' : '@' + prev + ' 已退出或暂不可接收';
        setFeedback(reason + (composeInput.value ? '，草稿已保留。' : '。') + '请重新选择接收人。', 0);
      }
      const values = [...names];
      if (!next) values.unshift('');
      if (values.length !== targetSelect.options.length || values.some((v, i) => targetSelect.options[i].value !== v)) {
        targetSelect.replaceChildren(...values.map(value => {
          const opt = el(doc, 'option', !value ? '请重新选择' : value === 'all' ? '@all (全体)' : '@' + value);
          opt.value = value;
          opt.disabled = !value;
          return opt;
        }));
      }
      targetSelect.value = next;
      syncComposeControls();
    }

    function render() {
      if (!rootEl || destroyed) return;
      notifyActiveVisibility();
      renderTogglePill();
      if (bodyEl) bodyEl.hidden = !expanded;
      if (!expanded) return;
      renderHeader();
      renderMembers();
      renderBoard();
      renderComposeTargets();
      if (feedbackEl) feedbackEl.textContent = feedbackText;
    }

    async function handleSendUserPost() {
      if (!composeInput || !targetSelect || !state.swarmId) return;
      const draft = composeInput.value;
      const raw = draft.trim();
      if (!raw) {
        setFeedback('请输入要发送的指令内容', 2500);
        return;
      }
      const target = targetSelect.value;
      const swarmId = state.swarmId;
      if (!target || swarmId !== selectedSwarmId) return;
      // Recheck the roster after submit, including when a previous poll was already in flight.
      if (inFlightRefresh) await inFlightRefresh;
      await refresh({ silent: true });
      if (destroyed || !expanded || swarmId !== state.swarmId || swarmId !== selectedSwarmId ||
          targetSelect.value !== target || !composeTargets().has(target)) return;
      if (!overviewVerified || state.status !== 'active') {
        setFeedback('无法核实接收人，指令未发送。请刷新后重试。');
        return;
      }
      if (composeInput.value !== draft) {
        setFeedback('草稿已修改，请确认内容后再发送。');
        return;
      }
      // The board combines explicit recipients with @mentions parsed from the message body.
      const mentions = [...raw.matchAll(/(?:^|[^a-zA-Z0-9_.-])@([a-z0-9][a-z0-9_-]{0,23})\b/gi)].map(m => m[1].toLowerCase());
      const targets = composeTargets();
      const extra = mentions.find(name => name !== target && targets.has(name));
      if (target !== 'all' && extra) {
        setFeedback('正文中的 @' + extra + ' 会增加接收人，请移除后再发送。');
        return;
      }
      const mentionToken = '@' + target;
      const hasMention = mentions.includes(target);
      const finalText = hasMention ? raw : (mentionToken + ' ' + raw);
      const res = await bridge.userPost({
        swarm_id: swarmId,
        text: finalText,
        mentions: [target],
        kind: 'directive'
      });
      if (destroyed || swarmId !== state.swarmId) return;
      if (!res?.ok) {
        setFeedback(res?.error || '未收到发送确认，请先核对消息记录。');
        return;
      }
      if (composeInput.value === draft) composeInput.value = '';
      setFeedback('已向 ' + mentionToken + ' 发送 @user 指令');
      if (res?.post) {
        mergePost(res.post);
        render();
      }
      await refresh({ silent: true });
    }

    function mergePost(rawPost) {
      const np = normalizePost(rawPost);
      if (!np) return false;
      const map = new Map(state.posts.map(p => [p.seq, p]));
      map.set(np.seq, np);
      state.posts = [...map.values()].sort((a, b) => a.seq - b.seq).slice(-BOARD_LIMIT);
      if (np.seq > state.headSeq) state.headSeq = np.seq;
      return true;
    }

    async function refresh(opts = {}) {
      if (destroyed) return state;
      if (inFlightRefresh) return inFlightRefresh;
      const requestedId = typeof opts.swarm_id === 'string' && opts.swarm_id.trim()
        ? opts.swarm_id.trim()
        : (selectedSwarmId || state.swarmId || '');
      inFlightRefresh = (async () => {
        try {
          const res = await bridge.getOverview({
            ...(requestedId ? { swarm_id: requestedId } : {}),
            board_limit: BOARD_LIMIT
          });
          if (destroyed) return state;
          const next = normalizeOverview(res, requestedId);
          overviewVerified = next.ok && Boolean(next.swarmId);
          // Preserve previously seen swarm_id if host temporarily errored while offline
          if (!next.ok && !next.swarmId && state.swarmId) {
            state.governor = next.governor;
            if (!opts.silent && next.error) setFeedback(next.error);
          } else {
            state = next;
            if (state.swarmId) selectedSwarmId = state.swarmId;
            if (!opts.silent && state.error) setFeedback(state.error);
          }
          render();
          return state;
        } catch (err) {
          overviewVerified = false;
          if (!opts.silent) setFeedback(String(err?.message || err || '刷新蜂群状态失败'));
          return state;
        }
      })().finally(() => {
        inFlightRefresh = null;
      });
      return inFlightRefresh;
    }

    function onBoardEvent(rawEvt) {
      if (destroyed || !rawEvt || typeof rawEvt !== 'object') return false;
      const ev = rawEvt.event && typeof rawEvt.event === 'object' ? rawEvt.event : rawEvt;
      const evSwarmId = String(ev.swarm_id || ev.swarmId || '').trim();
      const kind = String(ev.kind || ev.type || '').trim().toLowerCase();

      if (evSwarmId && (!state.swarmId || state.status === 'killed' || state.status === 'idle')) {
        state.swarmId = evSwarmId;
        selectedSwarmId = evSwarmId;
        if (!state.title || state.title === 'Swarm 蜂群监控') {
          state.title = String(ev.title || ('蜂群 ' + evSwarmId));
        }
      }
      if (evSwarmId && state.swarmId && evSwarmId !== state.swarmId) {
        return false;
      }

      if (typeof ev.title === 'string' && ev.title.trim()) {
        state.title = ev.title.trim();
      }

      const targetMemberName = String(ev.member || ev.worker_name || '').trim().toLowerCase();
      const isWholeSwarmKill = (kind === 'kill' || ev.status === 'killed') && (!targetMemberName || targetMemberName === 'all');
      if (isWholeSwarmKill) {
        state.status = 'killed';
        state.hasActiveSwarm = false;
      } else if (kind === 'completed' || ev.status === 'completed') {
        state.status = 'completed';
        state.hasActiveSwarm = true;
      } else if (evSwarmId) {
        if (state.status === 'idle' || state.status === 'killed') state.status = 'active';
        state.hasActiveSwarm = true;
      }

      if (kind === 'stall' || ev.post?.kind === 'stall' || /\[stall\]/i.test(String(ev.post?.text || ev.text || ''))) {
        state.stall = {
          ...(state.stall || {}),
          stalled: true,
          last_stall_seq: Number(ev.seq || ev.post?.seq) || state.stall?.last_stall_seq || 0
        };
      } else if (kind === 'post' && ev.from && ev.from !== 'system') {
        if (state.stall) state.stall.stalled = false;
      }

      if (ev.post && typeof ev.post === 'object') {
        mergePost(ev.post);
      }

      const memberState=ev.member_state||ev.state||(kind==='kill'?'killed':kind==='member_stopped'?'stopped':
        ev.post?.kind==='done'?'done':ev.post?.kind==='blocker'?'blocked':'');
      if (!isWholeSwarmKill && targetMemberName && memberState) {
        const nextSt = normalizeState(memberState);
        const existing = state.members.find(m => m.name.toLowerCase() === targetMemberName);
        if (existing) {
          existing.state = nextSt;
          existing.done = nextSt==='done';
          if (ev.stop_reason || ev.reason) existing.stop_reason = String(ev.stop_reason || ev.reason);
        } else {
          const added = normalizeMember({ name: targetMemberName, state: nextSt, role: ev.role || 'worker' });
          if (added) state.members.push(added);
        }
      }

      if (ev.counts || ev.members_summary) {
        state.counts = computeCounts([], ev.counts || ev.members_summary);
      } else if (state.members.length) {
        state.counts = computeCounts(state.members, null);
      }

      if (ev.governor && typeof ev.governor === 'object') {
        state.governor = normalizeGovernor(ev.governor);
      }

      render();

      // Only trigger lightweight debounced refresh when EXPANDED; collapsed state remains 0-polling!
      if (expanded && !destroyed) {
        clearDebounceRefresh();
        debounceRefreshTimer = bridge.setTimeout(() => {
          debounceRefreshTimer = null;
          if (expanded && !destroyed) void refresh({ silent: true }).catch(() => {});
        }, EVENT_REFRESH_DEBOUNCE_MS);
        debounceRefreshTimer?.unref?.();
      }
      return true;
    }

    function setExpanded(nextExpanded) {
      const next = Boolean(nextExpanded);
      if (destroyed || !rootEl) return expanded;
      const changed = expanded !== next;
      expanded = next;
      render();
      if (changed) setVisible?.(expanded);
      syncPollTimer();
      if (expanded) {
        if (changed) {
          void bridge.subscribePanel({ ...(state.swarmId ? { swarm_id: state.swarmId } : {}) }).catch(() => {});
        }
        void refresh({ silent: false }).catch(() => {});
      } else if (changed) {
        void bridge.unsubscribePanel().catch(() => {});
      }
      return expanded;
    }

    function toggle() {
      return setExpanded(!expanded);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearPollTimer();
      clearBackoffTimer();
      clearDebounceRefresh();
      clearFeedbackTimer();
      if (expanded) {
        expanded = false;
        setVisible?.(false);
        void bridge.unsubscribePanel().catch(() => {});
      }
      if (rootEl) {
        rootEl.remove();
        rootEl = null;
      }
      if (styleEl) {
        styleEl.remove();
        styleEl = null;
      }
      hostEl = null;
    }

    function mount(targetHostEl, rawBridge) {
      if (!targetHostEl || typeof targetHostEl.append !== 'function') {
        throw new Error('GeminiOfficeSwarmPanel.mount requires a valid host DOM element');
      }
      if (rootEl) destroy();
      destroyed = false;
      hostEl = targetHostEl;
      doc = targetHostEl.ownerDocument || globalThis.document;
      bridge = normalizeBridge(rawBridge);
      expanded = false;
      lastActiveNotified = null;

      styleEl = doc.createElement('style');
      styleEl.dataset.goSwarmStyle = '1';
      styleEl.textContent = PANEL_CSS;

      rootEl = el(doc, 'section', '', 'go-swarm-drawer');
      rootEl.dataset.goUi = '';
      rootEl.dataset.goSwarmDrawer = '1';
      rootEl.dataset.expanded = '0';
      rootEl.dataset.active = '0';
      rootEl.setAttribute('aria-label', 'Swarm 蜂群监控抽屉');

      // Collapsed toggle button
      toggleBtn = el(doc, 'button', '', 'go-swarm-toggle-btn');
      toggleBtn.type = 'button';
      toggleBtn.dataset.goSwarmToggle = '1';
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleDot = el(doc, 'span', '', 'go-swarm-dot');
      toggleDot.dataset.state = 'killed';
      toggleText = el(doc, 'span', '蜂群监控');
      toggleCaret = el(doc, 'span', '▸');
      toggleCaret.setAttribute('aria-hidden', 'true');
      toggleBtn.append(toggleDot, toggleText, toggleCaret);
      toggleBtn.onclick = e => {
        e.preventDefault();
        toggle();
      };

      // Expanded drawer body
      bodyEl = el(doc, 'div', '', 'go-swarm-body');
      bodyEl.dataset.goSwarmBody = '1';
      bodyEl.hidden = true;

      // 1. Top status header
      const headerEl = el(doc, 'header', '', 'go-swarm-header');
      const titleRow = el(doc, 'div', '', 'go-swarm-title-row');
      const titleGroup = el(doc, 'div', '', 'go-swarm-title-group');
      titleEl = el(doc, 'h3', 'Swarm 蜂群监控', 'go-swarm-title');
      titleEl.dataset.goSwarmTitle = '1';
      idEl = el(doc, 'span', '', 'go-swarm-id');
      idEl.dataset.goSwarmId = '1';
      idEl.hidden = true;
      statusBadge = el(doc, 'span', '空闲', 'go-swarm-status-badge');
      statusBadge.dataset.goSwarmStatus = '1';
      swarmSelect = el(doc, 'select', '', 'go-swarm-select');
      swarmSelect.dataset.goSwarmSelect = '1';
      swarmSelect.setAttribute('aria-label', '切换蜂群');
      swarmSelect.hidden = true;
      swarmSelect.onchange = () => {
        selectedSwarmId = swarmSelect.value || '';
        syncComposeControls();
        void refresh({ swarm_id: selectedSwarmId }).catch(() => {});
      };
      titleGroup.append(titleEl, idEl, statusBadge, swarmSelect);

      const headerActions = el(doc, 'div', '', 'go-swarm-header-actions');
      refreshBtn = el(doc, 'button', '刷新', 'go-swarm-btn');
      refreshBtn.type = 'button';
      refreshBtn.dataset.goSwarmRefresh = '1';
      wireAsyncButton(refreshBtn, async () => {
        await refresh({ silent: false });
        setFeedback('已刷新蜂群状态', 2000);
      });

      killAllBtn = el(doc, 'button', '终止整个蜂群', 'go-swarm-btn go-swarm-btn-danger');
      killAllBtn.type = 'button';
      killAllBtn.dataset.goSwarmKillAll = '1';
      killAllBtn.disabled = true;
      wireAsyncButton(killAllBtn, async () => {
        if (!state.swarmId) return;
        const targetId = state.swarmId;
        const res = await bridge.kill({ swarm_id: targetId });
        if (res?.ok === false) {
          setFeedback(res.error || '终止蜂群失败');
        } else {
          state.status = 'killed';
          state.hasActiveSwarm = false;
          setFeedback('已终止整个蜂群 ' + targetId);
          render();
          await refresh({ silent: true });
        }
      });

      closeBtn = el(doc, 'button', '收起', 'go-swarm-btn');
      closeBtn.type = 'button';
      closeBtn.dataset.goSwarmClose = '1';
      closeBtn.onclick = e => {
        e.preventDefault();
        setExpanded(false);
      };

      headerActions.append(refreshBtn, killAllBtn, closeBtn);
      titleRow.append(titleGroup, headerActions);

      statsRow = el(doc, 'div', '', 'go-swarm-stats-row');
      statsRow.dataset.goSwarmStats = '1';

      govRow = el(doc, 'div', '', 'go-swarm-gov-row');
      govChip = el(doc, 'span', '', 'go-swarm-chip');
      govChip.dataset.goSwarmGovernor = '1';
      backoffChip = el(doc, 'span', '', 'go-swarm-chip');
      backoffChip.dataset.goSwarmBackoff = '1';
      backoffChip.dataset.tone = 'danger';
      backoffChip.hidden = true;
      stallChip = el(doc, 'span', '', 'go-swarm-chip');
      stallChip.dataset.goSwarmStallBadge = '1';
      stallChip.dataset.tone = 'warn';
      stallChip.hidden = true;
      govRow.append(govChip, backoffChip, stallChip);

      headerEl.append(titleRow, statsRow, govRow);

      // 2. Scrollable body: Members + Live Board
      const scrollEl = el(doc, 'div', '', 'go-swarm-scroll');

      const membersSection = el(doc, 'section');
      const membersTitle = el(doc, 'h4', '', 'go-swarm-section-title');
      membersTitle.append(doc.createTextNode('成员列表'));
      membersHeadingCount = el(doc, 'span', '0', 'go-swarm-id');
      membersTitle.append(membersHeadingCount);
      membersList = el(doc, 'ul', '', 'go-swarm-member-list');
      membersList.dataset.goSwarmMembers = '1';
      membersSection.append(membersTitle, membersList);

      const boardSection = el(doc, 'section');
      boardHeading = el(doc, 'h4', '实时消息板（最新 0/30 条）', 'go-swarm-section-title');
      boardList = el(doc, 'ul', '', 'go-swarm-board-list');
      boardList.dataset.goSwarmBoard = '1';
      boardSection.append(boardHeading, boardList);

      scrollEl.append(membersSection, boardSection);

      // 3. @user Manual Interjection Area
      const composeRow = el(doc, 'form', '', 'go-swarm-compose');
      composeRow.dataset.goSwarmCompose = '1';
      targetSelect = el(doc, 'select', '', 'go-swarm-select');
      targetSelect.dataset.goSwarmTarget = '1';
      targetSelect.setAttribute('aria-label', '选择 @user 插话目标');
      targetSelect.onchange = () => {
        setFeedback('');
        syncComposeControls();
      };
      composeInput = el(doc, 'input', '', 'go-swarm-input');
      composeInput.type = 'text';
      composeInput.dataset.goSwarmInput = '1';
      composeInput.placeholder = '以 @user 插话发送指令…';
      composeInput.setAttribute('aria-label', '@user 人工插话内容');
      composeInput.maxLength = 2000;
      composeSendBtn = el(doc, 'button', '发送', 'go-swarm-btn go-swarm-btn-primary');
      composeSendBtn.type = 'submit';
      composeSendBtn.dataset.goSwarmSend = '1';
      composeRow.onsubmit = async e => {
        e.preventDefault();
        if (composeSendBtn.disabled || sending) return;
        sending = true;
        syncComposeControls();
        try {
          await handleSendUserPost();
        } catch (err) {
          setFeedback(String(err?.message || err || '发送失败'));
        } finally {
          sending = false;
          if (composeSendBtn.isConnected) syncComposeControls();
        }
      };
      composeRow.append(targetSelect, composeInput, composeSendBtn);

      // 4. Status feedback footer
      feedbackEl = el(doc, 'p', '', 'go-swarm-feedback');
      feedbackEl.dataset.goSwarmFeedback = '1';
      feedbackEl.setAttribute('role', 'status');

      bodyEl.append(headerEl, scrollEl, composeRow, feedbackEl);
      rootEl.append(toggleBtn, bodyEl);
      hostEl.append(styleEl, rootEl);
      setVisible = globalThis.GeminiOfficeIDE?.bindFloatingDrawer(bodyEl, titleRow, () => setExpanded(false));

      // Seed active indicator if SwarmClient already has an identity (0 polling while collapsed!)
      const clientActive = globalThis.GeminiOfficeSwarmClient?.isSwarmActive?.();
      const clientCtx = globalThis.GeminiOfficeSwarmClient?.getSwarmContext?.();
      if (clientActive && clientCtx?.swarm_id) {
        state.swarmId = clientCtx.swarm_id;
        selectedSwarmId = clientCtx.swarm_id;
        state.status = 'active';
        state.hasActiveSwarm = true;
      }

      render();
      return controller;
    }

    const controller = {
      mount,
      refresh,
      onBoardEvent,
      destroy,
      setExpanded,
      toggle,
      isExpanded: () => expanded,
      hasActiveSwarm: () => Boolean(state.hasActiveSwarm && state.swarmId && state.status !== 'killed'),
      getState: () => ({
        ...state,
        expanded,
        pollActive: pollTimer !== null,
        backoffTimerActive: backoffTickTimer !== null
      }),
      get root() { return rootEl; }
    };
    return controller;
  }

  let defaultInstance = null;

  globalThis.GeminiOfficeSwarmPanel = Object.freeze({
    REFRESH_INTERVAL_MS,
    BOARD_LIMIT,
    STATE_META,
    create,
    mount(hostEl, bridge) {
      if (defaultInstance) {
        try { defaultInstance.destroy(); } catch {}
      }
      defaultInstance = create();
      return defaultInstance.mount(hostEl, bridge);
    },
    refresh(opts) {
      return defaultInstance ? defaultInstance.refresh(opts) : Promise.resolve(null);
    },
    onBoardEvent(evt) {
      return defaultInstance ? defaultInstance.onBoardEvent(evt) : false;
    },
    destroy() {
      if (defaultInstance) {
        defaultInstance.destroy();
        defaultInstance = null;
      }
    },
    setExpanded(next) {
      return defaultInstance ? defaultInstance.setExpanded(next) : false;
    },
    isExpanded() {
      return defaultInstance ? defaultInstance.isExpanded() : false;
    },
    hasActiveSwarm() {
      return defaultInstance ? defaultInstance.hasActiveSwarm() : false;
    },
    getState() {
      return defaultInstance ? defaultInstance.getState() : null;
    }
  });
})();
