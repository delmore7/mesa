# 命令面契约 v2（修订方案）

> 状态：📋 **提案**（2026-11-25）· 修订对象 [cli-surface.md](cli-surface.md)（不替换，加列 + 加节 + 改三处措辞）。
> 评估依据：该文档 §2.1/§2.2/§2.3/§14.1 + `scripts/verify-cli.mjs`（已迁 mesa-pro）的两个解析器
> + [scripts/modu.mjs](../../scripts/modu.mjs) 的 `commands` 表与 `repoScriptEntry` 守卫。
> 一句话：**命名扁平保留；把「动词 × 通道 × 载体 × 危险度 × 输出」写成可断言的契约。**

---

## 0. 三条判定（为什么值得改）

1. **表只有一维，但加一个动词要回答四个问题**：走不走 MCP、装不装得上、危不危险、输出是不是机器可读。
   现在只有「活动 / 动词 / 今天怎么调 / 状态」—— 于是新人加动词时会漏载体、漏 `--json`、自己发明危险度词汇。
2. **事实上的两级已经存在**：35 个动词里 12 个带子命令（`env` / `change` / `pack` / `api` / `model` /
   `apps` / `docker` / `platform` / `release` / `bindings` / `gap` / `admin iam`）。前 11 个是「资源 + 动作」，
   符合「一级命名空间」；只有 `admin iam` 是「类别 + 资源 + 动作」——`admin` 正是 §2.1 拒绝的活动分类层。
   `admin user` / `admin role` 一出现，第三级就按文档自己的逻辑长出来。
3. **§14.1 是全文最有价值的架构资产，却躺在「实施记录」里且没有门禁**。载体矩阵（repo / install / binary）
   是唯一能防「仓库能跑、装上就没了」的机制，等价于 capability negotiation；现在只靠人读。

---

## 1. 目标形状：§2.2 表扩成五维

表头改为 9 列（保留「活动」与「今天怎么调」）：

```
| 活动 | 动词 | 型态 | 危险度 | 载体 | 实现 | 输出 | 今天怎么调 | 状态 |
```

**列序契约（写进表头注释，门禁依赖它）**：
- `动词` 恒为**第 3 列**（`verify-cli` 按 `cells[2]` 解析动词）；
- `状态` 恒为**最后一列**（按 `cells.at(-1)` 读 ✅/🟡/📋）；
- 新增列一律插在两者之间。破坏这两条 = `verify:cli` 直接红。

**四个新列的枚举**（表头下方加图例，一段话）：

| 列 | 取值 | 判定规则 |
|---|---|---|
| 型态 | `oneshot` / `service` / `codegen` | 一次性动作 / 长驻进程 / 产出物（构建、导出、生成） |
| 危险度 | `read` / `propose` / `gated-write` / `destructive` | 只读 / 只写提案（必经人审） / 写配置带闸门（`--allow-apply` 等）/ 不可逆或改生产。**命名空间行用 `+` 表示子命令并集**（动词 cell 必须是 `<a\|b>` 形态，门禁断言） |
| 载体 | `R` `I` `B` 的集合（如 `R I B`、`R`） | repo / npm 安装态 / 二进制；**空集不允许** |
| 实现 | `O` / `S` / `O+S` | orchestrator(`modu.mjs`) / server 载体(`cli.ts`) / 一份实现两载体（`check`·`validate`·`test`·`pack`） |
| 输出 | `JSON` / `text` / `JSON+text` | 标 `JSON` 的必须支持 `--json` 且 stdout 纯数据（stderr 才给人） |

示例行（照抄进表即可）：

| 活动 | 动词 | 型态 | 危险度 | 载体 | 实现 | 输出 | 今天怎么调 | 状态 |
|---|---|---|---|---|---|---|---|---|
| 备份 | `modu backup` | oneshot | read | R I B | S | JSON+text | 同左 | ✅ |
| 数据包 | `modu pack apply` | oneshot | gated-write | R I B | O+S | JSON+text | 同左 | ✅ |
| 物料目录 | `modu catalog` | codegen | read | R I B | O | JSON | 同左 | ✅ |

