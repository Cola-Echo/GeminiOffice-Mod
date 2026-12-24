import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {killProcessTree,resolveDirectPython} from './read-worker.mjs';
import {listenForPtyApproval} from './pty-approval-pipe.mjs';

export const DEFAULT_PTY_TIMEOUT_MS = 92_000;
export const MAX_PTY_TIMEOUT_MS = 595_000;
export const MAX_CONCURRENT_GLOBAL = 32;
export const MAX_CONCURRENT_PER_SESSION = 8;
export const RESERVED_CONTROL_SLOTS = 2;
export const DEFAULT_PTY_SHARDS = 4;

const PTY_CONTROL_ACTIONS = new Set(['list', 'status', 'logs', 'stop', 'resize']);
const TOMBSTONE_TTL_MS = 60_000;
export function isPtyControlOp(name, args) {
  if (name === 'cancel_session_op' || name === 'resume_pty_approval' || name === 'pty_worker_usage') return true;
  if (name === 'exec_pty') {
    const act = String(args?.action || '').trim().toLowerCase();
    if (PTY_CONTROL_ACTIONS.has(act)) return true;
  }
  return false;
}

function resolvePtySessionKey(args) {
  const a = args && typeof args === 'object' ? args : {};
  const candidates = [a._chat_session_id, a.chat_session_id, a._run_id, a.run_id, a.session_id, a.process_id];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return 'default';
}

