# 水质监测 · 业务说明

> 读者：想理解这个案例「业务上是什么」的人。配套：[README.md](README.md)（治理演练记录）· [modu-directory.md](modu-directory.md)（.modu 目录拆解）· 环境派生版见 [../water-quality-uat/](../water-quality-uat/)。
>
> 建议顺序：先本文（业务），再 [modu-directory.md](modu-directory.md)（逐文件配置），最后 [README.md](README.md)（治理演练全链记录）。

## 1. 一句话业务

监测点按期录入水质与计量数据，系统按参数表阈值当场判定超标并量化倍率，异常走整改单生命周期——「录入 → 判定 → 整改」整条链都是可校验、可 diff、可测试的配置，不是页面代码。

> 口径说明：本案例 README 正文只登记治理演练记录；业务口径以本文与 [modu-directory.md](modu-directory.md) 为准，全部论断可回溯到 `.modu/` 下的实际文件。

## 2. 业务背景与边界

业务原型是给水/排水企业的日常巡检：进水口定期记录 COD、氨氮、pH 等指标，超标要量化严重度（超标倍率），异常事项开整改单，按「草稿 → 提交 → 审批/驳回 → 作废」流转。

本案例是平台**最早的示例项目**（AGENTS.md 铁律 2 v2.11 ⑦ 登记 `examples/` 落点时的先例）和 **L2 业务逻辑的深度测试床**：规则、命令、状态机、集成、页面表达式的每条语义都有 DSL 测试钉着（实测 41 用例全绿），平台的 DSL 门禁（`verify:dsl`）把它当全案例扫描的一员。

**auth:none 免登录演示**（project.json `auth: "none"`）的定位与代价，如实登记：

- 打开即用，无登录、无账号体系——匿名主体 `can()` 全放行、数据范围全量（AGENTS.md 2.3 v2.5：档位只作用于 workbench 端，「没有权限」是权限体系的特例，不是旁路）。
- 没有 `iam.json`：无用户/角色/授权数据。命令与状态机里声明的 `biz.*` 权限码**只备档不判定**——档位若升级为 `password`/`org`，这些码必须进 `.modu/iam.json` 的 `rolePermissions` 才能执行。
- `modu check --project` 对这份清单实测给出 1 条提示：「auth: "none" 的项目建议 readOnly: true：匿名部署不应指向可写或生产数据源（写通道本就被运行时门禁拦住，这里只是提醒）」。本案例的回应是**不声明任何接入数据源**（无 `datasources.json`）：取数用内置 mock 内存源，写动作全走命令管道，不碰任何真实库。
- 静态一致性由校验器守护：none 档 features 不得含 `system`——本案例 features 只有 `dashboard / pages / datasources`，符合。

它适合谁看：第一次想看懂「modu 的业务逻辑层长什么样」的人（规则/命令/状态机三层最全、体量最小）；不适合当权限或数据源的教材——那分别是 leave/shop 案例的主题。

本案例还是**治理演练的第一个真实载体**（[README.md](README.md)）：提案/审计回环此前只在门禁沙箱里跑过，第一次在真实项目目录留下 ChangeSet 与审计痕迹——`cs-20261106-governance-drill` 四步（提交 → 批准 → 应用到 UAT → 回滚），演练顺带把页面从旧布局 `.modu/pages/` 迁到 `.modu/specs/`，并派生了本案例的 UAT 环境。

**边界——本案例刻意不演示什么**：接入数据源（无 datasources.json）、IAM 与授权（无 iam.json）、菜单编排（无 menus.json）、项目模型与真表迁移（无 models.json）、定时调度（无 schedules.json）、领域事件订阅（无 hooks.json）。逐项原因见 [modu-directory.md](modu-directory.md) §1。

## 3. 谁在用

免登录单角色演示，没有角色矩阵。打开即用（`defaultRoute: "/"`，外壳 logo 💧）；侧栏只有「总览」——项目模式的业务页入口由 menus.json 全权决定，本案例不配菜单（见 [modu-directory.md](modu-directory.md) §1）。

`org-directory`（人员目录）页演示的是**页面取数形态**，不是组织授权：mock 源里的张三/李四/王五（水厂/污水厂，运行工/化验员）在页面挂载时装载全量，输入部门后 watch 联动重查，筛选为空串时零请求（读的克制）。它是「列表页怎么写」的样例——auth:none 没有组织语义，这个页面不承担 IAM 职责。

## 4. 核心业务流程

```
监测点录数 ──► 超标判定（规则）──► 整改单流转（状态机）
    │
    └─► 计量录入（页面表单 → 命令）──► 校验闸门 ──► 落库 ──► 事务提交后外推工作流
```

