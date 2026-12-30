// Minimalist & Dignified Settings UI for Subagent (Unified Engine Selector, 2-Step Vendor Setup,
// Edit Support, Per-Role Model Routing, Custom Markdown Subagents), Session Stability, External MCP,
// and a clean floating live progress pill. Zero innerHTML, zero emojis.
(() => {
  'use strict';
  if (globalThis.GeminiOfficeSubagentSettings) return;

  const VISION_MODEL_HINT_RE = /(?:^|[-_/.:])(?:vl|vision|gemini|gpt-4o|gpt-4\.1|claude-3|claude-sonnet-4|claude-opus-4|pixtral|qvq|qwen2\.5-vl|qwen-vl|internvl|minicpm-v)(?:$|[-_/.:0-9])/i;

  const ROLE_DEFS = Object.freeze([
    { key: 'executor', label: '全能工具托管' },
    { key: 'code', label: '代码实现' },
    { key: 'research', label: '调研探索' },
    { key: 'extract', label: '数据提取' },
    { key: 'verify', label: '审查验证' }
  ]);

  const VENDOR_PILLS = Object.freeze([
    { id: 'deepseek', label: 'DeepSeek' },
    { id: 'siliconflow', label: '硅基流动' },
    { id: 'openrouter', label: 'OpenRouter' },
    { id: 'ollama', label: '本地 Ollama' },
    { id: 'custom', label: '自定义接口' }
  ]);

  function el(tag, text = '', cls = '') {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  function makeBtn(label, onClick, cls = 'go-quiet') {
    const b = el('button', label, cls);
    b.type = 'button';
    b.onclick = async e => {
      e?.preventDefault?.();
      if (b.disabled) return;
      b.disabled = true;
      try { await onClick(b); } finally { b.disabled = false; }
    };
    return b;
  }

  function makeCheck(label, checked, onChange) {
    const row = el('label', '', 'go-check');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = Boolean(checked);
    box.onchange = () => onChange(box.checked);
    row.append(box, el('span', label));
    return [row, box];
  }

  function makeField(label, control) {
    const wrap = el('label', '', 'go-mod-field');
    wrap.append(el('span', label, 'go-mod-field-label'), control);
    return wrap;
  }

  function shortHost(url) {
    try { return new URL(url).host; } catch { return String(url || '').slice(0, 32); }
  }

  function activeProjectRoot() {
    try {
      const ws = globalThis.GeminiOfficeWorkspace;
      const pid = ws?.projectId?.() || '';
      const proj = pid ? ws?.get?.('project', pid) : null;
      return proj?.root || '';
    } catch {
      return '';
    }
  }

  function refreshNativeCatalogQuiet() {
    try {
      const fn = globalThis.GeminiOfficeNative?.discover;
      if (typeof fn === 'function') void Promise.resolve(fn(true)).catch(() => {});
    } catch {}
  }

  function sendSubagent(op, payload = {}) {
    if (!globalThis.chrome?.runtime?.sendMessage) {
      return Promise.resolve({ ok: false, error: '未连接' });
    }
    return chrome.runtime.sendMessage({ type: 'gemini-office:subagent', op, ...payload })
      .catch(err => ({ ok: false, error: String(err?.message || err) }));
  }

  // -------------------------------------------------------------------------
  // Floating Live Subagent Pill (event-woken adaptive polling, sleeps when idle)
  // -------------------------------------------------------------------------
  let liveBar = null;
  let liveTimer = null;
  let liveIdleRemaining = 0;
  let liveInFlight = false;
  let hadActiveSubagent = false;

  function scheduleNextLivePoll(delayMs = 2400) {
    if (liveTimer) clearTimeout(liveTimer);
    liveTimer = setTimeout(() => {
      liveTimer = null;
      void pollLiveMonitor();
    }, delayMs);
  }

  async function pollLiveMonitor() {
    if (liveInFlight) return;
    if (typeof document === 'undefined' || document.hidden || !liveBar?.isConnected) {
      if (hadActiveSubagent || liveIdleRemaining > 0) scheduleNextLivePoll(4000);
      return;
    }
    liveInFlight = true;
    try {
      const res = await sendSubagent('subagent_list_runs');
      const running = res?.ok && Array.isArray(res.runs)
        ? res.runs.filter(r => r && r.status === 'running')
        : [];
      try {
        globalThis.GeminiOfficeIDE?.updateHud?.({ activeSubagents: running.length });
      } catch {}
      if (!running.length) {
        liveBar.hidden = true;
        hadActiveSubagent = false;
        if (liveIdleRemaining > 0) {
          liveIdleRemaining--;
          scheduleNextLivePoll(2600);
        }
        return;
      }
      hadActiveSubagent = true;
      liveIdleRemaining = Math.max(liveIdleRemaining, 2);
      liveBar.hidden = false;
      liveBar.replaceChildren();
      for (const r of running.slice(0, 3)) {
        const row = el('div', '', 'go-subagent-pill-row');
        const dot = el('span', '', 'go-subagent-dot');
        const sec = Math.max(1, Math.round((Number(r.elapsed_ms) || 0) / 1000));
        const toolTag = r.current_tool ? ` · ${r.current_tool.replace(/^office\./, '')}` : '';
        const roundTag = Number(r.max_rounds) > 0 ? `${r.round || 1}/${r.max_rounds}` : `第 ${r.round || 1} 轮`;
        const text = el('span', `子代理 ${r.role} · ${roundTag}${toolTag} · ${sec}s`, 'go-subagent-pill-text');
        const cancelBtn = makeBtn('取消', async () => {
          await sendSubagent('subagent_cancel_run', { run_id: r.run_id });
          wakeLiveMonitor(2);
        }, 'go-subagent-pill-cancel');
        cancelBtn.title = '取消该子代理任务';
        row.append(dot, text, cancelBtn);
        liveBar.append(row);
      }
      scheduleNextLivePoll(2400);
    } finally {
      liveInFlight = false;
    }
  }

  function wakeLiveMonitor(burstPolls = 6) {
    ensureLiveMonitor();
    liveIdleRemaining = Math.max(liveIdleRemaining, Number(burstPolls) || 2);
    if (!liveBar?.isConnected) return;
    void pollLiveMonitor();
  }

  function ensureLiveMonitor() {
    if (liveBar || typeof document === 'undefined' || !document.body) return;
    liveBar = el('div', '', 'go-subagent-pill');
    liveBar.dataset.goUi = '';
    liveBar.hidden = true;
    document.body.append(liveBar);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && (hadActiveSubagent || liveIdleRemaining > 0)) {
        void pollLiveMonitor();
      }
    });
    // Single initial check on load (in case an async subagent survived a page reload), then sleeps if idle
    liveIdleRemaining = 0;
    scheduleNextLivePoll(1200);
  }

  // -------------------------------------------------------------------------
  // Section 1: 子代理（一栏直切引擎 + 两步极简接入 + 支持编辑 + 按角色分流 + 专属代理）
  // -------------------------------------------------------------------------
  function renderSubagentSection(container, notify, { mode = 'minimal' } = {}) {
    const sec = el('section', '', 'go-settings-group go-mod-section');
    sec.dataset.goSubagentCard = '1';

    const header = el('div', '', 'go-mod-head');
    header.append(el('h3', '子代理', 'go-settings-heading'));
    const headActions = el('div', '', 'go-mod-head-actions');
    const addToggleBtn = el('button', '+ 新增模型', 'go-quiet go-mod-link-btn');
    addToggleBtn.type = 'button';
    headActions.append(addToggleBtn);
    header.append(headActions);

    const body = el('div', '', 'go-mod-stack');
    body.append(el('div', '正在读取配置…', 'go-mod-muted'));
    sec.append(header, body);
    container.append(sec);

    let cfg = null;
    let customAgents = [];
    let loadErr = '';
    // Keep the live inputs only for this edit session, never in saved settings.
    let profileForm = null;
    let editingProfile = null; // null = creating new, object = editing existing profile
    let showCustomEndpoint = false;
    let activePresetId = 'deepseek';
    let rolePanelOpen = false;
    let agentPanelOpen = false;
    let editingAgent = null;
    let webModels = [];

    function openCreateForm() {
      editingProfile = null;
      activePresetId = 'deepseek';
      showCustomEndpoint = false;
      profileForm = renderProfileForm();
      addToggleBtn.textContent = '取消新增';
      renderBody();
    }

    function openEditForm(profile) {
      editingProfile = profile;
      const hitPreset = (cfg?.presets || []).find(ps => ps.preset_id !== 'custom' && ps.base_url === profile.base_url);
      activePresetId = hitPreset ? hitPreset.preset_id : 'custom';
      showCustomEndpoint = !hitPreset;
      profileForm = renderProfileForm();
      addToggleBtn.textContent = '取消编辑';
      renderBody();
    }

    addToggleBtn.onclick = async () => {
      if (profileForm) {
        profileForm = null;
        editingProfile = null;
        addToggleBtn.textContent = '+ 新增模型';
        renderBody();
        return;
      }
      if (!cfg) await load();
      if (cfg && !profileForm) openCreateForm();
    };

    async function load(manual = false) {
      loadErr = '';
      const [res, agentsRes, menu] = await Promise.all([
        sendSubagent('subagent_get_config'),
        sendSubagent('subagent_list_custom_agents', { project_root: activeProjectRoot() }),
        globalThis.GeminiOfficeWorkspace.context.listWebModels()
      ]);
      if (!res?.ok) {
        loadErr = res?.error || '未连接本机服务';
        renderBody();
        return;
      }
      cfg = res;
      webModels = menu.models;
      if (manual === true) notify(menu.source === 'current_only' ? '未读到模型菜单，请等网页加载后再刷新' : `已同步 ${webModels.length} 个网页端模型`);
      customAgents = Array.isArray(agentsRes?.agents) ? agentsRes.agents : [];
      renderBody();
    }

    function buildWebModelPicker(onSave) {
      const webModelWrap = el('div', '', 'go-mod-inline-row');
      const webModelSel = el('select');
      webModelSel.style.flex = '1';
      webModelSel.style.minWidth = '0';

      const { modesMatch } = globalThis.GeminiOfficeWorkspace.context;
      const matching = webModels.filter(m => modesMatch(m.value, cfg.web_flash_model) || modesMatch(m.title, cfg.web_flash_model));
      const selected = matching.length === 1 && !matching[0].disabled && matching[0];
      webModelSel.disabled = webModels.every(m => m.disabled);
      if (!selected) {
        const note = el('option', cfg.web_flash_model
          ? '已设 ' + cfg.web_flash_model + '（当前页面不可用）'
          : '未指定（网页子代理默认 Flash，蜂群跟随主对话）');
        note.value = '';
        note.disabled = note.selected = true;
        webModelSel.append(note);
      }
      for (const m of webModels) {
        const o = el('option', m.disabled ? m.label + '（已锁定）' : m.label);
        o.value = m.value;
        o.disabled = m.disabled;
        o.selected = m === selected;
        webModelSel.append(o);
      }
      webModelSel.onchange = () => onSave(webModelSel.value);

      const refreshWebBtn = makeBtn('刷新', () => load(true), 'go-quiet go-mod-compact-btn');
      refreshWebBtn.title = '重新读取当前网页可选模型';
      webModelWrap.append(webModelSel, refreshWebBtn);
      return { wrap: webModelWrap, select: webModelSel };
    }

    function renderProfileForm() {
      const form = el('div', '', 'go-mod-form');
      const presets = cfg.presets || [];
      const isEditing = Boolean(editingProfile);

      const formHead = el('div', '', 'go-mod-item-top');
      formHead.style.justifyContent = 'space-between';
      formHead.append(
        el('span', isEditing ? `编辑模型 · ${editingProfile.name}` : '接入自定义模型接口', 'go-mod-item-title')
      );
      form.append(formHead);

      // Step 1: Clean vendor segmented pills
      const vendorBar = el('div', '', 'go-seg go-seg-wrap');
      const nameIn = el('input');
      nameIn.placeholder = '显示名称（可留空自动生成）';
      const urlIn = el('input');
      urlIn.placeholder = '接口地址 Base URL (https://.../v1)';
      const keyIn = el('input');
      keyIn.type = 'password';
      const modelIn = el('input');
      modelIn.placeholder = '模型标识 (例如 deepseek-chat)';
      modelIn.style.flex = '1';

      const [tWrap, tBox] = makeCheck('原生工具调用 (Function Calling)', true, () => {});
      const [vWrap, vBox] = makeCheck('图像/视觉输入支持', false, () => {});

      const endpointFold = el('div', '', 'go-mod-stack');
      const toggleEndpointBtn = el('button', '', 'go-mod-text-btn');
      toggleEndpointBtn.type = 'button';

      const syncEndpointVisibility = () => {
        const forceVisible = activePresetId === 'custom' || showCustomEndpoint;
        endpointFold.hidden = !forceVisible;
        toggleEndpointBtn.hidden = activePresetId === 'custom';
        toggleEndpointBtn.setAttribute('aria-expanded', String(forceVisible));
        toggleEndpointBtn.textContent = forceVisible
          ? '隐藏接口地址与名称'
          : `接口：${shortHost(urlIn.value) || '默认官方地址'}（点击修改地址或名称）`;
      };
      toggleEndpointBtn.onclick = () => {
        showCustomEndpoint = !showCustomEndpoint;
        syncEndpointVisibility();
      };

      const applyPreset = presetId => {
        activePresetId = presetId;
        for (const b of vendorBar.querySelectorAll('button')) {
          b.classList.toggle('is-active', b.dataset.vendor === presetId);
          b.setAttribute('aria-pressed', String(b.dataset.vendor === presetId));
        }
        const hit = presets.find(x => x.preset_id === presetId);
        if (hit && !isEditing) {
          nameIn.value = presetId === 'custom' ? '' : hit.name;
          urlIn.value = presetId === 'custom' ? '' : hit.base_url;
          modelIn.value = presetId === 'custom' ? '' : hit.model;
          tBox.checked = hit.supports_tools !== false;
          vBox.checked = Boolean(hit.supports_vision) || VISION_MODEL_HINT_RE.test(modelIn.value);
          keyIn.placeholder = hit.requires_key === false ? 'API Key（本地服务可留空）' : '粘贴 API Key（Windows DPAPI 本机加密存储）';
        }
        syncEndpointVisibility();
      };

      for (const vp of VENDOR_PILLS) {
        const btn = el('button', vp.label, 'go-seg-btn' + (vp.id === activePresetId ? ' is-active' : ''));
        btn.type = 'button';
        btn.dataset.vendor = vp.id;
        btn.setAttribute('aria-pressed', String(vp.id === activePresetId));
        btn.onclick = () => applyPreset(vp.id);
        vendorBar.append(btn);
      }

      if (isEditing) {
        nameIn.value = editingProfile.name || '';
        urlIn.value = editingProfile.base_url || '';
        modelIn.value = editingProfile.model || '';
        tBox.checked = editingProfile.supports_tools !== false;
        vBox.checked = Boolean(editingProfile.supports_vision);
        keyIn.placeholder = editingProfile.has_api_key
          ? `已加密保存 (${editingProfile.api_key_masked || '****'})，留空则保持原密钥`
          : 'API Key（留空表示无密钥）';
      } else {
        applyPreset(activePresetId);
      }

      endpointFold.append(
        makeField('接口地址 (Base URL)', urlIn),
        makeField('档案名称', nameIn)
      );
      syncEndpointVisibility();

      // Auto-detect vision capability when typing/picking model name
      modelIn.oninput = () => {
        if (VISION_MODEL_HINT_RE.test(modelIn.value.trim())) {
          vBox.checked = true;
        }
      };

      const apiModelSel = el('select');
      apiModelSel.hidden = true;
      apiModelSel.onchange = () => {
        if (apiModelSel.value) {
          modelIn.value = apiModelSel.value;
          if (VISION_MODEL_HINT_RE.test(apiModelSel.value)) vBox.checked = true;
        }
      };

      const modelRow = el('div', '', 'go-mod-inline-row');
      const fetchModelsBtn = makeBtn('拉取模型', async () => {
        const r = await sendSubagent('subagent_list_api_models', {
          ...(isEditing ? { id: editingProfile.id } : {}),
          base_url: urlIn.value.trim(),
          api_key: keyIn.value.trim()
        });
        if (!r?.ok || !Array.isArray(r.models) || !r.models.length) {
          notify(r?.error || '未能从该接口拉取模型列表，可直接手动输入模型名');
          return;
        }
        apiModelSel.replaceChildren();
        apiModelSel.append(el('option', `从已拉取的 ${r.models.length} 个模型中选择…`));
        for (const id of r.models) {
          const o = el('option', id);
          o.value = id;
          apiModelSel.append(o);
        }
        apiModelSel.hidden = false;
        if (!modelIn.value.trim()) {
          modelIn.value = r.models[0];
          if (VISION_MODEL_HINT_RE.test(modelIn.value)) vBox.checked = true;
        }
        notify(`已拉取 ${r.models.length} 个可用模型`);
      }, 'go-quiet go-mod-compact-btn');
      modelRow.append(modelIn, fetchModelsBtn);

      const optRow = el('div', '', 'go-mod-checks');
      optRow.append(tWrap, vWrap);

      const btnRow = el('div', '', 'go-actions');
      btnRow.append(
        makeBtn('保存并启用', async () => {
          const cleanUrl = urlIn.value.trim();
          const cleanModel = modelIn.value.trim();
          if (!cleanUrl || !cleanModel) {
            notify('请填写接口地址和模型标识');
            return;
          }
          const isFirstProfile = !(cfg.profiles && cfg.profiles.length);
          const r = await sendSubagent('subagent_upsert_profile', {
            ...(isEditing ? { id: editingProfile.id } : {}),
            name: nameIn.value.trim() || cleanModel,
            base_url: cleanUrl,
            model: cleanModel,
            api_key: keyIn.value.trim(),
            supports_tools: tBox.checked,
            supports_vision: vBox.checked,
            set_default: true,
            default_backend: 'auto',
            ...(isFirstProfile ? { use_for_compaction: true } : {})
          });
          if (!r?.ok) {
            notify(r?.error || '保存失败');
            return;
          }
          cfg = r.config;
          if (profileForm === form) {
            profileForm = null;
            editingProfile = null;
            addToggleBtn.textContent = '+ 新增模型';
          }
          renderBody();
          const ping = await sendSubagent('subagent_test_profile', { id: r.profile.id });
          notify(ping?.ok
            ? `已启用 ${r.profile.name}（连通 ${ping.elapsed_ms}ms）`
            : `已保存 ${r.profile.name}（连通校验提示：${ping?.error || '请检查密钥或网络'}）`);
        }, 'go-primary'),
        makeBtn('仅测试', async () => {
          const t = await sendSubagent('subagent_test_profile', {
            ...(isEditing ? { id: editingProfile.id } : {}),
            base_url: urlIn.value.trim(),
            model: modelIn.value.trim(),
            api_key: keyIn.value.trim(),
            supports_tools: tBox.checked
          });
          notify(t?.ok ? `连通正常 (${t.elapsed_ms}ms)` : `连接失败：${t?.error || ''}`);
        }),
        makeBtn('取消', async () => {
          profileForm = null;
          editingProfile = null;
          addToggleBtn.textContent = '+ 新增模型';
          renderBody();
        })
      );

      form.append(
        vendorBar,
        toggleEndpointBtn,
        endpointFold,
        makeField('接口密钥 (API Key)', keyIn),
        makeField('模型名称', modelRow),
        apiModelSel,
        optRow,
        btnRow
      );
      return form;
    }

    function renderRoleRoutingPanel(profiles) {
      const wrap = el('div', '', 'go-mod-subpanel');
      const roleMap = cfg.role_profiles || {};
      const grid = el('div', '', 'go-mod-grid-2');
      for (const rd of ROLE_DEFS) {
        const sel = el('select');
        const optInherit = el('option', '跟随当前引擎');
        optInherit.value = '';
        const optWeb = el('option', '网页端模型 (免费)');
        optWeb.value = 'web_flash';
        sel.append(optInherit, optWeb);
        for (const p of profiles) {
          const o = el('option', `${p.name} (${p.model})`);
          o.value = p.id;
          sel.append(o);
        }
        sel.value = roleMap[rd.key] || '';
        sel.onchange = async () => {
          const r = await sendSubagent('subagent_save_config', {
            role_profiles: { [rd.key]: sel.value }
          });
          if (r?.ok) {
            cfg = r;
            notify(`已更新「${rd.label}」模型路由`);
          }
        };
        grid.append(makeField(rd.label, sel));
      }
      wrap.append(
        el('div', '可为不同子任务指派专属模型（例如调研走轻量高速模型，编码与审查走强推理模型）。', 'go-mod-muted'),
        grid
      );
      return wrap;
    }

    function renderCustomAgentsPanel(profiles) {
      const wrap = el('div', '', 'go-mod-subpanel');
      const topRow = el('div', '', 'go-mod-item-top');
      topRow.style.justifyContent = 'space-between';
      topRow.append(
        el('span', '定义在 .gemini/agents/*.md，主模型可通过 role 或 agent 名称直接委派。', 'go-mod-muted'),
        makeBtn(editingAgent ? '收起' : '+ 新建角色', async () => {
          editingAgent = editingAgent ? null : { slug: '', name: '', role: 'research', profile: '', workspace: 'inherit', prompt: '' };
          renderBody();
        }, 'go-quiet go-mod-compact-btn')
      );
      wrap.append(topRow);

      if (customAgents.length) {
        const list = el('div', '', 'go-mod-list');
        for (const ag of customAgents) {
          const item = el('div', '', 'go-mod-item go-mod-item-compact');
          const row = el('div', '', 'go-mod-item-row');
          const info = el('div', '', 'go-mod-item-info');
          const head = el('div', '', 'go-mod-item-top');
          head.append(
            el('span', ag.name || ag.slug, 'go-mod-item-title'),
            el('span', ag.scope === 'project' ? '项目' : '全局', 'go-badge'),
            el('span', ag.role, 'go-badge')
          );
          if (ag.workspace === 'worktree') head.append(el('span', 'Worktree 隔离', 'go-badge'));
          info.append(head);
          if (ag.description) info.append(el('div', ag.description, 'go-mod-item-sub'));

          const acts = el('div', '', 'go-mod-inline-acts');
          acts.append(
            makeBtn('编辑', async () => {
              editingAgent = { ...ag };
              renderBody();
            }, 'go-mod-text-btn'),
            makeBtn('删除', async () => {
              const r = await sendSubagent('subagent_delete_custom_agent', {
                slug: ag.slug,
                scope: ag.scope,
                project_root: activeProjectRoot()
              });
              if (r?.ok) {
                customAgents = Array.isArray(r.agents) ? r.agents : [];
                notify(`已删除子代理角色 ${ag.slug}`);
                renderBody();
              }
            }, 'go-mod-text-btn is-danger')
          );
          row.append(info, acts);
          item.append(row);
          list.append(item);
        }
        wrap.append(list);
      }

      if (editingAgent) {
        const af = el('div', '', 'go-mod-form');
        const g2 = el('div', '', 'go-mod-grid-2');
        const slugIn = el('input');
        slugIn.placeholder = '角色标识 (如 security-audit)';
        slugIn.value = editingAgent.slug || '';
        const roleSel = el('select');
        for (const rd of ROLE_DEFS) {
          const o = el('option', `${rd.label} (${rd.key})`);
          o.value = rd.key;
          if (rd.key === (editingAgent.role || 'research')) o.selected = true;
          roleSel.append(o);
        }
        g2.append(makeField('角色标识', slugIn), makeField('基础权限模板', roleSel));

        const gModel = el('div', '', 'go-mod-grid-2');
        const profSel = el('select');
        profSel.append(el('option', '跟随默认路由'));
        profSel.firstChild.value = '';
        for (const p of profiles) {
          const o = el('option', `${p.name} (${p.model})`);
          o.value = p.id;
          if (p.id === editingAgent.profile) o.selected = true;
          profSel.append(o);
        }
        const scopeSel = el('select');
        const projRoot = activeProjectRoot();
        scopeSel.append(el('option', '全局 (~/.gemini/agents)'));
        scopeSel.firstChild.value = 'global';
        if (projRoot) {
          const po = el('option', '当前项目 (.gemini/agents)');
          po.value = 'project';
          if (editingAgent.scope === 'project') po.selected = true;
          scopeSel.append(po);
        }
        gModel.append(makeField('指定模型', profSel), makeField('保存范围', scopeSel));

        const descIn = el('input');
        descIn.placeholder = '一句话职责说明';
        descIn.value = editingAgent.description || '';

        const promptArea = el('textarea');
        promptArea.rows = 3;
        promptArea.placeholder = '专属系统提示词（关注重点、输出格式、禁止事项等）';
        promptArea.value = editingAgent.prompt || '';

        const [wtWrap, wtBox] = makeCheck('写代码时启用 Git Worktree 独立分支隔离', editingAgent.workspace === 'worktree', () => {});

        const saveRow = el('div', '', 'go-actions');
        saveRow.append(
          makeBtn('保存角色', async () => {
            const r = await sendSubagent('subagent_save_custom_agent', {
              slug: slugIn.value.trim(),
              name: slugIn.value.trim(),
              description: descIn.value.trim(),
              role: roleSel.value,
              profile: profSel.value,
              scope: scopeSel.value,
              workspace: wtBox.checked ? 'worktree' : 'inherit',
              prompt: promptArea.value.trim(),
              project_root: projRoot
            });
            if (!r?.ok) {
              notify(r?.error || '保存角色失败');
              return;
            }
            customAgents = Array.isArray(r.agents) ? r.agents : [];
            editingAgent = null;
            notify(`已保存专属子代理 ${r.slug}`);
            renderBody();
          }, 'go-primary'),
          makeBtn('取消', async () => {
            editingAgent = null;
            renderBody();
          })
        );
        af.append(g2, gModel, makeField('职责摘要', descIn), makeField('系统提示词', promptArea), wtWrap, saveRow);
        wrap.append(af);
      }
      return wrap;
    }

    function renderBody() {
      addToggleBtn.setAttribute('aria-expanded', String(Boolean(profileForm)));
      body.replaceChildren();
      if (!cfg) {
        const errRow = el('div', '', 'go-actions');
        errRow.append(el('span', loadErr || '未连接本机服务', 'go-mod-muted'), makeBtn('重试', load));
        body.append(errRow);
        return;
      }

      const profiles = cfg.profiles || [];
      const enabledProfiles = profiles.filter(p => p.enabled !== false);
      const activeProfile = (cfg.default_backend !== 'web_flash' && enabledProfiles.length)
        ? (enabledProfiles.find(p => p.id === cfg.default_profile) || enabledProfiles[0])
        : null;
      const toolCapableProfiles = enabledProfiles.filter(p => p.supports_tools !== false);
      const effectiveToolExec = (cfg.tool_executor_profile && enabledProfiles.find(p => p.id === cfg.tool_executor_profile))
        || (activeProfile && activeProfile.supports_tools !== false ? activeProfile : null)
        || toolCapableProfiles[0]
        || enabledProfiles[0]
        || null;

      // 1. Default Engine + Dedicated Tool-Calling Model Selector
      const engineRow = el('div', '', 'go-mod-engine-bar');
      const engineSel = el('select');
      const webOpt = el('option', '网页端模型（免费 · 后台标签页）');
      webOpt.value = '__web_flash__';
      if (!activeProfile) webOpt.selected = true;
      engineSel.append(webOpt);

      for (const p of enabledProfiles) {
        const o = el('option', `${p.name} · ${p.model}`);
        o.value = `profile:${p.id}`;
        if (activeProfile && activeProfile.id === p.id) o.selected = true;
        engineSel.append(o);
      }

      engineSel.onchange = async () => {
        const val = engineSel.value;
        if (val === '__web_flash__') {
          const r = await sendSubagent('subagent_save_config', { default_backend: 'web_flash' });
          if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); notify('默认兜底引擎已切换为网页端模型'); renderBody(); }
        } else if (val.startsWith('profile:')) {
          const pid = val.slice(8);
          const r = await sendSubagent('subagent_save_config', {
            default_backend: 'auto',
            default_profile: pid
          });
          if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); notify('已更新默认兜底引擎'); renderBody(); }
        }
      };

      if (enabledProfiles.length > 0) {
        const routeGrid = el('div', '', 'go-mod-grid-2');
        const toolExecSel = el('select');
        const autoToolOpt = el('option', effectiveToolExec ? `自动 (${effectiveToolExec.name})` : '自动跟随并发池');
        autoToolOpt.value = '';
        if (!cfg.tool_executor_profile) autoToolOpt.selected = true;
        toolExecSel.append(autoToolOpt);
        for (const p of enabledProfiles) {
          const tag = p.supports_tools !== false ? '' : ' [JSON回退]';
          const o = el('option', `${p.name} · ${p.model}${tag}`);
          o.value = p.id;
          if (cfg.tool_executor_profile === p.id) o.selected = true;
          toolExecSel.append(o);
        }
        toolExecSel.onchange = async () => {
          const r = await sendSubagent('subagent_save_config', {
            tool_executor_profile: toolExecSel.value
          });
          if (r?.ok) {
            cfg = r;
            refreshNativeCatalogQuiet();
            notify(toolExecSel.value ? '已指定工具调用模型' : '工具调用已设为自动跟随并发池');
            renderBody();
          }
        };
        routeGrid.append(
          makeField('默认兜底引擎', engineSel),
          makeField('工具调用指定模型', toolExecSel)
        );
        engineRow.append(routeGrid);

        // Anti-429 Web Tool-Calling Offload Segmented Control
        const offloadMode = cfg.tool_offload_mode || 'smart';
        const offloadSeg = el('div', '', 'go-seg go-seg-fill');
        const offloadOpts = [
          { value: 'off', label: '不强制托管', desc: '由网页端主模型自行决定直接调工具还是派子代理' },
          { value: 'smart', label: '多步自动托管', desc: '推荐：预计 ≥3 步或网页连调 ≥5 轮工具自动转交指定工具模型后台无头执行' },
          { value: 'strict', label: '全量工具托管', desc: '防崩最强：网页主模型仅负责规划与答复，工具链一律交由工具模型无头跑完几十轮' }
        ];
        for (const opt of offloadOpts) {
          const b = el('button', opt.label, 'go-seg-btn' + (offloadMode === opt.value ? ' is-active' : ''));
          b.type = 'button';
          b.title = opt.desc;
          b.onclick = async () => {
            if (offloadMode === opt.value) return;
            const r = await sendSubagent('subagent_save_config', { tool_offload_mode: opt.value });
            if (r?.ok) {
              cfg = r;
              refreshNativeCatalogQuiet();
              notify(`网页防报错工具托管：已切换为「${opt.label}」`);
              renderBody();
            }
          };
          offloadSeg.append(b);
        }
        engineRow.append(makeField('网页防报错工具托管（避免网页连续调几十次工具崩溃）', offloadSeg));
      } else {
        engineRow.append(makeField('默认引擎', engineSel));
      }

      // Show web model picker inline when using web_flash (or in full view)
      if (!activeProfile || mode === 'full') {
        const webPicker = buildWebModelPicker(async nextWebModel => {
          const r = await sendSubagent('subagent_save_config', { web_flash_model: nextWebModel });
          if (!r?.ok) {
            notify(r?.error || '网页模型保存失败');
            renderBody();
            return;
          }
          cfg = r;
          refreshNativeCatalogQuiet();
          notify('已更新网页子代理和蜂群模型');
          renderBody();
        });
        engineRow.append(makeField('网页端模型选择', webPicker.wrap));
      }
      body.append(engineRow);

      // 2. Add/Edit Form (when open)
      if (profileForm) body.append(profileForm);

      // 3. Multi-Engine Active Pool List (simultaneous enable, pause/resume, set default, set tool model, failover)
      if (profiles.length && !profileForm) {
        const poolHeader = el('div', '', 'go-mod-muted');
        poolHeader.textContent = enabledProfiles.length > 1
          ? `多模型并发池（已同时启用 ${enabledProfiles.length}/${profiles.length} · 支持按任务并发与故障自动顺延切换）`
          : `模型池（已启用 ${enabledProfiles.length}/${profiles.length}）`;
        body.append(poolHeader);

        const list = el('div', '', 'go-mod-list');
        for (const p of profiles) {
          const isEnabled = p.enabled !== false;
          const isDefault = Boolean(isEnabled && activeProfile && activeProfile.id === p.id);
          const isToolExec = Boolean(isEnabled && effectiveToolExec && effectiveToolExec.id === p.id);
          const card = el('div', '', 'go-mod-item go-mod-profile-card' + ((isDefault || isToolExec) ? ' is-active-profile' : '') + (!isEnabled ? ' is-paused-profile' : ''));

          // Top tier: Title + Subtitle on left, Apple enable/pause switch on right
          const headRow = el('div', '', 'go-mod-profile-head');
          const info = el('div', '', 'go-mod-profile-main');
          const top = el('div', '', 'go-mod-item-top');
          const dot = el('span', '', 'go-status-dot' + (isEnabled ? ' is-online' : ''));
          const title = el('span', p.name, 'go-mod-profile-title');
          title.title = p.name;
          top.append(dot, title);
          if (!isEnabled) {
            top.append(el('span', '已暂停', 'go-badge'));
          } else {
            if (isDefault) top.append(el('span', '默认', 'go-badge is-accent-badge'));
            if (isToolExec) top.append(el('span', '工具托管', 'go-badge is-accent-badge'));
            if (p.supports_vision) top.append(el('span', '视觉', 'go-badge'));
          }
          const subText = `${p.model} · ${shortHost(p.base_url)}`;
          const sub = el('div', subText, 'go-mod-item-sub');
          sub.title = `${p.model} (${p.base_url})`;
          info.append(top, sub);

          const sw = el('button', '', 'go-apple-switch' + (isEnabled ? ' is-on' : ''));
          sw.type = 'button';
          sw.setAttribute('role', 'switch');
          sw.setAttribute('aria-checked', String(isEnabled));
          sw.setAttribute('aria-label', `${isEnabled ? '暂停' : '启用'} · ${p.name}`);
          sw.title = isEnabled ? '已启用（点击暂停参与并发池）' : '已暂停（点击启用加入并发池）';
          sw.append(el('span', '', 'go-apple-switch-thumb'));
          sw.onclick = async e => {
            e.preventDefault();
            if (sw.disabled) return;
            sw.disabled = true;
            try {
              const r = await sendSubagent('subagent_set_profile_enabled', { id: p.id, enabled: !isEnabled });
              if (r?.ok) {
                cfg = r;
                refreshNativeCatalogQuiet();
                notify(!isEnabled ? `已启用 ${p.name} 加入并发池` : `已暂停 ${p.name}`);
                renderBody();
              }
            } finally {
              sw.disabled = false;
            }
          };

          headRow.append(info, sw);

          // Bottom tier: Left role assignment buttons, Right manage actions
          const footRow = el('div', '', 'go-mod-profile-foot');
          const leftActs = el('div', '', 'go-mod-inline-acts');
          if (isEnabled && !isDefault) {
            leftActs.append(makeBtn('设为默认', async () => {
              const r = await sendSubagent('subagent_save_config', {
                default_backend: 'auto',
                default_profile: p.id
              });
              if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); notify(`已将 ${p.name} 设为默认引擎`); renderBody(); }
            }, 'go-mod-text-btn is-accent'));
          }
          if (isEnabled && !isToolExec && p.supports_tools !== false) {
            leftActs.append(makeBtn('设为工具模型', async () => {
              const r = await sendSubagent('subagent_save_config', {
                tool_executor_profile: p.id
              });
              if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); notify(`已将 ${p.name} 设为工具调用指定模型`); renderBody(); }
            }, 'go-mod-text-btn is-accent'));
          }

          const rightActs = el('div', '', 'go-mod-inline-acts go-mod-profile-right-acts');
          rightActs.append(
            makeBtn('测试', async () => {
              const t = await sendSubagent('subagent_test_profile', { id: p.id });
              notify(t?.ok ? `连通 (${t.elapsed_ms}ms)` : `失败：${t?.error || ''}`);
            }, 'go-mod-text-btn'),
            makeBtn('编辑', async () => openEditForm(p), 'go-mod-text-btn'),
            makeBtn('删除', async () => {
              const r = await sendSubagent('subagent_delete_profile', { id: p.id });
              if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); notify(`已移除 ${p.name}`); renderBody(); }
            }, 'go-mod-text-btn is-danger')
          );

          footRow.append(leftActs, rightActs);
          card.append(headRow, footRow);
          list.append(card);
        }
        body.append(list);
      }

      // 4. Compact footer controls: Compaction toggle + Role Routing & Custom Agents links
      const footBar = el('div', '', 'go-mod-footbar');
      const checksRow = el('div', '', 'go-mod-checks');
      if (profiles.length > 0 || mode === 'full') {
        const [cmpWrap] = makeCheck('使用自定义子代理后台生成换段摘要', Boolean(cfg.use_for_compaction), async v => {
          const r = await sendSubagent('subagent_save_config', { use_for_compaction: v });
          if (r?.ok) { cfg = r; notify(v ? '已开启无头换段摘要加速' : '已切换为网页端生成摘要'); }
        });
        checksRow.append(cmpWrap);
      }
      if (mode === 'full') {
        const [fbWrap] = makeCheck('接口异常时自动回退网页模型', cfg.fallback_to_web_flash !== false, async v => {
          const r = await sendSubagent('subagent_save_config', { fallback_to_web_flash: v });
          if (r?.ok) { cfg = r; notify('已保存回退策略'); }
        });
        checksRow.append(fbWrap);
      }
      if (checksRow.childElementCount) footBar.append(checksRow);

      const advLinks = el('div', '', 'go-mod-adv-links');
      footBar.append(advLinks);
      body.append(footBar);

      // A disclosure only changes its own panel. Keep focus and sibling drafts intact.
      function addDisclosure(label, open, render, remember) {
        const button = el('button', label, 'go-mod-text-btn');
        button.type = 'button';
        const slot = el('div');
        const sync = () => {
          button.setAttribute('aria-expanded', String(open));
          button.classList.toggle('is-accent', open);
          slot.hidden = !open;
          if (open && !slot.firstChild) slot.append(render(profiles));
        };
        button.onclick = () => {
          open = !open;
          remember(open);
          sync();
        };
        sync();
        advLinks.append(button);
        body.append(slot);
      }

      const configuredRolesCount = Object.keys(cfg.role_profiles || {}).filter(k => cfg.role_profiles[k]).length;
      if (profiles.length > 0) {
        const label = configuredRolesCount ? `按角色分派模型 (${configuredRolesCount})` : '按角色分派模型';
        addDisclosure(label, rolePanelOpen, renderRoleRoutingPanel, open => { rolePanelOpen = open; });
      }
      const agLabel = customAgents.length ? `专属子代理角色 (${customAgents.length})` : '专属子代理角色';
      addDisclosure(agLabel, agentPanelOpen, renderCustomAgentsPanel, open => { agentPanelOpen = open; });
    }

    void load();
  }

  // -------------------------------------------------------------------------
  // Section 2: 会话稳定与 DOM 诊断（完整视图或高级折叠区内使用）
  // -------------------------------------------------------------------------
  function renderStabilitySection(container, notify, { compactDiagnosticsOnly = false } = {}) {
    const R = globalThis.GeminiOfficeResilience;
    if (!R) return;
    const sec = el('section', '', 'go-settings-group go-mod-section');
    sec.dataset.goResilienceCard = '1';
    sec.append(el('h3', compactDiagnosticsOnly ? '页面选择器与传输策略' : '会话稳定', 'go-settings-heading'));

    const cfg = R.getConfig();
    const stack = el('div', '', 'go-mod-stack');

    if (!compactDiagnosticsOnly) {
      const profileSel = el('select');
      for (const p of Object.values(R.PROFILES)) {
        const o = el('option', p.label);
        o.value = p.id;
        if (p.id === cfg.profile) o.selected = true;
        profileSel.append(o);
      }
      profileSel.onchange = () => {
        const next = R.setConfig({ profile: profileSel.value });
        notify(`已切换换段策略：${R.PROFILES[next.profile]?.label || next.profile}`);
      };
      stack.append(makeField('换段策略', profileSel));
    }

    const checksRow = el('div', '', 'go-mod-checks');
    const [paceWrap] = makeCheck('自适应发包节流', cfg.pacingEnabled, v => R.setConfig({ pacingEnabled: v }));
    const [pruneWrap] = makeCheck('自动释放历史折叠 DOM', cfg.domPruneEnabled, v => R.setConfig({ domPruneEnabled: v }));
    const [econWrap, econBox] = makeCheck('省流紧凑回执', true, async v => {
      const r = await sendSubagent('subagent_save_config', { economy_receipts: v });
      if (r?.ok) notify(v ? '已开启紧凑回执' : '已切换为完整回执');
    });
    void sendSubagent('subagent_get_config').then(r => {
      if (r?.ok && typeof r.economy_receipts === 'boolean') econBox.checked = r.economy_receipts;
    });
    checksRow.append(paceWrap, pruneWrap, econWrap);

    let ovOpen = false;
    const ovBox = el('div', '', 'go-mod-form');
    ovBox.hidden = true;
    const ovArea = el('textarea');
    ovArea.rows = 3;
    ovArea.placeholder = '{"editor": "..."}';
    const curOv = globalThis.GeminiOfficeWorkspace?.getSelectorOverrides?.() || {};
    if (Object.keys(curOv).length) ovArea.value = JSON.stringify(curOv, null, 2);
    const ovActs = el('div', '', 'go-actions');
    ovActs.append(
      makeBtn('保存覆写', async () => {
        const raw = ovArea.value.trim();
        let parsed = {};
        if (raw) {
          try { parsed = JSON.parse(raw); } catch { notify('JSON 格式无效'); return; }
        }
        globalThis.GeminiOfficeWorkspace?.setSelectorOverrides?.(parsed);
        notify('已保存选择器覆写，刷新页面生效');
      }, 'go-primary'),
      makeBtn('清空', async () => {
        ovArea.value = '';
        globalThis.GeminiOfficeWorkspace?.setSelectorOverrides?.({});
        notify('已清空选择器覆写');
      })
    );
    ovBox.append(ovArea, ovActs);

    const acts = el('div', '', 'go-actions');
    acts.append(
      makeBtn('页面 DOM 体检', async () => {
        const h = globalThis.GeminiOfficeWorkspace?.checkSelectorHealth?.();
        if (!h) { notify('当前页面环境不可用'); return; }
        notify(h.ok ? '核心页面选择器全部正常' : `缺失选择器：${h.missingCritical.join(', ')}`);
      }),
      makeBtn('选择器应急覆写', async () => {
        ovOpen = !ovOpen;
        ovBox.hidden = !ovOpen;
      })
    );

    stack.append(checksRow, acts, ovBox);
    sec.append(stack);
    container.append(sec);
  }

  // -------------------------------------------------------------------------
  // Section 3: 外部 MCP 服务管理
  // -------------------------------------------------------------------------
  function renderExternalMcpSection(container, notify) {
    const sec = el('section', '', 'go-settings-group go-mod-section');
    sec.dataset.goExtMcpCard = '1';

    const header = el('div', '', 'go-mod-head');
    header.append(el('h3', '外部 MCP 服务', 'go-settings-heading'));
    const addBtn = el('button', '+ 添加服务', 'go-quiet go-mod-link-btn');
    addBtn.type = 'button';
    header.append(addBtn);

    const body = el('div', '', 'go-mod-stack');
    body.append(el('div', '加载中…', 'go-mod-muted'));
    sec.append(header, body);
    container.append(sec);

    let cfg = null;
    let loadErr = '';
    let formOpen = false;

    addBtn.onclick = () => {
      formOpen = !formOpen;
      addBtn.textContent = formOpen ? '收起' : '+ 添加服务';
      if (!cfg) { void load(); return; }
      renderBody();
    };

    async function load() {
      loadErr = '';
      const res = await sendSubagent('ext_mcp_get_config');
      if (!res?.ok) {
        loadErr = res?.error || '未连接本机服务';
        renderBody();
        return;
      }
      cfg = res;
      renderBody();
    }

    function renderBody() {
      body.replaceChildren();
      if (!cfg) {
        const errRow = el('div', '', 'go-actions');
        errRow.append(el('span', loadErr || '未连接本机服务', 'go-mod-muted'), makeBtn('重试', load));
        body.append(errRow);
        return;
      }

      const [enWrap] = makeCheck('启用外部 MCP 扩展工具', cfg.enabled !== false, async v => {
        const r = await sendSubagent('ext_mcp_set_enabled', { enabled: v });
        if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); notify(v ? '已启用外部 MCP' : '已停用外部 MCP'); }
      });
      body.append(enWrap);

      const servers = cfg.servers || [];
      if (servers.length) {
        const list = el('div', '', 'go-mod-list');
        for (const s of servers) {
          const item = el('div', '', 'go-mod-item go-mod-item-compact');
          const row = el('div', '', 'go-mod-item-row');
          const info = el('div', '', 'go-mod-item-info');
          const top = el('div', '', 'go-mod-item-top');
          top.append(el('span', `ext.${s.name}`, 'go-mod-item-title'), el('span', s.transport, 'go-badge'));
          if (s.read_only) top.append(el('span', '只读', 'go-badge'));
          const sub = el('div', s.transport === 'http' ? shortHost(s.url) : `${s.command} ${(s.args || []).join(' ')}`.trim(), 'go-mod-item-sub');
          info.append(top, sub);
          const acts = el('div', '', 'go-mod-inline-acts');
          acts.append(makeBtn('移除', async () => {
            const r = await sendSubagent('ext_mcp_delete_server', { name: s.name });
            if (r?.ok) { cfg = r; refreshNativeCatalogQuiet(); renderBody(); }
          }, 'go-mod-text-btn is-danger'));
          row.append(info, acts);
          item.append(row);
          list.append(item);
        }
        body.append(list);
      }

      if (formOpen) {
        const form = el('div', '', 'go-mod-form');
        const grid = el('div', '', 'go-mod-grid-2');
        const nameIn = el('input');
        nameIn.placeholder = '服务标识 (如 sqlite)';
        const transSel = el('select');
        for (const [v, t] of [['stdio', 'stdio (本地进程)'], ['http', 'http (远程接口)']]) {
          const o = el('option', t);
          o.value = v;
          transSel.append(o);
        }
        grid.append(nameIn, transSel);

        const cmdOrUrl = el('input');
        cmdOrUrl.placeholder = '启动命令 (如 npx) 或 HTTP URL';
        const argsIn = el('input');
        argsIn.placeholder = '启动参数 (空格分隔)';
        transSel.onchange = () => { argsIn.hidden = transSel.value === 'http'; };

        const [roWrap, roBox] = makeCheck('设为只读服务', false, () => {});
        const acts = el('div', '', 'go-actions');
        acts.append(makeBtn('保存服务', async () => {
          const payload = {
            name: nameIn.value.trim(),
            transport: transSel.value,
            read_only: roBox.checked,
            ...(transSel.value === 'http'
              ? { url: cmdOrUrl.value.trim() }
              : { command: cmdOrUrl.value.trim(), args: argsIn.value.trim() })
          };
          const r = await sendSubagent('ext_mcp_upsert_server', payload);
          if (!r?.ok) { notify(r?.error || '保存失败'); return; }
          cfg = r;
          formOpen = false;
          addBtn.textContent = '+ 添加服务';
          refreshNativeCatalogQuiet();
          notify('外部 MCP 已保存并自动刷新工具目录');
          renderBody();
        }, 'go-primary'));

        form.append(grid, cmdOrUrl, argsIn, roWrap, acts);
        body.append(form);
      }
    }

    void load();
  }

  ensureLiveMonitor();

  globalThis.GeminiOfficeSubagentSettings = Object.freeze({
    wakeMonitor: wakeLiveMonitor,
    mount(container, { notify = () => {}, mode = 'full', sections = null } = {}) {
      if (!container) return;
      wakeLiveMonitor(2);
      const want = Array.isArray(sections) ? new Set(sections) : null;
      if (!want || want.has('subagent')) {
        renderSubagentSection(container, notify, { mode });
      }
      if (!want || want.has('stability')) {
        renderStabilitySection(container, notify, { compactDiagnosticsOnly: mode === 'minimal' });
      }
      if (!want || want.has('ext_mcp')) {
        renderExternalMcpSection(container, notify);
      }
    }
  });
})();
