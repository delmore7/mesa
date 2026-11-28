# 命令批量求值（batch）

> 状态：✅ 已实现（2026-11-01）· 对应 trend 提案 `req-20261101-batch-steps`
> 关联：[business-logic.md](business-logic.md) · [logic-write-and-check.md](logic-write-and-check.md)

## 为什么

调度器一次只给一份固定 input。判定类命令是「按行」的，一条 schedule 无法重算一天；
外部循环会绕开事务与审计。batch 把循环放进命令事务：

```
读（同事务快照）→ 逐行 shape/steps（rule/expr）→ 逐行 persist → 一起 commit
```

## 形状

```jsonc
{
  "id": "trend.judge.day",
  "idempotentBy": [],                       // batch 允许空（按数据日重跑）
  "slots": { "decide": [{ "expr": "\"auto\"", "into": "decision" }] },
  "persist": [],                            // 与 batch 二选一
  "batch": {
    "model": "snapshot",
    "filter": { "data_date": "@latest" },   // @latest = 该列最大值
    "orderBy": "tm_id",
    "limit": 20000,
    "reset": { "model": "verdict", "filter": { "data_date": "@latest" } },
    "prev": { "model": "snapshot", "matchBy": "tm_id", "dateColumn": "data_date", "shapeKey": "row" },
    "shape": {
      "row": { "isTrendRightSide": { "from": "$item.is_trend_right_side", "map": { "是": true, "否": false } } },
      "freshness": { "level": "fresh" }
    },
    "header": [{ "expr": "today", "into": "derived.today" }],
    "steps": [{ "rule": "right_side_entry", "with": { "row": "$row", "freshness": "$freshness" }, "into": "derived.entry" }],
    "persist": [{ "kind": "insert", "resource": "modu_app.verdict", "values": { "level": "$derived.entry.level" } }]
  }
}
```

## 语义与边界

- 每行环境：`$item`（表行）+ shape 对象 + `$input/$params/$derived/decision/$actor/$org/$today`；
- `header` 在逐行之前**只执行一次**（只允许 rule/expr），结果进 `$derived`，供全批共享（典型：`$today`、全批阈值）；
- `steps` 只允许 `rule` / `expr`（事务内零 I/O，`call/plugin` 直接校验失败）；
- `reset` 在同事务内先按条件删除（`@latest` 由服务端解析成具体值），再写入；
- 行数上限 20000（缺省 5000）；`whenEmpty:"error"` 可让空结果变成失败；
- **空 `idempotentBy` 不进幂等索引**：batch 按数据日重跑，没有可去重的业务键，所以重复调用
  都会真正执行（`reset` 先删当日再写）。若退化成常量键 `命令名::{}`，同进程第二次运行会
  直接 replay 首次结果——日调度第二天就会「什么都没算、页面停在第一天」；
- 结果体 `data.batch = { model, rows }`；审计照旧一行。

## prev（上一数据日）

纪律里「从右侧 true 变 false」「从平位升温」这类条款要看**前一份有效状态**，不能只看当天一行。

```jsonc
"batch": {
  "model": "snapshot",
  "filter": { "data_date": "@latest" },
  "shape": { "row": { "isTrendRightSide": { "from": "$item.is_trend_right_side", "map": { "是": true, "否": false, "UNKNOWN": null } } } },
  "prev": {
    "model": "snapshot",      // 缺省 = batch.model（同一张表）
    "matchBy": "tm_id",       // 缺省 tm_id：按哪个键与当日行对齐
    "dateColumn": "data_date",// 缺省 data_date：按哪列找「严格早于当日」
    "shapeKey": "row"         // 可选：用 batch.shape 里的哪个投影当 $prev
  }
}
```

语义（每条都对应一个门禁断言）：

- **按每个 `matchBy` 键各自找最近一条**：`where dateColumn < before` 后按 `dateColumn` 取该键最大者。
  注意这不是「全局上一个数据日」——某个标的在上一数据日缺行时，它的 prev 继续往前找自己的上一份，
  而不是变成空（空会被规则读成「没有历史」，是另一种事实）。
- **没有历史 → `{}`**：该键在更早日期没有任何行时给空对象，规则端 `x in prev` 为 false；
  不补造、不折成 false。
- **一次查询读全**：执行器只调一次 `batchPrevReader`，一次取回全部键的历史行（禁止逐行 N+1）。
- **声明了 `prev` 就覆盖 `shape.prev`**：`shape` 里同名的静态值在声明 `prev` 时不再生效
  （没声明 `prev` 时静态值照旧可用）。
- **`shapeKey` 让历史行与当日行走同一份投影**：不写 `shapeKey` 时 `$prev` 是表里的原始行（列名是
  表结构、三态是文本）；写了 `shapeKey`（如 `"row"`）时，历史行先套 `batch.shape` 再取该投影，
  于是 `$prev.isTrendRightSide` 与 `$row.isTrendRightSide` 是同一口径。**需要对比两个数据日的
  字段时几乎总是该写 `shapeKey`**——否则键名对不上，规则会静默走「无历史」分支。
- **`before` 从哪来**：优先用 `filter` 里显式的数据日（重跑某一天时语义明确）；否则用首行自己的
  `dateColumn`。`@latest` 是服务端读当日行时才解析的哨兵、不是日期，遇到它同样回落到首行日期。
  两处都拿不到日期 → `BATCH_PREV_NO_DATE`。当日读到 **0 行**时根本不查历史（没有行需要 prev），
  所以 `whenEmpty:"skip"` 的第一天不会因为「缺日期」误报错。
- 错误码：`BATCH_PREV_UNSUPPORTED`（执行器没注入读取器）/ `BATCH_PREV_NO_DATE`（取不到基准日期）/
  `BATCH_PREV_SHAPE_MISSING`（`shapeKey` 指向不存在的 shape）；校验期 `BATCH_PREV_MODEL_MISSING` /
  `BATCH_PREV_KEY` / `BATCH_PREV_SHAPE`。
- 边界：没有 join（不关联多表）；不补造历史；读到多少键就给多少（上限同 `limit`，缺省 5000、封顶 20000）。

## 门禁

`verify:logic` 第 18 节 9 项：合法声明/models 存在性/batch+persist 冲突/读 2 行写 2 条/reset 去脏/逐行结果/
空 idempotentBy 第二次调用真执行（审计 ok,ok 而非 ok,replay）/重跑仍 2 行（不留重复）；
第 18b 节 16 项（prev）：A/B 取到上一份而 C 无历史给 `{}`、读取器只调一次（防 N+1）、
未声明 `shapeKey` 时给原始行、未注入读取器 → `BATCH_PREV_UNSUPPORTED`、第一天无历史不报错、
`filter` 用 `@latest` 时回落到首行日期、缺日期 → `BATCH_PREV_NO_DATE`（且不调读取器）、
校验期三类错误（`prev.model` 不在 models / `matchBy` 空 / `shapeKey` 不存在）+ 合法声明零错误。
