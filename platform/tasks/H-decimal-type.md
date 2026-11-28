# 任务 H（交给服务端 agent）：`decimal` 类型与无损往返

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §5.3 · 排期 **W4** · 泳道 **人1** · **依赖 F 已合入**（同文件串行）

## 背景（只读，不要改）

- `packages/core/src/models/types.ts:11-21` 的 `ModelColumnType` 是 10 种最小集，**没有 decimal**；`:72-93` 的 `sqlTypeOf` 里 `number → double precision`。钱的口径走 double 是否决级风险。
- `pgTypeLabel`（`types.ts:95` 附近）是 `udt_name → 我们的类型` 的反向映射，迁移 diff 靠它，**加类型必须双向补齐**。
- `modu-server/src/projectDb.ts:170-187` 的 `planMigrations` 只自动应用 safe 步骤——本任务**维持**这个行为，不开自动破坏性变更。

## 要做的

1. `ModelColumnType += "decimal"`，列声明带 `precision` / `scale` → DDL 生成 `numeric(p,s)`；`sqlTypeOf` 与 `pgTypeLabel` **双向**补齐；模型校验器补 `precision/scale` 合法域（越界拒绝，不静默钳制）。
2. **往返一律字符串**：`numeric` 出参服务端**不得** `Number()`，保持 string 到 JSON；只有展示层在渲染时解析。JS double 会立刻吃掉精度，这条是本任务的存在理由。
3. 迁移判定：`number → decimal` 归为**破坏性**，维持「不自动改」，错误信息要指明人工确认后写 SQL + 事前 `modu backup`（`modu model migrate` 只跑 safe 步骤）。
4. `scripts/verify-model.ts` 补断言：① 类型映射是双射（含 decimal）；② `precision` 越界被拒；③ `numeric('0.1')` 往返 N 次不失真；④ `number → decimal` 被判破坏性且**不产生 DDL**。

## 边界

- 只改：`packages/core/src/models/types.ts`、`models/migrate.ts`、`models/runtime.ts`、`modu-server/src/projectDb.ts`、`scripts/verify-model.ts`；若「字符串往返」需要动 `dataProxy.ts` 的值序列化，改动必须限于 numeric 分支并注明。
- 不改：物料展示层（那是 G/I）、`spec/contracts/*`、docs。不 commit。

## 验收

```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:model
npm run verify:formal
npm run verify:runtime
```

全绿。交付需附：`numeric` 往返前后原始 JSON 片段（证明是字符串）。
