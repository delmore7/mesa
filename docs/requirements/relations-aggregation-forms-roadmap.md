# 关系读 · 服务端聚合 · 表单约束 —— modu 平台三期 6 周规划（提案 v2）

> **状态**：✅ **A/B/C 三期已交付（2026-11-02）**——关系读 `verify:embed`、服务端聚合与总数 `verify:agg`、表单字段约束 `verify:authoring`/`verify:check` 全绿，容量口径实测写进 [deployment.md](deployment.md)。计划外缺口 **F2 已合上**（路由层写回 `content-range` + CORS `expose-headers` + provider 读响应头拿真实总数，端到端断言在 `verify:agg` §8 与真实 `serve` 的 `verify:perf` §7；原文见 §8.1）。
> ✅ **交付后实测查出的三个 P1 全部修完（2026-11-03 在 `feat/relations-aggregation-forms` 分支落地，同日合并进 main：`9249818`，合并后全量门禁退出 0）**：① **聚合绕过字段策略**（`hidden` 列的 `sum`/`max`/`count` 照样回传，权限泄漏）→ 生成 SQL 前按**源列**逐个判 `fieldPolicyFor`，hidden 直接 403（`verify:agg` §2b ㉞–㊥）；② `relation(*)` 回**空对象** → `EmbedHint` 投影三分：声明列 / 全部**可见**列，混写 `rel(*,列)` 显式 400（`verify:embed` §2b ㉗–㉞）；③ 指标卡对**外部数据源**发出只有项目库认识的聚合语法 → 代理在转发前按同一条 `cursor` 纪律拒 422 `AGGREGATE_UNSUPPORTED_UPSTREAM`，界面把这句边界说成人话（`verify:runtime` 真实 loopback 上游 + `verify:agg` §9 H26–H28）。
> 修复过程中带出第四条（**同类**缺陷，非评审提出）：聚合函数表与算子表都用 `key in MAP` 判白名单，`in` 连原型链一起放行（`amount(toString)` 会把 `Object.prototype.toString` 拼进 SQL）→ 改 `Object.hasOwn`（`verify:agg` §3 ㊦–㊨）。原文见 §9.7。
> 📄 **文档已随本轮收口**（§9.6 那四行 ❌ 全部翻 ✅：物料缺口表 `useMany` 翻案、dsl-guide 新增取数查询语法、模型类型清单补 `decimal`、server-runtime/datasources 写清读路径四阶段的通道边界）。
> **应用侧配套**在 trend 仓库：`/Users/dexter/workspace/trend/MODU.md` §10「平台新能力 → trend 收益与迁移计划」——四项能力在 trend 侧的合并窗口影响、A/B/C/D 四类迁移点与前置条件都登记在那儿，**未开工**。
> 下面各节保留**规划原文**（含开工前的缺口快照与行号），交付状态集中在 §3 最后一列、§9.2 实名收口与 [能力矩阵 §8](platform-capability-matrix.md)。
>
> **范围**：modu 平台侧（不含 trend 等业务项目的自身迭代）
>
> **v2 决策变更（2026-11-02）**：审批语义**不在本平台自建**。审批引擎是外部仓库 `~/workspace/workflow`
> （`workflow-server` Apache-2.0 + `workflow-workbench` 嵌入组件 + `workflow-studio` 闭源设计器），
> 且**当前没有集成计划**。据此删除原 §7「方案 D · 审批语义」，**原前置否决项「铁律 8 修订」不再需要**。
> v1 → v2 的连带变化见 §1 与 §8 末（时间盒 8 周 → 6 周，腾出 25 人日投向容量口径与场景页）。
>
> **人力假设**：2 名全职（服务端 1 + 前端物料/契约 1）。1 人情形见 §8。

---

## 0. 一页结论

| # | P0 缺口 | 一句话判据（做到才算做到） | 方案 | 期次 |
|---|---|---|---|---|
| 1 | 关联数据读不出来 | 存 `dept_id` 的列表页能显示「部门名称」，且该名称**同样受字段权限与数据范围约束** | §4 方案 A | W1–W3 |
| 2 | 没有聚合与总数 | 报表合计由 SQL 算出（`sum`/`group by`），列表页拿到真实总数，金额列走 `numeric` 不再过 JS double，**且物料层不再自己求和** | §5 方案 B | W3–W5 |
| 3 | 表单只校验必填 | 字段可声明 `min/max/step/precision/pattern/requiredIf/visibleIf`，`validateSpec` 与运行时同源生效 | §6 方案 C | W5–W6 |

**本期不做**：审批/工作流（外部引擎，见 §7）、BI 与透视交叉表、BPMN 编排、表单设计器、凭证不可改与期间锁定、审计哈希链、实时推送、多写者扩展、双时态主数据、打印与 xlsx。理由见 §11。

---

## 1. 决策姿态：不自建审批，并把它说成「已知负债」而不是「不存在的问题」

### 1.1 合规格局回到原样

