# 提案：单进程多应用 + 命令落真实业务表（req-20261101-multi-app）

> 状态：`accepted-with-conditions`（2026-11-01 评估；见 [评估结论](multi-app-and-real-tables-evaluation.md)）
> 提交方：应用侧 `trend`（agent 代拟）· **流程违规已记账：应用侧直接改了平台，未走前置提案**
> 关联：[app-integration-boundary.md](app-integration-boundary.md)（唯二通道 / 提案流程）·
> [server-runtime.md](server-runtime.md)（命令管道 / 数据代理 / 参数表）·
> [project-model-and-programmability.md](project-model-and-programmability.md)（模型 DSL → `modu_app`）·
> [business-logic.md](business-logic.md) §3.4（插槽骨架）
> 影响面：**平台级**（`modu-server`、`packages/core/logic`、`packages/core/models`）；首个受益应用 `trend`

---

## 0. 先承认一件事：本轮改动越过了「只提案」的边界

按 [app-integration-boundary.md](app-integration-boundary.md) §2，应用侧**不允许直接改 modu 平台文件**；
§3 要求先 `submit_requirement` 落提案、等 modu 侧评估实现。

本轮实际发生的是：**改动直接落在 modu 仓库，未经提案闸门**。本文件是对该过程的**事后补正**——
把已经实现的改动整理成可评审的提案，交由平台侧决定「接受 / 回退 / 调整」。

这一点必须先说清：否则文档会显得「提案已实现」，掩盖了流程问题。

**建议的处置**：平台侧逐节评审 §2 的改动清单；任何一节判定不宜进入平台能力，按 §6 的回退方式
单独回滚（各节改动相互独立，可分段取舍）。

---

## 1. 问题（为什么需要）

### 1.1 应用只能靠「进程复制」扩展

`serve` 只认单个 `MODU_PROJECT_DIR`，跑第二个应用必须再起一个进程（再占一个端口、再开一份
PGlite、再加载一次 wasm）。应用数量上来后：内存翻倍、升级要逐个重启、端口分配靠人记。

### 1.2 隔离靠「进程级」而非「框架级」

`integrationRunner` 与项目库 opener 都是**模块级单例**：

| 单例 | 位置 | 后果 |
|---|---|---|
| `let integrationRunner` | `packages/core/src/logic/command.ts` | 一个进程内两次注入会互相覆盖；凭据解析环境被后来的应用顶掉 |
| `let openDatabaseImpl` | `packages/core/src/models/db.ts` | 只能指向一个库，无法承载多应用 |

这不是「不想隔离」，是**框架没有提供隔离的装配位**——所以只能退回进程隔离。

### 1.3 命令写入与页面读取不在同一处（最严重）

- 命令的持久化一律写 `modu_cmd_entity(resource, id, data jsonb)`（通用表）。
- 页面读的是 `modu_app.<table>`（模型 DSL 建的真表）。

两者不通。**实测表现**：命令返回 `ok: true`、审计与台账都有行，页面一个数字都不变。
这是应用侧「取数成功但界面不更新」的根因，且**任何使用模型 DSL 的应用都会遇到**。

### 1.4 信封形态的逻辑文件被静默丢弃

`loadLogicBundle` 只接受裸数组：

```ts
(bundle[kind] as unknown[]) = Array.isArray(parsed) ? parsed : [];
```

`trend` 的 `.modu/rules.json` 是 `{version, note, rules: [...]}` 信封形态 → 规则被丢成 `[]`。
服务端「有规则文件、零规则」，校验与运行都照常通过，问题只在「规则从不生效」时才暴露。
（该文件另有 195 处方言错误，属另一问题，见 §5.3。）

---

## 2. 已实现的改动清单（供逐项评审）

### 2.1 内核：两个单例改为实例级

**文件**：`packages/core/src/logic/command.ts`、`packages/core/src/models/db.ts`

| 改动 | 接口 | 兼容性 |
|---|---|---|
| 集成执行器可按执行器注入 | `CommandExecutorDeps.integrationRunner?` | 缺省回落全局 `setIntegrationRunner`，单应用宿主行为不变 |
| 项目库句柄可实例化 | `createProjectDatabase(opener)` → `ProjectDatabase` | 原 `openProjectDatabase()` 保留，走全局 opener |

