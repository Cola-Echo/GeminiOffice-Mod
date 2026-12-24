import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import '../auto-insert/native-protocol.js';
import '../auto-insert/budget-planner.js';
import '../auto-insert/work-origin.js';
import { AUTONOMOUS_DEFAULT_OVERRIDES, defaultOverridesForMode } from '../cua-v2/policy-sot.mjs';
import { isReadOnlyToolCall } from '../policy.mjs';
import { inlineBudgetFor, resolveEffectiveInlineBudget, truncateAndSpillContent } from '../cua-v2/native-gateway.mjs';
import { createSubagentManager } from '../cua-v2/subagent-manager.mjs';
import { toolHelp } from '../office/server.mjs';

const execFileAsync = promisify(execFile);

async function main() {
  const protocol = globalThis.GeminiOfficeProtocol;
  const budgetMod = globalThis.GeminiOfficeBudget;
  assert.ok(protocol, 'GeminiOfficeProtocol must load');
  assert.ok(budgetMod, 'GeminiOfficeBudget must load');

  // 1. Protocol parsing edge cases (nested fences, truncated JSONL, alias routing)
  const token = 'tok12345';
  const nestedPayload = [
    '~~~~jsonl',
    JSON.stringify({ tool: 'fs', id: 'c1', turn: token, args: { action: 'write_text', path: 'a.md', content: '```js\nconst x = 1;\n```' } }),
    JSON.stringify({ tool: 'verify', id: 'c2', turn: token, args: { target: 'npm:test' } }),
    '~~~~',
    '【本轮工具已就绪】'
  ].join('\n');
  const parsedNested = protocol.packets(nestedPayload, token);
  assert.equal(parsedNested.length, 2, 'must parse calls with nested triple-backtick code blocks');
  assert.equal(parsedNested[0].name, 'office.files');
  assert.equal(parsedNested[1].name, 'office.code_check', 'verify({target}) must route to office.code_check');

  const truncatedPayload = `~~~~jsonl\n{"tool":"fs","id":"c1","turn":"${token}","args":{"action":"list"`;
  const parsedTrunc = protocol.packets(truncatedPayload, token);
  assert.equal(parsedTrunc.length, 0, 'truncated incomplete JSONL must not emit partial call');
  assert.equal(protocol.resolveToolAlias('verify', { action: 'targets' }).canonical, 'office.code_check');
  assert.equal(protocol.resolveToolAlias('verify', { paths: ['a.txt'] }).canonical, 'office.verify');
  console.log('[PASS] Protocol parser edge cases (nested fences, truncated JSONL, verify->code_check routing)');

  // 2. Tier-1 orthogonal convergence & autonomous Turn-1 prompt alignment
  const sampleTools = [
    { name: 'office.files', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
    { name: 'office.apply_patch', inputSchema: { type: 'object', properties: { patch: { type: 'string' } } } },
    { name: 'office.git', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
    { name: 'office.exec_pty', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'office.verify', inputSchema: { type: 'object', properties: { paths: { type: 'array' } } } },
    { name: 'office.code_check', inputSchema: { type: 'object', properties: { action: { type: 'string' }, target: { type: 'string' } } } },
    { name: 'office.subagent', inputSchema: { type: 'object', properties: { task: { type: 'string' }, tasks: { type: 'array' } } } },
    { name: 'office.ask_user', inputSchema: { type: 'object', properties: { questions: { type: 'array' } } } },
    { name: 'office.python_script', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
    { name: 'office.code_patch', inputSchema: { type: 'object', properties: { files: { type: 'array' } } } },
    { name: 'office.code_exec', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'office.swarm', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },
    { name: 'office.query', inputSchema: { type: 'object', properties: { sources: { type: 'array' } } } },
    { name: 'office.project_context', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['browse', 'search', 'save_skill', 'delete_skill', 'run_skill', 'search_capsules', 'task_threads'] }, query: { type: 'string' } } } }
  ];
  const guide = protocol.guide(
    {
      tools: sampleTools,
      environment: { policy_mode: 'autonomous', confirm_program_exec: true }
    },
    token,
    'E:/Workspace/GeminiOffice-Mod',
    { intent: '检查并修复项目里的 bug', toolViewMode: 'tier1' }
  );
  assert.ok(guide.includes('office.code_check') || guide.includes('verify({target:'), 'autonomous Turn-1 guide must advertise controlled verify channel');
  assert.ok(guide.includes('shell（office.exec_pty）与 office.python_script 默认受程序执行策略拦截'), 'autonomous Turn-1 guide must warn about both shell and python_script');
  assert.ok(!guide.includes('office.code_patch'), 'Tier-1 index must hide overlapping legacy office.code_patch');
  assert.ok(!guide.includes('office.code_exec'), 'Tier-1 index must hide overlapping legacy office.code_exec');
  assert.ok(guide.includes('task_threads') && guide.includes('search_capsules'), 'Tier-1 footer must advertise cross-session task_threads/search_capsules recall');
  assert.throws(
    () => globalThis.geminiOfficeWorkUrl('https://gemini.google.com/app/test'),
    /protected_page.*task_threads/
  );
  console.log('[PASS] Tier-1 orthogonal convergence, cross-session recall hint & autonomous Turn-1 prompt alignment');

  // 3. Node <-> Python dual-side policy & controlled code_check consistency
  assert.equal(AUTONOMOUS_DEFAULT_OVERRIDES.confirm_program_exec, true);
  assert.equal(defaultOverridesForMode('autonomous').confirm_program_exec, true);
  assert.equal(isReadOnlyToolCall('office.code_check', { action: 'targets' }), true, 'Node policy must treat code_check(targets) as read-only');
  assert.equal(isReadOnlyToolCall('office.code_check', { target: 'list' }), true, 'Node policy must treat code_check({target:"list"}) as read-only');
  assert.equal(isReadOnlyToolCall('office.code_check', { action: 'cancel', target: 'list', run_id: 'r1' }), false, 'cancel with target:"list" must NOT bypass read-only gate');
  assert.equal(isReadOnlyToolCall('office.code_check', { action: 'start', target: 'npm:test' }), false, 'code_check(start) is execution, not read-only');
  assert.equal(isReadOnlyToolCall('office.code_context', { mode: 'edit_diff' }), true, 'code_context(edit_diff) must be read-only');
  assert.equal(isReadOnlyToolCall('office.code_context', { mode: 'revert_file', path: 'a.txt' }), false, 'code_context(revert_file) must NOT be read-only');
  assert.equal(protocol.readOnlyCall({ name: 'office.code_check', args: { action: 'targets' } }), true);
  assert.equal(protocol.readOnlyCall({ name: 'office.code_check', args: { action: 'cancel', target: 'list', run_id: 'r1' } }), false);

  const officePy = resolve('office-python/Scripts/python.exe');
  const pyBin = fs.existsSync(officePy) ? officePy : 'python';
  const pyCheckScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path('office').resolve()))
