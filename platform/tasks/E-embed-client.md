# 任务 E（交给前端 agent）：embed 结果贯通到界面

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §4.4 · 排期 **W2** · 泳道 **人2** · **依赖 D 已合入**

## 背景（只读，不要改）

- `packages/core/src/components/ValueCell.tsx` 现在对 FK 列只渲染裸值 + 链接（存 `dept_id` 就显示 `88b3d0fa-…`）。
- `packages/core/src/datasources/proxyProvider.ts:31` 负责拼 `/api/data` 或 `/api/app/<id>/data` 前缀。
- `packages/core/src/spec/runtime.ts:39` 是 refine `keys()` 的本地等价实现，决定 queryKey 形状；`:173` 处取数用它。
- D 已让服务端接受 `select=id,name,dept(name)` 并返回嵌套对象，越权行返回 `null` + `__scope_denied`。

## 要做的

1. `proxyProvider` 透传 embed 语法（不解析语义，只做参数编排）。
2. **queryKey 必须包含 embed 描述**：否则「同 resource 不同 embed」共用一条缓存，界面会拿到缺列的旧结果。
3. `ValueCell` 消费关联对象：显示目标 label 列；并区分三种状态——有值 / `null`+`__scope_denied` / 无关联。
   ⚠️ **口径硬要求**：被拒（denied）**不得**渲染成空串或「—」，要显式渲染「无权限」类文案。三态折叠是纲领级错误。
4. 在 `scripts/verify-embed.mjs` **追加**（不改 D 那两条）前端侧断言：同一 resource 的两种 embed 组合必须产生不同 queryKey。

## 边界

- 只改：`packages/core/src/components/ValueCell.tsx`、`packages/core/src/spec/runtime.ts`、`packages/core/src/datasources/proxyProvider.ts`、`scripts/verify-embed.mjs`（仅追加段）。
- 不改服务端（`pgliteQuery.ts` / `dataProxy.ts`）、不改物料、不改 docs、不 commit。
- 与 D 共文件 `verify-embed.mjs`：**必须 D 先合入**，本包只追加、不重排既有断言。

## 验收

```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:embed
npm run verify:binding
```

全绿，`git diff --stat` 只含上述文件。
