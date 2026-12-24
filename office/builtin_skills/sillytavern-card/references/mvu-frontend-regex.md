# 变量系统、状态栏与角色局部正则指南

> 适用范围：当用户选定 **原生 `<st_bar>`（`statusbar`）**、**MVU Zod+JSONPatch（`mvu_zod`）**、**经典 MVU `[InitVar]+UpdateVariable`（`mvu_initvar` / `mvu`）** 或 **原生 `getvar+setvar`（`native_st_var`）** 时加载本模块。纯文字沉浸卡（`immersive`）默认不输出任何状态标签。

---

## 一、 四种方言选型对比

| 方言（`style` / `var_dialect`） | 插件依赖 | 状态存放与更新方式 | 适合场景 |
| --- | --- | --- | --- |
| `statusbar` | 零插件（仅 ST 原生局部正则） | 末尾单行 `<st_bar>...</st_bar>`，无后台变量表 | 轻量日常/恋爱卡，只需显示时间、地点、衣着与心绪 |
| `native_st_var` | 零插件（ST 原生宏 + 局部正则） | `{{getvar::...}}` 读取，`<st_var_set>{{setvar::...}}</st_var_set>` 更新 | 不想装插件但需要简单持久数值（好感、信任、阶段） |
| `mvu_initvar`（兼容别名 `mvu`） | 需 `TavernHelper` + 经典 MVU | 禁用 `[InitVar]`（JSON/YAML）+ `@Depth 2` `<UpdateVariable>` 更新块 | 沿用经典 MVU 模板的老卡升级、社区通用变量预设 |
| `mvu_zod` | 需 `TavernHelper` + `MagVarUpdate` | `registerMvuSchema` Zod 校验脚本 + RFC 6902 `<update><json_patch>` + `<StatusPlaceHolderImpl/>` | 中重度 RPG、多属性/背包/任务/严格数值护栏的新卡 |

---

## 二、 变量联动设计表与开场一致铁律

设计任何数值字段前，先写清**五列联动表**，禁止出现“只加不减、满值无变化、界面无反馈”的装饰性数字：

| 变量 | 范围与单轮护栏 | 行为变化（档位映射） | 关键事件 / 门控 | UI 呈现 |
| --- | --- | --- | --- | --- |
| `好感度` | `0~100`，日常 `-3~+3`（Zod 硬钳制 `±5`） | `0~20` 疏离客气；`21~40` 熟人；`41~60` 愿意合作；`61~80` 信任亲近；`81~100` 深度托付（保留底线） | 低于 `20` 拒绝深夜私访；大于 `60` 才开放旧事支线 | 状态栏心绪/进度条 |
| `信任度` | `0~100`，单轮 `-3~+3` | 决定是否分享钥匙、底牌与真实打算 | 失约一次下降，连续守约可重建 | 与好感度独立显示 |
| `当前状态` | 简短枚举/短句 | 影响动作节奏与是否主动开口 | 触发特定事件或受伤/疲惫时切换 | 卡片主状态标签 |
| `关键记忆` | 字符串数组 | 避免失忆与重复触发已解决冲突 | 重大约定/争执后追加一条精炼记录 | 可折叠记忆清单 |

**开场初始值一致铁律**：
- `greetings/00_first_mes.md`（及每条 `alternate_greetings`）里的初始 `<st_bar>`、`<StatusPlaceHolderImpl/>` 或叙述中的时间/地点/关系状态，**必须**与 `[InitVar]` / `Zod Schema .default(...)` / `native_st_var` 默认值完全一致。
- 例如开场写“雨夜初遇”，就不能在 `[InitVar]` 里把好感度设为 `60` 或地点写成“家中客厅”。

---

## 三、 四种方言实战配置

### 1. `statusbar`：零插件原生 `<st_bar>`
- `manifest.json` 的 `depth_prompt`（`depth: 2, role: "system"`）规定单行格式：
  `<st_bar>时间：...｜地点：...｜衣着/状态：...｜好感与心绪：...</st_bar>`
- `00_first_mes.md` 末尾附带与剧情一致的初始 `<st_bar>...</st_bar>`。
- `regex/scripts.json` 配置 `placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: true`，将其渲染为明暗自适应 `<details class="st-card-bar">` 折叠面板。

### 2. `mvu_zod`：现代 MagVarUpdate + Zod + RFC 6902 JSON Patch
标准四件套：
1. `tavern_helper/scripts.json`：注入启用脚本，通过 `registerMvuSchema(Schema)` 定义 `z.object` + `z.coerce.number().min(0).max(100).default(...)`，并在 `eventOn(Mvu.events.VARIABLE_UPDATE_ENDED, ...)` 中对好感度/信任度做每轮增量钳制（`clampDelta`）。
2. `lorebook/entries.json`：常驻蓝灯 `[mvu_update] 变量更新与状态占位规则`（`at_depth: 2, insertion_order: 900, prevent_recursion: true, exclude_recursion: true`），要求输出：
   ```xml
   <update><json_patch>[{"op":"replace","path":"/角色名/好感度","value":5}]</json_patch></update>
   <StatusPlaceHolderImpl/>
   ```