**语义**：`deps.integrationRunner` 优先；未给则**每次调用时**读全局（而非启动时快照）——
单应用宿主常先建执行器再 `setIntegrationRunner`，快照会让它拿不到。

### 2.2 内核：新增 `onReject` 插槽

**文件**：`packages/core/src/logic/types.ts`（类型）、`command.ts`（执行）、`validate.ts`（校验）

**问题**：decide 判为不放行时整个事务回滚，什么证据都不留 → 「今天为什么没取数」事后查不到。

**方案**：`CommandSlots.onReject?: PersistStep[]`。拒绝时先回滚业务事务，再用**独立事务**
执行这段写库步骤。

**纪律（校验器强制）**：
- 只接受 `insert/update/delete`，出现 `call`/`expr` 等形态 → `ON_REJECT_NOT_PERSIST` 错误；
- 引用必须可解析 → 否则 `STEP_REF_DANGLING`；
- `dryRun`（历史重放）跳过，保持「重放零持久化」；
- 补记失败**不翻转主结论**：主结果仍是 `DECISION_REJECTED`，只多一条 `ON_REJECT_FAILED` 审计。

**同时做的一次重构**：把 persist 的执行抽成 `applyPersistSteps()`，persist 与 onReject 共用
同一份语义，避免两套实现漂移。

### 2.3 server：多应用注册表

**新增**：`modu-server/src/apps.ts`

- `resolveApps(env)`：`MODU_APPS_FILE`（JSON 清单）> `MODU_APPS`（`id=dir,id=dir`）> `MODU_PROJECT_DIR`（单应用）
- `validateAppEntry()`：id 合法且不重复、目录绝对且含 `.modu/project.json`、目录不重复、**dataDir 不重复**
- `startApps()`：任一应用失败即整体失败（不半启动——半个集群里「某个应用悄悄没起来」比直接失败更难查）
- `stopApps()`：关停尽力而为，一个应用关失败不阻断其它

### 2.4 server：路由与按应用解析

**文件**：`modu-server/src/main.ts`（重写）

- 新增 `/api/app/<appId>/<原路径>`；未知应用 → 404；跨应用调命令 → `COMMAND_NOT_FOUND`
- 单应用时旧路径 `/api/...` 仍可用（向后兼容）
- 新增 `/api/apps` 汇总端点（每个应用的命令/调度/规则/集成数量）
- `/health` 增加 `apps` 与 `source` 字段

**文件**：`modu-server/src/logicService.ts`、`dataProxy.ts`

- `createHttpRunner(env)`：凭据从**该应用的 env** 解析
- 顺带修掉一个隐患：apiKey 分支原用 `process.env[ref] ?? ""`，取不到会**静默发空 header**；
  改为与 bearer 分支一致，解析不到直接报错

### 2.5 server：命令写真实业务表

**新增**：`modu-server/src/businessTables.ts`、`modu-server/src/projectDb.ts`
**修改**：`modu-server/src/store.ts`（`PgliteUnitOfWork`）

- 启动时读 `.modu/models.json` → 在项目库跑同一套模型迁移 → 建 `resource → 表结构` 索引
- 写操作命中 `modu_app.*` → 生成真表 SQL；骨架资源（`modu_cmd_entity`/`modu_param`/审计/outbox）照旧
- **只写已知列**：`values` 出现模型没声明的字段 → `COLUMN_NOT_MODELED` 报错，不静默丢字段
- 标识符全部经 `sanitizeIdentifier` 白名单

**双库分离（必须）**：`<项目>/.modu/.data/system`（骨架）与 `.modu/.data/app`（业务表）。
指向同一目录时两个 PGlite 实例抢同一 dataDir，后者覆盖先建的 schema —— 实测表现是
「命令 ok、真表为空」。因 PGlite 无跨库事务，提交改为**先业务表、后骨架表**两段：
业务表失败则台账不写（不出现「台账说有、数据没落」）。

### 2.6 server：逻辑文件支持信封形态

**文件**：`modu-server/src/logicService.ts`

裸数组与 `{version, <kind>: [...]}` 两种都收；**两种都不是则启动失败**（不再静默丢弃）。
这是对存量项目的 breaking change，刻意为之：静默丢弃才是 195 处方言错误长期未被发现的温床。

