# agent 交付闭环与项目记忆（合并方案）

> 状态：📋 **合并方案（提案）**（2026-11-24）· 未排期、不改任何现行约束。
> 合并来源：① [mastra-factory-analysis.md](mastra-factory-analysis.md) §5 的交付层建议（判决/workItemId/注意力/准入）；
> ② 「上下文记忆 + 缺口举证」方案（`.modu/mcp/context/` + `.modu/proposals/gaps/` + 反馈通道）。
> 商业化取舍（哪层收费、哪层必须免费）见 [open-core-split.md](open-core-split.md)（2026-11-27 决策）；商业层分析在 `mesa-pro`（私有），本文不重复。
> **2026-11-27 边界更新**：MCP 已迁入 `mesa-pro`（MESA Pro，2026-11-28）；本文「知识层 `.modu/mcp/context/` 归 MCP 侧」不变，MCP 本身成为 Pro 发行版；工作项/提案/缺口仍按 §2 留在平台侧、免费可读。
>
> **2026-12-04 记忆收敛**：`.modu/mcp/context/` 文件知识层**退役**（只读兜底）；Pro `context_read/write/list` 改为 base `modu memory`（`modu_rt.modu_memory`）的适配器。项目记忆只有一套存储（base rt 段，append-only + 审计 + `--query` 检索），遵循 [harness.md](harness.md)。
> 术语：本文的「交付台」是 harness（驾驭层）的协作件，harness 一词按
> [ai-harness.md](ai-harness.md) §1.2 的收口使用；领域循环与供给件不在此列。
> 本文只定义**形状与权威**，不定义排期与优先级；凡标 📋 的动词/字段/门禁均为规划项，落地时才进 `package.json` 与文档索引。
>
> 两案不冲突的部分占大头（`不做向量/RAG`、`记忆不落硬规则`、`本地优先不自动遥测`、`判决不由模型签字` 四条互相印证）。
> 本文只解决**会打架的地方**：权威归属、revision 字段、状态机数量、gap 台账的 git 与门禁约束。

---

## 0. 合并后的一张图

```
        外部 agent（DSH / Claude Code / Trae）
                 │  MCP（唯一写通道，铁律 10）
                 ▼
  ┌──────────────────────────────────────────────┐
  │ 知识（建议性，MCP 侧命名空间；不是技术墙）      │
  │   .modu/mcp/context/  profile/convention/     │
  │   requirement/decision/glossary               │
  └───────────────┬──────────────────────────────┘
                  │ contextRevision（只作标注，不阻断）
                  ▼
  ┌──────────────────────────────────────────────┐
  │ 事实（强制，平台，免费可读）                    │
  │  工作项 .modu/workitems/<id>.json              │
  │  提案   .modu/proposals/changes/<id>.json      │
  │  判决   ← 门禁产出（validate/check/test）      │
  │  决策   ← 人或自动档位（写 decisions[]）        │
  │  审计   .modu/audit/*.jsonl                    │
  └───────────────┬──────────────────────────────┘
                  │ 缺口（平台能力不够时的出口）
                  ▼
  ┌──────────────────────────────────────────────┐
  │ 缺口（记录 + 证据，进 git，平台可汇总）          │
  │   .modu/proposals/gaps/<id>.json + evidence/   │
  │   → bundle（显式推送，先预览后发送）            │
  └──────────────────────────────────────────────┘
```

**一句话**：知识让人做得对，事实让变更过得去，缺口让平台知道差什么。三者写入位置不同、生命周期不同，但用
`workItemId`（已实现）与 `contextRevision`（📋 未实现，见 §12）两个指针串起来。

---

## 1. 五条设计原则（冲突的裁判）

1. **事实与知识分开**。过程态、判决、配置是事实（强制、平台拥有、免费可读）；约定与决策是知识（建议性、
   付费 MCP 拥有、缺了也能跑）。
2. **权威单一**。每类事实只有一个写者、一个位置；读的时候不许有第二份可供选择的真相（不落生成索引、
   不抄 spec 副本、不做双向同步）。
3. **判决只能由门禁产出**。LLM 可以写"意见"进知识，不能给 `verdict=passed` 签字。
4. **记忆是建议性的**。必须强制的规范落 `rules` / `permissions` / `modu check`，绝不落记忆——否则记忆
   会长成第二本没人执行的规则书。
