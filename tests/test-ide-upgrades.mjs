import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import '../auto-insert/native-protocol.js';
import { resolveToolAlias } from '../tool-catalog.mjs';
import { isAllowed, READ_ONLY_BROWSER_ACTIONS } from '../policy.mjs';
import { resolveDynamicHeavyTimeoutMs as gwTimeout } from '../cua-v2/native-gateway.mjs';
import { resolveDynamicHeavyTimeoutMs as clientTimeout } from '../cua-v2/executor-client.mjs';
import { defaultAllowedToolsForRole, normalizeSubagentRole, runOpenAICompatSubagent } from '../cua-v2/subagent-runner.mjs';
import { runPostEditDiagnostics } from '../cua-v2/code-diagnostics.mjs';

const execFileAsync = promisify(execFile);

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'go-ide-test-'));
  try {
    // 1. Subagent long-running timeout scaling across gateway & client
    const tGw = gwTimeout('office.subagent', { action: 'run', task: 'deep audit' });
    const tClient = clientTimeout('office.subagent', { action: 'run', task: 'deep audit' });
    assert.ok(tGw >= 600000, `Gateway subagent timeout must be >= 600s, got ${tGw}`);
    assert.ok(tClient >= 600000, `Client subagent timeout must be >= 600s, got ${tClient}`);
    assert.equal(gwTimeout('office.subagent', { action: 'run', async: true }), null, 'async subagent needs no long wire timeout');
    console.log('[PASS] Sync office.subagent dynamic timeout scaling (>=600s)');

    // 2. Role normalization & lean research toolset
    assert.equal(normalizeSubagentRole('researcher').role, 'research');
    assert.equal(normalizeSubagentRole('coder').role, 'code');
    assert.equal(normalizeSubagentRole('verifier').role, 'verify');
    assert.equal(normalizeSubagentRole('unknown_role_xyz').role, 'research');
    assert.equal(normalizeSubagentRole('unknown_role_xyz').unknown, true);
    const researchTools = defaultAllowedToolsForRole('researcher');
    assert.ok(researchTools.length <= 7, `research toolset should stay lean (<=7), got ${researchTools.length}`);
    console.log('[PASS] Subagent role normalization + lean research toolset (' + researchTools.length + ' tools)');

    // 3. AskUserQuestion alias & policy read-only allowance
    assert.equal(resolveToolAlias('AskUserQuestion', { question: 'Choose?' }).canonical, 'office.ask_user');
    assert.equal(resolveToolAlias('ask_user', { question: 'Choose?' }).canonical, 'office.ask_user');
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'ask_user', {}), true, 'ask_user must be allowed in readonly mode');
    assert.equal(globalThis.GeminiOfficeProtocol.pure({ name: 'office.ask_user', args: {} }), true);
    console.log('[PASS] AskUserQuestion / office.ask_user alias & readonly policy');

    // 4. Browser console_logs & network_errors readonly allowance
    assert.ok(READ_ONLY_BROWSER_ACTIONS.has('console_logs'));
    assert.ok(READ_ONLY_BROWSER_ACTIONS.has('network_errors'));
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'browser', { action: 'console_logs' }), true);
    assert.equal(isAllowed({ mode: 'readonly' }, 'office', 'browser', { action: 'network_errors' }), true);
    console.log('[PASS] office.browser console_logs & network_errors policy + protocol');

    // 5. Post-edit live diagnostics (JS, Python, JSON, CSS)
    const badJs = join(dir, 'bad.mjs');
    const goodJs = join(dir, 'good.mjs');
    const badPy = join(dir, 'bad.py');
    const badJson = join(dir, 'bad.json');
    const badCss = join(dir, 'bad.css');
    await writeFile(badJs, 'export function broken( { return 1; }\n', 'utf8');
    await writeFile(goodJs, 'export const ok = 42;\n', 'utf8');
    await writeFile(badPy, 'def broken(:\n    pass\n', 'utf8');
    await writeFile(badJson, '{"a": 1, }\n', 'utf8');
    await writeFile(badCss, '.box { color: red;\n', 'utf8');

    const diagBad = await runPostEditDiagnostics([badJs, badPy, badJson, badCss]);
    assert.equal(diagBad.checked_files, 4);
    assert.equal(diagBad.error_count, 4, `Expected 4 syntax errors, got ${JSON.stringify(diagBad)}`);
    const diagGood = await runPostEditDiagnostics([goodJs]);
    assert.equal(diagGood.checked_files, 1);
    assert.equal(diagGood.error_count, 0);
    console.log('[PASS] Post-edit live diagnostics (JS/Python/JSON/CSS)');

    // 6. Project-First auto-loading of AGENTS.md, CLAUDE.md, .cursorrules
    const projDir = join(dir, 'proj');
    await writeFile(join(dir, 'CLAUDE.md'), 'Always run pytest before commit.\n', 'utf8');
    await writeFile(join(dir, '.cursorrules'), 'Use TypeScript strict mode.\n', 'utf8');
    const pyCheck = `
import json, sys
sys.path.insert(0, 'office')
import project_space
inst, issue, _ = project_space._load_merged_instructions(${JSON.stringify(dir)})
print(json.dumps({"files": inst.get("files"), "text": inst.get("text"), "issue": issue}))
`;
    const { stdout } = await execFileAsync('python', ['-c', pyCheck], { timeout: 15000 });
    const parsed = JSON.parse(stdout.trim());
    assert.deepEqual(parsed.files, ['CLAUDE.md', '.cursorrules']);
    assert.ok(parsed.text.includes('pytest') && parsed.text.includes('TypeScript strict'));
    console.log('[PASS] Project-First auto-load for CLAUDE.md + .cursorrules');

    // 7. Subagent Force Wrap-up synthesis on max_rounds hit (tool-less final pass)
    const seenBodies = [];
    const mockFetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      seenBodies.push(body);
      // If tools are provided, always emit another tool call to force hitting max_rounds=2
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'c_' + seenBodies.length, type: 'function', function: { name: 'office__files', arguments: JSON.stringify({ action: 'list', path: 'C:/demo/' + seenBodies.length }) } }]
              }
            }]
          })
        };
      }
      // Final tool-less wrap-up call
      return {
        ok: true,
        status: 200,
        json: async () => ({
          usage: { prompt_tokens: 60, completion_tokens: 30, total_tokens: 90 },
          choices: [{ message: { role: 'assistant', content: '已收口汇总：共发现 2 个关键目录。' } }]
        })
      };
    };
    const wrapRes = await runOpenAICompatSubagent({
      runId: 'sub_wrap_test',
      task: '调研项目',
      role: 'research',
      maxRounds: 2,
      profile: { id: 'mock', base_url: 'http://127.0.0.1:9999/v1', model: 'mock-m', supports_tools: true },
      fetchImpl: mockFetch,
      listTools: async () => [{ name: 'office.files', description: 'files', inputSchema: { type: 'object', properties: {} } }],
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"items":["a.js"]}' }] })
    });
    assert.equal(wrapRes.ok, true);
    assert.equal(wrapRes.wrapped_up, true, 'Must perform tool-less force wrap-up on max_rounds hit');
    assert.ok(wrapRes.summary.includes('已收口汇总'), 'Must return synthesized summary instead of empty stub');
    assert.equal(seenBodies.length, 3, '2 tool rounds + 1 tool-less wrap-up call');
    assert.equal(seenBodies[2].tools, undefined, 'Wrap-up call must omit tools field');
    console.log('[PASS] Subagent force wrap-up synthesis (tool-less final pass on max_rounds)');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
