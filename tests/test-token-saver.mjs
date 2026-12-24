import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ECONOMY_BUDGETS,
  buildAutoOutlineIfLarge,
  minifyReceiptText
} from '../cua-v2/receipt-minifier.mjs';
import { buildMaskedRequestMessages, runOpenAICompatSubagent } from '../cua-v2/subagent-runner.mjs';
import {
  inlineBudgetFor,
  setEconomyModeOverride,
  truncateAndSpillContent
} from '../cua-v2/native-gateway.mjs';

async function main() {
  // 1. JSON minifier + columnar table compression
  const tableRows = Array.from({ length: 30 }, (_, i) => ({
    invoice_id: `INV-2026-${1000 + i}`,
    customer_name: `测试客户有限公司_${i}`,
    amount_cny: 1200 + i * 15,
    status: '已核验',
    extra_note: null,
    empty_tags: []
  }));
  const rawTable = JSON.stringify({ ok: true, path: 'E:/demo.xlsx', rows: tableRows, debug: '', warnings: [] });
  const minTable = minifyReceiptText(rawTable, { toolName: 'office.query', economy: true });
  const parsedMin = JSON.parse(minTable);
  assert.ok(parsedMin.rows?._cols && parsedMin.rows?._rows?.length === 30, 'Uniform table array must compress to columnar _cols/_rows');
  assert.equal(parsedMin.debug, undefined, 'Empty non-essential keys must be stripped');
  const ratio = minTable.length / rawTable.length;
  assert.ok(ratio < 0.68, `Expected >=32% savings on table JSON, got ${Math.round((1 - ratio) * 100)}%`);
  console.log(`[PASS] Receipt minifier + columnar table saved ${Math.round((1 - ratio) * 100)}% (${rawTable.length} -> ${minTable.length} chars)`);

  // 2. Auto-Outline gate on unscoped large whole-file read
  const bigCode = Array.from({ length: 260 }, (_, i) =>
    i % 25 === 0
      ? `export async function handler_${i}(ctx, req) {`
      : `  const line_${i} = "padding_content_value_${i}_abcdef1234567890";`
  ).join('\n');
  const rawRead = JSON.stringify({ ok: true, path: 'E:/src/big.js', content: bigCode });
  const outlined = buildAutoOutlineIfLarge(rawRead, {
    toolName: 'office.files',
    input: { action: 'read_text', path: 'E:/src/big.js' },
    economy: true
  });
  assert.equal(outlined.applied, true, 'Unscoped >180-line read_text must trigger Auto-Outline');
  const outParsed = JSON.parse(outlined.text);
  assert.equal(outParsed.auto_outline, true);
  assert.ok(outParsed.outline.length >= 10, 'Outline must include extracted function lines');
  assert.ok(outlined.text.length < rawRead.length * 0.35, 'Auto-Outline must save >65% chars');
  console.log(`[PASS] Auto-Outline gate saved ${Math.round((1 - outlined.text.length / rawRead.length) * 100)}% (${rawRead.length} -> ${outlined.text.length} chars)`);

  // Scoped read (with start_line) must NOT trigger Auto-Outline
  const scoped = buildAutoOutlineIfLarge(rawRead, {
    toolName: 'office.files',
    input: { action: 'read_text', path: 'E:/src/big.js', start_line: 1, end_line: 200 },
    economy: true
  });
  assert.equal(scoped.applied, false, 'Scoped read_text must bypass Auto-Outline');

  // 3. Economy vs standard inline budgets in native-gateway.mjs
  setEconomyModeOverride(true);
  assert.equal(inlineBudgetFor('office.files', { action: 'read_text', path: 'a.js' }), ECONOMY_BUDGETS.TARGETED_READ_INLINE_CHARS);
  assert.equal(inlineBudgetFor('office.browser', { action: 'snapshot' }), ECONOMY_BUDGETS.OBSERVATION_INLINE_CHARS);
  // End-to-end truncateAndSpillContent with Auto-Outline + spill recovery
  const packed = await truncateAndSpillContent([rawRead], 'office.files', ECONOMY_BUDGETS.TARGETED_READ_INLINE_CHARS, null, {
    input: { action: 'read_text', path: 'E:/src/big.js' }
  });
  assert.ok(packed.spillId, 'Auto-Outline via gateway must preserve full content in spill file');
  assert.ok(packed.content[0].includes('"auto_outline":true'));
  setEconomyModeOverride(false);
  assert.equal(inlineBudgetFor('office.files', { action: 'read_text', path: 'a.js' }), 28672);
  setEconomyModeOverride(null);
  console.log('[PASS] Gateway economy budgets + Auto-Outline spill preservation verified');

  // 4. Subagent Tool-Result Ephemeral Masking unit check
  const sampleMsgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'task' },
    { role: 'tool', tool_call_id: 'c1', content: 'X'.repeat(3000), _goRound: 1, _goTool: 'office.files' },
    { role: 'tool', tool_call_id: 'c2', content: 'Y'.repeat(3000), _goRound: 2, _goTool: 'office.inspect' },
    { role: 'tool', tool_call_id: 'c3', content: 'Z'.repeat(3000), _goRound: 3, _goTool: 'office.query' }
  ];
  const masked = buildMaskedRequestMessages(sampleMsgs, 4, { keepRecentRounds: 2, minMaskChars: 450 });
  assert.equal(masked.maskedCount, 2, 'Rounds 1 and 2 must be masked at round 4 (keepRecentRounds=2)');
  assert.ok(masked.messages[2].content.includes('已折叠') && masked.messages[2].content.includes('摘要:'));
  assert.ok(masked.messages[3].content.includes('已折叠') && masked.messages[3].content.includes('摘要:'));
  assert.equal(masked.messages[4].content.length, 3000, 'Recent round 3 must stay intact');
  assert.equal(masked.messages[4]._goRound, undefined, 'Internal _goRound metadata must be stripped before API call');
  console.log(`[PASS] Tool-Result Ephemeral Masking saved ${masked.charsSaved} chars on 4-round trace`);

  // 5. Subagent Read-Dedupe live test
  let mockSrv = null;
  let roundNo = 0;
  let realToolExecutions = 0;
  try {
    mockSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      roundNo++;
      res.setHeader('content-type', 'application/json');
      if (roundNo <= 2) {
        // Call the EXACT same read twice across rounds 1 and 2
        res.end(JSON.stringify({
          model: 'mock',
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'dup_' + roundNo, type: 'function', function: { name: 'office__files', arguments: '{"action":"list","path":"."}' } }]
            }
          }]
        }));
      } else {
        const lastTool = body.messages[body.messages.length - 1];
        assert.ok(lastTool.content.includes('重复读取'), 'Second identical read must return dedupe stub');
        res.end(JSON.stringify({
          model: 'mock',
          choices: [{ message: { role: 'assistant', content: '去重验证成功' } }]
        }));
      }
    });
    await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
    const res = await runOpenAICompatSubagent({
      runId: 'sub_dedupe',
      task: '测试去重',
      role: 'research',
      profile: { id: 'mock', base_url: `http://127.0.0.1:${mockSrv.address().port}/v1`, model: 'mock', supports_tools: true },
      callTool: async () => {
        realToolExecutions++;
        return { isError: false, content: [{ type: 'text', text: '{"ok":true,"files":["a.txt"]}' }] };
      },
      listTools: async () => []
    });
    assert.equal(res.ok, true);
    assert.equal(realToolExecutions, 1, 'Duplicate identical read must NOT execute underlying tool twice');
    console.log('[PASS] Subagent read-dedupe prevented redundant tool execution');
  } finally {
    if (mockSrv) await new Promise(r => mockSrv.close(r));
  }
}

main().catch(err => {
  console.error('TOKEN SAVER TEST FAILED:', err);
  process.exit(1);
});