5. **不造第五个状态机**。能用派生状态表达的就别落盘（见 §8-V2）。

---

## 2. 权威矩阵（合并的核心，冲突都在这张表里判）

| 对象 | 唯一权威 | 位置 | 免费可读 | 进 git | 生命周期 | 谁写 |
|---|---|---|---|---|---|---|
| 配置（spec/model/menu/iam/theme） | 平台 | `.modu/*.json` | 是 | 是 | 既有（校验→diff→应用） | MCP / CLI / 人 |
| 工作项（过程态） | **平台** | `.modu/workitems/<id>.json` | **是** | 是 | 派生（见 §8-V2） | MCP / CLI |
| 提案（ChangeSet） | **平台** | `.modu/proposals/changes/<id>.json` | 是 | **是**（2026-11-26 反忽略链已落地） | pending → applied / failed / rolled-back | cockpit / MCP |
| 判决（verdict） | **门禁** | 内嵌在提案的 `verification` | 是 | 是 | 每次 verify 覆盖，带 `at` 与 `by` | CLI（唯一产出者） |
| 决策（人/档位） | 人或策略 | 提案的 `decision` + 审计 | 是 | 是 | 追加不修改 | cockpit / CLI |
| 知识（约定/决策/需求/术语） | **MCP 侧**（谁实现都遵守此约定） | `.modu/mcp/context/*.md` | 否（平台不读） | 是 | draft → active → superseded | MCP |
| 缺口 + 证据 | **MCP 写、平台汇总** | `.modu/proposals/gaps/` | 是 | 是 | open → accepted → delivered / rejected | MCP |
| 缺口公开字段 | 平台 | `modu gap list --public` 📋 | 是 | —（随二进制分发） | 随平台版本 | 平台构建 |
| 推送后的活状态 | **外部 issue / endpoint** | 平台仓 | — | — | 由平台 triage 推进 | 平台 |

> **两条写通道，闸门不同（2026-11-26 记）**：`spec_apply` / `menu_replace` / `logic_apply` 是**直写**
> （校验 + 备份 + 审计，**没有** `verification`/`afterHash`，也不要求 `approved`）；`modu change apply`
> 走**提案**（`approved` + 判决 passed 两道前置）。所以「判决是应用的门」只对提案通道成立——
> 不要把它读成全平台写入都受判决约束。把判决接到直写通道是另一个治理决定（先改文档再改代码）。
> 并发准入同理：`workLease` 目前只被 `modu generate` 占用，直写与提案应用都不占租约——
> 它防的是「生成循环之间的并发」，不是「所有写入」。

**三条推论**（这是两案最大的分歧所在，按此表判）：

- **工作项必须是平台侧**。它如果落在 `.modu/mcp/`，免费用户就没有"这件事到哪一步"——把交付闭环绑在付费
  模块上，是这份方案里唯一会伤到免费用户的设计。
- **知识必须是 MCP 侧，但「MCP 侧」是产品边界不是技术墙**。平台不读它、`modu check` 不校验它、客户停付也能读（不加密锁死）——收费的是托管 harness 与协作，不是这个目录。仓库是 Apache-2.0，`scripts/modu-mcp-service.mjs` 就在里面，靠闭源 MCP 造墙做不到。
- **gap 是 MCP 写、平台读的例外**：写归 MCP（本地价值优先），但格式与门禁归平台——因为平台要用它做
  能力缺口排序（`frequency`/`occurrences` 聚合）。

---

## 3. 目录与文件（最终布局）

```text
<项目>/.modu/
├── project.json / specs/ / models.json / menus.json / iam.json / …
├── workitems/
│   └── wi-20261124-01.json          # 工作项：身份 + 链接 + 指针，不存过程叙述
├── proposals/
│   ├── changes/<id>.json            # ChangeSet（+ verification / workItemId；contextRevision 📋）
│   ├── .applied/<id>.json           # 应用记录（回滚用，运行态，仍忽略）
│   ├── requirements/<id>.json       # 需求提案（既有）
│   └── gaps/
│       ├── <id>.json                # 缺口（schema v1，见 §4.3）
│       └── evidence/<id>/           # 只放小文本 + manifest.json（sha256/大小/类型/脱敏状态）
├── mcp/context/                     # MCP 命名空间（进 git，平台不读；约定而非墙）
│   └── <kind>-<slug>.md             # front-matter + ≤2KB 正文（见 §4.4）
└── audit/                           # 运行态，不进 git（既有）
```