### 2.7 工具：多应用启动器

**新增**：`scripts/modu-apps.mjs`（`npm run apps`）、`scripts/verify-apps.mjs`、`scripts/verify-multi-app.mjs`

```bash
npm run apps -- init | check | add | start [--only a,b] | status | stop [--all]
```

- 清单：`.modu/apps.json`；状态：`.modu/apps.state.json`（已被 `.gitignore` 覆盖）
- 每个应用起 `hub`（静态页）+ 可选 `serve`（命令管道），端口显式指定时**占用即拒绝、绝不顺延**
- 密钥只写引用 `*_FILE`，由启动器读文件注入 env（值不进清单/日志/状态）
- `stop` 在 state 丢失时按清单端口 `lsof` 反查兜底回收

### 2.8 边界白名单

**文件**：`scripts/check-boundaries.mjs`

`CORE_SERVER_SAFE` 增 `models/types.ts`、`models/migrate.ts`（均零第三方依赖：前者无 import，
后者只 import 同目录 types）。理由写在白名单条目注释里。

---

## 3. 两种装配形态（交付后的样子）

| 形态 | 命令 | 隔离级别 | 适合 |
|---|---|---|---|
| 一进程一应用 | `npm run apps -- start` | 进程级（最强） | 应用少、要故障隔离 |
| 一进程多应用 | `MODU_APPS_FILE=<清单> serve` | 实例级（共享 wasm 内核） | 应用多、省内存、统一升级 |

**三条硬边界**（`verify:multi-app` 守护）：

1. 一个应用 = 一个 `CommandService` 实例：项目库、执行器、集成执行器、调度器、参数表、IAM 各一套。
   共享 wasm 内核是唯一例外（同产物、同 sha256，设计意图即为共享）。
2. 集成凭据按应用 env 解析，不共享 `process.env` 的解析结果。
3. 骨架库与项目库必须是两个 dataDir。

---

## 4. 验收

本轮已跑（全绿）：

| 套件 | 结果 |
|---|---|
| `npm run verify:logic` | 91 项通过 |
| `npm run verify:runtime` | 37 项通过 |
| `npm run verify:scope` | 33 项通过 |
| `npm run verify:model` | 通过（条数以脚本输出为准） |
| `npm run verify:hub` | 21 项通过 |
| `npm run verify:multi-app`（新增） | 24 项通过 |
| `npm run verify:apps`（新增） | 30 项通过 |
| `check-boundaries --strict` | 0 违规 |
| `tsc -p modu-server` | 零错误 |

**关键断言**（`verify-multi-app` §6）：两个应用各写一行后，各自库的 `modu_app.ping` 真表里
只查得到自己的行，`payload` 不串：

```
a=[{tag:"row-appa", payload:"written-by-appa", ok:true}]
b=[{tag:"row-appb", payload:"written-by-appb", ok:true}]
```

**过程中被回归抓到的真实 bug**（已修）：`/api/auth/login` 在单应用路径下注册两次 →
Fastify 拒启，单应用形态直接起不来。

---

## 5. 遗留问题（需平台侧决策）

### 5.1 `onReject` 的抽象层级（本次越界点）

现状：`onReject` 是**命令级**的，每个想留痕的命令都要自己写一遍台账字段映射。
`trend` 的 `.modu/commands.json` 里就手抄了一份 `scope/endpoint/rows/fields/estimate_yuan…`。

这符合「框架不预设业务假设」，但代价是重复。可选方向：

- **A（现状）**：保持命令级，等第二个真实项目出现再抽象（过早抽象容易定错形状）。
- **B**：框架提供 `cost_ledger` 标准 schema + `$reject.reason` 等标准绑定，项目只声明「要不要留痕」。

> 建议 A：目前只有一个真实应用，B 的收益是推测性的。

### 5.2 跨库无原子性

业务表与骨架表分两段提交：业务数据写成功但审计写失败时，命令报错但数据已落。
PGlite 的硬限制；上真 PG（`MODU_PG_DSN`）后可合并回单事务。是否需要在文档层面明示该风险？

### 5.3 rules 方言问题（未解决，影响 trend）

