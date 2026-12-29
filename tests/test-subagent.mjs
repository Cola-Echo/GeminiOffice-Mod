import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSubagentProfileStore, protectSecret, unprotectSecret } from '../cua-v2/subagent-profiles.mjs';
import { createSubagentManager } from '../cua-v2/subagent-manager.mjs';
import { createSwarmBoard } from '../cua-v2/swarm-board.mjs';
import { defaultAllowedToolsForRole, normalizeSubagentToolNames } from '../cua-v2/subagent-runner.mjs';
import { isAllowed } from '../policy.mjs';
import '../auto-insert/native-protocol.js';

async function main() {
  const workspace = {};
  runInNewContext(await readFile(new URL('../auto-insert/context.js', import.meta.url), 'utf8'), {
    GeminiOfficeWorkspace: workspace, location: { pathname: '/app', hash: '' }, URLSearchParams, URL,
    chrome: { storage: { local: { async get() { return {}; } }, onChanged: { addListener() {} } } },
    document: { addEventListener() {} }, window: { addEventListener() {} }, addEventListener() {}, setTimeout() {}
  });
  const { modesMatch } = workspace.context;
  assert.ok(modesMatch('Neon 高', '4 Neon'));
  assert.ok(modesMatch('Gemini 4 Carbon High', 'Carbon'));
  assert.ok(modesMatch('4 Carbon', 'Carbon 低'));
  assert.ok(!modesMatch('Neon 高', 'Carbon'));
  assert.ok(!modesMatch('5 Neon 高', '4 Neon'));
  assert.ok(!modesMatch('Neon Preview', 'Neon'));
  console.log('[PASS] Web worker model matching with thinking levels');

  const dir = await mkdtemp(join(tmpdir(), 'go-subagent-test-'));
  let mockServer = null;
  try {
    // 1. Real Windows DPAPI secret roundtrip
    const secret = 'sk-test-secret-1234567890abcdef';
    const protectedBlob = await protectSecret(secret);
    assert.ok(protectedBlob.startsWith('dpapi:') || protectedBlob.startsWith('b64:'));
    assert.ok(!protectedBlob.includes(secret), 'Protected blob must not contain plaintext');
    const restored = await unprotectSecret(protectedBlob);
    assert.equal(restored, secret, 'DPAPI unprotect must restore exact secret');
    console.log('[PASS] DPAPI secret protection (' + protectedBlob.slice(0, 6) + ')');

    // 2. Start a real local mock OpenAI-compatible HTTP server that exercises multi-round Tool Calling!
    let apiCalls = 0;
    let lastAuthHeader = '';
    mockServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      lastAuthHeader = req.headers.authorization || '';
      res.setHeader('content-type', 'application/json');

      // OpenAI /models listing
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.end(JSON.stringify({
          data: [{ id: 'mock-deepseek-chat' }, { id: 'mock-deepseek-reasoner' }]
        }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      apiCalls++;

      // Image generation model mock
      if (body.model === 'gpt-image-2.5-flare') {
        const tinyPngB64 = Buffer.from('89504e470d0a1a0a' + '00'.repeat(80), 'hex').toString('base64');
        res.end(JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: `![cat](data:image/png;base64,${tinyPngB64})` } }]
        }));
        return;
      }

      // Connectivity ping
      if (body.messages?.length === 1 && body.messages[0].content === 'Reply with OK only.') {
        res.end(JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'OK' } }]
        }));
        return;
      }

      // Multi-round tool calling scenario:
      // Round 1 -> calls office.files + attempts forbidden recursive office.subagent
      // Round 2 -> receives tool receipts and returns final structured JSON summary
      const hasToolMsg = body.messages.some(m => m.role === 'tool');
      if (!hasToolMsg) {
        res.end(JSON.stringify({
          model: body.model,
          usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'office__files',
                    arguments: JSON.stringify({ action: 'list', path: '.' })
                  }
                },
                {
                  id: 'call_2',
                  type: 'function',
                  function: {
                    name: 'office__subagent',
                    arguments: JSON.stringify({ task: 'recursive fork' })
                  }
                },
                {
                  id: 'call_3',
                  type: 'function',
                  function: {
                    name: 'sleep',
                    arguments: JSON.stringify({ seconds: 1 })
                  }
                }
              ]
            }
          }]
        }));
      } else {
        const toolMsgs = body.messages.filter(m => m.role === 'tool');
        assert.equal(toolMsgs.length, 3);
        assert.ok(toolMsgs[1].content.includes('禁止递归'), 'Recursive subagent call must be blocked');
        assert.ok(toolMsgs[2].content.includes('"slept_seconds":1'), 'Built-in sleep tool must return slept_seconds');
        res.end(JSON.stringify({
          model: body.model,
          usage: { prompt_tokens: 220, completion_tokens: 60, total_tokens: 280 },
          choices: [{
            message: {
              role: 'assistant',
              content: '已完成目录调研。\n```json\n{"file_count": 3, "status": "ok"}\n```'
            }
          }]
        }));
      }
    });
    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    const port = mockServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    // 3. Mock SwarmBoard for Web Flash backend test
    const swarmEvents = [];
    const mockSwarmBoard = {
      async handleAction(action, args) {
        swarmEvents.push({ action, args });
        if (action === 'create') return { ok: true, swarm_id: 'sw_test_flash' };
        if (action === 'spawn') {
          assert.equal(args.preferred_model, 'Flash', 'web_flash must request Flash model');
          return { ok: true, seq: 1, name: args.name };
        }
        if (action === 'wait' || action === 'read') {
          return {
            ok: true,
            last_seq: 2,
            posts: [{ seq: 2, from: 'sub1', kind: 'done', text: '网页Flash已完成分析。\n```json\n{"source":"web_flash","ok":true}\n```' }]
          };
        }
        if (action === 'kill') return { ok: true };
        return { ok: true };
      }
    };

    const toolCallsSeen = [];
    const mgr = createSubagentManager({
      runtimeDir: dir,
      swarmBoard: mockSwarmBoard,
      listTools: async () => ([
        { name: 'office.files', description: 'list files', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }
      ]),
      callTool: async (name, args, meta) => {
        toolCallsSeen.push({ name, args, meta });
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, items: ['a.xlsx', 'b.pdf', 'c.docx'] }) }] };
      }
    });

    // 4. Test profile save, public masking, and connectivity ping
    const saved = await mgr.handleControl('subagent_upsert_profile', {
      name: 'Local Mock DeepSeek',
      base_url: baseUrl,
      model: 'mock-deepseek-chat',
      api_key: secret
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.profile.has_api_key, true);
    assert.equal(saved.profile.api_key_masked, 'sk-t****cdef');
    assert.equal(saved.profile.api_key, undefined, 'Public view must never expose plaintext api_key');

    const ping = await mgr.handleControl('subagent_test_profile', { id: saved.profile.id });
    assert.equal(ping.ok, true);
    assert.equal(ping.reply, 'OK');
    assert.equal(lastAuthHeader, `Bearer ${secret}`);
    const modelsRes = await mgr.handleControl('subagent_list_api_models', { id: saved.profile.id });
    assert.equal(modelsRes.ok, true);
    assert.ok(modelsRes.models.includes('mock-deepseek-chat') && modelsRes.models.includes('mock-deepseek-reasoner'));
    console.log('[PASS] Profile DPAPI store + masking + live HTTP ping + /models fetch');

    // 5. Test Backend B (openai_compat via auto routing) + read-only enforcement
    const resOpenAI = await mgr.handleAction({
      action: 'run',
      task: '列出并统计当前目录文件',
      role: 'research',
      backend: 'auto'
    });
    assert.equal(resOpenAI.ok, true);
    assert.ok(resOpenAI.backend_used.startsWith('openai_compat:'));
    assert.equal(resOpenAI.rounds_used, 2);
    assert.equal(resOpenAI.structured_data?.file_count, 3);
    assert.equal(toolCallsSeen.length, 1);
    assert.equal(toolCallsSeen[0].meta.read_only_turn, true, 'research role must enforce read_only_turn');
    console.log('[PASS] OpenAI-compatible multi-round tool-calling subagent + read-only guard');

    // 5b. Test matching profile by model name + image-generation auto-save
    await mgr.handleControl('subagent_upsert_profile', {
      name: '自定义 OpenAI 兼容中转站',
      base_url: baseUrl,
      model: 'gpt-image-2.5-flare',
      api_key: secret
    });
    const imgRes = await mgr.handleAction({
      action: 'run',
      task: '画一只小猫',
      profile: 'gpt-image-2.5-flare',
      backend: 'openai_compat'
    });
    assert.equal(imgRes.ok, true, 'Must resolve profile by model name even when profile name differs');
    assert.ok(Array.isArray(imgRes.image_paths) && imgRes.image_paths.length === 1, 'Must save generated image to local png');
    console.log('[PASS] Match profile by model name + image-generation auto-save to local PNG');

    // 6. Test Backend A (web_flash) full lifecycle + auto cleanup + tab routing & executor lease
    const resFlash = await mgr.handleAction({
      action: 'run',
      task: '用网页 Flash 总结任务',
      role: 'research',
      backend: 'web_flash'
    }, null, {
      browser_instance: '1c56d184-55df-4aa6-821b-d421e5aa3bc4',
      window_id: 42,
      chat_tab_id: 999,
      chat_route: '/u/1/app/abc123',
      run_id: 'run_parent_01'
    });
    assert.equal(resFlash.ok, true);
    assert.equal(resFlash.backend_used, 'web_flash:Flash');
    assert.equal(resFlash.workspace_mode, 'inherit', 'research web_flash subagent must stay read-only inherit');
    assert.equal(resFlash.structured_data?.source, 'web_flash');
    const createEv = swarmEvents.find(e => e.action === 'create');
    const spawnEv = swarmEvents.find(e => e.action === 'spawn');
    assert.equal(createEv?.args?.browser_instance, '1c56d184-55df-4aa6-821b-d421e5aa3bc4');
    assert.equal(createEv?.args?.window_id, 42);
    assert.equal(createEv?.args?.chat_tab_id, 999);
    assert.equal(createEv?.args?.chat_route, '/u/1/app/abc123');
    assert.equal(spawnEv?.args?.workspace, 'inherit');
    assert.equal(spawnEv?.args?.read_only, true);
    assert.ok(swarmEvents.some(e => e.action === 'kill'), 'web_flash subagent must auto-kill ephemeral swarm on completion');

    swarmEvents.length = 0;
    const resFlashExec = await mgr.handleAction({
      action: 'run',
      task: '执行写卡落盘并打包',
      role: 'executor',
      backend: 'web_flash'
    }, null, {
      browser_instance: '1c56d184-55df-4aa6-821b-d421e5aa3bc4',
      window_id: 42,
      chat_tab_id: 999,
      chat_session_id: 'chat:/u/1/app/abc123'
    });
    assert.equal(resFlashExec.ok, true);
    assert.equal(resFlashExec.workspace_mode, 'lease', 'executor web_flash subagent must use writable lease instead of read-only inherit');
    const execSpawnEv = swarmEvents.find(e => e.action === 'spawn');
    assert.equal(execSpawnEv?.args?.workspace, 'lease');
    assert.deepEqual(execSpawnEv?.args?.owned_paths, ['**']);
    assert.equal(execSpawnEv?.args?.chat_route, '/u/1/app/abc123');
    assert.ok(swarmEvents.every(e => e.action !== 'wait'), 'runViaWebFlash must poll read instead of non-blocking wait watch factory');
    console.log('[PASS] Web-Flash isolated tab subagent + routing metadata + writable executor lease + auto-teardown');

    // 7. Test list & status
    const listed = await mgr.handleAction({ action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.runs.length, 4);
    console.log('[PASS] Subagent run history & status tracking');

    // 8. Test sweepStaleMembers on waiting/blocked heartbeat-tracked members + blocker stop_reason preservation
    const cancelledWatches = [];
    const swarmStateDir = join(dir, 'swarm-state');
    const sb = createSwarmBoard({
      stateDir: swarmStateDir,
      watchEngine: {
        register: async ({ id } = {}) => ({ watch_id: id || `watch_${cancelledWatches.length + 1}` }),
        cancel: async (id) => { cancelledWatches.push(id); return { ok: true }; }
      }
    });
    const instMeta = { browser_instance: 'test-browser-1', chat_tab_id: 100 };
    const createdSwarm = await sb.handleAction('create', { title: 'sweep-test', browser_instance: 'test-browser-1' }, instMeta);
    assert.equal(createdSwarm.ok, true);
    const sid = createdSwarm.swarm_id;
    for (let i = 1; i <= 4; i++) {
      const sp = await sb.handleAction('spawn', { swarm_id: sid, name: `w${i}`, brief: `task ${i}`, workspace: 'inherit' }, instMeta);
      assert.equal(sp.ok, true, `spawn w${i} must succeed`);
      const reg = await sb.handleAction('register_tab', { swarm_id: sid, worker_name: `w${i}`, nonce: sp.nonce, tab_id: 100 + i }, instMeta);
      assert.equal(reg.ok, true, `register_tab w${i} must succeed: ${reg.error || reg.code || ''}`);
    }
    const overCap = await sb.handleAction('spawn', { swarm_id: sid, name: 'w5', brief: 'over cap', workspace: 'inherit' }, instMeta);
    assert.equal(overCap.ok, false, '5th worker must be rejected while 4 active slots are occupied');

    // Put w1 and w3 into waiting (with watch_id), w2 and w4 into blocked
    const w1Wait = await sb.handleAction('wait', { swarm_id: sid, worker_name: 'w1', since: 10 }, { from: 'w1', ...instMeta });
    assert.equal(w1Wait.ok, true);
    const w3Wait = await sb.handleAction('wait', { swarm_id: sid, worker_name: 'w3', since: 10 }, { from: 'w3', ...instMeta });
    assert.equal(w3Wait.ok, true);

    const w2Blk = await sb.handleAction('post', {
      swarm_id: sid,
      from: 'w2',
      kind: 'blocker',
      text: '@coordinator [hidden_submit_failed] 首轮提交未获确认（hidden_submit_failed），请核对工作标签页。'
    }, instMeta);
    assert.equal(w2Blk.ok, true);
    // Generic blocker after specific brief failure must preserve hidden_submit_failed
    const w2Blk2 = await sb.handleAction('post', {
      swarm_id: sid,
      from: 'w2',
      kind: 'blocker',
      text: '@coordinator 补充说明：按钮未响应'
    }, instMeta);
    assert.equal(w2Blk2.ok, true);
    const w4Blk = await sb.handleAction('heartbeat', {
      swarm_id: sid,
      worker_name: 'w4',
      state: 'blocked',
      stop_reason: 'needs_user_assist'
    }, instMeta);
    assert.equal(w4Blk.ok, true);

    const stBefore = await sb.handleAction('status', { swarm_id: sid }, instMeta);
    const w2Before = stBefore.members.find(m => m.name === 'w2');
    assert.equal(w2Before?.state, 'blocked');
    assert.equal(w2Before?.stop_reason, 'hidden_submit_failed', 'Specific brief failure stop_reason must be preserved');

    // Backdate w1 (waiting) and w2 (blocked) heartbeats by 200s (> 150s TTL); keep w3 and w4 fresh
    const futureNow = Date.now() + 200_000;
    await sb.handleAction('heartbeat', { swarm_id: sid, worker_name: 'w3' }, instMeta);
    await sb.handleAction('heartbeat', { swarm_id: sid, worker_name: 'w4', state: 'blocked', stop_reason: 'needs_user_assist' }, instMeta);
    const rosterPath = join(swarmStateDir, '.swarms', sid, 'roster.json');
    const rosterObj = JSON.parse(await readFile(rosterPath, 'utf8'));
    rosterObj.members.w1.last_heartbeat_at = futureNow - 180_000;
    rosterObj.members.w2.last_heartbeat_at = futureNow - 180_000;
    rosterObj.members.w3.last_heartbeat_at = futureNow - 10_000;
    rosterObj.members.w4.last_heartbeat_at = futureNow - 10_000;
    const { writeFile } = await import('node:fs/promises');
    await writeFile(rosterPath, JSON.stringify(rosterObj, null, 2), 'utf8');
    // Use a fresh board instance so roster cache reads our backdated timestamps cleanly
    const sbSweep = createSwarmBoard({
      stateDir: swarmStateDir,
      watchEngine: { cancel: async (id) => { cancelledWatches.push(id); return { ok: true }; } }
    });
    const swept = await sbSweep.sweepStaleMembers({ now: futureNow, ttlMs: 150_000, requireHeartbeatTracked: true });
    const stoppedNames = swept.stopped.map(s => s.worker_name).sort();
    assert.deepEqual(stoppedNames, ['w1', 'w2'], 'Only stale waiting (w1) and blocked (w2) members should be swept');
    const stAfter = await sbSweep.handleAction('status', { swarm_id: sid }, instMeta);
    assert.equal(stAfter.members.find(m => m.name === 'w1')?.state, 'stopped');
    assert.equal(stAfter.members.find(m => m.name === 'w1')?.stop_reason, 'heartbeat_timeout');
    assert.equal(stAfter.members.find(m => m.name === 'w2')?.state, 'stopped');
    assert.equal(stAfter.members.find(m => m.name === 'w2')?.stop_reason, 'heartbeat_timeout');
    assert.equal(stAfter.members.find(m => m.name === 'w3')?.state, 'waiting', 'Fresh waiting member must remain waiting');
    assert.equal(stAfter.members.find(m => m.name === 'w4')?.state, 'blocked', 'Fresh blocked member must remain blocked');
    const w5 = await sbSweep.handleAction('spawn', { swarm_id: sid, name: 'w5', brief: 'after sweep', workspace: 'inherit' }, instMeta);
    assert.equal(w5.ok, true, 'Sweeping stale waiting/blocked members must release concurrency slots');
    console.log('[PASS] sweepStaleMembers reaps stale waiting/blocked tabs, preserves fresh ones, and frees 4-worker cap');

    // 9. Test runViaWebFlash fast-fail (<2s) & error code propagation (post-first + heartbeat-first) + executeFanOut
    const makeFastFailManager = (scenarioFn) => createSubagentManager({
      runtimeDir: join(dir, 'fastfail-' + Math.random().toString(36).slice(2, 8)),
      swarmBoard: {
        async handleAction(action, args) {
          return scenarioFn(action, args);
        }
      },
      listTools: async () => [],
      callTool: async () => ({ isError: false, content: [] })
    });

    const cases = [
      {
        label: 'worker_model_unavailable (post-first)',
        expectedCode: 'worker_model_unavailable',
        expectedMsg: '无法确认指定模型「Carbon」',
        handler(action) {
          if (action === 'create') return { ok: true, swarm_id: 'sw_ff_1' };
          if (action === 'spawn') return { ok: true, seq: 1, name: 'sub1' };
          if (action === 'read') {
            return {
              ok: true,
              posts: [{ seq: 2, from: 'sub1', kind: 'blocker', text: '@coordinator [worker_model_unavailable] 无法确认指定模型「Carbon」' }]
            };
          }
          return { ok: true };
        }
      },
      {
        label: 'hidden_submit_failed (post-first)',
        expectedCode: 'hidden_submit_failed',
        expectedMsg: '首轮提交未获确认',
        handler(action) {
          if (action === 'create') return { ok: true, swarm_id: 'sw_ff_2' };
          if (action === 'spawn') return { ok: true, seq: 1, name: 'sub1' };
          if (action === 'read') {
            return {
              ok: true,
              posts: [{ seq: 2, from: 'sub1', kind: 'blocker', text: '@coordinator [hidden_submit_failed] 首轮提交未获确认（hidden_submit_failed），请核对工作标签页。' }]
            };
          }
          return { ok: true };
        }
      },
      {
        label: 'brief_delivery_failed (heartbeat-first, post absent)',
        expectedCode: 'brief_delivery_failed',
        expectedMsg: 'brief_delivery_failed',
        handler(action) {
          if (action === 'create') return { ok: true, swarm_id: 'sw_ff_3' };
          if (action === 'spawn') return { ok: true, seq: 1, name: 'sub1' };
          if (action === 'read') return { ok: true, posts: [] };
          if (action === 'status') return { ok: true, members: [{ name: 'sub1', state: 'blocked', stop_reason: 'brief_delivery_failed' }] };
          return { ok: true };
        }
      },
      {
        label: 'brief_delivery_failed (heartbeat-first, post lands before re-read)',
        expectedCode: 'brief_delivery_failed',
        expectedMsg: '首轮简报连续三次未能提交（input_missing）',
        calls: 0,
        handler(action, args) {
          if (action === 'create') return { ok: true, swarm_id: 'sw_ff_4' };
          if (action === 'spawn') return { ok: true, seq: 1, name: 'sub1' };
          if (action === 'read') {
            if (typeof args.since === 'number') return { ok: true, posts: [] };
            return {
              ok: true,
              posts: [{ seq: 2, from: 'sub1', kind: 'blocker', text: '@coordinator [brief_delivery_failed] 首轮简报连续三次未能提交（input_missing），请核对工作标签页。' }]
            };
          }
          if (action === 'status') return { ok: true, members: [{ name: 'sub1', state: 'blocked', stop_reason: 'brief_delivery_failed' }] };
          return { ok: true };
        }
      }
    ];

    for (const c of cases) {
      const ffMgr = makeFastFailManager(c.handler);
      const t0 = Date.now();
      const res = await ffMgr.handleAction({
        action: 'run',
        task: 'test fast fail',
        role: 'research',
        backend: 'web_flash',
        timeout_seconds: 60
      }, null, instMeta);
      const elapsed = Date.now() - t0;
      assert.equal(res.ok, false, `${c.label} must fail`);
      assert.equal(res.code, c.expectedCode, `${c.label} must preserve code`);
      assert.ok(String(res.backend_used || '').startsWith('web_flash:'), `${c.label} must keep backend_used`);
      if (c.expectedCode === 'worker_model_unavailable') {
        assert.ok(res.requested_model, `${c.label} must include requested_model`);
      }
      assert.ok(String(res.error || '').includes(c.expectedMsg), `${c.label} error mismatch: ${res.error}`);
      assert.ok(elapsed < 2000, `${c.label} must fast-fail in <2s (got ${elapsed}ms)`);
    }

    // Recoverable generic blocker / needs_user_assist must NOT fast-fail
    let recPoll = 0;
    const recMgr = makeFastFailManager((action) => {
      if (action === 'create') return { ok: true, swarm_id: 'sw_rec_1' };
      if (action === 'spawn') return { ok: true, seq: 1, name: 'sub1' };
      if (action === 'read') {
        recPoll++;
        if (recPoll === 1) {
          return { ok: true, posts: [{ seq: 2, from: 'sub1', kind: 'blocker', text: '@coordinator 临时等待用户验证' }] };
        }
        return { ok: true, posts: [{ seq: 3, from: 'sub1', kind: 'done', text: '已恢复并完成任务' }] };
      }
      if (action === 'status') return { ok: true, members: [{ name: 'sub1', state: 'blocked', stop_reason: 'needs_user_assist' }] };
      return { ok: true };
    });
    const recRes = await recMgr.handleAction({
      action: 'run',
      task: 'recoverable blocker test',
      role: 'research',
      backend: 'web_flash',
      timeout_seconds: 30
    }, null, instMeta);
    assert.equal(recRes.ok, true, 'Generic blocker / needs_user_assist must not be killed early');
    assert.ok(recRes.summary.includes('已恢复并完成任务'));

    // executeFanOut propagates code & error on failed child while preserving sibling success
    let fanIdx = 0;
    const fanMgr = makeFastFailManager((action) => {
      if (action === 'create') return { ok: true, swarm_id: `sw_fan_${++fanIdx}` };
      if (action === 'spawn') return { ok: true, seq: 1, name: 'sub1' };
      if (action === 'read') {
        if (fanIdx === 1) {
          return { ok: true, posts: [{ seq: 2, from: 'sub1', kind: 'blocker', text: '@coordinator [hidden_submit_failed] 提交按钮未触发' }] };
        }
        return { ok: true, posts: [{ seq: 2, from: 'sub1', kind: 'done', text: '兄弟任务成功' }] };
      }
      return { ok: true };
    });
    const fanRes = await fanMgr.handleAction({
      action: 'run',
      backend: 'web_flash',
      max_concurrency: 1,
      timeout_seconds: 60,
      tasks: [{ id: 'bad', task: 'fail child' }, { id: 'good', task: 'ok child' }]
    }, null, instMeta);
    assert.equal(fanRes.ok, true);
    assert.equal(fanRes.partial, true);
    const badItem = fanRes.results.find(x => x.id === 'bad');
    const goodItem = fanRes.results.find(x => x.id === 'good');
    assert.equal(badItem?.ok, false);
    assert.equal(badItem?.code, 'hidden_submit_failed');
    assert.ok(String(badItem?.error || '').includes('提交按钮未触发'));
    assert.equal(goodItem?.ok, true);
    assert.ok(goodItem?.summary.includes('兄弟任务成功'));
    console.log('[PASS] runViaWebFlash fast-fail (<2s), brief error codes, recoverable blocker, and executeFanOut propagation');

    // 10. VM sandbox tests for auto-insert/swarm-client.js (wake confirmation, slot release, watermark clamp)
    const swarmClientSrc = await readFile(new URL('../auto-insert/swarm-client.js', import.meta.url), 'utf8');
    const scGlobal = {};
    runInNewContext(swarmClientSrc, {
      globalThis: scGlobal,
      location: { pathname: '/app/abc123', hash: '' },
      history: { replaceState() {} },
      document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
      setTimeout, clearTimeout, setInterval, clearInterval,
      URLSearchParams, URL, console
    });
    const memStorage = new Map();
    const fakeSessionStorage = {
      getItem: (k) => memStorage.has(k) ? memStorage.get(k) : null,
      setItem: (k, v) => memStorage.set(k, String(v)),
      removeItem: (k) => memStorage.delete(k)
    };
    const slotOps = [];
    const submittedPrompts = [];
    let nextSubmitReturn = undefined;
    let engineBusy = false;
    const sc = scGlobal.GeminiOfficeSwarmClient.create({
      getSessionStorage: () => fakeSessionStorage,
      getLocation: () => ({ pathname: '/app/abc123', hash: '' }),
      sendRuntimeMessage: async (msg) => {
        if (msg?.type === 'gemini-office:swarm') {
          if (msg.op === 'swarm_submit_slot') {
            const id = `slot_${slotOps.length + 1}`;
            slotOps.push({ op: 'acquire', slot_id: id });
            return { ok: true, granted: true, slot_id: id, expires_at: Date.now() + 30_000, waited_ms: 0 };
          }
          if (msg.op === 'swarm_release_slot') {
            slotOps.push({ op: 'release', slot_id: msg.slot_id, ok: msg.ok });
            return { ok: true };
          }
        }
        return { ok: true };
      }
    });
    const readCoordSeen = () => JSON.parse(fakeSessionStorage.getItem(sc.SWARM_COORDINATOR_STORAGE_KEY) || '{}').last_seq_seen;
    // Initialize coordinator meta via action:"create"
    sc.observeToolReceipt({ name: 'office.swarm' }, { action: 'create' }, { ok: true, swarm_id: 'sw_vm_1', head_seq: 1 });
    assert.equal(readCoordSeen(), 1);

    // 10a. submitPrompt returning undefined must NOT drop queued post, must NOT advance last_seq_seen, and must release slot
    sc.attachEngine({
      isReady: () => true,
      isBusy: () => engineBusy,
      submitPrompt: async (text) => {
        submittedPrompts.push(text);
        return nextSubmitReturn;
      }
    });
    const wake1 = await sc.handleWakeEvent({
      swarm_id: 'sw_vm_1',
      worker_name: 'coordinator',
      posts: [{ seq: 2, from: 'w1', kind: 'result', text: 'first wake #2' }]
    });
    assert.equal(wake1.ok, false, 'undefined submitPrompt result must be treated as deferred failure');
    assert.equal(wake1.deferred, true);
    assert.equal(readCoordSeen(), 1, 'last_seq_seen must not advance when submitPrompt returns undefined');
    assert.ok(slotOps.some(op => op.op === 'release' && op.ok === false), 'Submit slot must be released with ok:false');

    // Busy queued wake post #2 followed by observeToolReceipt(status{head_seq:2}) must NOT be dropped or advance watermark
    engineBusy = true;
    sc.observeToolReceipt({ name: 'office.swarm' }, { action: 'status', swarm_id: 'sw_vm_1' }, { ok: true, swarm_id: 'sw_vm_1', head_seq: 2 });
    assert.equal(readCoordSeen(), 1, 'status receipt carrying head_seq must not advance last_seq_seen');

    // Subsequent read receipt returning only #3 must clamp watermark below still-pending #2
    sc.observeToolReceipt({ name: 'office.swarm' }, { action: 'read', swarm_id: 'sw_vm_1' }, {
      ok: true,
      swarm_id: 'sw_vm_1',
      head_seq: 3,
      posts: [{ seq: 3, from: 'w1', kind: 'result', text: 'later post #3' }]
    });
    assert.equal(readCoordSeen(), 1, 'read receipt missing queued #2 must clamp watermark below #2');

    // Now turn becomes idle and submitPrompt succeeds -> queued post #2 dispatches once and advances watermark
    engineBusy = false;
    nextSubmitReturn = { ok: true };
    const beforeRetryCount = submittedPrompts.length;
    sc.onTurnIdle();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(submittedPrompts.length, beforeRetryCount + 1, 'onTurnIdle must retry queued post #2 once');
    assert.ok(submittedPrompts.at(-1).includes('first wake #2'), 'Retried prompt must contain queued post #2');
    assert.equal(readCoordSeen(), 2, 'Successful retry must advance last_seq_seen to 2');

    // Second idle call must NOT double-dispatch #2
    sc.onTurnIdle();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(submittedPrompts.length, beforeRetryCount + 1, 'Completed wake post must not be dispatched twice');
    sc.stop();
    console.log('[PASS] swarm-client VM sandbox: undefined submit rollback + slot release + status/read watermark clamping');

    // 11. VM sandbox checks for relay-background.js & native-mcp-engine.js timeout & wave-batching functions
    const relaySrc = await readFile(new URL('../auto-insert/relay-background.js', import.meta.url), 'utf8');
    const engineSrc = await readFile(new URL('../auto-insert/native-mcp-engine.js', import.meta.url), 'utf8');
    const extractFn = (src, startMarker, endMarker) => {
      const start = src.indexOf(startMarker);
      assert.ok(start >= 0, `Missing marker: ${startMarker}`);
      const end = src.indexOf(endMarker, start);
      assert.ok(end > start, `Missing end marker: ${endMarker}`);
      return src.slice(start, end);
    };

    const relayTimeoutCtx = runInNewContext(
      `${extractFn(relaySrc, 'const HELPER_RPC_TIMEOUT_MS=', 'function isHeavyWriterCall(')}\n` +
      `${extractFn(relaySrc, 'function resolveDynamicLongTimeoutMs(name,args) {', '\nfunction ')}; ({ resolveDynamicLongTimeoutMs });`,
      {}
    );
    assert.equal(relayTimeoutCtx.resolveDynamicLongTimeoutMs('office.subagent', { action: 'run' }), 630000);
    assert.equal(relayTimeoutCtx.resolveDynamicLongTimeoutMs('office.subagent', {}), 630000);
    assert.equal(relayTimeoutCtx.resolveDynamicLongTimeoutMs('office.subagent', { action: 'run', async: true }), 0);
    assert.equal(relayTimeoutCtx.resolveDynamicLongTimeoutMs('office.subagent', { action: 'status', run_id: 'r1' }), 0);

    const engineHelpersCtx = runInNewContext(
      `const HEAVY_RPC_HARD_TIMEOUT_MS=660000;\n` +
      `const LONG_EXEC_TOOL_NAMES=new Set(['office.python_script','office.code_exec','office.code_check']);\n` +
      `const protocol = { pure: (c) => c.name === 'office.subagent' };\n` +
      `${extractFn(engineSrc, 'function resolveDynamicLongHardTimeoutMs(name,args){', '\n  function resolveRpcHardTimeoutMs(')}\n` +
      `${extractFn(engineSrc, 'function isWaveBatchableRead(c,curCatalog){', '\n  function ')};\n` +
      `${extractFn(engineSrc, 'function isChainableWaveRead(c,curCatalog,owner){', '\n  function ')};\n` +
      `({ resolveDynamicLongHardTimeoutMs, isWaveBatchableRead, isChainableWaveRead });`,
      {}
    );
    const catalog = { tools: [{ name: 'office.subagent', inputSchema: { type: 'object' } }] };
    assert.equal(engineHelpersCtx.resolveDynamicLongHardTimeoutMs('office.subagent', { action: 'run' }), 660000);
    assert.equal(engineHelpersCtx.resolveDynamicLongHardTimeoutMs('office.subagent', {}), 660000);
    assert.equal(engineHelpersCtx.resolveDynamicLongHardTimeoutMs('office.subagent', { action: 'run', async: true }), 0);
    assert.equal(engineHelpersCtx.resolveDynamicLongHardTimeoutMs('office.subagent', { action: 'status' }), 0);
    assert.equal(engineHelpersCtx.isWaveBatchableRead({ name: 'office.subagent', args: { action: 'run' } }, catalog), false);
    assert.equal(engineHelpersCtx.isWaveBatchableRead({ name: 'office.subagent', args: {} }, catalog), false);
    assert.equal(engineHelpersCtx.isWaveBatchableRead({ name: 'office.subagent', args: { action: 'status' } }, catalog), true);
    assert.equal(engineHelpersCtx.isChainableWaveRead({ name: 'office.subagent', args: { action: 'run' } }, catalog, {}), false);
    assert.equal(engineHelpersCtx.isChainableWaveRead({ name: 'office.subagent', args: {} }, catalog, {}), false);
    assert.equal(engineHelpersCtx.isChainableWaveRead({ name: 'office.subagent', args: { action: 'list' } }, catalog, {}), true);
    console.log('[PASS] relay-background & native-mcp-engine: 630s/660s sync subagent timeouts + wave-batch exclusion');

    // 12. Regression test: stale cross-process .swarm.lock reclaimed immediately without ReferenceError deadlock
    {
      const { createHash } = await import('node:crypto');
      const { access, mkdir, writeFile: writeLockFile } = await import('node:fs/promises');
      const staleStateDir = join(dir, 'stale-lock-state');
      const lockDir = join(staleStateDir, '.swarm-locks');
      await mkdir(lockDir, { recursive: true });
      const lockPathFor = (key) => join(lockDir, `${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24)}.swarm.lock`);
      const staleSwarmId = 'sw_stale_lock';
      const admissionLock = lockPathFor('admission');
      const rosterLock = lockPathFor(`roster:${staleSwarmId}`);
      await writeLockFile(admissionLock, JSON.stringify({ pid: 99999999, ts: 1, key: 'admission' }), 'utf8');
      await writeLockFile(rosterLock, JSON.stringify({ pid: 99999999, ts: 1, key: `roster:${staleSwarmId}` }), 'utf8');

      const staleBoard = createSwarmBoard({ stateDir: staleStateDir });
      const staleMeta = { browser_instance: 'test-stale-1', chat_tab_id: 200 };
      const t0 = Date.now();
      const createdStale = await staleBoard.handleAction('create', {
        swarm_id: staleSwarmId,
        title: 'stale-lock-reclaim',
        browser_instance: 'test-stale-1'
      }, staleMeta);
      const createMs = Date.now() - t0;
      assert.equal(createdStale.ok, true, `create must reclaim stale roster lock: ${createdStale.error || createdStale.code || ''}`);
      assert.ok(createMs < 1500, `create must reclaim stale roster lock in <1500ms (got ${createMs}ms)`);

      const t1 = Date.now();
      const spawnedStale = await staleBoard.handleAction('spawn', {
        swarm_id: staleSwarmId,
        name: 'w1',
        brief: 'reclaim stale admission lock',
        workspace: 'inherit'
      }, staleMeta);
      const spawnMs = Date.now() - t1;
      assert.equal(spawnedStale.ok, true, `spawn must reclaim stale admission lock: ${spawnedStale.error || spawnedStale.code || ''}`);
      assert.ok(spawnMs < 1500, `spawn must reclaim stale admission lock in <1500ms (got ${spawnMs}ms)`);

      await assert.rejects(() => access(rosterLock), 'stale roster lock file must be removed after create');
      await assert.rejects(() => access(admissionLock), 'stale admission lock file must be removed after spawn');
      console.log(`[PASS] Stale cross-process lock reclamation (create ${createMs}ms, spawn ${spawnMs}ms)`);
    }

    // 13. Regression test: subagent permission lockouts, verify/extract writable lease, alias normalization,
    //     ownBoard exemption, readonly sillytavern-card skill checks, and writable Swarm worker prose immunity
    {
      // 13a. Role toolset completeness & Tier-1 alias normalization
      assert.deepEqual(
        normalizeSubagentToolNames(['fs', 'py', 'verify']),
        ['office.files', 'office.python_script', 'office.code_check', 'office.verify']
      );
      for (const r of ['code', 'verify', 'extract']) {
        const list = defaultAllowedToolsForRole(r);
        assert.ok(list.includes('office.project_context'), `${r} toolset must include office.project_context`);
        assert.ok(list.includes('office.tool_help'), `${r} toolset must include office.tool_help`);
      }

      // 13b. web_flash verify & extract receive writable lease; omitted role with write task upgrades to executor; explicit research stays inherit
      const permEvents = [];
      const permMgr = createSubagentManager({
        runtimeDir: join(dir, 'perm-runtime'),
        useDpapi: false,
        swarmBoard: {
          async handleAction(action, a) {
            permEvents.push({ action, args: a });
            if (action === 'create') return { ok: true, swarm_id: 'sw_perm_' + permEvents.length };
            if (action === 'spawn') return { ok: true, seq: 1 };
            if (action === 'read') return { ok: true, posts: [{ seq: 2, from: 'sub1', kind: 'done', text: 'ok' }] };
            return { ok: true };
          }
        },
        callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
        listTools: async () => []
      });

      for (const wRole of ['verify', 'extract']) {
        permEvents.length = 0;
        const r = await permMgr.handleAction({ action: 'run', task: `run ${wRole} checks`, role: wRole, backend: 'web_flash' });
        assert.equal(r.ok, true);
        assert.equal(r.workspace_mode, 'lease', `${wRole} web_flash subagent must receive writable lease`);
        const sp = permEvents.find(e => e.action === 'spawn');
        assert.equal(sp?.args?.workspace, 'lease');
        assert.deepEqual(sp?.args?.owned_paths, ['**']);
      }

      // Omitted role with explicit write task -> upgrades to executor (lease)
      permEvents.length = 0;
      const rAutoWrite = await permMgr.handleAction({
        action: 'run',
        task: '初始化角色卡源码并打包导出',
        backend: 'web_flash'
      });
      assert.equal(rAutoWrite.ok, true);
      assert.equal(rAutoWrite.role, 'executor', 'omitted role with write task must auto-upgrade to executor');
      assert.equal(rAutoWrite.workspace_mode, 'lease');

      // Omitted role with mutating allowed_tools -> upgrades to executor (lease)
      permEvents.length = 0;
      const rAutoTools = await permMgr.handleAction({
        action: 'run',
        task: 'inspect workspace',
        allowed_tools: ['fs', 'py'],
        backend: 'web_flash'
      });
      assert.equal(rAutoTools.ok, true);
      assert.equal(rAutoTools.role, 'executor', 'omitted role with mutating allowed_tools must auto-upgrade to executor');
      assert.equal(rAutoTools.workspace_mode, 'lease');

      // Explicit role: "research" stays read-only inherit even if task mentions writing
      permEvents.length = 0;
      const rExpRo = await permMgr.handleAction({
        action: 'run',
        task: '修改并打包',
        role: 'research',
        backend: 'web_flash'
      });
      assert.equal(rExpRo.ok, true);
      assert.equal(rExpRo.role, 'research');
      assert.equal(rExpRo.workspace_mode, 'inherit');

      // 13c. Read-only sillytavern-card run_skill actions allowed in readonly mode; mutating init blocked
      for (const roSub of ['validate', 'scan_cliches', 'simulate', 'list_projects']) {
        assert.equal(
          isAllowed({ mode: 'readonly' }, 'office', 'project_context', {
            action: 'run_skill',
            slug: 'sillytavern-card',
            params: { action: roSub }
          }),
          true,
          `readonly must allow sillytavern-card ${roSub}`
        );
      }
      assert.equal(
        isAllowed({ mode: 'readonly' }, 'office', 'project_context', {
          action: 'run_skill',
          slug: 'sillytavern-card',
          params: { action: 'init' }
        }),
        false,
        'readonly must block sillytavern-card init'
      );

      // 13d. Frontend protocol: ownBoard bypasses explicitOnly/reviewOnly; writable Swarm worker ignores prose downgrade
      const proto = globalThis.GeminiOfficeProtocol;
      const prevClient = globalThis.GeminiOfficeSwarmClient;
      try {
        globalThis.GeminiOfficeSwarmClient = {
          getSwarmContext: () => ({ swarm_id: 'sw_test_perm', worker_name: 'sub1', workspace_mode: 'lease' })
        };
        const owner = {
          grant: { explicitOnly: 'office.files', reviewOnly: true, explainOnly: true },
          allowed: ['office.files']
        };
        assert.equal(
          proto.isToolCallAllowed(owner, {
            name: 'office.swarm',
            args: { action: 'post', swarm_id: 'sw_test_perm', kind: 'done', text: 'done' }
          }, []),
          true,
          'ownBoard report must bypass explicitOnly/reviewOnly/explainOnly'
        );
        const envelope = '【Swarm Worker 任务简报】\n只使用 office.files 查看，暂不修改任何文件。';
        const g = proto.humanGrant(envelope, {}, '', []);
        assert.equal(Boolean(g.reviewOnly), false, 'writable lease worker must not be downgraded to reviewOnly by brief prose');
        assert.equal(g.explicitOnly, '', 'worker envelope must not trigger explicitOnly restriction');
        assert.equal(Boolean(g.explainOnly), false, 'worker envelope must not trigger explainOnly restriction');
      } finally {
        if (prevClient === undefined) delete globalThis.GeminiOfficeSwarmClient;
        else globalThis.GeminiOfficeSwarmClient = prevClient;
      }
      console.log('[PASS] Subagent permission regressions (verify/extract lease, auto-upgrade, alias map, readonly skill & ownBoard/prose immunity)');
    }
  } finally {
    if (mockServer) await new Promise(r => mockServer.close(r));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
