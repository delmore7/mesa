# 交付闭环二期：变更预览 · 渠道决策 · 自动档位（方案与实施计划）

> 状态：📋 **提案**（2026-11-26）· 未排期、不改任何现行约束。
> 来源：① [mastra-factory-analysis.md](mastra-factory-analysis.md)（2026-11-24 拆解）；
> ② 2026-11-18 Factory 新能力发布（app previews / Slack-native / 可换边界，官方博客一手信息）；
> ③ 一期落地状态见 [agent-delivery-loop.md](agent-delivery-loop.md) §12（判决/工作项/注意力/准入单机/记忆/缺口，均带门禁证据）。
> 本文是**二期增量**：只列一期之后仍可借鉴的部分，已落地项不再重复。
> 排期纪律：任何条目进入执行前，按 [delivery-plan-2026Q4.md](delivery-plan-2026Q4.md) §8 变更控制
> （明确验收 + 落本文 WBS 的某一层）。

---

## 0. 一页结论

1. 一期已把「可复核的推进」骨架立住：判决 409 三反例、工作项派生状态、五桶注意力、单机 2 槽位准入。
   二期只补三件——**预览**（看得见才敢合）、**渠道**（在现有 IM 里知道并一键跳转）、**自动档位**（事实驱动的自动应用）。
2. Factory 的教训排序不变：先分段闸门（一期已做）→ 预览（R1）→ 自动档位（R2）→ 渠道增强（R3，耦合 Q4 M2）。
   跨主机准入登记为观察项（D），零动作。
3. 三条红线：① 预览绝不写真实目标（一次性派生环境，拆了即弃）；② 渠道里没有写通道（只有深链，
   决策仍回 cockpit 端点）；③ 高风险 kind 永远人审，自动档位的事实判据复用 MBEL，前置仍是判决 passed。
4. 零动作项：**可换边界**（模型/环境/部署）。modu 已满足——MCP 宿主无关（铁律 10）+ 燃料三路径
   （[ai-harness.md](ai-harness.md)）+ 三种运行形态。Factory 的 personal/hybrid/org 模型选择对应
   「宿主选 harness」，平台不掺和，无需任何实现。

---

## 1. 现状盘点（实测 2026-11-26）

| 项 | 现状 | 证据 |
|---|---|---|
| 判决 verification | 已落地，硬门禁（缺/failed/偷换内容 409）+ `--allow-unverified` 落审计 | agent-delivery-loop §12 · `verify:changeset` |
| 工作项/注意力 | `modu work start/list/show/attention`（五桶派生不落盘）；MCP `work_create/list/attach` | 同上 |
| 并发准入 | `workLease` 2 槽 + 排队位置 + 死 pid/心跳陈旧回收；注释明说「**不是分布式锁**——跨主机部署时」 | [workLease.ts](../../modu-server/src/workLease.ts) |
| env 体系 | 派生环境 = 复制配置**不复制数据**（独立 `.modu/.data`、独立 appId）；`change apply --target <env>`；`env promote`（beforeHash 在 prod 侧并发保护） | [envs.ts](../../modu-server/src/envs.ts) · [envPromote.ts](../../modu-server/src/envPromote.ts) |
| 通知 | `hooks.json` 是**入向**事件通道（HMAC 信封）；出向「状态变更通知」在 Q4 M2 规划内 | [hooks.ts](../../modu-server/src/hooks.ts) · delivery-plan M2 |
| cockpit 预览 | 页面设计器的 workbench 实时预览（内存草稿，B2 真实数据预览）；**无 ChangeSet 级预览** | [studio-cockpit.md](studio-cockpit.md) §3.4–3.5 |
| 自动档位 | **不存在**（全仓 grep `autoApply`/`policy.json` 仅两处文档命中） | mastra-factory-analysis §5-F |

---

## 2. R1 变更级预览（「先看再合」）

**问题**：决策页只有 JSON diff。Factory 的实证是「可点真应用 > 截图与代码」（app previews 是他们
11 月加載的旗舰能力）；modu 一期把「过得去过不过」做硬了，但「合不合」仍靠人脑渲染 JSON。

**方案**：`modu change preview <id> --project <dir>`，五步生命周期：

