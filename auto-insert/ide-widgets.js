// GeminiOffice Heavyweight IDE Widgets (Material-3 minimal surface, zero defensive copy):
// 1. AskUserQuestion interactive card (office.ask_user / AskUserQuestion)
// 2. Inline Policy Approval card (allow_once / allow_session / deny with note)
// 3. Visual Diff Review Drawer + Checkpoint Time Machine
// 4. Project-First @ mention picker + compact IDE Status HUD
(() => {
  'use strict';

  const HOST_ID = 'go-ide-overlay-host';
  const DOCK_ID = 'go-edit-dock';
  const PILL_ID = 'go-edit-dock-pill';
  const VIEWER_ID = 'go-diff-viewer-backdrop';
  const HUD_ID = 'go-ide-hud-bar';
  const MENTION_ID = 'go-ide-mention-menu';
  const DOCK_WIDTH_KEY = 'go-edit-dock-width';
  const DOCK_COLLAPSED_KEY = 'go-edit-dock-collapsed';
  const DOCK_TAB_KEY = 'go-edit-dock-tab';
  const DIFF_MODE_KEY = 'go-edit-diff-mode';
  const TIMELINE_LS_PREFIX = 'go-edit-timeline-v2:';
  const TIMELINE_LS_INDEX_KEY = 'go-edit-timeline-v2-index';
  const TIMELINE_MAX_ROUTES = 32;

  const hudState = {
    round: 0,
    maxRounds: 28,
    modifiedFiles: new Set(),
    activeSubagents: 0,
    projectRoot: ''
  };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function ensureHost() {
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = el('div', 'go-ide-host');
      host.id = HOST_ID;
      host.dataset.goUi = '';
      document.documentElement.appendChild(host);
    }
    return host;
  }

  function normalizeQuestions(args = {}) {
    const raw = Array.isArray(args?.questions) && args.questions.length
      ? args.questions
      : (args?.question ? [{
          id: 'q1',
          header: args.header || '提问',
          question: args.question,
          multi_select: Boolean(args.multi_select || args.is_multi_select),
          options: Array.isArray(args.options) ? args.options : []
        }] : []);
    return raw.slice(0, 4).map((q, idx) => {
      const opts = (Array.isArray(q.options) ? q.options : []).map(o => {
        if (typeof o === 'string') {
          const rec = /^\(recommended\)\s*/i.test(o);
          return {
            label: o.replace(/^\(recommended\)\s*/i, '').trim(),
            description: '',
            recommended: rec
          };
        }
        const lbl = String(o?.label || o?.value || '').trim();
        const rec = Boolean(o?.recommended) || /^\(recommended\)\s*/i.test(lbl);
        return {
          label: lbl.replace(/^\(recommended\)\s*/i, '').trim(),
          description: String(o?.description || '').trim(),
          recommended: rec
        };
      }).filter(o => o.label);
      return {
        id: String(q.id || `q${idx + 1}`),
        header: String(q.header || `问题 ${idx + 1}`).slice(0, 24),
        question: String(q.question || '').trim(),
        multi: Boolean(q.multi_select || q.is_multi_select),
        options: opts
      };
    }).filter(q => q.question);
  }

  function alignModalWrapToChat(wrap) {
    if (!wrap) return () => {};
    const sync = () => {
      const composerEl = document.querySelector('input-area-v2, input-area-v3, .input-area, [data-node-type="input-area"], rich-textarea');
      const rect = composerEl?.getBoundingClientRect?.();
      if (rect && rect.width >= 240 && rect.top > 120) {
        const cx = Math.round(rect.left + rect.width / 2);
        const bottomPx = Math.max(16, Math.round(window.innerHeight - rect.top) + 10);
        wrap.style.left = cx + 'px';
        wrap.style.bottom = bottomPx + 'px';
        wrap.style.top = 'auto';
        wrap.style.right = 'auto';
        wrap.style.width = 'auto';
        wrap.style.transform = 'translateX(-50%)';
      } else {
        wrap.style.left = '50%';
        wrap.style.bottom = '96px';
        wrap.style.top = 'auto';
        wrap.style.right = 'auto';
        wrap.style.width = 'auto';
        wrap.style.transform = 'translateX(-50%)';
      }
    };
    sync();
    window.addEventListener('resize', sync);
    const timer = setInterval(sync, 600);
    if (livePlan) scheduleLayout();
    return () => {
      if (livePlan) scheduleLayout();
      window.removeEventListener('resize', sync);
      clearInterval(timer);
    };
  }

  // ---------------------------------------------------------------------------
  // 1. AskUserQuestion Interactive Card
  // ---------------------------------------------------------------------------
  function askUserQuestion(args = {}, opts = {}) {
    const questions = normalizeQuestions(args);
    if (!questions.length) {
      return Promise.resolve({ ok: false, error: '未提供有效的问题列表' });
    }
    const signal = opts?.signal || null;

    return new Promise(resolve => {
      const host = ensureHost();
      const backdrop = el('div', 'go-ide-card-wrap');
      backdrop.dataset.goUi = '';
      const stopAlign = alignModalWrapToChat(backdrop);
      const card = el('div', 'go-ide-card');
      card.dataset.goUi = '';
      card.dataset.needsInput = 'true';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      const returnFocus = document.activeElement;

      const state = {
        tab: 0,
        answers: questions.map(q => ({
          selected: q.multi ? [] : '',
          otherChecked: false,
          otherText: ''
        }))
      };

      const answered = st => st.otherChecked ? Boolean(st.otherText.trim()) : st.selected.length > 0;
      let settled = false;
      const finish = (skipped = false, aborted = false) => {
        if (settled) return;
        if (!skipped && !aborted) {
          const missing = state.answers.findIndex(st => !answered(st));
          if (missing !== -1) {
            state.tab = missing;
            render(true);
            return;
          }
        }
        settled = true;
        document.removeEventListener('keydown', onKey);
        signal?.removeEventListener?.('abort', onAbort);
        stopAlign();
        const restoreFocus = card.contains(document.activeElement);
        backdrop.remove();
        if (restoreFocus && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
        if (aborted) {
          resolve({ ok: false, cancelled: true, error: '用户提问已取消或超时' });
          return;
        }
        if (skipped) {
          resolve({ ok: true, skipped: true, answers: {}, items: [] });
          return;
        }
        const answersObj = {};
        const items = questions.map((q, i) => {
          const st = state.answers[i];
          const custom = st.otherChecked && st.otherText.trim() ? st.otherText.trim() : '';
          let finalSel;
          if (q.multi) {
            const list = [...st.selected];
            if (custom) list.push(custom);
            finalSel = list;
            answersObj[q.id] = list;
          } else {
            finalSel = custom || st.selected;
            answersObj[q.id] = finalSel;
          }
          return {
            id: q.id,
            header: q.header,
            question: q.question,
            selected: finalSel,
            ...(custom ? { custom_text: custom } : {})
          };
        });
        resolve({ ok: true, skipped: false, answers: answersObj, items });
      };

      const onKey = e => {
        if (!e.isTrusted || e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(true);
        }
      };
      const onAbort = () => finish(false, true);
      if (signal?.aborted) { finish(false, true); return; }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      document.addEventListener('keydown', onKey);

      const render = (invalid = false) => {
        card.replaceChildren();

        // Header + tabs
        const head = el('div', 'go-ide-card-head');
        const titleRow = el('div', 'go-ide-card-title', questions.length > 1 ? `确认细节 (${state.tab + 1}/${questions.length})` : questions[0].header);
        const closeBtn = el('button', 'go-ide-icon-btn', '×');
        closeBtn.type = 'button';
        closeBtn.title = '跳过';
        closeBtn.setAttribute('aria-label', '跳过');
        closeBtn.addEventListener('click', e => { if (e.isTrusted) finish(true); });
        head.append(titleRow, closeBtn);
        card.appendChild(head);

        if (questions.length > 1) {
          const tabs = el('div', 'go-ide-tabs');
          questions.forEach((q, idx) => {
            const t = el('button', 'go-ide-tab' + (idx === state.tab ? ' is-active' : ''), q.header);
            t.type = 'button';
            if (idx === state.tab) t.setAttribute('aria-current', 'step');
            else if (answered(state.answers[idx])) t.classList.add('is-answered');
            t.addEventListener('click', () => { state.tab = idx; render(); });
            tabs.appendChild(t);
          });
          card.appendChild(tabs);
        }

        const q = questions[state.tab];
        const st = state.answers[state.tab];
        card.setAttribute('aria-label', q.question);

        const qText = el('div', 'go-ide-q-text', q.question);
        if (q.multi) {
          const tag = el('span', 'go-ide-pill-muted', '多选');
          qText.appendChild(tag);
        }
        card.appendChild(qText);

        const list = el('div', 'go-ide-opt-list');
        const items = q.options.map(opt => {
          const item = el('button', 'go-ide-opt');
          item.type = 'button';
          const indicator = el('span', 'go-ide-opt-ind' + (q.multi ? ' is-check' : ' is-radio'));
          const body = el('div', 'go-ide-opt-body');
          const top = el('div', 'go-ide-opt-top');
          top.appendChild(el('span', 'go-ide-opt-label', opt.label));
          if (opt.recommended) top.appendChild(el('span', 'go-ide-pill-rec', '推荐'));
          body.appendChild(top);
          if (opt.description) body.appendChild(el('div', 'go-ide-opt-desc', opt.description));
          item.append(indicator, body);
          item.addEventListener('click', e => {
            if (!e.isTrusted) return;
            if (q.multi) {
              const i = st.selected.indexOf(opt.label);
              if (i >= 0) st.selected.splice(i, 1);
              else st.selected.push(opt.label);
            } else {
              st.otherChecked = false;
              st.selected = opt.label;
            }
            syncSelection();
          });
          list.appendChild(item);
          return item;
        });

        // Built-in "其他" custom input option
        const otherWrap = el('div', 'go-ide-opt go-ide-opt-other');
        const otherHead = el('div', 'go-ide-opt-other-row');
        const otherInd = el('span', 'go-ide-opt-ind' + (q.multi ? ' is-check' : ' is-radio'));
        const otherToggle = el('button', 'go-ide-btn-tonal');
        otherToggle.type = 'button';
        otherToggle.addEventListener('click', e => {
          if (!e.isTrusted) return;
          st.otherChecked = !st.otherChecked;
          if (!q.multi) st.selected = '';
          syncSelection();
          if (st.otherChecked) otherInput.focus();
        });
        otherToggle.setAttribute('aria-label', '使用其他答案');
        const otherInput = document.createElement('input');
        otherInput.type = 'text';
        otherInput.className = 'go-ide-other-input';
        otherInput.setAttribute('aria-label', '其他（自定义输入）');
        otherInput.placeholder = '其他（自定义输入）...';
        otherInput.value = st.otherText;
        const error = el('div', 'go-ide-answer-error');
        error.setAttribute('role', 'alert');
        function syncSelection() {
          items.forEach((item, index) => {
            const label = q.options[index].label;
            const active = q.multi ? st.selected.includes(label) : st.selected === label;
            item.classList.toggle('is-selected', active);
            item.setAttribute('aria-pressed', String(active));
          });
          otherWrap.classList.toggle('is-selected', st.otherChecked);
          otherToggle.setAttribute('aria-pressed', String(st.otherChecked));
          otherToggle.textContent = st.otherChecked ? '取消' : '选用';
          if (answered(st)) {
            error.textContent = '';
            otherInput.removeAttribute('aria-invalid');
          }
        }
        // Focusing the textbox only moves focus. Typing or toggling is an explicit choice.
        otherInput.addEventListener('input', () => {
          st.otherText = otherInput.value;
          st.otherChecked = true;
          if (!q.multi) st.selected = '';
          syncSelection();
        });
        otherInput.addEventListener('keydown', e => {
          if (e.isTrusted && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            e.stopPropagation();
            if (state.tab < questions.length - 1) { state.tab++; render(); }
            else finish(false);
          }
        });
        otherHead.append(otherInd, otherInput, otherToggle);
        otherWrap.appendChild(otherHead);
        list.appendChild(otherWrap);
        card.append(list, error);
        syncSelection();

        // Footer actions
        const foot = el('div', 'go-ide-card-foot');
        const skipBtn = el('button', 'go-ide-btn-ghost', '跳过');
        skipBtn.type = 'button';
        skipBtn.addEventListener('click', e => { if (e.isTrusted) finish(true); });

        const rightBtns = el('div', 'go-ide-foot-right');
        if (state.tab > 0) {
          const prevBtn = el('button', 'go-ide-btn-tonal', '上一题');
          prevBtn.type = 'button';
          prevBtn.addEventListener('click', e => { if (e.isTrusted) { state.tab--; render(); } });
          rightBtns.appendChild(prevBtn);
        }
        if (state.tab < questions.length - 1) {
          const nextBtn = el('button', 'go-ide-btn-primary', '下一题');
          nextBtn.type = 'button';
          nextBtn.addEventListener('click', e => { if (e.isTrusted) { state.tab++; render(); } });
          rightBtns.appendChild(nextBtn);
        } else {
          const submitBtn = el('button', 'go-ide-btn-primary', '确认提交');
          submitBtn.type = 'button';
          submitBtn.addEventListener('click', e => { if (e.isTrusted) finish(false); });
          rightBtns.appendChild(submitBtn);
        }
        foot.append(skipBtn, rightBtns);
        card.appendChild(foot);
        if (invalid) {
          const needsText = st.otherChecked || !items.length;
          error.textContent = needsText ? '请输入其他答案，或选择跳过。' : '请先选择或填写答案，或选择跳过。';
          if (needsText) otherInput.setAttribute('aria-invalid', 'true');
          (needsText ? otherInput : items[0]).focus();
        } else if (card.isConnected) {
          (items[0] || otherInput).focus();
        }
      };

      render();
      backdrop.appendChild(card);
      host.appendChild(backdrop);
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Inline Policy Approval Card
  // ---------------------------------------------------------------------------
  function deriveSessionPattern(tool, args = {}) {
    if (tool === 'office.exec_pty' || tool === 'office.code_exec') {
      const cmd = String(args?.command || (Array.isArray(args?.argv) ? args.argv.join(' ') : '') || '').trim();
      const head = cmd.split(/\s+/).slice(0, 2).join(' ');
      return head ? `${tool}:${head}*` : `${tool}:*`;
    }
    if (tool === 'office.python_script') return 'office.python_script:*';
    return `${tool}:*`;
  }

  function requestInlineApproval({ tool = '', args = {}, reason = '', cwd = '', commandPreview = '' } = {}) {
    const pattern = deriveSessionPattern(tool, args);
    const preview = String(
      commandPreview
      || args?.command
      || (typeof args?.script === 'string' ? args.script.slice(0, 260) : '')
      || JSON.stringify(args || {}).slice(0, 260)
    ).trim();

    return new Promise(resolve => {
      const host = ensureHost();
      const wrap = el('div', 'go-ide-card-wrap');
      wrap.dataset.goUi = '';
      const stopAlign = alignModalWrapToChat(wrap);
      const card = el('div', 'go-ide-card go-ide-approval-card');
      card.dataset.goUi = '';
      card.dataset.needsInput = 'true';
      card.setAttribute('role', 'dialog');

      const head = el('div', 'go-ide-card-head');
      head.appendChild(el('div', 'go-ide-card-title', `授权执行 · ${tool}`));
      const closeBtn = el('button', 'go-ide-icon-btn', '×');
      closeBtn.type = 'button';
      head.appendChild(closeBtn);

      const meta = el('div', 'go-ide-meta-row');
      if (cwd) meta.appendChild(el('span', 'go-ide-pill-muted', `目录: ${cwd}`));
      if (reason) meta.appendChild(el('span', 'go-ide-pill-muted', reason.slice(0, 90)));

      const codeBox = el('pre', 'go-ide-code-preview', preview || '(空命令)');

      const noteInput = document.createElement('input');
      noteInput.type = 'text';
      noteInput.className = 'go-ide-other-input go-ide-deny-note';
      noteInput.placeholder = '拒绝原因（可选，留空直接拒绝）';

      const foot = el('div', 'go-ide-card-foot');
      const denyBtn = el('button', 'go-ide-btn-ghost', '拒绝');
      denyBtn.type = 'button';
      const right = el('div', 'go-ide-foot-right');
      const sessBtn = el('button', 'go-ide-btn-tonal', `本会话放行 (${pattern.split(':').slice(1).join(':') || '*'})`);
      sessBtn.type = 'button';
      const onceBtn = el('button', 'go-ide-btn-primary', '仅允许本次');
      onceBtn.type = 'button';

      const done = (decision) => {
        document.removeEventListener('keydown', onKey);
        stopAlign();
        wrap.remove();
        resolve({
          decision,
          pattern,
          reason: noteInput.value.trim()
        });
      };
      const onKey = e => { if (e.isTrusted && e.key === 'Escape') { e.preventDefault(); done('deny'); } };
      document.addEventListener('keydown', onKey);

      closeBtn.addEventListener('click', e => { if (e.isTrusted) done('deny'); });
      denyBtn.addEventListener('click', e => { if (e.isTrusted) done('deny'); });
      sessBtn.addEventListener('click', e => { if (e.isTrusted) done('allow_session'); });
      onceBtn.addEventListener('click', e => { if (e.isTrusted) done('allow_once'); });

      right.append(sessBtn, onceBtn);
      foot.append(denyBtn, right);
      card.append(head, meta, codeBox, noteInput, foot);
      wrap.appendChild(card);
      host.appendChild(wrap);
    });
  }

  // ---------------------------------------------------------------------------
  // Helper: Bridge tool call via extension background relay
  // ---------------------------------------------------------------------------
  function callLocalTool(name, args = {}) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({
          type: 'gemini-office:ide-local-call',
          name,
          args
        }, resp => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || { ok: false, error: '无响应' });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err?.message || err) });
      }
    });
  }

  function openLocalFile(path, mode = 'open') {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({
          type: 'gemini-office:local-media',
          op: 'open_local_file',
          path,
          mode
        }, resp => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || { ok: false, error: '无法打开文件' });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err?.message || err) });
      }
    });
  }

  function unwrapParsedPayload(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    // Unwrap spilled or Auto-Outline wrapped receipts uniformly
    const previewStr = typeof obj.preview === 'string' ? obj.preview.trim() : '';
    if ((obj.spilled || obj.spill_id) && previewStr) {
      if (previewStr.startsWith('{') || previewStr.startsWith('[')) {
        try {
          const inner = JSON.parse(previewStr);
          if (inner && typeof inner === 'object' && !Array.isArray(inner)) return expandCompactRows({ ...obj, ...inner });
        } catch {}
      }
      const braceIdx = previewStr.indexOf('{');
      if (braceIdx > 0) {
        try {
          const inner = JSON.parse(previewStr.slice(braceIdx));
          if (inner && typeof inner === 'object' && !Array.isArray(inner)) return expandCompactRows({ ...obj, ...inner });
        } catch {}
      }
    }
    return expandCompactRows(obj);
  }

  function expandCompactRows(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.rows !== 'string' || typeof obj.cols !== 'string') return obj;
    const cols = obj.cols.split('\t').map(col => col.trim()).filter(Boolean);
    if (!cols.length) return obj;
    const rows = obj.rows.split(/\r?\n/).filter(Boolean).map(line => {
      const cells = line.split('\t');
      return Object.fromEntries(cols.map((col, index) => [col, cells[index] ?? '']));
    });
    return { ...obj, rows };
  }

  function parseReceiptPayload(resp) {
    if (!resp) return null;
    if (!resp.result && !Array.isArray(resp.content)) return unwrapParsedPayload(resp);
    const direct = resp.result && typeof resp.result === 'object' && !Array.isArray(resp.result)
      ? resp.result
      : null;
    if (direct && !direct.content && (Array.isArray(direct.files) || direct.ok !== undefined || direct.source !== undefined || Array.isArray(direct.checkpoints))) {
      return unwrapParsedPayload(direct);
    }
    const fromContent = arr => {
      if (!Array.isArray(arr) || !arr.length) return '';
      const first = arr.find(c => typeof c?.text === 'string')?.text;
      if (typeof first === 'string') return first;
      return typeof arr[0] === 'string' ? arr[0] : '';
    };
    const txt = fromContent(resp.result?.content) || fromContent(resp.content);
    if (txt) {
      try {
        return unwrapParsedPayload(JSON.parse(txt));
      } catch {
        const braceIdx = txt.indexOf('{');
        const lastBrace = txt.lastIndexOf('}');
        if (braceIdx >= 0 && lastBrace > braceIdx) {
          try {
            return unwrapParsedPayload(JSON.parse(txt.slice(braceIdx, lastBrace + 1)));
          } catch {}
        }
        return { text: txt };
      }
    }
    if (resp.result && typeof resp.result === 'object') return unwrapParsedPayload(resp.result);
    return unwrapParsedPayload(resp);
  }

  function getActiveProjectRoot() {
    const ws = globalThis.GeminiOfficeWorkspace;
    if (!ws?.loaded) return hudState.projectRoot;
    return ws.get('project', ws.projectId())?.root || '';
  }

  function insertTextIntoComposer(snippet) {
    const editor = document.querySelector('rich-textarea .ql-editor, div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]');
    if (!editor) return false;
    editor.focus();
    const text = String(snippet || '');
    try {
      document.execCommand('insertText', false, text);
    } catch {
      editor.textContent = (editor.textContent || '') + text;
    }
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    return true;
  }

  // ---------------------------------------------------------------------------
  // 3. Left Docked Edit History Panel + Wide Diff Review Viewer (Interaction A)
  // ---------------------------------------------------------------------------
  const STATUS_META = {
    modified: { label: '改', cls: 'is-modified', title: '已修改' },
    added: { label: '新', cls: 'is-added', title: '新建文件' },
    deleted: { label: '删', cls: 'is-deleted', title: '已删除' },
    renamed: { label: '移', cls: 'is-renamed', title: '已重命名' }
  };

  function statusMeta(st) {
    return STATUS_META[st] || STATUS_META.modified;
  }

  function projectRelativePath(path, root) {
    const file = path.replaceAll('\\', '/');
    const prefix = root.replaceAll('\\', '/').replace(/[/]+$/, '') + '/';
    return root && file.toLowerCase().startsWith(prefix.toLowerCase()) ? file.slice(prefix.length) : file;
  }

  function absoluteFilePath(path, root) {
    const file = path.replaceAll('\\', '/');
    return !root || file.startsWith('/') || file[1] === ':' ? path : root + '/' + file;
  }

  function splitRelPath(raw) {
    const clean = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const idx = clean.lastIndexOf('/');
    if (idx < 0) return { name: clean, dir: '' };
    return { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
  }

  function formatClockTime(ts) {
    if (!ts) return '';
    const ms = ts > 1e12 ? ts : ts * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  function parseDiffRows(diffText) {
    const rows = [];
    // Match Python str.splitlines() semantics (strip at most one trailing newline before splitting)
    const rawDiff = String(diffText || '');
    const cleanLines = rawDiff ? rawDiff.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    const hashFn = globalThis.GeminiOfficeProtocol?.sha256HexSync;
    let oldNo = 0;
    let newNo = 0;
    let hunkIndex = -1;
    let activeHunkRow = null;
    let activeHunkRawLines = [];
    const finalizeActiveHunk = () => {
      if (activeHunkRow) {
        activeHunkRow.hunkHash = typeof hashFn === 'function'
          ? hashFn(activeHunkRawLines.join('\n')).slice(0, 16)
          : '';
      }
      activeHunkRow = null;
      activeHunkRawLines = [];
    };
    for (const line of cleanLines) {
      if (!activeHunkRow && (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('new file ') || line.startsWith('deleted file '))) continue;
      if (line.startsWith('@@')) {
        finalizeActiveHunk();
        hunkIndex++;
        const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
        if (m) {
          oldNo = parseInt(m[1], 10);
          newNo = parseInt(m[2], 10);
          const ctx = (m[3] || '').trim();
          activeHunkRow = { kind: 'hunk', hunkIndex, hunkHash: '', newNo, label: ctx ? `第 ${newNo} 行附近 · ${ctx}` : `第 ${newNo} 行附近` };
        } else {
          activeHunkRow = { kind: 'hunk', hunkIndex, hunkHash: '', newNo: newNo || 1, label: line };
        }
        rows.push(activeHunkRow);
        continue;
      }
      if (line.startsWith('\\ No newline')) continue;
      if (activeHunkRow) {
        if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
          activeHunkRawLines.push(line);
        } else if (line === '') {
          activeHunkRawLines.push(' ');
        }
      }
      if (line.startsWith('+')) {
        rows.push({ kind: 'add', oldNo: '', newNo: newNo++, text: line.slice(1) });
      } else if (line.startsWith('-')) {
        rows.push({ kind: 'del', oldNo: oldNo++, newNo: '', text: line.slice(1) });
      } else if (line.startsWith(' ')) {
        rows.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
      } else if (rows.length && line !== '') {
        rows.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line });
      }
    }
    finalizeActiveHunk();
    return rows;
  }

  function pairSideBySide(rows) {
    const pairs = [];
    let i = 0;
    while (i < rows.length) {
      const r = rows[i];
      if (r.kind === 'hunk') {
        pairs.push({ kind: 'hunk', hunkIndex: r.hunkIndex, hunkHash: r.hunkHash || '', newNo: r.newNo, label: r.label });
        i++;
        continue;
      }
      if (r.kind === 'ctx') {
        pairs.push({ kind: 'ctx', left: r, right: r });
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < rows.length && rows[i].kind === 'del') { dels.push(rows[i]); i++; }
      while (i < rows.length && rows[i].kind === 'add') { adds.push(rows[i]); i++; }
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) {
        pairs.push({ kind: 'change', left: dels[k] || null, right: adds[k] || null });
      }
    }
    return pairs;
  }

  function tokenizeInline(str) {
    return str.match(/[A-Za-z0-9_]+|[\u4e00-\u9fff]+|\s+|[^\sA-Za-z0-9_\u4e00-\u9fff]/g) || [];
  }

  function computeInlineDiff(oldStr, newStr) {
    const a = String(oldStr ?? '');
    const b = String(newStr ?? '');
    if (a === b) return { oldSegs: [{ text: a, hi: false }], newSegs: [{ text: b, hi: false }] };

    // 1. O(n) common prefix & suffix trim (handles huge 1-line JSON effortlessly)
    let prefix = 0;
    const minLen = Math.min(a.length, b.length);
    while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
    let suffix = 0;
    while (suffix < (minLen - prefix) && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;

    const pre = a.slice(0, prefix);
    const suf = suffix > 0 ? a.slice(a.length - suffix) : '';
    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);

    const pushSeg = (arr, text, hi) => {
      if (!text) return;
      if (arr.length && arr[arr.length - 1].hi === hi) arr[arr.length - 1].text += text;
      else arr.push({ text, hi });
    };

    // 2. Bounded token-level LCS on middle slice for crisp multi-spot highlights
    if (midA && midB && (midA.length + midB.length) <= 2400) {
      const ta = tokenizeInline(midA);
      const tb = tokenizeInline(midB);
      if (ta.length <= 320 && tb.length <= 320 && ta.length * tb.length <= 36000) {
        const m = ta.length;
        const n = tb.length;
        const dp = new Uint16Array((m + 1) * (n + 1));
        for (let i = m - 1; i >= 0; i--) {
          const rowOff = i * (n + 1);
          const nxtOff = (i + 1) * (n + 1);
          for (let j = n - 1; j >= 0; j--) {
            dp[rowOff + j] = ta[i] === tb[j]
              ? dp[nxtOff + j + 1] + 1
              : Math.max(dp[nxtOff + j], dp[rowOff + j + 1]);
          }
        }
        const oldSegs = [];
        const newSegs = [];
        pushSeg(oldSegs, pre, false);
        pushSeg(newSegs, pre, false);
        let i = 0;
        let j = 0;
        while (i < m && j < n) {
          if (ta[i] === tb[j]) {
            pushSeg(oldSegs, ta[i], false);
            pushSeg(newSegs, tb[j], false);
            i++;
            j++;
          } else if (dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + (j + 1)]) {
            pushSeg(oldSegs, ta[i++], true);
          } else {
            pushSeg(newSegs, tb[j++], true);
          }
        }
        while (i < m) pushSeg(oldSegs, ta[i++], true);
        while (j < n) pushSeg(newSegs, tb[j++], true);
        pushSeg(oldSegs, suf, false);
        pushSeg(newSegs, suf, false);
        return { oldSegs, newSegs };
      }
    }

    const oldSegs = [];
    const newSegs = [];
    pushSeg(oldSegs, pre, false);
    pushSeg(oldSegs, midA, true);
    pushSeg(oldSegs, suf, false);
    pushSeg(newSegs, pre, false);
    pushSeg(newSegs, midB, true);
    pushSeg(newSegs, suf, false);
    return { oldSegs, newSegs };
  }

  function fillCodeCell(td, text, segs, hiCls) {
    if (!segs) {
      td.textContent = text;
      return;
    }
    for (const s of segs) {
      if (!s.text) continue;
      if (s.hi) {
        const mark = document.createElement('mark');
        mark.className = hiCls;
        mark.textContent = s.text;
        td.appendChild(mark);
      } else {
        td.appendChild(document.createTextNode(s.text));
      }
    }
  }

  function readPref(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : v; } catch { return fallback; }
  }
  function writePref(key, val) {
    try { localStorage.setItem(key, String(val)); } catch {}
  }

  function canonicalTimelineRoute(pathname = location.pathname) {
    const raw = String(pathname || '/').trim().replace(/\/+$/, '') || '/';
    return raw.replace(/^\/u\/\d+(?=\/|$)/, '') || '/';
  }

  function isDraftChatRoute(pathname = location.pathname) {
    const norm = canonicalTimelineRoute(pathname);
    return norm === '/' || norm === '/app' || /^\/gem\/[\w-]+$/i.test(norm);
  }

  function timelineStorageKey(pathname = location.pathname) {
    return 'go-edit-timeline:' + canonicalTimelineRoute(pathname);
  }

  function timelinePersistentKey(pathname = location.pathname) {
    return TIMELINE_LS_PREFIX + canonicalTimelineRoute(pathname);
  }

  function loadSessionTimeline(pathname = location.pathname) {
    const draft = isDraftChatRoute(pathname);
    try {
      if (!draft) {
        const lsRaw = localStorage.getItem(timelinePersistentKey(pathname));
        if (lsRaw) {
          const parsed = JSON.parse(lsRaw);
          if (Array.isArray(parsed) && parsed.length) return parsed;
        }
      }
      const ssRaw = sessionStorage.getItem(timelineStorageKey(pathname))
        || sessionStorage.getItem('go-edit-timeline:' + (String(pathname || '/').replace(/\/+$/, '')));
      const arr = ssRaw ? JSON.parse(ssRaw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function saveSessionTimeline(list, pathname = location.pathname) {
    const trimmed = Array.isArray(list) ? list.slice(0, 60) : [];
    const payload = JSON.stringify(trimmed);
    try {
      sessionStorage.setItem(timelineStorageKey(pathname), payload);
    } catch {}
    if (isDraftChatRoute(pathname)) return;
    try {
      const key = timelinePersistentKey(pathname);
      if (!trimmed.length) {
        localStorage.removeItem(key);
        return;
      }
      localStorage.setItem(key, payload);
      const rawIdx = localStorage.getItem(TIMELINE_LS_INDEX_KEY);
      const idx = Array.isArray(rawIdx ? JSON.parse(rawIdx) : null) ? JSON.parse(rawIdx).filter(k => k !== key) : [];
      idx.push(key);
      while (idx.length > TIMELINE_MAX_ROUTES) {
        const evicted = idx.shift();
        if (evicted) localStorage.removeItem(evicted);
      }
      localStorage.setItem(TIMELINE_LS_INDEX_KEY, JSON.stringify(idx));
    } catch {}
  }

  function migrateTimelineRoute(fromRoute, toRoute) {
    if (!fromRoute || !toRoute || isDraftChatRoute(toRoute)) return;
    const fromNorm = canonicalTimelineRoute(fromRoute);
    const toNorm = canonicalTimelineRoute(toRoute);
    if (fromNorm === toNorm) return;
    const prior = loadSessionTimeline(fromRoute);
    const existing = loadSessionTimeline(toRoute);
    if (!prior.length && !editDockState.timeline.length && !existing.length) return;
    const byKey = new Map();
    for (const item of [...editDockState.timeline, ...existing, ...prior]) {
      if (!item || typeof item !== 'object') continue;
      const k = item.checkpointId ? ('cp:' + item.checkpointId) : ('id:' + (item.id || item.ts));
      if (!byKey.has(k)) byKey.set(k, item);
    }
    const merged = [...byKey.values()].sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0)).slice(0, 60);
    try { sessionStorage.removeItem(timelineStorageKey(fromRoute)); } catch {}
    saveSessionTimeline(merged, toRoute);
    if (canonicalTimelineRoute(location.pathname) === toNorm) {
      editDockState.timeline = merged;
      renderEditDock();
      updateHudView();
    }
  }

  const savedTabPref = readPref(DOCK_TAB_KEY, 'timeline');
  const editDockState = {
    tab: ['files', 'timeline', 'versions'].includes(savedTabPref) ? savedTabPref : 'timeline',
    collapsed: readPref(DOCK_COLLAPSED_KEY, '0') === '1',
    manualOverlay: false,
    width: Math.max(220, Math.min(440, parseInt(readPref(DOCK_WIDTH_KEY, '272'), 10) || 272)),
    diffMode: readPref(DIFF_MODE_KEY, 'split') === 'unified' ? 'unified' : 'split',
    projectRoot: '',
    projectId: '',
    source: '',
    files: [],
    versions: [],
    timeline: loadSessionTimeline(),
    selectedPath: '',
    loading: false,
    error: '',
    notice: '',
    refreshTimer: null,
    refreshSeq: 0,
    previewSeq: 0,
    lastRoute: location.pathname
  };

  function summarizeCounts(files) {
    let added = 0;
    let removed = 0;
    for (const f of files || []) {
      added += Number(f.added || 0);
      removed += Number(f.removed || 0);
    }
    return { count: (files || []).length, added, removed };
  }

  function ensureEditDockNodes() {
    let dock = document.getElementById(DOCK_ID);
    if (!dock) {
      dock = el('aside', 'go-edit-dock');
      dock.id = DOCK_ID;
      dock.dataset.goUi = '';
      dock.hidden = true;
      document.documentElement.appendChild(dock);
    }
    let pill = document.getElementById(PILL_ID);
    if (!pill) {
      pill = el('button', 'go-edit-dock-pill');
      pill.id = PILL_ID;
      pill.type = 'button';
      pill.dataset.goUi = '';
      pill.hidden = true;
      pill.addEventListener('click', () => {
        editDockState.collapsed = false;
        editDockState.manualOverlay = true;
        writePref(DOCK_COLLAPSED_KEY, '0');
        syncEditDockGeometry();
        renderEditDock();
        refreshEditHistory();
      });
      document.documentElement.appendChild(pill);
    }
    return { dock, pill };
  }

  function computeLeftGutterGeometry() {
    const sidenav = document.querySelector('bard-sidenav-container > bard-sidenav, bard-sidenav');
    const sideRect = sidenav?.getBoundingClientRect?.();
    const sideRight = sideRect && sideRect.width > 0 ? Math.round(sideRect.right) : 72;
    const sidebarExpanded = Boolean(sideRect && sideRect.width > 140);

    const chatEl = document.querySelector('chat-window .conversation-container, model-response, user-query, input-area-v2, .input-area');
    const chatRect = chatEl?.getBoundingClientRect?.();
    const chatLeft = chatRect && chatRect.left > sideRight ? Math.round(chatRect.left) : Math.round(window.innerWidth * 0.28);

    const modeDock = document.getElementById('gemini-office-mode-dock');
    const modeRect = modeDock?.getBoundingClientRect?.();
    const bottomEdge = (modeRect && modeRect.top > 240)
      ? Math.max(126, Math.round(window.innerHeight - modeRect.top + 12))
      : 154;

    const leftEdge = Math.max(12, sideRight + 14);
    const topEdge = 68;
    const availableW = chatLeft - leftEdge - 14;
    return { leftEdge, topEdge, bottomEdge, availableW, sidebarExpanded };
  }

  function syncEditDockGeometry() {
    const { dock, pill } = ensureEditDockNodes();
    const root = getActiveProjectRoot();
    const isMinimalView = readPref('go-settings-view-mode', 'minimal') !== 'full';
    const hasChanges = editDockState.files.length > 0 || editDockState.timeline.length > 0 || editDockState.versions.length > 0;
    const hasAnything = isMinimalView ? (hasChanges || editDockState.manualOverlay) : (Boolean(root) || hasChanges);
    if (!hasAnything) {
      dock.hidden = true;
      pill.hidden = true;
      return;
    }

    const g = computeLeftGutterGeometry();
    const canDockInline = !g.sidebarExpanded && g.availableW >= 216;
    if (canDockInline && editDockState.manualOverlay) {
      editDockState.manualOverlay = false;
    }

    const shouldCollapse = editDockState.collapsed || (!canDockInline && !editDockState.manualOverlay);

    if (shouldCollapse) {
      dock.hidden = true;
      pill.hidden = g.sidebarExpanded;
      pill.style.left = g.leftEdge + 'px';
      pill.style.top = g.topEdge + 'px';
      const cnt = editDockState.timeline.length || editDockState.files.length;
      if (pill.dataset.count === String(cnt)) return;
      pill.dataset.count = String(cnt);
      pill.replaceChildren();
      pill.appendChild(el('span', '', '编辑记录'));
      if (cnt > 0) pill.appendChild(el('span', 'go-edit-dock-count', String(cnt)));
      return;
    }

    pill.hidden = true;
    dock.hidden = false;
    const isOverlay = !canDockInline;
    dock.classList.toggle('is-overlay', isOverlay);
    const maxW = isOverlay ? Math.min(360, window.innerWidth - g.leftEdge - 24) : Math.min(440, g.availableW);
    const actualW = Math.max(216, Math.min(editDockState.width, maxW));
    dock.style.left = g.leftEdge + 'px';
    dock.style.top = g.topEdge + 'px';
    dock.style.bottom = g.bottomEdge + 'px';
    dock.style.width = actualW + 'px';
  }

  function attachResizer(dock) {
    const handle = el('div', 'go-edit-dock-resizer');
    handle.title = '拖拽调整宽度';
    handle.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = dock.getBoundingClientRect().width;
      dock.classList.add('is-resizing');
      const onMove = mv => {
        const g = computeLeftGutterGeometry();
        const maxW = dock.classList.contains('is-overlay')
          ? Math.min(420, window.innerWidth - g.leftEdge - 24)
          : Math.min(440, Math.max(220, g.availableW));
        const nextW = Math.max(216, Math.min(maxW, Math.round(startW + (mv.clientX - startX))));
        editDockState.width = nextW;
        dock.style.width = nextW + 'px';
      };
      const onUp = () => {
        dock.classList.remove('is-resizing');
        writePref(DOCK_WIDTH_KEY, editDockState.width);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    dock.appendChild(handle);
  }

  function closeDiffViewer() {
    const existing = document.getElementById(VIEWER_ID);
    if (existing) existing.remove();
    editDockState.selectedPath = '';
    renderEditDock();
  }

  function buildHunkHeaderCell(hunkRow, hunkOpts = {}) {
    const td = document.createElement('td');
    td.colSpan = 4;
    if (!hunkOpts.canManageHunk || typeof hunkRow.hunkIndex !== 'number' || hunkRow.hunkIndex < 0) {
      td.textContent = hunkRow.label;
      return td;
    }
    const cell = el('div', 'go-diff-hunk-cell');
    cell.appendChild(el('span', '', hunkRow.label));
    const acts = el('div', 'go-diff-hunk-acts');
    if (typeof hunkOpts.onCommentHunk === 'function') {
      const cBtn = el('button', 'go-diff-hunk-btn', '评论此块');
      cBtn.type = 'button';
      cBtn.addEventListener('click', () => hunkOpts.onCommentHunk(hunkRow));
      acts.appendChild(cBtn);
    }
    if (typeof hunkOpts.onRevertHunk === 'function') {
      let armed = false;
      const rBtn = el('button', 'go-diff-hunk-btn is-danger', '撤回此块');
      rBtn.type = 'button';
      rBtn.addEventListener('click', async () => {
        if (!armed) {
          armed = true;
          rBtn.textContent = '确认撤回';
          setTimeout(() => {
            if (armed && rBtn.isConnected && !rBtn.disabled) {
              armed = false;
              rBtn.textContent = '撤回此块';
            }
          }, 3600);
          return;
        }
        rBtn.disabled = true;
        rBtn.textContent = '撤回中…';
        await hunkOpts.onRevertHunk(hunkRow.hunkIndex, hunkRow.hunkHash || '', rBtn);
      });
      acts.appendChild(rBtn);
    }
    cell.appendChild(acts);
    td.appendChild(cell);
    return td;
  }

  function renderDiffTable(fileObj, mode, hunkOpts = {}) {
    const wrap = el('div', 'go-diff-viewer-body');
    if (!fileObj) {
      wrap.appendChild(el('div', 'go-ide-empty', '未选择文件'));
      return wrap;
    }
    if (fileObj.binary) {
      wrap.appendChild(el('div', 'go-ide-empty', '这是非文本文件，无法显示逐行对比。'));
      return wrap;
    }
    const rows = parseDiffRows(fileObj.diff);
    if (!rows.length) {
      const msg = fileObj.truncated
        ? '文件体积较大，已跳过逐行对比。'
        : (fileObj.status === 'added' ? '新建的空文件。' : '当前没有可显示的文本改动。');
      wrap.appendChild(el('div', 'go-ide-empty', msg));
      return wrap;
    }

    const table = document.createElement('table');
    table.className = 'go-diff-table';
    const tbody = document.createElement('tbody');

    const pairs = pairSideBySide(rows);
    const unified = mode === 'unified';
    if (unified) {
      for (const pair of pairs) {
        if (pair.kind !== 'change' || !pair.left || !pair.right) continue;
        pair.left.pair = pair;
        pair.right.pair = pair;
      }
    }
    const lines = unified ? rows : pairs;
    const more = el('button', 'go-ide-mini-btn go-diff-more');
    more.type = 'button';
    const columns = el('colgroup');
    for (const cls of unified ? ['go-diff-num-col', 'go-diff-num-col', 'go-diff-mark-col', ''] : ['go-diff-num-col', '', 'go-diff-num-col', '']) {
      columns.append(el('col', cls));
    }
    table.append(columns, tbody);
    wrap.append(table, more);
    let cursor = 0;
    const appendPage = () => {
      const page = document.createDocumentFragment();
      const end = Math.min(cursor + 96, lines.length);
      for (; cursor < end; cursor++) {
        const row = lines[cursor];
        const tr = document.createElement('tr');
        page.append(tr);
        if (row.kind === 'hunk') {
          tr.className = 'go-diff-row-hunk';
          tr.append(buildHunkHeaderCell(row, hunkOpts));
          continue;
        }
        if (unified) {
          const added = row.kind === 'add';
          tr.className = added ? 'go-diff-row-add' : row.kind === 'del' ? 'go-diff-row-del' : '';
          const code = el('td', 'go-diff-code');
          const pair = row.pair;
          if (pair) pair.highlights ??= computeInlineDiff(pair.left.text, pair.right.text);
          fillCodeCell(code, row.text, added ? pair?.highlights.newSegs : pair?.highlights.oldSegs, added ? 'go-diff-hl-add' : 'go-diff-hl-del');
          tr.append(el('td', 'go-diff-ln', row.oldNo), el('td', 'go-diff-ln', row.newNo),
            el('td', 'go-diff-sign', added ? '+' : row.kind === 'del' ? '-' : ' '), code);
          continue;
        }
        const l = row.left;
        const r = row.right;
        const hl = row.kind === 'change' && l && r ? computeInlineDiff(l.text, r.text) : null;
        const lCls = l ? (l.kind === 'del' ? 'go-diff-row-del' : '') : 'go-diff-row-empty';
        const rCls = r ? (r.kind === 'add' ? 'go-diff-row-add' : '') : 'go-diff-row-empty';
        const left = el('td', 'go-diff-code ' + lCls);
        const right = el('td', 'go-diff-code ' + rCls);
        if (l) fillCodeCell(left, l.text, hl?.oldSegs, 'go-diff-hl-del');
        if (r) fillCodeCell(right, r.text, hl?.newSegs, 'go-diff-hl-add');
        tr.append(el('td', 'go-diff-ln ' + lCls, l?.oldNo), left, el('td', 'go-diff-ln go-diff-split-sep ' + rCls, r?.newNo), right);
      }
      tbody.append(page);
      if (cursor === lines.length) {
        more.remove();
        wrap.removeEventListener('scroll', onScroll);
        return;
      }
      more.textContent = '继续加载 · 还有 ' + (lines.length - cursor) + ' 行';
    };
    const onScroll = () => {
      if (wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 480) appendPage();
    };
    more.addEventListener('click', appendPage);
    wrap.addEventListener('scroll', onScroll, { passive: true });
    appendPage();
    if (fileObj.truncated) {
      wrap.appendChild(el('div', 'go-ide-empty', '文件改动较长，已省略后续对比内容。'));
    }
    return wrap;
  }

  function openDiffViewer(opts = {}) {
    const files = Array.isArray(opts.files) ? opts.files.slice() : [];
    const root = opts.projectRoot || getActiveProjectRoot();
    const versionId = opts.versionId || '';
    const versionLabel = opts.versionLabel || '';
    const resolvedVerIdx = Number.isInteger(opts.versionIndex) && opts.versionIndex >= 0
      ? opts.versionIndex
      : (versionId ? Math.max(0, editDockState.timeline.findIndex(it => it.checkpointId === versionId)) : -1);
    let activeIdx = Math.max(0, files.findIndex(f => f.path === opts.activePath));
    let showComment = false;
    let commentSeed = '';
    let confirmAction = '';
    let noticeMsg = '';
    let forceVersionId = '';
    let editMode = false;
    let editSaving = false;

    editDockState.closePreview?.();
    editDockState.previewSeq++;
    const pendingFiles = new Set();

    const backdrop = el('div', 'go-diff-viewer-backdrop');
    backdrop.id = VIEWER_ID;
    backdrop.dataset.goUi = '';
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop && !editSaving) closeViewer();
    });

    const modal = el('div', 'go-diff-viewer');
    modal.dataset.goUi = '';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    backdrop.appendChild(modal);

    const onKey = e => {
      if (e.isComposing || e.keyCode === 229 || editSaving) return;
      if (e.key === 'Escape') {
        if (editMode) {
          e.preventDefault();
          editMode = false;
          render();
          return;
        }
        e.preventDefault();
        closeViewer();
      }
    };
    const closeViewer = () => {
      document.removeEventListener('keydown', onKey);
      editDockState.closePreview = null;
      backdrop.remove();
      editDockState.selectedPath = '';
      renderEditDock();
    };
    editDockState.closePreview = closeViewer;
    document.addEventListener('keydown', onKey);

    const render = () => {
      modal.replaceChildren();
      const cur = files[activeIdx] || null;
      if (cur && !versionId) editDockState.selectedPath = cur.path;

      const head = el('div', 'go-diff-viewer-head');
      const titleGroup = el('div', 'go-diff-viewer-title-group');
      if (cur) {
        const st = statusMeta(cur.status);
        titleGroup.appendChild(el('span', 'go-edit-badge ' + st.cls, st.label));
        const pathEl = el('div', 'go-diff-viewer-path', cur.path);
        pathEl.title = cur.path;
        titleGroup.appendChild(pathEl);
        const stat = el('span', 'go-edit-file-stat');
        if (cur.added) stat.appendChild(el('span', 'is-add', `+${cur.added}`));
        if (cur.removed) stat.appendChild(el('span', 'is-del', `-${cur.removed}`));
        titleGroup.appendChild(stat);
      } else {
        titleGroup.appendChild(el('div', 'go-diff-viewer-path', versionLabel || '文件对比'));
      }

      const toolbar = el('div', 'go-diff-viewer-toolbar');

      if (!editMode) {
        const seg = el('div', 'go-diff-seg');
        const btnUni = el('button', 'go-diff-seg-btn' + (editDockState.diffMode === 'unified' ? ' is-active' : ''), '单列对比');
        const btnSplit = el('button', 'go-diff-seg-btn' + (editDockState.diffMode === 'split' ? ' is-active' : ''), '左右对比');
        btnUni.type = 'button';
        btnSplit.type = 'button';
        btnUni.addEventListener('click', () => { editDockState.diffMode = 'unified'; writePref(DIFF_MODE_KEY, 'unified'); render(); });
        btnSplit.addEventListener('click', () => { editDockState.diffMode = 'split'; writePref(DIFF_MODE_KEY, 'split'); render(); });
        seg.append(btnUni, btnSplit);
        toolbar.appendChild(seg);
      }

      const resolveFullPath = () => {
        if (!cur) return '';
        const isAbs = /^[a-zA-Z]:[\\/]|^\\\\|^\//.test(cur.path);
        return isAbs || !root ? cur.path : (root.replace(/[\\/]+$/, '') + '\\' + cur.path.replace(/\//g, '\\'));
      };

      if (cur && !editMode) {
        const openBtn = el('button', 'go-ide-mini-btn', '打开文件');
        openBtn.type = 'button';
        openBtn.addEventListener('click', async () => {
          const fullPath = resolveFullPath();
          const resp = await openLocalFile(fullPath, 'open');
          if (!resp?.ok) {
            const rev = await openLocalFile(fullPath, 'reveal');
            if (rev?.ok) {
              noticeMsg = '该文件类型不可直接双击运行，已在文件夹中为你定位。';
            } else {
              noticeMsg = String(resp?.error || rev?.error || '无法打开该文件');
            }
            render();
          }
        });

        const revealBtn = el('button', 'go-ide-mini-btn', '定位目录');
        revealBtn.type = 'button';
        revealBtn.addEventListener('click', async () => {
          const rev = await openLocalFile(resolveFullPath(), 'reveal');
          if (!rev?.ok) {
            noticeMsg = String(rev?.error || '无法打开所在目录');
            render();
          }
        });

        const noteBtn = el('button', 'go-ide-mini-btn', '写修改意见');
        noteBtn.type = 'button';
        noteBtn.addEventListener('click', () => {
          showComment = !showComment;
          render();
          if (showComment) modal.querySelector('.go-diff-comment-input')?.focus();
        });
        toolbar.append(openBtn, revealBtn, noteBtn);

        if (!cur.summaryOnly && !cur.binary && !cur.error && cur.status !== 'deleted' && !(opts.taskReview && versionId)) {
          const editBtn = el('button', 'go-ide-mini-btn', '编辑文件');
          editBtn.type = 'button';
          editBtn.addEventListener('click', () => {
            editMode = true;
            showComment = false;
            noticeMsg = '';
            render();
          });
          toolbar.appendChild(editBtn);
        }
      }

      if (opts.taskReview && versionId) {
        toolbar.append(taskButton('查看当前改动', () => {
          closeViewer();
          void viewTaskFile({}, cur.path, true);
        }));
      }
      if (!editMode && !opts.taskReview && versionId) {
        const isLatestVer = resolvedVerIdx === 0;
        const baseLabel = isLatestVer ? '撤销此步' : '回退到此步';
        const confirmLabel = isLatestVer
          ? '确认撤销此步'
          : (resolvedVerIdx > 0 ? `确认回退（移除后 ${resolvedVerIdx} 步）` : '确认回退到此步');
        const rbBtn = el('button', 'go-ide-mini-btn is-danger', confirmAction === 'version' ? confirmLabel : baseLabel);
        rbBtn.type = 'button';
        rbBtn.addEventListener('click', async () => {
          if (confirmAction !== 'version') {
            confirmAction = 'version';
            render();
            return;
          }
          rbBtn.disabled = true;
          rbBtn.textContent = '回退中…';
          const res = await executeLinearRollback({
            checkpointId: versionId,
            inclusive: isLatestVer,
            targetIndex: resolvedVerIdx,
            force: Boolean(forceVersionId === versionId),
            projectRoot: root
          });
          if (!modal.isConnected) return;
          if (res.drift && forceVersionId !== versionId) {
            forceVersionId = versionId;
            confirmAction = 'version';
            noticeMsg = '文件在后续曾被外部改动，再次点击确认将强制回退并清理后续记录。';
            render();
            return;
          }
          if (!res.ok) {
            noticeMsg = String(res.error || '回退失败');
            confirmAction = '';
            render();
            return;
          }
          closeViewer();
        });
        toolbar.appendChild(rbBtn);
      }
      if (!editMode && !opts.taskReview && !versionId && cur && !cur.summaryOnly && !cur.error) {
        const revLabel = cur.status === 'added'
          ? (confirmAction === 'file' ? '确认删除新建文件' : '撤销新建')
          : (confirmAction === 'file' ? '确认还原文件' : '还原这个文件');
        const revBtn = el('button', 'go-ide-mini-btn is-danger', revLabel);
        revBtn.type = 'button';
        revBtn.addEventListener('click', async () => {
          if (confirmAction !== 'file') {
            confirmAction = 'file';
            render();
            return;
          }
          revBtn.disabled = true;
          revBtn.textContent = '还原中…';
          const resp = await callLocalTool('office.code_context', {
            ...(root ? { project_root: root } : {}),
            mode: 'revert_file',
            path: cur.path
          });
          if (!modal.isConnected) return;
          const data = parseReceiptPayload(resp);
          if (data?.ok === false || resp?.ok === false) {
            noticeMsg = String(data?.error || resp?.error || '还原失败');
            confirmAction = '';
            render();
            return;
          }
          applyRollbackReceipt(data);
          closeViewer();
          await refreshEditHistory(true);
        });
        toolbar.appendChild(revBtn);
      }

      const closeBtn = el('button', 'go-ide-icon-btn', '×');
      closeBtn.type = 'button';
      closeBtn.title = '关闭';
      closeBtn.addEventListener('click', closeViewer);
      toolbar.appendChild(closeBtn);

      head.append(titleGroup, toolbar);
      modal.appendChild(head);

      if (files.length > 1 && !editMode) {
        const bar = el('div', 'go-diff-viewer-filebar');
        files.forEach((f, idx) => {
          const { name } = splitRelPath(f.path);
          const tab = el('button', 'go-diff-viewer-filetab' + (idx === activeIdx ? ' is-active' : ''));
          tab.type = 'button';
          tab.title = f.path;
          const st = statusMeta(f.status);
          tab.append(el('span', 'go-edit-badge ' + st.cls, st.label), el('span', '', name));
          tab.addEventListener('click', () => {
            activeIdx = idx;
            editMode = false;
            confirmAction = '';
            noticeMsg = '';
            render();
          });
          bar.appendChild(tab);
        });
        modal.appendChild(bar);
      }

      if (noticeMsg) {
        const toast = el('div', 'go-diff-toast');
        toast.appendChild(el('span', '', noticeMsg));
        modal.appendChild(toast);
      }

      if (showComment && cur) {
        const cbar = el('div', 'go-diff-comment-bar');
        const input = el('input', 'go-diff-comment-input');
        input.type = 'text';
        input.placeholder = `写下你对 ${cur.path} 的修改意见，按回车发到对话输入框…`;
        if (commentSeed) {
          input.value = commentSeed;
          commentSeed = '';
        }
        const sendNote = () => {
          const v = input.value.trim();
          if (!v) return;
          insertTextIntoComposer(`\n[关于 ${cur.path} 的修改意见] ${v}\n`);
          closeViewer();
        };
        input.addEventListener('keydown', e => {
          if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendNote(); }
        });
        const sendBtn = el('button', 'go-ide-mini-btn is-primary', '发到输入框');
        sendBtn.type = 'button';
        sendBtn.addEventListener('click', sendNote);
        cbar.append(input, sendBtn);
        modal.appendChild(cbar);
      }

      if (editMode && cur) {
        const editorWrap = el('div', 'go-diff-editor-wrap');
        const ebar = el('div', 'go-diff-editor-bar');
        const hintText = (versionId && resolvedVerIdx > 0)
          ? `基于此历史节点编辑：保存时将自动回退并移除后续 ${resolvedVerIdx} 步操作记录，再写入新内容`
          : '直接编辑文件内容，保存后自动记入操作记录';
        const hint = el('span', 'go-diff-editor-hint', '正在读取文件…');
        const ebtns = el('div', 'go-edit-version-btns');
        const cancel = taskButton('取消', () => { editMode = false; render(); });
        const saveLabel = versionId && resolvedVerIdx > 0 ? '保存并移除后 ' + resolvedVerIdx + ' 步' : '保存修改';
        const ta = el('textarea', 'go-diff-editor-area');
        ta.spellcheck = false;
        ta.disabled = true;
        const message = el('div', 'go-diff-toast');
        const fullPath = resolveFullPath();
        const project = root ? { project_root: root } : {};
        let baseline;
        let offset = 0;
        const readPage = async () => {
          more.disabled = true;
          const data = parseReceiptPayload(await (versionId
            ? callLocalTool('office.code_context', { ...project, mode: 'edit_diff', checkpoint_id: versionId, path: projectRelativePath(cur.path, root), include_content: true, include_diff: false })
            : callLocalTool('office.files', { ...project, action: 'read_text', path: fullPath, offset, limit: offset ? 524288 : 65536 })));
          if (!ta.isConnected) return;
          const file = versionId ? data.files?.[0] : data;
          const text = versionId ? file?.after_text : file.text;
          const sha = versionId ? file?.after_sha256 : file.sha256;
          if (typeof text !== 'string' || (!offset && !sha)) {
            setText(message, data.error || '无法读取完整的文件版本，请重新打开文件。');
            more.hidden = true;
            setText(hint, '无法载入编辑内容');
            return;
          }
          if (offset && baseline.etag !== file.etag) {
            setText(message, '读取期间文件已更新，请重新打开文件。');
            more.hidden = true;
            return;
          }
          if (!offset) baseline = { sha, etag: file.etag, crlf: false, endsCR: false };
          const splitBreak = baseline.endsCR && text.startsWith('\n');
          baseline.crlf ||= splitBreak || text.includes('\r\n');
          baseline.endsCR = text.endsWith('\r');
          const top = ta.scrollTop;
          ta.setRangeText(splitBreak ? text.slice(1) : text, ta.textLength, ta.textLength, 'preserve');
          ta.scrollTop = top;
          ta.disabled = false;
          offset = file.next_offset;
          more.hidden = offset == null;
          more.disabled = false;
          ta.readOnly = save.disabled = !more.hidden;
          setText(hint, more.hidden ? hintText : '已读取 ' + offset.toLocaleString() + ' 字符，加载完整文件后可编辑');
        };
        const more = taskButton('继续读取', readPage);
        more.hidden = true;
        const save = taskButton(saveLabel, async () => {
          const finish = error => {
            editSaving = ta.readOnly = cancel.disabled = closeBtn.disabled = save.disabled = false;
            setText(save, saveLabel);
            setText(message, error);
          };
          editSaving = ta.readOnly = cancel.disabled = closeBtn.disabled = save.disabled = true;
          setText(save, '保存中…');
          setText(message, '');
          if (versionId && resolvedVerIdx > 0) {
            const rollback = await executeLinearRollback({ checkpointId: versionId, inclusive: false, targetIndex: resolvedVerIdx, projectRoot: root });
            if (!ta.isConnected) return;
            if (!rollback.ok) return finish(rollback.drift ? '后续文件已改变，未回退或保存。' : rollback.error);
          }
          const result = parseReceiptPayload(await callLocalTool('office.files', {
            ...project, action: 'write_text', path: fullPath, overwrite: true, base_sha256: baseline.sha,
            content: baseline.crlf ? ta.value.replaceAll('\n', '\r\n') : ta.value
          }));
          if (!ta.isConnected) return;
          if (result.ok === false) return finish(result.error || '保存文件失败');
          editSaving = false;
          recordEditEvent({
            round: hudState.round, projectRoot: root, verb: '手动编辑', files: [cur.path],
            checkpointId: result.checkpoint_id, diagnosticsId: result.diagnostics_id
          });
          closeViewer();
          await refreshEditHistory(true);
        }, 'go-ide-mini-btn is-primary');
        save.disabled = true;
        ebtns.append(more, cancel, save);
        ebar.append(hint, ebtns);
        editorWrap.append(ebar, message, ta);
        modal.appendChild(editorWrap);
        void readPage();
        return;
      }

      if (cur?.summaryOnly) {
        modal.append(el('div', 'go-ide-empty', '正在读取文件对比…'));
        if (pendingFiles.has(cur)) return;
        pendingFiles.add(cur);
        const index = activeIdx;
        void readDiffFile(cur.path, root, versionId).then(data => {
          pendingFiles.delete(cur);
          if (!backdrop.isConnected || files[index] !== cur) return;
          files[index] = data.files?.[0] || { ...cur, summaryOnly: false, error: data.error || '当前没有可显示的改动。' };
          if (index === activeIdx) render();
        });
        return;
      }
      if (cur?.error) {
        modal.append(el('div', 'go-ide-empty', cur.error));
        return;
      }
      modal.appendChild(renderDiffTable(cur, editDockState.diffMode, {
        canManageHunk: Boolean(!versionId && cur && cur.status === 'modified'),
        onCommentHunk: hunkRow => {
          showComment = true;
          commentSeed = `[第 ${hunkRow.newNo || 1} 行附近] `;
          render();
          const inp = modal.querySelector('.go-diff-comment-input');
          if (inp) {
            inp.focus();
            inp.setSelectionRange(inp.value.length, inp.value.length);
          }
        },
        onRevertHunk: async (hunkIdx, hunkHash) => {
          const resp = await callLocalTool('office.code_context', {
            ...(root ? { project_root: root } : {}),
            mode: 'revert_hunk',
            path: cur.path,
            hunk_index: hunkIdx,
            ...(cur.current_sha256 ? { base_sha256: cur.current_sha256 } : {}),
            ...(hunkHash ? { hunk_hash: hunkHash } : {})
          });
          if (!modal.isConnected) return;
          const data = parseReceiptPayload(resp);
          if (data?.ok === false || resp?.ok === false) {
            noticeMsg = String(data?.error || resp?.error || '撤回代码块失败');
            render();
            return;
          }
          if (data?.checkpoint_id) {
            recordEditEvent({
              round: hudState.round,
              projectRoot: root,
              verb: '撤回代码块',
              files: [cur.path],
              checkpointId: data.checkpoint_id, diagnosticsId: data.diagnostics_id
            });
          }
          await refreshEditHistory(true);
          if (!modal.isConnected || cur !== files[activeIdx] || editMode) return;
          const updated = editDockState.files.find(f => f.path === cur.path);
          if (!updated) {
            if (editDockState.files.length === 0) {
              closeViewer();
              return;
            }
            files.splice(activeIdx, 1);
            activeIdx = Math.min(activeIdx, files.length - 1);
          } else {
            files[activeIdx] = updated;
          }
          noticeMsg = '已撤回该处代码块改动。';
          render();
        }
      }));
    };

    render();
    document.documentElement.appendChild(backdrop);
  }

  const stepDiffCache = new Map();

  async function readDiffFile(path, root, checkpointId = '') {
    const relative = projectRelativePath(path, root);
    const cached = stepDiffCache.get(checkpointId)?.files.find(f => projectRelativePath(f.path, root) === relative);
    if (cached) return { files: [cached] };
    const route = location.pathname;
    const data = parseReceiptPayload(await callLocalTool('office.code_context', {
      mode: 'edit_diff', ...(root ? { project_root: root } : {}),
      ...(checkpointId ? { checkpoint_id: checkpointId } : { paths: [path] }), path: relative, limit: 1
    }));
    if (!checkpointId || !data.files?.length || route !== location.pathname || root !== getActiveProjectRoot()) return data;
    const step = stepDiffCache.get(checkpointId) || { files: [], added: 0, removed: 0 };
    const file = data.files[0];
    if (!step.files.some(f => f.path === file.path)) {
      step.files.push(file);
      step.added += file.added;
      step.removed += file.removed;
      stepDiffCache.set(checkpointId, step);
      if (stepDiffCache.size > 12) stepDiffCache.delete(stepDiffCache.keys().next().value);
    }
    return data;
  }

  function collectScopeCheckpointIds() {
    const ids = new Set();
    for (const it of editDockState.timeline) {
      if (it?.checkpointId) ids.add(String(it.checkpointId));
    }
    for (const ver of editDockState.versions) {
      if (ver?.checkpoint_id) ids.add(String(ver.checkpoint_id));
    }
    return [...ids];
  }

  function applyRollbackReceipt(data = {}, opts = {}) {
    const undoneList = [
      ...(Array.isArray(data?.undone_checkpoint_ids) ? data.undone_checkpoint_ids : []),
      ...(Array.isArray(data?.pruned_checkpoint_ids) ? data.pruned_checkpoint_ids : [])
    ].filter(Boolean);
    const undoneSet = new Set(undoneList);
    for (const cid of undoneSet) {
      stepDiffCache.delete(cid);
      taskState.undone.add(cid);
    }
    taskState.report = null;
    for (const [id, report] of taskState.reports) {
      if (!undoneSet.has(report.checkpoint_id)) continue;
      clearTimeout(report.timer);
      taskState.reports.delete(id);
    }
    queueTaskPaint();

    if (opts.clearAll || data?.checkpoint_id === 'all') {
      editDockState.timeline = [];
    } else {
      let next = editDockState.timeline;
      if (Number.isInteger(opts.targetIndex) && opts.targetIndex >= 0) {
        const cutFrom = opts.inclusive ? opts.targetIndex + 1 : opts.targetIndex;
        next = next.slice(cutFrom);
      }
      if (undoneSet.size) {
        next = next.filter(it => !(it?.checkpointId && undoneSet.has(it.checkpointId)));
      }
      if (Number.isFinite(opts.cutoffMs)) {
        next = next.filter(it => Number(it?.ts || 0) < opts.cutoffMs);
      }
      editDockState.timeline = next;
    }
    saveSessionTimeline(editDockState.timeline);
    renderEditDock();
    updateHudView();
  }

  async function executeLinearRollback(opts = {}) {
    const root = opts.projectRoot ?? getActiveProjectRoot();
    const scopeIds = opts.single ? [opts.checkpointId] : !root ? collectScopeCheckpointIds() : [];
    const route = location.pathname;
    const resp = await callLocalTool('office.code_context', {
      ...(root ? { project_root: root, all_sessions: true } : { include_unscoped: !isDraftChatRoute(location.pathname) }),
      mode: 'undo',
      checkpoint_id: opts.checkpointId || 'latest',
      cascade: !opts.single,
      ...(typeof opts.inclusive === 'boolean' ? { inclusive: opts.inclusive } : {}),
      ...(Number.isFinite(opts.cutoffTs) ? { cutoff_ts: opts.cutoffTs } : {}),
      ...(scopeIds.length ? { scope_checkpoint_ids: scopeIds } : {}),
      force: Boolean(opts.force)
    });
    const data = parseReceiptPayload(resp);
    if (data?.phase === 'drift_detected' && !opts.force) {
      return { ok: false, drift: true, data };
    }
    if (data?.ok === false || resp?.ok === false) {
      return { ok: false, error: String(data?.error || resp?.error || '回退失败'), data };
    }
    if (route !== location.pathname || root !== getActiveProjectRoot()) return { ok: true, data };
    applyRollbackReceipt(data, {
      clearAll: opts.checkpointId === 'all',
      targetIndex: opts.targetIndex,
      inclusive: opts.inclusive,
      cutoffMs: Number.isFinite(opts.cutoffTs) ? opts.cutoffTs * 1000 : undefined
    });
    const count = Number(data?.undone_count || 0);
    if (count > 0) {
      editDockState.notice = opts.checkpointId === 'all'
        ? `已全部回退并移除 ${count} 步操作记录`
        : (opts.inclusive ? '已撤销并移除该步操作记录' : `已回退到此步（已移除后续 ${count} 步记录）`);
      setTimeout(() => {
        if (editDockState.notice) {
          editDockState.notice = '';
          renderEditDock();
        }
      }, 3600);
    }
    await refreshEditHistory(true);
    return { ok: true, data };
  }

  async function rollbackFromConversationRow(editedRowIdx) {
    if (!Number.isInteger(editedRowIdx) || editedRowIdx < 0) return { ok: true, skipped: true };
    const affected = editDockState.timeline.filter(it => Number.isInteger(it?.rowIndex) && it.rowIndex >= editedRowIdx);
    if (!affected.length) return { ok: true, skipped: true };
    const earliestMs = Math.min(...affected.map(it => Number(it.ts) || Date.now()));
    const cutoffSec = Math.max(0, (earliestMs / 1000) - 0.5);
    const res = await executeLinearRollback({
      checkpointId: 'latest',
      cutoffTs: cutoffSec,
      force: true
    });
    editDockState.timeline = editDockState.timeline.filter(it => !(Number.isInteger(it?.rowIndex) && it.rowIndex >= editedRowIdx));
    saveSessionTimeline(editDockState.timeline);
    renderEditDock();
    updateHudView();
    return res;
  }

  function reconcileTimelineWithCheckpoints(checkpoints, totalOnDisk = 0) {
    if (!Array.isArray(checkpoints)) return false;
    const diskMap = new Map();
    for (const cp of checkpoints) {
      if (cp?.checkpoint_id) diskMap.set(String(cp.checkpoint_id), cp);
    }
    const exhaustive = totalOnDisk <= checkpoints.length;
    const kept = [];
    const seenCp = new Set();
    let changed = false;

    for (const item of editDockState.timeline) {
      if (!item || typeof item !== 'object') continue;
      if (item.checkpointId) {
        const cid = String(item.checkpointId);
        if (seenCp.has(cid)) {
          changed = true;
          continue;
        }
        if (exhaustive && !diskMap.has(cid)) {
          changed = true;
          continue;
        }
        seenCp.add(cid);
        const ver = diskMap.get(cid);
        if (ver) {
          const verMs = Math.round(Number(ver.created_at || 0) * 1000);
          if (verMs > 0 && Math.abs(Number(item.ts || 0) - verMs) > 2000) {
            item.ts = verMs;
            changed = true;
          }
          if ((!item.files || !item.files.length) && Array.isArray(ver.files) && ver.files.length) {
            item.files = [...ver.files];
            changed = true;
          }
        }
      }
      kept.push(item);
    }

    for (const ver of checkpoints) {
      const cid = String(ver?.checkpoint_id || '');
      if (!cid || seenCp.has(cid)) continue;
      seenCp.add(cid);
      kept.push({
        id: 'cp_' + cid,
        ts: Math.round(Number(ver.created_at || 0) * 1000) || Date.now(),
        round: 0,
        verb: String(ver.verb || '修改文件'),
        files: Array.isArray(ver.files) ? [...ver.files] : [],
        checkpointId: cid, runId: ver.run_id || '',
        added: 0,
        removed: 0
      });
      changed = true;
    }

    const cpOrder = new Map(checkpoints.map((cp, idx) => [String(cp.checkpoint_id), idx]));
    kept.sort((a, b) => {
      const ai = a.checkpointId && cpOrder.has(a.checkpointId) ? cpOrder.get(a.checkpointId) : -1;
      const bi = b.checkpointId && cpOrder.has(b.checkpointId) ? cpOrder.get(b.checkpointId) : -1;
      if (ai >= 0 && bi >= 0 && ai !== bi) return ai - bi;
      return Number(b.ts || 0) - Number(a.ts || 0);
    });

    const next = kept.slice(0, 60);
    if (changed || next.length !== editDockState.timeline.length || next.some((it, i) => it !== editDockState.timeline[i])) {
      editDockState.timeline = next;
      saveSessionTimeline(editDockState.timeline);
      return true;
    }
    return false;
  }

  function openVersionPreview(versionRow, activePath = '', versionIndex = -1) {
    const id = versionRow.checkpoint_id;
    const paths = versionRow.files;
    openDiffViewer({
      files: paths.map(path => ({ path, summaryOnly: true })),
      activePath, versionId: id, versionIndex,
      versionLabel: versionRow.label || '历史改动 · ' + formatClockTime(versionRow.created_at)
    });
  }

  function renderEditDock() {
    const { dock } = ensureEditDockNodes();
    syncEditDockGeometry();
    if (dock.hidden) return;

    const root = getActiveProjectRoot();
    const sum = summarizeCounts(editDockState.files);
    const badgeTotal = editDockState.timeline.length || sum.count;

    const previousTop = dock.querySelector('.go-edit-dock-body')?.scrollTop || 0;
    const signature = JSON.stringify([root, editDockState.tab, editDockState.error, editDockState.notice,
      badgeTotal === 0 && editDockState.loading, editDockState.selectedPath, editDockState.source,
      editDockState.files.map(f => [f.path, f.status, f.added, f.removed]),
      editDockState.timeline.map(t => [t.id, t.verb, t.files, stepDiffCache.get(t.checkpointId)?.files.length]),
      editDockState.versions.map(v => v.checkpoint_id)]);
    if (dock.renderKey === signature) return;
    dock.renderKey = signature;
    dock.replaceChildren();

    // Header
    const head = el('div', 'go-edit-dock-head');
    const titleWrap = el('div', 'go-edit-dock-title-wrap');
    titleWrap.appendChild(el('span', 'go-edit-dock-title', '编辑记录'));
    if (badgeTotal > 0) {
      titleWrap.appendChild(el('span', 'go-edit-dock-count', String(badgeTotal)));
    }
    if (sum.added > 0 || sum.removed > 0) {
      const hs = el('span', 'go-edit-dock-head-stats');
      if (sum.added > 0) hs.appendChild(el('span', 'is-add', `+${sum.added}`));
      if (sum.removed > 0) hs.appendChild(el('span', 'is-del', `-${sum.removed}`));
      titleWrap.appendChild(hs);
    }

    const actions = el('div', 'go-edit-dock-actions');
    const refBtn = el('button', 'go-ide-icon-btn', '↻');
    refBtn.type = 'button';
    refBtn.title = '刷新改动';
    refBtn.addEventListener('click', () => refreshEditHistory(true));

    const foldBtn = el('button', 'go-ide-icon-btn', '«');
    foldBtn.type = 'button';
    foldBtn.title = '收起面板';
    foldBtn.addEventListener('click', () => {
      editDockState.collapsed = true;
      editDockState.manualOverlay = false;
      writePref(DOCK_COLLAPSED_KEY, '1');
      syncEditDockGeometry();
    });
    actions.append(refBtn, foldBtn);
    head.append(titleWrap, actions);
    dock.appendChild(head);

    // 3 Tabs (操作记录 placed cleanly alongside 改动文件 and 历史版本, remembering selection)
    const tabs = el('div', 'go-edit-dock-tabs');
    const tabDefs = [
      { id: 'timeline', label: editDockState.timeline.length ? `操作记录 (${editDockState.timeline.length})` : '操作记录' },
      { id: 'files', label: sum.count ? `改动文件 (${sum.count})` : '改动文件' },
      { id: 'versions', label: editDockState.versions.length ? `历史版本 (${editDockState.versions.length})` : '历史版本' }
    ];
    for (const td of tabDefs) {
      const b = el('button', 'go-edit-dock-tab' + (editDockState.tab === td.id ? ' is-active' : ''), td.label);
      b.type = 'button';
      b.addEventListener('click', () => {
        editDockState.tab = td.id;
        writePref(DOCK_TAB_KEY, td.id);
        renderEditDock();
        if (td.id === 'versions' && !editDockState.versions.length) refreshEditHistory(true);
      });
      tabs.appendChild(b);
    }
    dock.appendChild(tabs);

    // Subtle workspace bar
    if (root || editDockState.source === 'local' || editDockState.timeline.length) {
      const sub = el('div', 'go-edit-dock-subbar');
      const folderName = root ? (root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || root) : '本机文件变动';
      const pathSpan = el('span', 'go-edit-dock-subbar-path', folderName);
      pathSpan.title = root || '当前会话修改的本机文件';
      const modeLbl = editDockState.source === 'git' ? '实时对比' : '线性快照回退';
      sub.append(pathSpan, el('span', '', modeLbl));
      dock.appendChild(sub);
    }

    if (editDockState.notice) {
      dock.appendChild(el('div', 'go-edit-dock-notice', editDockState.notice));
    }

    // Body
    const body = el('div', 'go-edit-dock-body');

    if (editDockState.tab === 'files') {
      if (editDockState.loading && !editDockState.files.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', '正在读取改动…'));
      } else if (editDockState.error && !editDockState.files.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', editDockState.error));
      } else if (!editDockState.files.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', root ? '当前工作区还没有未提交的文件改动。' : '当前还没有与初始状态不同的文件改动。'));
      } else {
        for (const f of editDockState.files) {
          const row = el('button', 'go-edit-file-row' + (editDockState.selectedPath === f.path ? ' is-selected' : ''));
          row.type = 'button';
          row.title = f.path;
          const st = statusMeta(f.status);
          const badge = el('span', 'go-edit-badge ' + st.cls, st.label);
          badge.title = st.title;
          const { name, dir } = splitRelPath(f.path);
          const info = el('div', 'go-edit-file-info');
          info.appendChild(el('div', 'go-edit-file-name', name));
          if (dir) info.appendChild(el('div', 'go-edit-file-dir', dir));
          const stat = el('div', 'go-edit-file-stat');
          if (f.added) stat.appendChild(el('span', 'is-add', `+${f.added}`));
          if (f.removed) stat.appendChild(el('span', 'is-del', `-${f.removed}`));
          row.append(badge, info, stat);
          row.addEventListener('click', () => {
            openDiffViewer({ projectRoot: root, files: editDockState.files, activePath: f.path });
          });
          body.appendChild(row);
        }
      }
    } else if (editDockState.tab === 'timeline') {
      if (editDockState.loading && !editDockState.timeline.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', '正在同步操作记录…'));
      } else if (!editDockState.timeline.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', '本次对话还没有文件操作记录。\n每次修改、写入或新建文件都会按顺序记在这里，支持随时回退。'));
      } else {
        const findMatchedFile = rawPath => {
          const norm = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
          return editDockState.files.find(f => {
            const fp = String(f.path || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
            return fp === norm || norm.endsWith('/' + fp) || fp.endsWith('/' + norm);
          });
        };
        const totalSteps = editDockState.timeline.length;
        editDockState.timeline.forEach((item, idx) => {
          const stepNo = totalSteps - idx;
          const isLatest = idx === 0;
          const card = el('div', 'go-edit-timeline-item' + (isLatest ? ' is-current-step' : ''));
          const th = el('div', 'go-edit-timeline-head');
          const cachedStep = item.checkpointId ? stepDiffCache.get(item.checkpointId) : null;
          const sumAdd = cachedStep ? cachedStep.added : Number(item.added || 0);
          const sumDel = cachedStep ? cachedStep.removed : Number(item.removed || 0);
          const leftHead = el('span', 'go-edit-dock-title-wrap');
          leftHead.appendChild(el('span', 'go-edit-step-index', `#${stepNo}`));
          leftHead.appendChild(el('span', 'go-edit-timeline-verb', item.verb || '修改文件'));
          if (isLatest) {
            leftHead.appendChild(el('span', 'go-edit-step-current', '当前'));
          }
          if (sumAdd > 0 || sumDel > 0) {
            const hs = el('span', 'go-edit-dock-head-stats');
            if (sumAdd > 0) hs.appendChild(el('span', 'is-add', `+${sumAdd}`));
            if (sumDel > 0) hs.appendChild(el('span', 'is-del', `-${sumDel}`));
            leftHead.appendChild(hs);
          }
          th.append(
            leftHead,
            el('span', 'go-edit-timeline-meta', [item.round ? `第 ${item.round} 轮` : '', formatClockTime(item.ts)].filter(Boolean).join(' · '))
          );
          card.appendChild(th);

          const fwrap = el('div', 'go-edit-timeline-files');
          for (const rawPath of (item.files || [])) {
            const { name } = splitRelPath(rawPath);
            const perFile = item.fileStats?.[rawPath]
              || cachedStep?.files?.find(f => f.path.replace(/\\/g, '/').toLowerCase().endsWith(String(rawPath).replace(/\\/g, '/').toLowerCase()));
            const chipLabel = perFile && (perFile.added || perFile.removed)
              ? `${name || rawPath} (${perFile.added ? '+' + perFile.added : ''}${perFile.added && perFile.removed ? ' ' : ''}${perFile.removed ? '-' + perFile.removed : ''})`
              : (name || rawPath);
            const chip = el('button', 'go-edit-file-chip', chipLabel);
            chip.type = 'button';
            chip.title = `${rawPath}（点击查看这一步改动对比或直接编辑）`;
            chip.addEventListener('click', async () => {
              if (item.checkpointId) {
                const lbl = [`#${stepNo}`, item.round ? `第 ${item.round} 轮` : '', item.verb || '修改'].filter(Boolean).join(' · ');
                openVersionPreview({ checkpoint_id: item.checkpointId, files: item.files, label: lbl }, rawPath, idx);
                return;
              }
              let m = findMatchedFile(rawPath);
              if (m) {
                openDiffViewer({ projectRoot: root, files: editDockState.files, activePath: m.path });
                return;
              }
              await refreshEditHistory(true);
              m = findMatchedFile(rawPath);
              if (m) {
                openDiffViewer({ projectRoot: root, files: editDockState.files, activePath: m.path });
              }
            });
            fwrap.appendChild(chip);
          }
          if (fwrap.childNodes.length) card.appendChild(fwrap);

          if (item.checkpointId) {
            const btns = el('div', 'go-edit-version-btns');
            const viewBtn = el('button', 'go-ide-mini-btn', '查看对比');
            viewBtn.type = 'button';
            viewBtn.addEventListener('click', () => {
              const lbl = [`#${stepNo}`, item.round ? `第 ${item.round} 轮` : '', item.verb || '修改'].filter(Boolean).join(' · ');
              openVersionPreview({ checkpoint_id: item.checkpointId, files: item.files, label: lbl }, item.files[0], idx);
            });

            const baseRbText = isLatest ? '撤销此步' : '回退到此步';
            const rbBtn = el('button', 'go-ide-mini-btn is-danger', baseRbText);
            rbBtn.type = 'button';
            rbBtn.title = isLatest
              ? '撤销最新这一步操作，并从操作记录中移除'
              : `回退到 #${stepNo} 完成后的状态，自动撤销并移除后面 ${idx} 步记录`;
            let armed = false;
            let forceFlag = false;
            rbBtn.addEventListener('click', async () => {
              if (!armed) {
                armed = true;
                rbBtn.textContent = isLatest ? '确认撤销此步' : `确认回退（移除后 ${idx} 步）`;
                return;
              }
              rbBtn.disabled = true;
              rbBtn.textContent = '回退中…';
              const res = await executeLinearRollback({
                checkpointId: item.checkpointId,
                inclusive: isLatest,
                targetIndex: idx,
                force: forceFlag,
                projectRoot: root
              });
              if (res.drift && !forceFlag) {
                forceFlag = true;
                rbBtn.disabled = false;
                rbBtn.textContent = '强行覆盖回退';
                return;
              }
              if (!res.ok) {
                rbBtn.disabled = false;
                armed = false;
                rbBtn.textContent = baseRbText;
                editDockState.notice = res.error || '回退失败';
                renderEditDock();
              }
            });
            btns.append(viewBtn, rbBtn);
            card.appendChild(btns);
          }

          body.appendChild(card);
        });

        const hasAnyCheckpoint = editDockState.timeline.some(it => Boolean(it.checkpointId));
        if (hasAnyCheckpoint) {
          const baseCard = el('div', 'go-edit-timeline-item is-baseline-step');
          const bh = el('div', 'go-edit-timeline-head');
          const bLeft = el('span', 'go-edit-dock-title-wrap');
          bLeft.appendChild(el('span', 'go-edit-step-index', '#0'));
          bLeft.appendChild(el('span', 'go-edit-timeline-verb', '初始状态（全部修改前）'));
          bh.appendChild(bLeft);
          const allBtn = el('button', 'go-ide-mini-btn is-danger', '全部回退');
          allBtn.type = 'button';
          allBtn.title = '撤销全部操作并清空操作记录，恢复到修改前状态';
          let allArmed = false;
          let allForce = false;
          allBtn.addEventListener('click', async () => {
            if (!allArmed) {
              allArmed = true;
              allBtn.textContent = `确认全部回退 (${totalSteps})`;
              return;
            }
            allBtn.disabled = true;
            allBtn.textContent = '回退中…';
            const res = await executeLinearRollback({
              checkpointId: 'all',
              inclusive: true,
              force: allForce,
              projectRoot: root
            });
            if (res.drift && !allForce) {
              allForce = true;
              allBtn.disabled = false;
              allBtn.textContent = '强行全部回退';
            }
          });
          bh.appendChild(allBtn);
          baseCard.appendChild(bh);
          body.appendChild(baseCard);
        }
      }
    } else {
      if (editDockState.loading && !editDockState.versions.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', '正在读取历史版本…'));
      } else if (!editDockState.versions.length) {
        body.appendChild(el('div', 'go-edit-dock-empty', '当前还没有保存的历史版本。'));
      } else {
        const totalVers = editDockState.versions.length;
        editDockState.versions.forEach((ver, verIdx) => {
          const isLatestVer = verIdx === 0;
          const stepNo = totalVers - verIdx;
          const card = el('div', 'go-edit-version-item' + (isLatestVer ? ' is-current-step' : ''));
          const vh = el('div', 'go-edit-version-head');
          const fileList = Array.isArray(ver.files) ? ver.files : [];
          const first = fileList[0] ? splitRelPath(fileList[0]).name : '文件快照';
          const titleText = fileList.length > 1 ? `${first} 等 ${fileList.length} 个文件` : first;
          const leftWrap = el('span', 'go-edit-dock-title-wrap');
          leftWrap.appendChild(el('span', 'go-edit-step-index', `#${stepNo}`));
          leftWrap.appendChild(el('span', 'go-edit-timeline-verb', titleText));
          if (isLatestVer) leftWrap.appendChild(el('span', 'go-edit-step-current', '当前'));
          vh.append(
            leftWrap,
            el('span', 'go-edit-timeline-meta', formatClockTime(ver.created_at))
          );
          card.appendChild(vh);
          const btns = el('div', 'go-edit-version-btns');
          const viewBtn = el('button', 'go-ide-mini-btn', '查看对比');
          viewBtn.type = 'button';
          viewBtn.addEventListener('click', () => openVersionPreview(ver, '', verIdx));
          const baseRbLabel = isLatestVer ? '撤销此步' : '回退到此版本';
          const rbBtn = el('button', 'go-ide-mini-btn is-danger', baseRbLabel);
          rbBtn.type = 'button';
          let armed = false;
          let forceFlag = false;
          rbBtn.addEventListener('click', async () => {
            if (!armed) {
              armed = true;
              rbBtn.textContent = isLatestVer ? '确认撤销此步' : `确认回退（移除后 ${verIdx} 步）`;
              return;
            }
            rbBtn.disabled = true;
            rbBtn.textContent = '回退中…';
            const res = await executeLinearRollback({
              checkpointId: ver.checkpoint_id,
              inclusive: isLatestVer,
              targetIndex: verIdx,
              force: forceFlag,
              projectRoot: root
            });
            if (res.drift && !forceFlag) {
              forceFlag = true;
              rbBtn.disabled = false;
              rbBtn.textContent = '强行覆盖回退';
              return;
            }
            if (!res.ok) {
              rbBtn.disabled = false;
              armed = false;
              rbBtn.textContent = baseRbLabel;
            }
          });
          btns.append(viewBtn, rbBtn);
          card.appendChild(btns);
          body.appendChild(card);
        });
      }
    }

    dock.appendChild(body);
    body.scrollTop = previousTop;
    attachResizer(dock);
  }

  async function refreshEditHistory(force = false) {
    if (editDockState.loading && !force) return;
    clearTimeout(editDockState.refreshTimer);
    const root = getActiveProjectRoot();
    const route = location.pathname;
    const seq = ++editDockState.refreshSeq;
    const stale = () => seq !== editDockState.refreshSeq || route !== location.pathname || root !== getActiveProjectRoot();
    editDockState.projectRoot = root;
    editDockState.loading = true;
    editDockState.error = '';
    if (!editDockState.files.length && !editDockState.timeline.length) renderEditDock();
    const versions = parseReceiptPayload(await callLocalTool('office.code_context', {
      ...(root ? { project_root: root, all_sessions: true } : { include_unscoped: !isDraftChatRoute(route) }),
      mode: 'checkpoints', limit: 60
    }));
    if (stale()) return;
    if (Array.isArray(versions.checkpoints)) {
      editDockState.versions = versions.checkpoints;
      reconcileTimelineWithCheckpoints(versions.checkpoints, versions.total ?? versions.checkpoints.length);
    }
    const paths = [...new Set(editDockState.timeline.flatMap(item => item.files))].slice(0, 32);
    const data = root || paths.length ? parseReceiptPayload(await callLocalTool('office.code_context', {
      ...(root ? { project_root: root } : {}), ...(paths.length ? { paths } : {}),
      mode: 'edit_diff', include_diff: false, limit: 60
    })) : { files: [] };
    if (stale()) return;
    editDockState.loading = false;
    editDockState.error = data.error || versions.error || '';
    if (Array.isArray(data.files)) {
      editDockState.source = data.source || '';
      editDockState.files = data.files.map(file => ({ ...file, summaryOnly: true }));
      hudState.modifiedFiles = new Set(data.files.map(file => file.path));
    }
    renderEditDock();
    queueTaskPaint();
  }

  function scheduleEditRefresh(delayMs = 350) {
    if (editDockState.refreshTimer) clearTimeout(editDockState.refreshTimer);
    editDockState.refreshTimer = setTimeout(() => {
      editDockState.refreshTimer = null;
      refreshEditHistory(true);
    }, delayMs);
  }

  function recordEditEvent(evt = {}) {
    if (location.pathname !== editDockState.lastRoute) syncWorkspaceAndDock();
    const files = (Array.isArray(evt.files) ? evt.files : [evt.path]).map(path => String(path || '').trim()).filter(Boolean);
    const checkpointId = String(evt.checkpointId || '').trim();
    if (!files.length && !checkpointId) return;
    if (evt.runId && taskState.runId && taskState.runId !== evt.runId) return;
    if (!taskState.runId) taskState.runId = evt.runId || 'local';
    pendingDiagnostics(evt.diagnosticsId, checkpointId);
    const existing = checkpointId && editDockState.timeline.find(item => item.checkpointId === checkpointId);
    const entry = {
      id: existing?.id || crypto.randomUUID(), ts: existing?.ts || Date.now(), runId: taskState.runId, fromChat: true,
      round: evt.round || hudState.round, rowIndex: evt.rowIndex ?? Math.max(0, document.querySelectorAll('.conversation-container').length - 1),
      verb: evt.verb || '修改文件', files: [...new Set([...(existing?.files || []), ...files])], checkpointId,
      added: evt.added || existing?.added || 0, removed: evt.removed || existing?.removed || 0, reviewed: existing?.reviewed || false
    };
    editDockState.timeline = [entry, ...editDockState.timeline.filter(item => item !== existing)].slice(0, 60);
    editDockState.refreshSeq++;
    editDockState.loading = false;
    saveSessionTimeline(editDockState.timeline);
    for (const path of files) hudState.modifiedFiles.add(path);
    if (evt.projectRoot) hudState.projectRoot = evt.projectRoot;
    queueTaskPaint();
    scheduleEditRefresh();
  }

  async function openDiffDrawer(opts = {}) {
    editDockState.collapsed = false;
    writePref(DOCK_COLLAPSED_KEY, '0');
    const g = computeLeftGutterGeometry();
    if (g.sidebarExpanded || g.availableW < 216) editDockState.manualOverlay = true;
    if (opts.tab === 'checkpoints' || opts.tab === 'versions') editDockState.tab = 'versions';
    else if (opts.tab === 'timeline') editDockState.tab = 'timeline';
    else if (opts.tab === 'files') editDockState.tab = 'files';
    writePref(DOCK_TAB_KEY, editDockState.tab);
    renderEditDock();
    await refreshEditHistory(true);
    if (opts.openFile && editDockState.files.length) {
      openDiffViewer({ projectRoot: opts.projectRoot || getActiveProjectRoot(), files: editDockState.files, activePath: opts.openFile });
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Compact Status HUD, Inline Checklist, PTY Terminal Drawer, Slash `/` & `@` Context Menu
  // ---------------------------------------------------------------------------
  const PTY_DRAWER_ID = 'go-pty-drawer';

  const ideModeState = {
    activeMode: '', // '' | 'plan' | 'goal'
    activePlan: null
  };

  const ptyState = {
    sessions: [], // [{ session_id, cwd, running, alive }]
    open: false,
    selectedId: '',
    logOffset: null,
    logSessionId: '',
    visibleChars: 0,
    unseen: '',
    drafts: new Map(),
    request: null,
    refreshList: false,
    pollTimer: null,
    dom: null
  };

  const taskPhases = {
    responses: '分析中', inserting: '整理结果', submitting: '发送中', waiting_external: '等待结果',
    cooldown: '等待继续', precompact_pause: '准备接续', interrupting: '正在暂停', paused_user: '已暂停',
    completed: '已完成', answered: '已完成', waiting_user: '等待确认', partial: '部分完成',
    failed: '执行失败', stopped: '已停止', cancelled: '已取消'
  };
  const taskState = {
    runId: '', phase: '', title: '', detail: '', notice: '', round: 0, open: false, frame: 0,
    steps: new Map(), commands: new Map(), reports: new Map(), earlyReports: new Map(), undone: new Set(),
    dom: null, report: null, controlLabel: '', onControl: null
  };

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function taskButton(caption, action, cls = 'go-ide-mini-btn') {
    const button = el('button', cls, caption);
    button.type = 'button';
    button.addEventListener('click', event => {
      if (event.isTrusted && button.isConnected) action(event);
    });
    return button;
  }

  function queueTaskPaint() {
    if (taskState.frame) return;
    taskState.frame = requestAnimationFrame(() => {
      taskState.frame = 0;
      updateHudView();
      if (taskState.open) paintTaskDrawer();
    });
  }

  function resetTask() {
    taskState.steps.clear();
    taskState.commands.clear();
    editDockState.previewSeq++;
    for (const report of taskState.reports.values()) clearTimeout(report.timer);
    taskState.reports.clear();
    taskState.report = null;
    taskState.earlyReports.clear();
    taskState.undone.clear();
    Object.assign(taskState, { runId: '', title: '', phase: '', detail: '', notice: '', round: 0, controlLabel: '', onControl: null });
    ideModeState.activePlan = null;
    renderLivePlan();
    if (taskState.dom) {
      taskState.dom.control.hidden = true;
      taskState.dom.scroll.scrollTop = 0;
      taskState.dom.feedback.textContent = '';
    }
  }

  function updateTask(next) {
    const ws = globalThis.GeminiOfficeWorkspace;
    if (ws?.loaded && (next.projectId || '') !== ws.projectId()) return;
    if (location.pathname !== editDockState.lastRoute || (ws?.loaded && ws.projectId() !== editDockState.projectId)) syncWorkspaceAndDock();
    const changed = taskState.runId !== next.runId;
    if (changed) {
      resetTask();
      taskState.runId = next.runId;
      if (next.sessions) updatePtySessions(next.sessions);
    }
    const newTitle = !taskState.title && next.title;
    if (newTitle) taskState.title = String(next.title).trim().slice(0, 120);
    if ('plan' in next) {
      const plan = next.plan?.steps?.length ? next.plan : null;
      if (plan !== (ideModeState.activePlan?.source || null)) updatePlan(plan);
    }
    if (taskState.onControl && !next.onControl && taskState.dom) taskState.dom.control.hidden = true;
    taskState.onControl = next.onControl;
    if (!changed && !newTitle && taskState.phase === next.phase && taskState.round === next.round && taskState.notice === next.notice &&
        taskState.detail === next.detail && taskState.controlLabel === next.controlLabel) return;
    Object.assign(taskState, { phase: next.phase, round: next.round, notice: next.notice, detail: next.detail, controlLabel: next.controlLabel });
    queueTaskPaint();
  }

  function recordTaskStep(runId, step) {
    if (taskState.runId !== runId) return;
    const key = step.round + '/' + step.id;
    const prev = taskState.steps.get(key);
    if (prev?.status === step.status && prev.ms === step.ms && prev.detail === step.detail && prev.verb === step.verb) return;
    taskState.steps.set(key, { ...step, key });
    if (taskState.steps.size > 60) taskState.steps.delete(taskState.steps.keys().next().value);
    queueTaskPaint();
  }

  function pendingDiagnostics(id, checkpointId) {
    if (!id || taskState.reports.has(id)) return;
    const early = taskState.earlyReports.get(id);
    taskState.earlyReports.delete(id);
    const report = early || { pending: true, checkpoint_id: checkpointId };
    if (!early) report.timer = setTimeout(() => {
      report.pending = false;
      report.missed = true;
      taskState.report = null;
      queueTaskPaint();
    }, 12000);
    taskState.reports.set(id, report);
    taskState.report = null;
    queueTaskPaint();
  }

  function recordTaskReceipt(runId, call, input, data, ok, text) {
    if (taskState.runId !== runId) return;
    pendingDiagnostics(data?.diagnostics_id, data?.checkpoint_id);
    const failed = !ok || data?.ok === false || (Number.isInteger(data?.exit_code) && data.exit_code !== 0) ||
      ['failed', 'timed_out', 'cancelled'].includes(data?.phase);
    if (!failed && !['office.exec', 'office.exec_pty', 'office.write_stdin', 'office.code_exec', 'office.code_check', 'office.python_script'].includes(call.name)) return;
    const key = taskState.round + '/' + call.id;
    const label = String(input.command || input.cmd || input.check || taskState.steps.get(key)?.verb || call.name).slice(0, 160);
    const output = [data?.error, data?.summary, data?.output || data?.stdout, data?.stderr, data?.failing_tests?.join?.('、')]
      .filter(Boolean).join('\n') || (typeof text === 'string' ? text : '');
    taskState.commands.set(key, { key, label, output: output.slice(-4096), failed, exit: data?.exit_code, running: data?.running });
    if (taskState.commands.size > 12) taskState.commands.delete(taskState.commands.keys().next().value);
    queueTaskPaint();
  }

  function receiveDiagnostics(event) {
    if (taskState.undone.has(event.checkpoint_id)) return;
    if (event.run_id ? event.run_id !== taskState.runId : event.chat_route !== location.pathname) return;
    const id = event.diagnostics_id;
    if (!event.run_id && !taskState.reports.has(id)) {
      taskState.earlyReports.set(id, event);
      if (taskState.earlyReports.size > 12) taskState.earlyReports.delete(taskState.earlyReports.keys().next().value);
      return;
    }
    clearTimeout(taskState.reports.get(id)?.timer);
    taskState.reports.set(id, event);
    taskState.report = null;
    if (taskState.reports.size > 60) {
      const first = taskState.reports.keys().next().value;
      clearTimeout(taskState.reports.get(first).timer);
      taskState.reports.delete(first);
    }
    queueTaskPaint();
  }

  function taskReport() {
    if (taskState.report) return taskState.report;
    const files = new Map();
    let pending = 0;
    let missed = 0;
    for (const report of taskState.reports.values()) {
      if (report.pending) { pending++; continue; }
      if (report.missed) { missed++; continue; }
      for (const path of report.paths) {
        const key = path.replaceAll('\\', '/').toLowerCase();
        if (files.get(key)?.started_at > report.started_at) continue;
        files.set(key, report);
      }
    }
    const items = [];
    let checked = 0;
    for (const [path, report] of files) {
      if (report.error) {
        items.push({ file: path, severity: 'error', message: report.error, checker: '诊断未完成' });
        continue;
      }
      if (!report.result) continue;
      if (report.result.checked_paths.some(file => file.replaceAll('\\', '/').toLowerCase() === path)) checked++;
      for (const item of report.result.items) {
        if (item.file.replaceAll('\\', '/').toLowerCase() === path) items.push(item);
      }
    }
    taskState.report = { items, pending, missed, checked, total: files.size };
    return taskState.report;
  }

  function taskStatus(report) {
    const phase = taskState.phase;
    if (!taskState.runId && !ideModeState.activePlan) return '暂无任务';
    if (taskState.notice && !['completed', 'answered', 'stopped', 'paused_user', 'failed'].includes(phase)) return taskState.notice;
    const active = [...taskState.steps.values()].findLast(step => step.status === 'running' || step.status === 'waiting');
    if (phase === 'responses' && active) {
      if (active.status === 'waiting') return '等待确认';
      if (/写入|修改|补丁|创建|编辑/.test(active.verb)) return '修改中';
      if (/检查|测试|验证/.test(active.verb)) return '检查中';
      return '执行中';
    }
    if (report.pending && ['', 'answered', 'completed'].includes(phase)) return '检查中';
    return taskPhases[phase] || '待审阅';
  }

  const openDrawers = new Set();
  let workspaceToolbar;
  function bindFloatingDrawer(drawer, head, close) {
    const workspace = drawer.closest('.go-workspace');
    if (workspace) workspaceToolbar = workspace;
    const panel = { drawer, close, position: null };
    let drag = null;
    head.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary || event.target.closest('button,select,input,textarea,a')) return;
      const rect = drawer.getBoundingClientRect();
      drag = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
      head.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    head.addEventListener('pointermove', event => {
      if (event.pointerId !== drag?.id) return;
      panel.position = { x: event.clientX - drag.x, y: event.clientY - drag.y };
      scheduleLayout();
    });
    head.addEventListener('lostpointercapture', event => {
      if (event.pointerId === drag?.id) drag = null;
    });
    return open => {
      open ? openDrawers.add(panel) : openDrawers.delete(panel);
      scheduleLayout();
    };
  }

  function layoutDrawers() {
    const panels = [...openDrawers].map(({ drawer, close, position }) => {
      const { width, height } = drawer.getBoundingClientRect();
      const x = Math.max(12, Math.min(position?.x ?? innerWidth - width - 18, innerWidth - width - 12));
      return { drawer, close, position, width, height, x };
    });
    if (panels.length === 2 && innerWidth < panels[0].width + panels[1].width + 36) panels.shift().close();
    if (panels.length === 2) {
      const [swarm, task] = panels[0].drawer === taskState.dom.drawer ? panels.reverse() : panels;
      task.x = Math.max(task.x, swarm.width + 24);
      swarm.x = Math.min(swarm.x, task.x - swarm.width - 12);
    }
    const toolbar = workspaceToolbar?.getBoundingClientRect();
    for (const { drawer, position, x, width, height } of panels) {
      const top = toolbar && x + width > toolbar.left - 6 ? toolbar.bottom + 6 : 12;
      drawer.style.right = 'auto';
      drawer.style.left = x + 'px';
      drawer.style.setProperty('--go-drawer-top', top + 'px');
      if (!position) continue;
      drawer.style.bottom = 'auto';
      drawer.style.top = Math.max(top, Math.min(position.y, innerHeight - height - 68)) + 'px';
    }
  }

  function closeDrawers() {
    if (taskState.open) setTaskOpen(false);
    if (ptyState.open) closeTerminalDrawer();
  }

  function setTaskOpen(open) {
    if (!open && taskState.open) {
      editDockState.previewSeq++;
      setText(taskState.dom.feedback, '');
    }
    taskState.open = open;
    if (open) {
      closeTerminalDrawer();
      if (!taskState.dom) taskState.dom = buildTaskDrawer();
      paintTaskDrawer();
    }
    if (taskState.dom) {
      taskState.dom.drawer.hidden = !open;
      taskState.dom.setVisible(open);
    }
    document.querySelector('#go-ide-hud-bar .go-task-trigger')?.setAttribute('aria-expanded', String(open));
  }

  function buildTaskDrawer() {
    const drawer = el('aside', 'go-task-drawer');
    drawer.id = 'go-task-drawer';
    drawer.dataset.goUi = '';
    drawer.setAttribute('aria-label', '当前任务');
    const head = el('header', 'go-task-head');
    const status = el('span', 'go-task-status');
    status.setAttribute('role', 'status');
    const control = taskButton('', event => taskState.onControl(event), 'go-ide-btn-tonal');
    const close = taskButton('×', () => setTaskOpen(false), 'go-ide-icon-btn');
    close.setAttribute('aria-label', '收起当前任务');
    head.append(el('strong', '', '当前任务'), status, control, close);
    const scroll = el('div', 'go-task-scroll');
    const title = el('div', 'go-task-title');
    const detail = el('p', 'go-task-detail');
    const feedback = el('p', 'go-task-feedback');
    feedback.setAttribute('role', 'status');
    scroll.append(title, detail, feedback);
    const section = (caption, cls, tag = 'div') => {
      const box = el('section', 'go-task-section');
      const heading = el('h3', '', caption);
      const count = el('span', 'go-task-count');
      const list = el(tag, cls);
      heading.append(count);
      box.append(heading, list);
      scroll.append(box);
      return { box, heading, count, list };
    };
    const plan = section('待办清单', 'go-task-plan', 'ul');
    const steps = section('最近步骤', 'go-task-steps');
    const edits = section('文件改动', 'go-task-edits');
    const problems = section('检查结果', 'go-task-problems');
    const commands = section('命令与输出', 'go-task-commands');
    const terminal = taskButton('打开终端', () => openTerminalDrawer());
    commands.heading.append(terminal);
    const artifacts = section('生成文件', 'go-task-artifacts');
    drawer.append(head, scroll);
    drawer.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || document.getElementById(VIEWER_ID)) return;
      event.stopPropagation();
      setTaskOpen(false);
      document.querySelector('#go-ide-hud-bar .go-task-trigger')?.focus({ preventScroll: true });
    });
    document.documentElement.append(drawer);
    const setVisible = bindFloatingDrawer(drawer, head, () => setTaskOpen(false));
    return { drawer, setVisible, scroll, status, control, title, detail, feedback, plan, steps, edits, problems, commands, terminal, artifacts };
  }

  function syncTaskRows(section, rows, render, visible = rows.length) {
    section.box.toggleAttribute('hidden', !visible);
    const list = section.list;
    const previous = new Map([...list.children].map(node => [node.dataset.key, node]));
    for (const [index, row] of rows.entries()) {
      const key = String(row.key ?? row.id ?? index);
      const old = previous.get(key);
      const node = old?.taskRow === row ? old : render(row, old);
      if (node !== old) {
        node.dataset.key = key;
        old?.remove();
      }
      node.taskRow = row;
      if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null);
      previous.delete(key);
    }
    for (const old of previous.values()) old.remove();
  }

  const stepLabels = { pending: '待执行', in_progress: '进行中', running: '进行中', waiting: '待确认', failed: '失败', error: '失败', blocked: '受阻', skipped: '跳过', completed: '完成', done: '完成' };

  function taskStepRow(step, node) {
    const row = node || el('div', 'go-task-step');
    if (!node) row.append(el('i', 'go-live-step-dot'), el('span', 'go-task-step-text'), el('small'));
    if (row.dataset.status !== step.status) row.dataset.status = step.status;
    setText(row.children[1], step.step || [step.verb, step.detail].filter(Boolean).join(' · '));
    setText(row.lastChild, step.ms != null && step.status === 'done' ? (step.ms / 1000).toFixed(1) + ' 秒' : stepLabels[step.status] || step.status);
    return row;
  }

  async function viewTaskFile(entry, path, current) {
    const dom = taskState.dom;
    const root = getActiveProjectRoot();
    const key = ++editDockState.previewSeq;
    const checkpointId = current ? '' : entry.checkpointId;
    setText(dom.feedback, '正在读取改动…');
    const data = await readDiffFile(path, root, checkpointId);
    if (key !== editDockState.previewSeq || !taskState.open) return;
    setText(dom.feedback, data.files?.length ? '' : data.error || '这份文件当前没有可对比的改动。');
    if (!data.files?.length) return;
    openDiffViewer({ projectRoot: root, files: data.files, versionId: checkpointId, taskReview: true });
  }

  function taskPathLabel(path) {
    const relative = projectRelativePath(path, getActiveProjectRoot());
    if (relative.length <= 64) return relative;
    const parts = relative.split('/');
    return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : relative;
  }

  function taskEditRow(entry) {
    const row = el('div', 'go-task-edit');
    const meta = el('div', 'go-task-edit-meta');
    meta.append(el('span', '', entry.verb), el('small', '', formatClockTime(entry.ts)));
    row.append(meta);
    for (const path of entry.files) {
      const file = taskButton(taskPathLabel(path), () => void viewTaskFile(entry, path, false), 'go-task-path');
      file.title = path + ' · 查看' + (entry.checkpointId ? '本步' : '当前') + '改动';
      row.append(file);
    }
    const actions = el('div', 'go-task-actions');
    const accept = taskButton(entry.reviewed ? '已接受' : '接受改动', () => {
      entry.reviewed = true;
      saveSessionTimeline(editDockState.timeline);
      setText(accept, '已接受');
      accept.disabled = true;
      setText(taskState.dom.feedback, '已保留这一步的文件改动。');
      queueTaskPaint();
    }, 'go-ide-mini-btn is-primary');
    accept.title = '保留已写入的文件并标为已审阅';
    accept.disabled = Boolean(entry.reviewed);
    actions.append(accept);
    if (entry.checkpointId) {
      const undo = taskButton('撤回此步', async () => {
        if (!undo.dataset.confirm) {
          undo.dataset.confirm = '1';
          setText(undo, '确认撤回这 ' + entry.files.length + ' 个文件的改动');
          return;
        }
        undo.disabled = true;
        accept.disabled = true;
        setText(undo, '撤回中…');
        const result = await executeLinearRollback({ checkpointId: entry.checkpointId, inclusive: true, single: true });
        if (taskState.runId !== entry.runId) return;
        setText(taskState.dom.feedback, result.ok ? '已撤回这一步。' : result.drift ? '文件后来有新的修改，已保留当前版本。' : result.error);
        if (result.ok) return;
        undo.disabled = false;
        accept.disabled = Boolean(entry.reviewed);
        delete undo.dataset.confirm;
        setText(undo, '撤回此步');
      }, 'go-ide-mini-btn is-danger');
      undo.addEventListener('blur', () => {
        if (undo.disabled) return;
        delete undo.dataset.confirm;
        setText(undo, '撤回此步');
      });
      actions.append(undo);
    }
    row.append(actions);
    return row;
  }

  function paintTaskDrawer() {
    const dom = taskState.dom;
    const report = taskReport();
    setText(dom.status, taskStatus(report));
    setText(dom.title, taskState.title || (taskState.runId || ideModeState.activePlan ? '本次操作' : '在对话中开始任务后，这里会显示步骤和文件改动。'));
    setText(dom.detail, taskState.detail || '');
    dom.control.toggleAttribute('hidden', !taskState.onControl);
    setText(dom.control, taskState.controlLabel || '');
    const plan = ideModeState.activePlan;
    if (dom.plan.source !== plan) {
      dom.plan.source = plan;
      syncTaskRows(dom.plan, plan?.rows || [], planRow);
      setText(dom.plan.count, plan?.summary || '');
    }
    const steps = [...taskState.steps.values()].slice(-8).reverse();
    syncTaskRows(dom.steps, steps, taskStepRow);
    setText(dom.steps.count, taskState.round ? '第 ' + taskState.round + ' 轮' : '');
    const edits = editDockState.timeline.filter(item => item.runId === taskState.runId && item.runId);
    syncTaskRows(dom.edits, edits, taskEditRow);
    setText(dom.edits.count, edits.filter(item => !item.reviewed).length + ' 步待审阅');
    syncTaskRows(dom.problems, report.items, (item, node) => {
      const line = node || el('div', 'go-task-issue');
      if (!node) line.append(el('strong'), el('span'));
      line.dataset.severity = item.severity;
      line.firstChild.title = item.file;
      const where = [taskPathLabel(item.file), item.line, item.col].filter(Boolean).join(':');
      setText(line.firstChild, [where, item.checker].filter(Boolean).join(' · '));
      setText(line.lastChild, item.message);
      return line;
    }, taskState.reports.size);
    const problems = report.items.filter(item => item.severity === 'error').length;
    setText(dom.problems.count, [report.missed ? report.missed + ' 项未收到结果' : '', report.pending ? report.pending + ' 项检查中' : '', report.checked ? '已检查 ' + report.checked + ' 个文件' : '',
      report.items.length ? problems + ' 个错误，' + (report.items.length - problems) + ' 个警告' : report.checked ? '未发现问题' : report.total ? '没有适用的检查' : ''].filter(Boolean).join(' · '));
    syncTaskRows(dom.commands, [...taskState.commands.values()].reverse(), command => {
      const line = el('details', 'go-task-command');
      const status = command.failed ? '失败' : command.running ? '运行中' : '完成';
      line.dataset.failed = String(command.failed);
      line.append(el('summary', '', status + (command.exit != null ? ' (' + command.exit + ')' : '') + ' · ' + command.label),
        el('pre', '', command.output || '无文本输出'));
      return line;
    }, taskState.commands.size || ptyState.sessions.length);
    dom.terminal.toggleAttribute('hidden', !ptyState.sessions.length);
    const outputs = [...new Set(edits.filter(item => item.verb === '生成文件').flatMap(item => item.files))];
    syncTaskRows(dom.artifacts, outputs.map(path => ({ key: path })), (item, node) => node || taskButton(splitRelPath(item.key).name, async () => {
      const reply = await openLocalFile(absoluteFilePath(item.key, getActiveProjectRoot()), 'open');
      setText(dom.feedback, reply.ok ? '' : reply.error);
    }, 'go-task-path'));
  }

  function setAgentMode(mode) {
    ideModeState.activeMode = (mode === 'plan' || mode === 'goal') ? mode : '';
    updateHudView();
  }

  function syncComposerOverlays() {
    const drawer = taskState.open ? taskState.dom.drawer : ptyState.open ? ptyState.dom.drawer : null;
    if (!drawer) return;
    const rect = document.querySelector('input-area-v2, .input-area, rich-textarea')?.getBoundingClientRect();
    const aboveInput = rect && rect.width >= 240 && rect.top > 100;
    const bounds = drawer.getBoundingClientRect();
    const overlap = aboveInput && bounds.left < rect.right + 8 && bounds.right > rect.left - 8;
    const bottom = aboveInput ? Math.max(16, Math.round(innerHeight - rect.top) + 10) : 104;
    drawer.style.setProperty('--go-drawer-bottom', (overlap ? Math.max(68, Math.min(bottom, innerHeight - 190)) : 68) + 'px');
  }

  function normalizeStepStatus(raw) {
    const status = String(raw || '').trim().toLowerCase();
    if (['done', 'complete', 'completed', 'finished'].includes(status)) return 'completed';
    if (['running', 'active', 'in_progress', 'working'].includes(status)) return 'in_progress';
    if (['failed', 'error'].includes(status)) return 'failed';
    return ['waiting', 'blocked', 'skipped'].includes(status) ? status : 'pending';
  }

  // Restored plans can contain aggregate notes instead of individual steps.
  function planView(source) {
    const steps = Array.isArray(source?.steps) ? source.steps : [];
    const rows = steps.filter(s => typeof s?.step === 'string' && s.step.trim()).map((s, index) => ({
      key: s.id ? 'step:' + s.id : index, step: s.step.trim(), status: s.summary ? 'summary' : normalizeStepStatus(s.status)
    }));
    if (!rows.length) return null;
    const counts = { completed: 0, skipped: 0, failed: 0, blocked: 0, in_progress: 0, waiting: 0, pending: 0 };
    let total = 0;
    if (rows.some(row => row.status === 'summary')) {
      counts.completed = Number(source.completedCount) || 0;
      counts.skipped = Number(source.skippedCount) || 0;
      total = counts.completed + counts.skipped + (Number(source.hiddenPendingCount) || 0);
    }
    for (const row of rows) {
      if (row.status === 'summary') continue;
      counts[row.status]++;
      total++;
    }
    const count = '完成 ' + counts.completed + '/' + total;
    const summary = [count, counts.skipped && '跳过 ' + counts.skipped, counts.failed && '失败 ' + counts.failed,
      counts.blocked && '受阻 ' + counts.blocked].filter(Boolean).join(' · ');
    return { source, rows, count, summary };
  }

  // Read-only status marks. Only a completed plan step gets a check.
  const stepMarks = {
    completed: 'M4 10l4 4 8-8', in_progress: 'M10 2a8 8 0 1 1-8 8',
    waiting: 'M7 6v8m6-8v8', skipped: 'M5 10h10', blocked: 'M10 5v6m0 3v.1', failed: 'M6 6l8 8m0-8l-8 8'
  };

  function planRow(step, node) {
    const row = node || el('li', 'go-live-step-item');
    if (!node) {
      const mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      mark.setAttribute('viewBox', '0 0 20 20');
      mark.setAttribute('aria-hidden', 'true');
      mark.append(document.createElementNS(mark.namespaceURI, 'path'));
      row.append(mark, el('span', 'go-live-step-text'), el('span', 'go-live-step-status'));
    }
    if (row.dataset.status !== step.status) {
      row.dataset.status = step.status;
      row.firstChild.firstChild.setAttribute('d', stepMarks[step.status] || '');
      setText(row.lastChild, stepLabels[step.status] || '');
    }
    setText(row.children[1], step.step);
    return row;
  }

  let livePlan = null;
  function createLivePlan() {
    const box = el('section', 'go-live-steps');
    box.id = 'go-live-steps';
    box.dataset.goUi = '';
    box.setAttribute('aria-label', '待办清单');
    const heading = el('div', 'go-live-steps-heading');
    const count = el('span', 'go-live-steps-count');
    count.setAttribute('role', 'status');
    count.setAttribute('aria-atomic', 'true');
    const list = el('ul', 'go-live-steps-list');
    list.setAttribute('role', 'list');
    heading.append(el('strong', '', '待办清单'), count);
    box.append(heading, list);
    const observer = new MutationObserver(records => {
      if (!box.isConnected || livePlan?.history || records.some(change =>
        !change.target.closest?.('[data-go-ui],model-response,rich-textarea') &&
        [...change.addedNodes].some(node => node.nodeType === 1))) scheduleLayout();
    });
    return { box, count, list, observer };
  }

  // Stay outside model-response and conversation rows. They are folded and recycled by the host.
  function mountLivePlan() {
    const { box, observer } = livePlan;
    const selectors = globalThis.GeminiOfficeDOM || globalThis.GeminiOfficeWorkspace?.dom || {};
    const chat = document.querySelector(selectors.chatWindow || 'chat-window') || document.querySelector('main') || document;
    const history = chat.querySelector(selectors.chatHistory || '.chat-history') ||
      chat.querySelector('infinite-scroller[data-test-id="chat-history-container"],#chat-history,chat-history');
    const rows = (history || chat).querySelectorAll(selectors.conversationRow || '.conversation-container');
    let anchor = rows[rows.length - 1];
    if (history && anchor) {
      while (anchor.parentElement !== history) anchor = anchor.parentElement;
    }
    const composer = chat.querySelector(selectors.composer || 'input-area-v2,input-area-v3,.input-area,[data-node-type="input-area"]');
    const parent = history || anchor?.parentElement || composer?.parentElement;
    const follow = history && history.scrollHeight - history.clientHeight - history.scrollTop < 36;
    observer.disconnect();
    if (parent) {
      // A rebuilt transcript may include a stale copy of the injected element.
      const copy = parent.querySelector(':scope > #go-live-steps[data-go-ui]');
      if (copy && copy !== box) copy.remove();
      const before = anchor ? anchor.nextSibling : history ? null : composer;
      if (before !== box && (box.parentElement !== parent || box.nextSibling !== before)) parent.insertBefore(box, before);
    } else {
      box.remove();
    }
    // Observe just the container and its ancestry once mounted, never the streaming reply text.
    if (history) {
      for (let node = history; node; node = node.parentElement) observer.observe(node, { childList: true });
    } else {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    livePlan.history = history;
    livePlan.composer = composer;
    return follow;
  }

  function renderLivePlan() {
    const plan = ideModeState.activePlan;
    if (!plan) {
      if (!livePlan) return;
      livePlan.observer.disconnect();
      livePlan.box.remove();
      livePlan = null;
      scheduleLayout();
      return;
    }
    livePlan ||= createLivePlan();
    const view = livePlan;
    const { box, list, count } = view;
    const follow = mountLivePlan();
    const history = view.history;
    if (view.plan !== plan) {
      view.plan = plan;
      setText(count, plan.count);
      syncTaskRows(view, plan.rows, planRow);
    }
    if (!box.isConnected) return;
    // Reserve room for an open question without turning the checklist into a composer overlay.
    const top = document.querySelector('.go-ide-card-wrap')?.getBoundingClientRect().top ?? view.composer?.getBoundingClientRect().top;
    // A content-sized transcript can extend past the viewport. Its own margin must not grow the inset.
    const bottom = history ? Math.min(innerHeight, history.getBoundingClientRect().bottom) : 0;
    const inset = top > 0 ? Math.max(0, Math.ceil(bottom - top)) : 0;
    if (view.inset !== inset) {
      view.inset = inset;
      box.style.setProperty('--go-plan-inset', inset + 'px');
    }
    if (follow) history.scrollTop = history.scrollHeight;
    const current = list.querySelector('[data-status="in_progress"]');
    if (view.current !== current && current) {
      const item = current.getBoundingClientRect();
      const area = list.getBoundingClientRect();
      if (item.top < area.top || item.bottom > area.bottom) list.scrollTop += item.top - area.top - area.height / 3;
    }
    view.current = current;
  }

  function updatePlan(planObj) {
    ideModeState.activePlan = planView(planObj);
    renderLivePlan();
    scheduleLayout();
    queueTaskPaint();
  }

  function selectTerminal(sessionId) {
    const dom = ptyState.dom;
    if (ptyState.logSessionId === sessionId) return;
    if (ptyState.logSessionId) ptyState.drafts.set(ptyState.logSessionId, dom.input.value);
    ptyState.logSessionId = sessionId;
    ptyState.logOffset = null;
    ptyState.visibleChars = 0;
    ptyState.unseen = '';
    dom.input.value = ptyState.drafts.get(sessionId) || '';
    dom.logPre.textContent = '';
    dom.jump.hidden = true;
    setText(dom.notice, '');
  }

  function appendTerminalLog(text, follow = false) {
    const dom = ptyState.dom;
    const log = dom.logPre;
    const atBottom = follow || log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    const maxChars = 65536;
    if (!atBottom && text) {
      dom.jump.hidden = false;
    }
    if (!atBottom && (ptyState.unseen || ptyState.visibleChars + text.length > maxChars)) {
      ptyState.unseen = (ptyState.unseen + text).slice(-maxChars);
      return;
    }
    const chunk = atBottom ? (ptyState.unseen + text).slice(-maxChars) : text;
    if (atBottom) {
      ptyState.unseen = '';
      dom.jump.hidden = true;
    }
    if (!chunk && !follow) return;
    if (chunk) {
      const tail = log.lastChild;
      const merge = tail && tail.length + chunk.length <= 4096;
      if (merge) tail.appendData(chunk);
      if (!merge) log.append(chunk);
    }
    ptyState.visibleChars += chunk.length;
    while (ptyState.visibleChars > maxChars && log.firstChild !== log.lastChild) {
      ptyState.visibleChars -= log.firstChild.length;
      log.firstChild.remove();
    }
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  function renderPtyDrawer() {
    const dom = ptyState.dom;
    const selected = ptyState.sessions.find(s => s.session_id === ptyState.selectedId);
    const signature = ptyState.sessions.map(s => s.session_id + ':' + s.running + ':' + s.session_alive + ':' + s.detached).join('|') + '/' + ptyState.selectedId;
    if (dom.signature === signature) return;
    dom.signature = signature;
    selectTerminal(ptyState.selectedId);
    const tabs = new Map([...dom.tabs.children].map(tab => [tab.dataset.sid, tab]));
    for (const session of ptyState.sessions) {
      const sid = session.session_id;
      const button = tabs.get(sid) || taskButton('', () => {
        if (ptyState.selectedId === sid) return;
        ptyState.selectedId = sid;
        ptyState.request = null;
        renderPtyDrawer();
        void pollPtyLogOnce();
      }, 'go-diff-seg-btn');
      const label = session.session_alive === false ? '已结束' : session.running ? '运行中' : '空闲';
      setText(button, sid + ' (' + label + ')');
      button.classList.toggle('is-active', sid === ptyState.selectedId);
      button.dataset.sid = sid;
      if (!button.parentNode) dom.tabs.append(button);
      tabs.delete(sid);
    }
    for (const tab of tabs.values()) tab.remove();
    const ended = !selected || selected.session_alive === false;
    dom.inputBar.hidden = ended || Boolean(selected?.detached);
    dom.interrupt.hidden = dom.inputBar.hidden;
    dom.stop.hidden = ended;
    dom.logPre.dataset.empty = selected ? '等待终端输出…' : '暂无终端会话';
    queueTaskPaint();
  }

  async function pollPtyLogOnce(refresh = false) {
    if (!ptyState.open || document.hidden) return;
    if (ptyState.request) {
      ptyState.refreshList ||= refresh;
      return;
    }
    clearTimeout(ptyState.pollTimer);
    const request = {};
    ptyState.request = request;
    const dom = ptyState.dom;
    const schedule = delay => {
      ptyState.request = null;
      const refreshList = ptyState.refreshList;
      ptyState.refreshList = false;
      ptyState.pollTimer = setTimeout(() => void pollPtyLogOnce(refreshList), refreshList ? 0 : delay);
    };
    if (refresh) {
      const list = parseReceiptPayload(await callLocalTool('office.exec_pty', { action: 'list' }));
      if (ptyState.request !== request) return;
      if (list.ok === false) {
        setText(dom.notice, list.error || '读取终端列表失败');
        ptyState.request = null;
        return;
      }
      ptyState.sessions = (list.processes || list.sessions || []).map(session => ({ ...session, session_id: session.session_id || session.process_id }));
      if (!ptyState.sessions.some(session => session.session_id === ptyState.selectedId)) {
        ptyState.selectedId = ptyState.sessions[0]?.session_id || '';
      }
      renderPtyDrawer();
    }
    const sid = ptyState.selectedId;
    if (!sid) {
      ptyState.request = null;
      return;
    }
    const offset = ptyState.logOffset;
    const data = parseReceiptPayload(await callLocalTool('office.exec_pty', {
      action: 'logs', session_id: sid, limit: 16384, ...(offset === null ? {} : { offset })
    }));
    if (ptyState.request !== request || sid !== ptyState.selectedId) return;
    if (data.ok === false) {
      setText(dom.notice, data.error || '读取终端日志失败');
      ptyState.request = null;
      return;
    }
    if (offset !== null && data.log_bytes < offset) {
      ptyState.logOffset = null;
      ptyState.visibleChars = 0;
      ptyState.unseen = '';
      dom.jump.hidden = true;
      dom.logPre.textContent = '';
      schedule(0);
      return;
    }
    const session = ptyState.sessions.find(s => s.session_id === sid);
    if (session && (session.running !== data.running || session.session_alive !== data.session_alive)) {
      session.running = data.running;
      session.session_alive = data.session_alive;
      renderPtyDrawer();
    }
    const output = data.output ?? data.logs ?? data.stdout ?? data.text ?? '';
    if (output) appendTerminalLog(output);
    ptyState.logOffset = data.next_offset ?? data.log_bytes;
    if (data.next_offset != null) return schedule(0);
    if (data.session_alive === false) {
      ptyState.request = null;
      return;
    }
    schedule(data.running || output ? 140 : 1200);
  }

  function openTerminalDrawer(sessionId = '') {
    setTaskOpen(false);
    ptyState.open = true;
    if (sessionId && sessionId !== ptyState.selectedId) {
      ptyState.selectedId = sessionId;
      ptyState.request = null;
    }
    if (!ptyState.dom) {
      const drawer = el('div', 'go-pty-drawer');
      drawer.id = PTY_DRAWER_ID;
      drawer.dataset.goUi = '';
      const head = el('div', 'go-pty-head');
      const tabs = el('div', 'go-pty-tabs');
      const actions = el('div', 'go-edit-dock-actions');
      const notice = el('div', 'go-pty-notice');
      const logPre = el('pre', 'go-pty-log');
      const inputBar = el('div', 'go-pty-input-bar');
      const input = el('input', 'go-pty-input');
      input.type = 'text';
      input.placeholder = '输入终端指令或交互应答，按回车发送…';
      const jump = taskButton('跳到最新输出 ↓', () => appendTerminalLog('', true), 'go-ide-mini-btn go-pty-jump');
      logPre.addEventListener('scroll', () => {
        if (!jump.hidden && logPre.scrollHeight - logPre.scrollTop - logPre.clientHeight < 24) appendTerminalLog('', true);
      }, { passive: true });
      jump.hidden = true;
      const send = async interrupt => {
        const sid = ptyState.selectedId;
        const text = input.value;
        if (!sid || (!interrupt && !text)) return;
        if (!interrupt) input.value = '';
        const result = parseReceiptPayload(await callLocalTool('office.write_stdin', {
          session_id: sid, ...(interrupt ? { interrupt: true } : { chars: text + '\n' }), yield_ms: 800
        }));
        if (sid !== ptyState.selectedId || !drawer.isConnected) return;
        if (result.ok === false && !input.value && !interrupt) input.value = text;
        setText(notice, result.error || '');
        void pollPtyLogOnce();
      };
      input.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || !event.isTrusted) return;
        event.preventDefault();
        void send(false);
      });
      const interrupt = taskButton('中断 Ctrl+C', () => void send(true));
      const stop = taskButton('终止', async () => {
        const result = parseReceiptPayload(await callLocalTool('office.exec_pty', { action: 'stop', session_id: ptyState.selectedId }));
        setText(notice, result.error || '');
        void pollPtyLogOnce(true);
      }, 'go-ide-mini-btn is-danger');
      const close = taskButton('×', closeTerminalDrawer, 'go-ide-icon-btn');
      close.setAttribute('aria-label', '收起终端');
      actions.append(taskButton('刷新', () => void pollPtyLogOnce(true)), interrupt, stop, close);
      head.append(tabs, actions);
      inputBar.append(input, taskButton('发送', () => void send(false), 'go-ide-mini-btn is-primary'));
      drawer.append(head, notice, logPre, jump, inputBar);
      document.documentElement.append(drawer);
      ptyState.dom = { drawer, tabs, logPre, inputBar, input, notice, jump, interrupt, stop };
    }
    ptyState.dom.drawer.hidden = false;
    renderPtyDrawer();
    void pollPtyLogOnce(true);
  }

  function closeTerminalDrawer() {
    ptyState.open = false;
    ptyState.request = null;
    ptyState.refreshList = false;
    clearTimeout(ptyState.pollTimer);
    if (ptyState.dom) ptyState.dom.drawer.hidden = true;
    scheduleLayout();
  }

  function updatePtySessions(mapOrList, opts = {}) {
    if (opts.projectRoot) hudState.projectRoot = opts.projectRoot;
    ptyState.sessions = Object.values(mapOrList || {}).filter(s => s.session_id && s.alive !== false).map(s => ({ ...s }));
    if (!ptyState.sessions.some(s => s.session_id === ptyState.selectedId)) {
      ptyState.selectedId = ptyState.sessions[0]?.session_id || '';
      ptyState.request = null;
    }
    queueTaskPaint();
    if (!ptyState.open) return;
    renderPtyDrawer();
    void pollPtyLogOnce();
  }

  document.addEventListener('visibilitychange', () => {
    if (ptyState.open && !document.hidden) void pollPtyLogOnce(true);
  });

  function updateHudView() {
    const root = getActiveProjectRoot();
    const minimal = readPref('go-settings-view-mode', 'minimal') !== 'full';
    const count = editDockState.timeline.length || editDockState.files.length || hudState.modifiedFiles.size;
    const showEdit = Boolean(count || editDockState.versions.length || (!minimal && root));
    const showRound = hudState.round > 0 && (!minimal || hudState.round >= Math.floor(hudState.maxRounds * 0.7));
    const showTask = Boolean(taskState.runId || taskState.reports.size || ideModeState.activePlan);
    const visible = showTask || showEdit || showRound || hudState.activeSubagents || ptyState.sessions.length || ideModeState.activeMode;
    if (!visible) {
      if (hudState.dom) hudState.dom.hud.hidden = true;
      return;
    }
    if (!hudState.dom) {
      const hud = el('div', 'go-ide-hud');
      hud.id = HUD_ID;
      hud.dataset.goUi = '';
      const task = taskButton('', () => setTaskOpen(!taskState.open), 'go-ide-hud-btn go-task-trigger');
      task.setAttribute('aria-controls', 'go-task-drawer');
      task.setAttribute('aria-expanded', String(taskState.open));
      const mode = taskButton('', () => setAgentMode(''), 'go-ide-hud-chip is-mode');
      const round = el('span', 'go-ide-hud-chip');
      const agents = el('span', 'go-ide-hud-chip is-accent');
      const pty = taskButton('', () => ptyState.open ? closeTerminalDrawer() : openTerminalDrawer(), 'go-ide-hud-btn');
      const edit = taskButton('', () => {
        if (editDockState.collapsed || document.getElementById(DOCK_ID)?.hidden) return openDiffDrawer();
        editDockState.collapsed = true;
        editDockState.manualOverlay = false;
        writePref(DOCK_COLLAPSED_KEY, '1');
        syncEditDockGeometry();
      }, 'go-ide-hud-btn');
      hud.append(mode, round, agents, task, pty, edit);
      document.documentElement.append(hud);
      hudState.dom = { hud, task, mode, round, agents, pty, edit };
    }
    const dom = hudState.dom;
    const report = taskReport();
    const status = taskStatus(report);
    const signature = [showTask, status, report.items.length, ideModeState.activeMode, showRound, hudState.round, hudState.maxRounds,
      hudState.activeSubagents, ptyState.sessions.length, showEdit, count].join('|');
    dom.hud.hidden = false;
    if (dom.signature === signature) return;
    dom.signature = signature;
    dom.task.hidden = !showTask;
    dom.task.classList.toggle('has-issues', report.items.length > 0);
    setText(dom.task, '任务 · ' + status + (report.items.length ? ' · ' + report.items.length + ' 个问题' : ''));
    dom.mode.hidden = !ideModeState.activeMode;
    setText(dom.mode, ideModeState.activeMode === 'plan' ? '规划模式 · 点击退出' : '长程目标 · 点击退出');
    dom.round.hidden = !showRound;
    dom.round.classList.toggle('is-warn', hudState.round >= hudState.maxRounds * 0.8);
    setText(dom.round, '轮次 ' + hudState.round + '/' + hudState.maxRounds);
    dom.agents.hidden = !hudState.activeSubagents;
    setText(dom.agents, '并行子代理 ' + hudState.activeSubagents);
    dom.pty.hidden = !ptyState.sessions.length;
    setText(dom.pty, '终端 (' + ptyState.sessions.length + ')');
    dom.edit.hidden = !showEdit;
    setText(dom.edit, count ? '编辑记录 (' + count + ')' : '编辑记录');
  }

  function updateHud(patch = {}) {
    if (Number.isFinite(patch.round)) hudState.round = patch.round;
    if (Number.isFinite(patch.maxRounds) && patch.maxRounds > 0) hudState.maxRounds = patch.maxRounds;
    if (Number.isFinite(patch.activeSubagents)) hudState.activeSubagents = patch.activeSubagents;
    if (typeof patch.projectRoot === 'string') hudState.projectRoot = patch.projectRoot;
    if (Array.isArray(patch.modifiedFiles)) {
      for (const f of patch.modifiedFiles) if (f) hudState.modifiedFiles.add(String(f));
    }
    queueTaskPaint();
  }

  // ---------------------------------------------------------------------------
  // Slash `/` Command Palette + Upgraded Full-Repo `@` Context Mention Menu
  // ---------------------------------------------------------------------------
  const SLASH_COMMANDS = Object.freeze([
    { cmd: '/exec', tag: '托管', desc: '交由指定的后台工具调用模型无头跑完几十步工具链（防网页多轮报错）', action: 'insert_exec' },
    { cmd: '/card', tag: '写卡', desc: '唤起酒馆 (SillyTavern) 全场景角色卡与世界书创作、扒书与解包精修工坊', action: 'insert_card' },
    { cmd: '/plan', tag: '规划', desc: '先只读调研并制定实施方案，经你确认后再修改文件', action: 'mode_plan' },
    { cmd: '/goal', tag: '自治', desc: '长程目标模式：设定验收条件，自动跨轮次推进直至验证通过', action: 'mode_goal' },
    { cmd: '/review', tag: '审查', desc: '对当前工作区未提交的改动进行深度代码审查与风险排查', action: 'insert_review' },
    { cmd: '/compact', tag: '换段', desc: '立即压缩当前上下文摘要并接续到新对话', action: 'run_compact' },
    { cmd: '/learn', tag: '记忆', desc: '提炼排错经验或编码约定并沉淀到项目规则 (.gemini/rules)', action: 'insert_learn' },
    { cmd: '/subagent', tag: '委派', desc: '委派独立子代理并行调研或执行隔离任务', action: 'insert_subagent' },
    { cmd: '/task', tag: '任务', desc: '查看当前任务的步骤、文件改动、输出和检查结果', action: 'open_task' },
    { cmd: '/diff', tag: '面板', desc: '立即打开当前工作区文件改动对比面板', action: 'open_diff' },
    { cmd: '/terminal', tag: '面板', desc: '打开本机常驻终端会话输出与交互抽屉', action: 'open_pty' }
  ]);

  let mentionPopup = null;
  let popupItems = [];
  let popupActiveIdx = 0;
  let cachedProjectFiles = [];
  let lastFilesFetchedAt = 0;
  let searchSeq = 0;
  let mentionDebounceTimer = null;

  async function queryProjectFiles(root, pattern = '') {
    if (!root) return [];
    const cleanPat = String(pattern || '').trim();
    const resp = await callLocalTool('office.files', {
      action: 'find',
      path: root,
      pattern: '*',
      ...(cleanPat ? { keyword: cleanPat } : {}),
      limit: cleanPat ? 20 : 40
    });
    const data = parseReceiptPayload(resp);
    const rawItems = data.rows || data.items || data.files || data.entries || [];
    const paths = rawItems
      .map(it => typeof it === 'string' ? it : (it?.path || it?.relative_path || it?.name || ''))
      .filter(Boolean);
    return paths;
  }

  function closeMentionMenu() {
    searchSeq++;
    if (mentionDebounceTimer) {
      clearTimeout(mentionDebounceTimer);
      mentionDebounceTimer = null;
    }
    if (mentionPopup) {
      mentionPopup.remove();
      mentionPopup = null;
    }
    popupItems = [];
    popupActiveIdx = 0;
  }

  function stripTriggerFromSelection(triggerChar) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && sel.focusNode?.nodeType === 3) {
      const node = sel.focusNode;
      const off = sel.focusOffset;
      const before = node.textContent.slice(0, off);
      const idx = before.lastIndexOf(triggerChar);
      if (idx >= 0) {
        node.textContent = node.textContent.slice(0, idx) + node.textContent.slice(off);
        const r = document.createRange();
        r.setStart(node, idx);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    }
  }

  function renderPopupEntries(editor, entries) {
    if (!entries.length) { closeMentionMenu(); return; }
    popupItems = entries;
    popupActiveIdx = Math.min(popupActiveIdx, entries.length - 1);
    if (!mentionPopup) {
      mentionPopup = el('div', 'go-ide-mention-menu');
      mentionPopup.id = MENTION_ID;
      mentionPopup.dataset.goUi = '';
      document.documentElement.appendChild(mentionPopup);
    }
    const rect = editor.getBoundingClientRect();
    mentionPopup.style.left = Math.max(12, Math.min(window.innerWidth - 332, rect.left)) + 'px';
    mentionPopup.style.bottom = Math.max(20, window.innerHeight - rect.top + 8) + 'px';
    mentionPopup.replaceChildren();

    entries.forEach((item, idx) => {
      const btn = el('button', 'go-ide-mention-item' + (idx === popupActiveIdx ? ' is-active' : ''));
      btn.type = 'button';
      btn.disabled = Boolean(item.disabled);
      const top = el('div', 'go-ide-mention-top');
      top.appendChild(el('span', 'go-ide-mention-label', item.label));
      if (item.tag) top.appendChild(el('span', 'go-ide-mention-tag', item.tag));
      btn.append(top, el('span', 'go-ide-mention-desc', item.desc));
      btn.addEventListener('mouseenter', () => {
        popupActiveIdx = idx;
        for (const [i, child] of [...mentionPopup.children].entries()) {
          child.classList.toggle('is-active', i === popupActiveIdx);
        }
      });
      btn.addEventListener('mousedown', e => {
        e.preventDefault();
        void item.onSelect();
      });
      mentionPopup.appendChild(btn);
    });
  }

  function executeSlashCommand(cmdDef) {
    closeMentionMenu();
    stripTriggerFromSelection('/');
    const root = getActiveProjectRoot();
    if (cmdDef.action === 'mode_plan') {
      setAgentMode('plan');
      insertTextIntoComposer('[规划审阅模式：请先仅使用只读工具调研代码与上下文，通过 office.plan 记录拆解步骤，整理出清晰的实施方案后调用 office.ask_user 请我确认，获批前勿修改任何文件]\n');
      return;
    }
    if (cmdDef.action === 'mode_goal') {
      setAgentMode('goal');
      insertTextIntoComposer('[长程自治目标：请先用 office.plan 拆解步骤与明确验收检查项，随后持续自主推进并运行测试/核验，在所有步骤 completed 且验证全绿前不要中途停下]\n目标描述：');
      return;
    }
    if (cmdDef.action === 'insert_review') {
      insertTextIntoComposer('[代码审查请求：请调用 office.code_context({mode:"edit_diff"}) 查看当前工作区全部未提交改动，重点检查逻辑缺陷、边界条件、安全隐患与回归风险，给出分级审查结论]\n');
      return;
    }
    if (cmdDef.action === 'run_compact') {
      const ctx = globalThis.GeminiOfficeWorkspace?.context;
      if (ctx?.planEarly) {
        ctx.planEarly();
      }
      insertTextIntoComposer('[请总结当前进展并准备换段接续] ');
      return;
    }
    if (cmdDef.action === 'insert_learn') {
      insertTextIntoComposer('[经验沉淀：请提炼本轮排错经验或项目规范，调用 office.project_context({action:"append_memory", note:"..."}) 写入项目长期规则]\n补充说明：');
      return;
    }
    if (cmdDef.action === 'insert_exec') {
      insertTextIntoComposer('[无头工具托管执行：为避免网页端多轮调工具报错，请不要在网页端逐轮调用底层工具，首轮直接打包委派 1 次 office.subagent({role:"executor", max_rounds:80, task:"..."}) 交由后台指定的工具调用模型无头跑完所有读写、改码、终端与核验步骤，最后向我汇报结果]\n任务内容：');
      return;
    }
    if (cmdDef.action === 'insert_card') {
      insertTextIntoComposer('@{~/.gemini/skills/sillytavern-card/SKILL.md} ');
      return;
    }
    if (cmdDef.action === 'insert_subagent') {
      insertTextIntoComposer('[请调用 office.subagent 并行委派子代理完成以下调研/处理任务] ');
      return;
    }
    if (cmdDef.action === 'open_task') return setTaskOpen(true);
    if (cmdDef.action === 'open_diff') {
      void openDiffDrawer({ projectRoot: root, tab: 'files' });
      return;
    }
    if (cmdDef.action === 'open_pty') {
      openTerminalDrawer();
    }
  }

  function showSlashMenu(editor, query) {
    const q = String(query || '').toLowerCase();
    const matched = SLASH_COMMANDS.filter(c => !q || c.cmd.slice(1).includes(q) || c.desc.toLowerCase().includes(q));
    if (!matched.length) { closeMentionMenu(); return; }
    popupActiveIdx = 0;
    renderPopupEntries(editor, matched.map(c => ({
      label: c.cmd,
      tag: c.tag,
      desc: c.desc,
      onSelect: () => executeSlashCommand(c)
    })));
  }

  function showMentionMenu(editor, query) {
    const mySeq = searchSeq;
    const root = getActiveProjectRoot();
    const q = String(query || '').trim();
    const qLow = q.toLowerCase();

    const specials = [
      {
        label: '@最近改动',
        tag: '改动',
        desc: '读取当前工作区未提交的 Diff 改动并插入输入框',
        onSelect: async () => {
          closeMentionMenu();
          stripTriggerFromSelection('@');
          const resp = await callLocalTool('office.code_context', { ...(root ? { project_root: root } : {}), mode: 'edit_diff', limit: 20 });
          const data = parseReceiptPayload(resp);
          const diff = Array.isArray(data?.files)
            ? data.files.map(f => f.diff).filter(Boolean).join('\n\n').slice(0, 6000)
            : String(data?.diff || data?.stdout || data?.output || '').slice(0, 6000);
          insertTextIntoComposer(diff ? `\n\`\`\`diff\n${diff}\n\`\`\`\n` : '\n[当前工作区暂无未提交文件改动]\n');
        }
      },
      {
        label: '@目录结构',
        tag: '目录',
        desc: '读取当前绑定项目的目录树概览',
        onSelect: async () => {
          closeMentionMenu();
          stripTriggerFromSelection('@');
          if (!root) { insertTextIntoComposer('[当前尚未绑定本地项目目录] '); return; }
          const resp = await callLocalTool('office.code_context', { project_root: root, mode: 'tree' });
          const data = parseReceiptPayload(resp);
          const tree = String(data?.tree || data?.output || JSON.stringify(data || {})).slice(0, 4000);
          insertTextIntoComposer(`\n[项目目录 ${root}]\n\`\`\`\n${tree}\n\`\`\`\n`);
        }
      },
      {
        label: '@终端输出',
        tag: '终端',
        desc: '读取最近活跃常驻终端的最新日志输出',
        onSelect: async () => {
          closeMentionMenu();
          stripTriggerFromSelection('@');
          const listResp = await callLocalTool('office.exec_pty', { action: 'list' });
          const listData = parseReceiptPayload(listResp);
          const sessions = listData.processes || listData.sessions || [];
          const first = sessions.find(s => (s.session_id || s.process_id) === ptyState.selectedId) || sessions[0];
          const firstSid = first?.session_id || first?.process_id;
          if (!firstSid) {
            insertTextIntoComposer('[当前没有活跃的本机终端会话] ');
            return;
          }
          const logResp = await callLocalTool('office.exec_pty', { action: 'logs', session_id: firstSid, limit: 6000 });
          const logData = parseReceiptPayload(logResp);
          const out = String(logData?.output ?? logData?.logs ?? '').trim().slice(-4500);
          insertTextIntoComposer(`\n[终端 ${firstSid} 最近输出]\n\`\`\`\n${out || '(无输出)'}\n\`\`\`\n`);
        }
      },
      {
        label: '@代码符号',
        tag: '符号',
        desc: '提取项目核心源码文件的函数与类结构大纲',
        onSelect: async () => {
          closeMentionMenu();
          stripTriggerFromSelection('@');
          if (!root) { insertTextIntoComposer('[请先绑定项目文件夹以提取代码符号] '); return; }
          const resp = await callLocalTool('office.code_context', { project_root: root, mode: 'outline_dir', max_files: 30, limit: 12000 });
          const data = parseReceiptPayload(resp);
          const outline = String(data?.outline || data?.text || JSON.stringify(data?.files || data || {}, null, 2)).slice(0, 5000);
          insertTextIntoComposer(`\n[项目符号大纲]\n\`\`\`\n${outline}\n\`\`\`\n`);
        }
      }
    ].filter(s => !qLow || s.label.toLowerCase().includes(qLow) || s.tag.includes(qLow));

    const recent = editDockState.timeline.slice(0, 12).flatMap(item => item.files);
    const local = [...recent, ...cachedProjectFiles];
    const results = { files: local, skills: [], pending: 0 };
    const skillEntry = sk => {
      const skName = sk.name || String(sk.document || '').split('/').slice(-2, -1)[0] || 'skill';
      return {
        label: `@技能:${skName}`,
        tag: '技能',
        desc: sk.description || sk.document || '',
        onSelect: () => {
          closeMentionMenu();
          stripTriggerFromSelection('@');
          insertTextIntoComposer(sk.document ? `@{${sk.document}} ` : `@${skName} `);
        }
      };
    };

    const fileEntries = files => [...new Set(files)]
      .filter(p => !qLow || p.toLowerCase().includes(qLow))
      .slice(0, 12)
      .map(p => ({
        label: '@' + p.replace(/\\/g, '/').split('/').slice(-2).join('/'),
        tag: '文件',
        desc: p,
        onSelect: () => {
          closeMentionMenu();
          stripTriggerFromSelection('@');
          insertTextIntoComposer(`\`${p}\` `);
        }
      }));

    popupActiveIdx = 0;
    const fresh = () => mySeq === searchSeq && root === getActiveProjectRoot() && editor.isConnected;
    const display = () => {
      const entries = [...specials, ...fileEntries(results.files), ...results.skills];
      if (!entries.length) {
        renderPopupEntries(editor, [{ label: results.pending ? '正在搜索…' : '没有匹配项', desc: '', disabled: true }]);
        return;
      }
      renderPopupEntries(editor, entries);
    };
    const searchFiles = root && (q || !cachedProjectFiles.length || Date.now() - lastFilesFetchedAt >= 30000);
    results.pending = Number(Boolean(searchFiles)) + Number(Boolean(q));
    display();
    if (!results.pending) return;
    mentionDebounceTimer = setTimeout(() => {
      mentionDebounceTimer = null;
      if (searchFiles) void queryProjectFiles(root, q).then(files => {
        if (!fresh()) return;
        if (!q) lastFilesFetchedAt = Date.now();
        cachedProjectFiles = [...new Set([...files, ...(q ? cachedProjectFiles : [])])].slice(0, 80);
        results.files = [...recent, ...files, ...cachedProjectFiles];
        results.pending--;
        display();
      });
      if (q) void callLocalTool('office.project_context', { ...(root ? { project_root: root } : {}), skill_query: q, limit: 4 }).then(resp => {
        if (!fresh()) return;
        results.skills = (parseReceiptPayload(resp).matches || []).slice(0, 4).map(skillEntry);
        results.pending--;
        display();
      });
    }, 200);
  }

  function installComposerCommandListeners() {
    const composer = 'rich-textarea [contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]';
    document.addEventListener('keydown', e => {
      if (!mentionPopup || e.isComposing || e.keyCode === 229 || !e.target.closest?.(composer)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMentionMenu();
        return;
      }
      if (popupItems[popupActiveIdx].disabled) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        mentionPopup.children[popupActiveIdx].classList.remove('is-active');
        popupActiveIdx = (popupActiveIdx + (e.key === 'ArrowDown' ? 1 : -1) + popupItems.length) % popupItems.length;
        const active = mentionPopup.children[popupActiveIdx];
        active.classList.add('is-active');
        active.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        void popupItems[popupActiveIdx].onSelect();
      }
    }, true);

    const updateMenu = e => {
      if (e.isComposing || e.keyCode === 229) return;
      const editor = e.target.closest?.(composer);
      if (!editor) return;
      clearTimeout(mentionDebounceTimer);
      searchSeq++;
      const sel = window.getSelection();
      if (!sel.isCollapsed || sel.focusNode?.nodeType !== 3 || !editor.contains(sel.focusNode)) return closeMentionMenu();
      const before = sel.focusNode.textContent.slice(0, sel.focusOffset);
      const slashMatch = before.match(/(?:^|\n)\s*\/([a-zA-Z]{0,18})$/);
      if (slashMatch) return showSlashMenu(editor, slashMatch[1]);
      const atMatch = before.match(/(?:^|\s)@([^\s@]{0,36})$/);
      if (atMatch) return showMentionMenu(editor, atMatch[1]);
      closeMentionMenu();
    };
    document.addEventListener('input', updateMenu, true);
    document.addEventListener('compositionstart', closeMentionMenu, true);
    document.addEventListener('compositionend', updateMenu, true);
    document.addEventListener('focusout', e => {
      if (mentionPopup && e.target.closest?.(composer)) closeMentionMenu();
    }, true);
    document.addEventListener('keyup', e => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateMenu(e);
    }, true);

    document.addEventListener('click', e => {
      if (mentionPopup && !mentionPopup.contains(e.target)) closeMentionMenu();
    }, true);
  }

  installComposerCommandListeners();

  const layoutTargets = new Set();
  let layoutFrame = 0;
  function scheduleLayout() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      const targets = new Set(document.querySelectorAll('bard-sidenav, #gemini-office-mode-dock, input-area-v2, rich-textarea'));
      if (livePlan) {
        renderLivePlan();
        if (livePlan.history) targets.add(livePlan.history);
        if (livePlan.composer) targets.add(livePlan.composer);
        for (const card of document.querySelectorAll('.go-ide-card-wrap')) targets.add(card);
      }
      if (openDrawers.size) {
        if (workspaceToolbar) targets.add(workspaceToolbar);
        for (const { drawer } of openDrawers) targets.add(drawer);
      }
      for (const node of layoutTargets) {
        if (targets.has(node)) continue;
        dockLayoutObserver.unobserve(node);
        layoutTargets.delete(node);
      }
      for (const node of targets) {
        if (layoutTargets.has(node)) continue;
        dockLayoutObserver.observe(node);
        layoutTargets.add(node);
      }
      const hidden = document.getElementById(DOCK_ID)?.hidden;
      syncEditDockGeometry();
      if (hidden && !document.getElementById(DOCK_ID).hidden) renderEditDock();
      if (openDrawers.size) layoutDrawers();
      syncComposerOverlays();
    });
  }
  const dockLayoutObserver = new ResizeObserver(scheduleLayout);
  let initialHydrated = false;
  function syncWorkspaceAndDock() {
    const root = getActiveProjectRoot();
    const previous = editDockState.lastRoute;
    const routeChanged = location.pathname !== previous;
    const ws = globalThis.GeminiOfficeWorkspace;
    const projectId = ws?.loaded ? ws.projectId() : editDockState.projectId;
    const projectChanged = root !== editDockState.projectRoot || projectId !== editDockState.projectId;
    scheduleLayout();
    if (initialHydrated && !routeChanged && !projectChanged) return;
    const promoted = routeChanged && !projectChanged && isDraftChatRoute(previous) && !isDraftChatRoute(location.pathname) &&
      taskState.runId && globalThis.GeminiOfficeNative?.currentRouteRunId === taskState.runId;
    if (promoted) migrateTimelineRoute(previous, location.pathname);
    if (initialHydrated && !promoted) {
      closeDrawers();
      resetTask();
      ptyState.sessions = [];
      ptyState.selectedId = '';
      ptyState.logSessionId = '';
      ptyState.drafts.clear();
      ptyState.dom?.drawer.remove();
      ptyState.dom = null;
      editDockState.closePreview?.();
      editDockState.timeline = routeChanged ? loadSessionTimeline() : [];
      hudState.round = 0;
    }
    if (!taskState.runId) taskState.runId = editDockState.timeline.find(row => row.fromChat && row.runId)?.runId || '';
    initialHydrated = true;
    editDockState.lastRoute = location.pathname;
    editDockState.projectId = projectId;
    editDockState.projectRoot = root;
    editDockState.refreshSeq++;
    editDockState.previewSeq++;
    editDockState.loading = false;
    editDockState.files = [];
    editDockState.versions = [];
    editDockState.error = '';
    editDockState.notice = '';
    hudState.modifiedFiles.clear();
    hudState.projectRoot = root;
    stepDiffCache.clear();
    cachedProjectFiles = [];
    closeMentionMenu();
    clearTimeout(editDockState.refreshTimer);
    renderEditDock();
    queueTaskPaint();
    if (root || editDockState.timeline.length || !isDraftChatRoute()) void refreshEditHistory(true);
  }

  window.addEventListener('resize', scheduleLayout);
  document.addEventListener('gemini-office:route', syncWorkspaceAndDock);
  document.addEventListener('DOMContentLoaded', scheduleLayout, { once: true });
  globalThis.GeminiOfficeWorkspace?.onChange(syncWorkspaceAndDock);
  Promise.resolve(globalThis.GeminiOfficeWorkspace?.ready).then(syncWorkspaceAndDock);

  globalThis.GeminiOfficeIDE = {
    bindFloatingDrawer,
    updateTask,
    refreshLayout() { scheduleLayout(); queueTaskPaint(); },
    recordTaskStep,
    recordTaskReceipt,
    receiveDiagnostics,
    scheduleEditRefresh,
    openTaskDrawer: () => setTaskOpen(true),
    closeDrawers,
    askUserQuestion,
    requestInlineApproval,
    deriveSessionPattern,
    openDiffDrawer,
    openDiffViewer,
    refreshEditHistory,
    recordEditEvent,
    applyRollbackReceipt,
    executeLinearRollback,
    rollbackFromConversationRow,
    migrateTimelineRoute,
    updateHud,
    updatePlan,
    updatePtySessions,
    openTerminalDrawer,
    closeTerminalDrawer,
    setAgentMode
  };
})();