`.gitignore` 已修正（✅ 2026-11-26）：此前 `**/.modu/proposals/` 整目录忽略，与 `proposalStore.ts` 里
「提案本体随项目走、git 可跟踪」的注释自相矛盾；现在 `.gitignore` 与该注释一致，门禁见 `verify:docs` D10：

```gitignore
**/.modu/proposals/
!**/.modu/proposals/
**/.modu/proposals/*
!**/.modu/proposals/changes/
!**/.modu/proposals/changes/**
!**/.modu/proposals/gaps/
!**/.modu/proposals/gaps/**
!**/.modu/proposals/requirements/
!**/.modu/proposals/requirements/**
**/.modu/proposals/.applied/
```

git 的规则是「父目录被排除时，子项的反忽略无效」，所以必须先放行目录再逐层放行——四类都要显式写，
不要图省事只写 gaps。

---

## 4. 四个 schema

### 4.1 工作项（`.modu/workitems/<id>.json`）

> ✅ 2026-11-25 已实现：`modu work start/list/show`（server 载体）、`changeVerify` 的 `--work-item` 挂载、
> `deriveStatus` 派生状态。挂载只允许「从无到有/同值」，改挂另一工作项被拒——两条证据链不能互相偷。
> `modu change apply` **不接受** `--work-item`：挂载只发生在 verify 与 MCP `work_attach`——
> apply 再加第三个写点，只会让同一字段多出「部分写入」的边界。

```jsonc
{
  "version": 1,
  "id": "wi-20261124-01",
  "title": "订单列表加导出按钮",
  "kinds": ["page"],                       // 与 ChangeSet kind 同源，可多值
  "targets": ["pages/order-list.json"],
  "origin": { "channel": "mcp", "requirement": "req-20261120-03" },
  "createdAt": "2026-11-24T02:10:00Z",
  "updatedAt": "2026-11-24T09:31:00Z"
  // 没有 status / stage / verdict / decisions / changesets：全部派生（§8-V2）
}
```

`changesets` 是**读时派生**（由提案的 `workItemId` 反查），不写进文件——两处各写一份必然漂移。

**不存**：过程叙述（进 `context.md` 或知识条目）、判决副本、spec 副本、任何人写的工作量、
来源可信度（当前三条写通道都是本机，没有身份来源；`origin.channel` 是唯一可判的来源事实）。

### 4.2 ChangeSet 增量（一次迁移，三个字段）

```jsonc
{
  "workItemId": "wi-20261124-01",
  "contextRevision": "sha256:9c1f…",        // 提案基于哪版知识（只标注，不阻断）📋 未实现（§12）
  "verification": {
    "afterHash": "sha256:4e2a…",            // 被验内容的摘要（= 将要写入的内容，不是 commit）
    "contextHash": "sha256:9c1f…",          // 生成判决时的知识版本，留痕用 📋 未实现（§12）
    "status": "passed",                     // passed | failed
    "gates": [
      { "id": "change-verify", "status": "passed" },
      { "id": "check",         "status": "passed" },
      { "id": "dsl-test",      "status": "passed" }
    ],
    "at": "2026-11-24T09:30:00Z",
    "by": "cli"                              // 当前唯一载体（MCP 还没有 verify 工具）；**不接受 agent 自报**
  }
}
```

- `beforeHash`（既有，逐 item）保护**并发**：提案生成后目标文件被别人改过 → 409。
- `verification.afterHash` 保护**内容一致**：验完到应用之间 `after` 被改过 → 409。

> **现状（2026-11-26 起）**：`verification` 已落盘；`gates` 真的跑三门——`change-verify`（与 apply 同一份
> 按 kind 结构校验）、`check`（跨文件引用：菜单/调度/模型/逻辑）、`dsl-test`（仅当 `.modu/tests/` 有工件）。
> 后两门在**派生的一次性环境**里跑：复制配置、不带数据/提案/审计，跑完即删、不进 `envs.json`
> （`envs.ts` 的 `scratch` 语义）。`contextRevision` / `contextHash` 仍未实现（§12「未开始」）。

**落地口径（2026-11-26，`verify:changeset` 253 项）**：

