
## 治理演练记录（2026-11-06，ChangeSet 全链真跑）

本案例是治理演练的第一个真实载体——提案/审计回环此前只在门禁沙箱里跑过，从未在真实项目目录留痕：

```
POST /api/changes          （cockpit sidecar，回环 5211）→ cs-20261106-governance-drill 落 proposals/changes/
POST /api/changes/:id/decision（approve）                      → 审计 changes.approve
modu change apply --target uat                                  → 审计 changes.apply，drill-note.json 落 uat 副本
modu change rollback                                            → 审计 changes.rollback，created 文件回滚删除
```

证据（全部随仓库提交）：
- `.modu/audit/admin.jsonl`——四条审计：create → approve → apply → rollback（全 ok，带 changeSetId 与 target）
- `.modu/proposals/changes/cs-20261106-governance-drill.json`——提案终态 `rolled_back`
- `.modu/envs.json` + `../water-quality-uat/`——uat 环境副本（env create 派生，apply/rollback 的落点）

演练顺带收编了一个欠账：本案例的页面从旧布局 `.modu/pages/` 迁到 `.modu/specs/`（L9）——
`env create` 只拷配置目录，旧布局不随环境走，uat 副本的页面测试因此悬空；迁移后 uat 的 41 例与主项目同绿。

## 延伸阅读

- [business.md](business.md)——业务说明：这个案例业务上是什么、规则白话版、核心流程与能力清单。
- [modu-directory.md](modu-directory.md)——`.modu/` 逐文件拆解：清单 / 规则 / 命令 / 状态机 / 集成 / spec / envs / proposals / tests 各自讲什么、怎么串起来。
- [../water-quality-uat/](../water-quality-uat/)——经 `modu env create` 派生的 UAT 环境目录（有自己的 README 与两份文档）。
