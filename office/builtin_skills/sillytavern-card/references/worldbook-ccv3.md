# 五层蓝绿模块化世界书、触发门禁与旧卡整理

## 一、 策略选型与五层蓝绿架构

根据角色体量与用户选择的 `lore_strategy` 组织世界书：

- **`blue_only`（纯常驻蓝灯）**：适合单场景、少 NPC 的高密度对手戏角色。全部有效设定以常驻蓝灯 + 主设定呈现，不新建关键词绿灯。
- **`auto`（自动）**：默认起步保持 3 条精简常驻蓝灯；若出现 3 个以上独立地点、多位有自身议程的 NPC 或大型世界观，再按需补充模块化绿灯。
- **`hybrid`（蓝绿混合）**：核心人设规则常驻蓝灯，地点/NPC/专业知识/支线钩子拆成绿灯。
- **`green_modular`（模块化绿灯）**：明确采用五层蓝绿分层，脚手架自动预置 `核心活动地点与故事钩子` 绿灯模块。

| 层级 | 灯色与定位 | 典型内容 | 推荐位置与顺序 | 递归安全默认值 |
| --- | --- | --- | --- | --- |
| L1 变量与初始化 | 禁用数据 / 常驻规则 | `[InitVar]`（禁用）、`[mvu_update]` / `[MVU]` / `[原生变量更新规则]` | `[InitVar]` `before_char` `order: 1`；更新规则 `at_depth: 2` `order: 900` | `prevent_recursion: true, exclude_recursion: true` |
| L2 核心法则与语言引擎 | 常驻蓝灯 (`constant: true`) | `好好说话`、`防OOC`、`独立生活`、不可违背的世界底律 | 说话方式 `at_depth: 2` `300`；关系逻辑 `before_char` `150`；独立生活 `after_char` `120` | `prevent_recursion: true, exclude_recursion: true` |
| L3 活动地点模块 | 绿灯 (`constant: false`) | 核心据点、工作台、公寓、店铺、秘密设施 | `before_char` 或 `after_char` `order: 100~140` | `prevent_recursion: true, exclude_recursion: true` |
| L4 NPC 与关系网模块 | 绿灯 (`constant: false`) | 各自有目标、日程和利益冲突的配角档案 | `after_char` `order: 80~110` | `prevent_recursion: true, exclude_recursion: true` |
| L5 事件钩子与阶段秘辛 | 绿灯 / 延迟触发 | 特定阶段才解锁的真相、支线任务、物品秘闻 | `at_depth: 3~4` 或 `after_char` `order: 50~90` | 默认关闭双向互拉，仅在确有设计时使用 `delay_until_recursion` |

常驻总量按主设定、深度提示、后置指令和启用的蓝灯合计。**20,000 Tokens（2w）仅作建议参考线，不做硬性阻断。** 长篇设定先去重并剔除无关分支，不要把全部地点传记与支线结局一股脑转为常驻。

---

## 二、 地点与 NPC 绿灯模块标准模板

### 1. 地点模块（4 要素结构）
地点条目不要只写装修形容词，必须写清**为什么来这里**和**在这里会发生什么**：

```yaml
location: 许澄的暗房工作室
exterior: 临街老洋房二楼，楼下是五金店，楼梯转角贴着褪色营业牌，雨天铁门会卡一下。
interior: 外间一张堆满预约本的长桌，里间暗房挂着未干底片，窗台常年留着两只瓷杯。
significance: 许澄曾把备用钥匙交给前合伙人，导致深夜丢过客人底片；如今钥匙只留一把在抽屉暗格。
story_hooks:
  - 星期三下午五点提前打烊去接父亲，临时来访会撞见他正锁门
  - 桌角压着一卷未标注姓名的旧胶卷，若提及编号会牵出三年前的委托
```

### 2. NPC 档案模块（带独立诉求）
配角不是推动恋爱的工具人，写明其自身议程与拒绝对话：

```yaml
npc: 周岚（隔壁书店店主）
role: 与许澄合作代售摄影画册，但双方对定价和展期常有分歧
goal: 本月底前腾出前排书架做本地作者签售，催许澄尽快交样书
leverage_or_conflict: 若许澄临时失约，她会直接把展位转给别人，不会无条件兜底
speech_cue: 说话利落，直呼名字，常把“账期”和“下周二”挂在嘴边
```

---

## 三、 SillyTavern 四道触发门禁与防误触发规范

一条绿灯条目要真正注入上下文，依次经过四道门禁：