- 门禁强度：**硬**（缺判决 409、`failed` 409、`afterHash` 不符 409）；
- 逃生口：`modu change apply … --allow-unverified`——必须显式传、落审计 `changes.apply.unverified`，
  系统默认永不放弃；
- `modu change verify --project <目录> --id <cs-…> [--target uat|prod]` 产出判决：`change-verify` 与 apply
  是**同一份** `validateChangeItems`（结构），此外跑 `check` / `dsl-test` 两门真门禁（见上）。
- **判决上限**：page 的**物料级**校验（未知物料/未知属性）仍需物料表，服务端二进制不背（R6a/R6b 边界），
  仍在 `modu validate` / MCP `spec_apply`。判决不是「页面好不好用」的证据，只回答「应用器与项目校验会不会拒」。
- 判决不是状态：`verification` 不参与状态机，`draft → submitted → approved` 一字不改。
- 两把锁各管一件事，不要合并成一个字段（这是上一版 `revisions{target,context}` 的错误：语义会和
  `beforeHash` 撞车）。

### 4.3 缺口 v1（`.modu/proposals/gaps/<id>.json`）

必填核心（少了任何一条，`report_gap` 拒收；这是把门禁的要求前移到写入侧）：

```jsonc
{
  "version": 1,
  "id": "gap-20261124-gantt-reschedule",
  "title": "甘特改期没有落库通道",
  "problem": "拖拽改期只改本地视图，刷新即丢",
  "proposal": "给 Gantt 物料开 onReschedule 动作，走既有命令管道",
  "status": "open",                       // open | accepted | delivered | rejected
  "priority": "P1",                       // P0..P3，**排序轴之一**（应用侧）
  "frequency": 3,                         // **1..5 评级**，不是次数（平台台账口径）
  "occurrences": 4,                       // **次数**，跨应用聚合用（新增字段，别再挤进 frequency）
  "impact": ["trend"],                    // 受影响应用，非空
  "source": "docs/requirements/materials-gap-analysis.md#甘特",  // **必须指向存在的文件**（verify:gaps 会检查）
  "workaround": "只读甘特 / 手改 JSON",     // open/accepted 必填
  "createdAt": "2026-11-24T02:20:00Z",
  "versions": { "platform": "0.2.0", "mcp": "1.0.3", "contract": 1 }
}
```

可选：`expected` / `actual`（承接旧台账 `today`）、`capability`（必须是已知能力 id）、`layer`、
`evidence[]`、`visibility`（internal | public）、`duplicateOf`、`deliveredBy`（delivered 必填）、
`requirement`、`note`。

**查重映射（零改动方案）**：`duplicate` 不是允许状态（门禁只有 4 个），重复项写
`status: "rejected" + duplicateOf: "<原 id>"`，`occurrences` 累加到原条目。等真需要按 duplicate 统计
再扩状态集（那时改门禁 + 台账口径 + 文档三处）。

**证据**：`evidence/<id>/manifest.json` 记 `{path, sha256, bytes, kind, redacted}`；默认只收小文本
（命令输出、最小 spec 片段、脱敏请求/响应），二进制不收。P0/P1 缺口至少一条 `evidence` 或 `repro`。

### 4.4 知识条目（`.modu/mcp/context/<kind>-<slug>.md`）

> ◐ 2026-11-25：最小实现已落（base 只保留 `.modu/mcp/context/` 目录约定；实现与 `context_*` 工具在 Pro）——
> 一文件一条目、正文必须带 why、≤2KB、预算摘要（超预算标 `truncated`）、不落索引。
> 已补：`context_bootstrap`（扫 project.json + specs 标题产草稿，默认不写盘）、`modu://context` 资源（与 context_get 同一份摘要）。
> 已补：`context_lint`（确定性五查：why/长度/workItem 悬空/同 kind 标题唯一/kind 合法；
> 语义冲突刻意不自动判——会误报的检查比没有检查更糟）。
> `context_review` 已按 **A 形态（约定带可执行断言）** 落地极小版：只支持 `check-forbid` 正则命中即违规——
> 它只回答「明确写死的禁止」，不做品味判断，因此零误报、可进门禁；断言非法当问题报，不静默跳过。