1. **判决前置**：复用 `changeApply` 既有预检（`verification.status=passed` 且 `afterHash` 一致）——
   预览与 apply 过同一道门，不存在「没验过的预览」。
2. **一次性派生环境**：用 [envs.ts](../../modu-server/src/envs.ts) 的派生语义（复制配置不复制数据），
   落在**临时目录**（临时目录方案是本仓门禁的既有约定），标记 scratch、不进 `envs.json` 登记表
   （或登记带 `scratch:true` 且 `check` 忽略——随实现定，不许污染环境清单）。
3. **在派生环境 apply 该 ChangeSet**（提案本体从源项目 `.modu/proposals/` 读——派生目录不复制 proposals，
   这是 envs.ts 既有语义，正好防递归）。
4. **`modu serve <派生目录>`** + 随机端口，打印 URL 与 TTL。
5. **TTL 到期或 Ctrl-C**：停 serve、删目录；审计一行 `changes.preview`（只记 id/环境目录/时长）。

cockpit 变更详情页加「预览」按钮：走既有同源端点起预览并回显 URL——不开新写通道。

**关键细节**：

- 派生环境数据独立（空库或按 seeds 起），预览看到的是「结构与配置生效」，**不是 prod 数据**——
  按钮旁文案写死「预览验证结构与配置，不验证生产数据」（数据源默认只读铁律的反向提醒）。
- kind=iam 的 ChangeSet 在派生环境里登录态/用户与源项目无关（派生库独立天然满足）。
- 预览期间源项目被别人改：互不影响、互不回写（派生目录是单向复制起点）。

**不做**：E2B/microVM、常驻预览仓与稳定 URL、跨变更共享预览池、预览页内嵌 diff 视图（cockpit 已有 diff）。

**验收反例**：

| 反例 | 期望 |
|---|---|
| preview 后对源项目做目录 digest 对比 | 零变化（这是新门禁的核心断言） |
| preview 未 verify 的提案 | 409（与 apply 同码同位） |
| TTL 到期 | 目录删除、端口释放、审计有 `changes.preview` 一行 |
| 预览期间源项目 prod 被改 | 预览不受影响，且不产生任何回写 |

---

## 3. R2 自动化档位（`.modu/policy.json`）

**问题**：apply 只有「人来决策」一条路；判决里已经有一批平台自己产出的事实（kind/targets/diff/gates）没人消费。

**方案**：可选文件 `.modu/policy.json`，**缺省不存在 = 全部人审**（系统默认永不自动化）：

```jsonc
{ "version": 1,
  "autoApplyWhen": "kind in ['page','theme','menu'] and ctx.diffLines < 400 and ctx.gates.check == 'passed' and ctx.gates.dsl_test == 'passed'" }
```

- **授权来源 = policy 文件本身，不是提案来源**。modu 当前三条写通道（本机 CLI / stdio MCP / 回环 cockpit）
  都在这台机器上，cockpit 无账号（v2.8）、`author` / `decision.by` 全是自报——没有可判的「可信来源」。
  工作项曾有的 `origin.trusted` 已删除（自报布尔，注释自己写「不参与判定」）。所以：**人写 policy、进 git、
  可 blame 可 review**，规则命中即视为「人已经预先批准了这类变更」。要做来源信任，先有身份源（另一个立项）。
- **求值器**：MBEL 内核（[business-logic.md](business-logic.md)，不新造 DSL）。事实集只放
  **平台自己产出、不可自报**的字段：`kind`、`targets` 路径、diff 行数/文件数、
  `verification.gates` 的 id/status（`check` / `dsl-test` 由派生环境里的真门禁产出）、
  是否触及 `iam.json`/secrets。
