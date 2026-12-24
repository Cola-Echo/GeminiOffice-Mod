import assert from 'node:assert/strict';
import fs from 'node:fs';

async function main() {
  const sel = JSON.parse(fs.readFileSync('auto-insert/dom-selectors.json', 'utf8'));
  assert.ok(sel.selectors?.editor && sel.selectors?.sendButton && Array.isArray(sel.critical));

  const manifest = JSON.parse(fs.readFileSync('auto-insert/manifest.json', 'utf8'));
  const scripts = manifest.content_scripts[1].js;
  assert.ok(scripts.includes('web-resilience.js'), 'manifest must include web-resilience.js');
  assert.ok(scripts.includes('subagent-settings.js'), 'manifest must include subagent-settings.js');
  assert.ok(scripts.indexOf('web-resilience.js') < scripts.indexOf('native-mcp-engine.js'), 'web-resilience.js must load before native-mcp-engine.js');
  assert.ok(scripts.indexOf('subagent-settings.js') < scripts.indexOf('workspace-panel.js'), 'subagent-settings.js must load before workspace-panel.js');

  await import('../auto-insert/web-resilience.js');
  const R = globalThis.GeminiOfficeResilience;
  R.resetConfig();
  R.resetRuntimeState();

  const bal = R.getRolloverCaps();
  assert.equal(bal.lowRatioRounds, 28);
  assert.equal(bal.midRatioRounds, 22);
  assert.equal(bal.cuaRounds, 18);
  assert.equal(bal.webFaults, 2);

  // Below burst threshold -> no delay
  const t0 = 2_000_000;
  for (let i = 0; i < 5; i++) R.recordSubmit(t0 + i * 2000);
  assert.equal(R.computeSubmitDelayMs({ now: t0 + 11000, random: () => 0.5 }), 0);

  // At/above burst threshold -> smooth pacing delay
  R.recordSubmit(t0 + 12000);
  const d = R.computeSubmitDelayMs({ now: t0 + 13000, random: () => 0.5 });
  assert.ok(d >= 1200 && d <= 4200, `Unexpected pacing delay: ${d}`);

  // Fast-fail quarantine on 2 faults
  assert.equal(R.shouldFastFailRollover({ consecutiveWebFaults: 1, chatWebFaults: 1 }, { httpStatus: 500 }), false);
  assert.equal(R.shouldFastFailRollover({ consecutiveWebFaults: 2, chatWebFaults: 2 }, { httpStatus: 500 }), true);

  // Profile switching
  R.setConfig({ profile: 'conservative' });
  assert.equal(R.getRolloverCaps().lowRatioRounds, 20);
  R.setConfig({ profile: 'long' });
  assert.equal(R.getRolloverCaps().lowRatioRounds, 60);
  R.resetConfig();

  console.log('[PASS] Phase 1 web-resilience, manifest load order, adaptive pacing & fast-fail rollover');
}

main().catch(err => {
  console.error('RESILIENCE TEST FAILED:', err);
  process.exit(1);
});
