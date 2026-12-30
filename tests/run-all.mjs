import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const JS_FILES = [
  'guard-server.mjs',
  'policy.mjs',
  'tool-catalog.mjs',
  'office/server.mjs',
  'cua-v2/native-gateway.mjs',
  'cua-v2/executor-client.mjs',
  'cua-v2/executor-server.mjs',
  'cua-v2/external-mcp.mjs',
  'cua-v2/code-diagnostics.mjs',
  'cua-v2/subagent-profiles.mjs',
  'cua-v2/subagent-runner.mjs',
  'cua-v2/subagent-manager.mjs',
  'cua-v2/swarm-board.mjs',
  'cua-v2/card-studio-api.mjs',
  'cua-v2/receipt-minifier.mjs',
  'cua-v2/sdk-bridge-server.mjs',
  'auto-insert/web-resilience.js',
  'auto-insert/workspace.js',
  'auto-insert/context.js',
  'auto-insert/context-memo.js',
  'auto-insert/native-protocol.js',
  'auto-insert/ide-widgets.js',
  'auto-insert/budget-planner.js',
  'auto-insert/native-mcp-engine.js',
  'auto-insert/conversation-view.js',
  'auto-insert/relay-background.js',
  'auto-insert/browser-tools.js',
  'auto-insert/browser-data.js',
  'auto-insert/subagent-settings.js',
  'auto-insert/swarm-client.js',
  'auto-insert/swarm-panel.js',
  'auto-insert/workspace-panel.js',
  'auto-insert/card-studio.js'
];

const PY_FILES = [
  'office/sdk_bridge.py',
  'office/py_repl.py',
  'office/worker.py',
  'office/project_space.py',
  'office/code_project.py',
  'office/code_checks.py',
  'office/file_ops.py',
  'office/reports.py',
  'office/gemini_office.py',
  'office/builtin_skills/sillytavern-card/scripts/run.py'
];

const TESTS = [
  'tests/test-resilience.mjs',
  'tests/test-subagent.mjs',
  'tests/test-sdk-bridge.mjs',
  'tests/test-phase4.mjs',
  'tests/test-wave2.mjs',
  'tests/test-token-saver.mjs',
  'tests/test-ide-upgrades.mjs',
  'tests/test-protocol-policy-baseline.mjs',
  'tests/test-auto-plan-intent.mjs',
  'tests/test-minimal-workbench.mjs',
  'tests/test-sillytavern-skill.mjs'
];

async function run(cmd, args) {
  const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 60000 });
  if (stdout.trim()) process.stdout.write(stdout);
  if (stderr.trim()) process.stderr.write(stderr);
}

async function main() {
  console.log('=== 1. JS/MJS Syntax Checks ===');
  for (const f of JS_FILES) {
    await run(process.execPath, ['--check', f]);
  }
  console.log(`[PASS] ${JS_FILES.length} JS/MJS files syntax verified`);

  console.log('=== 2. Python Syntax Checks ===');
  await run('python', ['-m', 'py_compile', ...PY_FILES]);
  console.log(`[PASS] ${PY_FILES.length} Python files compiled cleanly`);

  console.log('=== 3. Integration & Unit Test Suites ===');
  for (const t of TESTS) {
    console.log(`--- Running ${t} ---`);
    await run(process.execPath, [t]);
  }
  console.log('\nALL CHECKS & TESTS PASSED!');
}

main().catch(err => {
  console.error('SUITE FAILED:', err.stderr || err.stdout || err);
  process.exit(1);
});
