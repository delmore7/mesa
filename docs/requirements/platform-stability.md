# 平台-应用契约稳定机制：六契约面 · 版本协商 · 契约注册表

> 状态：📋 提案（2026-11-05 定稿，未动工）；**§6.4 已定案并落地（2026-11-29，B5-S4 扩展契约弃用窗口）**，其余各节未动工。
> 纲领位置：铁律 4（生成物可校验）· 铁律 10（应用侧只提案）· 2.3 端划分（cockpit 评审 / headless 写入）
> 参照：enterprise-hardening.md §4（spec 迁移注册表与漂移检测，本文是其推广）· studio-cockpit.md §6.1（提案端点硬约束，本文在其上补内容校验）· multi-app-and-real-tables-evaluation.md §3.5（信封 breaking change 无预检，同类问题的前例）· platform-capability-matrix.md（能力矩阵 ↔ JSON 双门禁，文档从代码生成的先例）
> 前置调研：本文所有「现状」结论均带文件:行号证据（截至 2026-11-05 的代码）。

---

## 0. 一句话

**「稳定版」的定义不是代码不改，而是把平台与应用之间隐式的耦合面变成显式的六个契约面，每个面配「声明、协商、迁移、拒绝」四件套，契约的单一事实源放在代码注册表里，经 MCP / skill / check / 文档四个出口分发，让所有破坏性变更都变成计划内变更。**

两个等价表述（回应立项时的两条提问路径）：

- 「平台侧修改不影响应用侧」→ 应用侧只见契约面、不见实现面；实现随便改，契约面变更走弃用流程。
- 「spec 语义层面的相对稳定态」→ 语义锚点独立于实现存在（SEMANTICS.md / conformance 语料 / zod 契约 / JSON Schema），锚点 diff 为零 = 语义没变的机器可判定义。

---

## 1. 问题定义：灾难性重构的来源与现状盘点

### 1.1 判断

「灾难性重构影响应用侧」的历史来源不是代码乱（依赖方向已干净：`check-boundaries` R1-R6 零违规），而是**应用侧消费了平台从未承诺过的表面**。studio 删除、信封 breaking change（multi-app 评估 §3.5）都是这个模式。解法不是冻结一切，而是把承诺面显式化并收到最小。

### 1.2 现状盘点（证据截至 2026-11-05）