---

## 2. §2.3 改成「不对称矩阵 + 差集断言」

现在写的是「能在 MCP 做一次的事，必须也能在命令行做一次，反之亦然」，紧接着四行「无」——**规则声称对称，
例外写在散文里**。这比写错还危险：后人会来「补全对称」，加上 `modu spec apply` 📋❌，正好绕过铁律 4。

改法：

- 表列改为：`能力 | MCP 工具 | 命令 | 对称性`，`对称性` 只允许 `对称` / `仅 MCP` / `仅命令`。
- 表下新增一句硬规则：**读 / 运行 / 运维对称；写仅 MCP（铁律 4）；不对称项必须显式标成「仅 MCP」，不许留空。**
- **解析契约**：MCP 工具名必须留在**第 3 列**（`verify-cli` 按 `cells[2]` 抓 `` `tool_name` ``）。改列序要同改 parser。
- 新断言（替代现在的「工具名存在性」单点检查）：dispatcher 独有的动词必须全部是 `read`/`service`/`codegen`；
  MCP 写类工具不得存在命令对应，除非该行显式标「仅 MCP」。

---

## 3. 新增 §2.4「载体契约」（从 §14.1 提升，§14.1 留指针）

- **定义**：每个动词声明可用载体集合；`R` 独有（repo-only）的动词在安装态必须**显式报错**，不许静默缺失
  ——先例是 `migrate` 的 `repoScriptEntry` 守卫，形态已有，推广即可。
- **门禁**：声明 `R` 独有 → 实现里必须出现 `repoScriptEntry(...)` 调用；声明含 `I` → 实现不得依赖
  `scripts/` 下的 repo 相对路径（否则装上就断）。
- **为什么提升**：这是全文唯一「防退化的架构规则」；命名风格会随人变，载体边界不会。

---

## 4. 命名迁移（三步，每步可回滚）

| 步 | 动作 | 理由 | 兼容 |
|---|---|---|---|
| **P1** | `modu admin iam <…>` → `modu iam <…>` 📋 | `admin` 是活动分类，违反 §2.1 自己的规则；且 `admin user/role` 会把第三级正式长出来 | 保留 `admin` 作 deprecated alias 一版，打印弃用提示 |
| **P2** | `catalog` / `prompt` / `skill` / `recipe` → `modu author <catalog\|prompt\|skill\|recipe>` 📋 | 四动词一个活动（导出作者用产物，都有 `--out`）；对 agent 是稳定误选源 | 四个旧动词留 alias，输出不变 |
| **P3** | 预留 `modu work` / `modu context` / `modu eval` 行 📋（`modu generate` 已按 P1b 落地为 server 载体动词） | 交付闭环、知识面与领域循环需要入口；按「资源 + 动作」合法（`generate`/`eval` 是动作不是类目，见 ai-harness 动词定名） | 先只登记 📋，实现另行立项 |

每步的硬约束：**dispatcher 与文档必须同一提交**（`verify:cli` 双向对拍 + `verify:docs` D6 会同时红）。
`iam` 迁移前先 `grep -rn "admin iam"` 全仓（AGENTS.md 命令表、插件文档、示例脚本），alias 覆盖一版再删。

---

## 5. 门禁改造（`verify:cli` 新增四段，按此顺序加）

```
A 列序与枚举
  动词=第3列、状态=最后一列；型态/危险度/载体/实现/输出 ∈ 枚举；载体非空
B 危险度 ↔ 参数一致性
  destructive：CLI 侧必须出现 --force 或 --confirm；MCP 侧 schema 必须有 confirm|allowDestructive|allowProd
  gated-write：CLI 侧必须有 --allow-apply 或等价开关
  read：CLI 侧不得出现写类开关（防「只读动词藏了个 --fix」）
C 通道不对称
  dispatcher 独有动词 ⊆ {read, service, codegen}；MCP 写工具无命令对应，除非该行标「仅 MCP」
D 载体
  R 独有 → 实现里 grep 到 repoScriptEntry；含 I → 实现不出现 "scripts/" 字面路径
```