- **执行位（这次改过）**：`changeApply` 只接受 `approved`（[changeApply.ts:289](../../modu-server/src/changeApply.ts#L289)），
  所以「预检之后、写盘之前」已经是人审**之后**，政策在那里求值省不了人审。求值位必须在
  **`change verify` 写完判决之后**：命中 → 代行批准（`decision.by = policy:<sha256>`，审计
  `changes.auto-approve`）→ 再 apply（审计 `changes.auto-apply`）；未命中 → 只写判决，等人审。
  **判据快照落审计**（规则原文 + 求值事实 + 结论）；无 policy 时人工链路**零变化**。
- **落点**：缺省只对 `--target uat` 生效；`prod` 永远人审（promote 同理）——防「第一次实现就在生产上自动写」。
- **dry-run**：`modu change verify --dry-run` 打印判定依据（哪条事实、哪个值、什么结论）——
  不是 `apply --dry-run`：apply 在状态机上已经过了人审，拿它当解释入口会误导。
- **红线**：① `kind in ['iam','datasource','logic','model']` **代码里永远人审**——policy 写了也无效，
  求值器对该集合短路成人审并在审计里记原因；② policy 是**授权**，不是**内容信任**：规则只能引用
  门禁产出的事实，不能引用作者/来源/自报字段；③ 前置 = 判决 passed 且 afterHash 一致（与人工同门）；
  ④ `verification.by` 当前只允许 `cli`（MCP 没有 verify 工具），不新增 agent 自报。
- policy.json 本身随项目进 git、`modu check` 校验合法性（引用字段、MBEL 语法）。**不进 ChangeSet kinds**：
  改档位是治理动作，人直接改 + check 兜底，别把治理也自动化。

**不做**：LLM 当判官、按「谁提的」放行高风险 kind、来源可信度字段、规则热加载（重启生效即可）。

**验收反例**：

| 反例 | 期望 |
|---|---|
| 高风险 kind 规则命中 | 不自动；审计记「降级人审 + 原因」 |
| policy.json 语法/引用字段非法 | `modu check` 红 + verify 拒读 |
| 判决 failed 的提案规则命中 | 不自动（verify 已判 failed） |
| 无 policy 文件 | 全链路行为与现状完全一致（回归门禁断言） |
| 命中但 target=prod | 不自动（prod 永远人审） |
| 规则引用 origin/author 等自报字段 | 事实集没有该字段 → check 拒收 / 求值报错 |

---

## 4. R3 渠道内知道与跳转（耦合 Q4 M2 通知）

**问题**：人要知道「有单子等决策」得主动开 cockpit。Factory 的解法是 Slack 原生（ship from the thread）。

**方案（最小）**：Q4 M2 出向通知的 payload 里带齐四件：`workItemId`、`changesetId`、判决摘要
（gates 状态一列）、**cockpit 深链**（decision 页 anchor）。人在渠道里收到 → 一键跳 cockpit 决策。

- **红线**：渠道里**没有按钮式写操作**。铁律 10 + [app-integration-boundary.md](app-integration-boundary.md)：
  应用侧写通道唯二（CLI/MCP）；`POST /api/changes/:id/decision` 是平台治理通道，不往 IM 里开第三个。
  Factory 的 in-thread approve 背靠的是它内存态 approval（官方明说重启即 stale）——modu 的审批在库里、
  冻结审批人快照，**别为了「实时感」在渠道里开写口**。
- 可选增强（同批）：payload 带安全摘要（目标文件清单 + gate 列 + diff 行数），让人不开页面就能初筛
  「这单要不要现在看」——这是 Mastra「终报 + 注意力」思想的渠道投影。

**不做**：ambient 模式、生成式 UI、语音、渠道内审批按钮、多渠道路由矩阵。

**验收**：payload 断言全绿（deepLink 指向的端点必须存在）；M2 未落地时本方案零生效面、零改动。

---

## 5. D 观察项：准入跨主机（零动作，只登记）

现状：`workLease` 单机 2 槽；代码注释自己写明「不是分布式锁——跨主机部署时」。

**触发式方案**：出现真实多主机 serve 时——真 PG（DSN）形态把 lease 落库并带 **fencing token**
（拒陈旧写入）；PGlite 单写者形态维持单机诚实边界（与 dataLock 同款）。

- 触发条件：≥2 个 serve 进程同时管理同一项目的真实部署出现，才立项。
- Mastra 的账单提醒：无 fencing 时陈旧执行写入**不会被拒**（只告警）——要做就带 token，不做半吊子。
- 不做：基于文件的跨主机锁。

---

## 6. 实施计划（三批 + 观察项；均不进 Q4 排期）

| 批 | 交付 | 工作量 | 验收（可跑） | 依赖 |
|---|---|---|---|---|
| **R1 预览** | `change preview` 子命令 + 一次性派生环境 + serve/TTL 拆除 + cockpit 按钮 | 3–4 人日 | §2 四反例全过；新增 change-preview 门禁（**源目录 digest 零变化**为核心断言；R1 落地时注册进 `package.json`） | envs.ts / changeApply 既有预检 |
| **R2 档位** | `policy.json` + MBEL 求值（verify 判决之后）+ 代批准/审计快照 + `verify --dry-run` + check 校验 | 3–4 人日 | §3 六反例 + 回归「无 policy = 行为零变化」 | 复用 MBEL 内核 + `verify` 的 gates；与 R1 无依赖 |
| **R3 渠道** | M2 通知 payload 增 workItemId/deepLink/摘要 + 断言 | 0.5–1 人日 | payload 断言全绿 | **Q4 M2 通知落地**（耦合不抢跑） |
| D 准入跨主机 | （观察，不排期） | — | — | 触发条件出现才立项 |

- **优先序**：R1 > R2。理由：预览是自动档位的信任前置——先让人看得到，再谈自动合（Factory 的
  推进顺序同款：previews 先于更深的自动化）。
- 新门禁两条（change-preview 与 policy），命名随既有 verify 家族风格，各自落地时才注册进 `package.json`
  （本文只定验收口径，不预写命令名——防规划被任务卡抄成「已排期」）。
- 进入执行时按 delivery-plan §8：从缓冲周扣、不延后已承诺里程碑。

---

## 7. 接缝清单（文件级）

| 文件 | 改动 | 影响面 |
|---|---|---|
| [modu-server/src/envs.ts](../../modu-server/src/envs.ts) | scratch 派生语义（临时目录、不进/标记于 `envs.json`） | env 面 |
| 新增 `modu-server/src/changePreview.ts` | 派生 → apply → serve → TTL 拆除的生命周期（复用 changeApply 预检与 applyRecord） | server |
| [modu-server/src/changeVerify.ts](../../modu-server/src/changeVerify.ts) | 自动档位求值位（判决写完、apply 之前）+ policy 读取 + 代批准 | 应用器 |
| packages/core MBEL 求值器 | 纯复用（事实对象由 changeVerify 组装） | core |
| [modu-server/src/check.ts](../../modu-server/src/check.ts) | `policy.json` 合法性校验 | check |
| CLI（`scripts/modu.mjs` / cli 面） | `change preview` 子命令 + `verify --dry-run` | CLI 契约（cli-surface-contract-v2 列序同款登记） |
| cockpit 变更详情页 | 「预览」按钮（R3 的 deepLink 生成处同页） | cockpit |
| M2 通知侧（R3） | payload 增字段——具体文件随 M2 落点定 | integration |
| docs 索引 | 本文件已登记 docs/README.md §1.4 + requirements/README.md | 文档门禁 |

---

## 8. 风险与铁律冲突点

1. **预览不能变成第三写通道**：一次性环境 + 审计记 `changes.preview` + 源目录 digest 断言进门禁。
2. **autoApply 错误假设下传**（Factory 实证：triage 误判生成需关闭的 PR）——高风险 kind 硬编码人审 +
   判决绑 afterHash + 一键回滚（既有）兜底。
3. **渠道按钮 = 第三写通道**，明确禁止（§4 红线）。
4. **审计放大**：`changes.preview` 与 auto 判据各一行起步；cockpit 列表走索引字段、不 join 审计（既有纪律）。
5. **预览 ≠ 验数据**：派生环境数据独立，UI 文案必须写清楚，避免「预览过了 = 数据也对」的错觉。

---

## 9. 不做（继承 [mastra-factory-analysis.md](mastra-factory-analysis.md) §6）

durable run 引擎 / OM 上下文压缩 / E2B 沙箱 / judge 模型判完成 / 多 board 与自定义阶段数据化 /
Slack ambient · 生成式 UI / 渠道内写操作 / 微 VM 隔离（modu 的隔离边界是「写哪个目录 + 走哪条通道」，已有）。
