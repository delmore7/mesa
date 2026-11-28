# 水质监测（UAT）· .modu 差异清单

> **逐文件详解见 [water-quality/modu-directory.md](../water-quality/modu-directory.md)，本文只列差异**——本目录的 `.modu/` 是主目录经 `modu env create` 派生的副本，绝大部分文件逐字节相同。

## 1. 本目录长什么样

```
water-quality-uat/
└── .modu/
    ├── project.json       # 唯一有内容差异的文件（见 §2）
    ├── rules.json         # 与主目录逐字节一致
    ├── commands.json      # 与主目录逐字节一致
    ├── machines.json      # 与主目录逐字节一致
    ├── integrations.json  # 与主目录逐字节一致
    ├── specs/             # measurement-form / org-directory，与主目录一致
    └── tests/             # 10 个测试工件，与主目录逐字节一致
```

没有的目录（对照主目录）：`envs.json`、`proposals/`、`audit/`、`.data/`——见 §4。

## 2. 差异表（2026-11-06 `diff` 实测）

| 文件 | 主目录 | 本目录（UAT） | 说明 |
|---|---|---|---|
| `project.json` | `id: "water-quality"` | `id: "water-quality-uat"`；清单尾部多一个 `"name": "water-quality-uat"` | **唯一的内容差异**。title/logo/features/resources/readOnly/auth/description/shell 全部逐字节相同 |
| `envs.json` | 有（登记 uat → 本目录） | **无** | 派生环境的登记只留在主目录：环境清单跟着「源头」走，副本自己是派生目标，不再登记别的环境 |
| `rules.json` | — | — | 逐字节一致 |
| `commands.json` | — | — | 逐字节一致 |
| `machines.json` | — | — | 逐字节一致 |
| `integrations.json` | — | — | 逐字节一致 |
| `specs/measurement-form.json` `specs/org-directory.json` | — | — | 逐字节一致 |
| `tests/` 全部 10 个工件 | — | — | `diff -r` 逐字节一致 |
| `proposals/` `audit/` `.data/` | 有 | **无** | 治理留痕、审计与运行时数据属于主目录（且三者都被 `.gitignore` 排除，见[主目录拆解 §11](../water-quality/modu-directory.md)） |

`project.json` 的差异就三处（`diff` 原样）：

```diff
-  "id": "water-quality",
+  "id": "water-quality-uat",
…
-  }
+  },
+  "name": "water-quality-uat"
```

## 3. 为什么差异这么小

`modu env create` 派生的就是**配置目录本身**（[AGENTS.md](../../AGENTS.md) 2.3 v2.7 ④：环境 = 第二个应用条目 + 独立库 + 独立端口，配置目录按派生生成）。规则/命令/状态机/集成/页面/测试都是配置，所以原样随环境走；`project.json` 里的应用身份（id）必须改——同一台机器上两个应用并存时靠它区分（路由前缀 `/api/app/<appId>/...`、`/health.appId`），清单尾部由派生器补的 `name` 字段同为 `water-quality-uat`。

主案例在治理演练里踩过这条边界的另一面（[主 README](../water-quality/README.md) 原文）：派生只拷配置目录，页面当时还在旧布局 `.modu/pages/`、不属于拷贝范围，本目录的页面测试因此一度悬空；主目录把页面迁到 `.modu/specs/`（配置目录内）后，本目录的 **41/41 用例与主项目同绿**（`node --no-warnings scripts/modu.mjs test examples/water-quality-uat --report` 实测）。环境 = 配置目录的派生，这条边界就是它的注脚。

## 4. 主目录有、本目录没有的三样东西

| 缺的 | 为什么在主目录 |
|---|---|
| `envs.json` | 环境登记跟着源头走；本目录自己不再派生环境（表见[主目录拆解 §8](../water-quality/modu-directory.md)） |
| `proposals/` + `audit/` | ChangeSet 提案、评审、审计都在主目录产生（治理演练四步见[§5](#5-演练在本目录留下的痕迹已清除语义在此)与[主目录拆解 §9](../water-quality/modu-directory.md)）；apply 的**落点**才轮到本目录 |
| `.data/` | PGlite 运行时数据不随环境派生（环境不隔离业务数据，靠种子/备份/晋升同步——本案例无真表，主目录的 `.data/app` 也是空的） |

## 5. 演练在本目录留下的痕迹（已清除，语义在此）

`cs-20261106-governance-drill` 的 `apply --target uat` 曾把 `.modu/specs/drill-note.json` 写进本目录（`.applied` 回执：`created: true`、backup 为 null、afterHash sha256:edc6…），随后的 `modu change rollback` 按「新建文件回滚即删除」把它清掉了——所以本目录现在的 specs 与主目录完全一致。这正是 UAT 落点语义的一次实证：**写 uat、回滚也回 uat，主目录全程不动**。

## 6. 对照阅读索引

主文档逐节讲的文件，本目录状态与阅读入口：

| [主目录拆解](../water-quality/modu-directory.md) | 讲什么 | 本目录 |
|---|---|---|
| §2 | project.json 逐字段 | 一致（除 id/name，见 §2） |
| §3 | rules.json 3 条规则 | 逐字节一致 |
| §4 | commands.json 2 条命令与插槽 | 逐字节一致 |
| §5 | machines.json 状态机 | 逐字节一致 |
| §6 | integrations.json 出向集成 | 逐字节一致 |
| §7 | specs/ 两个页面 | 逐字节一致 |
| §8 | envs.json 环境登记 | **不在本目录**（见 §4） |
| §9 | proposals/ 治理演练留痕 | **不在本目录**（演练落点痕迹见 §5） |
| §10 | tests/ 10 工件 41 用例 | 逐字节一致；可独立跑（见 §7） |
| §11 | .data/ 与 audit/ | **不在本目录**（见 §4） |

## 7. 自己动手核对

```bash
# 逐文件比对（除 project.json 应报差异外，其余应全部一致）
diff /path/to/modu/examples/water-quality/.modu/project.json \
     /path/to/modu/examples/water-quality-uat/.modu/project.json
diff -r /path/to/modu/examples/water-quality/.modu/tests \
        /path/to/modu/examples/water-quality-uat/.modu/tests

# UAT 副本独立跑测试
node --no-warnings scripts/modu.mjs test examples/water-quality-uat --report
```