from code_checks import targets, _validate_extra_args
from job_approval import _autonomous_chat_refusal
import code_project, subprocess, tempfile

root = Path('.').resolve()
t = targets(root)
assert 'npm:test' in t, f'missing npm:test in {sorted(t)}'
assert 'node:syntax' in t and 'node:run-all' in t
# Verify shell injection rejected
bad_ok = False
try:
    _validate_extra_args(['tests/run-all.mjs; calc.exe'], 'node:test')
except ValueError:
    bad_ok = True
assert bad_ok, 'shell metacharacter must be rejected'
# Verify autonomous refusal blocks exec_pty program calls
ref = _autonomous_chat_refusal(
    {'mode': 'autonomous', 'explicit_v2': True, 'overrides': {'confirm_program_exec': True}},
    {'_run_id': 'run_1', '_chat_session_id': 'chat:/app/abc'},
    'office.exec_pty', 'program', 's1'
)
assert ref and ref.get('error_code') == 'policy_denied', f'expected policy_denied, got {ref}'

# Verify edit_diff & revert_file in both Git repo (incl. untracked) and non-Git folder
with tempfile.TemporaryDirectory(prefix='go-editdiff-git-') as gtmp:
    groot = Path(gtmp).resolve()
    subprocess.run(['git', 'init'], cwd=groot, check=True, capture_output=True)
    subprocess.run(['git', 'config', 'user.email', 'test@example.com'], cwd=groot, check=True, capture_output=True)
    subprocess.run(['git', 'config', 'user.name', 'Test'], cwd=groot, check=True, capture_output=True)
    f1 = groot / 'hello.txt'
    f1.write_text('line1\\nline2\\n', encoding='utf-8')
    subprocess.run(['git', 'add', 'hello.txt'], cwd=groot, check=True, capture_output=True)
    subprocess.run(['git', 'commit', '-m', 'init'], cwd=groot, check=True, capture_output=True)
    f1.write_text('line1\\nline2-edited\\nline3\\n', encoding='utf-8')
    f2 = groot / 'brand_new.txt'
    f2.write_text('alpha\\nbeta\\n', encoding='utf-8')
    ed = code_project.edit_diff(groot, {})
    assert ed['ok'] and ed['source'] == 'git', ed
    by_p = {x['path']: x for x in ed['files']}
    assert 'hello.txt' in by_p and by_p['hello.txt']['added'] == 2 and by_p['hello.txt']['removed'] == 1, by_p
    assert 'brand_new.txt' in by_p and by_p['brand_new.txt']['status'] == 'added' and by_p['brand_new.txt']['added'] == 2, by_p
    rv1 = code_project.revert_file(groot, {'path': 'hello.txt'})
    assert rv1['ok'] and f1.read_text(encoding='utf-8') == 'line1\\nline2\\n'
    rv2 = code_project.revert_file(groot, {'path': 'brand_new.txt'})
    assert rv2['ok'] and not f2.exists()

