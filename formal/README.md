# formal/ — TLA+ 模型与 TLC 引擎

双引擎中的 **TLA+ 侧**（另一个常跑引擎是 `scripts/formal/model-check.ts`，TS 编码、零依赖）。
语义基准：`packages/core/src/logic/command.ts`（business-logic.md §3.4 的命令管道）；规约见
[docs/formal/SEMANTICS.md](../docs/formal/SEMANTICS.md)。

## 文件

| 文件 | 内容 |
|---|---|
| `pipeline.tla` | 命令管道模型：双进程并发同幂等键全交错；不变量 INV-1..7（文件头有清单） |
| `pipeline-guarded.cfg` | Guard=TRUE（生产设计：数据库唯一约束兜底）——**必须零违反** |
| `pipeline-unguarded.cfg` | Guard=FALSE（去掉兜底）——**必须违反 Inv2**（模型自检：check-then-set 的洞可演示，否则模型错了） |
| `tla2tools.jar` | TLC v1.8.0（2026.10 build），来自 tlaplus/tlaplus monorepo releases，vendor 进仓库（可审计、可离线） |

## 运行

```bash
node scripts/formal/run-tlc.mjs        # 双跑 + 判定 + 清理残留；verify:formal 的 TLC 组成
```

前置：JRE 21+。`run-tlc` 按 **JAVA_HOME → PATH → `~/tools/jdk-*`** 顺序探测（本机约定位置，
不打用户 dotfiles）；前置缺失默认 **FAIL**，`MODU_TLC_OPTIONAL=1` 显式降级为 SKIP（退出码 3）。

## 双引擎实测（2026-10-30）

- guarded：TLC 穷举 **125 个 distinct 状态**（深度 21）、零违反——与 TS 引擎的 125 状态**逐个一致**；
- unguarded：TLC 如期报 `Invariant Inv2_AtMostOneRow is violated`（应用层幂等索引 check-then-set 的洞）；
- TLC 真跑曾抓出 4 个 TLA+ 手写错误：漏 `Invoke` 动作（Init 即死锁被 CHECK_DEADLOCK FALSE 吞掉）、
  `Guard =>` 写进不变量造成空真、`rows` 用集合建模掩盖同键双写（集合去重 ≠ 物理行）、
  UNCHANGED 与分支内赋值矛盾（动作被静默禁用）。**这正是保留第二引擎的理由：两个引擎都同意，模型才可信。**
