// Post-edit diagnostics run separately from the mutation receipt.
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { managedPython } from '../office/read-worker.mjs';

const execFileAsync = promisify(execFile);

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const PY_EXTS = new Set(['.py', '.pyw']);
const JSON_EXTS = new Set(['.json']);
const CSS_EXTS = new Set(['.css']);
const TS_EXTS = new Set(['.ts', '.tsx']);
const JSX_EXTS = new Set(['.jsx']);
const GO_EXTS = new Set(['.go']);

async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

function lineColFromOffset(text, offset) {
  const pos = Math.max(0, Math.min(text.length, Number(offset) || 0));
  const prefix = text.slice(0, pos);
  const lines = prefix.split('\n');
  return { line: lines.length, col: lines[lines.length - 1].length + 1 };
}

async function checkJsonFile(filePath) {
  const text = await readFile(filePath, 'utf8');
  try {
    JSON.parse(text);
    return [];
  } catch (err) {
    const msg = String(err?.message || err);
    const posMatch = msg.match(/position\s+(\d+)/i);
    const lineMatch = msg.match(/line\s+(\d+)/i);
    let line = lineMatch ? Number(lineMatch[1]) : 1;
    let col = 1;
    if (posMatch) {
      const lc = lineColFromOffset(text, Number(posMatch[1]));
      line = lc.line;
      col = lc.col;
    }
    return [{ file: filePath, line, col, severity: 'error', checker: 'json', message: msg.slice(0, 240) }];
  }
}

async function checkJsFile(filePath, timeoutMs) {
  try {
    await execFileAsync(process.execPath, ['--check', filePath], { timeout: timeoutMs, windowsHide: true });
    return [];
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '');
    const m = stderr.match(/:(\d+)\r?\n[\s\S]*?(SyntaxError:[^\r\n]+)/) || stderr.match(/(SyntaxError:[^\r\n]+)/);
    const lineMatch = stderr.match(/:(\d+)\r?\n/);
    return [{
      file: filePath,
      line: lineMatch ? Number(lineMatch[1]) : 1,
      severity: 'error',
      checker: 'node --check',
      message: (m ? m[m.length - 1] : stderr.split(/\r?\n/).find(l => l.trim()) || 'JavaScript syntax error').slice(0, 260)
    }];
  }
}

async function checkPyFile(filePath, timeoutMs) {
  const pyBin = managedPython || 'python';
  try {
    await execFileAsync(pyBin, ['-m', 'py_compile', filePath], { timeout: timeoutMs, windowsHide: true });
    return [];
  } catch (err) {
    const stderr = String(err?.stderr || err?.stdout || err?.message || '');
    const lineMatch = stderr.match(/line\s+(\d+)/i);
    const errLine = stderr.split(/\r?\n/).reverse().find(l => /Error:|Exception:/i.test(l)) || stderr.trim();
    return [{
      file: filePath,
      line: lineMatch ? Number(lineMatch[1]) : 1,
      severity: 'error',
      checker: 'py_compile',
      message: errLine.slice(0, 260)
    }];
  }
}

async function checkCssFile(filePath) {
  const text = await readFile(filePath, 'utf8');
  let depth = 0;
  let line = 1;
  let inStr = null;
  let inComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '\n') line++;
    if (inComment) {
      if (ch === '*' && next === '/') { inComment = false; i++; }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && next === '*') { inComment = true; i++; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) {
        return [{ file: filePath, line, severity: 'error', checker: 'css', message: '多余的闭合花括号 "}"' }];
      }
    }
  }
  if (depth !== 0) {
    return [{ file: filePath, line, severity: 'error', checker: 'css', message: `存在 ${depth} 处未闭合的 "{"` }];
  }
  return [];
}