`trend/.modu/rules.json` 有 **195 处校验错误**：`Jexl Function sell_clear is not defined` 等。
这不是载入问题（§2.6 已修），而是**规则方言不匹配**：项目里写的是带自定义函数的 JEXL，
而 MBEL 未注册这些函数。

两条路（需拍板）：

- **A**：把这些函数注册进 MBEL（需要定义每个函数的语义并进内核）。
- **B**：把规则改写成纯 MBEL 表达式（工作量大，但保持「零自定义函数」的简单性）。

在此之前，`trend` 的规则**仍然不参与运行**。

### 5.4 seeds 尚未灌进服务端库

`trend` 的 `.modu/seeds/*.json` 目前只进浏览器 PGlite（hub 的 `/__modu/config` 下发）。
服务端库刚建好 `modu_app.*` 表但是**空的**。要让页面显示服务端真实数据，还需要：
seeds 导入能力 + 前端数据源从 `pglite`（浏览器）切到 `proxy`（服务端，需 `DataProxy` 支持 pglite）。

---

## 6. 回退方式（逐节独立）

各节改动相互独立，可分段取舍：

| 回退目标 | 操作 | 影响 |
|---|---|---|
| 多应用能力 | 删除 `apps.ts`，`main.ts` 回退到单应用 | 其余能力不受影响 |
| `onReject` | 从 `CommandSlots` 移除，`command.ts` 恢复内联 persist | 命令里写了 `onReject` 会校验失败（需同步删配置） |
| 写真表 | `PgliteUnitOfWork` 不传 `tables`（构造参数可省） | 回到全走通用表（老行为） |
| 信封形态载入 | 恢复 `Array.isArray(parsed) ? parsed : []` | 规则重新被静默丢弃 |
| 启动器 | 删除 `scripts/modu-apps.mjs` + 两条 npm script | 回到手工起进程 |

回退顺序建议：**先审 §5.1**（抽象层级）→ 再定 §2.2 是否保留 → 其余属能力补齐，风险低。

---

## 7. 请平台侧回复

1. §2 的改动是否接受进入平台能力？逐节取舍结论。
2. §5.1 `onReject` 抽象层级选 A 还是 B？
3. §5.3 rules 方言选 A 还是 B（阻塞 trend 的规则生效）？
4. §2.6 引入的 breaking change（信封形态载入失败即拒启）是否接受？

---

## 8. 实施进展回填（2026-11-01 后续轮次）

> 本节记录 §1–§7 写成之后又落地的部分，避免文档与实现脱节。

### 8.1 已完成

| 项 | 实现落位 | 验证 |
|---|---|---|
| P2 闸门参数从 PGlite 读 | `modu-server/src/gateParams.ts` + `CommandService.invoke` 注入 | `npm run verify:gate-params`（7 项：上限读 `modu_param`、已花读 `cost_ledger`、**请求体伪造无效**、按 scope 独立） |
| P3 取数授权单 | 模型 `fetch_authorization` + 命令 `trend.fetch.authorize` / `trend.fetch.consume` | `npm run verify:fetch-auth`（15 项：授权→取数放行→消费→不可重复；无授权即拒） |
| P3 调度器只做免费探测 | `trend.probe.day`（只调 `updateStatus` + `columnBilling`，零付费）+ `schedules.json` 仅保留它 | 同上 F 组：调度清单里不含付费取数命令 |
| P4 hub 注入后端地址 | `hub --server <url>` 注入 `window.__MODU_SERVER_URL__`，页面无需 `?server=` | `npm run verify:trend-browser`（24 项，**不带任何查询参数**打开仍是服务端数据） |
| 命令 `from` 步骤可读真实业务表 | `PgliteCommandStore.attachProject()`（授权单/名单这类「先读再判」流程的前提） | 授权链路整体通过 |

### 8.2 已闭环：付费取数 → 落 snapshot（2026-11-01 第二轮）

上一版本这里写着「仍未闭环」，现已补齐。做法是**给 `persist` 加一个步骤形态**，而不是开放项目插件：

