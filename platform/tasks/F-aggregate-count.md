# 任务 F（交给服务端 agent）：总数与聚合下推（SQL 侧）

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §5.1–§5.2 · 排期 **W3** · 泳道 **人1** · **依赖 D 已合入**

## 背景（只读，不要改）

- 纲领早就要求计数克制：`AGENTS.md:204`「计数优先 `count=planned/estimated`」；`packages/core/src/postgrest/introspect.ts:217-226` 已经实现了走 `pg_class.reltuples` 的 `prefer: count=planned`——但**只在外部数据源通道**。自有库（pglite/proxy）这条**完全没实现**：读路径不处理 `Prefer`，响应无 `Content-Range`（2026-11-02 实测确认）。
- 所以本任务是**补齐纲领已有的意图**，不是发明新语义。
- `pgliteQuery.ts:191` 的 SQL 模板只有 `select … from … where … order by … limit … offset`。

## 要做的

1. 读路径处理 `Prefer: count=exact|planned|estimated`，响应补 `Content-Range: <start>-<end>/<total>`。
   - `exact` = 独立 `select count(*)`（v1 就用独立查询，简单可控，不上窗口函数）；
   - `planned/estimated` = 复用 `introspect.ts:217-226` 已有的 `reltuples` 路线，**两条通道语义必须一致**（同一张表同一口径）。
2. 新增常量 `AGGREGATES = { sum, avg, min, max, count }`：与 `OPERATORS`、`sqlTypeOf` 一样是**单一映射常量**，函数名只从常量取，绝不接受自由文本（保持标识符白名单纪律）。
3. 聚合语法：`select=dept(group),amount(sum)` + `group=dept`；生成形态仍是单表 + 全参数化：
   `select "dept" as __g0, sum("amount") as __a0 from … where … group by "dept" order by "dept" limit … offset …`
4. 歧义处理写进注释与门禁：`select=count()` 是聚合列，`Prefer: count=exact` 是总数头，两者不同源。
5. 新建 `scripts/verify-agg.mjs`（SQL 侧断言）：分组正确 / 白名单外函数被拒 / 注入尝试被拒 / `Content-Range` 总数正确 / 深翻页与 `range` 闭区间换算不变。注册 `verify:agg` 并串进 `verify:all`。

## 边界

- 只改：`modu-server/src/pgliteQuery.ts`、`modu-server/src/dataProxy.ts`、`packages/core/src/postgrest/query.ts`、新增 `scripts/verify-agg.mjs`、根 `package.json`（仅 `verify:agg` 相关两处）。
- 与 D 同文件（`pgliteQuery.ts` / `dataProxy.ts`）：改动区域限定在 D 的 `OPERATORS`/解析阶段**之外**的 count 与 agg 分支；**D 必须先合入**，两者同泳道串行，不得并行。
- 不改：物料、`models/*`、`ValueCell.tsx`、docs。不 commit。

## 验收

```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:agg        # 新增
npm run verify:embed      # D 的两条断言不得被改坏
npm run verify:runtime
npm run verify:scope
```

全绿。
