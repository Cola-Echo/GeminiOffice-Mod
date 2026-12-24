import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createSdkBridgeServer } from '../cua-v2/sdk-bridge-server.mjs';

const execFileAsync = promisify(execFile);

async function main() {
  const calls = [];
  const bridge = createSdkBridgeServer({
    callTool: async (name, args, meta) => {
      calls.push({ name, args, meta });
      if (name === 'office.files') {
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, files: ['f1.xlsx', 'f2.xlsx', 'f3.pdf'] }) }] };
      }
      if (name === 'office.inspect_many') {
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, count: args.paths.length }) }] };
      }
      if (name === 'office.subagent') {
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, summary: 'subagent ok' }) }] };
      }
      return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name }) }] };
    }
  });

  try {
    const sess = await bridge.issueSession({
      projectRoot: 'E:/DemoProj',
      readOnlyTurn: true,
      maxCalls: 4
    });

    const officeDir = resolve('office');
    const pyCode = `
import sys, json
sys.path.insert(0, ${JSON.stringify(officeDir)})
import sdk_bridge as office_tools

r1 = office_tools.files("list", path=".")
r2 = office_tools.batch_inspect(["a","b","c","d","e","f","g","h"])
r3 = office_tools.subagent("summarize")

# Verify forbidden tool is rejected with 403
forbidden_status = 0
try:
    office_tools.call("office.exec_pty", {"command": "whoami"})
except office_tools.OfficeToolError as e:
    forbidden_status = e.status

# Verify call-count circuit breaker triggers on 5th call (maxCalls=4 already consumed: 1 + 2 + 1 = 4)
limit_status = 0
try:
    office_tools.files("list", path=".")
except office_tools.OfficeToolError as e:
    limit_status = e.status

print(json.dumps({
    "r1": r1,
    "r2_chunks": [x["count"] for x in r2],
    "r3": r3,
    "forbidden_status": forbidden_status,
    "limit_status": limit_status,
    "stats": office_tools.stats()
}))
`;
    const { stdout } = await execFileAsync('python', ['-c', pyCode], {
      env: { ...process.env, GO_SDK_BRIDGE_URL: sess.url, GO_SDK_BRIDGE_TOKEN: sess.token },
      timeout: 15000
    });
    const out = JSON.parse(stdout.trim());
    assert.deepEqual(out.r2_chunks, [6, 2], 'batch_inspect must chunk 8 items into 6 + 2');
    assert.equal(out.r3.summary, 'subagent ok');
    assert.equal(out.forbidden_status, 403, 'Forbidden tool must return 403');
    assert.equal(out.limit_status, 429, 'Exceeding maxCalls must trigger 429 circuit breaker');
    assert.equal(calls.length, 4);
    assert.equal(calls[0].meta.read_only_turn, true, 'readOnlyTurn must propagate to tool calls');
    assert.equal(calls[0].args.project_root, 'E:/DemoProj', 'projectRoot must auto-inject');
    console.log('[PASS] Python office_tools SDK multi-call, chunking, 403 allowlist, 429 breaker & read-only guard');

    // Verify token revocation rejects subsequent calls with 401
    sess.revoke();
    const resAfterRevoke = await fetch(sess.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${sess.token}` },
      body: JSON.stringify({ tool: 'office.files', args: { action: 'list' } })
    });
    assert.equal(resAfterRevoke.status, 401, 'Revoked token must be rejected with 401');
    console.log('[PASS] Ephemeral token revocation verified (401)');
  } finally {
    await bridge.close();
  }
}

main().catch(err => {
  console.error('SDK BRIDGE TEST FAILED:', err);
  process.exit(1);
});