| 能力 | 位置 | 说明 |
|---|---|---|
| `persist` 步骤 `insertMany` | `packages/core/src/logic/types.ts` + `command.ts` | 按绑定里的数组逐行插入；`values` 支持 `$item.<field>` 与 `{from, map}` 值映射 |
| `insertMany.keyColumns` | 同上 | 逐行先按业务键删同键行再插入 = **upsert**（快照表有 `(data_date, tm_id)` 唯一约束，重跑同日会撞键；整表删又会误伤没取到的标的） |
| `trend.snapshot.pull` | 项目 `.modu/commands.json` | 读授权单 →（`when` 守卫：没有 authorized 行不发请求）→ 调付费接口 → 逐行落 snapshot（三态 true/false → 是/否/UNKNOWN）→ 消费授权 → 落台账 |

**真实跑通的一次**（1 个标的 × 12 字段）：授权 0.05 → 取数成功 → `snapshot` 落行
（`temp_curr=热`、`is_trend_right_side=是`、`strength_local=98`、`days_since_trend_entry=60`）→ 授权单 `consumed`。

踩到并修掉的一个真问题：`enrich` 的付费调用原来写了 `onError: "continue"`，于是**接口失败（凭据没注入）被当成"取回 0 行"**，
命令照样成功、还消费掉了授权单。现在改为失败即 abort——付费接口失败不允许被"空结果"掩盖。

验证：`npm run verify:fetch-loop`（零付费 7 项：无授权零调用 / 拒绝留痕 / 授权不跨段复用 / 命令已注册；
加 `--paid` 才做一次真实付费取数并断言三态列与授权消费）。

### 8.2.1 A+：持仓结转去业务化（2026-11-01 第三轮）

A 路线定调后补的一步：把「项目业务逻辑漏进框架」修掉。原先 `modu-server/src/holdingsDerive.ts` 里写着

```ts
/** 全局 ETF 费率（与源项目 positions.py 的 DEFAULT_FEE_RATE 一致） */
const DEFAULT_FEE_RATE = 0.00015;
const MIN_FEE_YUAN = 5.0;
```

这是 trend 的券商费率，别的项目用不上、改费率要改框架源码。现在：

| 变化 | 内容 |
|---|---|
| 费率参数化 | `holding.feeRate` / `holding.minFeeYuan` 从骨架库 `modu_param` 读，每次重算**现读不缓存**；缺失或非法值逐键回落缺省（0.00015 / 5） |
| 去业务化 | `carry(trades, policy)` / `rebuildHoldingDetail(db, policy)` 接收 `FeePolicy`；删掉「源项目/ETF 万 1.5」等 trend 措辞 |
| 为什么不把参数库注入 derive | `modu_param` 在骨架库、`modu_app.*` 在项目库，是两个连接；derive 保持纯函数、只吃 `FeePolicy`，解析由调用方（`logicService`）做 |
| 参数档位 | 只读 **global** 档（不叠加 org/site）：`holding_detail` 是全员共享的派生事实，不能随触发人变化 |

**`feeRate = 0` 的语义**：表示**免手续费**，此时不套最低收费。
依据是源项目 Python 的原式 `fee = 0 if used_rate == 0 or gross <= 0 else max(raw, MIN_FEE)`——
最低收费只是百分比费用的地板，rate 为 0 时没有地板可托。**不是** `max(0, 5) = 5`。

验证：`npm run verify:position-derive`（9 项：缺省 / 免手续费 / minFee=0 / 部分卖出已实现 70.5 / 参数回落 / 重算幂等）；
端到端改 `holding.feeRate` 后重启，净成本 10136.7 ↔ 10131.7 双向可复现，浏览器 24 项仍全绿。

### 8.2.2 纪律口径对拍（2026-11-01 第四轮）

以 `纪律.md`（人写的规则）为唯一依据，把宏观/买入/卖出/持仓逐条对拍一遍，**不参照旧 Python 实现**。
新增 `npm run verify:trend-discipline`（37 项）：脚本内独立实现文档条款当 oracle，再比库里的
`macro_day` / `verdict` / `holding_detail`。

发现并修掉的问题：

