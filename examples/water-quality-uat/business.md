# 水质监测（UAT）· 业务说明

> **本文是 [water-quality/business.md](../water-quality/business.md) 的环境版**：业务本身（监测录数 → 超标判定 → 整改流转）以主文档为准，本文只讲差异——「环境分层」这件事的业务含义。配套：[README.md](README.md) · [modu-directory.md](modu-directory.md)。

## 1. 同一个应用，另一个环境

本目录与主案例是**同一个应用的两个部署形态**：配置经 `modu env create` 派生（登记在主目录 `envs.json`：name `uat` / appId `water-quality-uat` / 派生时间 2026-11-05T17:21:49Z），规则、命令、状态机、集成、页面、测试与主目录逐字节一致，业务能力没有任何不同。目录名与 appId 一致（`water-quality-uat`），envs.json 的 `dir` 指向它；两份 project.json 的 `title` 相同——环境在应用 id 层区分，不靠标题。

主案例的 auth:none 定位在这里原样成立：`project.json` 的 `auth` 仍是 `"none"`，免登录、无账号体系——环境派生不改档位。与主目录的全部差异见 [modu-directory.md](modu-directory.md)：只有应用 id（`water-quality` → `water-quality-uat`）与派生器补的 `name` 字段。

随仓库分发的也就是这些：17 个配置文件（5 顶层 + 2 specs + 10 tests）+ 本目录的三份文档；没有 `.data/`（口令摘要与审计那类运行态内容）可外泄——环境副本天然比主目录「干净」。

## 2. 环境分层的业务含义：试练场与生产

业务系统的变更不能直接上生产。modu 的解法（[AGENTS.md](../../AGENTS.md) 2.3 v2.7 ④）是把「环境」做成部署形态：主目录之外派生一个独立目录 + 独立应用 id 的副本，变更先落副本、人在试练场确认，再走 CLI 晋升：

| 角色 | 主目录（water-quality） | 本目录（water-quality-uat） |
|---|---|---|
| 业务含义 | 变更的**源头**与正式形态 | 变更的**试练场**（UAT） |
| 谁写 | 评审通过的 ChangeSet 由 CLI 应用，落点按 `--target` 指认 | `modu change apply --target uat` 的落点；`modu env promote` 晋升时的回写对象 |
| 谁验证 | — | 人在副本上跑测试、看效果（本案例：41/41 用例与主项目同绿） |

治理演练把这条链真跑了一遍，四步时序（审计 ts 为 UTC，对应本地 11-06 凌晨）：

| UTC 时刻 | 动作 | 落点 |
|---|---|---|
| 11-05 17:16:42 | `POST /api/changes`（cockpit sidecar）提交 ChangeSet | 主目录 `proposals/changes/` |
| 11-05 17:16:48 | `decision: approve` | 同上（状态 submitted → approved） |
| 11-05 17:16:48 | `modu change apply --target uat`——「演练看板」页写入**本目录** specs | 本目录 `specs/drill-note.json`（新建） |
| 11-05 17:17:03 | `modu change rollback`——从备份恢复、新建文件删除 | 本目录该文件移除 |

应用回执（主目录 `.applied/` 里的同名文件）记录 `target: "uat"`、targetDir 指向本目录——「apply 写到哪」在回执里是可查证的，不靠回忆。

两个目录全程各自完整，主目录 specs 未被这个 ChangeSet 碰过——「评审过的变更先在 UAT 落地验证、回滚也不伤及源头」就是演练要证明的业务承诺。ChangeSet 与审计留痕本体在主目录：[主目录拆解 §9](../water-quality/modu-directory.md)。

变更往回走的命令是 `modu env promote`（按已批准/已应用的 ChangeSet 粒度回写）。本案例只登记了 uat 一条环境、未建 prod，晋升环节未在演练中执行——目录结构与登记形态已就位，命令用法见 AGENTS.md 与 `modu env promote` 帮助。

## 3. 环境派生拷了什么、没拷什么

- **随环境走的**（本目录 `.modu/` 全部 17 个配置文件）：rules / commands / machines / integrations / specs / tests 原样拷贝，`project.json` 改写应用 id——所以「业务能力在 UAT 与正式环境完全一致」是逐字节可验证的。
- **不随环境走的**：`envs.json`（登记在主目录）、`proposals/` 与 `audit/`（治理动作发生在源头）、`.data/`（运行时数据）。业务上这意味着：**UAT 看到的是同一套业务规则，但账本是空的**——数据要靠种子/备份/晋升流程到达环境，不存在「派生时顺手把数据也抄一份」的暗道。

## 4. 环境不隔离什么（边界要清楚）

环境分层不是数据同步（[AGENTS.md](../../AGENTS.md) 原口径：**环境不隔离账号与业务数据**）：

- **账号不隔离**：iam.json 落当前实例——本案例 auth:none 无账号，此条空转，但口径不变（顺带的效应：none 档下命令 actor 无身份来源，测试里的 `op-1` 之类是夹具自报值，不是登录身份）。
- **业务数据不自动同步**：本目录连 `.data/` 都没有——演示数据在测试夹具与 mock 里，真库同步要靠种子、`modu backup`/restore 或晋升流程，不是环境自带。这正是 v2.7 ④ 把「环境分层」与「发布端点」分开说清楚的原因：环境是部署形态，发布端点是另一件事。
- **配置也不自动双写**：主目录改了规则/页面，本目录不会跟着变——派生是一次性的，重新同步要再派生或走变更流程。演练里那笔「页面迁移欠账」（旧布局 `.modu/pages/` 不随环境走、迁移后本目录 41 例才与主项目同绿，见[主 README](../water-quality/README.md)）就是这条边界的实证。
- **测试口径一致**：`tests/` 与主目录逐字节一致，两边跑同一套 41 用例——「UAT 验证过的就是将要上线的」在这里是字面成立。
- **留痕属主目录**：对本目录的 apply/rollback 只记录在主目录的 ChangeSet 与审计里（本目录无 `audit/`）——「谁动过 UAT」的答案永远在源头可查。

## 5. 什么时候看这个目录

想理解「变更如何从评审走向落地、如何在 UAT 验证再晋升」时看它；想理解水质监测业务本身（规则、命令、状态机）时看[主文档](../water-quality/business.md)。

本目录三份文档的分工：[README.md](README.md) 是入口（差异与跑法）、本文讲业务含义的差异、[modu-directory.md](modu-directory.md) 是 `.modu` 逐文件差异——都不重复主文档的内容。

阅读顺序：[主 README](../water-quality/README.md) → 本文 → [modu-directory.md](modu-directory.md)。

一句话总结：**业务同源、身份独立、账本自持、变更先落这里**——这就是 modu 对「试练场」的全部定义。
