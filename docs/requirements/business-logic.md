# L2 业务逻辑：统一骨架 + 按项目覆盖（v2）

> 状态：✅ **P0–P6 已落地（2026-10-29）**；P7 的 studio 规则编辑 UI 随 studio 删除（2026-11-01）；参数表维护已由 workbench `#/params`（`pages/server/params/`）承担。
> 前身：本文件 v1（只覆盖「写动作 + 判断规则」两件事，已并入本版）
> 相关代码：`packages/core/src/mbel/`（求值内核）、`packages/core/src/logic/`（契约与执行器）、
> `spec/expr.ts`、`spec/runtime.ts`、`spec/renderer.tsx`、`spec/catalog.ts`、
> `modu-server/src/{main,logicService,store}.ts`、`scripts/check-boundaries.mjs`
> 验证：`npm run verify:logic`（116 项，截至 2026-11-01，覆盖 §1.4 断言 1–17；断言 18 在 `verify:surfaces`）

---

## 0. 一句话

**统一的是骨架、契约、扩展点和数据模型，不是逻辑。**
逻辑差异只允许出现在两个地方：**可 diff 的配置（数据）** 或 **受控的代码插件（扩展点）**。
CRUD 由元数据生成；「复杂业务逻辑」按性质分五档，各档用不同机制承载，**不允许一种机制通吃，更不允许复制一份代码改一改**。

**端归属一句话**：逻辑的**生产**在项目配置（`.modu/*.json` + MCP 写入，人工过目）、**权威执行**在 server、**呈现**在 workbench；
`packages/core` 不是第四端，它是 server 与 workbench 共享的**源码库**（不可构建、不可部署），
但其中的**纯模块子集**同时被 server 复用 —— 边界靠门禁守，详见 §8.5。
（studio 已于 2026-11-01 删除，原「生产在 studio」中的编辑器 UI 部分作废。）

---

## 1. 目标 / 现状 / 差距 / 验收

### 1.1 目标

同一类业务在不同项目下**数据结构相同、业务逻辑不同**（典型：进水水质管理——判断是否超标的规则各项目不一样）。平台必须做到：

1. **业务逻辑可配置**：能用配置表达的，不写死页面代码。
2. **按项目覆盖**：平台 base + 项目 override，按 id 合并、override 优先、可显式关闭。
3. **可执行**：规则能读数据、计算、输出结论、触发动作。
4. **可治理**：可版本化、可 diff、可校验、可回滚、可单测、可重放。
5. **写入受控**：落库走受控通道，前端永不直连数据源写入（铁律 2）。

*反例（必须避免）*：每个项目复制一份 `WaterQualityPage.tsx`；或把阈值和判断写进页面 props，改阈值就要改代码、重新发版。

### 1.2 现状

| 能力 | 现状 | 位置 |
|---|---|---|
| PageSpec 动作 | ✅ `state.set/merge/reset`、`resource.list/get`、`navigate`、`notify`、`if`、`sequence`、`resource.create/update/delete` | `spec/types.ts:34` |
| 写门禁 | ✅ 运行时可写集合 `= { mock, pglite }`，其余在发请求前快速失败 | `packages/core/src/datasources/writeGate.ts`、`spec/runtime.ts` |
| 值表达式 | 🟡 `$state/$signal/$event/$template/$cond/$computed`（**无比较与逻辑运算**） | `spec/expr.ts` |
| 未知 `$` 键的行为 | ✅ 校验期与运行期都报错（断言 1；曾静默恒真的缺陷已修） | `spec/expr.ts`（`exprKeyErrors` + `resolveValue`） |
| 比较/逻辑运算 | ✅ `$expr`（MBEL 字符串，env 必填） | `spec/expr.ts` + `mbel/` |
| 规则引擎 | ✅ RuleSpec（judge/compute）+ `evaluate.ts` | `logic/evaluate.ts` |
| 状态机 | ✅ StateMachineSpec + `availableTransitions`/`resolveTransition` | `logic/machine.ts` |
| 命令层 | ✅ `command.invoke` 动作 + 六插槽执行器（P4 mock 内存 UoW；P6 服务端 PGlite 事务） | `logic/command.ts`、`modu-server/src/` |
| 服务端 | ✅ fastify + PGlite：`POST /api/cmd/:name` + outbox/审计/调用快照落库 | `modu-server/src/main.ts` |
| 配置键 | ✅ `ConfigName` 含 `rules`/`machines`/`commands`/`integrations` | `config/keys.ts` |
| 配置 UI（规则/状态机/命令） | 📦 studio 编辑 UI 随 studio 删除（2026-11-01）；规则/命令走 MCP + 项目 `.modu/*.json`，参数表由 workbench `#/params` 维护 | — |

### 1.3 差距（v2 要补的）

1. **表达式不足以表达业务判断** —— 没有比较/逻辑运算，规则会退化成不可读的 `$computed` 堆叠。
   **并且写错的算子名不报错、恒为真**（§3.2.0），这是比「不够用」更严重的正确性缺陷。
2. **写操作在页面里拼事务** —— 同一业务多入口（列表/详情/批量/外部 API）必然复制逻辑，且无事务边界、无幂等、无审计上下文。
3. **没有「结构 vs 参数」的区分** —— 客户调阈值这件事，混进配置里就等于每次发版。
4. **没有覆盖语义** —— 只说了「按 id 合并」，没说数组怎么合、怎么删、怎么防项目改坏升级路径。
5. **没有只读复杂逻辑的位置** —— `resource.list` 的 filter 只有 `eq`（`runtime.ts:173`），跨表/聚合/区间表达不了，容易诱导前端拉全表再算（违反铁律 2 的读克制）。

### 1.4 验收标准（`verify:logic` 断言草案）

| # | 断言 | 状态（2026-10-29，`verify:logic` 83 项） |
|---|---|---|
| 1 | **未知 `$` 键必须报错**（现状为静默返回对象 → `truthy()` 恒真）。拼错 `$stat` 要在校验期失败，不得进入运行期 | ✅ 运行期 + 校验期双重报错 |
| 2 | `$expr` + 显式 `env` 可用；`env` 缺失或非对象时**校验报错**，不允许隐式把整个 state 当 env | ✅ env 必填，静态与运行期都检查 |
| 3 | 基于 `dump_ast` 的引用采集能列出表达式里所有 `member(id:…)`，且与 `env` 声明的键**逐一对齐**（多余引用报错） | ✅ collectRefs 与 inputs 对齐；未知根报错 |
| 4 | **`engine` 参数缺失会导致 wasm trap**（`illegal cast`），封装层必须固定传入并断言不抛宿主异常 | ✅ 封装固定传 engine；断言确认少传即 trap |
| 5 | wasm **sha256 不匹配时加载失败**；能力检测失败（不支持 js-string builtins）时抛**可读错误并含浏览器下限**，且**绝不回退 JS 求值** | ✅ 哈希不匹配拒载；能力错误含浏览器下限 |
| 6 | 方言锁定 standard：`1 + "a"` 报错而非得到 `"1a"`；classic 入口 `eval_jexl` **不得在 core 中可达** | ✅ standard 锁定；core 无 eval_jexl |
| 7 | 「进水水质超标判断」用 RuleSpec 实现：改阈值（参数表）不改 spec、不改代码，结论随之改变 | ✅ inlet-exceed 判定随参数变 |
| 8 | 两套 override 指向同一 base 规则、阈值不同 → 求值结论各自正确 | ✅ merge/extend 各自正确 |
| 9 | `disable` 算子生效：被关闭的 base 规则不参与求值，且 `validateLogic` 能报出「引用了已 disable 的规则」 | ✅ RULE_REF_DISABLED |
| 10 | `sealed` 字段被 override 修改时校验失败（错误码可断言） | ✅ SEALED_VIOLATION 且字段保持 base 值 |
| 11 | `command.invoke` 在未注册命令名时**零副作用**快速失败；插槽按 `beforeLoad → enrich → compute →〔事务〕→ validate → decide → persist →〔提交〕→ afterCommit` 顺序执行 | ✅ 零副作用快速失败；插槽时序与审计耗时齐备 |
| 11a | **插槽沙箱**：`SlotHandler` 拿不到 `uow` / 裸连接 / `fetch` / `emit`（类型层面不可达 + 运行期断言）；唯一 I/O 口是 `ctx.call(id, args)` | ✅ ctx 键集断言（无 uow/fetch/emit） |
| 11b | **配置与插件同契约**：同一插槽位置分别装 `{rule}` / `{expr}` / `{plugin}` / `{call}` 四种实现，产出**完全相同**的 `PipelineCtx` 变更 | ✅ 四种填法同一 derived |
| 11c | **工程语义焊死**：改 `permission` / `idempotentBy` 机制 / 事务边界 / 审计开关的配置**校验失败**（§3.4.7） | ✅ permission/idempotentBy 焊死 |
| 11d | `afterCommit` 抛错**不回滚**已提交事务，但必须落失败审计并可重试（与事务内插槽区分） | ✅ 事务已提交 + retryable 审计 |
| 11e | 四个来源（界面 / 导入 / 外部 API / 定时）调同一命令，`PipelineCtx` 与审计记录**同形** | ✅ 四来源同形 |
| 11f | **事务内零网络调用**：`ctx.call` 在事务区间内被调用 → 抛错；用 stub 集成断言**零请求发出** | ✅ CALL_IN_TRANSACTION |
| 11g | **`effect` 与插槽匹配**：`effect:"write"` 的集成出现在 `beforeLoad`/`enrich`/`compute` → **校验失败**（§3.4.10 决策五） | ✅ 校验失败 + 运行期双保险 |
| 11h | **多步链**：3 步 chain 后步能引用前步 `into` 绑定；`when` 为假时**跳过且不发起调用**；`onError:"continue"` 无 `default` → 校验失败 | ✅ 链式引用/when 跳过/无 default 校验 |
| 11i | **预算**：超过 8 步 / 单步 >3s / 总耗时 >10s 均失败；同一命令内同参集成调用**只发一次**（缓存命中） | ✅ 8 步预算 + 链预算 + 同参一次 |
| 11j | **调用快照**：每次 `call` 落 `integration_call_log`；同参重放走快照，**不重新发请求**（用计数 stub 断言） | ✅ 快照落审计 + 幂等重放零请求 |
| 11k | **不支持的形态被拒绝**：配置里出现 `forEach` / `parallel` / `chain.branches` / 补偿节点 → 校验失败并给出替代建议（插件或外部工作流） | ✅ SLOT_UNSUPPORTED_SHAPE + 替代建议 |
| 11l | **声明式发事件（`emit`）**：在事务内、persist 之后求值，与业务表**同一条提交**落 outbox；`when` 为假即跳过；`$引用` 解析不到 → `STEP_REF_DANGLING` 且**整条命令回滚**（不发半个事件）；发布/订阅名字双向不对齐各给一条告警 | ✅ verify:logic 11l 段（150 项）：事件与行同一条提交、`when` 跳过、悬空引用零行零事件、拒绝路径零事件、插件 `patch.events` 与 `emit` 共一条口；verify:runtime 5b（108 项）：配置 emit → `modu_outbox` → loopback 投递 `{name, payload, createdAt}`；校验器 `EMIT_*` 形态码 + `EVENT_NO_PRODUCER`/`EVENT_NO_SUBSCRIBER` 告警；DSL 测试 `expect.events` 断言 |
| 12 | 状态机：非法流转（from/event 不匹配）被拒绝；不可达状态 / 无出边状态被校验器报告 | ✅ 非法流转拒绝；不可达/无出边报告 |
| 13 | 写动作与命令在不可写数据源上前置失败，**不发任何网络请求**（沿用 `verify:editor` 的抓取式断言） | ✅ 未接执行器零副作用；provider 侧沿用 verify:provider |
| 14 | 平台 base 升级后，指向已删除 id / 已改语义字段的 override 被失配检测报告列出 | ✅ OVERRIDE_TARGET_MISSING 进报告 |
| 15 | 同一条规则只有一个权威执行位置：前端求值结果仅用于预览，落库结论来自服务端（服务端落地前以「命令执行器单例」断言代替） | ✅ 重复注册拒绝 + workbench 无执行器 |
| 16 | **同一内核多处复用**：workbench / server（原含 studio，studio 已于 2026-11-01 删除）加载的是同一 wasm 产物与同一哈希，不存在第二套求值实现 | ✅ vendor sha256 = 内核常量 = 加载后哈希 |
| 17 | **core 依赖纪律**（§8.5.4）：`modu-server` 的 import 只落在 `CORE_SERVER_SAFE` 白名单内；白名单每个模块第三方依赖数为 0（`require.cache` 探针自动判定）；`mbel/` 目录**只允许持有 `@electric-sql/pglite` 之外的 wasm seam**（见 §12 的 seam 唯一性） | ✅ R6a/R6b + wasm seam 全绿 |
| 18 | **workbench 不含权威逻辑**（§8.5.3）：构建产物不含 `CommandHandler` / 命令执行器特征串（并入 `verify:surfaces`） | ✅ verify:surfaces §3b 特征串检查 |

> 顺序纪律（AGENTS.md 第七节）：断言先写、再改实现；不要把「目标」当「已生效」引用。