删掉方案 D 之后，本规划**不与任何铁律冲突**：[AGENTS.md:300](../../AGENTS.md#L300) 铁律 8「BI 报表、工作流平台是外部系统，平台不重造」原样成立，[AGENTS.md:177](../../AGENTS.md#L177) 的 iframe/Web Component 集成路线也仍是现行唯一路线。A+B+C 三项全在铁律 2（受控写入）、铁律 4（规则单一来源）、铁律 9（数据源种类可扩展）的许可范围内，不需要纲领修订即可开工。**这是 v2 最大的价值：开工前置条件从「先改宪法」变成「没有前置」。**

### 1.2 代价要说清楚（v1 用来支持自建的那条理由并没有被反驳掉）

v1 主张自建的唯一硬理由是：**审批结论必须与单据状态同事务**，跨进程只能最终一致。现在走外部引擎，这条分裂窗口就变成**已知负债**，具体形态是：

> workflow 判定「审批通过」→ 回调 modu 命令写单据状态 → 命令失败（权限/闸门/CAS 冲突）→ 流程已到终态但单据仍是「审批中」。

**不要假装它不存在**，也不要为它现在付出实现成本。正确的处置是把它登记为负债（§10 风险表 R4），并记下**平台今天已经具备的缓解手段**——将来真要集成时不需要新造轮子：

- 审批回调必须是**幂等命令**（`CommandSpec.idempotentBy` 已有），回调可安全重投；
- 失败重放有现成通道（`POST /api/replay/:command`，见 [main.ts](../../modu-server/src/main.ts) 路由表）；
- 出站侧有 `modu_outbox`（至少一次 + 指数退避 + 死信语义，见 [store.ts](../../modu-server/src/store.ts) 骨架表定义）。

⇒ 结论：跨系统一致性走「幂等 + 重放 + 死信」而不是走分布式事务，这条路平台已经铺好了一半。**本期不写任何集成代码**。

### 1.3 本期只保留三条零成本约束（防未来返工，不是防未来集成）

| 约束 | 为什么 | 代价 |
|---|---|---|
| 新物料与命令名**不得内建 `approve/reject/待办` 语义** | 一旦 workbench 里长出半个审批按钮，将来接外部引擎时它会变成两套并行真相 | 0（只是命名纪律） |
| 方案 C 的 `DataForm` 字段约束**只做 UX 校验，不做「表单引擎」** | `workflow-workbench` 已有运行时表单渲染；modu 重复建设计器能力就是违铁律 8 | 0（本就是 §6 的边界） |
| 方案 A 的 embed 深度限制为 1、关联数 ≤4 | 深嵌套一旦开放，跨系统实体（流程节点/任务）很容易被塞进 embed 链，权限边界会糊 | 0（本就是 §4 的闸门） |

---

## 2. 目标场景与验收口径

三个参考场景页作为端到端验收载体（放 `examples/`，由门禁装载，**不进 trend 项目**）。

| 场景 | 覆盖能力 | 6 周后达到 | 6 周后仍达不到 |
|---|---|---|---|
| **S1 报销单**：头 + 20 行明细，行合计 → 头合计 | A 关系读 + B 聚合/decimal + C 约束 | ✅ 明细增删改（命令 `insertMany`，同事务写头与行）、合计由 SQL 算、金额 `numeric` 无损、科目/部门列显示名称、行金额字段带 `min/precision` 校验 | ❌ **多级审批**（走外部引擎，本期不接）；打印、附件、xlsx |
| **S2 调薪单**：生效日期、区间、字段联动 | C 约束 + 数据范围 | ✅ `requiredIf` / `visibleIf`、生效日期区间校验、`own_org_subtree` 范围下推、金额走 `numeric` | ❌ **生效日期化主数据**（一列一值，无历史区间范式）→ 业务侧自建 `*_history`；❌ 审批流 |
| **S3 部门费用汇总报表**：分组、月度合计、分页 + 总数 | A + B | ✅ `group by` + `sum` 服务端算、真实总数、点击穿透明细 | ❌ 透视/交叉表、多级下钻、导出 |

**本期最重要的端到端断言**（取代 v1 的「同事务回滚实验」）：**同一个报表，走「服务端聚合」与走「原来客户端 `reduce`」两条路算出的合计，在 10 万行、含负数与 0.1 累加的语料上必须逐分相等或旧路判错**。这条一旦写成门禁，就同时锁住了 B 的两个目标（下推 + 删旧路径），也让「删客户端求和」从「顺手重构」变成「有证据的重构」。

---

## 3. 现状证据（缺口清单）

> 「现状/证据/后果」三列是**规划当时（2026-11-02 开工前）**的快照，行号按那份代码为准，保留不改——它是「为什么排这三期」的依据。
> 最后一列 **2026-11-02 收口** 才是现在的状态：✅ 已落地 / 🟡 部分（写明还差什么）。**读结论看最后一列。**

| 能力 | 现状 | 证据 | 后果 | 2026-11-02 收口 |
|---|---|---|---|---|
| 查询算子 | 仅 `eq/neq/gt/gte/lt/lte/like/ilike` 8 个，**无 `in`** | [pgliteQuery.ts:51-60](../../modu-server/src/pgliteQuery.ts#L51-L60) | 批量按 id 补 label 做不到（A 的前置） | ✅ 已落地：`in/any` 走 `= any($n)` 参数化数组（`verify:embed` 覆盖） |
| SQL 形态 | 硬编码单表 `select <cols> from sch.tbl where … order by … limit … offset …` | [:191](../../modu-server/src/pgliteQuery.ts#L191) | 无 join / 无 group by / 无聚合 | ✅ 已落地：**仍是单表**（刻意的，不生成 join）；新增 `group by` + 聚合列 + 二级批量 `any` 解析 |
| 总数 | 读路径不处理 `Prefer`，无 `Content-Range`（2026-11-02 实测确认） | [dataProxy.ts:323](../../modu-server/src/dataProxy.ts#L323) 的 `prefer` 只在写路径设 | 分页页码是假的；合计只能算当前页 | 🟡→✅ **已闭合（2026-11-02 F2）**：代理层 `?count=` 三口径 + 返回 `contentRange` 已通，`/api/data` 路由也已把总数写回响应头并 `expose` 给跨源，provider 从 `Content-Range` 读真实总数。计划外缺口 **F2** 的登记与收口见 §8.1 |
| 计数意图 | 纲领**早已要求** `count=planned/estimated`，且外部数据源已实现 | [AGENTS.md:204](../../AGENTS.md#L204)、[introspect.ts:217-226](../../packages/core/src/postgrest/introspect.ts#L217-L226) | 不是发明新语义，是把已有语义补到自有库路径 | ✅ 已落地：`exact` 独立 count 查询、`planned/estimated` 走 `pg_class.reltuples`（未 analyze 回 `*`），与外部通道语义对齐 |
| 关系声明 | DSL 可声明 `relations`（`references.model/column`），**运行时零消费** | [models/types.ts:218-233](../../packages/core/src/models/types.ts#L218-L233) | 建了不用；A 可直接吃这份元数据 | ✅ 已落地：embed 解析按 `relations` 规划二级查询；迁移引擎据此落**真外键**（悬空引用写入即 23503） |
| 数值类型 | 10 种最小集，`number → double precision`，**无 decimal** | [models/types.ts:11-21, 72-93](../../packages/core/src/models/types.ts#L72-L93) | 钱不安全（B 的动机） | ✅ 已落地：`decimal(precision,scale)` → `numeric(p,s)`，值一律字符串往返；`number → decimal` 属非 safe 迁移，不自动执行 |
| 客户端算钱 | `DataStat` 用 JS `reduce` 在 ≤1000 行上求和；显示走 `toFixed` | `spec/materials/dataSource.tsx:201,241-244`、`data.tsx:64` | 截断页 + double 双重误差（B 必须同批改物料） | ✅ 已落地：合计改为下推查询，`reduce` 求和已删；新旧等价性 + 0.1 累加语料由 `verify:agg` 锁死 |
| 表单字段 | 只有 `name/label/required/type/options/dict`；无 min/max/regex/precision/联动 | [contracts/data.ts:145-170](../../packages/core/src/spec/contracts/data.ts#L145-L170) | 强校验业务只能整页走自定义 JS 逃生舱（C 的动机） | ✅ 已落地：**11 个**可选键（§6.1 那张表的实际条目；正文「8 个」是同一文档内的口径不一致）；`validateSpec` 单源 + `strict()` 拒未知键 |
| 单批上限 | `maxRows` 由数据源配置传入 `buildSelect` | [dataProxy.ts:281](../../modu-server/src/dataProxy.ts#L281) | A 的 embed 必须另设闸门，否则「读的克制」变成批量口子 | ✅ 已落地：embed 四道闸门——深度 1、目标 ≤4、FK 单批 ≤1000、主表 >2000 行拒答（实测触发点 2000/2001） |
| 写闸门 | 资源必须已建模否则 `RESOURCE_NOT_MODELED`；未声明列 `COLUMN_NOT_MODELED` | [businessTables.ts:75, 88](../../modu-server/src/businessTables.ts#L75) | 本期不碰（v1 为 `modu_wf` 预留前缀的设计随方案 D 一起作废） | ➖ 未动（按计划） |
| 审批相关现状 | 平台内审批能力零；平面 FSM 只有 `from[]/event/to/guard/permission/effect` | [logic/types.ts:67-90](../../packages/core/src/logic/types.ts#L67-L90) | 保持原样，**本期不动状态机**（v1 的 `transition.approval` 叠加方案作废） | ➖ 未动（按计划）；§1.3 三条命名/边界纪律已随三期生效 |

---

## 4. 方案 A · 关系读（不生成 join）

### 4.1 三条路，选第二条

| 路线 | 做法 | 判定 |
|---|---|---|
| SQL join 生成器 | `buildSelect` 里拼 `left join` | ❌ 破坏标识符白名单纪律（现在只校验单标识符），复杂度指数上升，权限/范围下推要重做一遍 |
| 数据库视图 | 建视图当资源 | ❌ 视图是 DDL，与「模型即 spec、可 diff 可迁移」冲突，且权限裁剪旁路 |
| **二级批量解析** | 主表查完 → 收集 FK → 每关联目标发**一条** `where id = any($1)` → 结果内存拼接 | ✅ SQL 仍是单表白名单；权限与范围可按目标资源各自执行；无 N+1 |

固有代价（写进限制，不做承诺）：**跨表过滤/排序做不到**（如「按部门名筛选主表」）。

### 4.2 契约与请求形态

- DSL **不新增概念**，消费已有的 `model.relations`：`{ column: "dept_id", references: { model: "department", column: "id" } }`。
- 沿用 PostgREST embed 语法 `select=id,name,dept(name)`；另加简写 `?embed=dept:name,owner:name`。
- 闸门：深度 = 1（v1 不嵌套）、关联目标 ≤ 4、单批 id ≤ 1000、**主表行数 > 2000 时拒绝 embed 并要求显式分页**。

### 4.3 两个否决级安全面（这是方案的核心，不是附加项）

1. **字段权限旁路**：embed 出的 `dept.name` 属于 `department` 资源，必须走**它自己**的 field read policy，否则 `modu.resource.department.read` 被拒的用户可以借主表白拿部门名。实现要求：二级解析在 `DataProxy` 内部复用现有裁剪逻辑（[dataProxy.ts:362-386](../../modu-server/src/dataProxy.ts#L362-L386)），**不允许**新写一条绕过 `authorize` 的取数路径。
2. **数据范围旁路**：对每个关联目标按 actor 重算 `ScopeCondition[]`（[scopeConditions.ts:34](../../packages/core/src/iam/scopeConditions.ts#L34)）并下推。`constFalse` 必须映射成「字段值为 null + 标记 `__scope_denied`」，**绝不能**映射成「不过滤」。

原「待建 embed 门禁」现已落地为 `npm run verify:embed`——它的两条主断言就是上面这两点，不是「能不能显示部门名」。TDD：W1 内先写断言，绿了才允许进 W2。

### 4.4 落地清单

- 新增 `in` / `any` 算子 → `OPERATORS` + `= any($n)` 参数化数组（[pgliteQuery.ts:51-60](../../modu-server/src/pgliteQuery.ts#L51-L60)）。
- `dataProxy.read()` 加解析阶段；`proxyProvider` 透传 embed；`ValueCell` 消费关联对象（替换现在只渲染裸值的逻辑）。
- 缓存：queryKey 必须含 embed 描述，否则「同 resource 不同 embed」串缓存（[spec/runtime.ts:39](../../packages/core/src/spec/runtime.ts#L39) 的 `keys()` 等价实现要加一段）。
- **文档翻案**：`useMany` 在 [materials-gap-analysis.md:47](materials-gap-analysis.md#L47) 被判「明确不做」，本方案就是它的翻案——**改判定并写下为什么改**，否则下一个人会照着旧文档再拒一次。
- 工作量：服务端 6 人日 / 前端 3 人日 / `verify:embed` 门禁 2 人日。

---

## 5. 方案 B · 服务端聚合 + decimal

### 5.1 总数：补齐纲领已有的意图

- 读路径处理 `Prefer: count=exact|planned|estimated`，响应补 `Content-Range: 0-24/137`。
- `exact` = 独立 `select count(*)`（v1 用独立查询，简单可控）；`planned/estimated` 直接借 [introspect.ts:217-226](../../packages/core/src/postgrest/introspect.ts#L217-L226) 已有的 `pg_class.reltuples` 路线，两条通道语义对齐。
- refine DataProvider 读 `Content-Range` 填 `total` → 分页组件不再造假。

### 5.2 聚合：白名单函数表，纪律与标识符同源

- `select=dept(group),amount(sum),amount(avg)` + `group=dept`。
- 新增常量 `AGGREGATES = { sum, avg, min, max, count }`，与 `sqlTypeOf` / `OPERATORS` 一样是**单一映射常量**（铁律 4「可校验可 diff」的要求）。函数名只从常量取，绝不接受自由文本。
- 歧义写清：`select=count()` 是聚合列，`Prefer: count=exact` 是总数头，不同源、不在同一条断言里混用。
- 生成形态仍是单表 + 全参数化：`select "dept" as __g0, sum("amount") as __a0 from … where … group by "dept" order by "dept" limit … offset …`。

### 5.3 decimal：类型 + 往返 + **禁止前端算钱**

- `ModelColumnType += "decimal"`，列声明带 `precision/scale` → `numeric(p,s)`；反向映射进 `pgTypeLabel` 供 diff（[models/types.ts:95](../../packages/core/src/models/types.ts#L95)）。
- **往返一律字符串**：`numeric` 进 JS 立刻变 double，所以服务端不 `Number()`，只在展示层解析时转；聚合永远在 SQL 里完成。这条用「0.1 累加 1000 次」语料在 `npm run verify:agg` 里锁死。
- 同步改物料：`DataStat` 与 `DataTable` 表尾合计**必须改为下推查询**，删掉 `reduce` 客户端求和（`dataSource.tsx:241-244`）。**只做服务端聚合不改物料 = 缺口原样存在**，这一刀不能省。
  > 落地实况（2026-11-02，登记于 [能力矩阵 §8](platform-capability-matrix.md) 与 [G 卡](../../platform/tasks/G-materials-sum-pushdown.md) 落地结果）：`DataStat` 已改下推并删掉 `reduce`；**`DataTable` 从来没有表尾合计**，所以「它也要改」这半句不成立——不是漏做，是没有可改的东西。
- 迁移风险：`number → decimal` 是**破坏性变更**，`planMigrations` 现在只自动应用 safe 步骤（[projectDb.ts](../../modu-server/src/projectDb.ts)）→ 维持「非 safe 不自动改」，人工确认后写 SQL + 事前 `modu backup`（`modu model migrate` 只跑 safe 步骤，不执行这条）。
- 工作量：服务端 5 人日 / 类型与迁移 3 人日 / 物料 3 人日。

---

## 6. 方案 C · 表单字段约束

### 6.1 契约扩展（全可选键，零破坏）

`contracts/data.ts` 的字段对象（[contracts/data.ts:145-170](../../packages/core/src/spec/contracts/data.ts#L145-L170)）上加：

```
min / max / step / precision     数值范围与小数位（与 decimal 联动）
pattern / maxLength              文本（身份证、统一社会信用代码、手机号）
unit / currency / format         展示与解析口径（含千分位：现状全仓无 Intl/NumberFormat）
requiredIf / visibleIf           条件必填 / 联动可见（值环境 $form.<field>）
```

- 全是可选键 ⇒ 现存 spec 一字不改仍通过；`validateSpec` 单源自动同时管住 CLI 校验、CI 门禁、运行时渲染——**这是平台已有最值钱的资产，别另写一套校验绕过它**。
- 联动表达式**只用 `$form`**：不得引用 `rules`、不得引用跨行数据。让 `verify:authoring` 断言这条，否则页面又开始藏业务判断，违铁律 4。

### 6.2 职责划分（防止改坏现有纪律）

前端约束 = **纯 UX 预检**；服务端命令 `validate/decide` 槽**仍是唯一裁决者**，闸门参数继续由服务端从库重算并覆盖请求体（[logicService.ts:701-722](../../modu-server/src/logicService.ts#L701-L722)）。任何「前端校验过了所以后端跳过」的实现都是倒退。

### 6.3 与外部引擎的边界（新增，防范围回潮）

`workflow-workbench` 已经有运行时表单渲染。本节只做**字段级输入约束**，不做表单编排/分步/区块联动/字段级权限渲染——那是外部引擎的地盘（铁律 8）。判据一句话：**能写成「这个输入框的上界是多少」的归 modu，需要知道「这个节点该显示哪几个区块」的归 workflow。**

工作量：契约 2 人日 / `DataForm` 渲染与校验 4 人日 / 字典与格式 2 人日。

---

## 7. 审批与工作流：本期不做（接缝备忘，无人日）

**本节不产生任何工作量。** 它的全部作用是：把「为什么不做」和「将来做的时候该走哪条路」写在一处，免得下次评审重新吵一遍。

| 事实 | 说明 |
|---|---|
| 审批引擎已存在 | `~/workspace/workflow`：`workflow-server`（运行期 + 管理 API + `contracts/openapi.yaml` + `schemas` + `packages/engine` + `packages/sdk`）、`workflow-workbench`（运行时表单 + 嵌入组件）、`workflow-studio`（**Proprietary，不可商用**） |
| 路线 | 铁律 8 原样：界面集成（iframe / Web Component）为主，数据/事件集成为辅 |
| 现状 | **无集成计划**，本期不排工作项 |
| 表达式内核 | 双方都用 MBEL（`workflow-server/packages/expression-mbel`），将来 guard 语义天然可对齐——记下，不利用 |
| 若将来要接 | 一致性形态 = 幂等命令 + `/api/replay/:command` 重放 + `modu_outbox` 死信（§1.2）；**不是** 分布式事务 |
| 若将来要接 | 待办列表按 `modu.resource.<wf_resource>.read` + `self` 数据范围走现成数据代理，不需要新通道 |
| 本期唯一动作 | §1.3 的三条命名/边界纪律，零成本 |

> 若哪天有人提出「平台顺手加个简单审批就行」，先回看 v1 为什么需要改铁律 8、以及 §1.2 那条分裂窗口，再决定要不要在本平台长出第二套流程真相。

---

## 8. 排期（6 周 / 三期）

| 周 | 交付物 | 主要文件 | 挂点门禁 |
|---|---|---|---|
| W1 | `in/any` 算子 + `relations` 消费骨架 + embed 解析（**先写两条安全断言**） | `pgliteQuery.ts`、`dataProxy.ts`、`iam/scopeConditions.ts` | `verify:embed`（先红后绿）· `verify:runtime` · `verify:scope` |
| W2 | embed 贯通前端（ValueCell / queryKey / proxyProvider）+ 闸门；S3 场景页雏形 | `ValueCell.tsx`、`spec/runtime.ts`、`datasources/proxyProvider.ts` | `verify:embed` · `verify:binding` |
| W3 | `Prefer: count` + `Content-Range` + refine total；**A 完成** | `dataProxy.ts`、`pgliteQuery.ts`、`postgrest/query.ts` | `verify:embed` · `verify:runtime` |
| W4 | `decimal` 类型 + `numeric(p,s)` 迁移 + 字符串往返；`group by`/`sum` 白名单 | `models/types.ts`、`models/runtime.ts`、`projectDb.ts` | `verify:model` · `verify:formal` |
| W5 | **删客户端求和**：`DataStat`/`DataTable` 合计下推；新旧算法等价性语料达标；S3 报表达标；**B 完成** | `spec/materials/dataSource.tsx`、`data.tsx` | `verify:agg` · `verify:perf` |
| W6 | 表单字段约束（8 可选键 + `DataForm` 校验）；S1/S2 达标；**C 完成**；文档与索引同步 | `spec/contracts/data.ts`、`data.tsx`、`docs/requirements/README.md` | `verify:authoring` · `verify:check` · `verify:docs` |

**产能账**：A 11 + B 11 + C 8 = **30 人日**，两人 6 周 = 60 人日。多出的约 30 人日**必须明确去处**，否则只会被拿去加需求：

1. **容量口径实测（约 8 人日）**——现在平台**没有任何并发 / 数据量 / 用户数数字**（`docs/deploy.md` 无 scaling 章节）。本期结束要交付实测曲线：单进程并发、5000 行主表 + 4 关联的 embed P95、10 万行聚合耗时。这是「部门级可用」这句话能不能说出口的凭据，**优先级高于任何新能力**。
2. **三个场景页做成常驻回归资产（约 6 人日）**，而不是一次性演示。
3. 其余做缓冲：v1→v2 的边界（`$form` 表达式、`AGGREGATES` 白名单）都属于「写起来五分钟、证起来两小时」的那类。

**1 人情形**：6 周 × 5 人日 = 30 人日，正好卡在无缓冲线上 ⇒ 要么推到 8 周，要么把 C 的 `requiredIf/visibleIf` 推到下一期，只留 `min/max/pattern/precision`。**不要**用砍掉第 1 项（容量实测）来换进度——那是本期唯一能回答「到底能撑多大」的输出。

### 8.1 产能三项的兑现情况 + 计划外缺口 F2（2026-11-02 收口）

| 产能项 | 状态 | 实际交付形态 |
|---|---|---|
| ① 容量口径实测 | ✅ 已交付（含补测） | `verify:perf` 第 6 节（进程内 `DataProxy.read` 全链）**+ 第 7 节（真实 `serve`：Fastify + 序列化 + 往返 + 读写抢同一条队列）** + `platform/perf-baseline.json`（26 键基线，一次连贯运行录制）+ [deployment.md](deployment.md) 双口径表。规划里的「5000 行主表 + 4 关联 embed P95」**没有这个数字**：主表 >2000 行 embed 被 D 的闸门拒答，改成实测**触发点**（2000 通过 / 2001 拒答 / 5000 拒答）+ 2000 行 P95（进程内 14.5ms / HTTP 19.0ms，4 个 embed 目标）。同时补了命令并发（20 路 × 10 次，落库行数正好 200，不丢写）、读写混合、常驻内存嗅探（serve ~880–1050MB，500 次读 +31MB）。**仍缺**：多进程共享 dataDir（按单写者禁令不测，见 §11 第 8 项）、真实用户数口径、天级长跑 |
| ② 三个场景页做成常驻回归资产 | ❌ **未交付（本期承诺，非范围外）** | `examples/` 里仍只有既有的 water-quality；S1 报销单 / S2 调薪单 / S3 部门费用报表**没有落成常驻页面**。注意：这三页写在 W2/W5/W6 的排期里（本文 §8 产能账），所以它是**本期没兑现**，不是「下期内容」。能力断言全部进了门禁（`verify:embed` / `verify:agg` / `verify:authoring`），但「端到端三个业务页」这一项欠着——**能力进门禁 ≠ 组装验收**，多表同事务「头 + 20 行明细一次提交、失败全回滚」至今没有**页面**证明过——**2026-11-11 补了门禁半边**：`verify:logic` §24 用 `insert` + `insertMany` 真跑一遍（1 张头 + 3 行明细一次落库；明细非数组时整条命令失败且头零残留）。仍欠的是三页本身，以及「页面 → 命令」的组装链。 |
| ③ 缓冲 | ✅ | `$form` 表达式边界与 `AGGREGATES` 白名单都写成了门禁断言（不是只写在文档里） |

**计划外缺口 F2：✅ 已合上（2026-11-02，同轮带出键集分页）**——原登记的问题是：`/api/data` 路由层把总数口径**吃掉了**。

| 位置 | 当时的现状 | 后果 |
|---|---|---|
| [modu-server/src/main.ts:834](../../modu-server/src/main.ts#L834) | `reply.send(result.rows ?? {})` —— 代理返回的 `contentRange` 既没写成响应头，也没进响应体 | 浏览器端**拿不到真实总数**，无论 `?count=` 传什么都一样 |
| [packages/core/src/datasources/proxyProvider.ts:185](../../packages/core/src/datasources/proxyProvider.ts#L185) | `const total = result.rows?.length ?? 0` | refine 分页的 total 仍是**当前页行数**，页码依旧是假的 |

**收口形态**（三条都得有，缺一条等于没合上）：

| 那一半 | 落点 | 门禁 |
|---|---|---|
| 路由写回响应头 | [main.ts:846](../../modu-server/src/main.ts#L846) `reply.header("content-range", …)`；**没问总数时不补这个头**（补了就是替调用方宣布它没要过的口径） | `verify:agg` §8 真实 `serve`：H3（起位照传）、H4（没问就没有这个头）、H6（星号与 0 原样出去）、H8（聚合与总数同时出去）、H10（多应用显式路由同口径） |
| 跨源可读 | [main.ts:313](../../modu-server/src/main.ts#L313) `access-control-expose-headers: content-range,x-modu-total,x-modu-next-cursor` | 同上，由 `origin` 头驱动：H9（expose `content-range`）、H19（expose `x-modu-next-cursor`） |
| provider 从头部取数 | [proxyProvider.ts:272](../../packages/core/src/datasources/proxyProvider.ts#L272) `totalFromContentRange(...)`，`*` → `null` → 界面「共 ? 条」 | H11（provider 拿到的是真实总数而不是页长）、H13（客户端分页不替页面付那次计数） |
| 游标同样要「算得出也传得到」 | `main.ts:854` 写 `x-modu-next-cursor`（键不存在 / 空串 / 有值 = 三态） | H14、H17、H20、H21 传输层 + H22–H25 页面运行时 |

另两条同期交付：

- **端到端断言补上了**。原文说「现有 `verify:agg` 只在代理层测，测不到这一层，这正是它漏掉 F2 的原因」——现在 `verify:agg` §8 与 `verify:perf` §7 都在**真实 `serve` 进程**里跑（含 Fastify、序列化、一次完整往返），代理层内测和传输层测同时存在。
- **键集分页（`cursor`）**：深翻页不再付 offset 的钱，同深度同批行 11.7ms vs offset 19.0ms 且与深度无关（数字与口径见 [deployment.md](deployment.md)）。游标的三种状态（无头 / 空头 / 有值）在页面运行时也是三态，由 H22–H25 钉住。

> **口径修正**：本节原文那句「10 万行实测增量 3.8ms」是早期一轮的数字；重录后的同批基线是 **P50 5.22ms、增量 4.8ms**。以 deployment.md 的表为准。

---

## 9. 门禁与文档同步清单（不改就会红）

1. **`verify:docs` 检查索引与链接**（见 [platform-capability-matrix.md](platform-capability-matrix.md) 的六道自省门禁）。本文需登记进 [docs/requirements/README.md](README.md) 与 `docs/README.md` 两处（✅ 已登记，v2 改名后同步更新）。
2. ⚠️ **文档里不得写出尚不存在的门禁名**：D2 会把根 `package.json` 里查无此脚本的 `verify` 前缀门禁名判成「引用已退役门禁」，本文 v1 就被这条判红 12 处（连占位写法也算）。所以写作期间本文一律用「待建 embed 门禁 / 待建 agg 门禁」指代。
   **✅ 2026-11-02 条件达成**：`scripts/verify-embed.mjs` 与 `scripts/verify-agg.mjs` 已落地、注册为 `npm run verify:embed` / `npm run verify:agg`，并都串进 `verify:all`；文中指代已改成实名。
   这条守卫本身是对的——它逼「计划中的门禁」和「存在的门禁」在文档里长得不一样；改实名这一刻，就是规划兑现成事实的时刻。
3. **`platform/capabilities.json` + `verify:positioning`**：新增主张必须**同时写明真实边界**（该文件当前全量 ✅、逐条带边界；条数以 JSON 为准，不在散文里写死。只加主张不加边界会让主张↔证据校验失真）。
   **✅ 2026-11-02 落地**：新增 3 条主张并逐条写边界——`D.embed`（深度 1 / 目标 ≤4 / FK 单批 ≤1000 / 主表 >2000 拒答 / 跨表过滤排序做不到）、
   `D.aggregate`（`AGGREGATES` 白名单 / 无嵌套聚合与 having / `?count=` 是控制键不是 `Prefer` / `estimated` 未 analyze 回星号）、
   `H.formConstraints`（UX 预检，服务端 `validate`/`decide` 仍裁决 / 联动只读 `$form` / 不做表单引擎）。
   矩阵同步从 40 → **43 条**（✅43 / 🟡0 / ❌0，2026-11-02 当时口径），`E.perf` 的边界同时改写为「进程内并发，不含 Fastify/网络，不含真实用户数口径」。
4. **`check:boundaries`**：本期改动集中在 `dataProxy` / `pgliteQuery` / `models` / `spec` / `iam`，全在现有 `LAYERS` 归类内，**不需要新目录**（v1 为审批运行时预留的 `src/approval/` 随方案 D 一起作废）。
5. **`verify:all` 全绿是每期出口**，不是最后一期出口。
6. **文档（2026-11-02 逐条对账——这一条差点变成「清单没人认领就自然蒸发」**：

   | 文档 | 该写什么 | 状态 |
   |---|---|---|
   | [deployment.md](deployment.md) | **首次写入容量口径实测数字** | ✅ 已写（含未验证区域清单） |
   | [platform-capability-matrix.md](platform-capability-matrix.md) | 3 条新主张 + 边界 + §8 偏差登记 | ✅ 已写 |
   | [docs/README.md](../README.md) / [README.md](README.md) | 本文与实名门禁登记 | ✅ 已登记 |
   | [materials-gap-analysis.md](materials-gap-analysis.md) | **`useMany` 翻案**（第 47 行曾写「❌ 明确不做」，而 embed 就是它） | ✅ **已改**（2026-11-02 收口）：§2A 该行翻成 ✅ 并指向本文 §4；顺带修了同一张表里另一条过期理由——`useInfiniteList` 写的「需要运行时游标状态机」本期已被键集分页兑现，剩下的唯一缺口是**滚动触发**，§5 的理由同步改写。**教训照旧成立**：§4.4 把它写成 A 包交付项，但 D–J 七张任务卡都没把它列进白名单，于是七轮任务里谁都没改 |
   | [docs/dsl-guide.md](../dsl-guide.md) | 面向使用者的**取数查询语法**：embed `select=关系(列…)`、`?count=exact\|planned\|estimated`、聚合 `col(sum)`/`group=` | ✅ **已写**（§3.4 新增「取数查询语法」）：三种 `select` 形态与互斥、`(group)` 标记 vs 服务端 `group=` 只排序、`count` 是**服务端参数不是动作键**（provider 恒问 `exact`，页面不能悄悄降级）、聚合键 `列_函数`、三种拒绝标记。**写这一节时改掉两处旧数字**：游标段原本写「14ms / 10.3ms」，全仓无出处，已换成 `verify:perf` 台账里的 19.0 / 11.7 并指向 deployment.md |
   | [project-model-and-programmability.md](project-model-and-programmability.md) | 第 28 行的最小类型集 `string/text/integer/number/boolean/date/datetime/json/uuid` **缺 `decimal`**（模型 DSL 的类型清单是这一份，不是 dsl-guide） | ✅ **已写**：`decimal` 补进类型清单，并落「2026-11-02 落地对账」5 条——唯一来源是 `MODEL_COLUMN_TYPES`、`precision/scale` 只允许打在 `decimal`、DDL 三态（`numeric(18,2)`/`numeric(18,0)`/`numeric` = 不限制精度）、值以字符串端到端、`number → decimal` 判破坏性变更不出 DDL；另记实际文件形态是单文件 `.modu/models.json` + `title`（本节原写「单模型一文件 + `label`」是暂定稿没回收） |
   | [server-runtime.md](server-runtime.md) / [datasources.md](datasources.md) | 读路径新增的 embed/聚合/计数阶段 | ✅ **已写**：server-runtime 新增 §3.3（四阶段 × 通道边界表 + 三条实现事实：头由路由层写、`22P02` 归 422、字段策略只在出口且按精确列名）与 §3.4 验收；datasources §3.4 加「按通道分档」表，把 jsondir 说清（**不走代理读路径**，四个能力全不适用），并登记「跨源统计」那行的服务端聚合只覆盖自有库 |

   ⇒ 上面 4 行在 2026-11-02 的文档收口里全部翻 ✅。**但这条清单本身的教训要留着**：它们不是被任务卡改掉的，是被这份对账逼出来的——
   任务卡白名单没有这些文件，所以「交付完成」和「文档说得出真相」差一整轮。
   **下期起：文档改动必须写进对应包的白名单，否则同一条 §9.6 会再长出一份。**

7. **交付后实测查出的三个 P1（2026-11-02 登记，全部本机复现）**
   —— 外部评审报告提出后逐条复现：三条成立，但其中两条的**失败形态**与报告写的不一样，已按下述更正；
   复现探针当时落在 `/tmp`，**收口动作 = 固化成 `verify:agg` / `verify:embed` 断言**（留在临时目录等于没登记）。
   **2026-11-03 三条全部修完**，每节的「修」段落写的是落地形态与门禁；本节保留修复前的实测数字，因为它们同时是
   「修复前红」的证据（每条断言都先在未打补丁的树上跑红过，再打补丁跑绿）。

   ### P1-1 · 服务端聚合绕过字段策略（数据泄漏，本期引入）

   临时项目：`employee.amount` 对 `r:blind_amount` 声明 `hidden`。同一 actor 实测：

   | 请求 | 回什么 | 说明 |
   |---|---|---|
   | `select=amount(sum)` | `31.1` | 隐藏列的全表合计 |
   | `select=amount(max)` / `amount(min)` | `20` / `0.6` | 直接给出该列的值域 |
   | `select=region(group),amount(sum)` | east `11.1`、west `20` | 分组把隐藏值摊进每一个桶 |
   | `select=amount(count)` | `3` | 非空计数 |

   成因是三段代码各自都合理、串起来漏：[dataProxy.ts:744](../../modu-server/src/dataProxy.ts#L744) 只在项目库通道解析聚合 →
   [dataProxy.ts:805](../../modu-server/src/dataProxy.ts#L805) `mainSelect=null`（不裁投影）→
   聚合出口在 [dataProxy.ts:547](../../modu-server/src/dataProxy.ts#L547) 把 `__a0` 改名成 **`amount_sum`**，
   而唯一的字段策略执行点是出口 [dataProxy.ts:879](../../modu-server/src/dataProxy.ts#L879) 的 `pruneFields`——**按精确列名匹配**。
   `amount_sum` 不等于 `amount`，于是裁剪空转。

   同一只列还能从**入口**探，但那不是本期引入的：`where=amount=gt.15` 只回李四、`order=amount:desc` 按隐藏列重排行序——
   主干今天就这样。所以当时**只修了聚合与分组的源列**（生成 SQL 前逐个 `fieldPolicyFor`，hidden 直接 403，
   与 embed 连接键在 [dataProxy.ts:1005](../../modu-server/src/dataProxy.ts#L1005) 的同一条纪律）；
   `where`/`order` 命中 hidden 是否也拒绝是**主干行为变更**（会影响所有既有页面），当时留给用户拍板、未擅自动手。

   **✅ 拍板并已落地（2026-11-03，roadmap 方案 A）**：拒绝。判断依据不是「会不会影响页面」而是
   **出口裁剪本来就挡不住这条路**——门禁 ㊭ 的修复前实测最能说明问题：用户看不见金额，
   但 `order=amount:desc` 把 `qty` 排成 `4,2,1,1,1`，等于**整列的全序一次交出去**；
   `?amount=eq.x` 回不回行则是每次请求泄一个比特（㊩），十来步二分能问出精确值（㊪）。
   落地形状：列名集合由解析器导出（`referencedColumns`，含 `列:desc` 与 `列.desc` 两种写法），
   在 [dataProxy.ts:781-797](../../modu-server/src/dataProxy.ts#L781) 分派**之前**逐个 `fieldPolicyFor`，
   命中 hidden 抛 403 并点名（`HIDDEN_FIELD_FILTER` / `HIDDEN_FIELD_ORDER`），两条通道同一个闸门；
   只判客户端点名的列，所以服务端注入的数据范围条件不自拒。
   兼容性实测：全仓 `fieldPolicies` 只出现在四个门禁夹具里（`examples/water-quality` 无 `iam.json`），
   trend 项目也没有 `iam.json` → **没有任何既有页面**在 hidden 列上写过过滤/排序，这次行为变更不牵连现存页面。
   门禁：`verify:agg` §2c ㊩–㊵（13 条，修复前 9 条红）+ §8 H19b–H19d（真实 `serve` 的 403 与文案）+
   `verify-runtime` §4 六条（外部通道，含两条**上游请求计数不变**）。

   **✅ 修（2026-11-03）**：[dataProxy.ts:754-761](../../modu-server/src/dataProxy.ts#L754) 在 `parseAggregateWrapped` 之后、
   生成 SQL 之前，对 **分组列 + 每个聚合的源列**逐个 `fieldPolicyFor`，命中 `hidden` 抛 403 并点名这一列；
   判据是源列不是出口键，所以 `amount(sum)` 改名成 `amount_sum` 那条路再也绕不出去。
   拒绝发生在**计数之前**（越权请求不该先付一次 count 的成本再被告知没权限），这是断言 ㊤ 单独钉的。
   门禁：`verify:agg` §2b ㉞–㊥（新夹具 `u-blind-amount` / `u-blind-region` + `fieldPolicies` 两条），
   **修复前实测 8 条里 5 条红**，漏出来的就是上表那批数（`amount_sum: 10.25`、east 7.25 / west 3、max 10.5、min −3.25、count 4、avg 2.5625）。
   同一条请求给 `u-all`（无 hidden）仍出 2 组——回归不是把能力锁死，这是 ㊥。

   ### P1-2 · `关系(*)` 返回空对象（本期引入）

   `select=department(*)` 实测回 `{…,"department":{}}`——不是全列，也不是错，界面上看不出任何异常。
   成因是三段各自合理、串起来空：解析把 `*` 归一成 `columns: undefined`（与「压根没写关系」共用同一个取值），
   于是 sub-read 只投目标主键，而「主键没被显式请求就不回传」再把这唯一的列删掉 → 空对象。
   混写 `department(*,name)` 时 `*` 在投影 `filter` 里被**静默丢掉**，只剩 `name`。
   按三态口径这是第三种状态：不是「没权限」、不是「没关联」，而是「你要的列我没给」，而现在它被渲染成「关联存在但无内容」。

   **✅ 修（2026-11-03）**：`EmbedHint` 不再用 `undefined` 兼职表达两种意思，投影建成判别联合
   （[dataProxy.ts:233-243](../../modu-server/src/dataProxy.ts#L233)：`{kind:"columns",columns}` / `{kind:"all"}`），
   `rel(*)` 走 `all`：**sub-read 不写 `select`**（[dataProxy.ts:1031-1041](../../modu-server/src/dataProxy.ts#L1031)），
   裁剪交给目标资源自己的读路径出口，于是「全部」的定义就是**该 actor 直接读那张表能看到的列集合**；
   主键在这一支里保留（[dataProxy.ts:1038](../../modu-server/src/dataProxy.ts#L1038)）——请求「全部可见列」时把可见的主键删掉是又一次静默丢。
   混写 `rel(*,列)` 从「静默丢 `*`」改成显式 400（[dataProxy.ts:305-312](../../modu-server/src/dataProxy.ts#L305)）。
   **没有**改成「代理把模型声明的全列展开成 `select`」——那等于代理替目标宣布哪些列能给，hidden 列会借 `*` 这条路回来。
   门禁：`verify:embed` §2b ㉗–㉞，修复前 8 条里 6 条红（`department: {}`、`rel(*,name)` 回 200 只带 `name`）。
   同节钉住两条不被这次改动放过的边界：`*` 不绕过连接键策略（㉝ `__permission_denied`）、不绕过目标数据范围（㉞ `__scope_denied`）。

   ### P1-3 · 指标卡在非项目库数据源上做不到聚合（本期引入，失败形态与评审报告不同）

   报告写的是「静默显示 0」；实测**不是**——页面显示「取数失败（不是 0）」，即失败是显式的。真正的缺口在别处：
   聚合只在本机项目库通道解析（[dataProxy.ts:744](../../modu-server/src/dataProxy.ts#L744) 的 `isProjectDb ?`），
   外部通道既不解析、`mainSelect` 又为 null（`:765`），于是 `select=amount(sum)` **原样透传给上游**、
   由上游给出它自己的错误文案（`group` 则在转发前被 `:784` 删掉）；
   而 [dataSource.tsx:245](../../packages/core/src/spec/materials/dataSource.tsx#L245) 的 `DataStat` 无条件发 `select=列(函数)`。
   任务 G 删掉了旧的客户端 reduce（旧写法的两个错见 `:204-206`），于是外部源的 sum/avg 卡从「算错」变成「用不了」。
   另外要登记的实情：**修复前，外部通道的聚合形态零断言**——`verify:agg` 的 H1–H25 全在项目库通道上跑，
   H25 那个「发不出游标的 provider」是假 provider，不是真实 HTTP 上游；上游报错的确切形态**未实测**。

   **✅ 修（2026-11-03，取①）**：把这条边界从"界面猜"挪回**服务端裁决**，落法与 `cursor` 完全同构——
   [dataProxy.ts:722-736](../../modu-server/src/dataProxy.ts#L722) 在非项目库通道上**转发前**拒 422
   `AGGREGATE_UNSUPPORTED_UPSTREAM`，文案里给出替代路径（行数口径用 `?count=`；其余由上游提供已聚合的表/视图后用普通列名读）。
   判据复用解析器自己的片段谓词 `hasAggregateFragment`（[pgliteQuery.ts:119-133](../../modu-server/src/pgliteQuery.ts#L119)），
   不在代理里另写一份正则——两份「什么算聚合」迟早分叉；**括号里是别的名字的（`department(name)`）不算聚合**，
   仍按上游自己的关系语义转发（闸门不许把 embed 一起拦死）。
   界面那一半 [proxyProvider.ts:132-149](../../packages/core/src/datasources/proxyProvider.ts#L132) 的 `statFailureText`
   读服务端的**码**决定文案（不在页面里再查一遍数据源类型：通道能力只由代理裁决一次），两种文案都留着「不是 0」。
   没选②（恢复客户端 reduce）：那只是给 G 删掉的那两个错贴个标签。
   门禁：`verify:runtime` §4 用**真实 loopback HTTP 上游**跑四条（422 带码 / 拒发生在转发前——上游零收信 /
   普通投影照旧透传 / `关系(列)` 形态不被闸门误拦），
   `verify:agg` §9 H26–H28 钉文案分支。
   **仍未实测的**（写这一段时的状态）：真 PostgREST 收到 `amount(sum)` 到底回什么——fake 上游只回固定 JSON。
   ⇒ 已于同日实测，见下面「P1-3 补录」。
   原先并列的第二点「`DataStat` 那句文案在浏览器里的实际渲染」（纯函数有门禁，JSX 那一处调用点没有）**已补上**：
   `verify:datastat:browser` 起**发布物**（`modu-server/dist/modu.mjs` 的 serve + hub）用真实 chromium 打开一张两卡页面，
   项目库那张出合计 `31`、外部那张把边界说出口且数值位是「—」而不是 0；夹具自带 loopback 假上游，
   因此「聚合没漏到上游」这一条也在浏览器这一层重证一次。红态实测过：把 `statFailureText` 的判据短路后，
   B3/B4 如期变红（文案退成笼统的「取数失败」），其余仍绿——说明这两条断言只认那句边界话。
   截图（`docs/screenshots/datastat-channel-boundary.png`）里还看得见一件事：服务端 422 的**全文**（含替代路径
   「行数口径请用 ?count=、其余请在上游提供已聚合的表/视图后用普通列名读」）由外壳的错误通知原样带出，
   卡片那一行只留一句短的——两层各说各的粒度，都不折叠成 0。

   ### P1-3 补录 · 真 PostgREST 的回答（方案 B1，2026-11-03 一次性实测）

   跑法：`node scripts/eval-postgrest-upstream.mjs`（自己用 docker 起 postgres + PostgREST 14.16，
   灌 5 行、跑两遍配置、跑完拆容器；`MODU_EVAL_OUT=<路径>` 可留原始 JSON）。
   **它不是门禁**：要 docker、要起容器，属于按需重跑那一类（同 `eval-supabase-provider.mjs`），
   所以刻意不注册进 `package.json` 与 `verify:all`。原始响应逐条如下。

   | 发给上游的那一句 | 真上游的回法 | 这条实测买到了什么 |
   |---|---|---|
   | `select=amount(sum)` | **400 PGRST200**「Could not find a relationship between 'sale' and 'amount'」 | 上游把 `列(函数)` 读成**关系展开**（embed），不是聚合。修复前透传的就是这句：界面拿到的是「找不到外键」这种**误导**文案。更糟的是——若上游真有一个叫 `amount` 的关系（表/视图名撞上），这句会**静默返回嵌入行**：不是报错，是错数据 |
   | `select=region(group),amount(sum)&group=region` | **400 PGRST100**「failed to parse filter (region)」 | `group=` 被当成对**列 `group`** 的过滤条件，与 `cursor` 同一类误读 |
   | `select=amount.sum()`（上游自己的语法，默认配置） | **400 PGRST123**「Use of aggregate functions is not allowed」 | 顶层聚合在上游**默认关闭** |
   | 同一句，打开 `db-aggregates-enabled`（env `PGRST_DB_AGGREGATES_ENABLED=true`） | **200** `[{"sum":131.0}]`；`select=region,amount.sum()` → 按 `region` 隐式分组，`south` 那组 `sum: null` | 「HTTP 上游不会聚合」这句**理由不成立**。成立的是三件别的事：语法是点号不是括号、开关默认关、结果列叫 `sum` 而不是自有库通道的 `amount_sum` |
   | `select=id&cursor=id.asc.5&limit=2` | **400 PGRST100**「failed to parse filter (id.asc.5)」 | `CURSOR_UNSUPPORTED_UPSTREAM` 的前提坐实：上游把 `cursor` 当成一个**列名**在过滤 |
   | `select=id,amount&order=amount.desc` | **200**，整列顺序原样交出（NULL 排最前） | 方案 A 的动机在真上游上同样成立：`order` 点名隐藏列 = 把整列顺序交给调用方 |
   | `Prefer: count=exact` / `planned` / `estimated` / 不带 | `content-range: 0-0/5` / `0-0/850` / `0-0/850` / `0-0/*` | 转发口径的映射对（入站 `?count=` 控制键 → 标准 `Prefer` 头）；但**5 行的表在 planned/estimated 下回 850** |

   ⇒ 三个由此改口的结论：
   ① P1-3 的修法不变（**转发前**拒、把边界说出口），但界面那句话要说准：不是「上游不会聚合」，
   而是「**这条通道不解释 modu 的聚合形态**」。代理不能替项目去改写上游语法（那是数据源配置层的翻译，
   还要上游运维先开开关）——现在的文案「该数据源通道不支持服务端聚合（指标卡只在项目库通道出数）」说的是这个意思。
   ② 新登记 **P2-5**（本节下面第 8 项）：外部通道的 `planned`/`estimated` 直接采用上游估计值，
   未 analyze 的小表会给出离谱数字（实测 5 行回 850），而自有库通道在未 analyze 时**回星号**——
   同一个参数在两条通道上一个是「不知道」，一个是「一个错的数」。要么外部通道只认 `exact`，
   要么总数位标明「上游估计」。本轮不擅自改口径，先登记。
   ③ 「假上游只回固定 JSON，它怎么理解这句话是我写的」这个盲区现在有实测填上了；
   `verify:runtime` §4 与 `verify:datastat:browser` 继续用假上游（可重复、零外网），
   但它们的**前提**由本脚本按需重证。

   ⇒ 三条的优先级：P1-1 是**否决级**（合 main 前必修）；P1-2、P1-3 是语义/能力边界，合 main 前至少要在文档与
   `platform/capabilities.json` 的边界里写清，不能只留在本文。**三条现在都已修**，边界同时落在文档、
   `capabilities.json` 与实名门禁上，本节保留的是修复前的实测。

   ### P1-4 · 白名单用 `in` 判定，原型键一起放行（修 P1-3 时带出，与评审报告无关）

   复用聚合片段谓词时发现的同类缺陷，两处同源：`fn in AGGREGATES` / `op in OPERATORS` 会连**原型链**一起放行。
   实测（修复前的判据直接跑）：`amount(toString)` 通过白名单检查，`AGGREGATES["toString"]` 取到
   `Object.prototype.toString`，模板串把它拼进 SQL 投影位——
   `select function toString() { [native code] }("amount") as __a0 from modu_app.sale`，
   报的是 SQL 语法错（500）而不是「这个名字不在这儿」；`region=constructor.eq.east` 在算子位同理。
   **不是注入**（拼进去的是固定原生码，不是用户串），但「白名单」这个说法名不副实，且失败形态从可解释的 400 退化成 500。

   **✅ 修（2026-11-03）**：[pgliteQuery.ts:82-90](../../modu-server/src/pgliteQuery.ts#L82) 改为 `Object.hasOwn(AGGREGATES, fn)`
   的单一谓词 `isAggregateFn`，算子位同口径收紧（[pgliteQuery.ts:662-676](../../modu-server/src/pgliteQuery.ts#L662)：认不出算子就**整串当等值值**走参数，fail-closed）。
   收紧后 `amount(toString)` 不进聚合形态，于是按 §5.2 的分界落到 embed 那条判（`toString` 也不是合法列名）→ 仍 400。
   门禁：`verify:agg` §3 ㊦–㊨（400 且错误里不含 `native code`；探针之后正常聚合仍出 2 组）。

8. **P2-5 · 外部通道的 `planned` / `estimated` 总数回的是「一个离谱的数」，不是「不知道」**（方案 B1 实测带出，2026-11-03 登记，**2026-11-11 修**）

   同一个参数在两条通道上语义不同：自有库通道未 analyze 时总数位**回星号**（拿不到统计量就不编数字，§5.1 的口径），
   而外部通道把 `?count=planned|estimated` 换成标准 `Prefer: count=` 交上游，**上游回什么就显示什么**——
   实测一张 5 行的表回 `content-range: 0-0/850`（`exact` 才是 `0-0/5`）。
   这不是转发错了（映射本身对，`exact` 那条实测为真总数），是**口径没对齐**：三态里「不知道」和「一个错的数」不是同一格。

   **✅ 修（2026-11-11，取出口①）**：[dataProxy.ts:911-925](../../modu-server/src/dataProxy.ts) 在 `countMode` 解出之后、
   分通道转发之前判：`!isProjectDb && (countMode === "planned" || countMode === "estimated")` → 422
   `COUNT_MODE_UNSUPPORTED_UPSTREAM`，文案说清「估计值请直接查数据源，或改用本机项目库通道」。
   选①而不是②的理由：与 cursor（`CURSOR_UNSUPPORTED_UPSTREAM`）和聚合（`AGGREGATE_UNSUPPORTED_UPSTREAM`）
   同一条纪律——**modu 解释不了的语义不在转发前放行**；而②（保留转发 + 标注「上游估计」）要额外改指标卡与
   列表分页的展示位，收益只是「能看到一个可能是错的数」，不如直接拒。
   门禁：`verify:runtime` 5d 段新增 4 条 —— planned 422、estimated 422、两次都**上游零命中**（拒在转发前）、
   `count=exact` 照旧转发且入站控制键正确换回 `Prefer: count=exact` 并从 URL 摘掉。

9. **P2-6 · 第二个进程 open 同一 dataDir 没有任何拒绝**（2026-11-03 真实事故带出，**未修**）

   现在的守卫各管一段、**中间那条缝没人管**：`runLock.ts` 只保护调度（未持锁的实例照样能读能写库），
   [apps.ts:57](../../modu-server/src/apps.ts#L57) 只校验**同一进程内**两个应用指向同一目录，
   而 PGlite 自己的 `postmaster.pid` 里第一行是写死的 `-42`、第二行是 `/pglite/data`——
   既不标识 OS 进程，也不拒绝第二次 open。2026-11-02 晚 trend 就从这个缝里掉下去过：
   重启脚本 `kill` 后 `sleep 2` 起新实例，旧实例的关停还在进行中（实测那次约 68 秒，而空闲时 ≤1 秒），
   两份进程重叠写了约 66 秒，整份项目库变成打不开的目录，靠 `pg_resetwal` + PGlite 逐表导出救回。
   全过程、四行证据与恢复六步见 [deployment.md](deployment.md) 的「禁止项踩中了一次」。

   **要修的形状**（不是解除假设，是把假设变成拦得住的事）：open 之前取一份**数据目录级**的文件锁
   ——与调度锁**分开**（「不能双跑调度」和「不能双开库」是两件事，混用一个锁会让只读实例也起不来）；
   拿不到锁就报错退出并把**持有者的 pid 与目录**写进错误文案；心跳 / 接管沿用 `runLock.ts` 已有的三条纪律
   （token 只认自己的、续租失败立刻停、接管用 `rename`）。
   门禁归属（新增时必须同时落，否则这条主张没有证据）：`verify:instance-lock` 加一节
   「第二个进程 open 同一 dataDir → 拒绝、退出码非 0、错误里含持有者 pid」。
   **不做**：解除单写者假设、多写者合并、跨主机 leader election（见 §11 第 8 项）。

---

## 10. 风险登记

| # | 风险 | 概率 | 影响 | 缓解 / 切点 |
|---|---|---|---|---|
| R1 | embed 造成权限或数据范围旁路 | 中 | **否决级安全缺陷** | §4.3 两条断言先写（W1），绿了才进 W2；不允许新增绕过 `authorize` 的取数路径 |
| R2 | 「删物料客户端求和」被延期成独立 TODO | 高 | B 变成「有聚合能力但报表仍算错」 | 把它写成 `verify:agg` 的硬性断言（新旧等价性语料），而非排期表上的一行 |
| R3 | `number → decimal` 让既有项目迁移痛 | 中 | trend 等的 `models.json` 需人工确认 | 维持「非 safe 不自动」现状；出人工 SQL 迁移指引 + 事前 `modu backup` |
| R4 | 跨系统一致性负债被遗忘 | 中 | 将来接 workflow 时踩「审批已过、单据卡住」 | §1.2 已登记；集成立项时必须把它列为第一验收项，形态 = 幂等 + replay + 死信 |
| R5 | **范围回潮**：有人借「顺手加个审批」把方案 D 塞回来 | 中 | 本期 6 周变 8 周，且长出第二套流程真相 | 出口是 §7 那张表 + §1.3 三条纪律；任何审批需求先进 `~/workspace/workflow`，不进 modu |
| R6 | 腾出的 30 人日被拿去加功能而非做容量实测 | 中 | 本期结束仍然说不出并发与数据量上限 | §8 产能账已把三项写死去处；容量实测列为「优先级高于任何新能力」 |

---

## 11. 明确不做（范围蔓延的挡板）

1. **审批 / 工作流语义**：外部引擎（§7）。含会签、或签、退回节点、转交、委派、超时升级、待办 inbox、加签。
2. **与 workflow 的集成实现**：无计划、无排期、无接缝工程；本期只留备忘。
3. **表单引擎 / 表单设计器**：`DataForm` 只加字段约束（§6.3 的判据）。
4. **BI / 透视交叉表 / 任意维度自由探索**：铁律 8 原意保留，接外部 BI；受控的声明式固定层级下钻已内化到 `MetricSpec.hierarchies + PageSpec.drills`（见 `analytics.md` §2.1），不扩成通用 BI。
5. **财务级保证**：期间锁定/关账、凭证不可改、审计哈希链或签名。现状审计只是 insert-only 约定，本期不动；要做需单独立项（约 15 人日，涉及骨架库写通道）。
6. **双时态主数据模型**（HR 履历/生效区间）：一列一值的模型 DSL 撑不住，业务侧自建 `*_history` 是当期答案。
7. **打印模板 / xlsx 导入导出**（现在只有带 BOM 的 CSV）、附件存储、无限滚动、富文本、实时推送。
8. **多写者与横向扩展**：单进程单写者假设（[runLock.ts:6](../../modu-server/src/runLock.ts#L6)、[apps.ts:57](../../modu-server/src/apps.ts#L57)）本期只**测出上限**，不解除。
   2026-11-03 补一句实测口径：跨进程双开这份簇**不是**「卡住」（apps.ts 那句「会死锁」说的是同进程内两个应用
   指向同一目录），而是启动期 abort + 留下**不自愈的 WAL 损坏**——trend 项目在 11-02 晚真踩了一次，
   整份项目库要靠 `pg_resetwal` 才救得回来（证据与恢复步骤见
   [deployment.md](deployment.md) 的「禁止项踩中了一次」）。所以本期不解除假设，但要**加上拒绝**（§9 第 9 项 P2-6）。
9. **跨表过滤排序**（按部门名筛主表）：§4.1 二级解析路线的固有代价，不做承诺。
10. **状态机扩展**：`StateMachineSpec` 原样不动（v1 的 `transition.approval` 叠加作废）。

---

## 12. 应用侧（trend）怎么配合

按铁律 10，trend 及其 agent **不得直接改 modu 仓库**。本期三项若源于业务痛点，正确通道是 MCP `submit_requirement` → `trend/.modu/proposals/requirements/<id>.json`（同时落审计 `audit/mcp.jsonl`），平台侧走「评估是否符合铁律 → 实现 + 门禁 → `build:binary` → 重启 MCP → 回填 `accepted/rejected`」。

trend 侧**本期能立刻受益**的点（拿到新二进制后）：

- `verdict` / `holding_detail` / `candidate` 里为绕过「无 join」而冗余进去的 `tm_id`、名称快照列，可以在 A 落地后回归关系读，**每期宽表膨胀止住**。
- `entry_stat` / `clause_stat` 这类统计列可以从「命令里预算」改为「服务端聚合」，命令表更薄、口径更可复核。

两项都是**后续迭代**，不进本期排期。本期不承诺 trend 的任何页面变化。

**✅ 2026-11-02 已落地成计划（不在本仓库，写在应用侧）**：
`/Users/dexter/workspace/trend/MODU.md` §10 把上面两句展开成 A/B/C/D 四类可执行迁移点
（embed 的 5 张表与具体列、四个命令内累加器、63 处读与 26 处客户端 `$computed`、37 个金额列），
并逐条写了前置条件与「不做什么」。§10.1 那张**合并窗口影响表**是这里最该先看的一页，因为它回答的是「合 main 那一刻 trend 会不会坏」：

| 平台改动 | trend 侧后果 |
|---|---|
| provider 恒问 `count=exact` | 63 处 `resource.list` 每处多付 ~4.8ms（10 万行实测），不会坏 |
| `total` 从「当前页行数」变真总数 | `trend-macro.json` 的 `totalInto` 写了但页面从不读 → **无可见变化** |
| `ValueCell` 加关系列门禁 | trend 17 个对象列全声明为 `json`，门禁条件对它恒假 → **惰性** |
| `attachEmbedDenials` | trend 今天声明 **0 条 `relations`** → 不触发 |
| `decimal` 类型 | trend 37 个金额列仍是 `number`，且 `number → decimal` 属破坏性变更不出 DDL → **无自动影响** |

⇒ 结论：**合 main 对 trend 是可避免的破坏**，但「不改就好」不是策略——§10 的迁移点要么按纪律逐条做，要么明确不做；
两个都不能靠记忆。已拍板口径 2026-11-02 第 3 条（持仓页真合并）还压着一条平台欠账：persist 的「按业务键 update」
（`req-20261102-persist-by-key.json`），本轮四项能力都不覆盖它。

> **落地实况（2026-11-11）**：该提案**第 1 件已交付**——`persist.update` 新增 `where`（业务键等值条件，与 `id` 二选一），
> 语义定为**失败闭合**：一行都没命中即 `STEP_UPDATE_NO_MATCH` 整条命令回滚，而不是提案里设想的默认 `skip`
> （静默改 0 行是「以为改了其实没改」的温床）。门禁 `verify:logic` §22；案例 `examples/lab-compliance` 的
> 证照换发/许可修订走的就是这条。**第 2 件未做**：`insertMany.keyColumns` 仍是「先按业务键删同键行再插入」，
> 没有 `mode:"upsert"`，所以提案里的【B】（重取抹掉 `fields_absent` 等未列出列）依旧成立——
> 台账另立一条 open 主张跟踪，不随第 1 件一起关行。

---

## 13. 决策摘要（给评审的一句话）

v1 里最难的部分不是四个方案中的任何一个，而是**第 4 个方案要不要改宪法**。现在答案清楚了：审批留在 `~/workspace/workflow`，宪法不动，本期变成三项、六周、30 人日、无前置否决项的普通工程。

真正的风险随之下移——不再是「要不要自建」，而是两个更朴素的：① 关系读的权限旁路面（§4.3）有没有被当成核心而非附加；② 腾出来的 30 人日有没有被拿去做**容量实测**（§8 第 1 项），还是又被塞了新能力。R2 与 R6 就是这一版的两条命门。