| 环节 | 载体 | 真实 id | 说明 |
|---|---|---|---|
| 计量录入 | 页面表单 → 命令 | `measurement-form` → `measurement.create` | 合同子项 × 数量 × 期次；金额 = 量 × 合同单价 × (1+税率)，单价经 ERP 集成取 |
| 录入校验 | 规则（命令 validate 插槽） | `measurement.create-check` | 超合同允许总量、关账期两类拒绝，拒绝不落库 |
| 改量 | 命令（乐观锁） | `measurement.update` | 携带期望版本，版本不符回 `VERSION_CONFLICT` |
| 进水超标判定 | 规则 | `inlet-exceed` / `inlet.excess-ratio` | COD/氨氮/pH 三指标阈值判定 + 超标倍率计算 |
| 整改单流转 | 状态机 | `rectify-order` | draft → pending → approved/rejected，draft/rejected 可作废 |

把一次真实录入走完（数值取自测试夹具）：合同子项 `c1` 单价 100、允许总量 10；参数 `taxRate 0.06`、`allowOverPct 0`、关账期 `2026-09`。

1. 表单提交 `itemId=c1, qty=6, period=2026-10` → 命令取合同单价、外呼 ERP 取价（桩返回 100）→ 金额 6×100×1.06 = **636** → 校验放行 → 落库一行 `status:"auto"`，审计记 ok。
2. 同输入再提交一次 → 命中幂等键 `[itemId, period]` → **返回首次结果、零新外呼**，审计记 replay。幂等的业务意义：网络重试、重复点击不会造成重复记账——这是计费类台账的底线。
3. `qty=99` 再试 → 超过允许总量 10×(1+0) → 拒绝话术「录入量超出合同允许总量」，错误码 `DECISION_REJECTED`，**不落库**，审计记 rejected；`period=2026-09` 同理被「期次已关账」拦下。
4. 改量走 `measurement.update`：带 `expectedVersion` 改 qty；拿旧版本改 → `VERSION_CONFLICT` 零写入，拿对版本重试成功。
5. 页面侧同步拿到回执：成功通知「已录入」，失败通知插值「录入被拒绝：<规则话术>」——拒绝话术从规则 `reason` 一路带到表单提交反馈。

整改单流转（状态机用例数值）：资料齐全（completeness 100 ≥ completeRequired 100）才能 `submit` 进 pending；资料不全（40）被 guard 拦下；pending 上 `approve` → approved、`reject` → rejected（同一审批权限码 `biz.rectify.approve`）；draft/rejected 可 `void` 作废；draft 想直接 `approve` 属非法事件，被状态机拒绝。

话术与守门各归各位，是这套流程的设计原则：**规则管「业务允不允许」并给出人话理由**（拒绝话术直达表单），**状态机管「流程走到哪了」**（guard 挡资料不全，非法事件直接拒绝），**命令管「事务与留痕」**（幂等、乐观锁、审计），**页面只负责采集与反馈**——任何一层都不越界写别人的判断。

两点诚实说明：

- 页面只接了**计量录入**这一条链。进水超标判定与整改单状态机是**配置级演示**：由 DSL 测试直接驱动（tier ①/③），`commands.json` 里没有 `rectify.*` 命令、没有页面触发状态机事件——生命周期先声明、由测试守护，命令接线是后续案例（如 leave 的 `command.transition`）演示的内容。
- 阈值不在代码里：8 个阈值全读 `params.*` 参数表（`cod` / `nh3n` / `phMin` / `phMax` / `allowOverPct` / `closedPeriod` / `taxRate` / `completeRequired`），改阈值不发版——「改参数表阈值后结论随之改变」甚至有专门测试用例（cod 35 对阈值 50 判达标）。

## 5. 业务规则白话版

rules.json 全部 3 条：

| 规则 id | kind | 白话规则 | 拒绝话术 | 业务为什么 |
|---|---|---|---|---|
| `inlet-exceed` | judge | COD 高于阈值 → 结论「COD 超标」（warn 级）；氨氮高于阈值 → 「氨氮超标」（warn）；pH 落在 [phMin, phMax] 之外 → 「pH 异常」（error）；全部未命中 → 「达标」（ok） | —（判定报告，不拦写操作） | 进水口巡检的第一道判定；阈值全部来自参数表，note 原话「改阈值不发版」 |
| `inlet.excess-ratio` | compute | COD 超标倍率 = (实测 COD − 阈值) ÷ 阈值。超 50% 算出 0.5；达标（低于阈值）算出负值 | — | 超标严重度的量化，供判定与页面共用（note 原话：「compute 规则可被 judge 与页面共用」） |
| `measurement.create-check` | judge | 录入量 > 合同允许总量 × (1+allowOverPct) → 拒；期次 == closedPeriod（关账期）→ 拒；其余放行（default "auto"，录入行 status 落 `auto`） | 「录入量超出合同允许总量」/「期次已关账」 | 计量录入的两道闸：不超合同、不进关账期 |

要点（note 原文口径）：`measurement.create-check` 把两条校验**合并为一条规则**——多条 when 顺序求值，decision 以最后一次赋值为准，禁止拆成多规则分写（语义依据见 [../../docs/formal/SEMANTICS.md](../../docs/formal/SEMANTICS.md) §5.4）。同一条规则里 COD 与 pH 同时越界时，结论以书写顺序的最后一命中为准（pH 异常，error 级）。