---

## 2. 五类逻辑：先分档，再选机制

实施项目聊起来像「每个项目都不一样」，落到代码上变化集中在五处（② 按数据量再分两档），机制完全不同：

| 档 | 类型 | 例子 | 归宿 | 谁能改 | 发版 |
|---|---|---|---|---|---|
| ① | **单行校验/派生** | 水质是否超标、金额=单价×量 | **MBEL 表达式规则**（§3.2） | 实施 | 配置变更 |
| ②a | **有界行集内的聚合** | 同批次累计超 3 次告警（批次内行数有限） | **MBEL 聚合函数**（`count`/`sum`/`filter`/`any`），仍属表达式 | 实施 | 配置变更 |
| ②b | **无界/大数据量聚合** | 全年度汇总、跨表 join、库存全量比对 | **命名查询**（PG 上是视图）+ ① 规则 | 实施 | 查询定义变更 |
| ③ | **状态流转** | 工单、整改单、结算单审核生命周期 | **StateMachineSpec** | 实施 | 配置变更 |
| ④ | **写用例（service 层）** | **所有写库操作**：录入、计量、汇总写回、编号、导入、台账生成、副作用 | **CommandSpec：固定骨架 + 六个命名插槽**（§3.4） | 平台/实施 | 配置变更 |
| ⑤ | **算法/集成/性能** | 特殊计量公式、协议对接、万行批处理 | **项目级代码插件**（填同一个插槽契约） | 开发 | 代码发版 |

**判定流程（按序问，取第一个「是」）**：

```
能用一个表达式对「一行数据 + 参数」算出结论吗？           → ① 规则
需要在「已经取到手的有限行」上做聚合/存在性判断吗？        → ②a MBEL 聚合
需要跨表 join 或数据量大到不可能全部取到手吗？             → ②b 命名查询 + ①
有「现在能做什么」的状态约束吗（谁能从哪走到哪）？        → ③ 状态机
**要写库吗？**（哪怕只写一张表）                        → ④ 命令（插槽）
以上都不行（算法内核、协议、批量性能）？                 → ⑤ 代码插件
```

> **注意 ④ 的位置**：**只要写库就走命令**，不需要有流程、不需要跨多表、不需要调外部系统。
> 「普通增删改」也是命令——它的插槽可能全空，但**事务、审计、幂等、乐观锁必须由骨架统一提供**。
> 这一条是本设计与「低代码直接配 CRUD 接口」的分水岭。

**关键判断**：实施项目里约 80% 的「复杂逻辑」落在 ①②a③④，只有少数落 ②b 与 ⑤。把 ①②③④ 当代码处理，就等于「每接一个客户 fork 一份仓库」——这正是本文件存在的理由。

> **②a / ②b 的分界是唯一的判据：这批数据的行数是否有界且小到可以取到手。**
> 有界 → 表达式内聚合，零运维成本；无界 → 必须下推。**不要用 ②a 硬扛 ②b**（拉全表回浏览器再聚合，违反铁律 2 的读克制），
> 也**不要给 ②a 建视图**（视图是运维和迁移成本）。

---

## 3. 机制：四类承载 + 两条配套

四类承载对应 §2 的 ①–④：**表达式规则**（①②a）· **命名查询**（②b）· **状态机**（③）· **写用例/插槽管道**（④）；
两条配套是**写入通道**（§3.5，铁律 2）与**参数**（§3.6，结构 vs 参数）。

> **④ 是主干**。①②a③ 都可以独立存在，但**只要写库，最终都要经 ④ 的插槽管道**——
> 因为事务、审计、幂等、乐观锁只在那一处实现。这也是为什么 §3.4 篇幅最长。

### 3.1 只读：大数据量的聚合下推成命名查询，不要让前端拉全表再算

**先划清边界**：行数有界、能取到手的聚合走 **②a（MBEL 表达式聚合）**，本节只管 **②b（无界/跨表）**。
判据见 §2。

`resource.list` 的 filter 目前只支持 `eq`，跨表 join、区间、聚合都表达不了。**不要急着扩 filter DSL**——那是在前端重造 SQL，还会把数据量搬到浏览器（违反铁律 2 的读克制）。

落法：抽象成 **命名只读查询（Named Query）**，`resource` 直接指向它。
**视图只是它在 PG 上的实现，不是它本身**——这是本节能对 REST/OPC UA/MQTT 数据源保持一致的前提（铁律 9：数据源种类可扩展，内核零改动）。

| 数据源 | 命名查询的实现 |
|---|---|
| postgrest / PG | DB 视图（`v_` 前缀） |
| rest | 后端聚合接口，或 server 侧只读 `CommandHandler` 投影 |
| mock | 内存函数 |

三者在 spec 里长得完全一样：`{ "kind": "resource.list", "resource": "ds:v_inlet_summary" }`。

为什么不用手写 SQL 塞进 spec：

- 手写 SQL **不可 diff、不可评审、换库即废**，且会让权限判定退化成「PG 有一条完整链路、其他数据源没有」（铁律 7 明令禁止）；
- 命名查询把「聚合语义」留在配置层，把「怎么执行」留在 adapter。

要求：

- 查询**只读**。PG 视图不得带 `INSTEAD OF` 触发器承载写逻辑（写走 §3.4 命令）；
- 命名与业务表可区分（如 `v_` 前缀），并在元数据 overlay 里标注「只读投影」；
- 查询定义属于**配置**，存项目目录，进 git（铁律 1、4）；
- 权限判定不变：`data_scope` 条件照旧由服务端下推，**不因走视图而例外**。

### 3.2 表达式内核：MBEL（wasm），不自研算子