async function findNearestProjectRoot(filePath, markerFiles = ['tsconfig.json']) {
  let cur = dirname(filePath);
  for (let i = 0; i < 6; i++) {
    for (const marker of markerFiles) {
      if (await exists(join(cur, marker))) return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

async function checkGoFile(filePath, timeoutMs) {
  try {
    await execFileAsync('gofmt', ['-e', filePath], { timeout: timeoutMs, windowsHide: true });
    return [];
  } catch (err) {
    if (err?.code === 'ENOENT' || err.killed) return null;
    const stderr = String(err?.stderr || err?.message || '');
    const diags = [];
    for (const rawLine of stderr.split(/\r?\n/)) {
      const m = rawLine.match(/^.+?:(\d+):(\d+):\s+(.+)$/);
      if (!m) continue;
      diags.push({
        file: filePath,
        line: Number(m[1]),
        col: Number(m[2]),
        severity: 'error',
        checker: 'gofmt',
        message: m[3].slice(0, 240)
      });
    }
    return diags;
  }
}

async function checkEslintFiles(files, timeoutMs, checked) {
  if (!files.length) return [];
  const projRoot = await findNearestProjectRoot(files[0], [
    'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
    '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', 'package.json'
  ]);
  if (!projRoot) return [];
  const eslintBin = join(projRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (!(await exists(eslintBin))) return [];
  try {
    const { stdout } = await execFileAsync(process.execPath, [eslintBin, '--format', 'json', '--no-warn-ignored', ...files], {
      cwd: projRoot,
      timeout: timeoutMs,
      windowsHide: true
    });
    return parseEslintJson(stdout, checked);
  } catch (err) {
    return parseEslintJson(String(err?.stdout || ''), checked);
  }
}

function parseEslintJson(raw, checked) {
  if (!raw || !raw.trim().startsWith('[')) return [];
  try {
    const arr = JSON.parse(raw);
    const out = [];
    for (const fileRes of arr) {
      if (!Array.isArray(fileRes?.messages)) continue;
      checked.add(fileRes.filePath);
      for (const msg of fileRes.messages) {
        if (!msg?.message) continue;
        out.push({
          file: fileRes.filePath,
          line: Number(msg.line) || 1,
          col: Number(msg.column) || 1,
          severity: Number(msg.severity) === 2 ? 'error' : 'warning',
          checker: msg.ruleId ? `eslint:${msg.ruleId}` : 'eslint',
          message: String(msg.message).slice(0, 240)
        });
        if (out.length >= 20) return out;
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function checkRuffFiles(pyFiles, timeoutMs) {
  if (!pyFiles.length) return [];
  const projRoot = await findNearestProjectRoot(pyFiles[0], ['pyproject.toml', 'ruff.toml', '.ruff.toml', 'setup.py', '.git']);
  const candidates = [];
  if (projRoot) {
    candidates.push(join(projRoot, '.venv', process.platform === 'win32' ? 'Scripts\\ruff.exe' : 'bin/ruff'));
  }
  candidates.push('ruff');
  let ruffBin = '';
  for (const cand of candidates) {
    if (cand === 'ruff' || await exists(cand)) {
      ruffBin = cand;
      break;
    }
  }
  if (!ruffBin) return [];
  const parseRuffJson = raw => {
    if (!raw || !raw.trim().startsWith('[')) return [];
    try {
      const arr = JSON.parse(raw);
      return arr.slice(0, 20).map(it => ({
        file: it.filename || pyFiles[0],
        line: Number(it.location?.row) || 1,
        col: Number(it.location?.column) || 1,
        severity: String(it.code || '').startsWith('F') || String(it.code || '').startsWith('E9') ? 'error' : 'warning',
        checker: it.code ? `ruff:${it.code}` : 'ruff',
        message: String(it.message || '').slice(0, 240)
      }));
    } catch {
      return [];
    }
  };
  try {
    const { stdout } = await execFileAsync(ruffBin, ['check', '--output-format', 'json', '--no-cache', ...pyFiles], {
      ...(projRoot ? { cwd: projRoot } : {}),
      timeout: timeoutMs,
      windowsHide: true
    });
    return parseRuffJson(stdout);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    return parseRuffJson(String(err?.stdout || ''));
  }
}

async function checkTsFiles(tsFiles, timeoutMs) {
  if (!tsFiles.length) return [];
  const projRoot = await findNearestProjectRoot(tsFiles[0]);
  if (!projRoot) return null;
  const tscBin = join(projRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!(await exists(tscBin))) return null;
  const targetSet = new Set(tsFiles.map(p => resolve(p).toLowerCase()));
  try {
    await execFileAsync(process.execPath, [tscBin, '--noEmit', '--pretty', 'false'], {
      cwd: projRoot,
      timeout: timeoutMs,
      windowsHide: true
    });
    return [];
  } catch (err) {
    const out = String(err?.stdout || err?.stderr || '');
    if (err.killed || !/\(\d+,\d+\):\s+(error|warning) TS/.test(out)) return null;
    const diags = [];
    for (const rawLine of out.split(/\r?\n/)) {
      const m = rawLine.match(/^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/);
      if (!m) continue;
      const absFile = isAbsolute(m[1]) ? resolve(m[1]) : resolve(projRoot, m[1]);
      if (!targetSet.has(absFile.toLowerCase())) continue;
      diags.push({
        file: absFile,
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[4],
        checker: `tsc:${m[5]}`,
        message: m[6].slice(0, 240)
      });
      if (diags.length >= 20) break;
    }
    return diags;
  }
}

export function extractPatchedFilePaths(receipt, baseDir = '') {
  const paths = [];
  const push = raw => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const full = isAbsolute(trimmed) ? resolve(trimmed) : (baseDir ? resolve(baseDir, trimmed) : resolve(trimmed));
    if (!paths.includes(full)) paths.push(full);
  };
  if (Array.isArray(receipt?.verified_readback) && receipt.verified_readback.length) {
    for (const item of receipt.verified_readback) if (item.exists !== false) push(item.path);
    return paths.slice(0, 12);
  }
  if (Array.isArray(receipt?.files)) {
    for (const item of receipt.files) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        if (String(item.action || item.op || '').toLowerCase() === 'delete') continue;
        push(item.path || item.new_path || item.target);
      }
    }
  }
  if (Array.isArray(receipt?.modified)) receipt.modified.forEach(push);
  if (Array.isArray(receipt?.added)) receipt.added.forEach(push);
  if (Array.isArray(receipt?.updated)) receipt.updated.forEach(push);
  if (typeof receipt?.path === 'string') push(receipt.path);
  return paths.slice(0, 12);
}

export async function runPostEditDiagnostics(filePaths = [], { budgetMs = 3500 } = {}) {
  const unique = [...new Set(filePaths.filter(p => typeof p === 'string' && p.trim()))].slice(0, 12);
  if (!unique.length) return null;

  const startedAt = Date.now();
  const perFileTimeout = Math.max(800, Math.min(2500, Math.floor(budgetMs / Math.max(1, unique.length))));
  const items = [];
  const checked = new Set();
  const tsFiles = [];
  const lintJsTsFiles = [];
  const lintPyFiles = [];

  for (const fp of unique) {
    if (Date.now() - startedAt > budgetMs) break;
    if (!(await exists(fp))) continue;
    const ext = extname(fp).toLowerCase();
    try {
      if (JS_EXTS.has(ext)) {
        const jsErrs = await checkJsFile(fp, perFileTimeout);
        checked.add(fp);
        items.push(...jsErrs);
        if (!jsErrs.length) lintJsTsFiles.push(fp);
      } else if (PY_EXTS.has(ext)) {
        const pyErrs = await checkPyFile(fp, perFileTimeout);
        checked.add(fp);
        items.push(...pyErrs);
        if (!pyErrs.length) lintPyFiles.push(fp);
      } else if (JSON_EXTS.has(ext)) {
        items.push(...(await checkJsonFile(fp)));
        checked.add(fp);
      } else if (CSS_EXTS.has(ext)) {
        items.push(...(await checkCssFile(fp)));
        checked.add(fp);
      } else if (TS_EXTS.has(ext)) {
        tsFiles.push(fp);
        lintJsTsFiles.push(fp);
      } else if (JSX_EXTS.has(ext)) {
        lintJsTsFiles.push(fp);
      } else if (GO_EXTS.has(ext)) {
        const go = await checkGoFile(fp, perFileTimeout);
        if (!go) continue;
        items.push(...go);
        checked.add(fp);
      }
    } catch {
      // Never fail a patch receipt because of an optional diagnostic crash
    }
  }

  if (tsFiles.length && (Date.now() - startedAt) < budgetMs) {
    try {
      const result = await checkTsFiles(tsFiles, Math.max(1000, budgetMs - (Date.now() - startedAt)));
      if (result) {
        items.push(...result);
        for (const path of tsFiles) checked.add(path);
      }
    } catch {}
  }

  if (lintJsTsFiles.length && (Date.now() - startedAt) < budgetMs - 400) {
    try {
      items.push(...(await checkEslintFiles(lintJsTsFiles, Math.max(800, budgetMs - (Date.now() - startedAt)), checked)));
    } catch {}
  }

  if (lintPyFiles.length && (Date.now() - startedAt) < budgetMs - 300) {
    try {
      items.push(...(await checkRuffFiles(lintPyFiles, Math.max(700, budgetMs - (Date.now() - startedAt)))));
    } catch {}
  }

  if (!checked.size) return null;
  return {
    checked_files: checked.size,
    checked_paths: [...checked],
    error_count: items.filter(d => d.severity === 'error').length,
    warning_count: items.filter(d => d.severity === 'warning').length,
    elapsed_ms: Date.now() - startedAt,
    items: items.slice(0, 20)
  };
}