export function createPtyWorker(py, script, options = {}) {
  let child = null, stopped = false, diagnostic = Buffer.alloc(0);
  let approvals;
  let parts = [], frameBytes = 0;
  let discarding = false;
  let overflowHead = Buffer.alloc(0);
  let overflowTail = Buffer.alloc(0);
  const controlQueue = [];
  const dataQueue = [];
  const inFlight = new Map();
  const inFlightOrder = [];
  const ceiling = Number.isFinite(options?.maxFrameBytes) && options.maxFrameBytes > 0
    ? Math.round(options.maxFrameBytes)
    : 8 * 1024 * 1024;
  const maxConcurrent = Number.isFinite(options?.maxConcurrent) && options.maxConcurrent > 0
    ? Math.round(options.maxConcurrent)
    : MAX_CONCURRENT_GLOBAL;
  const maxConcurrentPerSession = Number.isFinite(options?.maxConcurrentPerSession) && options.maxConcurrentPerSession > 0
    ? Math.round(options.maxConcurrentPerSession)
    : MAX_CONCURRENT_PER_SESSION;
  const reservedControlSlots = Number.isFinite(options?.reservedControlSlots) && options.reservedControlSlots >= 0
    ? Math.round(options.reservedControlSlots)
    : RESERVED_CONTROL_SLOTS;
  const callTimeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
    ? Math.min(MAX_PTY_TIMEOUT_MS, Math.round(options.timeoutMs))
    : DEFAULT_PTY_TIMEOUT_MS;
  let protocolMode = 'unknown'; // 'unknown' | 'multiplex' | 'fifo'
  const idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60_000;
  const maxRssBytes = options.maxRssBytes ?? 512 * 1024 * 1024;
  let activePtyCount = null, usageSeq = 0, rssBytes = 0, idleTimer = null;
  let tombstoneTimer = null;
  let pendingApprovals = 0;

  function pruneTombstones() {
    clearTimeout(tombstoneTimer);
    tombstoneTimer = null;
    const now = Date.now();
    let nextExpiry = Infinity;
    for (const [id, entry] of inFlight) {
      if (!entry.discarded) continue;
      const expiry = entry.discardedAt + TOMBSTONE_TTL_MS;
      if (expiry <= now || inFlight.size > 256) {
        if (protocolMode === 'fifo') {
          // An untagged late reply could otherwise complete the next caller.
          retire(Object.assign(new Error('终端请求超时'), {code: 'ETIMEDOUT'}), true);
          return;
        }
        removeInFlight(id);
      } else {
        nextExpiry = Math.min(nextExpiry, expiry);
      }
    }
    if (Number.isFinite(nextExpiry)) {
      tombstoneTimer = setTimeout(pruneTombstones, nextExpiry - now);
      tombstoneTimer.unref?.();
    }
  }

  function updateIdleTimer() {
    clearTimeout(idleTimer);
    pruneTombstones();
    if (!child || stopped || liveInFlightCounts().total || controlQueue.length || dataQueue.length) return;
    if (activePtyCount === null && protocolMode !== 'multiplex') return;
    const proc = child;
    idleTimer = setTimeout(() => {
      if (child !== proc || liveInFlightCounts().total || controlQueue.length || dataQueue.length) return;
      if (activePtyCount === 0 && !pendingApprovals) retire();
      else {
        // A background command may have exited since its last poll. Recheck on this shard.
        call('pty_worker_usage', {}, undefined, proc).catch(() => {});
      }
    }, activePtyCount === 0 && !pendingApprovals && rssBytes >= maxRssBytes ? 0 : idleTimeoutMs);
    idleTimer.unref?.();
  }

  function failAll(error, preserveQueue = false) {
    clearTimeout(tombstoneTimer);
    tombstoneTimer = null;
    for (const entry of [...inFlight.values()]) {
      inFlight.delete(entry.reqId);
      entry.finish(error);
    }
    inFlightOrder.length = 0;
    if (preserveQueue) return;
    for (const item of controlQueue.splice(0)) {
      item.signal?.removeEventListener('abort', item.cancel);
      item.reject(error);
    }
    for (const item of dataQueue.splice(0)) {
      item.signal?.removeEventListener('abort', item.cancel);
      item.reject(error);
    }
  }

  function resetFrameState() {
    parts = [];
    frameBytes = 0;
    discarding = false;
    overflowHead = Buffer.alloc(0);
    overflowTail = Buffer.alloc(0);
  }

  function extractReqIdFromSnippets(...bufs) {
    for (const buf of bufs) {
      if (!buf || !buf.length) continue;
      const m = /"_req_id"\s*:\s*"([^"]+)"/.exec(buf.toString('utf8'));
      if (m) return m[1];
    }
    return null;
  }

  function finishOverflow() {
    const head = overflowHead;
    const tail = overflowTail;
    resetFrameState();
    const err = Object.assign(new Error('终端回执超出上限'), { code: 'EOVERFLOW' });
    const rid = extractReqIdFromSnippets(head, tail);
    let matched = null;
    if (rid) {
      protocolMode = 'multiplex';
      matched = removeInFlight(rid);
    } else if (protocolMode === 'fifo' && inFlightOrder.length > 0) {
      matched = removeInFlight(inFlightOrder[0]);
    } else if (inFlightOrder.length === 1) {
      matched = removeInFlight(inFlightOrder[0]);
    }
    if (matched && !matched.discarded) {
      matched.finish(err);
    }
    drain();
  }

  function retire(error, preserveQueue = false) {
    const proc = child;
    clearTimeout(idleTimer);
    activePtyCount = null;
    usageSeq = 0;
    pendingApprovals = 0;
    rssBytes = 0;
    options.onShardEmpty?.();
    child = null;
    protocolMode = 'unknown';
    approvals?.close();approvals=null;
    resetFrameState();
    failAll(error || new Error('终端工作进程已关闭'), preserveQueue);
    if (proc) killProcessTree(proc);
    if (preserveQueue) drain();
  }

  function removeInFlight(reqId) {
    const entry = inFlight.get(reqId);
    if (!entry) return null;
    inFlight.delete(reqId);
    const idx = inFlightOrder.indexOf(reqId);
    if (idx >= 0) inFlightOrder.splice(idx, 1);
    return entry;
  }

  function liveInFlightCounts() {
    let total = 0;
    let data = 0;
    let control = 0;
    const dataBySession = new Map();
    for (const entry of inFlight.values()) {
      if (entry.discarded) continue;
      total++;
      if (entry.isControl) {
        control++;
      } else {
        data++;
        const sk = entry.sessionKey || 'default';
        dataBySession.set(sk, (dataBySession.get(sk) || 0) + 1);
      }
    }
    return { total, data, control, dataBySession };
  }

  function nextDispatchableItem() {
    if (protocolMode !== 'multiplex') {
      if (inFlight.size > 0) return null;
      if (controlQueue.length > 0) return controlQueue.shift();
      if (dataQueue.length > 0) return dataQueue.shift();
      return null;
    }
    const counts = liveInFlightCounts();
    // Dedicated non-blocking control lane: always drained ahead of dataQueue,
    // bypassing both per-session (8) and global (32) data caps using reservedControlSlots.
    if (controlQueue.length > 0 && counts.control < maxConcurrent + reservedControlSlots && counts.total < maxConcurrent + reservedControlSlots) {
      return controlQueue.shift();
    }
    if (dataQueue.length > 0 && counts.data < maxConcurrent) {
      for (let i = 0; i < dataQueue.length; i++) {
        const cand = dataQueue[i];
        const sk = cand.sessionKey || 'default';
        if ((counts.dataBySession.get(sk) || 0) < maxConcurrentPerSession) {
          dataQueue.splice(i, 1);
          return cand;
        }
      }
    }
    return null;
  }

  function ensureStarted() {
    if (child && child.exitCode === null && !child.killed && child.stdin?.writable) return child;
    if (child) {
      const stale = child;
      child = null;
      approvals?.close(); approvals = null;
      killProcessTree(stale);
    }
    diagnostic = Buffer.alloc(0);
    resetFrameState();
    protocolMode = 'unknown';
    const owner=randomBytes(32).toString('hex');
    const launch=resolveDirectPython(py,{...process.env,...(options?.env || {}),GEMINI_OFFICE_PTY_OWNER:owner,
      GEMINI_OFFICE_PTY_ANNOUNCE_PROTOCOL:'1'});
    const proc = spawn(launch.executable, ['-I', '-u', '-X', 'utf8', script, '--pty-worker'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],env:launch.env
    });
    child = proc;
    approvals=listenForPtyApproval(owner,(ticket,sig)=>call('resume_pty_approval',ticket,sig,proc),{timeoutMs:callTimeoutMs});
    approvals.ready.catch(()=>{});
    proc.stderr.on('data', chunk => { diagnostic = Buffer.concat([diagnostic, chunk]).subarray(-4096); });
    proc.on('error', err => { if (child === proc) retire(err); });
    proc.on('close', code => {
      if (child === proc) retire(new Error('终端工作进程意外结束 (' + code + ') ' + diagnostic.toString('utf8').slice(-500)));
    });
    proc.stdin.on('error', err => { if (child === proc) retire(err); });
    proc.stdout.on('data', chunk => {
      if (child !== proc) return;
      let start = 0;
      while (child === proc && start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        if (discarding) {
          if (part.length) {
            if (overflowHead.length < 1024) {
              overflowHead = Buffer.concat([overflowHead, part.subarray(0, 1024 - overflowHead.length)]);
            }
            overflowTail = part.length >= 1024
              ? Buffer.from(part.subarray(-1024))
              : Buffer.concat([overflowTail, part]).subarray(-1024);
          }
          if (end < 0) return;
          start = end + 1;
          finishOverflow();
          continue;
        }
        frameBytes += part.length;
        const lastByte = part.length ? part.at(-1) : parts.at(-1)?.at(-1);
        if (frameBytes > ceiling && !(frameBytes === ceiling + 1 && lastByte === 13)) {
          const headPieces = [];
          let headLen = 0;
          for (const p of parts) {
            if (headLen >= 1024) break;
            const slice = p.subarray(0, 1024 - headLen);
            headPieces.push(slice);
            headLen += slice.length;
          }
          if (headLen < 1024 && part.length) {
            headPieces.push(part.subarray(0, 1024 - headLen));
          }
          overflowHead = headPieces.length ? Buffer.concat(headPieces) : Buffer.alloc(0);
          const tailPieces = [];
          let tailNeed = 1024;
          if (part.length) {
            const slice = part.subarray(-tailNeed);
            tailPieces.unshift(slice);
            tailNeed -= slice.length;
          }
          for (let i = parts.length - 1; i >= 0 && tailNeed > 0; i--) {
            const slice = parts[i].subarray(-tailNeed);
            tailPieces.unshift(slice);
            tailNeed -= slice.length;
          }
          overflowTail = tailPieces.length ? Buffer.concat(tailPieces) : Buffer.alloc(0);
          parts = [];
          frameBytes = 0;
          discarding = true;
          if (end < 0) return;
          start = end + 1;
          finishOverflow();
          continue;
        }
        if (end < 0) { parts.push(part); return; }
        start = end + 1;
        let line = part;
        if (parts.length) {
          if (part.length) parts.push(part);
          line = Buffer.concat(parts, frameBytes);
          parts = [];
        }
        frameBytes = 0;
        if (!line.length || (line.length === 1 && line[0] === 13)) continue;
        let parsed;
        try { parsed = JSON.parse(line.toString('utf8')); }
        catch (err) {
          const rid = extractReqIdFromSnippets(line.subarray(0, 1024), line.subarray(-1024));
          if (rid) {
            protocolMode = 'multiplex';
            const matched = removeInFlight(rid);
            if (matched && !matched.discarded) matched.finish(err);
            drain();
            continue;
          }
          // B-08: In multiplex mode with sibling live requests, drop an unattributed corrupt line
          // instead of killing the shared PTY worker and wiping sibling sessions.
          if (protocolMode === 'multiplex' && inFlight.size > 0) {
            drain();
            continue;
          }
          retire(err);
          return;
        }
        let matched = null;
        if (protocolMode === 'unknown' && parsed?._worker_protocol === 'multiplex') {
          protocolMode = 'multiplex';
          drain();
          continue;
        }
        // Large receipts can finish encoding after a newer manager snapshot.
        if (Number.isInteger(parsed?.active_pty_count) && parsed.active_pty_count >= 0 &&
            (parsed._worker_usage_seq === undefined || parsed._worker_usage_seq > usageSeq)) {
          activePtyCount = parsed.active_pty_count;
          usageSeq = parsed._worker_usage_seq ?? usageSeq;
          pendingApprovals = parsed._worker_pending_approvals ?? 0;
          if (Number.isFinite(parsed._worker_rss_bytes)) rssBytes = parsed._worker_rss_bytes;
          if (!activePtyCount) options.onShardEmpty?.();
        }
        if (parsed && typeof parsed === 'object') {
          delete parsed._worker_usage_seq;
          delete parsed._worker_pending_approvals;
          delete parsed._worker_rss_bytes;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed._req_id === 'string') {
          protocolMode = 'multiplex';
          const rid = parsed._req_id;
          delete parsed._req_id;
          matched = removeInFlight(rid);
          if (!matched || matched.discarded) {
            // Stale response for a previously timed-out or aborted req_id; ignore without killing sibling PTYs.
            drain();
            continue;
          }
        } else if (inFlightOrder.length > 0) {
          if (protocolMode === 'unknown') protocolMode = 'fifo';
          matched = removeInFlight(inFlightOrder[0]);
          if (!matched || matched.discarded) {
            // Consumed the late frame of a discarded FIFO request; safe to proceed to the next queued request.
            drain();
            continue;
          }
        } else {
          retire(new Error('终端工作进程返回了未请求的回执'));
          return;
        }
        matched.finish(null, parsed);
        drain();
      }
    });
    return proc;
  }

  function buildCancelSessionArgs(reqId, itemArgs = {}) {
    const a = itemArgs && typeof itemArgs === 'object' ? itemArgs : {};
    const out = {};
    if (typeof reqId === 'string' && reqId) out.target_req_id = reqId;
    const sid = a.session_id || a.process_id;
    if (typeof sid === 'string' && sid.trim()) out.session_id = sid.trim();
    const chatSess = a._chat_session_id || a.chat_session_id;
    if (typeof chatSess === 'string' && chatSess.trim()) out.chat_session_id = chatSess.trim();
    const runId = a._run_id || a.run_id;
    if (typeof runId === 'string' && runId.trim()) out.run_id = runId.trim();
    if (typeof a.task_id === 'string' && a.task_id.trim()) out.task_id = a.task_id.trim();
    return out;
  }

  function dispatchCancelSessionRpc(proc, cancelArgs) {
    if (stopped || !proc || child !== proc || proc.exitCode !== null || proc.killed || !proc.stdin?.writable) {
      return false;
    }
    if (protocolMode === 'fifo') return false;
    const cancelReqId = 'cancel_' + randomUUID().replace(/-/g, '').slice(0, 16);
    const tombstone = {
      reqId: cancelReqId,
      item: { name: 'cancel_session_op', args: cancelArgs },
      written: true,
      discarded: true,
      discardedAt: Date.now(),
      settled: true,
      finish() {}
    };
    inFlight.set(cancelReqId, tombstone);
    inFlightOrder.push(cancelReqId);
    try {
      proc.stdin.write(JSON.stringify({ req_id: cancelReqId, name: 'cancel_session_op', args: cancelArgs }) + '\n');
      return true;
    } catch {
      removeInFlight(cancelReqId);
      return false;
    }
  }

  function matchesCancelTarget(itemArgs, reqId, target) {
    if (!target || typeof target !== 'object') return false;
    const a = itemArgs && typeof itemArgs === 'object' ? itemArgs : {};
    if (target.req_id && reqId === target.req_id) return true;
    if (target.target_req_id && reqId === target.target_req_id) return true;
    const targetSid = target.session_id || target.process_id;
    if (targetSid && (a.session_id === targetSid || a.process_id === targetSid)) return true;
    const targetChat = target.chat_session_id || target._chat_session_id;
    if (targetChat && (a._chat_session_id === targetChat || a.chat_session_id === targetChat)) return true;
    const targetRun = target.run_id || target._run_id;
    if (targetRun && (a._run_id === targetRun || a.run_id === targetRun)) return true;
    return false;
  }

  function drain() {
    while (!stopped) {
      const item = nextDispatchableItem();
      if (!item) break;
      item.signal?.removeEventListener('abort', item.cancel);
      if (item.signal?.aborted) { item.reject(item.signal.reason || new Error('已取消')); continue; }
      if(item.expectedChild && (child!==item.expectedChild || child.exitCode!==null || child.killed || !child.stdin?.writable)){
        item.reject(new Error('原终端工作进程已结束，请核对原任务'));continue;
      }
      let proc;
      try { proc = ensureStarted(); } catch (err) { item.reject(err); continue; }
      const reqId = randomUUID();
      const waitMs = Number.isFinite(item.timeoutMs) && item.timeoutMs > 0
        ? Math.min(MAX_PTY_TIMEOUT_MS, Math.round(item.timeoutMs))
        : callTimeoutMs;
      const entry = {
        reqId,
        item,
        isControl: Boolean(item.isControl),
        sessionKey: item.sessionKey || 'default',
        written: false,
        discarded: false,
        discardedAt: 0,
        settled: false,
        finish(err, value) {
          if (entry.settled) return;
          entry.settled = true;
          clearTimeout(timer);
          item.signal?.removeEventListener('abort', onAbort);
          if (err) item.reject(err); else item.resolve(value);
        }
      };
      const abandon = err => {
        if (!entry.written) {
          const cur = removeInFlight(reqId);
          if (cur) cur.finish(err);
          drain();
          return;
        }
        if (protocolMode === 'unknown' || (protocolMode === 'fifo' && err?.code === 'ETIMEDOUT')) {
          // No reliable request IDs are available to match a late response.
          if (child === proc) retire(err, true);
          else entry.finish(err);
          return;
        }
        // B-08: Send RPC-level cancel_session_op for the timed-out/aborted request ONLY,
        // keeping sibling PTY sessions in this worker 100% alive (never killProcessTree on sibling pages!).
        if (protocolMode === 'multiplex' && item.name !== 'cancel_session_op') {
          dispatchCancelSessionRpc(proc, buildCancelSessionArgs(reqId, item.args));
        }
        // Keep a tombstone in inFlight & inFlightOrder so the late frame is consumed and discarded cleanly.
        entry.discarded = true;
        entry.discardedAt = Date.now();
        entry.finish(err);
        drain();
      };
      const timer = setTimeout(() => {
        // Isolate timeout to this single req_id without killing sibling PTY sessions!
        abandon(Object.assign(new Error('终端请求超时'), { code: 'ETIMEDOUT' }));
      }, waitMs);
      const onAbort = () => {
        abandon(item.signal.reason || new Error('已取消'));
      };
      item.signal?.addEventListener('abort', onAbort, { once: true });
      inFlight.set(reqId, entry);
      inFlightOrder.push(reqId);
      const currentApprovals = approvals;
      if (!currentApprovals) {
        const cur = removeInFlight(reqId);
        if (cur) cur.finish(new Error('终端审批通道未就绪'));
        continue;
      }
      currentApprovals.ready.then(()=>{
        if (stopped || child !== proc || entry.settled || entry.discarded || !inFlight.has(reqId)) return;
        if (item.signal?.aborted) {
          const cur = removeInFlight(reqId);
          if (cur) cur.finish(item.signal.reason || new Error('已取消'));
          drain();
          return;
        }
        entry.written = true;
        proc.stdin.write(JSON.stringify({ req_id: reqId, name: item.name, args: item.args }) + '\n');
      }).catch(err=>{ if (child === proc) retire(err); });
    }
    updateIdleTimer();
  }

  function call(name, args, signal, expectedChild, callOpts) {
    if (expectedChild && typeof expectedChild === 'object' && typeof expectedChild.pid !== 'number' && callOpts === undefined && Object.hasOwn(expectedChild, 'timeoutMs')) {
      callOpts = expectedChild;
      expectedChild = undefined;
    }
    if (stopped) return Promise.reject(Object.assign(new Error('终端服务已关闭'), { code: 'ECLOSED' }));
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('已取消'));
    return new Promise((resolve, reject) => {
      const isControl = isPtyControlOp(name, args);
      const sessionKey = resolvePtySessionKey(args);
      const targetQueue = isControl ? controlQueue : dataQueue;
      const item = { name, args, signal, resolve, reject, expectedChild, timeoutMs: callOpts?.timeoutMs, isControl, sessionKey };
      item.cancel = () => {
        const at = targetQueue.indexOf(item);
        if (at >= 0) targetQueue.splice(at, 1);
        reject(signal.reason || new Error('已取消'));
      };
      signal?.addEventListener('abort', item.cancel, { once: true });
      targetQueue.push(item);
      drain();
    });
  }
  async function cancelSessionOp(target = {}, opts = {}) {
    if (stopped) return { ok: true, cancelled: false, reason: 'worker_closed' };
    const cleanTarget = target && typeof target === 'object' ? target : {};
    const cancelErr = opts?.reason || Object.assign(new Error('终端会话操作已取消'), { code: 'ABORT_ERR' });
    let cancelledQueued = 0;
    for (const q of [controlQueue, dataQueue]) {
      for (let i = q.length - 1; i >= 0; i--) {
        if (matchesCancelTarget(q[i].args, null, cleanTarget)) {
          const [removed] = q.splice(i, 1);
          removed.signal?.removeEventListener('abort', removed.cancel);
          removed.reject(cancelErr);
          cancelledQueued++;
        }
      }
    }
    let cancelledInFlight = 0;
    for (const entry of [...inFlight.values()]) {
      if (entry.discarded || entry.settled) continue;
      if (matchesCancelTarget(entry.item?.args, entry.reqId, cleanTarget)) {
        entry.discarded = true;
        entry.discardedAt = Date.now();
        entry.finish(cancelErr);
        cancelledInFlight++;
      }
    }
    const cancelArgs = buildCancelSessionArgs(cleanTarget.target_req_id || cleanTarget.req_id, cleanTarget);
    let rpcResult = null;
    if (cancelledInFlight && protocolMode === 'unknown') {
      retire(cancelErr, true);
    } else if (child && child.exitCode === null && !child.killed && protocolMode !== 'fifo') {
      try {
        rpcResult = await call('cancel_session_op', cancelArgs, undefined, undefined, {
          timeoutMs: Number.isFinite(opts?.timeoutMs) ? opts.timeoutMs : 5000
        });
      } catch (err) {
        rpcResult = { ok: false, error: String(err?.message || err) };
      }
    }
    drain();
    return {
      ok: true,
      cancelled: cancelledQueued > 0 || cancelledInFlight > 0 || Boolean(rpcResult?.cancelled || rpcResult?.ok),
      cancelled_queued: cancelledQueued,
      cancelled_inflight: cancelledInFlight,
      ...(rpcResult ? { rpc_result: rpcResult } : {})
    };
  }

  return {
    get activePtyCount() { return activePtyCount; },
    get hasPendingApprovals() { return pendingApprovals > 0; },
    get alive() { return Boolean(child && child.exitCode === null && !child.killed); },
    get pid() { return child && child.exitCode === null && !child.killed ? (child.pid ?? null) : null; },
    call,
    cancelSessionOp,
    close() {
      stopped = true;
      clearTimeout(idleTimer);
      const proc = child;
      child = null;
      protocolMode = 'unknown';
      approvals?.close(); approvals = null;
      resetFrameState();
      failAll(Object.assign(new Error('终端服务已关闭'), { code: 'ECLOSED' }));
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try { proc.stdin.end(); } catch {}
        return new Promise(resolve => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(grace);
            resolve();
          };
          proc.once('close', finish);
          proc.once('exit', finish);
          // Keep timer ref'd until proc exits or killProcessTree runs so Node cannot exit
          // before terminating a hung PTY worker and its child shells.
          const grace = setTimeout(() => {
            killProcessTree(proc).finally(finish);
          }, 250);
        });
      }
      return Promise.resolve();
    }
  };
}