```markdown
---
id: ctx-0007
kind: convention            # profile | convention | requirement | decision | glossary
status: active              # draft | active | superseded
title: 页面权限码命名
tags: [iam, pages]
workItem: wi-20261124-01    # 可选：指回工作项，不复制其状态
supersedes: [ctx-0003]
source: { type: user, ref: "docs/requirements/iam.md#L120" }   # scan/agent 必须带 ref
revision: sha256:5b7e…
updatedAt: 2026-11-24T03:00:00Z
---

页面权限码统一 `modu.page.<id>.read|write`。

**why**：casbin 的 keyMatch2 需要固定前缀才能批量授权；权限矩阵按前缀分组展示。
```

- 正文 ≤2KB，**必须有 why**（没有理由的约定无法判断何时该推翻）。
- `kind=convention` 的 `source.ref` 必须指向存在的锚点；lint 校验锚点不存在即红——和 `verify:gaps`
  对 `source` 的要求同款，避免抄成第二份会腐烂的约定。
- 不落生成索引：`context_get` 扫目录现拼。

---

## 5. 生命周期与唯一允许的转换

| 对象 | 状态 | 允许的转换 | 谁推动 |
|---|---|---|---|
| 知识 | `draft → active → superseded` | 人确认 draft→active；新条目 supersede 旧条目 | MCP（`context_remember` / 审阅） |
| 缺口 | `open → accepted → delivered`；`open → rejected` | 只能前进，不能回退；重复项走 `rejected + duplicateOf` | 平台 triage；本地只读回同步 |
| 提案 | `pending → applied / failed`；`applied/failed → rolled-back` | 既有，不改 | `modu change apply/rollback` |
| 工作项 | **无状态机**（派生） | — | — |

**工作项状态派生规则**（纯函数，写进 `modu work status` 📋，也供 cockpit 列表用）：

```
blocked    ← 任一 changeset.verification.status=failed
          或 任一 changeset.status=failed（apply 失败）
          或 任一 changeset 还在 draft / submitted（等人）
in_review  ← 其余（都已判决、还没应用完）
done       ← 全部 changeset.status=applied 或 rolled-back
open       ← 还没有关联提案
```

派生结果**可以缓存**（列表页要快），但缓存必须带 `derivedFrom`（changesets 的 revision 列表）与
`derivedAt`；缓存与派生函数不一致时以函数为准。

---

## 6. 十个不变量（每条都可断言）

1. `.modu/mcp/**` 不被 `check` / `build` / `pack` / `release` / `backup` 读取或打包（新命名空间必须有守门）。
2. 平台任何代码不读 `.modu/mcp/`；`modu check` 不因未知目录报错（现状：`check.ts` 只读已知文件，无目录扫描）。
3. `apply` 要求 `verification.status=passed` 且 `afterHash` 与当前 `after` 一致；`by` 只能是 `cli|mcp`。
4. `beforeHash` 与 `afterHash` 两把锁各自独立，缺一即 409。
5. gap 必填核心缺一，`report_gap` 拒收（不落半成品文件）。
6. `frequency` 恒为 1..5；次数只写 `occurrences`。
7. gap 的 `source` 必须指向存在的文件/锚点；证据只收小文本且必须有 manifest。
8. 知识条目不抄 spec 副本、不存凭据/PII/原始对话/易变数据。
9. 记忆不进任何强制判定：`validate/check/apply` 的结论与 `contextRevision` 无关。
10. 缺口推送**只显式**：先 `feedback_preview` 展示原文，用户确认才发；无自动遥测。

---

## 7. 工具面与顺序

