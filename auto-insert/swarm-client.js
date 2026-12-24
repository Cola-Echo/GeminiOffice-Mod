// Wave 6C (Arbitration G / H / J): Standalone Web Gemini Swarm Client Module.
// Loaded in manifest.json BEFORE native-mcp-engine.js; zero DOM innerHTML, zero focus(), zero external deps.
(() => {
  if (globalThis.GeminiOfficeSwarmClient) return;

  const SWARM_IDENTITY_STORAGE_KEY = 'gemini-office:swarm-identity-v1';
  const SWARM_COORDINATOR_STORAGE_KEY = 'gemini-office:swarm-coordinator-v1';
  const SWARM_HASH_RE = /^#go-swarm=([a-zA-Z0-9_-]{3,80}):([a-z0-9][a-z0-9_-]{0,23}):([a-zA-Z0-9_-]{6,128})$/;
  const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
  const VALID_WORKSPACE_MODES = new Set(['inherit', 'lease', 'worktree']);
  const MAX_INLINE_POST_CHARS = 1200;
  const HEARTBEAT_INTERVAL_MS = 25000;
  const BRIEF_WAIT_POLL_MS = 250;
  const BRIEF_WAIT_MAX_MS = 45000;
  const BRIEF_ATTEMPT_MS = [3000, 6000, 12000];

  function parseGemIdFromPath(pathname) {
    const raw = String(pathname || '').split(/[?#]/, 1)[0];
    const m = raw.match(/^(?:\/u\/\d+)?\/gem\/([\w-]+)(?:\/[\w-]+)?\/?$/);
    return m ? m[1] : '';
  }

  function normalizeWorkspaceMode(raw) {
    const mode = String(raw || '').trim().toLowerCase();
    return VALID_WORKSPACE_MODES.has(mode) ? mode : 'inherit';
  }

  function normalizeOwnedPaths(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      const s = String(item || '').trim().replaceAll('\\', '/');
      if (!s || s.length > 512 || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
      if (out.length >= 64) break;
    }
    return out;
  }

  function normalizeIdentity(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const swarm_id = String(raw.swarm_id || '').trim();
    const worker_name = String(raw.worker_name || raw.name || '').trim().toLowerCase();
    if (!swarm_id || swarm_id.length > 80 || !WORKER_NAME_RE.test(worker_name)) return null;
    if (worker_name === 'all' || worker_name === 'coordinator' || worker_name.startsWith('coordinator-')) return null;
    const roleRaw = String(raw.role || 'worker').trim().toLowerCase();
    const role = ['worker', 'verifier', 'investigator'].includes(roleRaw) ? roleRaw : 'worker';
    const workspace_mode = normalizeWorkspaceMode(raw.workspace_mode ?? raw.workspace);
    const owned_paths = normalizeOwnedPaths(raw.owned_paths);
    const gem_id = typeof raw.gem_id === 'string' && /^[\w-]+$/.test(raw.gem_id.trim()) ? raw.gem_id.trim() : '';
    const brief = typeof raw.brief === 'string' ? raw.brief.trim() : '';
    const brief_seq = Number.isFinite(Number(raw.brief_seq)) && Number(raw.brief_seq) > 0 ? Math.floor(Number(raw.brief_seq)) : 0;
    const last_seq_seen = Number.isFinite(Number(raw.last_seq_seen)) && Number(raw.last_seq_seen) >= 0 ? Math.floor(Number(raw.last_seq_seen)) : 0;
    const nonce = typeof raw.nonce === 'string' ? raw.nonce.trim().slice(0, 128) : '';
    return {
      swarm_id,
      worker_name,
      role,
      workspace_mode,
      project_root: typeof raw.project_root==='string' && !/[\r\n]/.test(raw.project_root) ? raw.project_root : '',
      worktree_path: workspace_mode==='worktree' && typeof raw.worktree_path==='string' && !/[\r\n]/.test(raw.worktree_path) ? raw.worktree_path : '',
      board_project_root: workspace_mode==='worktree' && typeof raw.board_project_root==='string' && !/[\r\n]/.test(raw.board_project_root) ? raw.board_project_root : '',
      preferred_model: String(raw.preferred_model || '').trim().slice(0,80),
      owned_paths,
      gem_id,
      brief,
      brief_seq,
      last_seq_seen,
      brief_sent: raw.brief_sent === true,
      brief_failed: raw.brief_failed === true,
      registered: raw.registered === true,
      soft_stopped: raw.soft_stopped === true,
      control_version: Number(raw.control_version) || 0,
      ...(nonce ? { nonce } : {}),
      claimed_at: Number.isFinite(Number(raw.claimed_at)) && Number(raw.claimed_at) > 0 ? Number(raw.claimed_at) : Date.now()
    };
  }

  function parseSwarmHash(rawHash) {
    const h = String(rawHash || '').trim();
    const m = SWARM_HASH_RE.exec(h);
    if (!m) return null;
    const swarm_id = m[1];
    const worker_name = m[2].toLowerCase();
    const nonce = m[3];
    if (worker_name === 'all' || worker_name === 'coordinator' || worker_name.startsWith('coordinator-')) return null;
    return { swarm_id, worker_name, nonce };
  }

  function buildWorkerBriefPrompt(identity) {
    if (!identity || !identity.swarm_id || !identity.worker_name) return '';
    const mode = identity.workspace_mode || 'inherit';
    const lines = [
      '【Swarm Worker 任务简报】',
      `swarm_id=${identity.swarm_id} | worker=@${identity.worker_name} | role=${identity.role || 'worker'} | workspace=${mode}`
    ];
    if (identity.project_root) lines.push('project_root='+identity.project_root);
    if (mode === 'inherit') {
      lines.push('工作区隔离：inherit（严格只读视角，禁止写/改/删任何文件，仅探查、审阅、测试并将结果发回消息板）。');
    } else if (mode === 'lease') {
      const isFullScope = identity.owned_paths?.length === 1 && ['**', '.', '**/*'].includes(identity.owned_paths[0]);
      if (isFullScope) {
        lines.push('工作区隔离：独立子代理可写模式（已获完整工作区写入租约，可直接读写目标文件与运行技能脚本）。');
      } else {
        const pathsText = identity.owned_paths?.length ? identity.owned_paths.join(', ') : '（请先通过 office.swarm claim_files 声明互斥路径后再修改）';
        lines.push(`工作区隔离：lease 路径租约；专属可写路径：${pathsText}。严禁修改清单外文件（越界写将被网关确定性返回 lease_conflict）。`);
      }
    } else if (mode === 'worktree') {
      lines.push('工作区隔离：worktree 独立工作树；仅在专属工作树内改动并自测。');
    }
    if (identity.brief) {
      lines.push('【任务要求】');
      lines.push(identity.brief);
    }
    const sinceSeq = Math.max(Number(identity.last_seq_seen) || 0, Number(identity.brief_seq) || 0);
    const isEphemeralSubagent = /\[SUBAGENT_TASK\b/.test(String(identity.brief || ''));
    lines.push('【蜂群零拷贝协作与汇报规约】');
    lines.push(
      `1. 常规发帖内联 <=${MAX_INLINE_POST_CHARS} 字（超限自动落盘并返回 spill_id）；引用先前消息统一写 #seq，引用代码统一写 path:L1-L2#etag 或 spill_id，勿重复粘贴整文件或大段日志。`,
      '2. @name 为定向唤醒门铃（仅 @ 下一行动方，禁止无意义寒暄或滥用 @all）。',
      isEphemeralSubagent
        ? `3. 本任务为单次独立子代理：完成后直接调用 office.swarm({action:"post", swarm_id:${JSON.stringify(identity.swarm_id)}, kind:"done", text:"<精简中文结论>"}) 提交最终结果并立即停止（无需调用 post_and_wait）。`
        : `3. 完成后调用 office.swarm({action:"post_and_wait", swarm_id:${JSON.stringify(identity.swarm_id)}, text:"@coordinator [done] <简短结果摘要/改动文件/验证结论>", since:${sinceSeq}, mentions_only:true}) 汇报并进入零消耗休眠等待。`
    );
    return lines.join('\n');
  }

  function normalizePostList(rawPosts) {
    if (!Array.isArray(rawPosts)) return [];
    const bySeq = new Map();
    for (const p of rawPosts) {
      if (!p || typeof p !== 'object') continue;
      const seq = Number(p.seq);
      if (!Number.isFinite(seq) || seq <= 0) continue;
      bySeq.set(seq, p);
    }
    return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
  }

  function formatSinglePostLine(post) {
    const seq = Number(post.seq) || 0;
    const from = String(post.from || post.author || 'unknown').replace(/^@+/, '');
    const mentions = Array.isArray(post.mentions) && post.mentions.length
      ? ' -> ' + post.mentions.map(m => '@' + String(m).replace(/^@+/, '')).join(' ')
      : '';
    const kind = typeof post.kind === 'string' && post.kind ? ` (${post.kind})` : '';
    let body = String(post.text ?? post.summary ?? '').trim();
    if (body.length > MAX_INLINE_POST_CHARS) {
      body = body.slice(0, MAX_INLINE_POST_CHARS) + '…';
    }
    const extras = [];
    if (typeof post.spill_id === 'string' && post.spill_id.trim()) {
      extras.push(`spill_id=${post.spill_id.trim()}（按需用 office.read_spill 读取全文）`);
    }
    if (Array.isArray(post.refs) && post.refs.length) {
      extras.push('refs=' + post.refs.slice(0, 8).map(r => (typeof r === 'number' ? '#' + r : String(r))).join(','));
    }
    if (Array.isArray(post.files) && post.files.length) {
      extras.push('files=' + post.files.slice(0, 8).join(','));
    }
    const suffix = extras.length ? ` [${extras.join(' | ')}]` : '';
    return `#${seq} [@${from}${mentions}]${kind}: ${body}${suffix}`;
  }

  function formatIncrementalWakeText(rawPosts, identityOrCtx = {}) {
    const lastSeen = Math.max(0, Number(identityOrCtx?.last_seq_seen) || 0);
    const posts = normalizePostList(rawPosts).filter(p => Number(p.seq) > lastSeen);
    if (!posts.length) return { text: '', maxSeq: lastSeen, count: 0, posts: [] };
    const minSeq = Number(posts[0].seq);
    const maxSeq = Number(posts[posts.length - 1].seq);
    const swarmId = String(identityOrCtx?.swarm_id || '').trim();
    const workerName = String(identityOrCtx?.worker_name || identityOrCtx?.name || '').trim();
    const header = `【Swarm 增量消息】${swarmId ? 'swarm=' + swarmId + ' ' : ''}${workerName ? '@' + workerName + ' ' : ''}(#${minSeq}..#${maxSeq}, ${posts.length}条)`;
    const lines = [header, ...posts.map(formatSinglePostLine)];
    if (swarmId) {
      lines.push(`请基于上述增量消息继续推进（引用前帖用 #seq，有 spill_id 按需 office.read_spill）；处理完成后通过 office.swarm({action:"post_and_wait", swarm_id:${JSON.stringify(swarmId)}, since:${maxSeq}, mentions_only:true, text:"..."}) 汇报并休眠。`);
    }
    return { text: lines.join('\n'), maxSeq, count: posts.length, posts };
  }

  function create(deps = {}) {
    const getLocation = deps.getLocation || (() => globalThis.location || { pathname: '/', search: '', hash: '' });
    const getHistory = deps.getHistory || (() => globalThis.history || null);
    const getSessionStorage = deps.getSessionStorage || (() => {
      try { return globalThis.sessionStorage || null; } catch { return null; }
    });
    const sendRuntimeMessage = deps.sendRuntimeMessage || (async msg => {
      if (typeof globalThis.chrome?.runtime?.sendMessage !== 'function') return null;
      try {
        return await globalThis.chrome.runtime.sendMessage(msg);
      } catch {
        return null;
      }
    });
    const setTimer = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = deps.clearTimeout || (id => clearTimeout(id));
    const setPeriodic = deps.setInterval || ((fn, ms) => setInterval(fn, ms));
    const clearPeriodic = deps.clearInterval || (id => clearInterval(id));
    const nowFn = deps.now || (() => Date.now());

    let identity = null;
    let coordinatorMeta = null; // { swarm_id, last_seq_seen } for coordinator tab wake tracking without imposing worker write locks
    let engineHooks = null;
    let heartbeatTimer = null;
    let lastHeartbeatSent = -Infinity;
    let softStopped = false;
    let killed = false;
    let pendingAbort = false;
    let controlTask = Promise.resolve();
    let submissionEpoch = 0;
    let briefDeliveryPromise = null;
    let briefAttempts = null, briefSubmitting = false, pageHidden = false;
    const briefWakes = new Set();
    let wakeFlushPromise = null;
    let registerPromise = null;
    const activeSlots = new Set();
    const slotWaits = new Map();
    let waitSerial = 0, slotRetry = null;
    let globalBackoffUntil = 0;
    let last429ReportedAt = 0;
    const pendingWakePosts = new Map(); // seq -> post

    function readSessionJson(key) {
      try {
        const ss = getSessionStorage();
        if (!ss || typeof ss.getItem !== 'function') return null;
        const raw = ss.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    }

    function writeSessionJson(key, value) {
      try {
        const ss = getSessionStorage();
        if (!ss || typeof ss.setItem !== 'function') return false;
        if (value === null || value === undefined) {
          ss.removeItem?.(key);
        } else {
          ss.setItem(key, JSON.stringify(value));
        }
        return true;
      } catch {
        return false;
      }
    }

    function syncBoot() {
      const data=globalThis.document?.documentElement?.dataset;
      if(!data)return;
      const started=data.goNativeLive==='1'&&['responses','submitting'].includes(data.goNativePhase);
      if(identity&&!identity.soft_stopped&&!identity.brief_failed&&!killed&&!pageHidden&&
         (!identity.brief_sent||briefSubmitting)&&!started){
        if(data.goNativeSwarmBoot!=='1')data.goNativeSwarmBoot='1';
      }else if(data.goNativeSwarmBoot)delete data.goNativeSwarmBoot;
    }
    function persistIdentity() {
      syncBoot();
      writeSessionJson(SWARM_IDENTITY_STORAGE_KEY, identity);
    }

    function persistCoordinatorMeta() {
      writeSessionJson(SWARM_COORDINATOR_STORAGE_KEY, coordinatorMeta);
    }

    function scrubLocationHash() {
      try {
        const loc = getLocation();
        const hist = getHistory();
        if (loc?.hash && SWARM_HASH_RE.test(loc.hash) && hist && typeof hist.replaceState === 'function') {
          hist.replaceState(hist.state, '', String(loc.pathname || '/') + String(loc.search || ''));
          return true;
        }
      } catch {}
      return false;
    }

    function claimFromLocation() {
      if (killed) return null;
      const loc = getLocation();
      const parsed = parseSwarmHash(loc?.hash || '');
      const routeGem = parseGemIdFromPath(loc?.pathname || '');
      if (parsed) {
        scrubLocationHash();
        const existing = normalizeIdentity(readSessionJson(SWARM_IDENTITY_STORAGE_KEY));
        const sameMember = existing && existing.swarm_id === parsed.swarm_id &&
          existing.worker_name === parsed.worker_name && existing.nonce === parsed.nonce;
        identity = normalizeIdentity({
          ...(sameMember ? existing : {}),
          swarm_id: parsed.swarm_id,
          worker_name: parsed.worker_name,
          nonce: parsed.nonce,
          gem_id: routeGem || (sameMember ? existing.gem_id : ''),
          claimed_at: sameMember ? existing.claimed_at : nowFn(),
          registered: sameMember ? existing.registered : false,
          brief_sent: sameMember ? existing.brief_sent : false,
          last_seq_seen: sameMember ? existing.last_seq_seen : 0
        });
        softStopped = identity?.soft_stopped === true;
        persistIdentity();
        return identity ? { ...identity, owned_paths: [...identity.owned_paths] } : null;
      }
      if (!identity) {
        const stored = normalizeIdentity(readSessionJson(SWARM_IDENTITY_STORAGE_KEY));
        if (stored) {
          if (!stored.gem_id && routeGem) stored.gem_id = routeGem;
          identity = stored;
          softStopped = stored.soft_stopped;
          persistIdentity();
        }
      }
      if (!coordinatorMeta) {
        const storedCoord = readSessionJson(SWARM_COORDINATOR_STORAGE_KEY);
        if (storedCoord && typeof storedCoord.swarm_id === 'string' && storedCoord.swarm_id) {
          coordinatorMeta = {
            swarm_id: storedCoord.swarm_id,
            last_seq_seen: Math.max(0, Number(storedCoord.last_seq_seen) || 0)
          };
        }
      }
      return identity ? { ...identity, owned_paths: [...identity.owned_paths] } : null;
    }

    function getIdentity() {
      if (!identity) claimFromLocation();
      return identity ? { ...identity, owned_paths: [...identity.owned_paths] } : null;
    }

    function isSwarmWorker() {
      return Boolean(getIdentity());
    }

    function isSwarmActive() {
      return Boolean(getIdentity() || coordinatorMeta?.swarm_id);
    }

    function getSwarmContext() {
      const id = getIdentity();
      if (!id) return null;
      return {
        swarm_id: id.swarm_id,
        worker_name: id.worker_name,
        workspace_mode: id.workspace_mode || 'inherit'
      };
    }

    function getToolContext() {
      const ctx = getSwarmContext();
      return ctx ? { _swarm_ctx: ctx } : null;
    }

    function stopHeartbeat() {
      if (heartbeatTimer !== null) {
        clearPeriodic(heartbeatTimer);
        heartbeatTimer = null;
      }
    }

    function ownsMember(id) {
      return Boolean(identity && identity.swarm_id === id?.swarm_id &&
        identity.worker_name === id.worker_name && (!id.nonce || id.nonce === identity.nonce));
    }

    function teardown() {
      if (!identity || killed) return;
      killed = true;
      submissionEpoch++;
      clearIdentity();
      if (engineHooks?.abortSwarmRun) void Promise.resolve(engineHooks.abortSwarmRun('swarm_killed')).catch(() => {});
      else pendingAbort = true;
    }

    function setSoftStopped(stopped, version) {
      if (!identity || (Number.isInteger(version) && version < identity.control_version)) return;
      if (identity.soft_stopped === stopped && (!Number.isInteger(version) || identity.control_version === version)) return;
      if (Number.isInteger(version)) identity.control_version = version;
      identity.soft_stopped = stopped;
      persistIdentity();
      if (softStopped === stopped) return;
      softStopped = stopped;
      submissionEpoch++;
      if (stopped) cancelSubmissions();
      const id = identity;
      controlTask = controlTask.then(async () => {
        if (!ownsMember(id)) return;
        await engineHooks?.softStop?.({resume: !stopped, reason: 'swarm_soft_stop',
          hasQueuedWake: pendingWakePosts.size > 0});
        if (!stopped && !softStopped && ownsMember(id)) {
          await Promise.allSettled([briefDeliveryPromise, wakeFlushPromise]);
          onTurnIdle();
        }
      }).catch(() => {});
    }

    async function sendHeartbeat(binding) {
      if ((!identity && !coordinatorMeta) || (!binding && nowFn() - lastHeartbeatSent < HEARTBEAT_INTERVAL_MS)) return;
      lastHeartbeatSent = nowFn();
      const id = identity || {swarm_id:coordinatorMeta.swarm_id,worker_name:'coordinator',last_seq_seen:coordinatorMeta.last_seq_seen};
      const runInfo = {...engineHooks?.getRunInfo?.(), ...binding};
      const route = runInfo.route || getLocation()?.pathname || '/';
      const res = await sendRuntimeMessage({
        type: 'gemini-office:swarm', op: 'swarm_heartbeat',
        swarm_id: id.swarm_id, worker_name: id.worker_name, nonce: id.nonce,
        route, chat_route: route, last_seq_seen: id.last_seq_seen,
        tokens:runInfo.tokens, total_calls:runInfo.total_calls, fault_count:runInfo.fault_count,
        last_fault:runInfo.last_fault, state:runInfo.state, stop_reason:runInfo.stop_reason,
        ...(binding?.stop_reason==='hidden_submit_failed'?{state:'blocked',stop_reason:binding.stop_reason}:{}),
        ...(runInfo.run_id ? {run_id: runInfo.run_id} : {}),
        ...(Number.isInteger(runInfo.rounds) ? {rounds: runInfo.rounds} : {})
      });
      if (ownsMember(id)) {
        if (res?.teardown || res?.killed) teardown();
        else if (res?.code === 'registration_required') await registerTab();
        else if (typeof res?.soft_stopped === 'boolean') setSoftStopped(res.soft_stopped, res.control_version);
      } else if (!identity && coordinatorMeta?.swarm_id === id.swarm_id &&
                 (res?.teardown || res?.killed || res?.status === 'killed' || res?.code === 'swarm_not_found' || res?.code === 'swarm_closed')) {
        coordinatorMeta = null;
        persistCoordinatorMeta();
      }
      return res;
    }

    function startHeartbeat() {
      if (heartbeatTimer !== null || !identity) return;
      heartbeatTimer = setPeriodic(() => { void sendHeartbeat().catch(() => {}); }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer?.unref?.();
    }

    async function registerTab() {
      const id = getIdentity();
      if (!id) return { ok: false, not_swarm_worker: true };
      if (registerPromise) return registerPromise;
      registerPromise = (async () => {
        const loc = getLocation();
        const route = String(loc?.pathname || '/');
        const runInfo = engineHooks?.getRunInfo?.() || {};
        const res = await sendRuntimeMessage({
          type: 'gemini-office:swarm',
          op: 'swarm_register_tab',
          swarm_id: id.swarm_id,
          worker_name: id.worker_name,
          name: id.worker_name,
          ...(id.nonce ? { nonce: id.nonce } : {}),
          route,
          chat_route: route,
          ...(runInfo.run_id ? { run_id: runInfo.run_id } : {}),
          ...(id.gem_id ? { gem_id: id.gem_id } : {})
        });
        if (!ownsMember(id)) return { ok:false, teardown:true };
        if (res?.teardown || res?.killed) teardown();
        if (res && res.ok !== false) {
          const member = (res.member && typeof res.member === 'object') ? res.member : {};
          const nextWorkspace = res.workspace_mode ?? res.workspace ?? member.workspace_mode ?? member.workspace ?? identity.workspace_mode;
          const nextOwned = res.owned_paths ?? member.owned_paths ?? identity.owned_paths;
          const nextBrief = typeof res.brief === 'string' && res.brief.trim()
            ? res.brief
            : (typeof member.brief === 'string' && member.brief.trim() ? member.brief : identity.brief);
          const nextBriefSeq = Number(res.brief_seq ?? member.brief_seq ?? identity.brief_seq) || 0;
          const nextGemId = (typeof res.gem_id === 'string' && res.gem_id.trim())
            || (typeof member.gem_id === 'string' && member.gem_id.trim())
            || identity.gem_id
            || parseGemIdFromPath(route);
          const nextRole = res.role || member.role || identity.role;
          const prevSeen = Number(identity.last_seq_seen) || 0;
          const memberSeen = Number(member.last_seq_seen) || 0;
          identity = normalizeIdentity({
            ...identity,
            role: nextRole,
            workspace_mode: nextWorkspace,
            project_root: res.project_root ?? identity.project_root,
            worktree_path: member.worktree_path ?? res.worktree_path ?? identity.worktree_path,
            board_project_root: res.board_project_root ?? res.board?.project_root ?? identity.board_project_root,
            preferred_model: res.preferred_model ?? identity.preferred_model,
            owned_paths: nextOwned,
            gem_id: nextGemId,
            brief: nextBrief,
            brief_seq: nextBriefSeq,
            last_seq_seen: Math.max(prevSeen, memberSeen),
            registered: true
          });
          persistIdentity();
          if (typeof member.soft_stopped === 'boolean') setSoftStopped(member.soft_stopped, member.control_version);
          startHeartbeat();
          if (Array.isArray(res.recent_posts) && res.recent_posts.length && identity.brief_sent) {
            for (const p of res.recent_posts) {
              if (Number(p?.seq) > (identity.last_seq_seen || 0)) pendingWakePosts.set(Number(p.seq), p);
            }
          }
          if (identity && !identity.brief_sent && identity.brief && engineHooks) {
            void deliverRegisteredBrief();
          }
        }
        return res || { ok: false, error: 'sw_unavailable' };
      })().finally(() => {
        registerPromise = null;
      });
      return registerPromise;
    }

    async function acquireSubmitSlot(opts = {}) {
      if (softStopped || (killed && !identity && opts.reason === 'swarm_auto')) {
        return {ok:false, granted:false, reason:softStopped ? 'soft_stopped' : 'swarm_killed'};
      }
      const epoch = submissionEpoch;
      const activeSwarm = isSwarmActive();
      const underBackoff = globalBackoffUntil > nowFn();
      if (!activeSwarm && !underBackoff && opts.force !== true) {
        return { ok: true, granted: true, bypassed: true, wait_ms: 0 };
      }
      const id = getIdentity();
      if (opts.signal?.aborted) return {ok:false, granted:false, cancelled:true};
      const waitId = nowFn().toString(36) + '-' + (++waitSerial);
      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        void sendRuntimeMessage({type:'gemini-office:swarm',op:'swarm_cancel_wait',wait_id:waitId}).catch(()=>{});
      };
      slotWaits.set(waitId,cancel);
      opts.signal?.addEventListener('abort',cancel,{once:true});
      let res;
      try {
        res=await sendRuntimeMessage({
          type:'gemini-office:swarm',op:'swarm_submit_slot',wait_id:waitId,
          priority:!id && coordinatorMeta?.swarm_id ? 'coordinator' : 'normal',
          swarm_id:id?.swarm_id || coordinatorMeta?.swarm_id || '',
          worker_name:id?.worker_name || (coordinatorMeta?.swarm_id ? 'coordinator' : ''),
          reason:String(opts.reason || 'submit'),
          ...(opts.non_blocking===true ? {non_blocking:true} : {}),
          max_wait_ms:opts.max_wait_ms ?? 12000
        });
      } finally {
        slotWaits.delete(waitId);
        opts.signal?.removeEventListener('abort',cancel);
      }
      if (res?.slot_id) activeSlots.add(res.slot_id);
      if (cancelled || epoch !== submissionEpoch) {
        if (res?.slot_id) await releaseSubmitSlot({slot_id:res.slot_id, ok:false});
        return {ok:false, granted:false, cancelled:true, reason:cancelled ? 'cancelled' : killed ? 'swarm_killed' : 'soft_stopped'};
      }
      if (!res || (res.granted !== false && !(res.granted && res.slot_id))) {
        return {ok:false,granted:false,reason:'governor_unavailable',retry_after_ms:3000};
      }
      if (Number.isFinite(Number(res.backoff_until)) && Number(res.backoff_until) > globalBackoffUntil) {
        globalBackoffUntil = Number(res.backoff_until);
      }
      return res;
    }

    async function releaseSubmitSlot(info = {}) {
      const slotId = info.slot_id;
      if (!activeSlots.delete(slotId)) return { ok:true, released:false };
      const res = await sendRuntimeMessage({
        type: 'gemini-office:swarm',
        op: 'swarm_release_slot',
        slot_id: slotId,
        ok: info.ok !== false,
        status: Number(info.status) || 200
      });
      return res || { ok: true, released: true };
    }

    async function report429(info = {}) {
      const at = Number(info.at) || nowFn();
      if (at <= last429ReportedAt + 500 && last429ReportedAt > 0) {
        return { ok: true, deduped: true };
      }
      last429ReportedAt = at;
      const id = getIdentity();
      const slotId = info.slot_id;
      activeSlots.delete(slotId);
      const res = await sendRuntimeMessage({
        type: 'gemini-office:swarm',
        op: 'swarm_report_429',
        swarm_id: id?.swarm_id || coordinatorMeta?.swarm_id || '',
        worker_name: id?.worker_name || (coordinatorMeta?.swarm_id ? 'coordinator' : ''),
        slot_id: slotId || undefined,
        status: Number(info.status) || 429,
        route: String(info.route || getLocation()?.pathname || '/')
      });
      if (Number.isFinite(Number(res?.backoff_until))) {
        globalBackoffUntil = Math.max(globalBackoffUntil, Number(res.backoff_until));
      } else {
        globalBackoffUntil = Math.max(globalBackoffUntil, nowFn() + 30000);
      }
      return res || { ok: true, backoff_until: globalBackoffUntil };
    }

    function retryDeniedSlot(slot) {
      if (slotRetry || killed || softStopped || slot.cancelled) return;
      const delay=Math.min(slot.retry_after_ms || 3000,10000);
      slotRetry=(engineHooks?.scheduleRetry || setTimer)(() => {
        slotRetry=null;
        onTurnIdle();
      },delay);
    }

    function waitBriefChange(ms) {
      return new Promise(resolve => {
        const root=globalThis.document?.documentElement;
        let timer,observer;
        const wake=()=>{
          briefWakes.delete(wake);clearTimer(timer);observer?.disconnect();resolve();
        };
        briefWakes.add(wake);
        if(root&&typeof MutationObserver==='function'){
          observer=new MutationObserver(wake);
          observer.observe(root,{subtree:true,childList:true,attributes:true,
            attributeFilter:['disabled','aria-disabled','contenteditable','data-go-native-phase','data-go-native-live']});
        }
        timer=setTimer(wake,ms);
      });
    }

    function wakeBrief() {
      for(const wake of [...briefWakes])wake();
    }
    async function reportBriefFailure(reason) {
      const id=getIdentity();
      if (!id?.registered || softStopped) return;
      if (reason!=='hidden_submit_failed') identity.brief_sent=false;
      identity.brief_failed=true;
      persistIdentity();
      const text=reason==='worker_model_unavailable'
        ? '@coordinator [worker_model_unavailable] 无法确认指定模型「'+id.preferred_model+'」，当前为「'+(engineHooks.currentModel?.()||'未识别')+'」，首条消息未发送。请检查当前账号的模型权限和设置。'
        : reason==='hidden_submit_failed'
          ? '@coordinator [hidden_submit_failed] 首轮提交未获确认（hidden_submit_failed），请核对工作标签页。'
          : '@coordinator [brief_delivery_failed] 首轮简报连续三次未能提交（'+reason+'），请核对工作标签页。';
      const [,post]=await Promise.allSettled([
        sendHeartbeat({state:'blocked',stop_reason:reason}),
        sendRuntimeMessage({type:'gemini-office:swarm',op:'swarm_post',swarm_id:id.swarm_id,from:id.worker_name,kind:'blocker',text})
      ]);
      return post.status==='fulfilled' && post.value?.ok===true;
    }
    function deliverRegisteredBrief() {
      if(recoveryTask||briefAttempts)return briefAttempts;
      const id=getIdentity(),epoch=submissionEpoch;
      const current=()=>ownsMember(id)&&!softStopped&&!killed&&!pageHidden&&submissionEpoch===epoch;
      if(!id?.registered||id.brief_sent||id.brief_failed||!id.brief||!current())return;
      const attempt=async()=>{
        let result;
        for(const ms of BRIEF_ATTEMPT_MS){
          const deadline=nowFn()+ms;
          try{result=await deliverBrief({max_wait_ms:ms});}
          catch(err){result={ok:false,reason:String(err?.message||err)};}
          if(!current()||result.ok)return result;
          if(result.reason==='worker_model_unavailable' && engineHooks.currentModel?.())break;
          if(ms!==BRIEF_ATTEMPT_MS.at(-1)){
            while(current()&&nowFn()<deadline)await waitBriefChange(deadline-nowFn());
            if(!current())return result;
          }
        }
        await reportBriefFailure(result.reason==='worker_model_unavailable'?result.reason:'brief_delivery_failed');
        return result;
      };
      briefAttempts=attempt().finally(()=>{briefAttempts=null;syncBoot();});
      return briefAttempts;
    }

    async function deliverBrief(opts = {}) {
      if (softStopped) return {ok:false, reason:'soft_stopped'};
      const id = getIdentity();
      if (!id) return { ok: false, reason: 'not_swarm_worker' };
      if (briefDeliveryPromise) return briefDeliveryPromise;
      if (id.brief_sent && opts.force !== true) return { ok: true, already_sent: true };
      if (!id.brief) return { ok: false, reason: 'no_brief' };
      if (!engineHooks || typeof engineHooks.submitPrompt !== 'function') {
        return { ok: false, reason: 'engine_not_attached' };
      }
      const epoch=submissionEpoch;
      const current=()=>!killed&&!pageHidden&&!softStopped&&epoch===submissionEpoch&&ownsMember(id);
      briefDeliveryPromise = (async () => {
        const maxWait = Number.isFinite(Number(opts.max_wait_ms)) ? Number(opts.max_wait_ms) : BRIEF_WAIT_MAX_MS;
        const pollMs = Number.isFinite(Number(opts.poll_ms)) ? Number(opts.poll_ms) : BRIEF_WAIT_POLL_MS;
        const deadline = nowFn() + Math.max(0, maxWait);
        while (nowFn() < deadline) {
          if (!current()) return {ok:false, reason:'worker_interrupted'};
          if (!identity || (identity.brief_sent && opts.force !== true)) {
            return { ok: true, already_sent: true };
          }
          const ready = typeof engineHooks.isReady === 'function' ? Boolean(engineHooks.isReady()) : true;
          const busy = typeof engineHooks.isBusy === 'function' ? Boolean(engineHooks.isBusy()) : false;
          if (ready && !busy) break;
          await waitBriefChange(Math.min(Math.max(1,pollMs),deadline-nowFn()));
        }
        if(!current())return {ok:false,reason:'worker_interrupted'};
        if (!identity || (identity.brief_sent && opts.force !== true)) {
          return { ok: true, already_sent: true };
        }
        const readyNow = typeof engineHooks.isReady === 'function' ? Boolean(engineHooks.isReady()) : true;
        const busyNow = typeof engineHooks.isBusy === 'function' ? Boolean(engineHooks.isBusy()) : false;
        if (!readyNow || busyNow) {
          return { ok: false, reason: busyNow ? 'engine_busy' : 'engine_not_ready' };
        }
        const promptText = buildWorkerBriefPrompt(identity);
        if (!promptText) return { ok: false, reason: 'empty_brief' };
        const modelLabels = id.preferred_model && await engineHooks.matchWorkerModel?.(id.preferred_model);
        if (!current()) return {ok:false,reason:'worker_interrupted'};
        if (id.preferred_model && !modelLabels) return {ok:false,reason:'worker_model_unavailable'};
        if (opts.retryFailed && !engineHooks.prepareBriefRetry?.(promptText, true)) {
          return {ok:false,reason:'retry_draft_changed'};
        }
        // Mark brief_sent atomically right before zero-focus submit so SPA reload cannot double-send.
        briefSubmitting = true;
        identity.brief_sent = true;
        identity.brief_failed = false;
        if (identity.brief_seq > identity.last_seq_seen) {
          identity.last_seq_seen = identity.brief_seq;
        }
        persistIdentity();
        try {
          const submitRes = await engineHooks.submitPrompt(promptText, {
            skipFocus: true,
            swarmBrief: true,
            modelLabels
          });
          if (submitRes?.ok !== true) {
            if (ownsMember(id)) identity.brief_sent = false;
            persistIdentity();
            return { ok: false, reason: submitRes?.reason || 'submit_failed', submitRes };
          }
          return { ok: true, dispatched: true, prompt: promptText };
        } catch (err) {
          if (ownsMember(id)) identity.brief_sent = false;
          persistIdentity();
          return { ok: false, reason: String(err?.message || err || 'submit_error') };
        }
      })().finally(() => {
        briefSubmitting = false;syncBoot();
        briefDeliveryPromise = null;
      });
      return briefDeliveryPromise;
    }

    function advanceSeqWatermark(targetSwarmId, maxSeq) {
      const seq = Number(maxSeq);
      if (!Number.isFinite(seq) || seq <= 0) return;
      if (identity && (!targetSwarmId || identity.swarm_id === targetSwarmId)) {
        if (seq > (identity.last_seq_seen || 0)) {
          identity.last_seq_seen = Math.floor(seq);
          persistIdentity();
        }
      } else if (coordinatorMeta && (!targetSwarmId || coordinatorMeta.swarm_id === targetSwarmId)) {
        if (seq > (coordinatorMeta.last_seq_seen || 0)) {
          coordinatorMeta.last_seq_seen = Math.floor(seq);
          persistCoordinatorMeta();
        }
      }
    }

    async function flushPendingWakePosts() {
      if (softStopped) return {ok:false, deferred:true, reason:'soft_stopped'};
      if (wakeFlushPromise) return wakeFlushPromise;
      if (!pendingWakePosts.size) return { ok: true, flushed: 0 };
      if (identity && (!identity.brief_sent || identity.brief_failed || briefSubmitting))
        return {ok:false, deferred:true, reason:'brief_pending'};
      if (!engineHooks || typeof engineHooks.submitPrompt !== 'function') {
        return { ok: false, deferred: true, reason: 'engine_not_attached' };
      }
      const ready = typeof engineHooks.isReady === 'function' ? Boolean(engineHooks.isReady()) : true;
      const busy = typeof engineHooks.isBusy === 'function' ? Boolean(engineHooks.isBusy()) : false;
      if (!ready || busy) {
        return { ok: false, deferred: true, reason: busy ? 'engine_busy' : 'engine_not_ready' };
      }
      wakeFlushPromise = (async () => {
        const ctx = identity || (coordinatorMeta ? { swarm_id: coordinatorMeta.swarm_id, worker_name: 'coordinator', last_seq_seen: coordinatorMeta.last_seq_seen } : null);
        if (!ctx) {
          pendingWakePosts.clear();
          return { ok: false, reason: 'no_swarm_context' };
        }
        const queued = [...pendingWakePosts.values()];
        const formatted = formatIncrementalWakeText(queued, ctx);
        if (!formatted.count || !formatted.text) {
          pendingWakePosts.clear();
          return { ok: true, flushed: 0 };
        }
        const slot = await acquireSubmitSlot({ reason: 'wake' });
        if (slot?.granted === false) {
          retryDeniedSlot(slot);
          return { ok: false, deferred: true, reason: 'slot_denied' };
        }
        const consumedSeqs = formatted.posts.map(p => Number(p.seq));
        try {
          const submitRes = await engineHooks.submitPrompt(formatted.text, {
            skipFocus: true,
            swarmWake: true,
            slotAcquired: true, slotId: slot.slot_id, slotExpiresAt: slot.expires_at, slotWaitMs: slot.waited_ms ?? slot.wait_ms
          });
          if (submitRes?.ok !== true) {
            await releaseSubmitSlot({ slot_id:slot.slot_id, ok:false }).catch(() => {});
            return { ok: false, deferred: true, reason: submitRes?.reason || 'submit_failed' };
          }
          for (const s of consumedSeqs) pendingWakePosts.delete(s);
          advanceSeqWatermark(ctx.swarm_id, formatted.maxSeq);
          return { ok: true, flushed: formatted.count, maxSeq: formatted.maxSeq, text: formatted.text };
        } catch (err) {
          await releaseSubmitSlot({ slot_id:slot.slot_id, ok:false }).catch(() => {});
          return { ok: false, deferred: true, reason: String(err?.message || err || 'submit_error') };
        }
      })().finally(() => {
        wakeFlushPromise = null;
      });
      return wakeFlushPromise;
    }

    function onWatchSettled(event, _owner) {
      if (!event || typeof event !== 'object') return null;
      const isSwarmWatch = event.kind === 'swarm_board' || event.result?.swarm_id || event.swarm_id;
      if (!isSwarmWatch) return null;
      const res = (event.result && typeof event.result === 'object') ? event.result : event;
      const swarmId = String(res.swarm_id || event.swarm_id || identity?.swarm_id || coordinatorMeta?.swarm_id || '').trim();
      if(swarmId!==(identity?.swarm_id||coordinatorMeta?.swarm_id))return null;
      const rawPosts = Array.isArray(res.posts) ? res.posts : (Array.isArray(event.posts) ? event.posts : []);
      const ctx = identity && (!swarmId || identity.swarm_id === swarmId)
        ? identity
        : { swarm_id: swarmId, worker_name: res.worker_name || res.agent_id || 'coordinator', last_seq_seen: coordinatorMeta?.last_seq_seen || 0 };
      const formatted = formatIncrementalWakeText(rawPosts, ctx);
      const headSeq = Math.max(
        formatted.maxSeq,
        Number(res.head_seq) || 0,
        Number(res.latest_seq) || 0,
        Number(res.trigger_seq) || 0,
        Number(event.head_seq) || 0
      );
      const deliveredSeqs = new Set();
      for (const p of normalizePostList(rawPosts)) {
        const s = Number(p?.seq);
        if (Number.isFinite(s) && s > 0) deliveredSeqs.add(s);
      }
      const hasUndeliveredQueued = [...pendingWakePosts.keys()].some(s => s <= headSeq && !deliveredSeqs.has(s));
      let deliveredMaxSeq = rawPosts.length > 0
        ? formatted.maxSeq
        : (hasUndeliveredQueued ? 0 : headSeq);
      if (deliveredMaxSeq > 0 && pendingWakePosts.size > 0) {
        for (const s of pendingWakePosts.keys()) {
          if (s <= deliveredMaxSeq && !deliveredSeqs.has(s)) {
            deliveredMaxSeq = Math.min(deliveredMaxSeq, Math.max(0, s - 1));
          }
        }
      }
      if (deliveredMaxSeq > 0) advanceSeqWatermark(swarmId, deliveredMaxSeq);
      // Drop only queued wake posts actually delivered in rawPosts.
      for (const s of deliveredSeqs) {
        pendingWakePosts.delete(s);
      }
      return {
        swarm_id: swarmId,
        max_seq: deliveredMaxSeq,
        count: formatted.count,
        wake_text: formatted.text
      };
    }

    async function handleWakeEvent(ev) {
      if (killed) return {ok:false, ignored:true, reason:'swarm_killed'};
      if (!ev || typeof ev !== 'object') return { ok: false, ignored: true };
      const swarmId = String(ev.swarm_id || '').trim();
      const targetWorker = String(ev.worker_name || ev.agent_id || ev.name || '').trim().toLowerCase();
      const curId = getIdentity();
      if (curId) {
        if (swarmId && swarmId !== curId.swarm_id) return { ok: false, ignored: true, reason: 'swarm_mismatch' };
        if (targetWorker && targetWorker !== 'all' && targetWorker !== curId.worker_name) {
          return { ok: false, ignored: true, reason: 'worker_mismatch' };
        }
      } else if (coordinatorMeta) {
        if (swarmId && swarmId !== coordinatorMeta.swarm_id) return { ok: false, ignored: true, reason: 'swarm_mismatch' };
        if(targetWorker&&!['coordinator','all'].includes(targetWorker))return {ok:false,ignored:true,reason:'worker_mismatch'};
      } else if (swarmId && (!targetWorker || targetWorker === 'coordinator')) {
        coordinatorMeta = { swarm_id: swarmId, last_seq_seen: Math.max(0, Number(ev.since_seq) || 0) };
        persistCoordinatorMeta();
      } else {
        return { ok: false, ignored: true, reason: 'no_matching_context' };
      }

      // If an active waiting_external watch owns this wakeup, let watch-event (async_job) resolve the tool receipt cleanly.
      const watchId = typeof ev.watch_id === 'string' ? ev.watch_id : '';
      const concrete=/^\/(?:u\/\d+\/)?(?:app\/[\w-]+|gem\/[\w-]+\/[\w-]+)\/?$/.test(getLocation()?.pathname||'');
      if (watchId && concrete && engineHooks?.hasActiveWatch?.(watchId)) {
        return { ok: true, delegated_to_watch: true, watch_id: watchId };
      }

      const posts = normalizePostList(ev.posts || (ev.post ? [ev.post] : []));
      const watermark = curId ? (curId.last_seq_seen || 0) : (coordinatorMeta?.last_seq_seen || 0);
      let added = 0;
      for (const p of posts) {
        if (Number(p.seq) > watermark) {
          pendingWakePosts.set(Number(p.seq), p);
          added++;
        }
      }
      if (!added) return { ok: true, stale: true, count: 0 };
      engineHooks?.syncWake?.();
      return flushPendingWakePosts();
    }

    let recoveryTask = null;
    function recoverMember(msg) {
      if (!ownsMember(msg) || killed || softStopped) return Promise.resolve({ok:false,reason:'member_unavailable'});
      if (recoveryTask) return recoveryTask;
      const id=identity;
      recoveryTask=(async()=>{
        submissionEpoch++;
        cancelSubmissions();
        await Promise.allSettled([briefDeliveryPromise,briefAttempts]);
        if (!ownsMember(id)||softStopped) return {ok:false,reason:'member_unavailable'};
        if (identity.brief_sent && !identity.brief_failed) return {ok:true,released:true,already_sent:true};
        const retryFailed=identity.brief_failed&&identity.brief_sent;
        if (retryFailed && !engineHooks?.prepareBriefRetry?.(buildWorkerBriefPrompt(identity),false))
          return {ok:false,reason:'retry_draft_changed'};
        const result=await deliverBrief({force:true,max_wait_ms:0,retryFailed});
        if(result.dispatched)await sendHeartbeat({state:'working'});
        return {ok:result.ok,dispatched:!!result.dispatched,reason:result.reason};
      })().finally(()=>{recoveryTask=null;});
      return recoveryTask;
    }
    function handleSwMessage(msg) {
      if (!msg || typeof msg !== 'object') return false;
      const ev = msg.event || msg;
      if (msg.type === 'gemini-office:swarm-kill' || msg.type === 'gemini-office:swarm-soft-stop' ||
          msg.type === 'gemini-office:swarm-heartbeat-probe' ||
          (msg.type === 'gemini-office:swarm-board-event' && (ev.kind === 'kill' || ev.kind === 'swarm_closed' || ev.status === 'killed'))) {
        const name = ev.worker_name || ev.member || ev.name;
        if (!identity && coordinatorMeta?.swarm_id && coordinatorMeta.swarm_id === ev.swarm_id &&
            (msg.type === 'gemini-office:swarm-kill' || ev.kind === 'swarm_closed' || ev.status === 'killed' || !name || name === 'all')) {
          coordinatorMeta = null;
          persistCoordinatorMeta();
          return true;
        }
        if (!identity || identity.swarm_id !== ev.swarm_id || (name && name !== 'all' && name !== identity.worker_name) ||
            (ev.nonce && ev.nonce !== identity.nonce)) return false;
        if (msg.type === 'gemini-office:swarm-soft-stop') setSoftStopped(ev.resume !== true, ev.control_version);
        else if (msg.type === 'gemini-office:swarm-heartbeat-probe') void sendHeartbeat().catch(() => {});
        else teardown();
        return true;
      }
      if (msg.type === 'gemini-office:swarm-wake') {
        if (ev?.ephemeral_subagent && !identity) return true;
        void handleWakeEvent(msg.event || msg).catch(() => {});
        return true;
      }
      if (msg.type === 'gemini-office:swarm-board-event') {
        // Passive board update notification; only wake if explicit posts targeting us are attached.
        const ev = msg.event || msg;
        if (ev?.ephemeral_subagent && !identity) return true;
        if (coordinatorMeta?.swarm_id===ev.swarm_id&&ev.member&&ev.member!=='coordinator'&&
            (ev.kind==='member_stopped'||['done','blocked','completed','stopped','killed'].includes(ev.member_state||ev.post?.kind))){
          const post=ev.post||{from:ev.member,kind:ev.member_state||'stopped',seq:ev.seq,text:'@'+ev.member+' '+(ev.member_state||'已停止')};
          void handleWakeEvent({swarm_id:ev.swarm_id,worker_name:'coordinator',posts:[post]}).catch(()=>{});
        }else if (Array.isArray(ev?.posts) && ev.posts.length) {
          void handleWakeEvent(ev).catch(() => {});
        }
        return true;
      }
      return false;
    }

    function observeToolReceipt(call, input, parsedReceipt) {
      if (!call || call.name !== 'office.swarm' || !parsedReceipt || typeof parsedReceipt !== 'object') return;
      if (parsedReceipt.ok === false) return;
      const action = String(input?.action || '').trim().toLowerCase();
      const swarmId = String(parsedReceipt.swarm_id || input?.swarm_id || '').trim();
      if (action === 'kill' && !input?.name && coordinatorMeta?.swarm_id === swarmId) {
        cancelSubmissions();
        coordinatorMeta = null;
        pendingWakePosts.clear();
        persistCoordinatorMeta();
      }
      if (action === 'create' && swarmId && !identity) {
        coordinatorMeta = {
          swarm_id: swarmId,
          last_seq_seen: Math.max(0, Number(parsedReceipt.head_seq) || Number(parsedReceipt.seq) || 0)
        };
        persistCoordinatorMeta();
        return;
      }
      if (action !== 'read' && action !== 'wait' && action !== 'post_and_wait') return;
      const posts = Array.isArray(parsedReceipt.posts) ? parsedReceipt.posts : [];
      if (!posts.length) return;
      let maxSeq = 0;
      for (const p of posts) {
        const s = Number(p?.seq);
        if (Number.isFinite(s) && s > 0) {
          pendingWakePosts.delete(s);
          if (s > maxSeq) maxSeq = s;
        }
      }
      if (pendingWakePosts.size > 0 && maxSeq > 0) {
        const minPending = Math.min(...pendingWakePosts.keys());
        if (maxSeq >= minPending) maxSeq = Math.max(0, minPending - 1);
      }
      if (maxSeq > 0) advanceSeqWatermark(swarmId, maxSeq);
    }

    function onTurnIdle() {
      if (softStopped || slotRetry!=null) return;
      if (identity && !identity.brief_sent && !identity.brief_failed && identity.brief) {
        void deliverRegisteredBrief();
        return;
      }
      if (pendingWakePosts.size > 0) {
        void flushPendingWakePosts().catch(() => {});
      }
    }

    function attachEngine(hooks) {
      engineHooks = hooks && typeof hooks === 'object' ? hooks : null;
      const id = getIdentity();
      if (pendingAbort && engineHooks?.abortSwarmRun) {
        pendingAbort = false;
        void Promise.resolve(engineHooks.abortSwarmRun('swarm_killed')).catch(() => {});
      }
      if (id && softStopped) void Promise.resolve(engineHooks?.softStop?.({resume:false, reason:'swarm_soft_stop'})).catch(() => {});
      if (id) {
        void registerTab().then(() => {
          if (identity && !identity.brief_sent && identity.brief) {
            void deliverRegisteredBrief();
          } else if (pendingWakePosts.size > 0) {
            void flushPendingWakePosts().catch(() => {});
          }
        }).catch(() => {});
      }
      return Boolean(id);
    }

    function clearIdentity() {
      stopHeartbeat();
      softStopped = false;
      identity = null;
      coordinatorMeta = null;
      pendingWakePosts.clear();
      cancelSubmissions();
      persistIdentity();
      persistCoordinatorMeta();
    }

    function stop() {
      pageHidden=true;submissionEpoch++;syncBoot();
      stopHeartbeat();
      cancelSubmissions();
    }

    function cancelSubmissions() {
      wakeBrief();
      if(slotRetry!=null){(engineHooks?.clearRetry || clearTimer)(slotRetry);slotRetry=null;}
      for (const cancel of slotWaits.values()) cancel();
      for (const slot_id of activeSlots) void releaseSubmitSlot({slot_id,ok:false}).catch(()=>{});
    }

    // Immediately claim and scrub #go-swarm=<swarmId>:<workerName>:<nonce> at document_start.
    claimFromLocation();
    if(!deps.getLocation)globalThis.addEventListener?.('gemini-office:native-phase',syncBoot);

    return {
      SWARM_IDENTITY_STORAGE_KEY,
      SWARM_COORDINATOR_STORAGE_KEY,
      SWARM_HASH_RE,
      parseSwarmHash,
      claimFromLocation,
      getIdentity,
      isSwarmWorker,
      isSwarmActive,
      needsRunWake: () => !killed&&!softStopped&&!pageHidden&&Boolean(
        identity&&!identity.brief_failed&&(!identity.brief_sent||briefSubmitting||pendingWakePosts.size)||
        coordinatorMeta?.swarm_id&&pendingWakePosts.size),
      async canRetrySubmit() {
        if (killed || softStopped || globalBackoffUntil>nowFn()) return false;
        const res=await sendRuntimeMessage({type:'gemini-office:swarm',op:'swarm_governor_status'});
        return res?.ok===true && !(res.backoff_until>nowFn());
      },
      reportBriefFailure,
      reportHiddenSubmitFailure: () => reportBriefFailure('hidden_submit_failed'),
      getSwarmContext,
      getToolContext,
      registerTab,
      notifyRunBound: binding => sendHeartbeat(binding).catch(() => {}),
      syncTelemetry: () => sendHeartbeat({}).catch(() => {}),
      onRunWake: () => { wakeBrief();onTurnIdle();void sendHeartbeat().catch(() => {}); },
      onPageShow: () => { pageHidden=false;syncBoot();if (identity) { startHeartbeat();onTurnIdle();void sendHeartbeat({}).catch(() => {}); } },
      isSoftStopped: () => softStopped,
      isKilled: () => killed,
      getSubmissionEpoch: () => submissionEpoch,
      buildWorkerBriefPrompt,
      formatIncrementalWakeText,
      deliverBrief,
      handleWakeEvent,
      handleSwMessage,
      recoverMember,
      onWatchSettled,
      observeToolReceipt,
      onTurnIdle,
      acquireSubmitSlot,
      releaseSubmitSlot,
      report429,
      attachEngine,
      clearIdentity,
      stop
    };
  }

  const defaultClient = create();
  if (typeof globalThis.addEventListener === 'function') {
    try {
      globalThis.addEventListener('pagehide', () => { defaultClient.stop(); }, { once: false });
      globalThis.addEventListener('pageshow', () => { defaultClient.onPageShow(); });
    } catch {}
  }

  globalThis.GeminiOfficeSwarmClient = Object.freeze({
    ...defaultClient,
    create,
    SWARM_IDENTITY_STORAGE_KEY,
    SWARM_COORDINATOR_STORAGE_KEY,
    SWARM_HASH_RE,
    parseSwarmHash,
    buildWorkerBriefPrompt,
    formatIncrementalWakeText
  });
})();
