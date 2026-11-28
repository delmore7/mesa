# water-quality-uat · 水质监测 UAT 环境

[water-quality](../water-quality/README.md) 经 `modu env create` 派生的 **UAT 环境目录**（环境分层演示）。
登记在主目录的 `.modu/envs.json`：`name: uat` · `appId: water-quality-uat` · `dir` 指向本目录 · 派生于 2026-11-05。

## 与主目录的差异（2026-11-06 `diff` 实测）

| 文件 | 主目录 | 本目录 | 说明 |
|---|---|---|---|
| `project.json` | `id: water-quality` | `id: water-quality-uat`，清单尾部多一个 `name: water-quality-uat` 字段 | **唯一的内容差异**；其余字段（title/features/auth 等）逐字节相同 |
| `envs.json` | 有 | 无 | 派生环境登记在主目录，不随副本走 |
| `proposals/` `audit/` `.data/` | 有 | 无 | 治理留痕与运行时数据属于主目录 |
| `rules.json` `commands.json` `machines.json` `integrations.json`、`specs/` ×2、`tests/` ×10 | — | — | `diff -r` 逐字节一致 |

## 它在治理演练里扮演什么

治理演练（见[主 README](../water-quality/README.md)）的 `modu change apply --target uat` 曾把 `drill-note.json` 写进本目录、`modu change rollback` 又将其删除——这就是 apply/rollback 的落点语义：写 uat、回滚也回 uat，主目录全程不动。晋升方向的命令是 `modu env promote`（本案例只登记了 uat、未建 prod，promote 未在演练中执行）。

## 怎么跑

跑法与主案例完全一致，把项目目录换成这里即可（主 README 只登记治理演练记录；DSL 测试跑法见 [docs/dsl-guide.md](../../docs/dsl-guide.md)）：

```bash
node --no-warnings scripts/modu.mjs test examples/water-quality-uat --report
# 实测：通过 41/41 用例、10/10 文件，与主项目同绿
```

## 文档

- [business.md](business.md)——业务说明（环境版）：业务以[主文档](../water-quality/business.md)为准，本文讲「环境分层」的业务含义。
- [modu-directory.md](modu-directory.md)——`.modu` 差异清单；逐文件详解见[主目录拆解](../water-quality/modu-directory.md)。