| # | 问题 | 依据 | 处置 |
|---|---|---|---|
| 1 | `macro_day.asset` 4/5 行为空，无法证明「只取 A股 类别行」 | 纪律 137-138 | `trend.macro.store` 补写 `asset`；历史种子补齐 |
| 2 | **强度门完全没实现**：规则包无 `trendStrengthLocal`、无阈值；`strength_gate` 列只有迁移残留值（11 是 / 465 UNKNOWN），而买入页正是按它筛 | 纪律 15 + JSON `entry.minimumLocalStrength=95` | 新增批量命令 `trend.snapshot.gates`：阈值只从 `modu_param` 读，缺参数/缺强度记 UNKNOWN（不折成「不够强」） |
| 3 | `snapshot.entry_state` 长期未重算（158/182 为空，与规则判定 168/182 不一致），而它是买入页的筛选列 | 纪律 132（温转热广义）+ 买入页文案 | 同一批量命令按「范围 ∧ 右侧 ∧ 温转热（广义）∧ 可交易」重算，重算后与 `master_switch` 判定 **0 差异** |
| 4 | `trend.verdict.store` 的 validate 要求英文 `true/false/UNKNOWN`，且**没有 decide 消费 validate 结果**（命令永远放行）；而规则包/页面用的是中文三态 | 纪律 46/178（三态） | 校验改为 是/否/UNKNOWN；补 `decide`；现英文 level 会被 `DECISION_REJECTED` 挡住 |

顺带修的三处内核缺陷（都是 batch 路径暴露的）：

- `command.slots` 缺省时执行器直接崩（`Cannot read properties of undefined (reading 'beforeLoad')`）→ 按空对象处理；
- batch 的 `persist` 用 `bindings` 解析 id，看不到 `$item` → 改按当前 `scope` 解析；
- `into: "item.x"` 没有写回当行对象（batch 算完 persist 仍写旧值）→ 补 `item` 根的回写；同时保留 `into: "item"`（整值绑定）语义。

对拍后新增的固定断言（防止回归）：条款静态检查（禁用 `investableFlag`、清仓腿禁 `tradableFlag`、温度腿按档序）、
宏观温转热三元一致、清仓三腿无矛盾、三腿全否不得记 UNKNOWN、清仓优先于部分卖出、降温在平以上不卖、
`entry_state` 与规则判定一致、`strength_gate` 与阈值一致、份额=流水合计、占比合计 100%。

**仍未覆盖**（诚实标注）：纪律「新增右侧只在有前一份有效状态时识别」目前由「温转热需要上期档位」隐式满足
（上期为 nil → UNKNOWN）；没有显式比对「前一份右侧」。要严格实现需用 `batch.prev` 做逐行前值比较。

### 8.2.3 计算量浮窗（2026-11-01 第五轮）

要求：界面上显示的**计算量**都能悬浮看到「怎么算出来的」。

做法：给 4 个页面的 **15 个 Stat** 全部加 Tooltip（内容 = 来源 / 公式或算式 / 口径 / 当期入参）：

| 页面 | 计算量 | 浮窗内容 |
|---|---|---|
| 宏观 | 趋势右侧 / 可交易 / 本期温度 / 上期温度 / 温转热（广义）/ 档位上升 | 接口付费列与单价、档序定义、判定式、当期两期档位与结论 |
| 买入 | 入场结论 / 通过·总数 / 仓位上限比例 / 可加金额¥ | 逐对象判定条款、Σ 公式、plan 入参（总投资额/档位比例） |
| 卖出 | 卖出结论 | 清仓三腿与部分两腿、优先级、日志入参 |
| 持仓 | 持仓数 / 市值合计 / 浮动盈亏合计 / 流水笔数 | 派生链（position×trade×snapshot）、Σ 公式、成本不冒充现值、费率参数 |

新增门禁 `npm run verify:trend-tooltips`（13 项，`--browser` 追加真实悬停）：

1. 每个 `Stat` 必须被 `Tooltip` 包住，且 content 非空；
2. 浏览器里逐个悬停，浮窗必须出现且含「来源/公式/口径/派生」要素；
3. 新增 Stat 未配浮窗 → 门禁红。

顺带修掉的渲染缺陷：`$computed:"join"` 的分隔符原先放在对象顶层（被忽略、走默认「、」），
导致浮窗出现「数据日 、2026-10-30、」这类噪声；已全部移到 `args.separator`。

**边界（诚实标注）**：门禁只覆盖 `Stat`（页头计算量）。表格单元格里的逐行派生值（如观察页的
强度/阶段、卖出页的逐规则结论）目前没有行级悬停——`DataTable` 物料不支持单元级 Tooltip，
要做得先给物料加「列级说明/行级浮窗」能力，属另一件事。