| 期 | 工具/动作 | 类型 | 说明 |
|---|---|---|---|
| P0 | `report_gap` v2 | 改 | 统一 schema + 必填核心 + 证据目录写入 |
| P0 | `modu gap list --json` 📋（加 `--public` / `--open`） | 改 | 复用既有动词（已有门禁），不新造 `modu gaps` |
| P0 | `.modu/mcp/context/` 目录 + front-matter 规格 | 新增 | 先定格式，工具后写（这一页就是规格） |
| P0 | `context_bootstrap` / `context_get` / `context_remember` 📋 | 新增 | 闭环：扫项目产出 10–20 条 draft → 人确认 → upsert（CAS + 备份 + 审计） |
| P1 | `modu change verify` | 新增 | **结构判决**（与 apply 同一份按 kind 校验）+ `check`（跨文件引用）+ `dsl-test`（有 `.modu/tests/` 时）——后两门在派生的一次性环境里跑；写 `verification`，failed 落盘并退出非零 |
| P1 | `change apply` 预检 | 改 | 校验 verdict + afterHash（`changeApply.ts` 既有预检位） |
| P1 | `modu work start\|list\|show\|attention` | 新增 | 工作项最小 CRUD + 派生状态（无 `status` 子命令：状态派生，不落盘） |
| P1 | `context_lint` / `context_review` 📋 | 新增 | 冲突/过期/重复/断链；spec 对照约定出违规项 |
| P2 | `gap_export` / `feedback_preview` / `feedback_push` / `gap_sync` 📋 | 新增 | bundle → 预览 → public feedback 仓 issue（客户自己的认证）；`gap_sync` 只读回状态 |
| P2 | 提案带 `contextRevision`（写侧） | 改 | `submit_spec` / `spec_apply` 入参 + 变更警告（不阻断） |
| P2 | `modu://context` resource + `initialize.instructions` 一句话 | 改 | 协议层已就绪（`resources/list`/`read` 与 instructions 均已实现），只加条目 |

**顺序的一条硬理由**：P0 的三件（gap schema / front-matter 规格 / gitignore）是后面所有工具与平台 ingest 的
共同地基；先写它们，再写工具，否则每个工具都要再改一次格式。

---

## 8. 六个「趋于合理」的选项

每个都只列真争议点；**推荐项**是本文其余部分的依据，其余选项保留为「什么时候该改主意」。

### V1 · gap 台账放哪
- **A（推荐）留在 `.modu/proposals/gaps/`**，靠 §3 的反忽略链进 git。代价：`.gitignore` 多 8 行，且必须
  写注释防回退。收益：约定已存在（`report_gap` / `modu gap` / gap CLI 门禁三处都用它），零迁移。
- **B 挪到 `.modu/gaps/`**，语义更干净（proposals 是"待审"，gap 是"记录"），要改 3 处代码 + 1 处门禁 +
  文档若干。**改主意的触发**：如果出现第三种也想进 git 的 proposal 子类，说明 `proposals/` 这个名字已经
  撑不住，那时整体重构比逐条反忽略好。

### V2 · 工作项状态：派生还是落盘
- **A（推荐）派生**，文件里没有 `status`/`stage`。代价：列表页要算一次（可缓存，带 `derivedFrom`）。收益：
  状态机的数量从 5 降到 4，且**不可能与提案状态不一致**。
- **B 落盘 `status` 字段**，查询简单、外部工具好接。代价：两处写、必然漂移，要靠 lint 校验一致性。
  **改主意**：当出现平台之外的消费者（第三方看板）需要直接读状态、且不愿意跑派生函数时。

### V3 · 记忆怎么进上下文
- **A 纯 pull**：`context_get` 按需取。代价：agent 可能忘记调用（靠 `instructions` 提示）。
- **B 纯 push**：每次 MCP 响应附 ≤2KB 摘要。代价：每条响应都变长，且读写工具会把预算浪费在无关条目。
- **C（推荐）混合**：`context_get` 给全文/检索；**状态信号**（工作项现状 ≤20 行）由平台 push 到每次
  写工具响应里。理由是两者性质不同——事实该 push（agent 不该靠记性知道自己在哪），知识该 pull（未必
  用得上）。
- **改主意**：如果实测 `context_get` 调用率 <30%，把 push 的预算从 2KB 调到 4KB 并加"上次摘要未变则不重发"。

### V4 · 缺口怎么反馈到平台
- **A（推荐）public feedback 仓 issue**：主仓私有，外部客户没有 collaborator 权限，必须单开一个无代码仓；
  表单字段对齐 gap schema，bundle 贴 JSON 或附件；认证用客户自己的 `gh`/token，MCP 不托管凭据。
- **B 平台 endpoint `POST /v1/gaps`**：license token + multipart + 幂等 + 回执。适合证据多、要聚合频次的
  场景。**改主意**：单月收到 ≥20 个 bundle 时（人工搬运成本超过做一个 endpoint）。
- **C outbox 落盘 + 人工上传**：永远保留作兜底，不单独作为主通道。
- 三者共用一条纪律：**先预览后发送，绝不自动遥测**。