1. **启用与延迟门禁**：`enabled: true` 且当前对话轮次 `turn_count >= delay`（若设置了 `delay`）。
2. **主关键词门禁（`keys`）**：在最近 `scan_depth` 轮消息中命中至少一个主词或 `/pattern/flags` 正则。
   - **正则大小写规则**：`/Foo/` 默认区分大小写，只有显式加上 `i` 标志（`/Foo/i`）才忽略大小写；允许标志 `g i m s u y d v`。
   - **全词匹配规则**：`match_whole_words: true` 仅对纯拉丁/数字/下划线词生效（使用 `(?<![0-9A-Za-z_])` / `(?![0-9A-Za-z_])` 边界）；含中日韩假名或汉字的词自动跳过英文词边界包装，避免中文词静默失配。
3. **次级关键词门禁（`selective` + `secondary_keys`）**：仅当 `selective: true` 且 `secondary_keys` 非空时生效！支持 `AND_ANY`（任一命中）、`AND_ALL`（全部命中）、`NOT_ANY`（均未命中）、`NOT_ALL`（未全部命中）。
   - 若某条目配置了 `secondary_keys` 却忘了开启 `selective`，次级过滤会完全失效（`validate` 会发出警告）。
   - **禁裸高频停用词**：禁止把单字汉字或日常高频词（如 `家`、`清晨`、`靠近`、`体温`、`今天`、`房间`、`声音`）单独放在绿灯 `keys` 中——**即使与专有名词混写，只要没有 `selective + secondary_keys` 保护，仍会导致每轮误触发。**
4. **时效、互斥与预算门禁**：
   - `sticky`：触发后继续保持注入 N 轮，防止切换话题瞬间忘掉当前场景。
   - `cooldown`：退出激活后冷却 N 轮，防止同一段小插曲反复刷屏。
   - `delay`：前 N 轮内不触发，适合中后期伏笔或关系深入事件。
   - `group` + `group_weight` + `group_override`：同组互斥（如 `weather`、`outfit` 或互相冲突的地点变体），按权重与优先级择一注入，避免互相矛盾的状态同时进上下文。
   - `probability` + `use_probability`：低概率随机事件/彩蛋开关；主线设定保持 `probability: 100`。

### 条目级 `extensions` 无损字段清单
`run.py` 在解包、源码读写和重新编译 CCv2/CCv3/独立世界书时完整保留以下字段：`position`、`depth`、`role`、`selectiveLogic`、`sticky`、`cooldown`、`delay`、`group`、`group_override`、`group_weight`、`use_group_scoring`、`scan_depth`、`case_sensitive`、`match_whole_words`、`exclude_recursion`、`prevent_recursion`、`delay_until_recursion`、`probability`、`useProbability`、`automation_id`、`vectorized`、`ignore_budget`、`outlet_name`、`triggers`、`character_filter` 以及 `match_*` 六项元数据扫描开关。

---

## 四、 递归安全默认与 `delay_until_recursion`

- 默认给新建蓝灯与独立绿灯同时开启 **`prevent_recursion: true` + `exclude_recursion: true`**，杜绝关键词在正文里互相唤醒引发 Token 雪崩或死循环。
- 仅在明确需要“由 A 地点拉起 B 暗线”时关闭对应条目的递归阻断，并在交付前用 `validate` 检查双向互拉循环与过深链条。
- 开启 `delay_until_recursion: true` 的条目不会被玩家聊天直接触发，只会在递归阶段被其他条目正文唤醒；若没有任何启用条目能触发它（入度为 0），`validate` 会发出可达性提示。

---

## 五、 原著提取与旧卡无损整理

1. **原著与长卡**：按章节或时期记录事件、原话、出处和当事人掌握的信息。先对齐时间线，再区分传言、亲历与作者推断。角色使用的信息不能超过当前阶段的见闻。主设定与当前开场必须完整阅读。
2. **旧卡导入**：保留原卡与原始工程，核对条目 ID、开关、触发词、调度字段、`tavern_helper` 脚本与差分资产。旧卡绿灯默认原样保留，互斥路线与临时状态不批量转为常驻。
3. **预览转常驻**：适用于每条路线都成立的规则。展示原文、候选正文和常驻 Token 增量；采纳后清除触发条件、概率、时效、互斥与角色过滤，并关闭递归。
4. **预览并入主设定**：适用于长期人物事实。改写后追加到主设定并停用原条目，保留原文与调度便于回滚。
5. **负向防误触发验证**：交付前用 `simulate` 同时传入 `messages`（期望命中的正向对话）、`negative_messages`（日常闲聊/无关场景，检验 `false_triggers` 为空）和 `turn_count`（验证 `delay` 生效）。

说明：`simulate` 可本地验证直接命中、递归链、`scan_depth` 切片、`delay`、`group` 互斥与 `negative_messages` 误触发；`sticky`、`cooldown`、随机 `probability` 与目标模型上下文裁剪仍需在 SillyTavern 实机复测。
