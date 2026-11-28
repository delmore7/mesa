# 任务 J（**主会话执行，不委派**）：首次容量口径实测 + 文档收口

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §8 产能第 1 项 · 排期 **W6 末** · 依赖 D–I 全部合入

## 为什么由主会话做

1. 它是本期**唯一要写 docs** 的包（纲领：需求变更先改文档；委派包一律不碰 docs）。
2. 产出是「平台到底能撑多大」的凭据，需要跨包看全貌，不属于任何单包视角。

## 背景（只读，不要改）

- 现在**一个数字都没有**：`docs/requirements/deployment.md` 没有 scaling 章节，全仓没有并发 / 数据量 / 用户数口径。
- 单写者假设是硬约束：`modu-server/src/runLock.ts:6`「假设一个项目目录只有一个 serve 进程」；`apps.ts:57`「同 dataDir 双开 PGlite 会死锁」。本期**只测出上限，不解除上限**（§11 第 8 项）。

## 要做的

1. 扩 `scripts/verify-perf.mjs`（或新增 bench 脚本），实测并落盘：
   - 单进程并发读：1 / 5 / 20 / 50 路，P50 / P95 / 错误率；
   - 5000 行主表 + 4 个关联目标 embed 的 P95（D 的成果，含 D 的 >2000 行拒绝闸门的实际触发点）；
   - 10 万行 `group by` + `sum` 耗时（F/G 的成果）；
   - `Prefer: count=exact` 相对不计数请求的代价（这条决定「真实总数」能不能默认开）。
2. 把数字写进 `docs/requirements/deployment.md` 新章节「容量口径」：**只写实测得到的，推测一律不写**；同时明确「超出该口径 = 未验证区域，不是已知不可用」。
3. 更新 `platform/perf-baseline.json`。
4. **门禁名收口**：此时 `package.json` 已有 `verify:embed` / `verify:agg`，把 roadmap §9.2 的「待建 embed 门禁 / 待建 agg 门禁」指代改成实名，并在 §9.3 给 `platform/capabilities.json` 加 3 条主张（embed 读 / 服务端聚合 / 字段约束），**每条同时写明真实边界**（否则 `verify:positioning` 的主张↔证据校验失真）。
5. 同步 roadmap 的 §3 缺口表：把已修掉的行标为已落地，别留旧结论误导下一个人。

## 边界

- 只改：`scripts/verify-perf.mjs`（或新 bench）、`platform/perf-baseline.json`、`docs/requirements/deployment.md`、`docs/requirements/relations-aggregation-forms-roadmap.md`、`platform/capabilities.json`、`docs/requirements/platform-capability-matrix.md`。
- 不改实现代码。发现缺陷 → 回炉对应包，不在本包里顺手补。

## 验收

```
cd /Users/dexter/workspace/modu
npm run verify:perf
npm run verify:positioning
npm run verify:docs
npm run verify:all
```

全绿。`verify:all` 只在主会话跑（委派包不跑）。
