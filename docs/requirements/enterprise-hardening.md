# 企业级硬化：授权 / 乐观锁 / 时区 / 迁移 / outbox（方案 → 实施）

> 状态：✅ **已实施（2026-10-30）**——①（server 授权器/scope 端点 + 白名单扩展）、
> ③（执行器/server store CAS + `pipeline_version.tla` INV-8 双引擎 + PBT P7 + 回放 E/F + DSL 用例）、
> ④（SEMANTICS §2.4 + 语料 8 锚点）、⑤（`spec/migrate.ts` + `modu migrate` + verify:dsl 第 6 组）全绿；
> ② 语义定义 + `modu_outbox` 字段占位 **（2026-11-05 追平：投递器本体也已落地——
> `OutboxWorker`（`modu-server/src/runtime.ts`）：至少一次 + 指数退避 + 死信（上限默认 8）+
> `skipped_no_consumer` 重排 + DSN 模式 `for update skip locked` 认领+
> 与调度同门单活（AGENTS 2.3 v2.11 ④）；`verify:runtime` 钉投递/死信告警，
> 但 **skip-locked 双实例不重投这条只在真 PG DSN 下成立的路径无门禁**（需 `MODU_PG_DSN`，且当前无双实例夹具））。
> 断言 6 契约层 ✅（`buildMenuItems` + `can()` 过滤 spec 页面）；**断言 9/10 的 `modu.schema.read` 版为 📋**
> （结构浏览面未落地，码零消费——完整理由见 AGENTS.md §七 表）。
> 断言条数以门禁输出为准（本文件不再固定数字，避免漂移）。
> `migrate:check` 进 AGENTS 验证清单。
> 动机：dsl-testing-and-formal.md 的形式化论证锁住了写路径语义核心之后的企业级差距评估
> （详见该文档与 SEMANTICS.md）；本文逐项给出语义规格与验收断言，断言先写、实现随后。
> 相关：[backend-reuse-and-permission.md](backend-reuse-and-permission.md)（铁律 7 论证）、
> [business-logic.md](business-logic.md) §3.4.9（命令语义）、
> [../formal/SEMANTICS.md](../formal/SEMANTICS.md)（操作语义）、
> [iam.md](iam.md)（数据范围设计）

---

## 0. 一句话

把企业级缺口里**不属于"更多证明"而属于"实现完整性"的四项补齐**，并给其中两项（乐观锁、时区）
沿用同一套「先模型/规约、后实现、断言锁死」的方法——授权的三数据源等价性也用机器断言锁死。

---

## 1. ① 授权与数据范围落地

### 1.1 语义规格

- **策略数据源唯一**：`.modu/iam.json`（`IamAuthFile`：users/roles/userRoles/orgs/rolePermissions）。
  前端 casbin 与服务端判定消费**同一份**策略数据；服务端判定 = IAM 纯函数
  （`isSuperAdmin` / `hasPermission` / `effectivePermissions`，`iam/model.ts`）。
  认证（JWT）落地后，server 判定入口可换 casbin enforce——数据与语义不变，本文不重复设计。
- **功能权限**：命令执行前判 `command.permission`（命令级权限码，先于任何读写，§3.4.9）；
  拒绝 → `PERMISSION_DENIED`，审计 `status: "rejected"`。`actor` 缺失或 `anonymous` 一律拒绝。
- **数据范围**：`rolePermission.dataScope`（五档）→ `scopeFilter()` → `ScopeFilter {orgIds, ownerOnly}`
  → **规范化条件** `ScopeCondition[]`（本文件的中间表示，见 1.2）。
- **现实边界（诚实声明）**：认证未落地前 `actor` 来自请求体（信任内网/开发语义）；
  行级下推的完整执行点在**数据源代理**（后继阶段）——本轮交付条件生成 + 三通道适配 + 等价断言，
  server 暴露 `GET /api/scope/:permission?actor=`（返回规范化条件，供代理与测试消费）。

