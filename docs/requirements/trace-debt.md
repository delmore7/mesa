# Trace 归属（T3）

状态：**已清账（2026-11-28）**。`verify:trace` 在本仓全绿；不再有 T3 历史债务。

## 做法

公开 base 从 `modu@7c21499` 导入，`scripts/verify-trace.mjs` 随导入进来；旧仓的 `startsAt=12617aa`
在本仓不存在。因此本仓的 policy 起点改为导入提交 `627f111`（T4b 仍从 `git log --diff-filter=A`
派生核对，不能手挪）。

导入后的迁移提交 message 已无法改（不改写公共历史、不扩 `legacyExemptShas`）。这些提交用
`refs/notes/claims` 追溯归属到 `L178`（形状先行迁移批次），门禁把 notes 里的 `Claim:` 与提交
message 同等读取。**notes 是归属，不是豁免**：仍要求每一条都命中 claim id。

新提交继续在 message 里写 `Claim: <id>`；不要依赖 notes 给新提交补归属。

## 取 notes

notes 不是默认 fetch 的 ref，完整 clone 后需要：

```bash
git fetch origin refs/notes/claims:refs/notes/claims
npm run verify:trace
```

浅 clone 还需要完整历史（`git fetch --unshallow`），否则 `startsAt` 不可达。