with tempfile.TemporaryDirectory(prefix='go-editdiff-plain-') as ptmp:
    proot = Path(ptmp).resolve()
    receipts = proot / '.receipts'
    receipts.mkdir(parents=True, exist_ok=True)
    nf = proot / 'notes.md'
    nf.write_text('old line\\n', encoding='utf-8')
    before_sha = code_project.sha(nf.read_bytes())
    after_bytes = b'old line\\nnew line\\n'
    key = 'a' * 64
    def _atomic_json(p, obj):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(obj, ensure_ascii=False), encoding='utf-8')
    res = code_project.commit_plan_locked(proot, [(nf, before_sha, after_bytes)], key, receipts, _atomic_json)
    assert res['phase'] == 'applied'
    # Second sequential edit on the exact same file: each checkpoint must diff ONLY its own step
    after_bytes_2 = b'old line\\nnew line\\nthird line\\nfourth line\\n'
    key2 = 'b' * 64
    res2 = code_project.commit_plan_locked(proot, [(nf, code_project.sha(after_bytes), after_bytes_2)], key2, receipts, _atomic_json)
    assert res2['phase'] == 'applied'
    edp = code_project.edit_diff(proot, {}, receipts=receipts)
    assert edp['ok'] and edp['source'] == 'history' and len(edp['files']) == 1 and edp['files'][0]['added'] == 3, edp
    edc1 = code_project.edit_diff(proot, {'checkpoint_id': res['checkpoint_id']}, receipts=receipts)
    assert edc1['ok'] and edc1['source'] == 'checkpoint' and edc1['files'][0]['added'] == 1 and edc1['files'][0]['removed'] == 0, edc1
    edc2 = code_project.edit_diff(proot, {'checkpoint_id': res2['checkpoint_id']}, receipts=receipts)
    assert edc2['ok'] and edc2['source'] == 'checkpoint' and edc2['files'][0]['added'] == 2 and edc2['files'][0]['removed'] == 0, edc2
    rvp = code_project.revert_file(proot, {'path': 'notes.md'}, receipts=receipts)
    assert rvp['ok'] and nf.read_text(encoding='utf-8') == 'old line\\n'
    edp2 = code_project.edit_diff(proot, {}, receipts=receipts)
    assert edp2['ok'] and len(edp2['files']) == 0, edp2

# Verify unbound mode (no project_root, e.g. Temp/Desktop write) returns +lines & diff
with tempfile.TemporaryDirectory(prefix='go-editdiff-unbound-') as utmp:
    uf = Path(utmp).resolve() / 'standalone.json'
    uf.write_text('{\\n  "a": 1,\\n  "b": 2\\n}\\n', encoding='utf-8')
    with code_project.path_access_scope('read'):
        edu = code_project.edit_diff(None, {'paths': [str(uf)]})
    assert edu['ok'] and edu['source'] == 'local', edu
    matched_u = [x for x in edu['files'] if x['path'].lower().endswith('standalone.json')]
    assert matched_u and matched_u[0]['added'] == 4 and matched_u[0]['status'] == 'added', matched_u