### V5 · 判决粒度
- **A（推荐）一次 verify 写一个 `verification` 块，内含 `gates[]`**。代价：单条记录变大。收益：一次读写、
  一个 verdict、与 `apply` 的校验点一一对应。
- **B 每道门一条记录**（`verification/<gate>.json`）。收益：能保留历史多次运行。代价：要定义"以哪次为准"。
  **改主意**：当需要「昨天 failed、今天 passed，两个都要留」时——那时把 B 作为 A 的历史追加
  （`verification.history[]`），不要改目录结构。

### V6 · 私有命名空间怎么守
- **A（推荐）一条可执行断言**：新增一个小门禁，断言 `build`/`pack`/`release` 的产物文件清单里不含
  `.modu/mcp/`，以及 `check` 不读它。代价：一个新脚本。
- **B 只写文档声明**。代价：下一个人加 `cp -r .modu` 时没人拦——这正是 Mastra 踩过的坑
  （`.dockerignore` 漏了数据目录就是泄密）。**改主意**：不要改，A 很便宜。

---

## 9. 接缝清单（文件级，改哪里一目了然）

| 文件 | 改动 | 影响面 |
|---|---|---|
| `scripts/modu-mcp-service.mjs`（已迁 mesa-pro） | `reportGap` 加必填校验与证据写入；`RESOURCES` 加 `modu://context`；`initialize.instructions` 加一句「动手前先 `context_get`」；新工具 5+ 个 | MCP 面 |
| [scripts/modu.mjs](../../scripts/modu.mjs) | `gap list` 加 `--public`/`--open`；新动词 `work` 与 `context` 📋 | CLI 面 |
| [modu-server/src/changeApply.ts](../../modu-server/src/changeApply.ts) | 预检加 `verification` 校验（与既有 `beforeHash` 校验同处） | 应用器 |
| [scripts/verify-gap-cli.mjs](../../scripts/verify-gap-cli.mjs) | 覆盖 schema v1 必填核心、证据 manifest、`frequency` 1..5 | 门禁 |
| [.gitignore](../../.gitignore) | ✅ §3 的反忽略链 + 注释（2026-11-26 落地，`verify:docs` D10 守） | 全仓 |
| [docs/README.md](../README.md) · [docs/requirements/README.md](README.md) | 本文登记 | 文档门禁 |
| 不需要改 | [modu-server/src/check.ts](../../modu-server/src/check.ts)（无目录扫描）、[backup.ts](../../modu-server/src/backup.ts)（只备库） | — |

**一条要写进文档的提醒**：`modu backup` 只备数据库（`.modu/.data`），**记忆与提案的持久性押在 git 上**。
不写清楚，客户会以为 `modu backup` 带走了记忆。（✅ 2026-11-26：`.gitignore` 反忽略链已落地，
`proposals/{changes,gaps,requirements}` 会真的进 git；应用记录 `.applied/` 仍不进。）

---

## 10. 不做

- 向量库 / RAG（<100 条，Markdown + grep 够；真到几千条再说）。
- 自动上传遥测。
- 把 spec / model / menu 副本抄进记忆（指路，不抄写）。
- 用记忆替代平台校验（原则 4）。
- 第三份 gap 台账（现已有三形，合并为 v1 一份 + 平台 ingest 映射）。
- 双向文件同步（上一轮「回填滞后 6 天」的根因；只做显式 `gap_sync` 拉取）。
- 记忆加密锁死（客户停付也要能读）——代价是 PII/凭据绝不进记忆，靠 lint 兜。
- 第五个状态机（工作项派生，见 V2）。

---

## 11. 验收反例（每期至少一条能跑的失败用例）

| 期 | 反例 | 期望 |
|---|---|---|
| P0 | `report_gap` 缺 `source` 或 `impact` | 拒收，不落半成品文件 |
| P0 | 两条 `active` 的 convention 互相矛盾 | `context_lint` 报冲突并给出两条 id |
| P0 | 证据文件 > 阈值或含疑似密钥 | 拒收 / 标记 `redacted:false` 并拦下推送 |
| P1 | 提案没有 `verification` | `change apply` 409，提示先 verify |
| P1 | verify 之后 `after` 被改（`afterHash` 不符） | 409，提示重新 verify |
| P1 | `verification.by` 写成 `agent` | 拒收（枚举只允许 cli/mcp） |
| P1 | 工作项派生状态与提案状态不一致 | 以派生为准并在列表标 `stale` |
| P2 | `feedback_preview` 未确认就调用 `feedback_push` | 拒绝发送 |
| P2 | 重复缺口（标题/能力相同） | 不新建，`occurrences+1` + `duplicateOf` |
| P2 | 构建产物里出现 `.modu/mcp/` | 门禁红 |

