# 提案：调度依赖与 batch filter 解析

> 状态：**提案（待平台侧评估）** · 2026-11-15 · 提交方：应用侧 `trend`（DSH agent 代拟）
> 关联：[business-logic.md](business-logic.md)（命令与 batch）· [batch-steps.md](batch-steps.md)（批量求值）
> 影响面：`modu-server/src/runtime.ts`（Scheduler）、`packages/core/src/logic/command.ts`（batch.filter）
> **本文只提提案，未改任何平台代码**（铁律 10：应用侧只能提案，不能倒逼平台）

## 0. 一句话

trend 的夜间链路靠「分钟间隔」串起来，但调度器**只保证同一条不叠加**；另外 `batch.filter` 里的
`$input.<字段>` 解不出值、会让命令**静默空跑**。两条都会让「看起来跑成功了」的调度实际没写数据。

## 1. 问题一（严重）：`batch.filter` 的 `$` 引用解不出值 → 命令静默空跑

### 现象

`trend.snapshot.gates` / `trend.pool.gate` 的 batch filter 写成：

```jsonc
"filter": { "data_date": "$input.dataDate" }
```

调度器传给命令的 input 是 `{"dataDate":"@latest", ...}`。实测两种输入都返回 **0 行**：

```
POST /api/cmd/trend.snapshot.gates  {"dataDate":"2026-11-13"} → ok:true, batch.rows: 0
POST /api/cmd/trend.snapshot.gates  {"dataDate":"@latest"}     → ok:true, batch.rows: 0
```

对照：把 filter 写成**字面量** `{"data_date":"@latest"}` 的同一条命令 → `batch.rows: 67`。
`trend.judge.day` 用的正是字面量形式，一直正常。

### 代码位置

`packages/core/src/logic/command.ts` 的 `resolveFilter`（2026-11-15 实读）：

```ts
out[key] = typeof ref === "string" && ref.startsWith("$") ? readRef(ref, scope) : ref;
```

`readRef("$input.dataDate", scope)` 在这个位置拿到的是 `undefined`（`scope` 里没有 `input` 绑定，
或者 `@latest` 这类特殊值只在 `batchReader` 直接收到时才会解析）。结果 filter 变成
`{ data_date: undefined }` → 读不到任何行。

### 影响（实测）

- `entry_state` / `strength_gate` / `entry_reason` 自 **2026-11-10 起全为空**（11-13 的 67 行里 64 行为 null）
- 空跑**不报错**：`ok: true`、`batch.rows: 0`、`patches: 0`。调度侧 `lastStatus` 记 `ok`，
  `/health.observability.schedules.failing` 为空 —— **静默**。这类「成功但没做事」比报错更难发现

### 建议（任一即可）

1. `resolveFilter` 支持 `$input.*`（把 bindings 传进去），并让 `"@latest"` 在处理后再解析一次；或
2. 让 `batch.filter` 只接受字面量、把 `$input` 形式**在装载期报错**（fail-closed，而不是运行期空跑）；或
3. 至少：`batch.rows === 0` 时给 `ok:true` 附一条 `warning`（新增 `whenEmpty: "warn"`），调度状态记 `warn`

短期应用侧已把两条命令改成字面量 `"@latest"` 绕开；代价是这两条不再支持「回放指定日期」。

## 2. 问题二：调度器无跨条目依赖

### 现象

`Scheduler`（`modu-server/src/runtime.ts`）的执行核心：

```ts
if (this.running.has(entry.id)) return { ok: true }; // 单飞：上一轮没跑完不叠加
```

`running` 以 **entry.id** 为键 —— 只保证**同一条**不叠加。**条目之间既不互斥、也没有先后依赖**。

### 影响

trend 有 11 条调度，其中 8 条是同一个夜间派生链（清单 → 付费取数 → 现价 → 市值 → 判定 → 汇总 →
规则 → 派生门），目前只靠**分钟间隔**排队：

```
17:30 plan → 17:33 pull(付费，可能跑 >1 分钟) → 17:43 apply → 17:45 money → 17:47 judge …
```

`pull` 一旦超过 10 分钟，`apply` 就会读到半更新的 snapshot。更根本的是：**每加一步就要挪一次时钟**，
而时钟不表达意图——半年后没人知道「为什么是 17:43」。

### 建议（按性价比）

1. **`after: "<scheduleId>"`**：本条在前一条**成功结束**后触发（同进程内事件，不走 cron）；
   前一条失败则本条标 `skipped` 并记原因。这一条就能替掉目前所有「靠间距排队」的写法。
2. 或 **串行组** `group: "nightly"`：同组内按 `order` 串行，组内任一条失败即停组并报出。
3. 附带价值：`/health` 能回答「这条为什么没跑」（skipped by dependency），而不是让排查的人去猜时钟。

有了它，trend 的 11 条可以合并成 3 组：`免费准备` / `付费取数` / `派生链`，条数与时钟都退居其次。

## 3. 顺带一条（现象已定位，未定性）

`trend.snapshot.gates` 在 **无 `orderBy`** 时表现为**间歇性**失败：

```
ok:false, error: { code: 'EXPR_UNDEFINED_VALUE', message: '表达式引用了未定义的值（$undef）', at: 'batch[0].steps[16]' }
```

同一条命令、同一份数据，加 `"orderBy": "tm_id"` 后 **3/3 稳定通过**。推测与「累积式派生变量
（`derived.top_name` / `derived.top_strength`）在行序不固定时被引用」有关：
batch 未声明 `orderBy` 时行序由存储层决定，逐行累积的结果就不确定。

建议平台侧确认：**batch 未声明 `orderBy` 时是否保证行序稳定**？如果不保证，
要么文档里写明「累积式派生必须显式 `orderBy`」，要么让 `EXPR_UNDEFINED_VALUE` 的报错带上表达式原文
（现在只有 `steps[16]` 下标，定位成本高）。应用侧已加 `orderBy: "tm_id"`。

## 4. 应用侧已做（不等平台）

| 改动 | 说明 |
|---|---|
| 两条命令 filter → `"@latest"` | 绕开问题一；恢复 `entry_state` 等派生列 |
| `trend.snapshot.gates` + `trend.pool.gate` 合并为一条 | 两者都只读 snapshot、写不同列，一次写完 6 列；输出与分开跑**逐字节一致**（已比对） |
| 加 `orderBy: "tm_id"` | 规避第三节的不确定性 |
| 重排夜间链路（间隔 1–2 分钟 → 2–10 分钟） | 问题二的临时缓解 |
| `trend.auto.probe` 收窄到交易日 09–17 | 96 次/天 → 36 次/天 |
