# Gemini 本地办公 1.0.0 — 增强改造版（GeminiOffice-Mod）

> 快速导航：返回仓库首页文档 [README.md](./README.md) ｜ 开源协议：`MIT License`（见 [LICENSE](./LICENSE)） ｜ [LINUX DO 社区](https://linux.do/)

本目录基于原版 `Gemini本地办公-1.0.0-工具修正版-Win11-x64.zip` 解包并独立建仓改造，重点解决**“工具调用多了网页端容易报错 / 429”**以及**“复杂办公任务轮次过多、上下文膨胀”**两大痛点。

## 新增与增强功能

### 1. 网页端抗报错与长会话稳定（Phase 1）
- **可配置防报错档位**（`auto-insert/web-resilience.js`）：默认采用**均衡档**（低占比 28 轮换段、中占比 22 轮、CUA 18 轮，可在设置面板一键切换“保守 20 轮 / 均衡 28 轮 / 长会话 60 轮”）。
- **劣化线程快速熔断**：同一对话连续触发 2 次服务端 5xx / `"出了点问题"` 时立即通过 `RunJournal` 自动切新对话接续，避免在坏线程上死磕重试。
- **主动发包平滑节流（Adaptive Pacing）**：高频连续工具调用（60 秒内 ≥ 6 轮）自动插入 1.5s~4.2s 随机抖动，主动预防触发 Google 网页端 429。
- **旧轮次 DOM 软卸载 & 选择器健康检查**：自动释放超出上限的已折叠历史工具 DOM 片段（减轻 Chrome 内存占用），并在设置面板提供一键「检查页面 DOM 健康度」。

### 2. 双模一键子代理 `office.subagent`（Phase 2）
- **后端 A（`web_flash`）**：复用后台静默标签池，自动在隔离标签页切到 **Flash** 模型跑完多轮调研/提取，仅返回精简结论并自动回收标签页（零 API 费用）。
- **后端 B（`openai_compat`）**：基于 Node.js 24 原生 `fetch` 的无头 Function Calling 执行器（`cua-v2/subagent-runner.mjs`），支持 **DeepSeek / 硅基流动 / OneAPI / OpenRouter / 本地 Ollama** 等任意 OpenAI 兼容接口，完全脱离浏览器 DOM；同时支持无原生 tool_calls 模型的 JSON 文本回退模式。
- **自动路由与容错（`backend: "auto"`）**：优先调用已启用的自定义 OpenAI 模型，未配置或接口失败时自动回退网页 Flash。
- **安全与隐私**：API Key 经 **Windows DPAPI（CurrentUser）** 加密保存在宿主机 `state/subagent-profiles.json`，绝不写入浏览器 `localStorage` 或提示词；子代理内部禁止递归派生且受原有 `policy.mjs` / `cua-risk-policy.json` 全套权限与只读约束。

### 3. Python 代码模式编排 `office_tools` SDK（Phase 3）
- 在 `office.python_script`（含常驻 `py_repl`）中自动预加载 `office_tools`（`office/sdk_bridge.py`），通过仅本机 `127.0.0.1` 随机端口 + 单次短效 Bearer Token 的 IPC 桥接（`cua-v2/sdk-bridge-server.mjs`）调用 `files / inspect / batch_inspect / query / lookup_records / browser / subagent / git` 等工具。
- 单次脚本内可用 Python 循环、过滤与重试完成原本需要 10~20 轮网页交互的复杂任务；内置 40 次调用防死循环熔断、只读权限穿透与脚本结束即刻撤销 Token。

### 4. 可执行参数化技能 & 重度办公提示（Phase 4）
- `office.project_context` 新增 `action: "run_skill"`，可直接一键运行技能包中保存的 `scripts/run.py` 并通过 `params`（`SKILL_PARAMS_JSON`）传参，将固定办公流程固化为 1 轮确定性执行。
- 超 10 万行大表与长 PDF 预览自动附带 DuckDB 全量聚合 / Subagent 分片处理建议。

### 5. Wave 2 深度增强（并行扇出 / 无头换段 / 外部 MCP / 公式重算 / 视觉 OCR）
- **首轮引导与规约升级**（`auto-insert/native-protocol.js`）：已将 `office.subagent`（含 `tasks[]` 与 `requires_vision`）、`office_tools` 代码模式与 `run_skill` 写入首轮引导及 `GO_GEM_CAT_V2` 规约，促使模型主动卸载长链路任务。
- **并行子代理扇出 + 只读缓存 + 实时浮条**：`office.subagent` 支持 `tasks[]` 批量并发（`web_flash` 默认 ≤2 最高 4；`openai_compat` 默认 3 最高 8，单次最多 16 项）；只读 `research` 支持 5 分钟目录变更感知缓存；网页右下角自动显示活跃子代理进度与一键取消浮条。
- **无头模型换段摘要（`use_for_compaction`）**：设置面板一键开启后，自动换段交接摘要由配置好的 OpenAI 兼容模型后台秒级生成，不占用濒临上限的主网页轮次。
- **外部 MCP 服务器可视化管理**：在设置面板直接增删改查 `state/mcp-servers.json`（支持 stdio / HTTP 外部 MCP，挂载为 `ext.<名称>.<工具>`），打通数据库/飞书/钉钉/Notion 等企业系统。
- **Excel 公式重算与错误审计 + PDF 视觉 OCR 路由**：`gemini_office` 新增 `audit_workbook_formulas`、`recalculate_workbook`（自动尝试 LibreOffice 或 Excel/WPS COM 重算并检出 `#REF!/#DIV/0!/#VALUE!` 等公式错）与 `render_pdf_pages_for_vision`；`office.inspect` 支持 `ocr_mode: "vision"`，将复杂扫描页渲染为 PNG 交由网页 Flash 或视觉子代理精准提取表格。
- **DOM 选择器应急热覆写**：设置面板支持直接粘贴 JSON 覆写核心选择器，Google 网页改版时无需改源码即可救急。

### 6. Wave 3 网页端 Agent 工作流升级（简约/完整双视图 · 斜杠指令 · 细粒度 Diff · 角色分流 · 规则记忆）
- **无装饰简约/完整双视图设置面板**（`auto-insert/workspace-panel.js`）：合并独立上下文标签页，顶栏仅保留「项目 / 技能 / 设置」，设置页内置「简约 / 完整」无缝切换；首屏采用分段控制器提供「只读审阅 / 日常办公 / 全自动托管」一键工作模式联动，低频扩展与诊断统一收纳至底部折叠面板，在 `/gem/<id>` 页面自动上浮 Gem 专属指令绑定卡。
- **子代理极速配置与深度编排**（`auto-insert/subagent-settings.js`、`cua-v2/subagent-manager.mjs`）：
  - 「当前引擎」一栏直切网页端免费模型与已存自定义接口档案，补齐档案直接编辑、两步厂商接入与视觉模型自动识别；
  - 支持**按角色分派模型**（为 `research / extract / code / verify` 分别绑定不同模型档案）；
  - 支持**自定义 Markdown 专属子代理**（`.gemini/agents/*.md`）可视化增删改与职责提示词自动注入；
  - 支持无头子代理 **Git Worktree 独立分支隔离改码**（`workspace: "worktree"`）及可选自动校验合入。
- **输入框 `/` 斜杠快捷指令与全仓 `@` 上下文检索**（`auto-insert/ide-widgets.js`）：
  - 支持 `/plan`（先只读规划并经 `ask_user` 批准后执行）、`/goal`（长程自治目标）、`/review`（未提交改动审查）、`/compact`（立即换段）、`/learn`（沉淀经验至项目规则）、`/subagent`、`/diff`、`/terminal`；
  - `@` 引用升级为全仓实时模糊搜文件，并新增 `@终端输出`、`@代码符号`、`@技能`、`@最近改动`、`@目录结构`，支持键盘上下键与回车快速点选。
- **实时步骤进度栏与按需隐现的常驻终端抽屉**：输入框上方实时同步展示 `office.plan` 可折叠步骤清单；底部在存在活跃 `exec_pty` 会话时自动浮现 `终端 (N)` 入口，支持实时查看日志流、发送交互输入、`Ctrl+C` 中断与终止会话。所有内容留在当前网页内，不新增独立工作台 Tab。
- **代码块（Hunk）级 Diff 撤回与工程静态诊断扩展**（`office/code_project.py`、`cua-v2/code-diagnostics.mjs`）：Diff 对比视图支持单个修改块一键撤回（`mode: "revert_hunk"`）与按块评论返工；补丁写入后增量诊断扩展支持 `TypeScript`、`ESLint`、`Ruff` 与 `Go` 语法校验。
- **可视化项目规则与经验记忆管理**（`office/project_space.py`）：支持自动合并加载 `.gemini/rules/*.md`，并在项目面板内直接查看、新建、编辑项目/全局规则与一键追加长期经验记忆。
- **开箱即用的内置全局技能体系与「酒馆角色卡与世界书工坊」**（`office/builtin_skills/sillytavern-card/`）：
  - 所有安装用户无需手工导入即可在「技能」标签页、关键词触发、`@技能` 引用或 `/card` 斜杠指令中直接调用，同时支持用户按个人偏好编辑覆写（保存至 `~/.gemini/skills/`）或随时隐藏移除；
  - 融合去 AI 味行为锚定规范、CCv3 世界书深度与正则触发架构、长篇小说分片并发扒书流程、可选零插件局部正则状态栏与 MVU 持久化变量模块；
  - 内置零依赖 Python 编译与质检引擎（`scripts/run.py`），支持现有 `.png / .json / .charx` 双向无损解包洗卡、分项 Token 预算与代控越权扫描、自动立绘封面合成，以及 `chara`(V2) + `ccv3`(V3) 双数据块 `.png`、`.card.json`、独立 `.worldbook.json` 与 `.charx` 一键打包交付。

## 使用与部署方式

1. **运行全量自动化验证**（在仓库根目录执行）：
   ```powershell
   node tests/run-all.mjs
   ```
2. **增量同步到已有安装**。仅安装一个版本时，脚本会自动选择 `%LOCALAPPDATA%\GeminiOffice-Mod` 或原版的 `%LOCALAPPDATA%\GeminiOffice`。两版共存或安装在其他位置时，用 `-TargetRoot` 指定目标。以下示例更新 Mod 版，先预演再执行，覆盖前会备份原文件。
   ```powershell
   .\apply-mod-to-local.ps1 -TargetRoot "$env:LOCALAPPDATA\GeminiOffice-Mod" -DryRun
   .\apply-mod-to-local.ps1 -TargetRoot "$env:LOCALAPPDATA\GeminiOffice-Mod"
   ```
3. **在 Gemini 网页端配置**：打开页面上的「项目与技能」面板 → 切到 **设置** 标签页，即可看到新增的：
   - **防报错与换段策略**
   - **双模子代理与自定义模型（Subagent）**（支持预设一键填充与在线测试连接）
