# 调研：Retool（retool-cli）对 modu 的借鉴意义

调研时间：2026-10 · 结论：**借鉴意义很大，但最大的价值是一条反直觉信号，而不是具体的命令设计。**

> 状态：📦 **历史调研快照（2026-10）**｜仅作历史快照，勿照抄：文中「modu 现状」描述的是 2026-10 前的代码状态，已大面积失效；现行能力以 [requirements/platform-capability-matrix.md](../requirements/platform-capability-matrix.md) 与 [AGENTS.md](../../AGENTS.md) 为准。

---

## 一、先纠正一个前提

你给的 [`tryretool/retool-cli`](https://github.com/tryretool/retool-cli) 是 **Retool Classic CLI**，
官方已明确标注弃用：**2027-03-01 从云实例移除，2027 Q2 stable 版本移除**
（[Classic CLI 参考](https://docs.retool.com/classic-apps/reference/retool-cli)）。

Retool 现在主推的是**面向 AI 应用构建的新 CLI**（`@tryretool/cli`），
配套 [Source Control](https://docs.retool.com/source-control/quickstart) 与
[新 app builder](https://docs.retool.com/build/apps/guides/create/cli)。
所以要研究的是这条新路线，经典 CLI 主要提供"命令面设计"和"弃用教训"两方面的信息。

---

## 二、最大的信号：Retool 自己从"拖拽优先"转向了"代码优先 + agent harness"

新 CLI 的原文定位（[docs](https://docs.retool.com/build/apps/concepts/cli)）：

> "build, manage, and publish **Retool-native React apps** from the command line and with the help of
> your chosen code development agent harness, like Claude Code or Codex."

配套事实：

| 事实 | 出处 |
| --- | --- |
| 新 CLI 面向 **React 应用**，可 `import a React app from another tool`、可 `convert a classic app to a React-based app` | CLI concepts / how-to |
| 代码**在本地编写与校验**，`retool check` / `retool start`（watch 校验循环）在本地跑，**不消耗 AI 额度** | CLI how-to |
| 随 CLI 附带**两个 skill 文件**：`retool-cli`（怎么跑 CLI）与 `retool-ready`（怎么写合法 Retool app、文件结构、严格类型检查） | CLI concepts |
| 同时提供 **MCP server**，但官方明确区分 CLI 与 MCP 的适用场景 | CLI concepts / Build from anywhere |
| 经典拖拽式 apps 被标注为 `Classic apps`，新开发集中在新 builder | 各页顶部提示 |

**对 modu 的意义**：我们没做画布式编辑器、直接走"声明式 DSL + 生成器 + 手写 feature"，这个选择被行业头部**事后验证**了。
Retool 花了数年把拖拽式产品迁移到 React 代码优先，而 modu 一开始就在这条路上。

---

## 三、最值得借鉴的 7 条

### 1. CLI 是首等接口，MCP 是补充（不是反过来）

- **Retool**：`init / clone / check / start / push / preview / publish / pull / checkout` 构成完整开发闭环；
  agent harness 通过 CLI 工作，MCP 只是另一条通道。
- **modu 现状**：只有 UI；AI 通道在路线图 P4，且原计划是 manifest + HTTP/MCP 工具。
- **建议**：把 `modu` CLI 提到 P4 之前，并**先做 CLI 再做 MCP**。理由：CLI 天然同时服务人、agent、CI，
  且不需要长驻服务；MCP 是"再包一层"。

```
modu auth login --host <modu.example.com>   # 或 --device 免浏览器
modu init my-app                            # 落地 apps/<id>/{manifest,pages/*}.json
modu grow --datasource pg --schemas ia_csc  # 从数据源生长（= 我们的 growApp）
modu check                                  # 本地校验 PageSpec/AppManifest（确定性、零成本）
modu dev                                    # 本地预览（含 embed 预览地址）
modu push --wait                            # 生成 preview URL
modu publish                                # 版本化发布（权限校验 + 审批）
modu pull / modu checkout <branch>          # 与团队/UI 侧改动同步
modu skill install                          # 安装 agent skills
```

### 2. 两个 skill 文件：一个教"怎么用工具"，一个教"怎么写对的产物"

- **Retool**：`retool-cli` + `retool-ready`，让 agent 不必记住全部命令与格式约定。
- **modu 现状**：DSL 只在代码里，agent 需要靠读源码猜。
- **建议**：`modu skill install` 产出两份 skill：
  ① modu-cli（认证/命令/排错）；② modu-ready（AppManifest/PageSpec 的字段、约束、常见错误、如何用 `modu check` 自证）。
  这是"配合 AI agent 快速开发"最直接的落地物，成本远低于做 MCP。

### 3. 本地校验闭环 = 零成本 + 快反馈

- **Retool**：本地校验不产生服务端开销与 AI 额度消耗；`retool start` 常驻 watch。
- **modu 现状**：**已经有比 Retool 更好的基础** —— `growApp()` 是纯函数、有确定性指纹（`4c898297`）、
  有 `diffSchemas()` 漂移检测。这些天然就是 `modu check` 的内核。
- **建议**：`modu check` 做三件事：① PageSpec/AppManifest 的 Schema 校验；② 与数据源现状做漂移比对（增量报告）；
  ③ 指纹一致性（生成物是否被人手改过 → 提示应写进 overrides）。**这是当前投入产出比最高的一项**。

### 4. 配置进 git，走 PR 评审，靠 revert 回滚

- **Retool**：Source Control 是产品级能力 —— 保护 app/query/resource/theme → 分支 → PR →
  merge 自动部署 → Deployment Dashboard → 回滚即 revert commit。
- **modu 现状**：配置在浏览器 localStorage，**无法评审、无法回滚、无法多人协作**（我在架构文档里列为 P5）。
- **建议**：`ConfigSource` 的**第一实现应该是"文件系统 + git"**，而不是 HTTP 后端。
  这也顺便解决多应用隔离问题：`apps/<appId>/{manifest.json, pages/*.json, overrides/*.json}`。
  与 Retool 不同的是：我们不需要自建 git 同步面板，交给开发者用现成 git 即可。

### 5. launcher / core 版本分离 + 多 host

- **Retool**：CLI launcher 从 npm 装（独立版本），认证时把 core 更新到与实例匹配的版本 →
  一次安装可连多个不同版本的实例；host 解析顺序 `--host` > `RETOOL_HOST` > 默认；
  app 目录内用 `.retool/app.json` 钉住 host。
- **modu 对映**：`.modu/app.json` 钉住 `{ host, appId, dataSource }`；
  环境（dev/staging/prod）与多应用同源承载（`?app=`）都需要这种"当前上下文"文件。
- **建议**：`modu` CLI 与"modu 运行时"版本解耦，配置里记录 `schemaVersion` + 迁移函数（我们已有 `version: 1` 的底子）。

### 6. `push` → `preview` → `publish` 两态发布

- **Retool**：`retool push` 触发**预览构建**（`--wait` 拿 preview URL），
  `retool publish` 才正式发布且**强制权限校验与函数审批**。
- **modu 现状**：`EmbedModal` 直接拼 URL，没有预览/正式之分，没有版本。
- **建议**：`ShareSpec` 增加两态与不可变版本：
  `ShareSpec { id, page, params, readOnly, allowOrigins, status: "preview" | "published", version, pinnedAt }`，
  宿主用 `?v=<version>` 钉版本，回滚 = 切 version。

### 7. 从"文件/表格"起步的 scaffold

- **Retool Classic**：`retool scaffold --from-csv/--columns` 一次生成 app + table + workflow；
  `database --fromPostgres`、`--gendata --gpt`。
- **modu 对映**：`growApp` 从**真实库结构**生长，比 CSV 更直接；但缺"从 CSV/OpenAPI 文件起步"的入口。
- **建议**：`modu grow --from-csv <file>` / `--from-openapi <url>` 作为多数据源 adapter 的自然入口
  （正好复用我们计划中的 `rest-openapi` adapter）。

---

## 四、明确不要抄的 5 条（这才是 modu 的差异化）

### 1. 画布式布局序列化

Toolscript 里有逐页的 `.positions.json` / `.mobilePositions.json`（组件 x/y 坐标），官方标注
"autogenerated and **not designed to be human-readable**"。
modu 走"声明式 + 生成器"，一旦引入坐标就不再是种子而是画布产品。

### 2. "UI 生成即唯一真源、格式只可读不可写"

Retool 官方对 Toolscript 的原话（[docs](https://docs.retool.com/source-control/concepts/toolscript)）：

> "**Retool recommends you not modify Toolscript files directly**"、
> "not yet optimized for writing … lack of standard developer tooling, including linting, type-checking, and testing"。

也就是说：**连 Retool 自己的序列化格式都不是给人和 agent 写的**。
modu 必须反着做：DSL 人/agent 可写、有 JSON Schema、可 lint、可确定性重算（我们已有 fingerprint/drift）。
**"agent 可写的 DSL"就是 modu 相对 Retool 的核心差异点。**

### 3. 自研语法（YAML → 自研 RSX 的迁移代价）

Retool 从 YAML 序列化迁到自研 `.rsx`，并在 Q2 2025 stable 里**移除 YAML**，客户被迫迁移。
modu 不要发明新语法：用 **JSON + JSON Schema**（agent 最熟、工具链最全、diff 最稳）；
需要可读性时用约定（字段顺序、`$comment`、JSONC），而不是新语言。

### 4. Cookie / xsrfToken 认证

Classic CLI 要用户从浏览器 devtools 里抠 `xsrfToken`/`accessToken`。modu CLI 应该用
**API token + device code 登录**（新 CLI 已经改成 `--device`，说明这是共识）。

### 5. 每应用独立工程（`init` 要求空目录 + 独立 `pnpm install`）

Retool 一个 app 一个本地工程；modu 是 **manifest-scoped 多应用共享一份构建**。
两者各有取舍：Retool 的物理隔离更彻底（可独立依赖、独立发版），modu 的运维更轻（一次构建多应用）。
modu 不必抄，但要意识到代价：多应用共享依赖版本，升级要考虑兼容面。

---

## 五、对 modu 路线图的调整建议

原路线：`P0 契约 → P1 多数据源 → P2 宿主/发布 → P3 feature → P4 AI 通道 → P5 配置治理`

依据 Retool 的证据，调整为：

| 顺序 | 变化 | 理由 |
| --- | --- | --- |
| P0 契约 | 不变 | 仍是地基 |
| **P0.5 ConfigSource（文件+git）** | **提前**（原 P5） | Retool 证明"配置进 git + PR 评审 + revert 回滚"是产品级刚需；且它天然解决多应用配置隔离 |
| P1 多数据源 | 不变 | 需求 1 的硬核 |
| **P1.5 modu CLI + `modu check` + skills** | **提前**（原 P4 的一部分） | CLI 是人/agent/CI 三合一的通道；`modu check` 复用已有的 grow/fingerprint/drift，投入最小 |
| P2 宿主/发布 | 增强为 **preview/publish 两态 + 版本钉住** | 对齐 Retool 的 push/publish 语义 |
| P3 feature 插件化 | 不变 | 业务迭代与内核解耦 |
| P4 AI 通道 | 缩窄为 **MCP + manifest 导出**（CLI 与 skills 已前置） | 先有 CLI 与可校验 DSL，MCP 才不是空中楼阁 |
| P5 配置治理 | 剩余部分（HTTP 后端、多实例） | 优先级最低，先文件后服务 |

**一句话**：Retool 的借鉴价值不在"抄命令"，而在**它用真金白银试出来的顺序**——
本地校验闭环 → 配置进 git → 代码优先 → CLI 服务 agent；以及**它至今没做好的那一块**（可写的 DSL），正是 modu 的立身之处。

---

## 六、参考

- [Retool Classic CLI 参考（已弃用）](https://docs.retool.com/classic-apps/reference/retool-cli)
- [Retool CLI（新，AI 应用构建）](https://docs.retool.com/build/apps/guides/create/cli)
- [Retool CLI 概念：skills / 版本 / 多 host](https://docs.retool.com/build/apps/concepts/cli)
- [Source Control quickstart](https://docs.retool.com/source-control/quickstart)
- [Toolscript：Retool 的 app 序列化格式](https://docs.retool.com/source-control/concepts/toolscript)
- [tryretool/retool-cli（GitHub）](https://github.com/tryretool/retool-cli)