> **决策（2026-10-29 已确认）**：PageSpec 的表达式求值**全量改用 MBEL**
> （[dimon-83/mbel](https://github.com/dimon-83/mbel)，MoonBit 编写、编译为 wasm-gc）。
> **不再自研 `$gt/$and` 等 JSON 算子**。wasm 是唯一求值内核，**不做 JS 降级**。

**规则 = 表达式 + 配置**。求值发生在受控内核里，不执行任意 JS。

| 类型 | 用途 | 形态 |
|---|---|---|
| **判断规则**（judge） | 输入一行/一批数据，输出结论 | `when: MBEL 表达式` → `then: 结论`，有序命中，首个命中胜出 |
| **计算规则**（compute） | 由字段算出衍生值 | MBEL 表达式（可被 judge 与页面共用） |

```jsonc
{
  "id": "inlet-exceed",
  "resource": "inlet_water_record",
  "kind": "judge",
  "inputs": ["row", "params"],          // 声明入参 → 即 MBEL 的 env 顶层键
  "rules": [
    { "when": "row.cod > params.cod",   "then": { "conclusion": "COD 超标", "level": "warn" } },
    { "when": "row.nh3n > params.nh3n", "then": { "conclusion": "氨氮超标", "level": "warn" } },
    { "when": "row.ph < 6 || row.ph > 9", "then": { "conclusion": "pH 异常", "level": "error" } }
  ],
  "default": { "conclusion": "达标", "level": "ok" }
}
```

写出来就是**人本来就会写的表达式**——这是相比 JSON 算子方案最直接的收益。
实测（`mbel.wasm` **v0.5.0**，Node 24）该组表达式的求值结果正确。

#### 3.2.0 边界：`$state` 是管道，`$expr` 是计算

现有 `ValueExpr`（`$state/$signal/$event/$template/$cond`）**不删除**，但要划清职责——
否则会出现「同一件事两种写法」的漂移：

| | 职责 | 形态 | 求值者 |
|---|---|---|---|
| **管道** | 「这个值**从哪来**」 | `$state` `$signal` `$event` `$template` | `expr.ts`（保留，纯 JSON 取数，无运算） |
| **计算** | 「这些值**算出什么**」 | `$expr`（MBEL 字符串） | **MBEL wasm** |

衔接算子**只有一个**：

```jsonc
{ "$expr": "row.cod > params.cod",
  "env": { "row": { "$state": "/row" }, "params": { "$state": "/params" } } }
```

三条约定（必须，否则静态分析失效）：

1. **`env` 必填且显式**。不给 env 就等于把整个状态树塞进去，`dump_ast` 采到的引用
   将无法与真实依赖对应，§1.4 的引用断言形同虚设。
2. **env 的值本身是 `ValueExpr`**（管道），求值后序列化为 JSON 作为 MBEL 的 env。
   即：**管道先跑，计算后跑**，单向依赖，不允许计算里再套计算。
3. **`$cond` 逐步退役**，新代码一律用 `$expr` 的三元 `a ? b : c`。
   `$cond` 保留是为了不破坏已有页面（与 v1/v2 共存的既有纪律一致）。

**顺带修掉的既有缺陷**：`expr.ts` 当前遇到**未知的 `$` 键会原样返回一个对象**
（`{ $state: "/cod" }` 拼错成 `{ $stat: "/cod" }` 不报错），
而 `truthy()` 对非空对象恒为 `true` → **条件永远成立**。
这条与本设计无关，属于现存 bug，列进 §1.4 断言 1 一起修。

**选型依据（实测，非引用其 README）**：

| 维度 | 实测结果 |
|---|---|
| 沙箱强度 | `this` / `globalThis` / `process` → `{"$undef":true}`；`require("fs")` → `require is not defined`；`constructor.constructor("return process")()` → `invalid call target`。**无法逃逸到宿主全局**，强于任何 JS 侧白名单实现 |
| 资源预算 | 500 层嵌套 / 20000 项连加 → `expression is too deeply nested`，内核自带，无需我们实现防护 |
| 静态分析 | `dump_ast` 可用：`row.cod > params.cod && row.ph < 6` → `bin(&&,bin(>,member(id:row.cod),member(id:params.cod)),bin(<,member(id:row.ph),int:6))`。**`member(id:…)` 即引用采集**，替代 `collectExprRefs` |
| 定义期检查 | `eval_checked` 报 `parse error at 1:4`、`unknown name ghost`（带行列） |
| 错误形状 | 结构化：`{"$error"}` / `{"$undef"}` / `{"$inf"}` / `{"$nan"}`，可直接映射为可读错误 |
| 能力面 | 算术/比较/逻辑/三元/正则（`matches`，RE2 + `\p{…}`）/日期（`date`、`duration`、`??`、`..`）/聚合（`map`、`filter`、`sum`、`count`、`groupBy`、`reduce`）/管道（`\|`）/相对过滤（`items[.price <= 2]`） |
| 验证强度 | classic 方言 3,360+ 表达式与 JS 逐字节对拍；双引擎（walk/vm）一致性由 207 条语料断言 |
| 体积 | 237 KB（wasm-gc release） |

### 3.2.1 方言选择：standard

| 方言 | 入口 | 语义 | 用于 |
|---|---|---|---|
| **standard** | `eval_expr` / `eval_checked` | 类型化：`1 + "a"` 运行时报错；int/float 区分 | ✅ **唯一采用** |
| classic | `eval_jexl` | JS 语义：`1 + "a"` → `"1a"` | ❌ 不用 |

理由：业务判定的结论不能依赖隐式类型转换。`cod > "abc"` 在 standard 下报错，
在 classic 下会给出一个**看似有效实则无意义**的布尔值——实施人员无法分辨。

`eval_checked`（Compile 模式）在**定义期**用（保存规则时静态检查），
`eval_expr`（Eval 模式）在**运行期**用。

### 3.2.2 内核封装的四条硬要求

**这四条都是实测踩出来的，实现时必须照做：**

1. **`engine` 参数必须显式传**。
   `eval_checked(expr, env)` 少传第三个参数会**直接 wasm trap**（`RuntimeError: illegal cast`），
   不是返回错误对象。封装层固定传 `"walk"`，调用方不得自选。
   > ⚠️ 这与 MBEL README 标注的 `eval_checked(expr, env)` 签名**不一致**，属于上游文档缺陷，不要照抄 README。

2. **wasm 必须 vendor + sha256 校验**。
   参照 `oflows` 已有做法（`src/expression/mbel.ts`）：产物进仓库、加载时校验哈希、
   不匹配即失败。**不得用 CDN**——铁律要求可审计、可离线。
   现有可信基线：MBEL **v0.5.0 上游验证产物**（`playground/mbel.wasm`，经上游
   tools/check_abi.mjs 门禁），`packages/core/src/mbel/vendor/mbel-0.5.0.wasm` 616,470 B，
   sha256 `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e`，
   与引擎侧 `@workflow/expression-mbel` 同字节（2026-11-07 双端统一，对拍 37 条语料一致，
   见 workflow-server/docs/mbel-alignment.md）。
   > 历史（v0.3.7 时代）：曾用「v0.3.7 + 自补三个导出」的本地重建产物（574,923 B），且因上游
   > playground 产物过期（`date()` 返回毫秒而源码是纳秒）只能按 tag 重建——v0.5.0 起上游提交物
   > 即权威产物，重建环节取消。

3. **能力检测失败必须明确报错，绝不静默降级**。
   MBEL 依赖 JS String Builtins 提案，加载需同时给两个编译选项：

   ```js
   new WebAssembly.Module(bytes, { builtins: ["js-string"], importedStringConstants: "_" });
   // 实例化唯一需要的函数导入：MoonBit 运行时时钟，ABI = UInt64 纳秒
   new WebAssembly.Instance(mod, { __moonbit_time_unstable: { now: () => BigInt(Date.now()) * 1_000_000n } });
   ```

   缺 `importedStringConstants` 会因数百个字符串常量 global 导入而实例化失败。
   **不支持时抛可读错误并提示版本要求（§12），不得退回 JS 求值**——
   静默退化的后果正是 §1.3 记录的「未知算子恒为真」那类事故。

4. **时钟由宿主注入**。规则求值必须可复现：同一份 env + 同一表达式，任何时候跑结果一致。

   > **实测注记（2026-10-30 落地时发现；2026-11-07 随 v0.5.0 升级改写）**：时钟 ABI 必须传
   > **BigInt**（传 number 毫秒会 `EXPR_PROTOCOL_ERROR`）。v0.5.0 起宿主传 **Unix 毫秒 i64**，
   > wasm 内部 ×1e6 转纳秒——`now()` 与 `date()` 同为墙钟 epoch-ns 且可比较
   > （`now() > date("2024-01-01")` 为 true）。
   > 历史注记（v0.3.7 时代曾判「now() 与 date() 不同基、时间规则请显式传参」）的根因已查明：
   > 旧钩子按纳秒 ABI 注入 → v0.5.0 毫秒 ABI 下 Int64 溢出为负（L20 收口，见
   > docs/mbel-parity-report.md 发现与裁决 #1）。显式传时间戳（`params.nowNs`）仍是推荐写法
   > ——时间成为显式入参，求值可复现；但不再是硬性禁令。

### 3.2.3 求值的执行位置（承接 §8.5）

| 位置 | 是否加载 wasm | 用途 | 权威？ |
|---|---|---|---|
| **server** | ✅ | 落库结论、命令 guard、状态机流转校验 | ✅ **唯一权威** |
| **studio（已删）** | 📦 | 原规则编辑器的即时预览、dry-run 沙箱、`eval_checked` 定义期检查——随 studio 删除（2026-11-01）；现行定义期检查走 `validate_spec` / `modu check` | ❌ 预览 |
| **workbench** | ✅ | 行内高亮、按钮显隐 | ❌ 呈现 |

两处（原三处，studio 已删）跑的是**同一个 wasm、同一份表达式文本**，不存在第二套语义——
这正是「不抽独立包」决策（§8.5.4）想要的结果：一份内核，多处复用。

**落位要求**：

- `packages/core/src/mbel/`（✅ 已建）：`kernel.ts`（加载+sha256+能力检测+单例）、`bridge.ts`（错误形状映射、env 组装）、`refs.ts`（基于 `dump_ast` 的引用采集）、`functions.ts`（functions.json 解析 + P2 body 体检 + 按表达式取可达子集）、`vendor/mbel-0.5.0.wasm`。
  该目录属 core 层的**纯净可 server 复用**模块，已进 `CORE_SERVER_SAFE` 白名单（§8.5.4）。
- `$computed` 注册表**保留**，但定位收窄：只用于「表达式表达不了的具名纯函数」（如跨源取数后的整形），
  **不再是为了绕过缺少比较运算符而加的垫片**。
- `catalogPrompt`（`spec/catalog.ts:360`）的表达式清单改为「MBEL 表达式语法」，并附内置函数表
  （`describe_functions` 可生成），否则 AI 生成会写出不存在的语法。

**阈值来源**：`params` 来自参数表（见 §3.6），实现「按项目不同阈值」。规则本身**不存阈值数字**。

### 3.2.4 运行时反馈通道：业务提示上页面，平台问题进 console（2026-11-17）

workbench 页面上的提示分两条通道。分界只问一个问题：**业务用户拿这条信息能做什么？**

| 通道 | 判据 | 例子 |
|---|---|---|
| **页面 toast** | 用户动作的**结果**——用户需要知道成败、可能重试 | 命令业务拒绝（rules/命令产出的人话文案）、保存/删除失败（provider HTTP/网络错误）、`VERSION_CONFLICT`、`notify` 动作 |
| **浏览器 console**（`console.warn`，`[modu]` 前缀） | **平台/规格层问题**——业务用户无行动能力，排障属于实施人员 | 写门禁拒绝（数据源不在可写名单，铁律 2 的配置问题）、表达式/spec 形状错误（`$expr` 求值失败、values 非对象）、provider 装配缺失 |

理由：把「铁律 2 v2.3」「values 必须求值为一个对象」这类平台术语弹给每天用系统的几百个业务用户，
等于让排障信息占领业务界面；而实施人员的排障面本来就是浏览器 console。
实现：技术错误源用 `errors/messages.ts` 的 `platformIssue()` **打标**（该模块纯零依赖，runtime 与 renderer
共用，是错误语义单一源的自然延伸），`spec/renderer.tsx` 的 `onError` 按标记分流——打标的进 console，
其余保持页面 toast（`readableErrorMessage` 人话映射不变）。门禁：`verify:logic` §13b 断言
三类错误源（写门禁 / $expr 形状 / 命令业务拒绝）的标记与分流方向。

### 3.3 状态机：流转是一等公民

审批/工单类项目的痛苦几乎全在「谁能从哪个状态走到哪个状态」。这必须是 spec，不是散落在页面里的 `if`。

```jsonc
{
  "id": "work-order",
  "resource": "work_order",
  "stateField": "status",
  "states": ["draft", "pending", "approved", "rejected", "void"],
  "initial": "draft",
  "transitions": [
    { "from": ["draft"], "event": "submit", "to": "pending",
      "permission": "biz.order.submit",
      "guard": "row.completeness == 100" },
    { "from": ["pending"], "event": "approve", "to": "approved",
      "permission": "biz.order.approve", "effect": "order.approve" },
    { "from": ["pending"], "event": "reject",  "to": "rejected",
      "permission": "biz.order.approve" },
    { "from": ["draft", "rejected"], "event": "void", "to": "void" }
  ]
}
```

收益：
- 状态图能画出来给客户确认，**这张图就是验收依据**；
- 可静态校验：不可达状态、无出边状态、缺驳回、`initial` 不在 `states` 里；
- 可生成按钮显隐（`available(from, ctx)` → 页面只渲染当前可用事件），页面不再散落 `if (status === ...)`；
- `effect` 指向命令名（§3.4），流转与副作用解耦。

**命令级 `transition` 声明（2026-11-05 接线，断言 11m）**：状态机定义了「图」，命令声明自己触发哪条「边」——
服务端命令管道是权威执行位置（前端同函数只做显隐）：

```jsonc
{
  "id": "order.approve",
  "permission": "biz.order.approve",
  "idempotentBy": ["id"],
  "slots": { "validate": [...], "decide": [...] },
  "persist": [{ "kind": "update", "resource": "work_order", "id": "$input.id",
                "values": { "approver": "$input.approver" } }],
  "transition": { "machine": "work-order", "event": "approve", "id": "$input.id" }
}
```

执行语义（唯一实现 `packages/core/src/logic/command.ts`，断言在 `verify:logic` §12b）：
- **校验半段在 persist 之前**：读目标行（`store.load`）拿当前状态，`resolveTransition` 校验
  from/event 匹配与 guard（guard 环境 = 插槽绑定 + `decision` + `row`——`row.<字段>` 是约定读法）。
  非法流转（`TRANSITION_ILLEGAL`）、行不存在（`TRANSITION_ROW_MISSING`）、状态机未注册
  （`MACHINE_REF_MISSING`）都在 persist 写任何业务值**之前**失败（fail-fast，不留半截提交）。
- **写入半段在 persist 之后**：状态字段由流转**唯一写入**（persist.values 出现状态字段 →
  校验器 `MACHINE_STATE_FIELD_IN_PERSIST` 拒绝）——「改状态」与「流转合法性」不可能漂移成两套真相。
  写入放 persist 之后是为了让同行的 CAS（`ifVersion`）仍按载入版本对拍（UoW 按 op 顺序应用）。
- 与 `batch` 互斥（流转是单行语义 → `MACHINE_BATCH_UNSUPPORTED`）；
  校验器对齐检查：`transition.machine` 必须存在于 machines.json、`event` 必须是该状态机声明的合法事件。
- `transition.permission`（流转上的功能权限码）是按钮显隐的数据源；服务端权威判定走命令自身的
  `permission`（命令是执行的入口，码挂在命令上而不是边上）。

### 3.4 service 层：固定骨架 + 六个命名插槽

> 这一节回答本文件最核心的问题：**「用户输入 / 外部来源数据 → 中间处理（controller/service）→ 结果落库」
> 这条链路里，中间处理层怎么按项目可配置。**

**反模式（必须禁止）**：页面用 `sequence` 把 `resource.update` + `resource.create` + `notify` 拼起来当业务流程。
后果：同一业务有多个入口就复制 N 份、事务边界在页面里导致部分成功、幂等/审计/权限校验无处安放、无法单测与重放。

#### 3.4.0 不要做一个可配置的大洞，要做一组有契约的命名插槽

| | 可配置的大洞（**失败做法**） | 命名插槽（**本设计**） |
|---|---|---|
| 形态 | 每个项目提供一个「处理函数」或一段脚本 | 骨架定义**六个固定插槽**，每个插槽有输入/输出契约 |
| 结果 | 每个项目的服务层长得都不一样，无法统一排障 | 骨架对每个项目**完全一样**，只有插槽内容不同 |
| 校验 | 无法静态校验（脚本里干了什么不知道） | 插槽可声明式表达 → 可校验、可 diff、可回滚 |
| 定位 | 「这个项目的数据为什么不对」 | 「`validate` 插槽第 2 条规则拒绝了」 |

**核心判断**：做成「空」的是**业务语义**；不能做成「空」的是**工程语义**（事务、权限、审计、幂等、错误码）。
后者一旦可配置，每个项目一套运维行为，等于没有平台。

#### 3.4.1 一次写请求的固定段与插槽

```
POST /api/cmd/<commandName>          ← 通用控制器：只有一个，不是每个业务一个
│
├─[固定]   认证 / 权限（casbin 判定 biz.xxx）
├─[插槽 1] beforeLoad  定位实体、粗粒度拒绝（**事务外**，可调外部）
├─[插槽 2] enrich      补全字段（**事务外**，可调外部）
├─[插槽 3] compute     纯计算：派生金额、汇总、税率（事务外，无 I/O）
├──────── 事务开始（读 + 写在同一快照内）────────
├─[插槽 4] validate    校验：能不能过？（**事务内**，只读 DB）
├─[插槽 5] decide      决策：自动通过 / 转人工 / 拒绝（事务内，纯计算）
├─[固定]   persist + emit  声明式写库（insert/update/delete/insertMany/sequence）与声明式发事件——同一事务，改动与事件一起提交
├──────── 提交 + 审计 + outbox 落库 ────────
└─[插槽 6] afterCommit 副作用：通知、外部推送（**事务外、异步**，失败重试）
```

**两段固定、六个插槽。** 固定段提供工程语义（不可配），插槽提供业务语义（按项目填）。

**persist 的 update 有两种定位**（`{id}` 或 `{where}`，二选一，都写/都不写在 `modu check` 就报错）：

| 形态 | 适用 | 语义 |
|---|---|---|
| `{ "id": "$entity.id" }` | 已用 beforeLoad 读到目标实体 | 按主键改一行；0 行 = 「更新目标不存在」 |
| `{ "where": { "data_date": "$input.period", "tm_id": "$input.tmId" } }` | 天然没有主键的写入（日快照回写、按单号改单据、扫描后改状态） | 按业务键等值改，可命中多行；**0 行 = `STEP_UPDATE_NO_MATCH` 整条命令失败** |

`where` 不是「可选宽松」，而是**失败闭合**：改 0 行必须报错。命令报 ok、库里没变，
是那种要等到对账那天才被发现的事故。

**`insert` 的 `into` 回传主键（父写子）**：`{ "kind": "insert", ..., "into": "header" }` 绑定的是
写入行**含生成的主键**（`{...values, id}`），后续步骤可写 `"order_id": "$header.id"`。
主键在调用时生成（不是 commit 时），所以「头 + 明细同一事务」不再被迫用业务键当外键。
业务键（单号/编码）仍是**跨命令、可重放的对账键**，两条路并存——推荐同时带上业务键列，
主键解决同事务关联，业务键解决重跑/对账/跨系统对号。

> 边界：`insertMany` 不逐行回传主键（子行 ids 不参与后续绑定）。三级及以下的深层结构，
> 中间层要么有天然业务键（行号/单号），要么先提交再引主键；不为它引入 forEach。

**发号（`sequence`）为什么必须是内核步骤，不能靠配置拼**：

| 写法 | 并发下的结果 |
|---|---|
| `from` 读计数器 → `compute` 算 +1 → `update` 写回 | 两个请求读到同一个 `last_value=7`，各算 8，后写的覆盖先写的 → **两张单据同一个号** |
| `kind:"sequence"`（一条 SQL：`insert ... on conflict do update set last_value = last_value + 1 returning last_value`） | PG 行锁把并发请求排成队，各拿相邻但不同的号 |

三段读改写之间没有任何锁，而**号的唯一性不能靠「应该不会同时点」**。因此：

- 计数器按 `规则标识|周期键` 分桶，周期由号码模板里的日期 token 推导（有 `HH`→按小时、
  有 `DD`→按日、有 `MM`→按月、只有年→按年、无日期→永续）。不需要「每天清一次」的定时任务——
  漏跑一次就是重号，而分桶方案里根本没有那个任务。
- 模板词汇封闭：`YYYY` `YY` `MM` `DD` `HH` `mm` + 一段 `#`。`mm`（分钟）与 `MM`（月份）只差
  大小写，且**不影响分桶**（分钟粒度的号仍在同一个小时桶里递增）；`HH`/`mm` 与日期 token 一样
  取 `at` 的**服务器本地**时刻——无时区后缀的 `"2026-12-03T08:00:00"` 按本地解释，不走 UTC。
  命令级 `persist.sequence` 与 `batch.persist` 是同一实现（`applyPersistSteps`），号面必然一致。
- 发号在**业务事务之前**执行（结果要参与后续 `persist` 的取值），所以**不可回滚**：
  命令后续失败时该号已消耗，表现为**跳号**。跳号无人受损，重号两张单据争一个编号——
  这是编号系统必须接受的取舍，也是原型口径「已占用号码（含作废单据）永不复用」的落点。
- 写回值是 `{ seq, no, period, rule, bizDate }`，后续步骤用 `$<into>.no` 取完整号码。
- 缺省业务日期（`at` 不写）= 执行器视角的「今天」`$today`（`options.today` 覆盖 > 注入时钟 > 本地日期）；
  测试/回放因此能钉住示例号与周期桶，不会再随真实月份漂移（L275）。
- 与它配套的 `kind:"numbering"` 是**纯计算**步骤（解析模板 → `{ digits, period, sample }`），
  供配置类命令把「重置周期 / 示例号」回填进规则表——这两个值不能由人手填，否则会出现
  「表里写着按日、模板里没有 DD」的自相矛盾配置。

**三条边界规则（违反即事故）**：

| 规则 | 原因 |
|---|---|
| **事务内零网络调用** | 慢接口把连接池占死；且外部调用无法随事务回滚 |
| **外部数据先取、再开事务** | `beforeLoad` / `enrich` / `compute` 都在事务前 |
| **外部写副作用后置、异步** | `afterCommit` 走 outbox，用户不等，失败可重试 |

> ⚠️ 这条时序是**修过的**：初版把「事务开始」放在 `enrich` 之前，等于**在事务里发 HTTP**。
> 这是生产事故模板（长事务 + 不可回滚的副作用），触发点是「插槽能不能调外部接口」这个问题。

`persist` 之所以在**固定段**：它只是执行声明式步骤，本身不含业务判断——
判断已在 `validate` / `decide` 里做完。这样审计、幂等、乐观锁才能统一实现一次。
`emit` 同理：它只把**已定结论播报出去**，判断不在这段；且必须与 persist 同批提交——
否则事件说了话、数据没落库（下游按事件回查即拿到空行）。

#### 3.4.2 六个插槽的职责

| 插槽 | 时序 | 职责 | 典型内容 | 外部调用 | 不做什么 |
|---|---|---|---|---|---|
| **beforeLoad** | 事务**前** | 按 `input` 定位实体；粗粒度拒绝 | 按编号找单、查机构范围 | ✅ 仅 `read` | 不做字段级校验 |
| **enrich** | 事务**前** | 从其他资源/外部系统补字段 | 补合同单价、补组织全路径 | ✅ 仅 `read` | 写库 |
| **compute** | 事务**前** | 纯计算：派生值、汇总、税率 | 单价×量×(1+税率)、WBS 汇总 | ❌ | 决定放不放行 |
| **validate** | 事务**内** | 判断「这条数据能不能过」 | 累计计量超合同量、必填、跨行 | ❌ | 改数据 |
| **decide** | 事务**内** | 结论：放行 / 转人工 / 拒绝 | 金额超阈值转人工 | ❌ | 不写库 |
| **afterCommit** | 提交**后** | 事务外副作用 | 通知、推第三方、刷新缓存 | ✅ `read`+`write` | **不写业务表**（不在事务内） |

> **为什么 `compute` 一定不能调外部**：它的事务外、且必须在 `validate` 前完成。
> 如果计算依赖外部数据，那一步属于 `enrich`（取数），`compute` 只做纯计算。
> 这个划分让 compute 的求值**可复现**——给定同一份 ctx，结果永远一致。

#### 3.4.3 插槽契约：能返回数据、能受控调用，但不能开事务

所有插槽共享同一个上下文，按顺序加工它：

```ts
interface PipelineCtx {
  input: unknown;                                   // 用户输入 / 导入 / 外部 API / 定时
  entity?: Record<string, unknown>;                 // 已加载的目标行（beforeLoad 后可能有）
  params: ParamBag;                                 // 项目参数（阈值、税率、允许超量%）
  derived: Record<string, unknown>;                 // 中间结果（compute 写这里）
  decision?: { allow: boolean; level?: "warn" | "error"; reason?: string };
  patches: Array<{ resource: string; id?: string; values: Record<string, unknown> }>;
  events: DomainEvent[];
}

/** 插槽只能返回数据；抛 BizError 表示业务拒绝 */
type SlotHandler = (ctx: PipelineCtx) => Promise<SlotResult> | SlotResult;
type SlotResult = { patch?: Partial<PipelineCtx>; errors?: BizError[] } | void;
```

**沙箱边界（硬约束）**：插槽**拿不到**裸数据库连接、`uow`、`fetch`、`emit`（这里的 `emit` 指「往事件总线上推」的能力；
命令级的 `emit` **声明**由骨架在提交前求值，插件依旧碰不到它）。
要读别的数据 → 用 `enrich` 声明 `from/by/into`；要写 → 塞进 `patches`；要发事件 → 塞进 `events`。

**插槽不持有 I/O 能力，但可以按 id 发起受控调用**（§3.4.10）：

```ts
interface SlotCtx extends PipelineCtx {
  /** 受控外部调用：目标来自配置白名单，凭据由骨架解析，每次落审计与快照 */
  call(integrationId: string, args: Record<string, unknown>): Promise<unknown>;
}
```

**理由**：能自己发请求的插槽就是第二个应用，事务和审计立刻失效。
`ctx.call()` 与 `fetch` 的区别见 §3.4.10 的对照表——**目标受限、凭据隔离、强制超时、可回放**。

#### 3.4.4 配置长什么样（项目填的东西）

```jsonc
// .modu/commands.json
{
  "id": "measurement.create",
  "permission": "biz.measurement.create",
  "idempotentBy": ["itemId", "period"],
  "slots": {
    "validate": ["measurement.over-qty", "measurement.period-open"],
    "enrich":   [{ "from": "contract_item", "by": "$input.itemId", "into": "item" }],
    "compute":  [{ "into": "derived.amount",
                   "expr": "input.qty * item.unitPrice * (1 + params.taxRate)" }],
    "decide":   "derived.amount > params.manualThreshold ? 'manual' : 'auto'",
    "afterCommit": [
      { "call": "workflow.push",
        "with": { "itemId": "$input.itemId", "amount": "$derived.amount" },
        "into": "push", "onError": "continue", "default": { "skipped": true } }
    ]
  },
  // persist 是**固定段**，不在 slots 里（事务语义不可覆盖）
  "persist": [
    { "kind": "insert", "resource": "measurement", "values": {
        "itemId": "$input.itemId", "qty": "$input.qty",
        "amount": "$derived.amount", "status": "$decision" } }
  ],
  // emit 同为固定段：纯配置项目发布领域事件的唯一通道（名字被集成的 events 订阅，投递见 server-runtime.md §6）
  "emit": [
    { "name": "measurement.created",
      "payload": { "itemId": "$input.itemId", "amount": "$derived.amount" },
      "when": "derived.amount > params.notifyThreshold" }   // 可省；只跳过不分支，与插槽 when 同语义
  ]
}
```

> **`emit` 不是插槽步骤，而是命令级声明**（`SlotStep` 只有 `rule` / `expr` / `plugin` / `call` 四种 + `print` 打印渲染（只允许 afterCommit，见 [print-templates.md](print-templates.md)）+ `from/by` 受控读，见 §7）：
> 事件是**产出**，不是加工步骤，所以它的落位与 `persist` 同类——固定段、事务内求值、与业务表**同一条提交**落 outbox，
> 「数据写了、事件丢了」不可能发生。§3.4.3 的沙箱边界不变：插槽**拿不到** `emit`；
> 代码插件仍走返回 `patch.events`（`DomainEvent[]`）这条口，两条口汇进同一个 `uow.enqueue()`。
> 上例的「提交后调集成」用 `call`（唯一 I/O 通道，§3.4.10）；「提交后发事件」用 `emit`（不发出网络请求，投递由 outbox worker 承接）。

#### 3.4.5 项目差异 = 插槽级覆盖（不是服务级 fork）

```jsonc
// .modu/commands.json（项目 B 独有）
{
  "id": "measurement.create",
  "override": "extend",
  "slots": {
    "validate": { "after": ["proj-b.acceptance-required"] },
    "compute":  { "replace": [
      { "into": "derived.amount",
        "expr": "input.qty * item.unitPrice * (1 + params.taxRate) * params.discountFactor" }
    ]}
  }
}
```

项目 A 的这个文件里**没有这段**，走 base。差异只落在它要改的那一格，
其余插槽、事务、审计、幂等对两个项目**完全一致**。

#### 3.4.6 插件填的是同一个洞（配置与代码同契约）

这是本设计的关键：**声明式表达式与项目代码实现同一个 `SlotHandler` 契约**，骨架不区分。

```jsonc
"compute": ["plugin:special-metering"]
```

```ts
// 项目 B 自己写的插件（server 侧，实现平台定义的接口）
export const specialMetering: SlotHandler = async (ctx) => ({
  patch: { derived: { amount: Number(ctx.input.qty) * 1234.5 } },   // 特殊计量公式
});
```

对骨架来说，下面四者**完全等价**（`SlotStep` 的四种填法，见 §7）：`rule` / `expr` / `plugin` / `call`。

| 写法 | 实现 | 谁能改 |
|---|---|---|
| `{ "rule": "measurement.over-qty" }` | RuleSpec（MBEL 表达式） | 实施 |
| `{ "into": "...", "expr": "..." }` | 内联 MBEL | 实施 |
| `{ "plugin": "special-metering" }` | JS 插件（`.modu/scripts/special-metering.js`，`surface:"server"`） | 开发 |
| `{ "call": "workflow.push" }` | 外部集成（唯一 I/O 通道，凭据在配置里） | 实施 |

**这才是「预留的空」的真正含义**：空的大小由契约固定，填什么由项目决定。
项目写代码也是**往这个空里填**，而不是改骨架。

#### 3.4.7 什么绝对不能做成插槽

| 能力 | 能否配置 | 原因 |
|---|---|---|
| 权限判定 | ❌ | 每个项目一套权限语义 = 无法统一审计 |
| 事务边界 | ❌ | 有的项目要原子、有的不要 → 一致性无法保证 |
| 幂等机制 | ❌（**键**可配、**机制**不可配） | 机制可配等于允许重复写 |
| 审计 | ❌ | 合规要求，不能按项目关掉 |
| 错误码体系 | ❌ | 否则前端无法统一处理 |
| 乐观锁 / `version` | ❌ | 并发安全不是业务选项 |
| validate / enrich / compute / decide / afterCommit | ✅ | 这才是业务语义 |

**一句话**：**把业务语义留空，把工程语义焊死。** 反过来做，平台就退化成脚手架。

#### 3.4.8 一个入口收所有来源

这是插槽设计最大的收益，也是「不同来源数据」问题的正面回答：

| 来源 | 入口 | 走哪套逻辑 |
|---|---|---|
| 用户在界面录一条 | `command.invoke` | `measurement.create` |
| Excel 导入 500 行 | 同一命令，批量循环 | **同一套** |
| 其他系统推 JSON | `POST /api/cmd/measurement.create` | **同一套** |
| 定时任务重算 | 同一命令 | **同一套** |

因为**控制器只有一个**（`POST /api/cmd/<name>`），逻辑只写一份。
传统三层架构里，这个需求通常被做成 4 个 controller、4 份 service 代码，然后开始漂移。

#### 3.4.9 命令语义约定

| 约定 | 说明 |
|---|---|
| 权限 | 命令级权限码先于任何读写校验（与 casbin 对齐；前端校验只是 UX） |
| 事务 | 一条命令 = 一个事务；`events` 写 outbox 在同一事务内，**提交后**才派发 |
| 幂等 | `idempotentBy` 必填；表上有对应唯一约束；重复调用返回首次结果 |
| 并发 | 更新带 `version` 乐观锁，冲突返回可读错误码 |
| 审计 | 每次命令执行落审计（actor / 命令 / 入参摘要 / 规则集版本 / **各插槽耗时**） |
| 返回 | `{ ok, data?, error? }`，页面据 `into` 写状态，不解析异常字符串 |

> **审计要记「各插槽耗时」**：这是插槽化最实用的一处收益——
> 现场排障时能直接回答「是这个项目的哪一格慢/哪一格拒绝的」，而不是「整个接口慢」。

#### 3.4.10 I/O 插槽与多步调用（决策已定，2026-10-29）

> **背景**：MBEL 能做纯计算，但它**不能也不该**访问网络。
> 「调外部接口」这类需求必须另有一条路，否则插件就会退化成裸 `fetch` 的聚集地。

##### 决策一：I/O 由「集成（Integration）」承担，不由表达式承担

外部调用写成独立的、可 diff 的配置，**表达式里永不出现 URL / header / token**：

```jsonc
// .modu/integrations.json
{
  "id": "erp.contract-price",
  "kind": "http",
  "method": "GET",
  "endpoint": "https://erp.example.com/api/contract-items/{itemId}",
  "auth": { "type": "bearer", "tokenRef": "ERP_TOKEN" },   // 只存引用名
  "timeoutMs": 3000,
  "retry": { "times": 2, "backoffMs": 500 },
  "response": { "unitPrice": "$.data.price", "name": "$.data.name" },
  "cache": { "ttlSeconds": 300 },
  "effect": "read"                                          // read | write（决定可用插槽）
}
```

插槽里只说「要什么」：

```jsonc
"enrich": [{ "call": "erp.contract-price", "with": { "itemId": "$input.itemId" }, "into": "item" }]
```

与 [integration.md](integration.md) §3.2 的 `external-api` kind 是同一套思路：
那边解决「把外部系统**当作数据源读**」，这里解决「**在一个写用例里调用**」。

##### 决策二：多步编排 = 插槽的有序列表，**不引入 `chain` 关键字**

**结论：做，但不需要新语法。**

因为插槽本身已经是**有序列表**，且每步的 `into` 会把结果累积成可用绑定，
后面的步骤天然能引用前面的结果——**这就是数据依赖链**：

```jsonc
"enrich": [
  { "call": "erp.contract",  "with": { "no": "$input.contractNo" },        "into": "contract" },
  { "call": "hr.employee",   "with": { "id": "$contract.ownerId" },        "into": "owner" },
  { "call": "hr.department", "with": { "id": "$owner.departmentId" },      "into": "dept" }
]
```

再加 `chain: {...}` 只是给同一个东西起第二个名字，且会诱导人去「设计编排语言」。
**不引入。**

##### 决策三：允许的能力边界（写死，超出即校验失败）

| 能力 | 允许 | 形态 | 说明 |
|---|---|---|---|
| **顺序多步** | ✅ | 列表顺序执行 | 后步可引用前步 `into` 的绑定 |
| **条件跳过** | ✅ | 每步可选 `when`（MBEL） | **只跳过，不分支**：没有 else 路径 |
| **失败策略** | ✅ | 每步 `onError: "abort" \| "continue"` | `continue` 需给 `default` 值 |
| **循环 / forEach** | ❌ | — | 批量走导入命令；否则 N 次调用无法控超时 |
| **并行** | ❌ | — | 顺序是默认也是唯一语义，避免时序不确定 |
| **补偿 / 回滚链** | ❌ | — | 这是分布式事务，铁律 8：交给外部工作流 |
| **分支到不同步骤序列** | ❌ | — | 一旦需要分支，说明这是流程，不是数据流 |

**判定问句**：**「这些步骤是一条数据流水线，还是一个有分支的流程？」**
前者 → 声明式列表；后者 → **插件**（简单）或**外部工作流系统**（复杂，铁律 8）。

##### 决策四：预算把「链」钉死在线性数据流

| 预算 | 上限 | 目的 |
|---|---|---|
| 单命令外部调用步数 | **8** | 超过说明这不该是同步链 |
| 单次调用超时 | 3s（可在集成里调小） | 防止一个慢接口拖死整链 |
| 链总耗时 | **10s** | 超过就超时失败，不无限等 |
| 幂等读缓存 | 由 `cache.ttlSeconds` 控制 | 同一命令内相同参数**只调一次** |

预算不是性能优化，是**治理手段**：它让「声明式链」在结构上不可能长成流程引擎。

##### 决策五：`enrich` 只允许只读调用，写外部必须放 `afterCommit`

| 插槽 | 允许的集成 `effect` | 原因 |
|---|---|---|
| `beforeLoad` / `enrich` | **仅 `read`** | 此时事务还没开始；若外部已写成功、后续事务失败，无法回滚 |
| `afterCommit` | `read` / `write` | 事务已提交，外部写失败靠重试与对账兜底 |

校验器规则：`effect: "write"` 的集成出现在 `enrich` 里 → **直接报错**，
提示「请移到 afterCommit，或用 outbox 事件」。

##### 决策六：每次外部调用必须落快照（否则回放失效）

```
modu_integration_call_log(
  id, command_run_id, integration_id, args jsonb,
  status, duration_ms, response jsonb, at
)
```

两个用途：

1. **回放**：P7 的「历史重放 diff」重算时必须用**当时的响应快照**，不能重新调 ERP
   ——否则同一条规则昨天跑和今天跑结论不同，diff 就没有意义；
2. **对账**：外部系统说"我没收到"，这份日志是唯一证据。

##### 与「插件」的关系

插件仍然是需要编程时的出口，但**它也用同一条受控通道**：

```ts
export const specialPricing: SlotHandler = async (ctx) => {
  // ✅ 唯一的外部访问方式：按 id 调，目标来自白名单
  const price = await ctx.call("erp.contract-price", { itemId: ctx.input.itemId });
  return { patch: { derived: { amount: Number(ctx.input.qty) * Number(price.unitPrice) } } };

  // ❌ ctx.fetch / ctx.uow / ctx.emit 都不存在（类型层面不可达）
};
```

| | 裸 `fetch` | `ctx.call(id, args)` |
|---|---|---|
| 目标 | 任意 URL（可被指向内网） | 仅配置白名单内的 id |
| 凭据 | 可能硬编码进代码 | 引用名解析，值在服务端环境 |
| 审计 | 无 | 每次落 `integration_call_log` |
| 超时 / 重试 | 各写各的 | 骨架强制统一 |
| 回放 | 不可复现 | 用快照复现 |

**一句话**：插槽不提供 I/O 能力，**只表达"要什么"；"怎么拿"由骨架按配置执行**。

##### integration → slot：入向事件直接进插槽（2026-11-25）

反向通路不新增步骤类型，复用 `hooks.json`：

```jsonc
// .modu/hooks.json
{ "id": "leave-approve", "tokenRef": "HOOK_LEAVE_TOKEN",
  "command": "leave.approve", "actor": "u-approver" }
```

认证通过后，信封 `payload` 成为命令 `input`（固定附加 `input.event`），由插槽执行校验/决策/写库；
`into` 落表与 `command` 落命令互斥。命令拒绝按错误码回 403（权限）/404（命令不存在）/422（业务拒绝），成功 → 200 + `runId`。
幂等只认命令的 `idempotentBy`，hook 不叠第二套。这样「slot 拦截入向 integration」是配置行为，
而不是在 hook 里加业务代码。

### 3.5 写入通道（与 AGENTS.md 铁律 2 配套）

| 数据 | 写入目标 | 通道 |
|---|---|---|
| 规则结论 / 告警 / 判断记录 | **项目自有库**（modu 自有，铁律 6 隔离） | 命令 + 事务内写，正常读写 |
| 参数表（阈值 / 映射 / 班次） | **项目自有库**（首选） | 同上；客户在界面维护，带权限与审计，**不发版** |
| 参数表（若客户坚持存在自己库里） | 接入数据源 | 服务端代理 + 白名单 + 审计 + casbin |
| 业务数据修改 | 接入数据源 | 服务端代理 + 白名单 + 审计 + casbin |
| 外部系统 | 外部 API | 服务端调用 + 凭据托管（铁律 8） |

**铁律**：
1. 前端永不直连数据源写入；写动作/命令在不可写数据源上**在发请求之前**失败（现有第 0 层门禁继续有效）。
2. 写请求必须带 `X-Modu-Audit` 上下文（actor / 命令 / 规则集版本），服务端记录 `modu_audit_log`。
3. 服务端落地前，可写集合仍是 `{ mock }`；本文件不改变该事实，只新增**命令契约**。
4. 命令中出现的 `update/create/delete` 三类步骤，等同 `resource.*` 写动作，受同一门禁约束——不得成为绕开门禁的新路径。

### 3.6 参数：结构 vs 参数（最高频的实施诉求）

这条区分决定「客户改阈值要不要发版」：

| 维度 | 结构（Structure） | 参数（Parameter） |
|---|---|---|
| 内容 | 有哪些规则、状态机长什么样、命令有哪些步骤 | 阈值、映射表、白名单、班次、组织编码 |
| 存放 | **配置**（项目目录 `.modu/`，进 git，可 diff） | **业务表**（项目自有库 `modu_param`） |
| 谁改 | 实施 / 开发（配置台） | 客户管理员（业务界面） |
| 生效 | 发版 / 发布配置 | 即时 |
| 审计 | git history | `modu_audit_log` |

参数表最小形状：

```sql
modu_param(
  id, app_id, scope,        -- scope: global / org:<id> / site:<id>
  key, value jsonb,
  version, updated_at, updated_by
)
```

解析顺序：`site → org → global`，后者兜底。

**规则里只允许引用 `params.<key>`，禁止内联阈值数字。**

这条用校验器强制，实现方式随表达式改为 MBEL 字符串而变——**不能再用正则扫 JSON 结构**：

- 拿 `dump_ast("row.cod > 100")` → `bin(>,member(id:row.cod),int:100)`，
  在**比较节点的右侧出现字面量数字**即告警；
- 好处是比原方案更准：正则会把 `ph < 6 || ph > 9` 里的边界值也误报，
  而 AST 扫描可以按「是否为项目可配阈值」白名单豁免**结构性常量**（如 pH 的物理边界 0–14、百分比 100）。
- **必须豁免的口径要写死**：什么是「阈值」（可配、按项目变），什么是「物理常量/结构常量」（不该进参数表）。
  这条不划清，校验器会退化成噪音源，实施人员会学会关掉它。

---

## 4. 覆盖与合并：四层来源 + 四个算子

```
platform base → vertical（行业模板，如「污水处理」）→ project（项目）→ params（阈值，落表）
```

来源层只解决「谁的定义优先」，合并语义必须显式，**不能只靠深合并**（数组怎么合？字段怎么删？）：

| 算子 | 语义 | 典型用途 |
|---|---|---|
| `merge` | 按 id 合并，逐字段覆盖（默认） | 改一条规则的阈值引用 / 改状态机某个 transition 的权限 |
| `replace` | 整条替换，base 其余字段不保留 | 项目要完全另一套判断逻辑 |
| `extend` | 在 base 前后插钩子（`before` / `after`） | 通用结论之上再叠一条项目特有校验 |
| `disable` | 显式关闭某条 base 规则 | **必需**：否则「客户不要这条」只能靠改名绕过 |

治理两条：

1. **`sealed` 标记**：base 里声明哪些字段项目不可覆盖（权限码、审计字段、状态机 `initial`、命令 `idempotentBy`）。否则项目改坏升级路径，平台版本一升就炸。
2. **失配检测**：base 升级后跑一遍「哪些 override 指向了已不存在的 id / 已改语义的字段」，出报告。思路与 `grow/drift.ts` 的 schema 漂移一致，对象从 schema 换成规则。

存储（沿用键约定 `oct-modu:<appId>:<name>:v1`）：

| 键 | 内容 |
|---|---|
| `oct-modu:<appId>:rules:v1` | RuleSpec 集合（含 override 层） |
| `oct-modu:<appId>:machines:v1` | StateMachineSpec 集合 |
| `oct-modu:<appId>:commands:v1` | CommandSpec 集合 |
| 项目模式 | 落到 `.modu/rules.json` / `machines.json` / `commands.json`（与 `system.json` 同级，进 git） |

> 实现时需同步 `config/keys.ts` 的 `ConfigName` 与 `isConfigKey` 正则——漏改会导致新配置**写了但读不到**。

---

## 5. PG 侧纪律

| 事项 | 结论 | 理由 |
|---|---|---|
| 业务逻辑进触发器/存储过程 | **默认不放**，只用于完整性兜底与性能关键路径 | 不可 diff、不可单测、换库即废；与铁律 7「权限判定必须与数据源无关」同源 |
| 视图 / 物化视图 | 仅 ②b 用，且**以命名查询抽象出现**（§3.1）；不直接暴露手写 SQL | 声明式、可版本化；换 REST 数据源时有等价物 |
| 业务逻辑进 MBEL 表达式写 SQL 片段 | **禁止**。表达式只能引用 `env` 里的字段 | 一旦能拼 SQL，沙箱与数据源无关性同时失效 |
| 复杂写入 | 命令 + **单事务** + outbox | 副作用不散落，异步可重试 |
| 幂等 | 业务表带 `idempotency_key` 唯一约束 | 重试 / 重复点击是常态 |
| 并发 | `version` 列乐观锁 | 比悲观锁省事，冲突可提示 |
| 审计 | 每次写落审计，含 `rule_set_version` | 事后能回答「当时按哪版规则判的」 |
| 多项目隔离 | 共享库 + `project_id`（推荐），或每项目独立 schema | 运维成本 vs 隔离强度，默认前者 |
| 外部调用留痕 | 每次调用落 `integration_call_log`（参/耗时/响应快照） | 回放确定性与事后对账的唯一证据（§3.4.10 决策六） |
| 字段类型 | 金额/阈值用 `numeric`，不用 `float` | 比较结论不能因浮点误差漂移 |

**一条硬原则**：同一条规则只有一个**权威执行位置**（服务端）。前端可以用同一求值器做高亮预览，但落库/参与流转的结论必须服务端算。两处各写一遍是漂移的起点。

---

## 6. 执行链路

```
① 读
   页面 mount → resource.list（视图）→ 状态
             → watch（参数就绪）→ 规则求值 → 结论写状态 → 组件渲染标签/颜色

② 写（**所有来源共用一条链路**：界面 / 导入 / 外部 API / 定时）
   入口 → command.invoke{name,input} 或 POST /api/cmd/<name>
        → [服务端|固定] 权限 → 幂等检查
        → [插槽|事务外] beforeLoad → enrich（集成仅 effect=read）→ compute（纯计算，无 I/O）
        → [固定] 事务开始
        → [插槽|事务内] validate → decide（事务内零网络）
        → [固定] persist（声明式步骤）
        → [固定] 提交 + 审计（含各插槽耗时）+ outbox
        → [插槽|事务外] afterCommit
        → 失效相关查询 → 页面刷新

③ 流转
   组件渲染 available(from, ctx) → 只显示可用事件
            → 触发 command.invoke{name: "transition.<machine>.<event>"}
            → 走 ② 的同一条管道；状态机校验插在 validate 之后、persist 之前
            → 更新 stateField → 审计
```

---

## 7. 契约形状（先定类型，服务端后搬）

> **类型上的关键约定**：`MbelExpr` 是**独立的具名类型**，而不是 `string` 的别名。
> 目的是让「这里需要一段表达式」在类型层面与「这里需要任意字符串」可区分——
> 否则拼 SQL、拼路径、拼消息都能塞进来，§3.2 的沙箱边界形同虚设。

```ts
// packages/core/src/logic/types.ts（✅ 已建，与下文一致；SlotStep 另含 §3.4.4 的 from/by 受控读步骤）
/** MBEL 表达式源文本。不得用 `string` 别名替代（见上） */
export type MbelExpr = string & { readonly __mbel: unique symbol };

/** 页面层的值表达式（管道）：见 §3.2.0 */
export type PageValue =
  | { $state: string; env?: Record<string, unknown> }   // 既有管道
  | { $expr: MbelExpr; env: Record<string, PageValue> }  // 新增：计算，env 必填
  | unknown;

/** 命令层的步骤引用：`$绑定名.路径` 字符串，与页面层语法互斥（§3.4） */
export type StepRef = string & { readonly __stepRef: unique symbol };

/**
 * 可用的引用根（`STEP_REF_ROOTS`）：input / entity / params / derived / decision / actor / org / today。
 *
 * `today` 是执行器盖章的本地日期串（`YYYY-MM-DD`）；`actor` 与 `org` 是另外两个盖章根：actor = 认证后的操作者 userId（`$actor` 裸用即 id），
 * org = 其主组织 id（宿主从 IAM 的 `users[].orgId` 读，请求体里自报的一律不采信）。
 * 取不到 → 解析为 undefined → 写步骤 `STEP_REF_DANGLING`（失败闭合，绝不写假组织）。
 * 存在的理由：没有这两个根时，`owner_id` / `org_id` 只能由人显式携带，「属主」就变成用户自报字段，
 * `self` 档数据范围因此建立在可伪造的输入上。
 */

export interface RuleSpec   { id: string; kind: "judge" | "compute"; resource?: string;
                              inputs?: string[];                       // → MBEL env 顶层键
                              rules?: Array<{ when: MbelExpr; then: unknown }>;
                              expr?: MbelExpr; default?: unknown; sealed?: string[] }
export interface StateMachineSpec { id: string; resource: string; stateField: string;
                              states: string[]; initial: string;
                              transitions: Array<{ from: string[]; event: string; to: string;
                                                  guard?: MbelExpr; permission?: string;
                                                  effect?: string }> }
export interface CommandSpec {
  id: string;
  permission?: string;
  idempotentBy: string[];
  /** 业务语义：可被项目 override */
  slots: CommandSlots;
  /** 声明式写库：固定段执行；事务语义不可覆盖 */
  persist: PersistStep[];
  /** 声明式发事件：固定段，与 persist 同一事务落 outbox（§3.4.4；纯配置项目的事件出口） */
  emit?: EmitSpec[];
}

/** 事件发布声明（§3.4.4）：名字被 IntegrationSpec.events 订阅，投递见 server-runtime.md §6 */
export interface EmitSpec {
  name: string;                                   // 事件名（小写点分，如 measurement.created）
  payload?: Record<string, StepRef>;              // 值同 persist 的 $引用；解析不到即报错
  when?: MbelExpr;                                // 只跳过，不分支
}

/** 六个命名插槽（§3.4.2）。值为**有序列表**，后步可引用前步 into 的绑定（§3.4.10 决策二） */
export interface CommandSlots {
  beforeLoad?:  SlotStep[];
  enrich?:      SlotStep[];
  compute?:     SlotStep[];
  validate?:    SlotStep[];
  decide?:      SlotStep[];
  afterCommit?: SlotStep[];
}

/** 一个插槽步骤的四种填法 —— 对骨架等价（§3.4.6） */
export type SlotStep =
  /** 引用具名规则（RuleSpec / MBEL） */
  | { rule: string; with?: Record<string, StepRef>; into?: string; when?: MbelExpr }
  /** 内联表达式（纯计算） */
  | { expr: MbelExpr; into: string; when?: MbelExpr }
  /** 项目代码插件（受控 ctx，无裸 I/O） */
  | { plugin: string; with?: Record<string, StepRef>; into?: string; when?: MbelExpr }
  /** 外部集成调用（唯一的 I/O 通道） */
  | { call: string; with?: Record<string, StepRef>; into: string;
      when?: MbelExpr;                             // 只跳过，不分支
      onError?: "abort" | "continue";              // continue 需给 default
      default?: unknown };

/** 集成定义（§3.4.10 决策一）：端点/凭据/超时/重试全在配置，表达式里不出现 */
export interface IntegrationSpec {
  id: string;
  kind: "http";
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  endpoint: string;                                // 允许 {var} 占位
  auth?: { type: "none" | "bearer" | "apiKey" | "hmac";
           tokenRef?: string;                      // **只存引用名**
           headerName?: string };
  timeoutMs?: number;                              // 默认 3000，上限 3000
  retry?: { times: number; backoffMs: number };
  response?: Record<string, string>;               // JSONPath 映射
  cache?: { ttlSeconds: number };                  // 同一命令内同参只调一次
  /** read 可用于 beforeLoad/enrich/afterCommit；write 仅可用于 afterCommit */
  effect: "read" | "write";
  /** 订阅的 outbox 事件名（server-runtime.md §6；只允许 effect:"write"——投递是外部写） */
  events?: string[];
}

/** 每次外部调用的快照（§3.4.10 决策六）：回放与对账的唯一证据 */
export interface IntegrationCallLog {
  id: string;
  commandRunId: string;
  integrationId: string;
  args: Record<string, unknown>;
  status: "ok" | "timeout" | "http_error" | "error";
  durationMs: number;
  response: unknown;
  at: string;
}

export type SlotHandler = (ctx: SlotHandlerCtx) => Promise<SlotResult> | SlotResult;
export type SlotResult = { patch?: Partial<PipelineCtx>; errors?: BizError[] } | void;

/** 插件拿到的上下文：只读数据 + 一个受控调用口；无 uow / fetch / emit */
export interface SlotHandlerCtx {
  readonly input: unknown;
  readonly entity?: Record<string, unknown>;
  readonly params: ParamBag;
  readonly derived: Record<string, unknown>;
  readonly decision?: Decision;
  /**
   * 受控外部调用。约束（运行期断言，违反即抛错）：
   *  - 集成 id 必须在白名单内；
   *  - **事务内调用**一律拒绝（§3.4.1 边界规则 1）；
   *  - beforeLoad/enrich 只允许 effect=read。
   */
  call(integrationId: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface PipelineCtx {
  input: unknown;
  entity?: Record<string, unknown>;
  params: ParamBag;
  derived: Record<string, unknown>;
  decision?: Decision;
  patches: Array<{ resource: string; id?: string; values: Record<string, unknown> }>;
  events: DomainEvent[];
  /** 本命令已发生的 I/O 调用（按序），落 integration_call_log */
  calls: IntegrationCallLog[];
}

export type PersistStep =
  | { kind: "insert"; resource: string; values: Record<string, StepRef>; into?: string }
  /** 定位二选一：id（主键）或 where（业务键等值条件）；where 命中 0 行 = STEP_UPDATE_NO_MATCH */
  | { kind: "update"; resource: string; id?: StepRef; where?: Record<string, StepRef>;
      values: Record<string, StepRef>; ifVersion?: StepRef }
  | { kind: "delete"; resource: string; id: StepRef };

export interface LogicBundle { rules: RuleSpec[]; machines: StateMachineSpec[];
                              commands: CommandSpec[]; integrations: IntegrationSpec[] }
```

配套函数（可在 Node 里测，不依赖 React）：

| 函数 | 异步？ | 职责 |
|---|---|---|
| `loadKernel()` | ✅ | wasm 加载 + sha256 校验 + 能力检测 + 进程内单例（§3.2.2） |
| `evalExpr(src, env)` | ✅ | 求值。固定传 `engine="walk"`；错误形状映射为结构化结果（§3.2.2 第 1 条） |
| `checkExpr(src, envShape)` | ✅ | 定义期静态检查（`eval_checked`），保存规则时调用 |
| `collectRefs(src)` | ❌ 同步* | `dump_ast` → 提取 `member(id:…)` 作为引用集 |
| `resolveLogic(base, overrides, ops)` | ❌ | 四层来源 + 四算子合并，产出 `LogicBundle` |
| `availableTransitions(machine, from, ctx)` | ✅ | 页面按钮显隐的数据源（内部要跑 guard 求值） |
| `validateLogic(bundle)` | ✅ | 悬空引用 / sealed 违规 / 不可达状态 / 缺幂等键 / 内联阈值 |
| `diffLogic(prev, next)` | ❌ | 供「校验 → diff → 应用」闸门（铁律 4）使用 |

> **\* `collectRefs` 名义同步，实际依赖 wasm 已加载**。约定：调用方须先 `await loadKernel()`；
> 未加载时抛明确错误，不得返回空集合（空集合会被校验器当成「没有引用」而放行）。
>
> **异步化是本次选型带来的最大改动面**：求值原本挂在 `expr.ts` 的同步纯函数上，
> 现在 wasm **加载是异步**（求值本身同步），因此除 `resolveLogic`/`diffLogic` 外全部转 async。
> 受影响最广的是渲染路径——`when` / `visible` / `props` 目前都在 render 内**同步**求值
> （已核对：`spec/renderer.tsx:139-140,157` 直接调 `resolveValue`/`resolveProps`）。
>
> **对策（沿用 PGlite 的既有做法，不另发明）**：
> 内核**按需懒加载 + 进程内 promise 单例**，与 `system/db.ts:80` 的注释同一口径
> （“静态 import 会让首屏也要加载它”），以及 `db.ts:51` 的
> “不加缓存会开出两个实例”——**必须缓存 promise，不能每次 `new Instance`**。
> 含 `$expr` 的元素在**未就绪时走 loading 态**（复用现有 `loadingInto` 声明式机制），
> 就绪后再求值。**不得**为省事在 `bootstrapConfig()` 里无条件预载——
> 那会把 237 KB 压进所有页面的首屏，而绝大多数页面根本不含表达式。

---

## 8. 与既有铁律的冲突检查

| 铁律 | 本设计如何满足 |
|---|---|
| 1 配置只存自有存储 | RuleSpec/MachineSpec/CommandSpec 全部是 modu 配置；参数表在项目自有库；都不进接入数据源 |
| 2 接入数据源只读 / 写入受控 | 命令中的写步骤与 `resource.*` 写动作走同一门禁；前端零直写；服务端落地后升级为白名单 + 审计 |
| 4 生成物可校验 | 三类 spec 均进 `validateLogic` + `verify:logic`；走「校验 → diff → 应用」 |
| 5 业务逻辑与内核分离、按项目覆盖 | 内核只认扩展点与契约；业务靠注册进入；base + override 四算子 |
| 6 骨架独立 | 规则/参数/审计均落项目自有库，不与平台 IAM 混表 |
| 7 权限单一路线 | 命令级 + 资源级权限走 casbin；数据范围仍由 `data_scope` 下推，视图不例外 |
| 8 外部系统只集成 | 外部调用在命令内以事件/步骤表达，平台不重造工作流引擎；复杂流转仍可整体交给外部 workflow |
| 9 数据源可扩展 | 规则求值与数据源**完全无关**（wasm 只吃 JSON env，对 PG/REST/Mock 一视同仁）；②b 的大数据量聚合走「命名查询」抽象，PG 实现为视图、REST 实现为聚合接口，对 spec 同形 |
| 10 §6 一页一目录 | 规则/状态机编辑器各自独立目录，不塞进现有 800 行页面 |
| — 新增张力 | **引入 wasm 与浏览器版本下限**（原设计无此依赖）。风险与缓解见 §12；`check:boundaries` 的 SDK 白名单需为 `mbel.wasm` 增一条 seam 规则（对齐 PGlite 只允许出现在 `system/db.ts` 的既有做法） |

---

## 8.5 端归属与落位判定

> 前提澄清（2026-11-01 更新）：**studio 已于 2026-11-01 删除（headless 收敛）**，运行时架构单元是两个壳：
> **server**（唯一权威执行）+ **workbench**（业务台呈现）。逻辑的**生产**不再由 studio UI 承担，而是
> **项目目录里的配置**（`.modu/*.json`，经人工编辑或 MCP 写入，人工过目后落盘）。
> `packages/core`（`@modu/core`）**不是端**，它是 server 与 workbench 共同依赖的
> **共享源码库**：没有 `index.html`、没有 `vite.config.ts`，**不能构建、不能部署、不能独立运行**，
> 其代码最终运行在某一端里（例如 `spec/runtime.ts` 实际执行在浏览器；`logic/`、`mbel/` 纯模块子集被 server 复用）。
> 本文档提到「core」一律指这个共享库，不指端。

### 8.5.1 四列归属

| | **项目配置（`.modu/*.json` + MCP）** | **server** | **workbench** | **core（共享库）** |
|---|---|---|---|---|
| **定位** | 逻辑的**生产面**（人写配置 / agent 提案，人工过目） | 逻辑的**唯一权威执行端** | 结果的**呈现端** | 端之间的**契约与纯函数** |
| **承载** | 规则/状态机/命令/集成配置、override 配置、`校验 → diff → 应用`（`modu check` / `validate_spec` → 人工过目后落盘；`spec_apply` 需 `--allow-apply`） | 命令执行器、UoW/事务、outbox、审计、幂等、`data_scope` 下推、casbin 判定 | 渲染 PageSpec 产物、`availableTransitions()` 决定按钮显隐 | RuleSpec / MachineSpec / CommandSpec 类型、`evaluateRule`、`resolveLogic`、`validateLogic`、`diffLogic` |
| **不承载** | 生产路径上的任何业务判断 | 任何 UI / 页面渲染 | **任何业务逻辑的权威计算** | 不持数据、不做鉴权、不做事务、**不 import React / antd / DOM** |

### 8.5.2 判定问句（按序问，取第一个「是」）

```
1. 这段逻辑需要被两个以上入口调用吗（列表页 / 详情页 / 批量操作 / 外部 API）？
      是 → server（命令 / 规则求值）
2. 它决定了「能不能写库、写什么」吗？
      是 → server（唯一权威；前端算的只能当预览）
3. 它只影响「看到什么、按钮显不显示」吗？
      是 → core 的纯函数 + workbench 调用（如 availableTransitions）
4. 它是人对配置的操作吗？
      是 → 项目配置文件（.modu/*.json）或 MCP 写入（人工过目）
```

### 8.5.3 三条硬约束

1. **workbench 不执行权威业务逻辑。**
   它的产物里只能出现 `availableTransitions` / `evaluateRule` 这类**纯函数预览**，
   不得出现 `CommandHandler` 调用、不得出现事务、不得直接拼多个写动作。
   → 用 `verify:surfaces` 断言守：workbench 产物不含 `CommandHandler` / 命令执行器特征串。

2. **同一条规则只有一个权威执行位置。**
   前端可以用**同一份纯函数**做高亮预览，但落库/参与流转的结论必须 server 算（§5）。
   这正是「core 只放纯函数」的理由：纯函数可以被两端复用而不产生两份语义。

3. **core 的「可被 server 复用」子集必须有门禁**（详见 8.5.4）。

### 8.5.4 core 与 server 的依赖纪律（不抽独立包，但要用门禁代替物理边界）

**决策：不新增独立包**，`modu-server` 直接 import `@modu/core` 的**纯模块子集**；
边界靠 `check-boundaries.mjs` 的白名单守住，而不是靠拆包。

**实测基线（2026-10-29，Node 24 + `require.cache` 探针）**：

| 分类 | 模块 | 说明 |
|---|---|---|
| ✅ **纯净** | `spec/expr.ts`·`spec/types.ts`·`spec/signals.ts`·`spec/catalog.ts`·`spec/presets.ts`·`iam/model.ts`·`system/spec.ts`·`system/types.ts`·`config/keys.ts` | 零第三方依赖（`catalog.ts` 的 react 是 `import type`，被类型擦除） |
| ⚠️ **拖 react** | `spec/runtime.ts` | 仅因 `import { keys } from "@refinedev/core"` 是**值导入**；`keys()` 只是拼 queryKey 的纯函数 |
| ❌ **需 DOM** | `config/configSource.ts`·`permission/store.ts`·`spec/store.ts`·`apps/store.ts` | 引用 `window` / `indexedDB`，server 的 tsconfig 是 `lib: ["ES2023"]` 无 DOM |
| ❌ **是不可加载的 `.tsx`** | `spec/renderer.tsx`·`spec/materials/**`·`app/App.tsx`·`pages/**` | Node 直接 import 报 `Unknown file extension ".tsx"` |

**要补的三件事（✅ 均已落地，2026-11-01 复核）**：

1. **显式声明依赖**：✅ `modu-server/package.json` 已声明 `"@modu/core": "*"`。
2. **新增边界规则 R6**：✅ `check-boundaries.mjs` 已扫 `modu-server`（输出 R6a / R6b 两段，截至 2026-11-01 均为 **0 处**）：
   - R6a：`modu-server` 只允许 import `CORE_SERVER_SAFE` 白名单（上表「纯净」行）内的 `@modu/core/*`；
   - R6b：白名单内每个模块必须**零第三方依赖**（脚本用 `require.cache` 探针自动验证，不用人工维护）。
3. **拆掉 `runtime.ts` 的值导入**：✅ 已改为 `import type` + 本地等价实现（见 `packages/core/src/spec/runtime.ts` 头部注释）。

**为什么不用「抽独立包」**（方案对比已评估）：

| 维度 | 不抽包 + 门禁（**采纳**） | 抽 `@modu/logic` 独立包 |
|---|---|---|
| 新增产物 | 0 | 1 个包 + tsconfig + exports map + 版本策略 |
| 边界保证 | 脚本白名单（**软边界**，但有 CI 拦截） | 物理边界（**硬边界**） |
| 求值语义份数 | 1（两端 import 同一份） | 1 |
| 迁移成本 | 0（workspaces 已通） | 需搬迁模块 + 修所有 import 路径 |
| 选它的理由 | server 仅 12 行、无历史包袱，先复用；不合适再抽 | 若将来 server 需要独立发布/独立版本，再升级 |

> **升级触发条件**：出现以下任一情况时改抽独立包 —— ① server 需要独立于前端发版；② 白名单膨胀到难以维护（>15 个模块）；③ 出现第二个非前端消费方（如 CLI、hub、MCP 服务）。

### 8.5.5 与「不依赖数据库」的关系

端归属解决的是「**逻辑代码放哪**」，PG 纪律（§5）解决的是「**逻辑不要写进 DB**」。两者独立：

| 逻辑档位（§2） | 代码落位 | 依赖 DB？ |
|---|---|---|
| ① 规则 | core 的 MBEL 内核（`mbel/`），项目配置/MCP 写入、server 权威执行 | ❌ wasm + JSON env |
| ②a 有界聚合 | **同上**，MBEL 聚合函数（`count`/`sum`/`filter`） | ❌ |
| ②b 无界聚合 | **命名只读查询**（PG 上是视图，REST 上是聚合接口） | ⚠️ 仅此档 |
| ③ 状态机 | core 纯数据 + `availableTransitions`，server 校验 | ❌ |
| ④ 命令 | server 执行器（UoW + outbox），事务在**应用层** | ❌ |
| ⑤ 代码插件 | server 侧 `CommandHandler` 注册 | ❌ |

**结论**：六档里只有 **②b** 触及数据库，且它是**可替换的命名查询抽象**（§3.1）——
换成 REST 聚合接口，对 PageSpec 与端归属都零影响。
**「不依赖数据库解决逻辑定制化」这条要求成立**：绝大多数定制逻辑活在 wasm 表达式与命令层里。

---

## 9. 分阶段

| 阶段 | 内容 | 依赖 | 状态 |
|---|---|---|---|
| **P0** | **依赖纪律**（§8.5.4）：`modu-server` 显式声明 `@modu/core`；`check-boundaries.mjs` 加 R6a/R6b；拆掉 `runtime.ts` 的值导入 | 无 | ✅ 2026-10-29 |
| **P1** | **修正确定性缺陷**：未知 `$` 键报错（§3.2.0 现状恒为真）+ `verify` 断言 1 | 无（与 P0 并行；**独立价值，不依赖 MBEL**） | ✅ 2026-10-29 |
| **P2** | **MBEL 内核接入**：vendor wasm + sha256 + 能力检测 + `mbel/kernel.ts`/`bridge.ts`/`refs.ts`；**懒加载 + promise 单例**（§7、§8 的第 8 条）；`$expr` 管道衔接（§3.2.2、§7） | P0 | ✅ 2026-10-29 |
| **P3** | `logic/types.ts`（`MbelExpr`/`StepRef` 具名类型）+ `resolveLogic`（四算子）+ `validateLogic` + `verify:logic` | P2 | ✅ 2026-10-29 |
| **P4** | **插槽管道**：`PipelineCtx` / `SlotHandler` 契约 + 六插槽执行器（先 mock 内存 UoW）+ `command.invoke` 动作 + `plugin:<name>` 注册表与沙箱断言 + **集成注册表 / `ctx.call` / 调用快照 / 预算**（§3.4.10）+ 把「sequence 拼多个写动作」标为校验告警 | P3 | ✅ 2026-10-29 |
| **P5** | 状态机 spec + `availableTransitions` + 编辑器 | P3 | ✅ spec 与求值（编辑器归 P7） |
| **P6** | 服务端：命令执行器 / UoW / outbox / 审计 / 幂等；`modu-server` 从骨架变实现 | P4、P0 | ✅ 2026-10-29（fastify + PGlite 事务；casbin 接 IAM 后替换占位权限钩子） |
| **P7** | ~~studio 规则编辑 UI~~（studio 已于 2026-11-01 删除，UI 部分作废）：定义期检查改由 `validate_spec` / `modu check` 承担；参数表维护页已由 workbench `#/params` 承担；dry-run 沙箱 / 历史重放 diff 未做 | P3、P6 | 📋 未做（UI 作废） |

> **P1 必须单独存在**：它修的是**现在就存在的正确性 bug**（算子名拼错 → 条件恒真）。
> 把它并进 MBEL 迁移，等于让一个已存在的事故继续存在到 MBEL 落地那天。
>
> **P2 是本次选型新增的一期**，也是风险最集中的一期——wasm 资产落位、Vite 预打包、
> 浏览器下限、启动预加载四件事都在这里，逐条见 §12。
>
> **务实建议**：P1–P5 不等服务端。契约、wasm 内核与求值都能在浏览器/Node 双环境跑通并由
> `verify:logic` 守护；服务端落地时只把**执行器**搬到 server，spec 与表达式一个字节都不用改。

---

## 10. 明确不做（本轮）

| 不做 | 原因 |
|---|---|
| 任意 JS / 用户上传脚本 | 可治理性崩塌；表达式白名单 + 代码插件两条路已够 |
| 可视化流程编排（BPMN 全量） | 铁律 8：工作流是外部系统，平台只集成；本文件只做「单资源状态机」 |
| **多步编排里的循环 / 并行 / 补偿 / 分支** | §3.4.10 决策三：一旦需要这些，它就不是数据流而是流程——交给插件或外部工作流 |
| **在表达式里拼 URL / header / 凭据** | I/O 只能经集成 id（§3.4.10 决策一）；否则审计、凭据隔离、回放全部失效 |
| **事务内调用外部接口** | §3.4.1 边界规则 1；长事务 + 不可回滚副作用 |
| 业务逻辑进数据库触发器 | §5 已列理由；只保留完整性兜底 |
| 规则热更新的运行时替换（不重启生效） | 先做版本指针 + 灰度开关，够用再谈热更 |
| 前端与后端各自实现一遍规则 | 违反「单一权威执行位置」 |

---

## 11. 待拍板（写代码前需确认）

1. **命令层是否作为一等公民**（新增 `command.invoke`，并把多写动作 `sequence` 降级为反模式）——建议：是。
2. **跨行判定首选视图 + 命名查询**，规则引擎只做纯函数——建议：是。
3. **⑤ 类代码插件现在就做，还是留到第一个真实项目**——建议：接口现在定死（`CommandHandler` / `CommandCtx`），实现留到有需求时；否则将来一定被绕过。

### 已决（2026-10-29）

- **`core` 不是端**，运行时两壳不变（**server / workbench**；studio 已于 2026-11-01 删除）。
  `@modu/core` 是共享源码库，不可构建、不可部署；其纯模块子集被 server 复用。
- **不抽独立包**（否决 `@modu/logic`），改为「不抽包 + 门禁」：白名单 + 依赖零容忍，见 §8.5.4。
  升级触发条件已写明（server 需独立发版 / 白名单 >15 模块 / 出现第二消费方）。
- **表达式内核全量采用 MBEL（wasm），不自研 JSON 算子，不做 JS 降级**——见 §3.2。
- **浏览器下限写进部署要求**，不做兼容降级——见 §12.1。

---

## 12. 运行时要求与 wasm 落位

> 本节是 P2 的实施清单。四条里**第一条本仓库已经踩过同名坑**，务必对照 AGENTS.md 的教训读。

### 12.1 部署要求（新增，需写进 README 与交付文档）

MBEL 依赖 **JS String Builtins** 提案（`builtins: ["js-string"]`），这是硬门槛，不可绕过：

| 环境 | 要求 | 状态 |
|---|---|---|
| Chrome / Edge | **130+** | ✅ 已写入 [deploy.md](../deploy.md) §2.1 |
| Firefox | **134+** | ✅ 同上 |
| Safari | **18.4+** | ✅ 同上 |
| Node | 24（实测支持 `builtins` 选项） | ✅ 已实测 |
| Deno | 2.9.6+ | ✅ 上游 spike 已实测 |

**决策**：已确认接受该下限，**不做 JS 降级**。
启动时能力检测失败 → 抛可读错误并提示版本要求，界面显示明确故障态。
**理由**：静默降级就是 §3.2.0 那个「条件恒为真」事故的翻版——
一条算子在某台机器上有效、在另一台上恒真，是实施现场最难查的问题。

### 12.2 ⚠️ Vite 预打包会把 wasm 资产路径搞坏（本仓库踩过同名坑）

AGENTS.md 记录过 PGlite 的同类事故：esbuild 预打包搬移入口后，
`new URL('./pglite.wasm', import.meta.url)` 拼成 `.vite/deps/…`，
**该目录里没有资产**，请求被 SPA 回退成 `index.html`，
症状是「构建绿、单测绿、dev 打不开」——`tsc` / build / verify 全不报错。

**MBEL 的 wasm 必然复现同一问题**，因此两端 `vite.config.ts` 需要：

1. **不要用 `new URL('./mbel.wasm', import.meta.url)` 定位**（那是 PGlite 踩坑的方式）。
   改用 **`?url` 显式资产导入**，让 Vite 把资产纳入构建图并返回正确 URL：

   ```ts
   // 唯一允许的资产引用方式（加断言：出现 `new URL(.*\.wasm` 即失败）
   import mbelWasmUrl from "./vendor/mbel-0.5.0.wasm?url";
   ```

2. **`optimizeDeps.exclude`**：确认 wasm 相关模块不被预打包（对齐现有
   `exclude: ["@electric-sql/pglite"]` 的写法）。MBEL 是自建 vendor 文件、不是 npm 包，
   风险主要来自 `.wasm` 被当成未知扩展名处理。
3. **assetsInclude**：Vite 默认不处理 `.wasm`（除非用插件）。需显式配置。
4. **MIME**：dev server 与 hub 静态服务必须对 `.wasm` 返回 `application/wasm`，
   否则报 `Incorrect response MIME type. Expected 'application/wasm'`
   （AGENTS.md 已记录过这个具体错误串）。`scripts/modu-hub.mjs` 的 serve 白名单需同步支持 `.wasm`。

> **验收方式**（对齐本仓库「dev 与 preview 表现不一致要优先查预打包」的教训）：
> `verify:logic` 必须**分别在 dev 与 preview 两种模式下加载内核成功**，
> 且断言 dev 下 `mbel-*.wasm` 请求的响应 `Content-Type` 是 `application/wasm`、体积 ≥ 200 KB
> （防止被 SPA 回退成 566 字节的 index.html——这正是 PGlite 事故的特征签名）。

### 12.3 vendor 与边界

| 项 | 约定 |
|---|---|
| 存放 | `packages/core/src/mbel/vendor/mbel-<version>.wasm`，**进 git** |
| 校验 | 加载前 sha256，不匹配即失败。可信基线见 §3.2.2 第 2 条 |
| 不用 CDN | 铁律要求可审计、可离线交付（实施现场常在客户内网） |
| 边界规则 | `check-boundaries.mjs` 的 `SDK_ALLOW` 增一条：**`.wasm` 资产只允许出现在 `src/mbel/vendor/`**（对齐 PGlite 只允许 `src/system/db.ts` 的既有做法） |
| 新增检查 | 全仓库禁止 `new URL(.*\.wasm` 形式的资产定位（§12.2 第 1 条） |
| 版本升级 | 换版本 = 换文件名 + 改哈希 + 跑一遍 `verify:logic` 全量表达式回归 |

**上游依赖的现状（已实测，2026-10-29）**：

`modu-server/package.json` 声明的 `@workflow/expression-mbel: file:../../workflow/workflow-server/packages/expression-mbel`
**是真实存在且可用的包**，不是占位。实测（`npm ls` 解析正常、`require` 与 `import` 均可）：

| 项 | 事实 |
|---|---|
| 位置 | `/Users/dexter/workspace/workflow/workflow-server/packages/expression-mbel` |
| 形态 | `private` + **CommonJS**（`main: dist/index.js`，`dist/` 已构建） |
| wasm | `wasm/mbel.wasm`，**570,353 B**，MBEL **v0.3.7**，commit `0cf0b904` |
| sha256 | `78e589864d8191374d20141540ade162ebb31976ecfb3f7d606b47b6b79564c6`（已核对） |
| API | `MbelExpressionEngine`：`evaluate()` / `validate()` / `close()`，带 `timeoutMs`、错误码、类型推断 |
| **可复用面** | ✅ **仅 server**。它 `import { Worker } from "node:worker_threads"`、`node:fs`、`node:path`，CJS 且跑 worker 线程——**浏览器无法加载** |

**结论：两端复用，但适配层不同（同一份 wasm，两个宿主）**：

| 端 | 怎么做 | 状态 |
|---|---|---|
| **server** | **直接复用 `@workflow/expression-mbel`**，不重写。已实测：`evaluate` 返回 `{ value, type, errors, elapsedMicros }`；`validate` 能推断出 `boolean`；worker 复用（首次 ~25ms，后续 ~100µs） | ✅ 现成可用 |
| **workbench**（原 studio / workbench；studio 已于 2026-11-01 删除） | 自建 `packages/core/src/mbel/`（✅ 已建，见 §3.2.3）：`fetch(wasmUrl)` + `WebAssembly.compile(bytes, {builtins:["js-string"], importedStringConstants:"_"})`，参考 `oflows/src/expression/mbel.ts` 的 Deno 版 loader 改写（把 `Deno.readFile` 换成 `fetch`） | ✅ 已建 |

> **这条「同一 wasm、两个宿主」是必须写死的纪律**：两端的 wasm **必须是同一个版本、同一份文件、同一个 sha256**。
> 否则同一条规则在预览端通过、在 server 落库时给出不同结论——这正是 §5「单一权威执行位置」要防的事。
> 实现上：wasm 只 vendor 一份，放 `packages/core/src/mbel/vendor/`，server 通过 `@workflow/expression-mbel` 用它**自己那份**时，
> 必须用 `verify:logic` 断言两份 wasm 的 sha256 相同（或让 server 也改用 core 的那份，见下方风险 1）。

**三个必须在 P2 解决的风险**：

1. **★ `file:` 依赖跨出了仓库边界**。
   `../../workflow/workflow-server/...` 是**本机两仓并排**才成立的路径。
   换机器 / CI / 交付打包时，该路径不存在 ⇒ **`npm install` 直接失败**。
   这已经是**当前就存在的交付阻断项**，不是将来问题。
   处置二选一：
   - **A（推荐）**：wasm 与 loader 都收进 `packages/core/src/mbel/`，**server 改为从 core 引**，`modu-server` 里那条 `file:` 依赖降级或删除；
   - B：把 `@workflow/expression-mbel` 发布成真实包（或 workspace 内复制），并锁版本。
2. **版本未锁**。`file:` 依赖没有 semver，隔壁仓库谁改一行，modu 的行为就静默变化。
   至少要记录 commit + wasm sha256，并在 `verify:logic` 里断言。
3. **CJS 与 worker 的构建交互**。本仓库是 `"type": "module"`，server 侧消费 CJS 需经互操作
   （实测 `require` 可用），但打包/tsc 配置要专门验证一次，别默认它能过。

**上游对 `engine` 参数的说明**（佐证 §3.2.2 第 1 条，来自其 `wasm/BUILD.md` 原文）：

> “The adapter must always pass the third `engine` argument (`"walk"` or `"vm"`); omitting it throws `illegal cast`.
> The classic dialect (`eval_jexl`) is not used by the product.”

我的实测与之一致。**注意 `eval_checked` 同样必须传 engine**——这是它 README 签名 `eval_checked(expr, env)` 的缺陷。

**它还多给了两样东西**（可直接借用，不必自造）：

- **错误码归一**：`EXPR_SYNTAX` / `EXPR_UNKNOWN_NAME` / `EXPR_TYPE_ERROR` / `EXPR_UNDEFINED_VALUE` / `EXPR_NON_FINITE` / `EXPR_BUDGET_EXCEEDED` / `EXPR_TIMEOUT` / `EXPR_PROTOCOL_ERROR`，由 `codeFromMessage()` 从文本映射 —— 浏览器侧封装照抄这套码表，保证两端错误语义一致。
- **超时 + worker 重启**：`timeoutMs`（默认 100ms）超时即终止 worker 并重建 —— 浏览器侧没有 worker 隔离，但**超时预算仍要实现**（浏览器侧靠 MBEL 自带的 depth/steps 预算兜底，见 §3.2.2 第 3 条的实测）。

#### ⚠️ 该包有一个必须修的真实缺陷：时钟 ABI 用错了

实测（2026-10-29）：

```
evaluate('1 + 1')          → { value: 2 }                                    ✅
evaluate('date("2024-01-01")') → { value: 1704067200000000000 }              ✅
evaluate('now()')          → { errors: [{ code: "EXPR_PROTOCOL_ERROR",
                               message: "Cannot convert 1793265115047 to a BigInt" }] }  ❌
```

原因：wasm 的时钟导入 ABI 是 **UInt64 纳秒（BigInt）**（我实测确认：传 BigInt 可用、
传 number 报 `Cannot convert … to a BigInt`），但该包 `src/worker.ts:30` 写的是
`now: () => Date.now()`（number 毫秒）。

**一行可修**：

```ts
now: () => BigInt(Date.now()) * 1_000_000n   // 纳秒
```

**影响面**：所有依赖「当前时间」的规则都不可用（`now()`、`date(now())`、
以及将来的超时/时效判断）。只要业务规则里出现时间比较，这就是阻断项。

**处置**：P2 若选择复用该包，必须先在它或我们的适配层里修掉这一行，
并把它加入 `verify:logic` 的断言（`now()` 返回纳秒整数；**注意 v0.3.7 的 `now()` 与 `date()` 不同基**，
时间类规则请显式传时间戳，见 §3.2.2——初版「同基」设想已被实测否定）。
若选择「wasm 收进 core 自建 adapter」（§12.3 风险 1 的推荐处置 A），则天然规避。
> 【更新 2026-11-07】已走处置 A（core 自建 adapter）。v0.5.0 起 `now()` 与 `date()` 同基
> （墙钟 epoch-ns），「不同基」结论已随 L20 收口撤销（§3.2.2 注记）；显式传时间戳仍是推荐写法。

### 12.4 受影响的既有门禁

| 门禁 | 需要改什么 |
|---|---|
| `check:boundaries` | 加 `.wasm` seam 规则 + 禁 `new URL(*.wasm)`；**R6a/R6b 已落地（扫 `modu-server`，当前 0 处）**（§8.5.4） |
| `verify:logic`（新建） | §1.4 的 18 条断言；含 dev/preview 双模式加载（§12.2） |
| `verify:surfaces` | 加「workbench 产物不含 `CommandHandler`」（§8.5.3）；并确认 wasm 未被误打进无关产物（studio 已于 2026-11-01 删除，现只有 workbench 产物） |
| `verify:coverage` | `$expr` 的新 DSL 字段（`env` 必填等）要有 UI 入口，否则「UI 覆盖 ⊇ DSL」断言会失败 |
| `verify:provider` | 不受影响（表达式不产生网络请求）；但需**新增一条断言**：内核加载本身**不得发出任何数据源请求**（铁律 2 的读克制延伸） |
| `verify:browser` | 「整场会话零非 GET」需确认 wasm 走 GET（默认是） |
| `catalogPrompt` | 表达式清单整段替换为 MBEL 语法 + `describe_functions` 生成的内置函数表 |
| `ai-authoring` | AI 提示词变更需同步 [ai-authoring.md](ai-authoring.md)，否则生成的 spec 会用已经不存在的算子 |
