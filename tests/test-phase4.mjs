import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'go-phase4-test-'));
  try {
    const officeDir = resolve('office');
    const pyTest = `
import json, os, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(officeDir)})
import project_space as ps

proj = Path(${JSON.stringify(dir)})
# 1. Save an executable skill with scripts/run.py
saved = ps.save_skill(
    "project",
    "reconcile-demo",
    skill_md="---\\nname: reconcile-demo\\ndescription: Demo executable skill\\n---\\nRun demo reconciliation.",
    scripts={
        "run.py": "import json, os\\np = json.loads(os.environ.get('SKILL_PARAMS_JSON', '{}'))\\nprint(json.dumps({'sum': sum(p.get('nums', [])), 'tag': p.get('tag', '')}))\\n"
    },
    project_root=str(proj),
)
assert saved.get("ok") is True, f"save_skill failed: {saved}"

# 2. Execute via run_skill with JSON params
res = ps.run_skill(
    "reconcile-demo",
    scope="project",
    script_name="run.py",
    params={"nums": [10, 20, 35], "tag": "q4"},
    project_root=str(proj),
)
assert res["ok"] is True, f"run_skill failed: {res}"
assert res["data"] == {"sum": 65, "tag": "q4"}, f"unexpected output: {res}"

# 3. Verify path-traversal attacks are blocked
blocked_slug = False
try:
    ps.run_skill("../evil", scope="project", project_root=str(proj))
except ValueError:
    blocked_slug = True
assert blocked_slug, "path traversal in slug must be blocked"

blocked_script = False
try:
    ps.run_skill("reconcile-demo", scope="project", script_name="../../evil.py", project_root=str(proj))
except ValueError:
    blocked_script = True
assert blocked_script, "path traversal in script_name must be blocked"

print(json.dumps({"ok": True, "data": res["data"], "elapsed_ms": res["elapsed_ms"]}))
`;
    const { stdout } = await execFileAsync('python', ['-c', pyTest], { timeout: 20000 });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.sum, 65);
    console.log('[PASS] Phase 4 executable skills (save_skill + run_skill + params + path traversal guard)');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => {
  console.error('PHASE 4 TEST FAILED:', err);
  process.exit(1);
});