print(json.dumps({'ok': True, 'targets_count': len(t)}))
`;
  const { stdout: pyOut } = await execFileAsync(pyBin, ['-c', pyCheckScript], { timeout: 15000 });
  const pyParsed = JSON.parse(pyOut.trim().split('\n').pop());
  assert.equal(pyParsed.ok, true);
  console.log(`[PASS] Node <-> Python dual-side policy & code_check safety verified (${pyParsed.targets_count} targets)`);

  // 4. Extracted budget-planner.js & office.batch / tool_help inline budget
  const rem = budgetMod.computeRemainingRoundBudget({ calls: {} }, 1, 8, { ctxSt: { limit: 128000, total: 20000 } });
  assert.ok(rem.callBudgetChars <= 6000, 'equal split across 8 calls should be ~6000');
  const batchDisp = budgetMod.resolveCallDispatchBudget('office.batch', rem);
  assert.equal(batchDisp.callBudgetChars, 15000, 'office.batch must receive 15000 floor when round has headroom');
  const effBatch = resolveEffectiveInlineBudget('office.batch', { steps: [1, 2, 3, 4] }, { call_budget_chars: 6000, round_budget_chars: 20480 });
  assert.equal(effBatch.budget, 15000);
  assert.equal(inlineBudgetFor('office.tool_help', { tools: ['office.subagent', 'office.files'] }), 15000);
  const batchHelp = toolHelp({ tools: ['office.subagent', 'office.code_check'] });
  assert.equal(batchHelp.ok, true);
  assert.equal(batchHelp.batch, true);
  assert.equal(batchHelp.count, 2);
  console.log('[PASS] Extracted budget-planner.js, office.batch budget & batch tool_help verified');

  // 5. Subagent fan-out string[], run_id, slim list, subdir mtime cache & web_flash fallback semaphore
  const dir = await mkdtemp(join(tmpdir(), 'go-baseline-'));
  const proj = join(dir, 'proj');
  await mkdir(join(proj, 'nested'), { recursive: true });
  await writeFile(join(proj, 'nested', 'mod.js'), 'export const x = 1;\n', 'utf8');

  let failApi = false;
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    if (failApi) { res.statusCode = 500; res.end('down'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      model: 'mock-m',
      usage: { total_tokens: 30 },
      choices: [{ message: { role: 'assistant', content: 'Z'.repeat(2400) } }]
    }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));

  let activeFlash = 0, peakFlash = 0;
  const mockSwarm = {
    async handleAction(act) {
      if (act === 'create') return { ok: true, swarm_id: 'sw_' + Math.random().toString(16).slice(2, 6) };
      if (act === 'spawn') { activeFlash++; peakFlash = Math.max(peakFlash, activeFlash); return { ok: true, seq: 1 }; }
      if (act === 'wait' || act === 'read') { await new Promise(r => setTimeout(r, 40)); return { ok: true, last_seq: 2, posts: [{ seq: 2, from: 'sub1', kind: 'done', text: 'fallback ok' }] }; }
      if (act === 'kill') { activeFlash = Math.max(0, activeFlash - 1); return { ok: true }; }
      return { ok: true };
    }
  };
  try {
    const mgr = createSubagentManager({
      runtimeDir: dir,
      swarmBoard: mockSwarm,
      useDpapi: false,
      listTools: async () => [],
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] })
    });
    await mgr.handleControl('subagent_upsert_profile', {
      name: 'MockBase',
      base_url: `http://127.0.0.1:${srv.address().port}/v1`,
      model: 'mock-m',
      api_key: 'sk-base'
    });
    const fo = await mgr.handleAction({ action: 'run', backend: 'openai_compat', project_root: proj, tasks: ['查 A', '查 B'] });
    assert.equal(fo.ok, true);
    assert.ok(fo.results[0].run_id?.startsWith('sub_'));
    assert.equal(fo.results[0].summary.length, 2400);

    const listed = await mgr.handleAction({ action: 'list' });
    assert.equal(listed.runs[0].result, undefined);
    assert.equal(listed.runs[0].summary_chars, 2400);

    await new Promise(r => setTimeout(r, 25));
    await writeFile(join(proj, 'nested', 'mod.js'), 'export const x = 2;\n', 'utf8');
    const reRun = await mgr.handleAction({ action: 'run', role: 'research', backend: 'openai_compat', project_root: proj, task: '查 A' });
    assert.notEqual(reRun.cached, true);

    failApi = true;
    const fb = await mgr.handleAction({ action: 'run', backend: 'auto', max_concurrency: 5, no_cache: true, tasks: ['f1', 'f2', 'f3', 'f4'] });
    assert.equal(fb.ok, true);
    assert.equal(fb.succeeded, 4);
    assert.ok(peakFlash <= 2, `fallback peak must be <= 2, got ${peakFlash}`);

    // Fallback result must NOT pollute primary openai_compat cache key
    const fbSingle = await mgr.handleAction({ action: 'run', role: 'research', backend: 'auto', project_root: proj, task: 'fallback-cache-check' });
    assert.equal(fbSingle.ok, true);
    failApi = false;
    const recovered = await mgr.handleAction({ action: 'run', role: 'research', backend: 'auto', project_root: proj, task: 'fallback-cache-check' });
    assert.notEqual(recovered.cached, true, 'fallback web_flash result must not pollute primary openai_compat cache');
    assert.ok(recovered.backend_used?.startsWith('openai_compat:'), 'recovered call must use openai_compat');
    console.log(`[PASS] Subagent fan-out, slim list, subdir cache invalidation & fallback semaphore (peak=${peakFlash}) verified`);
  } finally {
    await new Promise(r => srv.close(r));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