三条规则引用的参数表（全部 8 个键，改这里即改业务口径）：

| 参数键 | 被谁读 | 业务含义 |
|---|---|---|
| `params.cod` | `inlet-exceed`、`inlet.excess-ratio` | COD 阈值（倍率计算的分母也是它） |
| `params.nh3n` | `inlet-exceed` | 氨氮阈值 |
| `params.phMin` / `params.phMax` | `inlet-exceed` | pH 合法区间 |
| `params.allowOverPct` | `measurement.create-check` | 允许超出合同允许总量的百分比 |
| `params.closedPeriod` | `measurement.create-check` | 关账期（期次等于它即拒录） |
| `params.taxRate` | `measurement.create` 的 compute | 税率（进金额公式） |
| `params.completeRequired` | `rectify-order` 状态机 guard | 提交整改单所需的资料完备度 |

## 6. 数据台账

本案例**没有 models.json**：下表资源都没有模型 DSL 声明，表结构只活在命令插槽、状态机与测试夹具（`setup.store`）里。这是测试床形态的取舍；要真表落库（PGlite `modu_app.*` + 迁移），参照 shop 案例的模型声明路线。也因此没有 introspection 可用——字段名（cod/nh3n/unitPrice/completeness…）的权威来源就是 rules/commands/machines 与测试夹具本身。

| 资源 | 是什么台账 | 谁写 | 谁读 |
|---|---|---|---|
| `measurement` | 计量台账：合同子项 × 期次 × 数量 × 金额 × 状态 | `measurement.create`（persist insert）；`measurement.update`（persist update，带乐观锁版本） | 两条命令各自的 `beforeLoad`（查重 / 载入待改行） |
| `contract_item` | 合同子项档案：单价、允许总量 | —（只读，无写入命令） | `measurement.create` 的 enrich 插槽 |
| `inlet_water_record` | 进水水质记录：cod / nh3n / ph | —（本案例无写入命令） | `inlet-exceed`、`inlet.excess-ratio` 判定 |
| `rectify_order` | 整改单，`status` 字段走状态机（draft/pending/approved/rejected/void） | —（状态机已声明、无接线命令） | `rectify-order` 状态机的 transitions 与 guard |
| `demo_users` | 人员目录：name / dept / role（内置 mock 内存源） | —（mock 源无铺底，运行态空表；数据只在测试夹具里） | `org-directory` 页面（mock 只读） |

业务上另外两本「台账」不在表里：**参数表**（8 个阈值，改阈值不发版的那本账）与**审计**（`audit/admin.jsonl`，治理演练四步留痕，见 [README.md](README.md)）。测试夹具里的台账长这样：合同子项 `c1`（单价 100、允许总量 10）——数值都编在 `tests/*/setup.store` 里，随用例走、不落库。

这些台账的读者与写者全部是命令插槽与页面动作——没有任何绕过命令管道的直写通道；`measurement` 之外的业务表连写入命令都没有。这就是铁律 2（接入数据源默认只读、写走受控通道）在这个案例里的业务长相。

## 7. 演示了平台的哪些能力

1. **L2 业务逻辑三层**：规则（judge 闸门 / compute 计算）→ 命令（插槽管道）→ 状态机，全部是 MBEL 表达式 + 可 diff 的 JSON 配置——看 `rules.json` / `commands.json` / `machines.json`。
2. **命令管道全链**：幂等键重放（`idempotentBy`）、validate 决策拒绝留痕（`DECISION_REJECTED`）、乐观锁 CAS（`VERSION_CONFLICT`）、事务提交后外呼（`afterCommit`）——§4 的四步走查就是这四件事。
3. **参数表阈值**：全部阈值读 `params.*`，改阈值不发版——「改参数表阈值后结论随之改变」有专门测试用例。
4. **出向集成分级**：读集成（GET + 缓存 300s + 重试 + `tokenRef` 凭据引用名）与写集成（只能出现在 `afterCommit`，未接桩时 `onError: continue` 零网络跳过）——看 `integrations.json`。
5. **页面 spec 化**：DataForm → `command.invoke` → if 分支反馈（成功通知 / 拒绝话术插值）；mount 装载与 watch 联动；页面零直接写，写通道只在命令管道——看 `specs/` 两份。
6. **DSL 测试六类 target**：rule / command / page / scenario / machine / expression 共 10 文件 41 用例，跑生产执行器、零网络（no-stub），详见 [modu-directory.md](modu-directory.md) §10。
7. **治理演练留痕**：ChangeSet 全链真跑（create → approve → apply → rollback），是「cockpit 评审 → CLI apply」唯一写路径在真实项目目录的第一份留痕，见 [README.md](README.md) 与 [modu-directory.md](modu-directory.md) §9。
8. **UAT 环境分层**：`modu env create` 派生 [../water-quality-uat/](../water-quality-uat/)，是本次演练 `apply --target uat` / rollback 的落点。
