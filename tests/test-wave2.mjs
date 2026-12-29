import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createSubagentManager } from '../cua-v2/subagent-manager.mjs';

const execFileAsync = promisify(execFile);

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'go-wave2-test-'));
  let mockServer = null;
  try {
    // 1. Verify native-protocol.js playbook includes new tools
    const npSrc = fs.readFileSync('auto-insert/native-protocol.js', 'utf8');
    assert.ok(npSrc.includes('office.subagent'), 'playbook must reference office.subagent');
    assert.ok(npSrc.includes('office_tools'), 'playbook must reference office_tools');
    assert.ok(npSrc.includes('run_skill'), 'playbook must reference run_skill');
    console.log('[PASS] Playbook guide references office.subagent, office_tools & run_skill');

    // 2. Mock OpenAI-compatible server tracking concurrency + compaction
    let activeInFlight = 0;
    let peakInFlight = 0;
    let totalApiCalls = 0;
    mockServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      totalApiCalls++;
      activeInFlight++;
      peakInFlight = Math.max(peakInFlight, activeInFlight);
      await new Promise(r => setTimeout(r, 40));
      activeInFlight--;
      res.setHeader('content-type', 'application/json');
      const userPrompt = String(body.messages?.[body.messages.length - 1]?.content || '');
      if (userPrompt.includes('压缩为严格 JSON 交接摘要')) {
        res.end(JSON.stringify({
          model: body.model,
          choices: [{
            message: {
              role: 'assistant',
              content: JSON.stringify({
                constraints: ['只读验证'],
                facts: ['已核验 12 份发票'],
                dead_ends: ['旧表缺少编号列'],
                decisions: ['改用 DuckDB 关联'],
                next: ['输出差异清单']
              })
            }
          }]
        }));
        return;
      }
      res.end(JSON.stringify({
        model: body.model,
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        choices: [{ message: { role: 'assistant', content: '完成：' + userPrompt.slice(0, 40) } }]
      }));
    });
    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${mockServer.address().port}/v1`;

    const mockSwarmBoard = {
      async handleAction(action, args) {
        if (action === 'create') return { ok: true, swarm_id: 'sw_' + Math.random().toString(16).slice(2, 8) };
        if (action === 'spawn') return { ok: true, seq: 1, name: args.name };
        if (action === 'wait' || action === 'read') return { ok: true, last_seq: 2, posts: [{ seq: 2, from: 'sub1', kind: 'done', text: 'flash done' }] };
        return { ok: true };
      }
    };

    const mgr = createSubagentManager({
      runtimeDir: dir,
      swarmBoard: mockSwarmBoard,
      useDpapi: false,
      listTools: async () => [],
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] })
    });

    await mgr.handleControl('subagent_upsert_profile', {
      name: 'FastMock',
      base_url: baseUrl,
      model: 'mock-fast',
      api_key: 'sk-mock-12345'
    });

    // 3. Parallel fan-out test (6 tasks, max_concurrency=3)
    const fanout = await mgr.handleAction({
      action: 'run',
      backend: 'openai_compat',
      max_concurrency: 3,
      tasks: [
        { id: 'c1', task: '检查合同 1' },
        { id: 'c2', task: '检查合同 2' },
        { id: 'c3', task: '检查合同 3' },
        { id: 'c4', task: '检查合同 4' },
        { id: 'c5', task: '检查合同 5' },
        { id: 'c6', task: '检查合同 6' }
      ]
    });
    assert.equal(fanout.ok, true);
    assert.equal(fanout.batch, true);
    assert.equal(fanout.total, 6);
    assert.equal(fanout.succeeded, 6);
    assert.equal(fanout.concurrency_used, 3);
    assert.ok(peakInFlight <= 3 && peakInFlight >= 2, `Expected peakInFlight 2..3, got ${peakInFlight}`);
    console.log(`[PASS] Parallel openai_compat fan-out (6 tasks, concurrency=${fanout.concurrency_used}, peak=${peakInFlight})`);

    // 4. Verify web_flash concurrency hard-cap (requested 8 -> clamped to 4)
    const flashFanout = await mgr.handleAction({
      action: 'run',
      backend: 'web_flash',
      max_concurrency: 8,
      no_cache: true,
      tasks: [
        { id: 'w1', task: '识图页 1' },
        { id: 'w2', task: '识图页 2' }
      ]
    });
    assert.equal(flashFanout.ok, true);
    assert.equal(flashFanout.concurrency_used, 4, 'web_flash concurrency must clamp to hard cap 4');
    console.log('[PASS] Web-Flash fan-out concurrency clamped to hard cap 4');

    // 5. Read-only cache hit test
    const callsBefore = totalApiCalls;
    const cachedRes = await mgr.handleAction({
      action: 'run',
      role: 'research',
      backend: 'openai_compat',
      task: '检查合同 1'
    });
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.cached, true, 'Identical read-only research task should hit cache');
    assert.equal(totalApiCalls, callsBefore, 'Cache hit must not call remote API');
    console.log('[PASS] Read-only subagent short-lived cache hit');

    // 6. Headless compaction test (disabled -> skipped, enabled -> 5-slot JSON)
    const skipped = await mgr.handleControl('subagent_compact_memo', { transcript: '测试对话' });
    assert.equal(skipped.skipped, true);
    await mgr.handleControl('subagent_save_config', { use_for_compaction: true });
    const compacted = await mgr.handleControl('subagent_compact_memo', { transcript: '用户要求只读验证12份发票' });
    assert.equal(compacted.ok, true);
    assert.equal(compacted.memo.constraints[0], '只读验证');
    assert.equal(compacted.memo.next[0], '输出差异清单');
    console.log('[PASS] Headless OpenAI rollover memo compaction');

    // 7. External MCP config management test
    const mcpAdd = await mgr.handleControl('ext_mcp_upsert_server', {
      name: 'sqlite_demo',
      transport: 'stdio',
      command: 'npx',
      args: '-y @modelcontextprotocol/server-sqlite ./test.db',
      read_only: true
    });
    assert.equal(mcpAdd.ok, true);
    assert.equal(mcpAdd.servers.length, 1);
    assert.equal(mcpAdd.servers[0].name, 'sqlite_demo');
    assert.equal(mcpAdd.servers[0].read_only, true);
    const mcpRaw = JSON.parse(fs.readFileSync(join(dir, 'state', 'mcp-servers.json'), 'utf8'));
    assert.equal(mcpRaw.mcpServers.sqlite_demo.command, 'npx');
    const mcpDel = await mgr.handleControl('ext_mcp_delete_server', { name: 'sqlite_demo' });
    assert.equal(mcpDel.servers.length, 0);
    console.log('[PASS] External MCP server config CRUD (state/mcp-servers.json)');

    // 8. Heavy-office Python tests (Excel formula audit + PDF Vision rendering) using bundled office-python
    const officePy = resolve('office-python/Scripts/python.exe');
    const pyBin = fs.existsSync(officePy) ? officePy : 'python';
    const officeDir = resolve('office');
    const pyScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(officeDir)})
import gemini_office as go
from openpyxl import Workbook
import fitz

base = Path(${JSON.stringify(dir)})
# A) Excel formula audit
wb = Workbook()
ws = wb.active
ws.title = "Sheet1"
ws["A1"] = 10
ws["A2"] = "=A1*2"
ws["A3"] = "#DIV/0!"
xlsx_path = base / "calc.xlsx"
wb.save(str(xlsx_path))
audit = go.audit_workbook_formulas(xlsx_path)
assert audit["formula_count"] == 1, audit
assert audit["uncached_count"] == 1, audit
assert audit["error_count"] == 1 and audit["errors"][0]["error"] == "#DIV/0!", audit

ws["A2"].data_type = "s"
ws["A3"].data_type = "s"
wb.save(xlsx_path)
literal = go.audit_workbook_formulas(xlsx_path)
assert literal["ok"] and literal["formula_count"] == literal["error_count"] == 0, literal

for row in range(1, 61):
    ws.cell(row, 3, "#REF!")
wb.save(xlsx_path)
many = go.audit_workbook_formulas(xlsx_path)
assert not many["ok"] and many["error_count"] == 60 and len(many["errors"]) == 50, many
assert many["errors"][-1]["cell"] == "Sheet1!C50", many

# B) PDF render for vision OCR
pdf_path = base / "scan.pdf"
doc = fitz.open()
for i in range(3):
    page = doc.new_page()
    page.insert_text((72, 72), f"Invoice Page {i+1}")
doc.save(str(pdf_path))
doc.close()
vis = go.render_pdf_pages_for_vision(pdf_path, offset=0, max_pages=2, out_dir=str(base / "vis"))
assert vis["ok"] is True and vis["total_pages"] == 3 and vis["rendered_count"] == 2 and vis["next_offset"] == 2, vis
assert Path(vis["rendered_pages"][0]["image_path"]).is_file()
assert vis["suggested_subagent"]["args"]["requires_vision"] is True
print(json.dumps({"ok": True, "audit": audit["error_count"], "rendered": vis["rendered_count"]}))
`;
    const { stdout } = await execFileAsync(pyBin, ['-c', pyScript], { timeout: 25000 });
    const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || '{}';
    const pyOut = JSON.parse(lastLine);
    assert.equal(pyOut.ok, true);
    console.log('[PASS] Excel formula error audit + PDF Vision OCR page rendering');
  } finally {
    if (mockServer) await new Promise(r => mockServer.close(r));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error('WAVE 2 TEST FAILED:', err);
  process.exit(1);
});