### 1.2 规范化条件（唯一中间表示）

```ts
type ScopeCondition =
  | { kind: "orgIn", field: string, values: string[] }   // org_field ∈ 白名单
  | { kind: "ownerEq", field: string, value: string }    // owner_field = actor
  | { kind: "constFalse" };                              // orgIds=[] / self 无 userId → 什么都看不到
```

三条通道共享它：

| 通道 | 适配 | 语义执行者 |
|---|---|---|
| PG | `pgWhere(conditions)` → `{ sql, params }`（`field = any($n)` / `owner = $n` / `FALSE`） | 数据库 |
| Mock | `applyScopeConditions(rows, conditions)` → 行过滤（纯函数） | JS（同函数也是数据代理的参考实现） |
| REST | 条件列表 JSON 序列化（简单 REST 约定无行级范围下推能力） | **服务端数据代理**（后继）；浏览器直连 REST 时行级范围不可下推——这正是铁律 7「判定必须与数据源无关、唯一路线是服务端下推」的推论 |

### 1.3 验收断言（`npm run verify:scope`，真跑 PGlite，零网络）

1. 五档 × 组织树 fixture 的矩阵（≥ 14 例）：**PGlite SQL 行集 === Mock 过滤行集**（id 集合相等）；
2. `self` 档 `ownerOnly` 生效（历史缺陷「self 曾等于不限制」的回归守卫）；
3. `orgIds=[]` → 两通道都空结果（不是全量）；
4. REST 适配输出 === 同一 `ScopeCondition[]` 的序列化（中间表示同源）；
5. server 授权器：超管放行；无权限码 → `PERMISSION_DENIED` + 审计 rejected；`anonymous` 拒绝；
6. `GET /api/scope/:permission` 返回规范化条件。

---

## 2. ③ 乐观锁 CAS（含模型 INV-8 扩展）

### 2.1 语义规格

- DSL：`PersistStep.update` 新增可选 `ifVersion?: StepRef`（解析为整数）；**给了即 CAS**：
  执行器在 persist 阶段断言目标行当前 version === 期望值，不等 → `VERSION_CONFLICT`
  （可读 BizError，事务回滚，审计 `failed`）。不给 = 维持现状（最后写胜出，仅审计 version 递增）。
- version 语义：行首次写入 version=1，每次成功 update +1；`load` 返回的行数据携带 `version` 字段
  （beforeLoad 受控读可把它带进绑定，供 `ifVersion: "$entity.version"` 引用）。
- 模型扩展（双引擎同步）：`pipeline.tla` / `model-check.ts` 增加 `Mode`（insert / update-cas）；
  **INV-8：同一行两次基于同一快照版本的并发更新，至多一次成功，失败者终态 failed 且可见行数不变**。
  TLC 配置 `pipeline_version-cas.cfg`（CAS 场景，`CasGuard=TRUE`）/ `pipeline_version-plain.cfg`（`CasGuard=FALSE`，自检：Inv8 必须被违反）。
- 性质/回放：PBT 新增 P7（随机并发 CAS：恰一次成功 + 一次 VERSION_CONFLICT、失败零写入）；
  回放轨迹 E（CAS 成功）/ F（stale 冲突）。

### 2.2 验收断言

1. `verify:logic`：CAS 成功路径（version 1→2、落库）、stale 冲突（`VERSION_CONFLICT`、零写入、审计 failed）、
   无 `ifVersion` 行为不变、重复键幂等不受影响；
2. 模型双跑：`pipeline_version-cas.cfg` 零违反 + INV-8 成立（`pipeline_version-plain.cfg` 必须违反对照成立）；
3. P7 / 轨迹 E-F 全绿；
4. DSL 用例：示例项目 `measurement.update` 三用例（成功 → stale 冲突 → 正确版本再成功）。

---

### 2.3 页面级乐观锁（AGENTS.md v2.11 ⑤，2026-11 落地）