| 契约面 | 已有的底子 | 缺口 |
| --- | --- | --- |
| spec 语义 | 各 spec 有字面 version：PageSpecV2（`spec/types.ts:127`）、ModelSpec（`models/types.ts:65`）、ThemeSpec、SystemSpec、IamState、ChangeSet 均 version:1；迁移注册表 + 漂移检测已有雏形（`spec/migrate.ts:48` migrateSpec、`:67` detectSpecDrift，首个迁移 `state.pointer-keys`） | version 只做形状识别，**不存在「spec 依赖的最低平台版本」概念**（全仓 grep platformVersion/minPlatform/specVersion 零匹配）；不匹配的 spec 被**静默丢弃**（`spec/store.ts:23` filter isPageSpecV2）；rules/menus/schedules 信封 version 是装饰，加载器不校验（`logicFiles.ts:81-90`） |
| 内核语义 | MBEL sha256 锁定 + 语义锚点语料（`mbel/kernel.ts:24` 哈希常量、`:218-220` 拒载、`runConformance` 加载即跑） | 升级时没有「新旧内核双跑 diff」这道闸 |
| 存储布局 | 追加式迁移纪律（`system/schema.ts:4-7`「只能追加，不能改历史」，版本记 `modu_sys_meta`）；业务表只增不减（`models/migrate.ts:4-8`，drop/rename/改类型永不自动执行） | 已稳，只需升格为承诺 |
| 校验 / 升级 | `modu check` 覆盖 manifest/theme/models/logic/schedules/envs（`check.ts:145-160`）；shell pin 字段已存在（`workspace/scaffold.ts:30-34`） | check **无任何版本比较**；**shell pin 写了没人消费**（hub.ts 全文件不读）；**check 不查 page spec**（无 specs/*.json 段） |
| 物料词表 | Catalog 是 zod 契约（`spec/catalog.ts` defineContract/validateSpec），MCP `list_materials` / `catalogPrompt` 从它生成 | 物料/算子无 since/deprecated 元数据，弃用无流程 |
| 流程 | 先改文档再改代码；ChangeSet 状态机 + beforeHash/afterHash + env promote | **无兼容性策略、无弃用（sunset）流程文档** |

### 1.3 cockpit 提案链路的专门评估（§5 详述）

设计器闸门合格，但**通用提案入口与应用器没有内容校验**——同一份配置，走 MCP `spec_apply` 有全套门禁，走 cockpit 提案 → `modu change apply` 几乎没有。

---

## 2. 三条设计原则

| # | 原则 | 含义 |
| --- | --- | --- |
| 1 | **承诺面最小化** | 不冻结全部 spec 表面。只把「最小充分集」定为 stable 档，其余显式标 beta / experimental。承诺面越小，未来越稳；全量冻结 = 失去演进能力 |
| 2 | **语义与实现分离** | spec 的语义规范独立于实现存在：`formal/SEMANTICS.md`（TLA+）、MBEL conformance 语料、物料 zod 契约就是语义锚点的实体。实现可以换，锚点语料 diff 为零才是「语义没变」的证明 |
| 3 | **破坏性变更三件套** | 可检测（check 报漂移，不静默丢弃）、可迁移（注册表幂等改写）、有通知期（弃用流程）。三者缺一，就是「灾难性重构」 |

---

## 3. 六个契约面

应用项目目录与平台之间，应用侧真正依赖的只有六件事：

| 面 | 应用侧依赖什么 | 稳定化方案 | 落点 |
| --- | --- | --- | --- |
| ① spec 语义 | pages/menus/models/rules/theme 等 spec 的键与语义 | 每类 spec 信封声明 `specVersion`；加载器不匹配 = **显式报错**（先修 `spec/store.ts:23` 静默 filter 与 `logicFiles.ts:81-90` 不校验信封）；`detectSpecDrift` 进 `modu check` 常态化；语义等价不可判定的留在漂移报告人工处理（沿 enterprise-hardening §4 边界） | check.ts / spec/store.ts |
| ② API 与路由 | `/api/app/<id>` 路由、hub 注入、旧路径兼容 | 启动时版本协商：hub/serve 读 `project.json` 新增 `minPlatform` + 已有 shell pin → 不匹配**拒绝启动**并给升级指引（`modu migrate` 一条命令解决后再起）；`apps.json` 白名单加 `minPlatform` 字段 | hub.ts / apps.ts / scripts/modu-apps.mjs |
| ③ 存储布局 | 只见资源 id（`modu_app.<table>`），不见物理布局 | 立规矩：布局变更属平台内部，迁移引擎负责抹平；破坏性变更永不自动执行（已有）；`schema_version` 写进 check 报告与 release.json | 既有机制升格为承诺 |
| ④ 物料词表 | 物料名 / props / 算子 | CatalogMeta 加 `since` / `deprecated` 元数据（注册表见 §4）；`catalogPrompt` / `list_materials` 自动带弃用标记 → agent 不再产出已弃用物料 | spec/catalog.ts |
| ⑤ 权限码 · 菜单 · features | 命名本身 | 命名即契约：只加不删不改名（删除类权限码不生成本来就是现状，顺势成文）；改名 = breaking，走 RFC | 文档纪律 |
| ⑥ 版本协商 | 贯穿以上五面 | 平台发布 `platformVersion` 清单（哪些 spec 键 / API / 表布局属于 v1 稳定面）；应用侧声明依赖；两端在 check 与启动时对表 | §4 注册表 |

---

## 4. 契约注册表：单一事实源 + 四个出口

### 4.1 分层：文档和 skill 都是派生物

| 层 | 是什么 | 位置 |
| --- | --- | --- |
| 事实源 | 契约注册表（TypeScript 常量）：六面 × 每条目 `{ tier: stable\|beta\|experimental, since, deprecated?, removed? }` | `packages/core/src/contract/registry.ts`（新增，唯一权威） |
| 分发层 | MCP 契约查询工具、get_skill 动态拼装、check/validate 执法、文档生成 | scripts/modu-mcp.mjs + check.ts + 生成脚本 |
| 消费层 | WorkBuddy / Claude Code / Trae 侧的**薄 skill**：只教流程（先调哪个工具、按什么纪律提交），**不复制契约内容** | agent 侧 `~/.workbuddy/skills/` |

关键原则：**凡是把契约内容抄进第二份载体的地方（死文档、抄进 skill 的清单），都会漂移。** modu-mcp.mjs:216-221 的注释已用物料目录验证过这个教训（「skill 里的物料清单、配方、数据资源必须与当前代码一致（铁律 4：生成物可校验，不靠手抄）」），契约面照搬同一理由。

### 4.2 四个出口

| 出口 | 内容 | 形态 |
| --- | --- | --- |
| ① MCP 契约工具 | `get_contract_surfaces`（六面 JSON 报告，支持按面过滤）；`list_deprecations`（弃用清单，改存量 spec 前必查） | 两个只读工具；注册表完成后各约十行胶水 |
| ② get_skill 织入 | `buildSkillGuide()`（modu-mcp.mjs:223）拼装 SKILL.md 时增加「契约纪律」章节：当前 minPlatform 与协商结果、当前弃用清单（从注册表来）、工作流加一步「改存量页前先 list_deprecations，命中弃用项一律替换不搬运」 | agent 每次拿到的都是这一刻的真实契约，**skill 天然不过期** |
| ③ check / validate 执法 | `validate_spec` 对使用 deprecated 物料的 spec 报 warning（removed 直接 error）；`modu check` 增加契约段：minPlatform 协商 + 弃用统计 | 读侧告知 + 写侧拦截 |
| ④ 文档生成 | `platform/contract-surfaces.md`（或 docs/ 下）从注册表生成，`verify:docs` 守护「文档 ↔ 注册表」一致 | 与 capabilities.json ↔ 能力矩阵双门禁同构（verify:positioning / verify:docs 先例） |

### 4.3 薄 skill 的内容（消费端约定，不进 modu 仓库）

```
改 modu 项目的 spec / 配置前：
1. 调 modu MCP 的 get_contract_surfaces 确认六面现状
2. 改存量前调 list_deprecations
3. 产出走 validate_spec 零错误 → submit_spec 提案
4. 遇到平台做不到的 → submit_requirement（铁律 10）
永不：直接编辑 .modu/*.json 绕过闸门
```

与 `submit_requirement`（铁律 10）形成闭环：agent 发现契约里没有的能力，唯一出口是提案，不是私改。

---

## 5. cockpit 提案链路评估：设计器之外的两个洞

### 5.1 逐环节现状（证据截至 2026-11-05）

| 环节 | 闸门现状 | 证据 |
| --- | --- | --- |
| 设计器编辑 | **有，且与 MCP 同源**：`validateSpec(draft)` 实时跑（`useDesigner.ts:107`），错误展示 + 提交按钮 disabled（`Designer.tsx:111,119-132`），`submit()` 再拦（`useDesigner.ts:208`）；物料目录 = `catalogSchema()` 契约同源（`:92`）；非 PageSpec v2 打不开（`:83`）；workbench 实时预览 | ✅ |
| 提案提交（`POST /api/changes`） | 只有信封校验：kind 白名单、target 越界、状态机、413 限长、被拒也审计（`changeSet.ts:207-236`、`proposalApi.ts:134-170`）；**`item.after` 内容零校验** | ⚠️ 洞 1 |
| 审批（decision） | 状态机 + 审计 + 人眼 diff；无机器校验重放 | 人眼是唯一语义防线 ⚠️ |
| 应用（`modu change apply`） | beforeHash 并发预检 + 备份 + 失败回滚 + 审计（`changeApply.ts:168-203`）；**无任何内容校验**。文件头自称「全仓库唯一『按提案写配置』的地方」——唯一兜底点不校验内容 | ⚠️ 洞 2 |
| 事后（`modu check`） | 不查 page spec（check.ts 覆盖 manifest/theme/models/logic/schedules/envs，无 specs 段） | 兜底也缺 |

### 5.2 危害场景

1. **洞 1**：`POST /api/changes` 是通用入口（Agent 可提 draft，`proposalApi.ts:131` 注释），agent 可提交 `kind: page`、`after` 为任意垃圾的 ChangeSet，绕过设计器的 validateSpec。
2. **洞 2（最重）**：审批通过后 apply 直接落盘：
   - `kind: page` 写坏的 spec → 下次 serve 被 `spec/store.ts:23` **静默过滤**，页面无声消失；
   - `kind: logic` 走 `serialise()` 字符串原文写入（`changeApply.ts:108-112`），**无 MBEL 校验** → 坏 rules.json 等 serve 启动 `validateBundle` 才发现 → **整个应用起不来**；
   - model/theme/menu/iam 同样只过信封。

**核心判断：cockpit 的「评审不执行」边界是干净的，设计器闸门也合格；但它把内容合法性完全押在前端和人眼上——应用器这个唯一收敛点没有门禁，等于评审链路的最后一公里裸奔。** 两条写通道闸门强度不一致（MCP `spec_apply` 走 `spec/apply.ts` 门禁：isPageSpecV2 + validateSpec + 测试工件闸门，先全部校验后写入，`apply.ts:5-6,78`；`logic_apply` 与 serve 启动同一判定），这就是缺口。

### 5.3 修复：P0-P3

| 期 | 内容 | 说明 |
| --- | --- | --- |
| **P0（止血，可独立先行，不依赖契约注册表）** | `changeApply.ts` 在 beforeHash 预检后、写文件前，按 kind 分派内容校验：page → isPageSpecV2 + validateSpec（补进 check 的缺失段）；logic → validateBundle（与 serve 启动、logic_apply 同一判定）；menu/theme/model → validateMenuItems / validateTheme / validateModelSpec（check.ts 已在用）。校验失败 → 走现有 `failed` 路径 + 审计（`advance(action:"fail")` 管道现成，`changeApply.ts:240-246`），一项都不写 | 不引入新概念，纯收紧，与铁律 4「校验 → diff → 应用」对齐 |
| **P1** | `handleChangeCreate` 对 `item.after` 跑同一校验器，把问题挡在最早 | 与 P0 共享同一校验分派函数 |
| **P2** | decision / change-detail 页面重放校验（防「提交后平台升级、契约已变」）；展示契约风险段（list_deprecations 在 cockpit 的消费点：diff 视图高亮弃用物料）；设计器 MaterialPanel 弃用物料标灰 | 依赖 §4 注册表 |
| **P3** | 非 page kind 的编辑面（logic/menu/model 目前只有 agent 手写 JSON 一条路） | 产品决策，后置 |

**P0 的架构约束（必须先裁决）**：server 的 CORE_SERVER_SAFE 白名单不允许引 zod/catalog（`useDesigner.ts:90-91` 注释——这正是今天 server 侧不校验 spec 的原因）。三选项：

- **A（推荐）**：把 validateSpec 等纯校验函数下沉到 server-safe 模块。物料契约已与实现分离（`spec/contracts/` 只注册纯契约，不引渲染器），下沉天然可行；
- B：apply 前 spawn 独立 Node 子进程跑校验（modu-mcp.mjs 已验证此模式）；
- C：扩 CORE_SERVER_SAFE 白名单。

---

## 6. 演进纪律

### 6.1 变更四级分类

| 级别 | 定义 | 流程 |
| --- | --- | --- |
| 内部变更 | 应用可见面零变化（R1-R6 边界已保证依赖方向干净） | 自由改 |
| 加法 | 新增物料 / spec 键 / API | 默认兼容，直接上 |
| 弃用 | 标 deprecated | 双写并存（新旧行为都有）→ check 报漂移 → 迁移注册表可改写 → **一个版本周期后**才移除 |
| 破坏 | 语义变更 / 删除 / 改名 | 必须 RFC（需求文档先行）+ 迁移脚本 + 通知期，缺一不改 |

### 6.2 弃用生命周期（五步，对应图示流程）

RFC 先改文档 → 双写并存 → check 报漂移（不静默丢弃）→ 迁移注册表幂等改写 → 带通知期下线。

### 6.4 扩展契约的弃用窗口（B5-S4，2026-11-29 定案）

> 本文其余各节仍为 📋 提案；**本节已定案**（mesa-doc rollout-plan.md S4）。把 §6.1/§6.2 在**扩展契约面**上
> 具体化：启用清单 `.modu/extensions/<scope>/*.json` 的键、错误码 `PLUGIN_*`、两个版本轴
> （[project-extension-contract.md](project-extension-contract.md) §C2b/C4）。首次把「契约 vN → vN+1 的
> 弃用窗口」写成可执行规则——没有它，契约冻结即「改不动」僵局（extension-model.md §6 缺口 4）。

**版本轴**（两个，分开 bump，不混用）：

- 脚本 ABI 轴：脚本 `pluginApi` ↔ 清单 `api`（不符 → `PLUGIN_API_MISMATCH`）。
- 宿主面轴：清单 `hostApi` ↔ 宿主 `PLUGIN_HOST_API_VERSION`（不符 → `PLUGIN_HOST_API_MISMATCH`，S3a）。

**变更分类套用 §6.1**：

| 变更 | 分类 | 流程 |
|---|---|---|
| 清单新增可选键 / 新增错误码 / 词表扩容（capabilities 加词、trust 加档） | 加法 | 直接上；旧清单与旧脚本零改动（`hostApi` 缺省 1，`capabilities`/`dependencies`/`trust` 全可选） |
| 字段 / 码进入弃用 | 弃用 | check 对已弃用键报 warning（不静默）+ 本文档标注 + release note；**双写并存一个 minor 版本周期**后转 error（removed） |
| 删除键 / 收紧校验 / 版本轴语义变更 | 破坏 | 走 §6.2 五步；`PLUGIN_HOST_API_VERSION` bump = 平台先升，清单声明跟上，不匹配拒启 |

**「可预检收紧」三条件**（存量收紧类破坏变更，满足全部三条可**不设宽限、直接 error**）：

1. **可预检**：升级前 `modu check` 全量列出命中点（不静默）；
2. **迁移机械可判**：每个命中点的修法是一处可机械执行的改写；
3. **发布说明列明**：变更、命中判定、修法写进 release note。

三条件缺一 → 一版警告宽限（warning → 下一 minor 转 error），判据同 §9 末行（「静默丢弃改为报错」前例）。

首例：S1 能力对账（2026-11-29）按三条件直接严格——`modu check` 预检命中点、迁移为每清单补一行
`"capabilities": ["db"]`、发布说明列明；受影响面（T1 server 插件使用 ctx.db/ctx.call）系前一日落地，外部暴露≈0。

### 6.3 兼容 harness

- 把 **trend（真实项目）定为兼容基准项目**进 CI：spec 校验 → 迁移 → 渲染 golden snapshot 全链路对比；verify 家族新增 compat 门禁（C3 落地时注册进 package.json）。
- 价值：平台每次升级，trend 的最终渲染产物 diff 为零才放行——「不影响应用侧」的机器可判定义。
- MBEL 升级闸：语料按域扩展（数值/字符串/日期/函数库），新旧内核双跑语料 diff，零 diff 才放行（现 runConformance 只在启动时单跑）。
- spec runtime（8 种 action / watch 级联）同样建语义锚点语料。
---

## 7. 分期路线（每期独立可验收）

| 期 | 内容 | 验收 |
| --- | --- | --- |
| **C0 止血 + 注册表**（2-3 天） | ① 修静默丢弃：`spec/store.ts:23` 与 `logicFiles.ts` 不匹配改显式报错；② 建 `packages/core/src/contract/registry.ts`（内容 = §3 六面现状盘点，tier 全部如实标注）；③ MCP 加 `get_contract_surfaces` / `list_deprecations`；④ 契约面文档改为从注册表生成 | 旧 spec 不匹配时 check 直接报错并指出修法；两个 MCP 工具返回六面 JSON |
| **C0b cockpit P0-P1**（可与 C0 并行） | §5.3 P0：changeApply 按 kind 内容校验；P1：提案入口校验。先裁决 CORE_SERVER_SAFE 三选项（建议 A） | 故意提交坏 logic 提案 → apply 拒绝、状态 failed、审计留痕，应用可正常启动 |
| **C1 版本协商**（2-3 天） | `project.json` 加 `minPlatform`；check 校验；serve/hub 启动协商，不匹配拒绝；消费已有 shell pin；版本号从注册表读（不引入第二份） | 故意写高 minPlatform → 启动被拒 + 升级指引 |
| **C2 弃用机制**（3-4 天） | 物料/算子 since+deprecated 元数据进注册表；detectSpecDrift 进 check；MCP catalogPrompt / list_materials 带弃用标记 | 用已弃用物料写 spec → check 报警告，agent 不再产出 |
| **C3 兼容 harness**（4-6 天） | MBEL 语料分域 + 新旧内核双跑 diff；trend 基准项目 golden 回归 | compat 门禁上线并注册进 package.json / verify:all |
| **C4 稳定面 v1 冻结** | 本文档升格：宣布 v1 稳定面清单（哪些 spec 键 / API / 表布局进入 stable 承诺）+ semver 口径 + 弃用流程定稿；此后大改一律走 RFC | v1 清单发布，「稳定版」判据成立 |

---

## 8. 明确不做

- ✂️ **不做多版本运行时共存**：一个进程一个版本，用「迁移 + 协商」而不是「并存」解决——多版本共存是另一个量级的复杂度，收益不成比例。
- ✂️ **不承诺 spec 永不破坏**：承诺的是破坏必须可检测、可迁移、有通知期。
- ✂️ **不做 spec 全量冻结**：全量冻结 = 失去演进能力。stable 面之外允许快迭代（beta/experimental 档）。
- ✂️ **不在 skill / 文档里手抄契约内容**：一切从注册表生成（§4.1 原则）。
- ✂️ cockpit **不新增写端点**：内容校验放在提案端点与应用器，不扩 §6.1 的两条端点边界。

## 9. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 迁移注册表是永久债务（每个迁移都要幂等且有测试） | 宁少勿多；只收「机械可判定」的重写，语义等价不可判定的进漂移报告人工处理（沿 enterprise-hardening §4 既有边界） |
| 兼容层拖慢平台演进 | 承诺面最小化（§2 原则 1）；beta/experimental 档自由迭代 |
| 基准项目单一（只有 trend） | C3 时补一个 shop 或 examples 合成项目 |
| 静默丢弃改为报错是存量 breaking change | 与 multi-app 信封预检同判据（评估文档 §2.6：静默丢弃是坏数据长期潜伏的温床，breaking 方向正确但须可预检）——C0 落地时全量跑一次 check，确认现网项目零报错后再合入 |

## 10. 与既有文档的关系

| 文档 | 关系 |
| --- | --- |
| enterprise-hardening.md §4 | 本文把「spec 迁移注册表 + 漂移检测」从页面层推广到六个契约面，并加上版本协商与弃用流程 |
| studio-cockpit.md §6.1 | 本文 §5 在其「提案端点两条硬约束」之上补「内容校验」一条（C0b 动工时同步修订该文档） |
| multi-app-and-real-tables-evaluation.md §3.5 | 信封预检 P0 的同类问题在 cockpit 链路的再现，本文 P0/P1 是它的收口 |
| platform-capability-matrix.md | 「文档从代码生成 + verify:docs 守护」的先例，契约面文档照此模式 |
| app-integration-boundary.md（铁律 10） | §4.3 薄 skill 的第 4 条把提案通道织进日常工作流 |
| formal/SEMANTICS.md | 语义锚点的规范载体；C3 的语料锚点以它为判定基准 |
