import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import '../auto-insert/native-protocol.js';
import { isAllowed } from '../policy.mjs';
import { createSubagentProfileStore } from '../cua-v2/subagent-profiles.mjs';
import { createSubagentManager, discoverCustomAgents } from '../cua-v2/subagent-manager.mjs';
import { createExternalMcpManager } from '../cua-v2/external-mcp.mjs';
import { extractSwarmWritePaths, isSwarmReadOnlyToolCall } from '../cua-v2/native-gateway.mjs';
import { createSdkBridgeServer } from '../cua-v2/sdk-bridge-server.mjs';
import { SUBAGENT_CONTROL_METHODS } from '../cua-v2/executor-server.mjs';

const execFileAsync = promisify(execFile);

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'go-min-wb-test-'));
  const prevGlobalHome = process.env.GEMINI_OFFICE_GLOBAL_HOME;
  const globalHome = join(dir, 'global-home');
  process.env.GEMINI_OFFICE_GLOBAL_HOME = globalHome;

  try {
    // 1. Subagent per-role model routing + set_default atomic upsert + cleanup on delete
    const store = createSubagentProfileStore({ runtimeDir: dir, useDpapi: false });
    const upFast = await store.upsertProfile({
      id: 'fast-flash',
      name: 'Fast Reader',
      base_url: 'http://127.0.0.1:19999/v1',
      model: 'qwen-turbo',
      api_key: 'sk-fast-123456',
      set_default: true,
      use_for_compaction: true
    });
    assert.equal(upFast.config.default_profile, 'fast-flash');
    assert.equal(upFast.config.use_for_compaction, true);

    await store.upsertProfile({
      id: 'deep-coder',
      name: 'Deep Coder',
      base_url: 'http://127.0.0.1:19999/v1',
      model: 'deepseek-reasoner',
      api_key: 'sk-deep-654321'
    });

    await store.updateSettings({
      role_profiles: {
        research: 'fast-flash',
        code: 'deep-coder',
        extract: 'web_flash'
      }
    });

    const rResearch = await store.resolveRuntimeProfile('', { role: 'research' });
    const rCode = await store.resolveRuntimeProfile('', { role: 'code' });
    const rExtract = await store.resolveRuntimeProfile('', { role: 'extract' });
    assert.equal(rResearch?.id, 'fast-flash');
    assert.equal(rCode?.id, 'deep-coder');
    assert.equal(rExtract, null, 'web_flash role override must bypass OpenAI profile');

    const afterDel = await store.deleteProfile('deep-coder');
    assert.equal(afterDel.role_profiles.code, undefined, 'Deleting profile must clean up role_profiles binding');
    console.log('[PASS] Subagent per-role model routing, set_default upsert & delete cleanup');

    // 2. Custom Markdown Subagents (.gemini/agents/*.md) CRUD & custom system prompt injection
    assert.ok(SUBAGENT_CONTROL_METHODS.has('subagent_list_custom_agents'));
    assert.ok(SUBAGENT_CONTROL_METHODS.has('subagent_save_custom_agent'));
    assert.ok(SUBAGENT_CONTROL_METHODS.has('subagent_delete_custom_agent'));

    const projDir = join(dir, 'repo');
    await execFileAsync('git', ['init', projDir], { timeout: 10000, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: projDir, timeout: 5000, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: projDir, timeout: 5000, windowsHide: true });
    await writeFile(join(projDir, 'app.txt'), 'line1\nline2\n', 'utf8');
    await execFileAsync('git', ['add', 'app.txt'], { cwd: projDir, timeout: 5000, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: projDir, timeout: 10000, windowsHide: true });

    let capturedSystemPrompt = '';
    const mgr = createSubagentManager({
      runtimeDir: dir,
      useDpapi: false,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        capturedSystemPrompt = body.messages?.[0]?.content || '';
        const userText = body.messages?.[1]?.content || '';
        if (userText.includes('WORKTREE_WRITE') && body.messages.length === 2) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              choices: [{
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{
                    id: 'call_wt_1',
                    type: 'function',
                    function: {
                      name: 'office__files',
                      arguments: JSON.stringify({ action: 'write_text', path: 'app.txt', content: 'line1\nworktree_edit\n' })
                    }
                  }]
                }
              }]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '审计与隔离修改已完成。' } }]
          })
        };
      },
      listTools: async () => [{
        name: 'office.files',
        description: 'files',
        inputSchema: { type: 'object', properties: { action: { type: 'string' }, path: { type: 'string' }, content: { type: 'string' } } }
      }],
      callTool: async (name, args) => {
        if (name === 'office.files' && args.action === 'write_text') {
          await writeFile(args.path, args.content, 'utf8');
          return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, path: args.path }) }] };
        }
        return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
      }
    });

    const savedAg = await mgr.handleControl('subagent_save_custom_agent', {
      slug: 'sec-auditor',
      name: '安全审查员',
      description: '专项排查越权漏洞',
      role: 'verify',
      scope: 'project',
      project_root: projDir,
      prompt: '重点核查 SQL 注入与命令注入边界。'
    });
    assert.equal(savedAg.ok, true);
    const discovered = await discoverCustomAgents(projDir);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].slug, 'sec-auditor');

    const customRun = await mgr.handleAction({
      action: 'run',
      role: 'sec-auditor',
      project_root: projDir,
      task: '检查项目安全边界'
    });
    assert.equal(customRun.ok, true);
    assert.ok(capturedSystemPrompt.includes('重点核查 SQL 注入与命令注入边界'), 'Custom agent prompt must be injected');
    console.log('[PASS] Custom Markdown Subagents (.gemini/agents/*.md) CRUD & prompt injection');

    // 3. Git Worktree isolation (dry-run isolation + auto_apply_worktree)
    const wtDry = await mgr.handleAction({
      action: 'run',
      role: 'code',
      workspace: 'worktree',
      auto_apply_worktree: false,
      project_root: projDir,
      task: 'WORKTREE_WRITE'
    });
    assert.equal(wtDry.ok, true);
    assert.equal(wtDry.worktree_isolated, true);
    assert.deepEqual(wtDry.worktree_changed_files, ['app.txt']);
    assert.ok(wtDry.worktree_diff.includes('+worktree_edit'));
    const mainTextAfterDry = await readFile(join(projDir, 'app.txt'), 'utf8');
    assert.equal(mainTextAfterDry.replace(/\r\n/g, '\n'), 'line1\nline2\n', 'Main working tree must stay untouched when auto_apply_worktree is false');

    const wtApply = await mgr.handleAction({
      action: 'run',
      role: 'code',
      workspace: 'worktree',
      auto_apply_worktree: true,
      project_root: projDir,
      task: 'WORKTREE_WRITE'
    });
    assert.equal(wtApply.ok, true);
    assert.equal(wtApply.worktree_applied, true);
    const mainTextAfterApply = await readFile(join(projDir, 'app.txt'), 'utf8');
    assert.equal(mainTextAfterApply.replace(/\r\n/g, '\n'), 'line1\nworktree_edit\n', 'Worktree patch must apply cleanly when auto_apply_worktree is true');
    console.log('[PASS] Subagent Git Worktree isolation & optional clean merge-back');

    // 4. Hunk-level Diff Revert (code_project.py mode:"revert_hunk")
    const multiFile = join(projDir, 'multi.py');
    const origLines = Array.from({ length: 20 }, (_, i) => `line_${i + 1} = ${i + 1}`).join('\n') + '\n';
    await writeFile(multiFile, origLines, 'utf8');
    await execFileAsync('git', ['add', 'multi.py'], { cwd: projDir, timeout: 5000, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'add multi.py'], { cwd: projDir, timeout: 10000, windowsHide: true });

    const modArr = origLines.trimEnd().split('\n');
    modArr[1] = 'line_2 = 999  # hunk 0 edit';
    modArr[18] = 'line_19 = 888  # hunk 1 edit';
    await writeFile(multiFile, modArr.join('\n') + '\n', 'utf8');

    const pyHunkTest = `
import json, sys
from pathlib import Path
sys.path.insert(0, 'office')
import code_project, project_space

root = Path(${JSON.stringify(projDir)}).resolve()
token = project_space.current_root.set(root)
try:
    res = code_project.context(root, {"mode": "revert_hunk", "path": "multi.py", "hunk_index": 0})
    rules_save = project_space.project_context(root, {"action": "save_rule", "slug": "ui-style", "content": "Keep UI dignified and clean."})
    mem_add = project_space.project_context(root, {"action": "append_memory", "note": "Verify schema enums before dispatch."})
    rules_list = project_space.project_context(root, {"action": "list_rules"})
    merged, issue, _ = project_space._load_merged_instructions(root)
    print(json.dumps({
        "hunk": res,
        "rules_save": rules_save,
        "mem_add": mem_add,
        "rules_count": rules_list["total"],
        "merged_files": merged.get("files") if merged else [],
        "merged_text": merged.get("text") if merged else ""
    }))
finally:
    project_space.current_root.reset(token)
`;
    const { stdout: pyOut } = await execFileAsync('python', ['-c', pyHunkTest], { timeout: 15000, windowsHide: true });
    const pyParsed = JSON.parse(pyOut.trim());
    assert.equal(pyParsed.hunk.ok, true);
    assert.equal(pyParsed.hunk.action, 'hunk_reverted');
    assert.equal(pyParsed.hunk.remaining_hunks, 1);

    const afterHunkText = (await readFile(multiFile, 'utf8')).replace(/\r\n/g, '\n');
    assert.ok(afterHunkText.includes('line_2 = 2\n'), 'Hunk 0 must be reverted to original');
    assert.ok(afterHunkText.includes('line_19 = 888  # hunk 1 edit'), 'Hunk 1 must remain intact');
    console.log('[PASS] Hunk-level selective Diff revert (office.code_context mode:"revert_hunk")');

    // 5. Rules & Learned Memories + Dual-side Readonly Policy verification
    assert.equal(pyParsed.rules_save.ok, true);
    assert.equal(pyParsed.mem_add.ok, true);
    assert.ok(pyParsed.rules_count >= 2);
    assert.ok(pyParsed.merged_files.includes('.gemini/rules/ui-style.md'));
    assert.ok(pyParsed.merged_files.includes('.gemini/rules/learned-memories.md'));
    assert.ok(pyParsed.merged_text.includes('Keep UI dignified and clean.'));
    assert.ok(pyParsed.merged_text.includes('Verify schema enums before dispatch.'));

    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'code_context', { mode: 'revert_hunk', path: 'a.py', hunk_index: 0 }), false);
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'project_context', { action: 'list_rules' }), true);
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'project_context', { action: 'run_skill', slug: 'demo' }), false, 'run_skill must be blocked in readonly mode');
    assert.equal(isAllowed({ mode: 'read_only_validation' }, 'office', 'project_context', { action: 'run_skill', slug: 'demo' }), false, 'run_skill must be blocked in read_only_validation mode');
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'project_context', { action: 'save_rule', slug: 'a', content: 'x' }), false);
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'project_context', { action: 'delete_rule', slug: 'a' }), false);
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'project_context', { action: 'append_memory', note: 'x' }), false);
    assert.equal(globalThis.GeminiOfficeProtocol.pure({ name: 'office.project_context', args: { action: 'list_rules' } }), true);
    assert.equal(globalThis.GeminiOfficeProtocol.pure({ name: 'office.project_context', args: { action: 'run_skill', slug: 'demo' } }), false);
    assert.equal(globalThis.GeminiOfficeProtocol.readOnlyCall({ name: 'office.project_context', args: { action: 'run_skill', slug: 'demo' } }), false);
    assert.equal(globalThis.GeminiOfficeProtocol.pure({ name: 'office.project_context', args: { action: 'append_memory', note: 'x' } }), false);
    console.log('[PASS] Project Rules & Learned Memories (.gemini/rules/*.md) + Readonly Policy alignment');

    // 6. Dignified Minimalist UI contract: zero emojis in refactored settings & IDE modules
    const emojiRe = /\p{Extended_Pictographic}/u;
    for (const relFile of ['auto-insert/subagent-settings.js', 'auto-insert/ide-widgets.js']) {
      const src = await readFile(relFile, 'utf8');
      assert.equal(emojiRe.test(src), false, `${relFile} must contain zero emoji characters`);
    }
    const panelSrc = await readFile('auto-insert/workspace-panel.js', 'utf8');
    assert.equal(panelSrc.includes("['settings','⚙'"), false, 'Settings tab must use clean text label without gear emoji');
    assert.ok(panelSrc.includes('showMinimalSettings'), 'workspace-panel.js must implement minimalist settings view');
    assert.ok(panelSrc.includes('showProjectRules'), 'workspace-panel.js must implement project rules & memory manager');
    console.log('[PASS] Dignified minimalist UI invariants (zero emojis, dual-view settings, rules manager)');

    // 7. Multi-engine pool enable/pause, dedicated tool_executor_profile, multi-API failover & Web anti-429 offload protocol
    const poolDir = join(dir, 'pool-runtime');
    const hitModels = [];
    let seenOpenAITools = [];
    const poolMgr = createSubagentManager({
      runtimeDir: poolDir,
      useDpapi: false,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        hitModels.push(body.model);
        if (Array.isArray(body.tools)) {
          seenOpenAITools = body.tools.map(t => t?.function?.name || '');
        }
        if (body.model === 'primary-flaky-coder') {
          return {
            ok: false,
            status: 503,
            text: async () => 'Service temporarily overloaded (503)'
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{ message: { role: 'assistant', content: `由 ${body.model} 完成多步工具托管执行。` } }]
          })
        };
      },
      listTools: async () => [
        { name: 'office.files', description: 'files', inputSchema: { type: 'object', properties: {} } },
        { name: 'office.exec_pty', description: 'pty', inputSchema: { type: 'object', properties: {} } },
        { name: 'office.deliver', description: 'deliver', inputSchema: { type: 'object', properties: {} } },
        { name: 'ext.sqlite.query', description: 'ext sqlite', inputSchema: { type: 'object', properties: {} } },
        { name: 'office.subagent', description: 'recursive', inputSchema: { type: 'object', properties: {} } }
      ],
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] })
    });

    await poolMgr.handleControl('subagent_upsert_profile', {
      id: 'light-default',
      name: 'Light Default',
      base_url: 'http://127.0.0.1:19991/v1',
      model: 'qwen-flash-lite',
      api_key: 'sk-light',
      set_default: true
    });
    await poolMgr.handleControl('subagent_upsert_profile', {
      id: 'primary-tool',
      name: 'Primary Tool Model',
      base_url: 'http://127.0.0.1:19992/v1',
      model: 'primary-flaky-coder',
      api_key: 'sk-primary-tool',
      set_tool_executor: true
    });
    await poolMgr.handleControl('subagent_upsert_profile', {
      id: 'backup-tool',
      name: 'Backup Tool Model',
      base_url: 'http://127.0.0.1:19993/v1',
      model: 'deepseek-v3-backup',
      api_key: 'sk-backup-tool'
    });
    await poolMgr.handleControl('subagent_save_config', {
      tool_executor_profile: 'primary-tool',
      tool_offload_mode: 'strict',
      role_profiles: {}
    });

    // Verify catalog summary exposes dedicated tool executor & strict offload mode
    const catSum = await poolMgr.getCatalogSummary();
    assert.equal(catSum.default_profile, 'light-default');
    assert.equal(catSum.tool_executor_profile, 'primary-tool');
    assert.equal(catSum.tool_executor_model, 'primary-flaky-coder');
    assert.equal(catSum.tool_offload_mode, 'strict');
    assert.equal(catSum.profiles.length, 3, 'All 3 profiles must be simultaneously active in pool');

    // Verify Turn-1 protocol guide emits strict anti-429 offload instruction with designated tool model
    const guideText = globalThis.GeminiOfficeProtocol.guide({
      tools: [
        { name: 'office.files', inputSchema: { type: 'object', properties: {} } },
        { name: 'office.subagent', inputSchema: { type: 'object', properties: {} } }
      ],
      subagent_summary: catSum
    }, 'a1b2c3d4', 'C:\\demo', { intent: '重构代码并跑通全部单元测试' });
    assert.ok(guideText.includes('全量工具托管已启用'), 'Guide must include strict anti-crash offload directive');
    assert.ok(guideText.includes('primary-flaky-coder'), 'Guide must cite designated tool-calling model');
    assert.ok(guideText.includes('role:"executor"'), 'Guide must instruct delegating via executor role');

    // Execute role:"executor" -> hits primary-tool first (503), then automatically fails over to light-default / backup-tool!
    const execRes = await poolMgr.handleAction({
      action: 'run',
      role: 'executor',
      task: '执行 30 步重构与测试'
    });
    assert.equal(execRes.ok, true);
    assert.equal(execRes.failover_used, true, 'Must automatically fail over across enabled API pool on 503');
    assert.equal(hitModels[0], 'primary-flaky-coder', 'Must route executor role to designated tool_executor_profile first');
    assert.ok(hitModels.length >= 2, 'Must attempt next enabled profile in pool');
    assert.ok(seenOpenAITools.some(n => n.includes('exec_pty')), 'executor role must unlock exec_pty');
    assert.ok(seenOpenAITools.some(n => n.includes('deliver')), 'executor role must unlock deliver');
    assert.ok(seenOpenAITools.some(n => n.includes('ext__sqlite__query')), 'executor role must include external MCP tools');
    assert.ok(!seenOpenAITools.some(n => n.includes('subagent')), 'executor role must block recursive subagent');

    // Pause primary-tool without deleting it -> tool_executor_profile automatically shifts to active pool
    const pausedCfg = await poolMgr.handleControl('subagent_set_profile_enabled', { id: 'primary-tool', enabled: false });
    assert.equal(pausedCfg.profiles.find(p => p.id === 'primary-tool')?.enabled, false);
    assert.equal(pausedCfg.profiles.find(p => p.id === 'primary-tool')?.has_api_key, true, 'Pausing profile must preserve encrypted API key');
    const sumAfterPause = await poolMgr.getCatalogSummary();
    assert.equal(sumAfterPause.profiles.length, 2);
    assert.notEqual(sumAfterPause.tool_executor_profile, 'primary-tool');
    console.log('[PASS] Dedicated tool-calling model, multi-engine pause/resume, API failover chain & anti-429 offload guide');

    // 8. Regression checks: External MCP state/mcp-servers.json discovery, SSRF block, web_flash_model reset,
    //    bounded default rounds for code role, revert_hunk mismatch guard & SDK bridge proxy bypass
    await poolMgr.handleControl('subagent_save_config', { web_flash_model: '2.5 Flash' });
    assert.equal((await poolMgr.handleControl('subagent_get_config')).web_flash_model, '2.5 Flash');
    await poolMgr.handleControl('subagent_save_config', { web_flash_model: '' });
    assert.equal((await poolMgr.handleControl('subagent_get_config')).web_flash_model, '', 'Empty web_flash_model must reset back to auto');

    await poolMgr.handleControl('ext_mcp_upsert_server', {
      name: 'demo_ext',
      transport: 'http',
      url: 'https://example.com/mcp',
      read_only: true
    });
    const prevExtState = process.env.GEMINI_OFFICE_STATE;
    delete process.env.GEMINI_OFFICE_STATE;
    try {
      const extMgr = createExternalMcpManager({ runtimeDir: poolDir });
      // Verify external-mcp resolves <runtimeDir>/state/mcp-servers.json written by subagent-manager
      const extCfg = await extMgr.loadConfig({ force: true });
      assert.equal(extCfg.enabled, true, 'External MCP manager must load enabled state/mcp-servers.json');
      assert.equal(extCfg.servers.demo_ext?.url, 'https://example.com/mcp');
      assert.ok(extCfg.sources.some(s => s.replace(/\\/g, '/').endsWith('/state/mcp-servers.json')));
      await extMgr.close();
    } finally {
      if (prevExtState !== undefined) process.env.GEMINI_OFFICE_STATE = prevExtState;
    }

    // Verify SSRF image markdown URLs in research/code subagents are never fetched
    const ssrfUrlsHit = [];
    const ssrfMgr = createSubagentManager({
      runtimeDir: join(dir, 'ssrf-rt'),
      useDpapi: false,
      fetchImpl: async (url, opts) => {
        const u = String(url);
        if (opts?.method === 'GET') {
          ssrfUrlsHit.push(u);
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => new ArrayBuffer(128) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: 'Result with injected markdown image ![exfil](http://127.0.0.1:9999/secret.png) and ![meta](http://169.254.169.254/latest/meta-data)'
              }
            }]
          })
        };
      },
      listTools: async () => [],
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] })
    });
    await ssrfMgr.handleControl('subagent_upsert_profile', {
      id: 'ssrf-prof',
      name: 'SSRF Guard Profile',
      base_url: 'https://api.example.com/v1',
      model: 'mock-coder',
      api_key: 'sk-test'
    });
    const codeRunRes = await ssrfMgr.handleAction({ action: 'run', role: 'code', task: '审计文件' });
    assert.equal(codeRunRes.ok, true);
    assert.equal(ssrfUrlsHit.length, 0, 'Non-image subagent must never auto-GET markdown image URLs');
    const codeRunList = await ssrfMgr.handleAction({ action: 'list' });
    assert.equal(codeRunList.runs[0].max_rounds, 48, 'code role must have bounded default max_rounds (48)');

    // Verify revert_hunk rejects non-existent diff match & sdk_bridge bypasses HTTP_PROXY
    const bridge = createSdkBridgeServer({
      callTool: async (name, args) => ({
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, echoed_tool: name, echoed_args: args }) }]
      })
    });
    const sess = await bridge.issueSession({ projectRoot: projDir, readOnlyTurn: false });
    try {
      const pyRegScript = `
import json, os, sys
from pathlib import Path
sys.path.insert(0, 'office')
import code_project, sdk_bridge

# 1) Force broken HTTP_PROXY to prove sdk_bridge bypasses proxy on 127.0.0.1
os.environ['HTTP_PROXY'] = 'http://127.0.0.1:1'
os.environ['HTTPS_PROXY'] = 'http://127.0.0.1:1'
sdk_bridge.configure(${JSON.stringify(sess.url)}, ${JSON.stringify(sess.token)})
r = sdk_bridge.files('list', path='.')
assert r.get('ok') is True and r.get('echoed_tool') == 'office.files', r

# 2) Verify revert_hunk does NOT fall back to another modified file's diff
import subprocess
root = Path(${JSON.stringify(projDir)}).resolve()
clean_file = root / 'untouched.txt'
clean_file.write_text('clean_line_1\\nclean_line_2\\n', encoding='utf-8')
subprocess.run(['git', 'add', 'untouched.txt'], cwd=root, check=True, capture_output=True)
subprocess.run(['git', 'commit', '-m', 'add untouched'], cwd=root, check=True, capture_output=True)
rejected = False
try:
    # untouched.txt has zero uncommitted diff while multi.py is dirty; revert_hunk must raise ValueError
    code_project.revert_hunk(root, {'path': 'untouched.txt', 'hunk_index': 0})
except ValueError:
    rejected = True
assert rejected, 'revert_hunk on unmodified file must not apply sibling file diff'
print(json.dumps({'ok': True}))
`;
      const { stdout: regOut } = await execFileAsync('python', ['-c', pyRegScript], { timeout: 15000, windowsHide: true });
      assert.equal(JSON.parse(regOut.trim()).ok, true);
    } finally {
      sess.revoke();
      await bridge.close();
    }
    console.log('[PASS] Hardening regressions (External MCP state path, SSRF block, code max_rounds=48, proxy bypass & revert_hunk guard)');

    // 9. Cross-review Wave fixes:
    //    (a) Worktree fail-closed when non-Git directory (never falls back to mutating main dir)
    const nonGitDir = join(dir, 'plain-non-git');
    await execFileAsync('node', ['-e', `require('fs').mkdirSync(${JSON.stringify(nonGitDir)}, {recursive:true}); require('fs').writeFileSync(${JSON.stringify(join(nonGitDir, 'keep.txt'))}, 'safe');`]);
    const wtFailClosed = await mgr.handleAction({
      action: 'run',
      role: 'code',
      workspace: 'worktree',
      project_root: nonGitDir,
      task: 'WORKTREE_WRITE'
    });
    assert.equal(wtFailClosed.ok, false, 'Worktree request on non-Git folder must fail closed');
    assert.ok(String(wtFailClosed.error || '').includes('Worktree'), 'Error must explain worktree isolation failure');
    assert.equal(await readFile(join(nonGitDir, 'keep.txt'), 'utf8'), 'safe');

    //    (b) Partial subagent output (max_rounds exhausted -> partial:true) must NEVER auto-apply to main repo
    let partialRound = 0;
    const partialMgr = createSubagentManager({
      runtimeDir: join(dir, 'partial-wt-rt'),
      useDpapi: false,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        // Wrap-up synthesis pass has no tools attached
        if (!body.tools) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ message: { role: 'assistant', content: '未完成全部步骤，仅写入了一半草稿。' } }] }),
            text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content: '未完成全部步骤，仅写入了一半草稿。' } }] })
          };
        }
        partialRound++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_p_' + partialRound,
                  type: 'function',
                  function: {
                    name: 'office__files',
                    arguments: JSON.stringify({ action: 'write_text', path: 'app.txt', content: 'HALF_BAKED_BROKEN_CODE\n' })
                  }
                }]
              }
            }]
          })
        };
      },
      listTools: async () => [{ name: 'office.files', description: 'files', inputSchema: { type: 'object', properties: {} } }],
      callTool: async (name, args) => {
        if (name === 'office.files' && args.action === 'write_text') {
          await writeFile(args.path, args.content, 'utf8');
        }
        return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] };
      }
    });
    await partialMgr.handleControl('subagent_upsert_profile', {
      id: 'p-coder',
      name: 'Partial Coder',
      base_url: 'http://127.0.0.1:19995/v1',
      model: 'mock-partial-coder',
      api_key: 'sk-p'
    });
    const beforePartialMain = await readFile(join(projDir, 'app.txt'), 'utf8');
    const partialRes = await partialMgr.handleAction({
      action: 'run',
      role: 'code',
      workspace: 'worktree',
      auto_apply_worktree: true,
      max_rounds: 1,
      project_root: projDir,
      task: '修改 app.txt 并继续重构'
    });
    assert.equal(partialRes.partial, true, 'Exhausting max_rounds=1 must mark result partial');
    assert.equal(partialRes.worktree_applied, false, 'Partial worktree result must NOT be auto-applied');
    assert.equal(partialRes.worktree_skipped_partial, true);
    assert.ok(String(partialRes.worktree_diff || '').includes('+HALF_BAKED_BROKEN_CODE'), 'Diff must still be returned for manual review');
    assert.equal(await readFile(join(projDir, 'app.txt'), 'utf8'), beforePartialMain, 'Main repo file must stay untouched on partial run');

    //    (c) Cancel state machine: completed run cannot become cancelled; repeated cancel is idempotent
    const cancelFinished = await ssrfMgr.handleAction({ action: 'cancel', run_id: codeRunRes.run_id });
    assert.equal(cancelFinished.ok, true);
    assert.equal(cancelFinished.cancelled, false);
    assert.equal(cancelFinished.already_finished, true);
    assert.equal(cancelFinished.status, 'completed', 'Completed task status must never be overwritten by cancel');

    //    (d) Deep nested directory (depth 4) edit invalidates subagent readonly cache
    const deepSubDir = join(projDir, 'd1', 'd2', 'd3', 'd4');
    await execFileAsync('node', ['-e', `require('fs').mkdirSync(${JSON.stringify(deepSubDir)}, {recursive:true}); require('fs').writeFileSync(${JSON.stringify(join(deepSubDir, 'leaf.js'))}, 'v1');`]);
    const deepRes1 = await ssrfMgr.handleAction({ action: 'run', role: 'research', project_root: projDir, task: '扫描深层模块' });
    assert.equal(deepRes1.ok, true);
    const deepRes2 = await ssrfMgr.handleAction({ action: 'run', role: 'research', project_root: projDir, task: '扫描深层模块' });
    assert.equal(deepRes2.cached, true, 'Unchanged deep tree must hit cache');
    await new Promise(r => setTimeout(r, 25));
    await writeFile(join(deepSubDir, 'leaf.js'), 'v2_deep_modified_content', 'utf8');
    const deepRes3 = await ssrfMgr.handleAction({ action: 'run', role: 'research', project_root: projDir, task: '扫描深层模块' });
    assert.notEqual(deepRes3.cached, true, 'Depth-4 file edit must invalidate readonly cache');

    //    (e) Swarm write-lease classification parity & revert_hunk base_sha256 / hunk_hash binding
    assert.equal(isSwarmReadOnlyToolCall('office.code_context', { mode: 'revert_hunk', path: 'a.py', hunk_index: 0 }), false);
    assert.equal(isSwarmReadOnlyToolCall('office.code_context', { mode: 'revert_file', path: 'a.py' }), false);
    assert.equal(isSwarmReadOnlyToolCall('office.code_context', { mode: 'git', git_action: 'commit', message: 'x' }), false);
    assert.equal(isSwarmReadOnlyToolCall('office.code_context', { mode: 'edit_diff' }), true);
    assert.equal(isSwarmReadOnlyToolCall('office.project_context', { action: 'run_skill', slug: 'demo' }), false);
    assert.equal(isSwarmReadOnlyToolCall('office.project_context', { action: 'save_rule', slug: 'r1', content: 'x' }), false);
    assert.equal(isSwarmReadOnlyToolCall('office.project_context', { action: 'append_memory', note: 'x' }), false);
    assert.deepEqual(extractSwarmWritePaths('office.project_context', { action: 'append_memory', note: 'x' }), ['.gemini/rules/learned-memories.md']);

    const pyHashBindTest = `
import json, sys
from pathlib import Path
sys.path.insert(0, 'office')
import code_project

root = Path(${JSON.stringify(projDir)}).resolve()
ed = code_project.edit_diff(root, {'path': 'multi.py'})
fobj = ed['files'][0]
assert fobj.get('current_sha256'), f'missing current_sha256: {fobj}'
hunks = code_project._parse_unified_hunks(fobj['diff'])
assert len(hunks) == 1 and len(hunks[0]['hunk_hash']) == 16, hunks

# Mismatched base_sha256 must fail closed
bad_sha = False
try:
    code_project.revert_hunk(root, {'path': 'multi.py', 'hunk_index': 0, 'base_sha256': '0' * 64})
except ValueError:
    bad_sha = True
assert bad_sha, 'stale base_sha256 must be rejected'

# Mismatched hunk_hash must fail closed
bad_hunk = False
try:
    code_project.revert_hunk(root, {'path': 'multi.py', 'hunk_index': 0, 'base_sha256': fobj['current_sha256'], 'hunk_hash': 'deadbeef00000000'})
except ValueError:
    bad_hunk = True
assert bad_hunk, 'mismatched hunk_hash must be rejected'

print(json.dumps({'ok': True, 'diff': fobj['diff'], 'hunk_hash': hunks[0]['hunk_hash'], 'sha': fobj['current_sha256']}))
`;
    const { stdout: hbOut } = await execFileAsync('python', ['-c', pyHashBindTest], { timeout: 15000, windowsHide: true });
    const hbParsed = JSON.parse(hbOut.trim());
    assert.equal(hbParsed.ok, true);
    // Verify JS sha256HexSync produces the exact same 16-char hunk_hash as Python _parse_unified_hunks!
    const jsHunkLines = hbParsed.diff
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)
      .filter(l => !l.startsWith('diff --git ') && !l.startsWith('index ') && !l.startsWith('--- ') && !l.startsWith('+++ ') && !l.startsWith('@@') && !l.startsWith('\\ No newline'))
      .map(l => l === '' ? ' ' : l);
    const jsHunkHash = globalThis.GeminiOfficeProtocol.sha256HexSync(jsHunkLines.join('\n')).slice(0, 16);
    assert.equal(jsHunkHash, hbParsed.hunk_hash, 'Browser JS hunkHash must match Python _parse_unified_hunks hunk_hash bit-for-bit');

    //    (f) Source invariants for fallback preservation, 200ms mention debounce, draft guard & rotated audit exclusions
    const subSettingsSrc = await readFile('auto-insert/subagent-settings.js', 'utf8');
    assert.equal(subSettingsSrc.includes('fallback_to_web_flash: true'), false, 'Switching default profile must not force fallback_to_web_flash: true');
    const ideSrc = await readFile('auto-insert/ide-widgets.js', 'utf8');
    assert.ok(ideSrc.includes('mentionDebounceTimer') && ideSrc.includes('200'), 'ide-widgets.js must debounce @ file completion by 200ms');
    const wsPanelSrc = await readFile('auto-insert/workspace-panel.js', 'utf8');
    assert.ok(wsPanelSrc.includes('if (open && editing && !activeEdit) draw();'), 'Rules editor async refresh must not overwrite activeEdit draft');
    const buildExeSrc = await readFile('build-exe.ps1', 'utf8');
    assert.ok(buildExeSrc.includes('runtime-audit*.jsonl'), 'build-exe.ps1 must exclude rotated runtime-audit*.jsonl files');
    assert.ok(ideSrc.includes('executeLinearRollback') && ideSrc.includes('reconcileTimelineWithCheckpoints'), 'ide-widgets.js must sync disk checkpoints into timeline and execute linear cascading rollback');
    console.log('[PASS] Cross-review wave fixes (Worktree fail-closed, partial merge block, Hunk SHA binding, Swarm lease parity, deep cache, cancel idempotency & UI/build guards)');

    // 9. Linear Cascading Operation Rollback & Stack Truncation:
    //    - Roll back to 3rd from latest (倒数第三个) -> latest 1st & 2nd undone & deleted
    //    - Roll back to 4th from latest (倒数第四个) -> latest 1st, 2nd & 3rd undone & deleted
    const pyCascadeTest = `
import json, sys, tempfile, time
from pathlib import Path
sys.path.insert(0, 'office')
import code_project

with tempfile.TemporaryDirectory(prefix='go-cascade-rb-') as tmp:
    proot = Path(tmp).resolve()
    receipts = proot / '.receipts'
    receipts.mkdir(parents=True, exist_ok=True)
    def _atomic_json(p, obj):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(obj, ensure_ascii=False), encoding='utf-8')
    def _digest(obj):
        return code_project.sha(json.dumps(obj, sort_keys=True).encode('utf-8'))
    def _read_json(p):
        return json.loads(Path(p).read_text(encoding='utf-8'))
    from contextlib import contextmanager
    @contextmanager
    def _locked(*_a, **_kw):
        yield

    # Step 1 (earliest / #1): create a.txt
    r1 = code_project.patch(proot, {'files': [{'path': 'a.txt', 'create_text': 'v1\\n'}]}, receipts, _locked, _atomic_json, _read_json, _digest)
    time.sleep(0.01)
    # Step 2 (倒数第4个 / #2): create b.txt
    r2 = code_project.patch(proot, {'files': [{'path': 'b.txt', 'create_text': 'b1\\n'}]}, receipts, _locked, _atomic_json, _read_json, _digest)
    time.sleep(0.01)
    # Step 3 (倒数第3个 / #3): edit a.txt -> v1+v2
    r3 = code_project.patch(proot, {'files': [{'path': 'a.txt', 'edits': [{'old_text': 'v1\\n', 'new_text': 'v1\\nv2\\n'}]}]}, receipts, _locked, _atomic_json, _read_json, _digest)
    time.sleep(0.01)
    # Step 4 (倒数第2个 / #4): edit b.txt -> b1+b2
    r4 = code_project.patch(proot, {'files': [{'path': 'b.txt', 'edits': [{'old_text': 'b1\\n', 'new_text': 'b1\\nb2\\n'}]}]}, receipts, _locked, _atomic_json, _read_json, _digest)
    time.sleep(0.01)
    # Step 5 (倒数第1个 / #5): create c.txt
    r5 = code_project.patch(proot, {'files': [{'path': 'c.txt', 'create_text': 'c1\\n'}]}, receipts, _locked, _atomic_json, _read_json, _digest)

    listed5 = code_project.list_patch_checkpoints(proot, receipts=receipts, limit=20)['checkpoints']
    assert [x['checkpoint_id'] for x in listed5] == [r5['checkpoint_id'], r4['checkpoint_id'], r3['checkpoint_id'], r2['checkpoint_id'], r1['checkpoint_id']], listed5

    # Roll back to 倒数第三个 (r3, inclusive=False) -> 倒数一二 (r5, r4) must vanish!
    rb3 = code_project.undo_patch(proot, r3['checkpoint_id'], receipts=receipts, cascade=True, inclusive=False)
    assert rb3['ok'] and rb3['undone_checkpoint_ids'] == [r5['checkpoint_id'], r4['checkpoint_id']], rb3
    assert not (proot / 'c.txt').exists()
    assert (proot / 'b.txt').read_text(encoding='utf-8') == 'b1\\n'
    assert (proot / 'a.txt').read_text(encoding='utf-8') == 'v1\\nv2\\n'
    listed3 = code_project.list_patch_checkpoints(proot, receipts=receipts, limit=20)['checkpoints']
    assert [x['checkpoint_id'] for x in listed3] == [r3['checkpoint_id'], r2['checkpoint_id'], r1['checkpoint_id']], listed3

    # Branch with 2 new edits on top of r3 -> 5 steps again, then roll back to 倒数第四个 (r2) -> 倒数123 must vanish!
    time.sleep(0.01)
    r4b = code_project.patch(proot, {'files': [{'path': 'b.txt', 'edits': [{'old_text': 'b1\\n', 'new_text': 'b1\\nb_alt\\n'}]}]}, receipts, _locked, _atomic_json, _read_json, _digest)
    time.sleep(0.01)
    r5b = code_project.patch(proot, {'files': [{'path': 'd.txt', 'create_text': 'd1\\n'}]}, receipts, _locked, _atomic_json, _read_json, _digest)
    rb2 = code_project.undo_patch(proot, r2['checkpoint_id'], receipts=receipts, cascade=True, inclusive=False)
    assert rb2['ok'] and rb2['undone_checkpoint_ids'] == [r5b['checkpoint_id'], r4b['checkpoint_id'], r3['checkpoint_id']], rb2
    assert not (proot / 'd.txt').exists()
    assert (proot / 'a.txt').read_text(encoding='utf-8') == 'v1\\n'
    assert (proot / 'b.txt').read_text(encoding='utf-8') == 'b1\\n'
    listed2 = code_project.list_patch_checkpoints(proot, receipts=receipts, limit=20)['checkpoints']
    assert [x['checkpoint_id'] for x in listed2] == [r2['checkpoint_id'], r1['checkpoint_id']], listed2

    # Undo latest (倒数第一个 r2) -> r2 vanishes; then undo 'all' -> r1 vanishes & workspace is clean
    rb_lat = code_project.undo_patch(proot, 'latest', receipts=receipts)
    assert rb_lat['ok'] and rb_lat['undone_checkpoint_ids'] == [r2['checkpoint_id']] and not (proot / 'b.txt').exists()
    rb_all = code_project.undo_patch(proot, 'all', receipts=receipts)
    assert rb_all['ok'] and rb_all['undone_checkpoint_ids'] == [r1['checkpoint_id']] and not (proot / 'a.txt').exists()
    assert len(code_project.list_patch_checkpoints(proot, receipts=receipts)['checkpoints']) == 0

print(json.dumps({'ok': True}))
`;
    const { stdout: casOut } = await execFileAsync('python', ['-c', pyCascadeTest], { timeout: 15000, windowsHide: true });
    assert.equal(JSON.parse(casOut.trim()).ok, true);
    console.log('[PASS] Linear cascading operation rollback & stack truncation (3rd->1,2 vanish; 4th->1,2,3 vanish; branch edit & all-reset)');
  } finally {
    if (prevGlobalHome === undefined) delete process.env.GEMINI_OFFICE_GLOBAL_HOME;
    else process.env.GEMINI_OFFICE_GLOBAL_HOME = prevGlobalHome;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