3. `regex/scripts.json` 两条正则：
   - **剥离更新块**：`/<update>[\s\S]*?<\/update>/g` -> `""`（`placement: [2], markdownOnly: true, promptOnly: true, runOnEdit: true`）。
   - **渲染状态占位**：`/<StatusPlaceHolderImpl\s*\/?>/g` -> 自适应占位提示或前端美化容器（`placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: true`）。
4. `greetings/00_first_mes.md` 末尾追加 `\n\n<StatusPlaceHolderImpl/>`。

### 3. `mvu_initvar`（兼容别名 `mvu`）：经典 `[InitVar]` + `<UpdateVariable>`
标准三件套：
1. `[InitVar] 初始持久化变量表`（`enabled: false, constant: false, keys: ["__init_var__"], position_mode: "before_char", insertion_order: 1`）：存放合法的 **JSON 或 YAML** 初始变量树，并附 `_范围说明` 明确上下限与单轮最大变动幅度。
   - `validate` 支持不区分大小写识别 `[initvar]` / `[mvu]` / `[mvu_update]` / `[mvu_plot]`，并同时兼容 JSON 与 YAML 格式，仅在内容为空或结构损坏时报错。
2. `[MVU] 变量更新规则`（`constant: true, at_depth: 2, insertion_order: 900, prevent_recursion: true, exclude_recursion: true`）：指导大模型在正文结束后输出 `<UpdateVariable>...</UpdateVariable>`，仅输出变化字段。
3. `折叠 MVU 变量更新块`（`placement: [2], markdownOnly: true, runOnEdit: true`）：隐藏或折叠 `<UpdateVariable>[\s\S]*?<\/UpdateVariable>`。

### 4. `native_st_var`：零插件 ST 原生宏变量
标准三件套：
1. `[变量初始化与读取]`（`constant: true, before_char, insertion_order: 190, prevent_recursion: true, exclude_recursion: true`）：使用 `{{setvar::好感度::0}}` 默认初始化说明与 `{{getvar::好感度}}` / `{{getvar::信任度}}` / `{{getvar::当前阶段}}` 实时读取。
2. `[原生变量更新规则]`（`constant: true, at_depth: 2, insertion_order: 900, prevent_recursion: true, exclude_recursion: true`）：仅当数值确实变化时输出 `<st_var_set>{{setvar::好感度::新数值}}</st_var_set>`。
3. `隐藏原生 ST 变量更新标签`（`placement: [2], markdownOnly: true, promptOnly: true, runOnEdit: true`）：剥离 `<st_var_set>[\s\S]*?<\/st_var_set>`。

---

## 四、 `tavern_helper` 两种线形格式（无损互通）

SillyTavern / TavernHelper 在不同版本导出时会使用两种 `extensions.tavern_helper` 结构，工具链均**原样无损保留**：

1. **对象格式（dict）**：
   ```json
   {
     "scripts": [{ "id": "mvu_zod_abc12345", "type": "script", "enabled": true, "name": "...", "content": "..." }],
     "variables": {}
   }
   ```
2. **键值对数组格式（tuple-list）**：
   ```json
   [
     ["scripts", [{ "id": "th_1", "name": "UI面板脚本", "content": "..." }]],
     ["variables", {}]
   ]
   ```

注意：`tavern_helper/scripts.json` 若存在但 JSON 损坏，工具链会明确报错中止，严禁静默丢弃脚本。

---

## 五、 `markdownOnly` vs `promptOnly` 与前端安全铁律

- **`markdownOnly: true, promptOnly: false`**：只改浏览器显示层，原文仍保留在提示词历史里（适合 `<st_bar>`、`<StatusPlaceHolderImpl/>` 渲染 HTML）。
- **`markdownOnly: true, promptOnly: true`**：同时从显示层和发给大模型的历史提示词中剥离（适合 `<update><json_patch>`、`<st_var_set>` 等只负责状态写入、不应反复占用上下文的指令块）。
- **禁止 `markdownOnly: false` 配合 HTML 标签**：若 `replaceString` 包含 `<div>`、`<details>`、`<style>`、`<script>`、`<section>`、`<table` 而未开启 `markdownOnly: true`，前端代码会直接泄露进提示词烧毁 Token（`validate` 会拦截告警）。
- **同时关闭 `markdownOnly` 与 `promptOnly` 的正则完全无效**；若设置了 `minDepth > maxDepth` 也永远不会触发。
- **明暗双主题与移动端适配**：优先继承宿主文字颜色，边框/底色用 `rgba(128,128,128,0.08~0.28)`；外层容器必须带 `max-width: 100%; box-sizing: border-box;`；禁止外链不可靠 CDN 图片或恶意脚本。