现状差距（落地时先看这三条）：`--json` 只在部分动词上有且无断言；危险度词汇现在有五个
（`--allow-apply` / `--force` / `--fix` / `allowDestructive` / `allowProd`）；`modu help` 还没有 `--json`，
所以 C 段的差集断言需要先把 `modu help --json` 做出来（P1，半天）。

---

## 6. 分期与验收

| 期 | 交付 | 工时 | 验收（可跑的反例） |
|---|---|---|---|
| **P0** ✅ 2026-11-25 | §2.2 五维列 + 列序契约 · §2.3 不对称矩阵 · §2.4 载体契约（`REPO_ONLY` 守卫 + 集合双向对拍）· A/B/C/D 四段断言（`verify:cli` 7 → 11 项）。✅ 叶子粒度已拆（2026-11-25：`change`/`env`/`release`/`admin`/`apps`/`pack`/`api`/`model` 拆成 55 行，风险单值化） | 1–2 天（实际一轮） | 载体改空 → 红；输出含 JSON 但动词 cell 无 `--json` → 红；destructive 不在允许清单 → 红；命令列「无」却标「对称」→ 红；表里 R-only 与 `REPO_ONLY` 不一致 → 红 |
| **P1** | `modu help --json` + C/D 断言 + `iam` 迁移（含 alias） | 1–2 天 | `modu spec apply` 📋❌ 出现在文档或 dispatcher → 红；`migrate` 去掉 `repoScriptEntry` → 红 |
| **P2** | `author` 家族 + `work`/`context` 预留行 + 旧动词 alias 弃用提示 | 1 天 | 旧动词仍可用且输出不变；`modu author catalog` 📋 与旧输出逐字节一致 |

---

## 7. 明确不做

- 不引入 `dev|run|ops` 三级分类（§2.1 的三条理由保留，只把「已经这样了」降级成迁移成本说明）。
- 不改「写只走 MCP」。
- 不改载体策略（纯二进制）；不进 npm 源码态。
- **不建动词插件注册表**：动词是契约，不是扩展点；能注册就会长出第三套语义。
- 不把 §2.2 拆成多张表（多表 = 第二份真相，`verify:cli` 只能对拍一张）。

---

## 8. 风险与回滚

| 风险 | 对策 |
|---|---|
| 加列让 `verify:cli` 解析失败 | 列序契约写进表头；P0 提交必须带着门禁绿一起进 |
| `iam` 迁移打断插件/示例 | alias 一版 + 全仓 grep + 弃用提示；插件侧只需改调用字符串 |
| `author` 家族影响 `skill` 导出（dsh-plugin 版本契约） | 版本契约绑 `modu version` 而非动词名，不受影响；alias 期间双写文档 |
| 五维表看不过来 | 用短码 + 图例；宽度换信息密度，这是刻意的 |

回滚：删四列 + 删 §2.4 + 还原 §2.3 措辞，门禁的四段断言随之删除即可回到今天的状态。

---

## 9. 同步清单

| 文件 | 改动 |
|---|---|
| [cli-surface.md](cli-surface.md) | §2.1 理由重排；§2.2 加四列 + 图例 + 列序契约；§2.3 改不对称矩阵；新增 §2.4；§14.1 改为指向 §2.4 的指针 |
| `scripts/verify-cli.mjs`（已迁 mesa-pro） | 四段断言 + 列序注释（解析器本身不用改，只要列序契约成立） |
| [scripts/modu.mjs](../../scripts/modu.mjs) | `iam`、`author` 动词与 alias；`help --json` |
| [AGENTS.md](../../AGENTS.md) | 命令表若引用 `admin iam` 则同步 |
| [docs/README.md](../README.md) | cli-surface 行描述补「五维契约」 |

---

## 10. 一句话

三条边界（入口 / 通道 / 载体）都对，别动；**「两级扁平」不是第四条边界，是表达方式**。把 §2.2 从一维表
扩成五维表、把 §2.3 的例外从散文变成断言、把 §14.1 从记录提升为契约——这份文档就从「约定」升级成
「可断言的契约」，而它已经有的双向对拍纪律正好能兜住这次改动的全部风险。
