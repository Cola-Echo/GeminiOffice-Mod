# GeminiOffice-Mod

**开源协议：MIT License** ｜ **适用平台：Windows 10 / 11 (x64)** ｜ **社区友链：[LINUX DO](https://linux.do/)** ｜ **发布页：[GitHub Releases](https://github.com/Cola-Echo/GeminiOffice-Mod/releases)（提供完整离线版与轻量版单文件 `.exe` 安装器）**

面向 Gemini 网页端的增强型本机协作引擎，集成本机 MCP 工具链、长会话抗报错与自适应节流、多智能体蜂群协作（`/swarm`）、双模子代理（`office.subagent`）、Python 代码模式编排 SDK，以及与网页端严格隔离的独立「SillyTavern 酒馆角色卡与世界书制卡工坊」（Card Studio）。

---

## 核心特性全览

### 1. 网页端原生本机 MCP 引擎与长会话抗报错
- **自适应节流与劣化线程快速熔断**：高频连续工具调用自动插入随机抖动间隔以预防 429；连续触发服务端错误时通过 `RunJournal` 自动切换新对话并接续上下文，支持多档位防报错与换段阈值（保守 / 均衡 / 长会话）。
- **对话内待办清单**（`office.plan`）在执行多步骤任务时显示进度。正在处理的步骤旁有蓝圈转动，完成后会自动打勾并划掉。
- **IDE 级交互工作流**：代码块（Hunk）级 Diff 撤回与静态诊断、按需浮现的常驻交互式终端抽屉（`exec_pty`）、旧轮次 DOM 软卸载以及 DOM 选择器健康检查与热覆写。
- **`/` 斜杠指令与 `@` 全仓上下文检索**：内置 `/plan`、`/goal`、`/review`、`/compact`、`/learn`、`/subagent`、`/diff`、`/terminal` 等指令；支持 `@文件`、`@终端输出`、`@代码符号`、`@技能`、`@最近改动`、`@目录结构` 模糊检索与键盘选择。

### 2. 多智能体蜂群协作（`/swarm`）与双模子代理（`office.subagent`）
- **零拷贝消息板与隔离改码**：蜂群任务状态与消息板自动落盘，支持跨进程陈旧锁自动回收、路径租约互斥与 Git Worktree 独立分支隔离改码及自动校验合入。
- **双模子代理后端**：
  - `web_flash`：复用后台静默标签池并严格匹配所选网页模型执行多轮任务，返回精简结论并自动回收标签页。
  - `openai_compat`：基于 Node.js 24 原生 `fetch` 的无头并发扇出执行器，支持任意 OpenAI 兼容接口（如 DeepSeek、硅基流动、OneAPI、OpenRouter、本地 Ollama），脱离浏览器 DOM 运行。
- **安全与密钥保护**：自定义 API Key 使用 **Windows DPAPI（CurrentUser）** 本机加密存储，绝不写入浏览器 `localStorage` 或发送至网页端提示词；支持按角色分派模型（`research / extract / code / verify`）与 `.gemini/agents/*.md` 自定义专属子代理。

### 3. Python 代码模式 `office_tools` SDK 与重度办公能力
- **脚本内直连工具链**：在 `office.python_script`（含常驻 `py_repl`）中自动注入 `office_tools`，通过本机回环随机端口与短效 Bearer Token 桥接文件、检索、表格、浏览器、子代理与 Git 工具，单轮脚本即可完成多步循环与聚合。
- **重度数据分析与文档处理**：支持 DuckDB 超大表格聚合、Excel 公式审计与重算（检出 `#REF!`、`#DIV/0!`、`#VALUE!` 等公式错误）、PDF 页面渲染与视觉 OCR 路由，以及外部 MCP 服务器（stdio / HTTP）可视化挂载。

### 4. 独立「SillyTavern 酒馆角色卡与世界书制卡工坊」（Card Studio）
- **与 Gemini 网页端严格隔离**：制卡 Agent 仅使用用户配置的本地自定义 OpenAI 兼容 API 档案，绝不向 Gemini 网页端发送请求；支持默认 600s（最高 1800s）SSE 流式长生成、MV3 后台保活与 IndexedDB 本地会话持久化。
- **全可选世界书策略与多方言变量体系**：
  - 世界书策略：`auto`（自动）、`hybrid`（蓝绿混合）、`green_modular`（模块化绿灯）、`blue_only`（纯常驻蓝灯）。
  - 变量/状态栏方言：纯文字沉浸（`immersive`）、轻量原生 `<st_bar>` 状态栏（`statusbar`）、现代 MVU Zod + RFC 6902 `<update><json_patch>`（`mvu_zod`）、经典 `[InitVar]` + `<UpdateVariable>`（`mvu_initvar`）、零插件原生 `{{getvar::}}`/`{{setvar::}}`（`native_st_var`），无损兼容 `tavern_helper` 字典与 tuple-list 两种线格式。
- **多格式自由与丰富度模块**：支持 `xml_yaml`、`xml_prose`、`markdown`、`worldbook_first`（全世界书驱动架构）、`ejs_dynamic`、`plist_alichat` 六种格式；提供成年角色双层 NSFW 规范（`single_profile` / `dual_layer` / `modular_green` 与克制/自然/浓烈档位）及线上手机、日记/搜索彩蛋、群像侧面、开场路线绑定、模型防崩补丁、人物动机与独立生活、语言指纹、关系演变等丰富度模块。
- **确定性工具链与无损编译**：内置状态栏与局部正则实时沙箱预览（「状态栏预览」Tab，支持待审提案叠加对比、深浅色与手机窄屏视口切换）、只定位不乱改的去八股雷达、支持正例/反例防误触与草稿叠加的绿灯触发模拟器、试演（`play`）动态绿灯激活与非破坏性变量预览，以及零依赖 Python 引擎（`office/builtin_skills/sillytavern-card/scripts/run.py`）无损解包与编译 CCv2 + CCv3 双数据块 `.png`、`.card.json`、`.worldbook.json` 与多资产 `.charx`。

---

## 快速安装指南

### 方式一：下载 GitHub Releases 单文件 `.exe` 一键安装（推荐）

前往 [GitHub Releases](https://github.com/Cola-Echo/GeminiOffice-Mod/releases) 下载对应安装包：

- **完整离线版 `GeminiOffice-Mod-Setup.exe`**：内置 Node.js、Python 与本地 Host 组件，开箱即用，自动保留已有 `state/` 用户配置。
- **轻量版 `GeminiOffice-Mod-Lite-Setup.exe`** 内含 MCP SDK 及其生产依赖。已有 Node.js 24+ 和 Python 3 的设备可以启动独立 MCP 服务，也可将轻量版安装到原目录更新脚本和扩展。轻量版不含 Node.js、Python、工作浏览器的 `playwright-core` 或 Python 办公库。需要 DuckDB 查询、文档处理或工作浏览器时，请使用完整离线版，或沿用原安装中相应的依赖。

首次安装后，请在 Chrome 或 Edge 的扩展管理页开启开发者模式，选择“加载已解压的扩展程序”，再选择安装目录中的 `auto-insert` 文件夹。

命令行静默安装示例（可选参数）：

```powershell
# 静默安装到指定目录
.\GeminiOffice-Mod-Setup.exe --silent --dir "C:\Path\To\GeminiOffice"

# 仅解压校验（不注册本机 Host、不创建桌面快捷方式、不自动启动）
.\GeminiOffice-Mod-Setup.exe --silent --dir "C:\Path\To\GeminiOffice" --no-host --no-shortcut --no-launch
```

### 方式二：从源码运行与开发验证

在仓库根目录执行（需准备 Node.js 24+ 与 Python 环境）：

```powershell
# 1. 注册本机 Native Messaging Host（仅当前用户）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-project-host.ps1

# 2. 启动本机协作服务
powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1

# 3. 运行全量语法检查、Python 编译与自动化测试套件
node tests/run-all.mjs
```

增量同步会自动识别 `%LOCALAPPDATA%\GeminiOffice-Mod` 和原版的 `%LOCALAPPDATA%\GeminiOffice`。仅安装其中一个版本时，可先预演再执行。若两版共存或使用自定义目录，请为下面两条命令都加上 `-TargetRoot "实际安装目录"`。同步前会备份被覆盖的文件。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\apply-mod-to-local.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\apply-mod-to-local.ps1
```

更多技术改造细节请参阅 [README-MOD.md](./README-MOD.md)。

---

## 社区与友链

- 社区友链与技术交流：[LINUX DO (linux.do)](https://linux.do/) — 真诚、友善、团结、专业的技术社区
- 问题追踪与功能建议：[GitHub Issues](https://github.com/Cola-Echo/GeminiOffice-Mod/issues)

---

## 开源协议

本项目基于 [LICENSE](./LICENSE)（MIT License）开源（`Copyright (c) 2026 Cola-Echo and contributors`）。

离线安装包所内置的第三方运行时组件（如 Node.js、Python 及其相关依赖库）均遵循其各自原有的开源许可证。