function resolvePoolAffinityKey(args) {
  const a = args && typeof args === 'object' ? args : {};
  const candidates = [
    a.session_key,
    a._run_id,
    a._chat_session_id,
    a.chat_session_id,
    a.run_id,
    a.task_id
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return 'default';
}

function isPtyNotFoundResult(res) {
  if (!res || typeof res !== 'object' || res.ok !== false) return false;
  if (res.phase === 'not_found') return true;
  const msg = String(res.error || '');
  return /找不到活跃的终端会话|未找到终端|not_found|unknown\s+(?:pty\s+)?session|no such (?:pty|session|process)/i.test(msg);
}

// Conflict #15: Sharded 2-4 process PTY worker pool with sticky session_key/run_id affinity
// and session_id/process_id ownership routing so a single shard crash never kills sibling windows.
export function createPtyWorkerPool(py, script, options = {}) {
  const rawShards = Number.isInteger(options?.shards) ? options.shards : DEFAULT_PTY_SHARDS;
  const shardCount = Math.max(1, Math.min(8, rawShards));
  const createShard = typeof options?.createWorker === 'function' ? options.createWorker : createPtyWorker;
  const shardOpts = { ...options };
  delete shardOpts.shards;
  delete shardOpts.createWorker;

  const affinityToShard = new Map(); // affinityKey -> shardIdx (LRU-ordered)
  const sessionIdToShard = new Map(); // session_id / process_id -> shardIdx (LRU-ordered)
  function clearShardSessions(idx) {
    options.onShardEmpty?.(idx);
    for (const [sid, owner] of sessionIdToShard) {
      if (owner === idx) {
        sessionIdToShard.delete(sid);
      }
    }
  }
  const shards = Array.from({ length: shardCount }, (_, idx) =>
    createShard(py, script, {...shardOpts, onShardEmpty:() => clearShardSessions(idx)}));
  let stopped = false;

  function recordSessionOwner(sid, shardIdx) {
    if (typeof sid !== 'string' || !sid.trim()) return;
    const clean = sid.trim();
    sessionIdToShard.delete(clean);
    sessionIdToShard.set(clean, shardIdx);
    while (sessionIdToShard.size > 512) {
      sessionIdToShard.delete(sessionIdToShard.keys().next().value);
    }
  }

  function forgetSessionOwner(sid) {
    if (typeof sid !== 'string' || !sid.trim()) return;
    sessionIdToShard.delete(sid.trim());
  }

  function assignAffinityShard(affinityKey) {
    if (shardCount === 1) {
      if (affinityKey) {
        affinityToShard.delete(affinityKey);
        affinityToShard.set(affinityKey, 0);
      }
      return 0;
    }
    if (affinityKey && affinityToShard.has(affinityKey)) {
      const idx = affinityToShard.get(affinityKey);
      affinityToShard.delete(affinityKey);
      affinityToShard.set(affinityKey, idx);
      return idx;
    }
    const assignedCounts = new Array(shardCount).fill(0);
    for (const idx of affinityToShard.values()) {
      if (idx >= 0 && idx < shardCount) assignedCounts[idx]++;
    }
    const liveSessionCounts = new Array(shardCount).fill(0);
    for (const idx of sessionIdToShard.values()) {
      if (idx >= 0 && idx < shardCount) liveSessionCounts[idx]++;
    }
    let best = 0;
    let bestScore = Infinity;
    for (let i = 0; i < shardCount; i++) {
      // Spread concurrent windows across distinct shards first (zero collision for first N windows).
      const score = (assignedCounts[i] * 1000) + (liveSessionCounts[i] * 100) + (shards[i].alive ? 1 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    if (affinityKey) {
      affinityToShard.set(affinityKey, best);
      while (affinityToShard.size > 512) {
        affinityToShard.delete(affinityToShard.keys().next().value);
      }
    }
    return best;
  }

  function trackResultOwnership(name, args, res, shardIdx) {
    if (!res || typeof res !== 'object') return;
    if (Number.isInteger(res.active_pty_count) && Number.isInteger(shards[shardIdx].activePtyCount)) {
      res.active_pty_count = shards[shardIdx].activePtyCount;
    }
    const ids = new Set();
    if (typeof res.session_id === 'string' && res.session_id.trim()) ids.add(res.session_id.trim());
    if (typeof res.process_id === 'string' && res.process_id.trim()) ids.add(res.process_id.trim());
    const argSid = typeof args?.session_id === 'string' ? args.session_id.trim() : '';
    const argPid = typeof args?.process_id === 'string' ? args.process_id.trim() : '';
    if (argSid) ids.add(argSid);
    if (argPid) ids.add(argPid);
    const closed = (name === 'exec_pty' && args?.action === 'stop')
      || (name === 'write_stdin' && args?.close === true)
      || (res.running === false && res.session_alive !== true) || res.finished === true || res.closed === true
      || res.phase === 'exited' || res.phase === 'stopped';
    for (const sid of ids) {
      if (closed) forgetSessionOwner(sid);
      else if (res.ok !== false) recordSessionOwner(sid, shardIdx);
    }
  }

  async function callListMerged(name, args, signal, callOpts) {
    const aliveIndices = [];
    for (let i = 0; i < shardCount; i++) {
      if (shards[i].alive) aliveIndices.push(i);
    }
    if (aliveIndices.length === 0) {
      return { ok: true, sessions: [], processes: [], count: 0, active_pty_count: 0, shards_active: 0, shards_total: shardCount };
    }
    if (aliveIndices.length === 1) {
      const idx = aliveIndices[0];
      const res = await shards[idx].call(name, args, signal, undefined, callOpts);
      const rows = Array.isArray(res?.sessions) ? res.sessions : (Array.isArray(res?.processes) ? res.processes : []);
      for (const s of rows) {
        const sid = s?.session_id || s?.process_id;
        if (sid && (s.running !== false || s.session_alive) && s.finished !== true && s.closed !== true) recordSessionOwner(sid, idx);
      }
      return res;
    }
    const settled = await Promise.allSettled(
      aliveIndices.map(idx => shards[idx].call(name, args, signal, undefined, callOpts).then(res => ({ idx, res })))
    );
    const sessionsOut = [];
    const processesOut = [];
    const seenSessions = new Set();
    const seenProcesses = new Set();
    let anyOk = false;
    let firstError = null;
    for (const outcome of settled) {
      if (outcome.status !== 'fulfilled') {
        if (!firstError) firstError = outcome.reason;
        continue;
      }
      const { idx, res } = outcome.value;
      if (!res || typeof res !== 'object' || res.ok === false) {
        if (!firstError && res?.error) firstError = new Error(res.error);
        continue;
      }
      anyOk = true;
      if (Array.isArray(res.sessions)) {
        for (const s of res.sessions) {
          const sid = s?.session_id || s?.process_id;
          if (sid) {
            if (seenSessions.has(sid)) continue;
            seenSessions.add(sid);
            if ((s.running !== false || s.session_alive) && s.finished !== true && s.closed !== true) recordSessionOwner(sid, idx);
          }
          sessionsOut.push(s);
        }
      }
      if (Array.isArray(res.processes)) {
        for (const p of res.processes) {
          const pid = p?.process_id || p?.session_id;
          if (pid) {
            if (seenProcesses.has(pid)) continue;
            seenProcesses.add(pid);
            if ((p.running !== false || p.session_alive) && p.finished !== true && p.closed !== true) recordSessionOwner(pid, idx);
          }
          processesOut.push(p);
        }
      }
    }
    if (!anyOk && firstError) throw firstError;
    const counts = settled.map(outcome => outcome.value?.res?.active_pty_count);
    return {
      ok: true,
      ...(counts.every(Number.isInteger) ? {active_pty_count:counts.reduce((sum,n)=>sum+n,0)} : {}),
      sessions: sessionsOut,
      ...(processesOut.length ? { processes: processesOut } : {}),
      count: sessionsOut.length || processesOut.length,
      shards_active: aliveIndices.length,
      shards_total: shardCount
    };
  }

  async function call(name, args, signal, expectedChild, callOpts) {
    if (stopped) return Promise.reject(Object.assign(new Error('终端服务已关闭'), { code: 'ECLOSED' }));
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('已取消'));
    const a = args && typeof args === 'object' ? args : {};
    const act = name === 'exec_pty' ? String(a.action || 'run').trim().toLowerCase() : '';
    if (name === 'exec_pty' && act === 'list') {
      return callListMerged(name, a, signal, callOpts);
    }
    const targetSid = typeof a.session_id === 'string' && a.session_id.trim()
      ? a.session_id.trim()
      : (typeof a.process_id === 'string' && a.process_id.trim() ? a.process_id.trim() : '');
    const isLookupOp = name === 'write_stdin' || (name === 'exec_pty' && ['status', 'logs', 'stop', 'resize'].includes(act));

    let shardIdx = targetSid && sessionIdToShard.has(targetSid) ? sessionIdToShard.get(targetSid) : -1;
    if (shardIdx < 0) {
      const affinityKey = resolvePoolAffinityKey(a);
      shardIdx = assignAffinityShard(affinityKey);
    }

    const res = await shards[shardIdx].call(name, a, signal, expectedChild, callOpts);
    if (isLookupOp && targetSid && isPtyNotFoundResult(res)) {
      // Session may live on a sibling shard (e.g., called from another tab or after map eviction); probe live shards only.
      for (let i = 0; i < shardCount; i++) {
        if (i === shardIdx || !shards[i].alive) continue;
        try {
          const alt = await shards[i].call(name, a, signal, undefined, callOpts);
          if (!isPtyNotFoundResult(alt)) {
            trackResultOwnership(name, a, alt, i);
            return alt;
          }
        } catch {}
      }
      forgetSessionOwner(targetSid);
      return res;
    }
    trackResultOwnership(name, a, res, shardIdx);
    return res;
  }

  async function cancelSessionOp(target = {}, opts = {}) {
    if (stopped) return { ok: true, cancelled: false, reason: 'pool_closed' };
    const clean = target && typeof target === 'object' ? target : {};
    const targetSid = typeof clean.session_id === 'string' && clean.session_id.trim()
      ? clean.session_id.trim()
      : (typeof clean.process_id === 'string' && clean.process_id.trim() ? clean.process_id.trim() : '');
    const targetIndices = [];
    if (targetSid && sessionIdToShard.has(targetSid)) {
      const idx = sessionIdToShard.get(targetSid);
      if (shards[idx]?.alive) targetIndices.push(idx);
    } else {
      const affKey = resolvePoolAffinityKey(clean);
      if (affKey && affKey !== 'default' && affinityToShard.has(affKey)) {
        const idx = affinityToShard.get(affKey);
        if (shards[idx]?.alive) targetIndices.push(idx);
      }
      if (targetIndices.length === 0) {
        for (let i = 0; i < shardCount; i++) {
          if (shards[i].alive) targetIndices.push(i);
        }
      }
    }
    if (targetIndices.length === 0) {
      return { ok: true, cancelled: false, cancelled_queued: 0, cancelled_inflight: 0, stopped_sessions: [], reason: 'no_live_shards' };
    }
    const results = await Promise.all(targetIndices.map(async idx => {
      const res = await shards[idx].cancelSessionOp(clean, opts).catch(err => ({ ok: false, cancelled: false, error: String(err?.message || err) }));
      return { shard: idx, ...res };
    }));
    let cancelled = false;
    let cancelledQueued = 0;
    let cancelledInFlight = 0;
    const stoppedSessions = [];
    for (const r of results) {
      if (r.cancelled) cancelled = true;
      cancelledQueued += Number(r.cancelled_queued || 0);
      cancelledInFlight += Number(r.cancelled_inflight || 0);
      const stoppedList = Array.isArray(r.rpc_result?.stopped_sessions) ? r.rpc_result.stopped_sessions : [];
      for (const sid of stoppedList) {
        stoppedSessions.push(sid);
        forgetSessionOwner(sid);
      }
    }
    return {
      ok: results.every(r => r.ok !== false),
      cancelled,
      cancelled_queued: cancelledQueued,
      cancelled_inflight: cancelledInFlight,
      stopped_sessions: stoppedSessions,
      shards: results
    };
  }

  return {
    get size() { return shardCount; },
    hasActiveSessions() { return shards.some(shard => shard.activePtyCount > 0 || shard.hasPendingApprovals); },
    get alive() { return shards.some(s => s.alive); },
    get pid() { return shards.find(s => s.alive)?.pid ?? null; },
    get pids() { return shards.map(s => s.pid).filter(p => p != null); },
    shardForKey(key) {
      if (typeof key !== 'string' || !key.trim()) return -1;
      const idx = affinityToShard.get(key.trim());
      return Number.isInteger(idx) ? idx : -1;
    },
    shardForSession(sid) {
      if (typeof sid !== 'string' || !sid.trim()) return -1;
      const idx = sessionIdToShard.get(sid.trim());
      return Number.isInteger(idx) ? idx : -1;
    },
    call,
    cancelSessionOp,
    close() {
      stopped = true;
      affinityToShard.clear();
      sessionIdToShard.clear();
      return Promise.all(shards.map(s => s.close())).then(() => {});
    }
  };
}
