# 任务 G（交给前端 agent）：删掉客户端求和，合计一律下推

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §5.3 末段 · 排期 **W5** · 泳道 **人2** · **依赖 F、H 已合入**

## 背景（只读，不要改）

- `packages/core/src/spec/materials/dataSource.tsx:201,241-244`：`DataStat` 用 JS `reduce` 在**已取回的 ≤1000 行**上求和；`data.tsx:64` 用 `toFixed` 展示。
- 这是本期**最容易只修一半**的地方：只做 F（服务端聚合能力）不改这里，报表仍然是「按当前页求和 + double 误差」，缺口原样存在。规划把它列为风险 R2，本任务就是把 R2 关掉。
- F 已提供 `select=…,amount(sum)` + `group=` + `Prefer: count=exact`；H 已保证 `numeric` 以字符串进出。

## 要做的

1. `DataStat` 与 `DataTable` 表尾合计改为**发聚合查询**（走 F 的通道），**删除** `reduce` 求和分支；`numeric` 字符串只在最终展示时解析，全程不做中间 `Number()` 累加。
2. 分页组件读 `Content-Range` 填 `total`（现状总数缺失）。
3. 截断可见性：当结果被 `maxRows` / `range` 截断时，页面必须显示「按当前页」类字样——**不允许**把截断结果当全量呈现。
4. 在 `scripts/verify-agg.mjs` **追加等价性语料**（本任务的硬验收，也是 §2 那条端到端断言）：10 万行、含负数、含 `0.1` 累加、含 `numeric` 精度边界；断言「服务端聚合」与「旧客户端 reduce」逐分相等，**或旧路判错**。允许旧路失败，**不允许**新路错。

## 边界

- 只改：`packages/core/src/spec/materials/dataSource.tsx`、`spec/materials/data.tsx`（**仅**表尾合计与统计区，不碰 `DataForm` 字段渲染——那是 I）、`scripts/verify-agg.mjs`（仅追加段）。
- 与 F 共文件 `verify-agg.mjs`：只追加，不重排 F 的断言；F 必须先合入。
- 不改服务端、不改 `models/*`、不改 docs、不 commit。

## 验收

```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:agg        # 含新增等价性语料
npm run verify:authoring
npm run verify:perf
```

全绿。交付需附：等价性语料的旧路/新路差异样本（哪怕旧路被判错也要有输出）。

## 落地结果（2026-11-02 交付；2026-11-11 补记这条结论）

| 要做的 | 结果 |
|---|---|
| ① `DataStat` 表尾合计改下推、删 `reduce` | ✅ 已做：`materials/dataSource.tsx` 的客户端 `reduce` 求和已删（`git diff` 只有这一对增删） |
| ① 后半 `DataTable` 表尾合计改下推 | ⚠️ **这半条不成立、已作废**：`DataTable` **从来没有**表尾合计/汇总行（全仓物料层 `summary`/`footer` 0 命中）。写这张卡时把「统计卡」与「表尾合计」当成同一个既有能力，实际后者不存在——**不是漏做，是没有可做的东西** |
| ② 分页读 `Content-Range` 填 `total` | ✅ 已做（F2 在追加批次里合上，见 [README](README.md) 第二轮追加交付） |
| ③ 截断可见性 | ✅ 已做（`maxRows`/`range` 截断时页面显式写「按当前页」） |
| ④ `verify:agg` 等价性语料 | ✅ 已做（§6 等价语料 / §8 经真实 serve 到 provider / §9 界面文案） |

> ①后半作废这件事的登记位置：能力矩阵 §8「与规划的偏差」那条（`matrix:268`）与人读
> [README](README.md) 的第二轮追加交付段。**要表尾合计得先立物料卡**——现在没有那张卡，
> 所以它不在任何一期的账上；谁要做，先立卡再排期，别把这条当成「已完成」读。