---

## 12. 实施状态快照（2026-11-25，一次性盘点）

> 本节是**日期快照**，不是规范；真值以代码与门禁输出为准。

**已落地（均带门禁证据）**

| 块 | 内容 | 证据 |
|---|---|---|
| 术语 | harness＝驾驭层，按件分（供给件/领域驾驭/交付台/通用驾驭）；收费边界落在件上 | ai-harness §1.2 · open-core-split |
| 领域循环 | `repair_turn`（MCP）· `runSpecLoop`（core）· `modu generate`（燃料 flag→env→`.modu/ai.json`；借进程 `--a2a` / `--opencode` / `--pi`） | verify:mcp / verify:ai 全绿 |
| 评估 | 8 条骨架任务 + 12 条案例台账任务（`--tasks` 外挂）· `modu eval` 离线跑 | verify:ai 52 |
| 语料 | 5 类坏 spec，回放锁「失败理由不变」 | verify:ai 52 |
| 判决 | ChangeSet `verification` + **硬门禁**（缺/失败/偷换内容 409）+ `check`/`dsl-test` 真门禁（派生环境） + `--allow-unverified` 逃生口（落审计） | verify:changeset 253 |
| 工作项 | `.modu/workitems/<id>.json` · `modu work start/list/show/attention` · MCP `work_create/list/attach`（agent 侧闭环） · 状态派生 | verify:changeset / verify:mcp 全绿 |
| cockpit | 变更详情显示判决与工作项 | cockpit/core tsc |
| 契约 | §2.2 五维表（55 行叶子）· §2.3 不对称矩阵 · §2.4 载体契约（`REPO_ONLY` 双向对拍） | verify:cli 11 |
| MCP 记忆 | `context_remember/get/bootstrap/lint/review` · `modu://context` 资源 · 正文必带 why | verify:mcp / verify:ai 全绿 |
| MCP prompts | `modu-authoring` / `modu-repair` 两个模板 | verify:mcp 148 |

**待决（阻塞在本文件之外）**

1. `context_review` 的形态：约定怎么表达成可判规则（A 带断言 / B 仅 LLM 提示 / C 不做）。
2. `validateSpec` 拦不拦未知属性（A 报错 / B 只警告 / C 不动）。
3. 门槛表 v1：需要真模型端点与凭据（离线评估，不进 CI）。

**未开始（计划内，不是缺陷）**

- ~~P2 注意力视图~~ ✅ 2026-11-25（`modu work attention`，五桶派生不落盘）；
~~P3 并发准入~~ ◐ 2026-11-25（`modu-server/src/workLease.ts`：2 槽位 + 排队位置 + 死 pid/心跳陈旧回收，`modu generate` 开工占位、结束释放；跨主机协调未做——与 dataLock 同一诚实边界）。
- `contextRevision` / `contextHash`（§4.2 目标字段；写侧 P2）。

**2026-11-26 修补（本轮，均带门禁）**

- `.gitignore` 反忽略链落地：`proposals/{changes,gaps,requirements}` 进 git、`.applied/` 仍忽略（`verify:docs` D10）；
- MCP `work_create` 补 `channel:"mcp"`、删掉从未落盘的 `note` 参数（`verify:mcp` 断言）；
- 删除工作项的 `origin.trusted`（自报布尔；判断来源只看 `channel`）；
- `modu help` 补 `work` / `change verify` / `mcp` / `help`（`verify:cli` 覆盖断言）；
- `change verify` 接真门禁：`check` + `dsl-test` 在派生的一次性环境里跑（`envs.ts` 新增 `scratch`）；
  `verification.by` 收敛为 `"cli"`（MCP 没有 verify 工具，不留没有写入者的枚举）；
  `verify:changeset` 加「结构过、check 抓到跨文件引用缺失」反例。

**一条纪律记录**：本轮起所有「判决/状态」都不落盘或只落可派生字段——工作项状态、预算摘要、语料期望
全部现算；唯一落盘的新状态是 `verification`（它是判定证据，不是过程状态）。