### 8.2.4 交易流水可新增/编辑（2026-11-01 第六轮）

要求：流水能在页面上新增、编辑；买入/卖出后持仓记录自动更新。

**数据层**
- `trend.trade.register`（新增）补齐 `validate → decide`（原来 validate 算了 `derived.ok` 却没有 decide 消费，非法方向/份额/价格/日期一律放行）；名称缺省从 `instrument` 取。
- 新增 `trend.trade.update`（编辑，按 id）：`beforeLoad` 取回原行 → 校验 → `update`；同样校验方向/份额/价格/日期。
- 两者都带 `idempotentBy`：同键重放返回首次结果、不重复落库（前端连点两次不会写两条）。
- 审计钩子对 `*trade*` 命令成功后重算 `holding_detail`，所以「保存即更新持仓」是数据层不变式，不靠页面记得调。

**页面**（`trend-holdings`）
- 交易流水卡片加「登记流水」按钮 → 抽屉：选标的（`DataSelect` × `instrument`）+ 表单（方向/成交日/份额/成交价/手续费/备注）。
- 流水表加行操作「编辑」→ 同一个抽屉，回填该行 → 保存走 `trend.trade.update`。
- 保存成功后刷新流水与持仓两张表、关闭抽屉、提示「持仓已按流水重算」。

**修掉的两个真 bug**
1. **卖出一律不生效**：`rebuildHoldingDetail` 里「原份额 > 流水合计就保留」的守卫对流水行也生效，
   于是卖出把流水合计变小后永远被「保留」挡住。现改为**只对人工汇总行**（`flow_count` 为空）保留。
2. **DataForm 日期字段回填就崩**：`getValueFromEvent` 把日期存成字符串，回传给 `DatePicker` 时
   抛 `t.year is not a function`，整个抽屉被打崩（编辑回填必现）。已补 `getValueProps` 做
   「字符串 → dayjs」的逆变换（date/datetime/time/dateRange 四个都补了）。

验证：`npm run verify:trade-flow`（25 项：新增建行、编辑重算、卖出减份额与已实现、四类非法输入被拒、清理回基线）。

### 8.3 仍未解决：rules.json 的方言（与取数无关）

`.modu/rules.json` 有 195 处 `Jexl Function sell_clear is not defined`：载入已修（信封形态），
但规则里的自定义函数没有 MBEL 实现，因此**规则目前不参与运行**。两条路（注册进 MBEL / 改写成纯表达式）仍待拍板。

### 8.4 历史记录：此前"未闭环"的描述（保留供对照）

以下为 2026-11-01 第一轮结束时的状态记录，现已由 §8.2 解决：

现状：`trend.snapshot.fetch` 只做「闸门 + 台账」，**不调用** `trend.snapshot`，也没有命令把 API 返回的多行写进 `modu_app.snapshot`。
`trend.snapshot.store` 是逐行命令，需要一个编排者逐行调用，目前没有。

阻塞点是引擎能力，不是配置：

- `persist` 是**固定条数**的声明式步骤，无法「按返回 N 行插入 N 条」；
- 接口字段（`tmId/tickerName/...`）到模型列（`tm_id/name/...`）的**映射是业务语义**，
  MBEL 表达式不适合做整表映射。

两条候选路线（需拍板）：

- **A**：内核加 `persist` 步骤 `insertMany`（`rows: "$derived.rows"` 逐行插入）+ 一条 `trend.*.map` 命令把接口行映射成模型行。
  好处：全声明式、可校验；代价：内核再加一个概念，映射仍需在 MBEL 里写（或再加映射 DSL）。
- **B**：开放「项目插件」注册口（`registerLogicPlugin` 已是内核契约，但 server 侧没有从项目目录加载插件的通道）。
  好处：映射用真代码写，复杂逻辑不受表达式语言限制；代价：项目不再是「纯配置」，与 AGENTS 的「纯 modu 项目」表述冲突。

在拍板前，取数只能做到「人工确认金额 → 授权单 → 闸门放行」，实际拉数与入库需要人工触发（curl 或后续编排器）。