§2.1 的 CAS 只覆盖**命令管道**（`persist.update` 的 `ifVersion`，裁判在 `store.ts` 的
`modu_cmd_entity`）。页面级写（PageSpec `resource.update` / DataForm → GenericForm → 代理 PATCH）
仍在按 id 盲写。本节把同一裁决搬到**受控写网关**上，语义与 §2.1 逐字对齐：

- **DSL**：模型 `optimisticLock: true`（opt-in）→ 迁移自动加引擎列 `version`
  （`integer not null default 1`）。详见 project-model-and-programmability.md §2.7。
- **上行**：写运行时只在模型声明时把**行自带的 version**（不是用户输入）作为
  `meta.expectedVersion` 交给 DataProvider，代理 PATCH 变成 `?id=eq.<id>&expected_version=<v>`
  （[runtime.ts:501](../../packages/core/src/spec/runtime.ts#L501) →
  [proxyProvider.ts:293](../../packages/core/src/datasources/proxyProvider.ts#L293)）。
  spec 的 `resource.update.expectedVersion` 是可选表达式，用于把版本值指向加载进上下文的行。
- **裁决（唯一裁判 = 服务端写网关）**：id 与 version 同时匹配才更新，并在**同一条 UPDATE** 里
  `version = version + 1`；不符 → `409 { code: VERSION_CONFLICT }`；0 行先探测行在不在——
  在 = 409，不在 = `404 ROW_NOT_FOUND`（禁止「200 + 空行集」的静默假成功）。
  实现 [dataProxy.ts:1136](../../modu-server/src/dataProxy.ts#L1136) `casUpdate`。
- **缺版本策略（本轮定的口径）**：声明了乐观锁却不带 `expected_version` → **422 VERSION_REQUIRED
  显式拒绝**，不放行无 CAS 的盲写。理由是「静默失去保护」正是本功能要消灭的故障：老页面当场被点名，
  比悄悄退回后写者覆盖要好。未声明乐观锁的模型行为逐字不变（盲写照旧 200）。
- **铁律 7（判定与数据源无关）**：CAS 的 SQL 只依赖 `ProjectDb` 接口（`query` + `$n` 占位符），
  真 PG（DSN，`PgProjectDb`）与 PGlite 跑同一份代码、同一份判定；写体里出现的 `version` 一律剥掉
  （引擎列不可被页面写）。外部 HTTP 上游带 `expected_version` → `422 CAS_UNSUPPORTED_UPSTREAM`（转发前拒）。
- **命令通道一致性**：命令落到声明乐观锁的业务表时也 bump（
  [businessTables.ts:128](../../modu-server/src/businessTables.ts#L128) `updateSql`），
  否则页面级 CAS 形同虚设。**边界**：命令的 `ifVersion` 判定目前仍只在 `modu_cmd_entity`
  （`store.ts` 本轮禁改），即「命令管道判版本 + 页面级判版本」在业务表上是「命令 bump、页面 CAS」，
  两者语义一致但不等价——业务表的命令写暂不做版本断言。
- **错误码人话单源**：`VERSION_CONFLICT` → 「数据已被他人修改，请刷新后重试」，
  唯一映射源 [errors/messages.ts](../../packages/core/src/errors/messages.ts)
  （同时清掉 P2「错误码无人话映射层」：spec 渲染器与 GenericForm 的 `useFormSubmit` 都读它，
  未知码原样透出不吞）。

### 2.4 验收断言（页面级）

1. `npm run verify:model`：V1（`optimisticLock` 只认真布尔、锁下 `version` 撞名拒收、未锁模型零回归）、
   V2/规划（建表与补列两条路径都出 `"version" integer not null default 1`；活表已有则幂等零步且不误报删列）、
   V8（memory PGlite + 真 `DataProxy`：POST version=1 → 相符 PATCH bump 到 2 且写体 version 被剥 →
   陈旧版本 409 且行逐字未变 → 缺版本 422 → 幽灵行 404 → 未声明模型盲写 200 / 带版本 422）；
2. `npm run verify:binding` 第 9~10 段：`meta.expectedVersion` → `?expected_version=`（缺省不发参数）、
   409/422 → 单源人话、端到端（provider → 复刻 main.ts 的 `{ error }` 序列化 → 写网关 → 库）**并发双写
   恰好一方成功、另一方 409，读回的最终值等于胜者且版本只 +1**（钉住「后写者不静默覆盖」的真实语义）；
3. `npm run verify:check` 第 7 组：`modu check` 认识 `optimisticLock`（退出码 0），
   `"yes"` 与「锁下自声明 version 列」→ 非零且指名道姓。

---

## 3. ④ 时区语义（SEMANTICS §2.4 重写 + 语料锚点）

- **date(str)**：把 ISO 8601 时刻解析为 **UTC 纳秒整数**。带偏移的字符串先归一到 UTC 时刻
  （实测 `date("2024-01-01T08:00:00+08:00")` = `1704067200000000000` = 2024-01-01T00:00:00Z）；
  纯日期 = 当日 `00:00:00Z`（实测 `date("2024-01-02")` = `1704153600000000000`）。
- **duration 单位表**：`h / m / s / ms`。**无 `d` / `w`**（实测 `duration("1d")` → `invalid duration`）；
  「一天」写 `duration("24h")`——UTC 域无 DST，恒等于 86400000000000ns，语义安全。
- **now() 不参与比较**（与时基缺陷并存）：时间比较一律用显式入参锚点（`params.nowNs` 等）。
- **`date` 列没有时刻，不进 `Date`**：驱动层把 DATE 统一返回 `YYYY-MM-DD` 字符串
  （`modu-server/src/sqlTypes.ts`）。两个驱动的默认解码不同——`pg` 给**本地零点** Date
  （Asia/Shanghai 下 `2026-12-03` → `2026-12-02T16:00:00Z`），PGlite 给 **UTC 零点** Date——
  同一条业务日在两种部署里能差一天：读订单日期判超期会假超期、按日期发号会错日、台账记错日。
  命令里把 `Date` 写进 date 列时按本地日历日归一（`businessTables.normalizeValues`）。
  `timestamptz` 仍是时刻，不受此条影响。门禁：`verify:model` V11。
- **业务日 = `project.json#timeZone`**：`$today`（发号日期、台账 `found_at`、规则里的「今天」）
  按该 IANA 时区取，调度条目没写自己的 `timeZone` 时继承它（写了则条目优先）。不配置 = 进程
  本地日期（存量行为）；配了非法值 `modu check --project` 报错、`serve` fail-closed 拒绝启动。
  容器以 UTC 跑、业务日是中国时区自然日时，00:00–08:00 的「今天」不会退到前一天。
  门禁：`verify:runtime` §7.2b（同日不同时区）、`verify:workspace` §7c（manifest 解析/校验）。
- 语料新增锚点 6 条（含 `duration("1d")` 报错锚点——锁定「无天单位」这一文档未载的产物语义）。

---

## 4. ⑤ spec/物料的版本迁移

### 4.1 语义规格

- **迁移 = 代码里注册的、可 diff 的纯函数清单**（`packages/core/src/spec/migrate.ts`）：
  `{ id, title, applies(spec), apply(spec) }`；`migrateSpec` 依序应用（幂等——applies 不再命中即跳过），
  返回 `{ spec, applied, warnings }`。
- **漂移检测**：`detectSpecDrift(spec)` 汇总 validateSpec 的错误（未知物料/属性/算子 = 平台升级后的
  存量漂移）为结构化清单——规则层已有失配检测（OVERRIDE_TARGET_MISSING），本项把同等能力补到页面层。
- **CLI**：`node scripts/modu.mjs migrate <file|dir|--presets> [--apply]`——默认 check（列出可迁移项与漂移，
  有漂移时退出码 1 供 CI），`--apply` 写回。
- 首个官方迁移：`state.pointer-keys`——顶层 state 指针风格键 → 嵌套键
  （修复 SEMANTICS 陷阱 1 的存量数据：指针键初值不可达）。
- **边界**：迁移只做「机械可判定」的重写；涉及语义的升级（如 `$cond` → `$expr`）不自动转换——
  `$cond` 的条件与分支值是任意表达式，机械重写等价性不可判定，留在漂移报告里人工处理。

### 4.2 验收断言（并入 `verify:dsl` 第 6 组）

1. 指针键迁移正确且幂等（两次应用结果相同）；
2. `migrate --check` 对含漂移的 spec 退出码 1；
3. 迁移注册表重复 id 拒绝；`applies` 未命中时 spec 原样返回（引用不换）。

---

## 5. ② outbox 投递语义（降级项：本轮只落定义 + 字段占位）

- **回答设计问题**：outbox 是**事务内事件 → 外部系统**的桥（铁律 8 的事件集成通道）——
  它解决的是「业务事务成功」与「外部系统最终收到事件」之间的原子性缺口（本地事务写事件行 +
  异步投递），**同时**也是平台内部订阅方（如台账生成）的同一通道。没有它，`afterCommit` 推送
  失败只能靠人工对账。
- **投递语义（定义，实现随后继数据源代理）**：
  1. **至少一次**：事件投递可能重复，**消费方必须幂等**（按 `event.name + payload 幂等键`去重）；
  2. **按 name 分区有序**：同一 `event.name` 的事件按 `created_at` 顺序投递，不跨 name 保序；
  3. **重试与死信**：投递失败指数退避，`attempts` 超上限（默认 8）→ `dead_letter = true`，
     人工对账（`integration_call_log` 同级纪律）；
  4. **投递器形态**：进程内 loop（单实例够用）→ 多实例时独立 worker（铁律 7 的 owner 连接边界与
     workflow-server 的教训一致）。
- 本轮落地：`modu_outbox` 表补 `attempts / last_error / next_attempt_at / dead_letter` 列
  （`alter table ... add column if not exists`，兼容既有库）。
- **后继已兑现（2026-11-01 起，AGENTS 2.3 v2.11 ④）**：投递器本体 = `OutboxWorker`
  （`modu-server/src/runtime.ts`）——至少一次、指数退避、超上限置 `dead_letter` 并推
  `outbox.dead_letter` 告警到 `MODU_ALERT_WEBHOOK`、`skipped_no_consumer` 在补配消费者后重排；
  非 DSN（PGlite）用租约认领（`delivery_status=delivering` + `next_attempt_at` 作租约到期），
  DSN 真 PG 用 `for update skip locked` 避免多实例双投；outbox worker 与调度同门单活。
  **边界如实**：skip-locked 这条只在真 PG 多实例下成立，当前**无门禁覆盖**（`verify:pg` 需 `MODU_PG_DSN`，
  且不跑双实例）；「消费方必须幂等」仍是调用方义务，平台不代做去重。

---

## 6. 验证接线

| 断言 | 归属 |
|---|---|
| 数据范围等价矩阵 + authorizer 行为 | `npm run verify:scope`（新；真跑 PGlite） |
| CAS：执行器/服务端/模型/PBT/回放/DSL 用例 | `verify:logic` / `verify:formal` / 示例项目 DSL 测试 |
| 时区锚点 | MBEL 语料（内核加载即跑）+ `verify:formal` |
| 迁移幂等/CLI | `verify:dsl` 第 6 组 |
| server 授权器/ scope 端点/CAS | `verify:server` 扩展 |
| 页面级乐观锁（§2.3）：DSL/迁移/写网关 409·422·404 + 端到端并发双写 | `verify:model` V1/V2/V8 · `verify:binding` 9~10 段 · `verify:check` 第 7 组 |
