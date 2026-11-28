# 任务 D（交给服务端 agent）：关系读的服务端解析（embed）

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §4 · 排期 **W1** · 泳道 **人1**

## 背景（只读，不要改）

- `modu-server/src/pgliteQuery.ts:51-60` 的 `OPERATORS` 只有 8 个算子，**没有 `in`**；`:191` 是硬编码单表 SQL 模板（无 join / 无聚合）。
- `packages/core/src/models/types.ts:218-233` 允许模型声明 `relations`（`references.model` / `references.column`），但**全仓库运行时对它的消费为零**——本任务就是第一个消费者。
- `modu-server/src/dataProxy.ts:362-386` 已有一条完整的读通道：`authorize` → 资源 ACL → 数据范围条件下推 → 查询 → **字段裁剪** → 访问日志。本任务必须**复用**它，不允许另开第二条取数路径。

## 要做的

**第 0 步（TDD，不许跳过）**：先新建 `scripts/verify-embed.mjs`，只写两条安全断言，跑一次**让它红**，把红输出贴在交付里；然后才实现。

1. **字段权限旁路**：actor 无 `modu.resource.department.read` 时，通过主表 embed 拿不到 `dept.name`（现状风险：借主表白越权取字段）。
2. **数据范围旁路**：actor 对 `department` 只有 `own_org` 范围时，范围外那一行的 embed 结果必须是 `null` + 标记 `__scope_denied`；`scopeConditions.ts:34` 的 `constFalse` **绝不能**被翻译成「不过滤」。

实现要求：

3. `OPERATORS` 增 `in` → SQL 侧生成 `= any($n)`，**值只走 params**，不拼字符串。
4. `DataProxy.read()` 增解析阶段：主表查完 → 按 `model.relations` 归集 FK → 每个关联目标发**一条** `where id = any($1)` → 内存拼回（不是 join）。
5. 闸门（超限直接 400 带原因，不静默降级、不截断后继续）：embed 深度 = 1、关联目标 ≤ 4、单批 id ≤ 1000、**主表行数 > 2000 时拒绝 embed**。

## 边界

- 只改：`modu-server/src/pgliteQuery.ts`、`modu-server/src/dataProxy.ts`、新增 `scripts/verify-embed.mjs`、根 `package.json`（**仅限**新增 `verify:embed` 与把它串进 `verify:all` 这两处）。
- 不改：`models/*`、`spec/*`、`datasources/proxyProvider.ts`、`runtime.ts`、`logicService.ts`、任何 docs（文档由主会话写）。
- 不 commit。不跑全量 `verify:all`。

## 验收

```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:embed     # 新增；两条安全断言必须绿
npm run verify:runtime
npm run verify:scope
```

四条全绿，且 `git diff --stat` 只含上述文件。交付需附：第 0 步的红输出 + 最终绿输出。
