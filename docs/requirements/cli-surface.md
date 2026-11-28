# 命令面契约（CLI Surface）

> 状态：**P0 + P0.5 + P1 + P2 已实施（2026-11-12）**，npm 安装形态与命令面对拍门禁均已实测跑通（§12/§13）。
> `mcp` 进二进制已落地（§14 方案 D：独立 `modu-mcp` 二进制，2026-11-12）。
> `new` 保持仓库态/npm 态限定：它是工程脚手架，交付二进制的场景里不存在「建新工程」这个动作。
> 四项设计决策（§9）：`check` → `validate` 消歧 · `bin` 指构建产物 · 纲领命令区随 P0 改 · 不开写配置动词。
> P0.5 的三个取舍（§11.6）：**带** `modu-server/dist` · 产物与 `.ts` **并列** · 类型错误**修干净**。
> npm 发布纪律已章程化进 [AGENTS.md](../../AGENTS.md)（「npm 发布章程」节，2026-11-12）。
> 纲领依据：[AGENTS.md](../../AGENTS.md) 三层三端 · 铁律 10
> 上游原则：[app-integration-boundary.md](app-integration-boundary.md)（应用侧唯二通道）
> 关联：[ai-authoring.md](ai-authoring.md)（MCP 工具面）· [deployment.md](deployment.md)（部署与二进制）· [platform-stability.md](platform-stability.md)（契约不靠手抄）

> **2026-11-27 边界变更（2026-11-28 已实施基础切分）**：MCP 已迁入商业仓 `mesa-pro`（MESA Pro）；本仓的 `modu mcp` 只做启动器。
> 本文 §14 的载体描述是**迁移前现状**；迁移后以 [open-core-split.md](open-core-split.md) 为准。

## 0. 一句话

**modu 对应用侧只暴露一个命令：`modu <verb>`。MCP 服务是其中一个 verb（`modu mcp`），不是需要写死仓库路径的旁路脚本。**

`app-integration-boundary.md` §0 已经把「应用侧只通过 modu 二进制命令和 MCP 服务交互」写成了原则。
本文补的是那个原则缺的下半句：**命令面本身长什么样**。原则已立，命令面是虚的。

## 1. 为什么现在不够（五条实测缺口）

### 缺口 1：九类活动散在九个入口，`modu` 一词指三样东西

| 活动 | 今天的真实调用 |
|---|---|
| 建项目 | `npm run project:new -- --dir … --id … --title …`（`scripts/project-new.mjs`） |
| 启动 MCP | `node scripts/modu-mcp.mjs`（`scripts/modu-mcp.mjs`） |
| 研发：校验/物料/绑定槽位/提示词/生长/漂移 | `npm run modu -- check\|catalog\|bindings\|prompt\|grow\|drift`（`scripts/modu.mjs`） |
| 运行：serve/hub/cockpit | `npm run modu -- serve\|hub\|cockpit` → 转发 `modu-server/src/cli.ts` |
| 运维：备份/恢复/环境/变更/发布/IAM | `npm run modu -- backup\|restore\|env\|change\|release\|admin iam` |
| 多应用 | `npm run apps -- start\|stop\|status`（`scripts/modu-apps.mjs`） |
| 平台起停 | `npm run platform` / `npm run start`（`scripts/modu-platform.mjs`） |
| 容器 | `npm run docker -- build\|up`（`scripts/modu-docker.mjs`） |
| 能力分发 | `npm run skill:export`（`scripts/modu-skill.mjs`） |

而 `modu` 这个词在仓库里指三个不同的东西：`npm run modu`（落到 `scripts/modu.mjs`）、
`node modu-server/src/cli.ts`（`cli.ts:2` 自称「modu 可执行文件入口」）、打包产物 `dist/modu.mjs`
与 `./modu-<platform>`。哪些动词归哪个入口，只有读过源码的人知道。

`scripts/modu.mjs:21-23` 的注释已经自承这件事的代价：它加转发层的原因就是
「AGENTS.md 的运维命令表写的是 `npm run modu -- backup …`，而本文件的 commands 表里没有 backup
—— 抄下文档就撞『未知命令』」。**靠转发层去追文档，说明命令面本身没有单一事实源。**

### 缺口 2：MCP 是唯一不能被命令启动的核心能力

文档目前教应用侧这样接入（[ai-authoring.md](ai-authoring.md) §「MCP 服务」）：

```json
{ "mcpServers": { "modu": { "command": "node", "args": ["<repo>/scripts/modu-mcp.mjs"] } } }
```

`<repo>` 意味着装机方必须知道 modu 仓库装在哪。而同一份《交互边界》§1 又把 MCP 定义为
「应用侧 agent 的**唯一**写配置通道」。于是最该被命令调用的东西，恰恰是唯一不能的 ——
`modu-server/src/cli.ts` 的分支表里没有 `mcp`，二进制产物更不会有。

### 缺口 3：装不出 `modu` 命令

根 `package.json` 的 `bin`、`files`、`engines` 三个字段全缺（版本 `0.1.0`）。
`npm i -g` 与 `npx` 都装不出 `modu`；`files` 缺失还会让发布包把 `docs/`（68 张 png）、
`formal/`、`examples/` 一起带走。

产物侧反而是有基础的：`build:server`（bundle）、`build:binary`（bun 单文件 × 三平台）、
`Dockerfile`。**有 `.exe`，没有可以被 `npm install` 装上的命令。**

### 缺口 4：`modu check` 一词两义，纲领自己承认了

`AGENTS.md:665-666` 原文：

> `modu check` 有歧义：scripts/modu.mjs 的 check 是 PageSpec 校验，cli.ts 的 check 是交付态项目自检

两个 `check` 语义完全不同（一个校验单个 spec 文件的契约，一个跑项目的 system/theme/datasources/逻辑四键自检），
却共用一个动词。本文 §3 给消歧方案。

### 缺口 5：二进制的命令面从未被验证过

`scripts/verify-binary.mjs` 只断言两个子命令：默认 `serve`（:114）与 `hub`（:143）。
`cli.ts` 里另有 `check` / `admin` / `backup` / `restore` / `env` / `cockpit` / `release` / `change` 八个分支，
在二进制态**没有任何门禁覆盖**。而 [app-integration-boundary.md](app-integration-boundary.md) §1 术语表
写的是「子命令 `serve` / `hub` / `check` 等」—— 这句比实现宽，属于文档与实现不符。

## 2. 命令面：一个入口，两级扁平

### 2.1 设计取舍

**只做 `modu <verb>` 两级，不造 dev|run|ops 三级。** 三条理由：

1. 现有文档口径（`npm run modu -- backup`）、`verify:docs` 的 D6 对拍、`scripts/modu.mjs` 的转发表，
   都已经按扁平形状写死；加一层要同时改三处，收益只是好看。
2. 活动分类对**调用方**没意义：应用侧 agent 想的是「备份」，不是「运维 → 备份」。多一层就是多一次猜。
3. 扁平才能让「动词 ↔ MCP 工具」一一对齐，见 §2.3。

**入口唯一，实现不合并。** `scripts/modu.mjs` 作为唯一 dispatcher，每个动词 `await import` 对应实现
（例外：`check` / `validate` / `test` 转发 server 载体的同一份实现——一份实现两个载体，
`validate`/`test` 自 L53 起安装态可用，见 §14.1 与 §3.2）。
这样 `modu.mjs` 起得快的原设计（只依赖 `packages/core`，不拉 PGlite）保持不变，
`cli.ts` 的 PGlite 与整条服务端栈只在 `serve` / `hub` / `backup` 等分支才加载。

### 2.2 动词总表

状态：**✅** 已在且可用 · **🟡** 能力已在、入口待迁入 · **📋** 新增 · **⚠️** 需消歧

**列序契约（门禁依赖，改列序=改门禁）**：`动词` 恒为**第 3 列**（`verify:cli` 按 `cells[2]` 解析）、
`状态` 恒为**最后一列**；新增列一律插在两者之间。

**五维含义**：

| 列 | 取值 | 判定 |
|---|---|---|
| 型态 | `oneshot` / `service` / `codegen` | 一次性动作 / 长驻进程 / 产出物（构建、导出、生成） |
| 危险度 | `read` / `propose` / `gated-write` / `destructive` | 只读 / 只写提案（必经人审） / 写配置带闸门 / 不可逆或改生产 |
| 载体 | `R` `I` `B` 的组合 | repo / npm 安装态 / 单文件二进制；**空集不允许** |
| 实现 | `O` / `S` / `O+S` | `scripts/modu.mjs` / `modu-server` 载体 / 一份实现两载体 |
| 输出 | `JSON` / `text` / `JSON+text` | 标 `JSON` 的必须支持 `--json` 且 stdout 纯数据 |

**命名空间行的危险度用 `+` 表示子命令并集**（如 `read+destructive`）；此类行的动词 cell 必须是
`<a\|b>` 形态——这条由门禁断言，防止拿 `+` 糊过一个单命令动词。

| 活动 | 动词 | 型态 | 危险度 | 载体 | 实现 | 输出 | 今天怎么调 | 状态 |
|---|---|---|---|---|---|---|---|---|
| 型态 | `oneshot` / `service` / `codegen` | 一次性动作 / 长驻进程 / 产出物（构建、导出、生成） |
| 危险度 | `read` / `propose` / `gated-write` / `destructive` | 只读 / 只写提案（必经人审） / 写配置带闸门 / 不可逆或改生产 |
| 载体 | `R` `I` `B` 的组合 | repo / npm 安装态 / 单文件二进制；**空集不允许** |
| 实现 | `O` / `S` / `O+S` | `scripts/modu.mjs` / `modu-server` 载体 / 一份实现两载体 |
| 输出 | `JSON` / `text` / `JSON+text` | 标 `JSON` 的必须支持 `--json` 且 stdout 纯数据 |
| 环境自检 | `modu doctor [--json] [--ai [--project <dir>]]` | oneshot | read | R I | O | JSON+text | 同左（`--ai`：查 AI 燃料不发请求，齐全才发一条 ping 测连通） | ✅ |
| **启动 MCP** | `modu mcp [--allow-apply] [--http-port <n>]` | service | read | R I | O | text | 同左（`node scripts/modu-mcp.mjs` 仍可用） | ✅ |
| **建项目** | `modu new <dir> --id <id> --title <标题> [--dry] [--json]` | oneshot | gated-write | R I B | O+S | JSON+text | 同左 | ✅ |
| 校验 | `modu validate <file\|dir> [--kind spec\|page\|menu\|datasource\|model\|logic] [--json]` | oneshot | read | R I B | O+S | JSON+text | 同左（PageSpec + 菜单/数据源/模型/逻辑 bundle；L53 实现收敛 server 载体，安装态可用） | ✅ |
| 物料目录 | `modu catalog [--json]` | codegen | read | R I B | S | JSON+text | 同左（catalog 进 server 载体，安装态可用） | ✅ |
| LLM 提示词 | `modu prompt` | codegen | read | R | O | text | `npm run modu -- prompt` | ✅ |
| 接数据源生长 | `modu grow [--schemas a,b]` | codegen | gated-write | R | O | text | `npm run modu -- grow` | ✅ |
| 漂移检测 | `modu drift` | oneshot | read | R | O | text | `npm run modu -- drift` | ✅ |
| spec 测试 | `modu test [--report] [--json]` | oneshot | read | R I B | O+S | JSON+text | 同左（L53 实现收敛 server 载体，安装态可用；`scripts/dsl-test/cli.ts` 仍是仓库直跑入口，verify:dsl 打它） | ✅ |
| 领域循环 | `modu generate --project <dir> --prompt <需求> [--rounds 6] [--dry-run] [--json]` | oneshot | propose | R | S | JSON+text | 同左（燃料 flag→env→`.modu/ai.json`；`--dry-run` 零网络；只产提案，应用仍走人审/ChangeSet） | ✅ |
| spec 迁移 | `modu migrate <args>` | oneshot | gated-write | R | O | text | `npm run modu -- migrate` | ✅（安装态不可用，repoScriptEntry 显式报错） |
| 外部工作流表单 | `modu compile-workflow <def.json> [--out]` | codegen | read | R | O | text | 无 npm 别名 | ✅ |
| 前端构建 | `modu build --project <dir> --dist <workbench dist> [--out <dir>] [--server <url>] [--json]` | codegen | read | R I B | S | JSON+text | 同左（`--dist` 提供 workbench 壳；浏览器静态包与配置内联） | ✅ |
| 服务端 | `modu serve [--project <项目目录>] [--dist <目录>]` | service | read | R I B | S | text | `npm run modu -- serve` | ✅ |
| 本地 hub | `modu hub --project <dir> [--port] [--dist]` | service | read | R I B | S | text | `npm run modu -- hub` | ✅ |
| 驾驶舱 | `modu cockpit --project <dir> [--port 5190]` | service | read | R I B | S | text | `npm run modu -- cockpit` | ✅ |
| 交付态自检 | `modu check --project <dir> [--fix]` | oneshot | read | R I B | O+S | text | 同左（不带 --project 显式报错） | ✅ |
| 备份 | `modu backup` | oneshot | read | R I B | S | text | 同左 | ✅ |
| 恢复（破坏性） | `modu restore` | oneshot | destructive | R I B | S | text | 同左 | ✅ |
| 派生环境 | `modu env <create\|list>` | oneshot | read | R I B | S | text | `npm run modu -- env` | ✅ |
| 派生环境 | `modu env promote` | oneshot | destructive | R I B | S | text | `npm run modu -- env` | ✅ |
| 变更集 | `modu change <list\|show> [--json]` | oneshot | read | R I B | S | JSON+text | `npm run modu -- change` | ✅ |
| 变更集 | `modu change verify [--json]` | oneshot | propose | R I B | S | JSON+text | `npm run modu -- change` | ✅ |
| 变更集 | `modu change <apply\|rollback> [--json]` | oneshot | destructive | R I B | S | JSON+text | `npm run modu -- change` | ✅ |
| 工作项 | `modu work <start\|list\|show\|attention> [--json]` | oneshot | propose | R I B | S | JSON+text | 同左（写 `.modu/workitems/`；状态派生自关联提案，不落盘） | ✅ |
| 基准评估 | `modu eval [--tasks <file.json>] [--dry-run] [--json] [--model <id>]` | oneshot | read | R | S | JSON+text | 同左（离线真模型；`--dry-run` 零网络列任务；不进 CI） | ✅ |
| 发布记录 | `modu release show` | oneshot | read | R I B | S | text | `npm run modu -- release` | ✅ |
| 发布记录 | `modu release note` | oneshot | gated-write | R I B | S | text | `npm run modu -- release` | ✅ |
| IAM 写入 | `modu admin iam <get\|validate>` | oneshot | read | R I B | S | text | `npm run modu -- admin iam` | ✅ |
| IAM 写入 | `modu admin iam <set\|migrate>` | oneshot | destructive | R I B | S | text | `npm run modu -- admin iam` | ✅ |
| 多应用编排 | `modu apps <check\|status>` | oneshot | read | R I | O | text | 同左（`npm run apps` 仍可用） | ✅ |
| 多应用编排 | `modu apps <init\|add\|start\|stop>` | service | gated-write | R I | O | text | 同左（`npm run apps` 仍可用） | ✅ |
| 容器 | `modu docker <build\|up>` | oneshot | gated-write | R I | O | text | 同左（`npm run docker` 仍可用） | ✅ |
| 平台起停 | `modu platform <up\|status\|stop>` | service | gated-write | R I | O | text | 同左（`npm run platform` 仍可用） | ✅ |
| 能力分发 | `modu skill [--out]` 📋（已迁 mesa-pro） | codegen | read | R I | O | text | 同左（`npm run skill:export` 随 MCP 迁 Pro） | ✅ |
| 数据包 | `modu pack <validate\|show\|list\|plan>` | oneshot | read | R I B | O+S | text | 同左（任务卡 O 第 1 步起**实现收敛 server 载体，安装态/二进制可用**；仓库态 `scripts/modu-pack.mjs` 是同一实现的 thin wrapper；MCP 面 `pack_validate`/`pack_apply`） | ✅ |
| 数据包 | `modu pack <disable\|enable>` | oneshot | gated-write | R I B | O+S | text | 同左（任务卡 O 第 1 步起**实现收敛 server 载体，安装态/二进制可用**；仓库态 `scripts/modu-pack.mjs` 是同一实现的 thin wrapper；MCP 面 `pack_validate`/`pack_apply`） | ✅ |
| 数据包 | `modu pack <apply\|upgrade\|rollback\|remove>` | oneshot | destructive | R I B | O+S | text | 同左（任务卡 O 第 1 步起**实现收敛 server 载体，安装态/二进制可用**；仓库态 `scripts/modu-pack.mjs` 是同一实现的 thin wrapper；MCP 面 `pack_validate`/`pack_apply`） | ✅ |
| 绑定槽位 | `modu bindings <list\|describe\|export>` | oneshot | read | R I | O | text | 同左 | ✅ |
| 版本 | `modu version [--json]` / `modu --version` | oneshot | read | R I B | O+S | JSON+text | 同左 | ✅ |
| 缺口台账 | `modu gap <list\|report> [--json]` | oneshot | read | R I B | S | JSON+text | 同左（gap 进 server 载体，安装态可用） | ✅ |
| 模型→页面 | `modu scaffold --project <dir> --model <id>` | codegen | gated-write | R | O | text | 同左 | ✅ |
| 弃用登记 | `modu deprecations [--json]` | oneshot | read | R I | O | text | 同左 | ✅ |
| 指标快照 | `modu metrics [--json]` | oneshot | read | R I | O | JSON+text | 同左 | ✅ |
| 页面配方 | `modu recipe <file> [--out]` | codegen | read | R | O | text | 同左 | ✅ |
| 对外 REST | `modu api <check\|openapi\|clients>` | codegen | read | R I B | S | text | 同左（公开 REST 面：形状校验 / OpenAPI 产物 / 调用方清单 / 带 client 实调；L156 落地） | ✅ |
| 对外 REST | `modu api call` | oneshot | gated-write | R I B | S | text | 同左（公开 REST 面：形状校验 / OpenAPI 产物 / 调用方清单 / 带 client 实调；L156 落地） | ✅ |
| 项目模型 | `modu model get` | oneshot | read | R I B | S | text | 同左（模型 DSL：读库现状 / apply 模型变更 / 迁移到 DSN） | ✅ |
| 项目模型 | `modu model <apply\|migrate>` | oneshot | gated-write | R I B | S | text | 同左（模型 DSL：读库现状 / apply 模型变更 / 迁移到 DSN） | ✅ |
| 帮助 | `modu help` / `modu --help` | oneshot | read | R I B | O+S | text | 同左 | ✅（L54 起进 server 载体：安装态可用） |

### 2.3 命令与 MCP 工具是一张皮的两面（不对称矩阵）

铁律 10 的「唯二通道」不是两条独立通道，是**同一批能力的两张传输面**：MCP 走 stdio JSON-RPC
（给 agent 内的模型直接调），命令走进程调用（给 CI、脚本、其他系统、以及 agent 的 shell 工具调）。

**规则（不是对称，是不对称）**：

- 读、校验、运行、运维类：**必须两面都有**——`modu <verb>` ↔ 对应 MCP 工具，一一对齐；
- **写配置类：只有 MCP，没有命令动词**（铁律 4）。这里刻意不对称：MCP 工具带校验闸门、写前备份与审计，
  开一个命令写入口就等于开第二套语义；
- 不对称项**必须显式标「仅 MCP」**，不许留空——留空会让后人以为「该补但还没补」，然后真的去补一个
  `modu spec apply` ❌（规划中也要先过本表），把铁律 4 的闸门绕过去。

| 能力 | MCP 工具 | 命令 | 对称性 |
|---|---|---|---|
| 建项目 | `project_create` | `modu new` | 对称 |
| 起停/构建项目 | `project_serve` / `project_stop` / `project_build` | `modu hub` / `modu serve` / `modu build` | 对称（build 需 `--dist`） |
| 校验页面 spec | `validate_spec` | `modu validate` | 对称 |
| 列/读 spec | `list_specs` / `get_spec` | `modu catalog`（物料）+ 直读 `.modu/specs/` | 对称 |
| 修复指令（错误→修法） | `repair_turn` | 无 | 仅 MCP |
| 上下文记忆（建议性知识） | `context_remember` / `context_get` / `context_bootstrap` / `context_lint` / `context_review` | 无 | 仅 MCP |
| 写 spec | `submit_spec` / `spec_apply`（`--allow-apply`） | 无 | 仅 MCP |
| 改菜单/数据源 | `menu_replace` / `datasource_upsert` | 无 | 仅 MCP |
| 改逻辑/调度/模型/种子 | `logic_apply` | `modu logic apply`（rules/machines/commands/integrations） | 部分（调度/模型/种子仍无 CLI） |
| 提案 | MCP `submit_spec` / `submit_requirement` | `modu proposal submit` / `modu requirement submit` | 对称（提案不应用配置） |
| 工作项（交付闭环锚点） | `work_create` / `work_list` / `work_attach` | `modu work start` / `list` / `show` / `attention` | 对称 |
| 拿能力说明 | `get_skill` | `modu skill` 📋（已迁 mesa-pro） | 对称 |
| 项目信息 | `project_info` | `modu check --project`（部分重叠） | 对称 |

> **`repair_turn` 为什么没有命令对应**：它是**宿主专用工具面**（agent 会话在 stdio 里逐轮调用），
> 零网络零 LLM 查表；命令面要同一能力就是从 `validate` 的报错里读，不需要再包一个动词。
> 这是「仅 MCP」里唯一与写通道无关的一条，标注理由防误读。

> **写配置不提供命令动词，这是刻意的。** 命令面只做「读、校验、运行、运维」，写入一律收在 MCP 工具里。
> 若将来要开命令写入口，必须与 `spec_apply` 同门禁、同备份、同审计，不能是第三条通道。

### 2.4 载体契约（命令面）

> 从 §14.1 提升：§14.1 管 **MCP 工具面**的载体分级（`__MODU_MCP_CARRIER__`），本节管 **命令面**。

**定义**：§2.2 的每一行在 `载体` 列声明可用载体（`R` repo / `I` npm 安装态 / `B` 单文件二进制）。
声明 `R` 独有的动词**在非仓库态必须显式拒绝**，不许以 `MODULE_NOT_FOUND` 冒出来——那会被当成
「安装坏了」去排查，而实际是设计边界。

**机制**：dispatcher 维护 `REPO_ONLY` 集合，启动早段检查；命中就打印边界说明（用哪条命令替代）
并以退出码 1 结束。与既有 `repoScriptEntry`（单个 `.ts` 入口的守卫）**同一条纪律、两层防御**：
集合负责「说清楚」，守卫负责「兜住漏网的路径」。

**门禁**：表里 `载体` 只含 `R` 的动词集合必须**等于** dispatcher 的 `REPO_ONLY` 集合（双向）——
新增一个 repo-only 动词却忘了登记，或者登记了却悄悄变成安装态可用，两边都会红。

## 3. 关键设计：`modu mcp` 与 `check` 消歧

### 3.1 `modu mcp` 的四条硬约束

**① stdout 纯净。** MCP 走 stdio 按行分帧的 JSON-RPC 2.0，协议消息占用 stdout
（`modu-mcp.mjs:20`）。dispatcher 里任何 stdout 输出 —— 欢迎语、彩色提示、`C.dim()` 之类的装饰 ——
都会插进协议帧让客户端解析失败。所以 `mcp` 分支必须**完全绕过 dispatcher 的一切输出设施**，
日志一律 stderr。这条要有门禁，不能只靠自觉（见 §6）。

**② 项目绑定解析顺序沿用现状**，不改语义：`MODU_PROJECT_DIR` → 从 cwd 向上找 `.modu/project.json`
→ 未绑定（退化为只读提案目录，不报错）→ `project_create` 成功后重绑定。

**③ `--allow-apply` 保持显式开关**（`modu-mcp.mjs:66`），默认关闭，spec 仍走 `submit_spec` 提案制（铁律 4）。
环境变量 `MODU_MCP_ALLOW_APPLY=1` 等价，回滚 = 去掉开关。

**④ 应用侧配置从写死路径改为命令。** 这是本方案对应用侧最直接的实际收益：

```jsonc
// 现在
{ "command": "node", "args": ["<repo>/scripts/modu-mcp.mjs"] }

// 之后
{ "command": "modu", "args": ["mcp"] }
```

`modu` 在 PATH 上即可，仓库装在哪与调用方无关。这条同时解掉缺口 2 与缺口 3。

> **前提已达成（2026-11-12）**：装机方写 `{"command":"modu","args":["mcp"]}` 即可。
> P0.5 曾以源码态 npm 包兑现（`verify:install` 实测 22 个工具）；现随发布形态改为**纯二进制**（§4.0）
> 由 `modu-platform` wrapper 拦截 `mcp` 动词直达 `modu-mcp` 二进制承载，`verify:npm` 实测同口径。

### 3.2 `check` 消歧：`validate` 校验单件，`check --project` 自检交付态

两个 `check` 的区别不是命名问题，是**作用对象不同**：

| | 校验对象 | 判据 | 归属 |
|---|---|---|---|
| `modu validate <file\|dir> [--kind …]` | 页面 spec / 菜单 / 数据源 / 模型 / 逻辑 bundle JSON | `validateSpec` + contracts/validateBundle（同一份） | 研发期 |
| `modu check --project <dir>` | 整个交付态项目 | system / theme / datasources / 逻辑四键 | 交付前 |

`validate` 只做一件事且名字就是它做的事；`check` 带 `--project` 才是项目级。这样一词一义，
不需要调用方记住「哪个 check 是哪个」。

**不带 `--project` 的 `modu check` 一律报错并提示两个候选**，不做静默兜底 ——
歧义期最坏的结果是「跑错了检查但都返回 0」。

迁移代价（必须同步，否则门禁红）：`AGENTS.md:654` 的 `npm run modu:check`、
`verify:check` 与其他文档里的 `npm run modu -- check`（PageSpec 语义）都要改口径。

## 4. 发布形态

### 4.0 当前形态：纯二进制 npm 分发（2026-11-12 起）

**发布载体是 `npm/` 发布目录，包里只有二进制，零源码**（用户指令：仅发布二进制命令，不发布无关的代码）：

| 包 | 内容 | 角色 |
|---|---|---|
| `modu-platform`（`npm/cli`） | CJS wrapper `bin/modu.js` + README + LICENSE | 唯一 bin：`modu`；`optionalDependencies` 按平台分发；`npx modu-platform` 可用 |
| `modu-platform-darwin-arm64` / `-linux-x64` / `-windows-x64` | modu + modu-mcp 双二进制 | os/cpu 门控，装哪个平台只下哪个（esbuild 式） |

构建链：`npm run build:npm`（workbench 壳产物重建（内嵌用，L51）→ esbuild 双 bundle → bun compile
三平台双产物 → 拷贝进 `npm/<dir>/` → 根版本同步四包 →
主包 optionalDependencies 按实际产物重写）。安装态门禁：`verify:npm`（四包 pack 零源码断言 → 干净目录安装 →
wrapper 冒烟 → hub 内嵌壳起站（仓库路径零出现，L51）→ `modu mcp` 完整协议面）。wrapper 在 npm 态拦截 `mcp` 动词直达 `modu-mcp` 二进制，
`{"command":"modu","args":["mcp"]}`（§3.1④）真正起 stdio 服务。

裸名 `modu` 在 registry 已被第三方占坑（0.0.0 死包），`@modu` org 名亦不可用（2026-11-14 实测），包名因此是非 scoped 的 `modu-platform`——
bin 名仍是 `modu`，对外文档一律写 `npx modu-platform`。发布纪律见 AGENTS.md「npm 发布章程」。

**源码态 npm 包（§4.1–§4.2 记录的 P0.5 方案）已退役**：根 package.json 永久 private、
`bin`/`files`/`prepublishOnly` 已删，`verify:install` 由 `verify:npm` 接替；
`core-loader.mjs` 的 `MODU_CORE_JS=1` 保留为仓库内调试 `.js` 产物的开关，不再服务发布。
§4.1/§4.2 正文保留为历史记录（「.ts 进 node_modules 必崩」的教训对任何回归源码态的提议仍然成立）。

### 4.1 三件必补（P0.5 源码态方案，已退役，留档）

| 字段 | 值 | 理由 |
|---|---|---|
| `bin` | `{ "modu": "dist/cli.mjs" }` | `dist/cli.mjs` 是入口壳（`scripts/cli-entry.mjs` 构建产物），`npm i` 后 `.bin/modu` 可用（§12 实测） |
| `files` | `dist/` · `scripts/**/*.mjs` · `packages/core/src/**/*.js` + `**/*.wasm` + `*.css` · `modu-server/dist/` + 两个 package.json + README | 实测 `npm pack`：607 文件 / 25.6 MB / **0 越界**（`docs/` 68 张 png、`formal/`、`examples/`、`platform/` 全排除）。**只收 `.js` 与 `.mjs`**：自有 `.ts` 一律不进包（清单见 §12.2） |
| `engines` | `{ "node": ">=22.6" }` | 只对仓库内源码态有意义（动态 import `.ts` 需要类型剥离）；发布态跑 `.js`，与版本无关 |

### 4.2 npm 安装形态：为什么曾经走不通，怎么通的

P0 时的判断是「`bin` 指产物 + 声明 `engines>=22.6` 就能不依赖类型剥离」。**这个判断经实测是错的**：

```
$ npm i /tmp/modu-0.1.0.tgz && ./node_modules/.bin/modu check --presets
Error [ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING]:
  Stripping types is currently unsupported for files under node_modules,
  for ".../node_modules/modu/packages/core/src/spec/catalog.ts"
```

Node **禁止**对 `node_modules` 下的文件做类型剥离，与本机版本无关（实测 v24.22.2 同样被拒）。
所以只要发布物里带 `.ts`、运行时又加载它，装进 `node_modules` 后就必然崩 ——
`engines` 声明得再高也救不回来。这是**发布形态的硬前提**，不是版本注意事项。

P0.5 实际采用的解法是**预编译 + 单点解析**（不是 bundle，也不是二进制）：

| 环节 | 做法 | 落地物 |
|---|---|---|
| 编译 | `tsc` 带 `rewriteRelativeImportExtensions`，把 `.ts` 里的相对导入改写成 `.js` | `packages/core/tsconfig.build.json` · `npm run build:core`（297 个 `.js` / 1.6 MB） |
| 解析 | 一处 helper 决定「跑源码还是跑产物」：开发态 `.ts` 优先，发布态回退 `.js` | `scripts/core-loader.mjs`（`loadCore(relPath)`） |
| 入口 | 运维动词开发态跑 `src/cli.ts`、发布态跑 `dist/modu.mjs` | `resolveServerEntry()`（`scripts/modu.mjs`） |
| 验收 | `npm pack` → 装干净目录 → 真跑 5 个动词 | `verify:install`（13 项） |

两条**当时被高估的成本**，实测都不成立（详见 §11.1）：不需要重写模块解析（`.ts` 后缀本来就写全了，emit 自动改写），
也不需要担心把 antd / react / echarts 拉进来（dispatcher 的 core 子集静态打包只有 540 KB、零前端库）。

**交付形态（2026-11-12 纯二进制切换后）**：

| 形态 | 命令 | 状态 |
|---|---|---|
| 仓库内源码态 | `node scripts/modu.mjs mcp` / `new` / `check` | ✅ 实测通过（§10），仅开发态 |
| **npm 安装（纯二进制）** | `npm i -g modu-platform` → `modu serve\|hub\|backup\|...` + `modu mcp` | ✅ `verify:npm` 全绿（§4.0）；源码态 npm（`npm i modu`，25.6 MB 带 core `.js`）已退役 |
| 裸二进制 | `./modu-<platform> serve\|hub` + 并排 `./modu-mcp-<platform>`（stdio） | ✅ **§14 已落地**：MCP 独立成第二个单入口二进制；npm 包与它同产物 |

### 4.3 为什么二进制仍吞不下 mcp / new

`build:binary` 用 bun 把 `modu-server/src/cli.ts` 编成单文件。而 `mcp` 分支的实现是
`spawn(node, "<pkg>/scripts/modu-mcp.mjs")` —— 单文件二进制里既没有 `<pkg>`，也没有那个 `.mjs`。
要让 `mcp` 进二进制，得把 `modu-mcp.mjs`（顶层即刻执行的 ESM 脚本）作为**另一个入口**编进去，
而 bun compile 只吃一个入口。

`new` 的处境好一些：它只是 `scripts/project-new.mjs` 加 `workspace/scaffold` 的纯函数，
可以在 `cli.ts` 里直接实现，成本远低于 `mcp`。

> **P0.5 之后这条的性质变了**：npm 安装形态已经能用 `{"command":"modu","args":["mcp"]}`（§3.1 ④ 的收益已兑现），
> 所以「二进制也支持 mcp」不再是应用侧接入的前提，只是载体完整性问题（P2）。

### 4.4 二进制与 npm 包：同一产物的两条分发线（2026-11-12 合一）

`build:binary`（bun 单文件 × 三平台）与 npm 包**已是同一产物**：npm 载体 `modu-platform` 分发的就是
`build:binary` 的双二进制（平台包 = modu + modu-mcp，主包 = 几 KB wrapper），
「裸二进制」与「npm 安装」的差别只剩分发方式（直接拷贝 vs registry 解析 optionalDependencies）。
**两条线的动词表必须是同一张**（§2.2），差别只在载体。二进制动词覆盖由 `verify:binary` 守护
（cli.ts 全表 + dispatcher 独有动词的负向断言 + modu-mcp 协议冒烟），
npm 安装态由 `verify:npm` 守护（零源码断言 + wrapper 冒烟 + MCP 协议面）；
`mcp` 随方案 D 落地为并排 `modu-mcp` 二进制（§14），npm 态经 wrapper 拦截直达；
`new` 等脚手架动词保持仓库态（建项目走 MCP `project_create`，§14.1 载体边界）。

## 5. 分期

| 期 | 内容 | 状态与理由 |
|---|---|---|
| **P0** | `modu mcp`（含 stdout 门禁）· `modu new` · 补 `bin`/`files`/`engines` | ✅ 已做（§10）。但当时 `files`/`bin` 只让包打得出来、link 得上，装进 `node_modules` 仍崩（§4.2）|
| **P0.5** | 打通 npm 安装形态：预编译 core 为 `.js`、单点解析、运维动词指向 bundle、安装态门禁 | ✅ **已做（§12）**。这是 P1 的前置 —— 否则 `bin`/`files` 只是摆设 |
| **P1** | `modu apps` / `docker` / `platform` / `skill` 迁入 · `check` → `validate` 消歧 · `modu doctor` · D6 门禁升级 · AGENTS.md 命令区改写 | ✅ **已做（§13）** |
| **P2** | 二进制动词全覆盖（`verify:binary` 扩到 cli.ts 全表 + 负向断言）· 全动词统一 `--json` 输出契约 · 命令 ↔ MCP 双向等价门禁（`verify:cli`）| ✅ **已做（§13）**。遗留的 `mcp` 进二进制已随 §14 方案 D 落地（2026-11-12） |

`--json` 契约（P2 定型）：**stdout 独占单个 JSON 文档、顶层含 `ok` 布尔，失败也走 JSON 且退出码 1**。
人类可读输出与机器输出互斥（`modu new --json` 的人类摘要改走 stderr）。
交付物本身是文本的动词（`prompt`）不提供 `--json`，机器消费走 `catalog --json` / `get_skill`。

## 6. 验收

两条门禁均已落地：**`verify:npm`**（npm 二进制安装态，P0.5 源码态门禁 `verify:install` 的接替者）与
**`verify:cli`**（P2，命令面对拍 + MCP 等价 + stdout 纯净，进 `verify:all`）。

| 断言 | 判据 |
|---|---|
| 动词表对拍 | §2.2 表 ↔ `scripts/modu.mjs`（commands + SERVER_COMMANDS）双向逐项对拍：✅ 行必须被接住、🟡 行必须**未**迁入、dispatcher 每个动词必须在表里。✅ `verify:cli` ① |
| **`modu mcp` stdout 纯净** | initialize + tools/list 每行 stdout 都能 `JSON.parse` 成 JSON-RPC 帧。✅ `verify:cli` ③ + `verify:npm`（经 wrapper 的安装态实跑） |
| 命令 ↔ MCP 等价 | §2.3 等价表里每个 MCP 工具名必须在 `modu mcp` 的 tools/list 实况里存在（doc→live 方向；写配置类工具刻意无命令动词，铁律 4）。✅ `verify:cli` ② |
| 歧义命令显式失败 | `modu check`（不带 `--project`）退出码 1，stderr 同时提到 `validate` 与 `check --project`。✅ `verify:cli`（源码态；安装态 `check` 是服务端子命令，走 §3.2 消歧后口径） |
| 未知动词 | `modu <未知动词>` 退出码 1 且给出编辑距离最近的已知动词。✅ `verify:npm`（安装态实跑）+ 源码态实测 |
| 干净目录可安装 | 四包 `npm pack` → 装进干净目录 → `backup --help` / `hub` 起停 / `mcp` 完整协议面跑通。✅ **`verify:npm` 全绿** |
| `files` 零源码 | 主包只有 bin/modu.js + README/LICENSE/package.json；平台包只有双二进制 + 三件套——.ts/tsx、`packages/`、`scripts/`、`docs/` 一概不得出现，单二进制体积 50–200 MB 区间断言。✅ `verify:npm` ①② |

**既有门禁随 P1/P2 的升级（全部已做）：**

| 门禁 | 升级内容 |
|---|---|
| `verify:docs` D6 | ✅ 增加裸 `modu <verb>` 对拍（豁免 `docs/archive/`、`platform/tasks/` 与 🟡/📋/❌ 计划态行）；自检断言随消歧改为 validate/commands 侧 |
| `verify:binary` | ✅ 从 serve+hub 扩到 cli.ts 全表（动词集从 cli.ts 源码提取）+ dispatcher 独有动词的负向断言，20 项全绿 |
| `verify:mcp` | 不变：MCP 工具面由它守护；经 `modu mcp` 启动的等价性由 `verify:cli` ② 补位（二者合计双保险） |

## 7. 与既有文档的冲突点（实施时必改）

| 位置 | 现文 | 处置 |
|---|---|---|
| `AGENTS.md:663-666` | 「`npm run modu -- <子命令>` 与 `node modu-server/src/cli.ts <子命令>` 等价」+ 自承 check 歧义 | 改写为「唯一入口 `modu <verb>`；`cli.ts <子命令>` 是实现细节，不作为对外口径」，删歧义说明（已消解）。**时机：P0 落地同批提交，不要提前**（决策 3） |
| `AGENTS.md:654` | `npm run modu:check` 标注为 PageSpec 校验 | 改为 `modu validate`。**时机同上** |
| `app-integration-boundary.md` §1 术语表 | 「二进制命令…子命令 `serve` / `hub` / `check` 等」 | ✅ 已改（P1）：命令面唯一入口口径 + 二进制只覆盖服务端子命令的边界说明 |
| `ai-authoring.md` §「MCP 服务」启动段 | `"args": ["<repo>/scripts/modu-mcp.mjs"]` | ✅ 已改（P0.5）：主推 `{ "command": "modu", "args": ["mcp"] }`，仓库内直跑保留为开发态备选 |
| `README.md:7` | 「MCP 服务（`node scripts/modu-mcp.mjs`）」 | ✅ 已改（P0.5）：`modu mcp`，仓库内写法作为备选 |
| `AGENTS.md` npm 发布章程 | 章程以根 package.json 为包身份、`verify:install` 为发布前置 | ✅ 已改（2026-11-12）：包身份改为 `npm/` 发布目录（modu-platform + 三平台包），发布前置 `build:npm` → `verify:npm`，根 package.json 永久 private（本节 §4.0） |

## 8. 明确不做

| 不做 | 理由 |
|---|---|
| 把 npm script 全部删掉 | `verify:*` 七十多个脚本是门禁入口，不是产品接口。产品接口收敛成 `modu <verb>`，`npm run` 退化为开发便捷别名 |
| 提供命令写配置（spec apply 之类） | 写配置的闸门、备份、审计都在 MCP 工具里（铁律 4）。要开就必须同门禁同审计，那是另一次评审，不是命令面的顺带产物 |
| 造 dev|run|ops 三级 | 见 §2.1 三条理由 |
| 一个动词同时兼容新旧两种语义 | `check` 的歧义期必须显式报错，不做「猜调用方想干什么」 |

## 9. 决策记录（2026-11-12 已确认）

四项已拍板。记下**被否的选项与原因**，是为了以后不再重开同一场讨论 —— 只写「选了 A」，
半年后有人会重新提议 B，而 B 当时被否的理由已经没人记得。

| # | 决策 | 选定 | 未选 & 原因 |
|---|---|---|---|
| 1 | `check` 一词两义怎么消解 | `modu validate` + `modu check --project` | **否 `check spec` / `check project`**：等于造三级，与 §2.1「不造 dev/run/ops 三级」自相矛盾，且 `check` 仍非单一语义。**否 `spec check`**：同为三级，还让研发类与运维类动词不对称，调用方要多想一步。选定方案的代价是改纲领 1 处 + 5 份文档 + D6 对拍，这笔账已经认下 |
| 2 | npm 包 `bin` 指向 | 构建产物 `dist/cli.mjs` | **否源码 `scripts/modu.mjs`**（虽最省事）：硬绑 Node 22.6+，低于此版本直接崩；且发布包必须随带 `packages/core/**/*.ts`，体积与源码暴露都不可接受。**否双入口**：开发态与发布态两条路径行为可能不一致，这正是当前「`modu` 一词指三样东西」的病根，不能把它制度化。代价是 `npm link` 前必须先 build |
| 3 | `AGENTS.md` 命令区何时改 | **P0 落地后，与代码同批提交** | **否提案阶段就改**：纲领是唯一规范文档，写成既有会让照它执行的人撞「未知命令」。**否加「📋 规划」小节**：纲领里出现第二处命令面描述，早晚与 §2.2 漂移。代价是过渡期 `cli-surface.md` 与纲领口径不一致——`verify:docs` 的 D6 只对拍 `npm run modu -- <sub>` 旧写法，**不会报错**，所以这段窗口靠人守 |
| 4 | 命令面是否开写配置动词 | **不开** | **否 spec apply --change-set <id>**：那会是第三个写入口，必须复建与 `spec_apply` 同等的校验闸门、写前备份、审计落盘，工作量远超命令面收敛本身；更麻烦的是它会诱使调用方跳过 ChangeSet 提案直接落盘。代价是 CI 里批量改配置要起 MCP stdio 客户端，比 CLI 重——但这个重是**一次性的客户端封装**，比在 CLI 里再养一条写通道便宜 |

决策 3 有一条连带影响要留意：P0 只差 `scripts/modu.mjs` 两个分支 + 根 `package.json` 三个字段，
纲领的修订一旦与代码在同一次提交，`docs/README.md` 与 `docs/requirements/README.md` 的索引描述
（现在写「提案（2026-11-12）」）要同步改成已落地状态，否则索引会比正文旧。

## 10. P0 实施记录（2026-11-12）

| 项 | 状态 | 实测证据 |
|---|---|---|
| `modu mcp` 分支 | ✅ | stdout 仅 2 行、全部合法 JSON-RPC（`initialize` + `tools/list`）；22 个 tool 含 `project_create`；`--http-port 39218` 反映到提案服务；SIGTERM 转发后退出码 0 |
| `modu new <dir>` 分支 | ✅ | 建出 8 个文件的骨架（`.modu/` 六件 + README + .gitignore） |
| `dist/cli.mjs` + `build:cli` | ✅ | 1413 B 入口壳，`node dist/cli.mjs help` 正常列出 24 动词表里的前几项 |
| `package.json` bin/files/engines | ✅ | `npm pack`：460 文件 / 5.16 MB / 0 越界文件 |
| 装进 `node_modules` 后可运行 | ❌ | `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`（§4.2），需要 P0.5 |

**改动清单**：

| 文件 | 改了什么 |
|---|---|
| `scripts/modu.mjs` | 新增 `cmdMcp` / `cmdNew`；`commands` 表加 `mcp`、`new` 两项；`help()` 用法加两行 |
| `scripts/cli-entry.mjs` | 新增：发布态入口壳，只负责把包根算准再交给 dispatcher |
| `scripts/build-cli.mjs` | 新增：`scripts/cli-entry.mjs` → `dist/cli.mjs`，赋 755 可执行位（bin 目标没有执行位会 EACCES）|
| `package.json` | `bin` / `engines` / `files` 三字段；`build:cli` 脚本；`description` 去掉已删除的 studio |
| `scripts/project-new.mjs` | 输出提示从「打开 studio」改为 `modu hub` / `modu mcp` / `modu cockpit`（studio 已于 2026-11-01 删除，原提示指向不存在的界面）|

**`cmdMcp` 的三个实现选择**（都会被后续维护者质疑，先记下理由）：

1. **spawn 而非 import**：`modu-mcp.mjs` 是顶层即刻执行的长驻 stdio 服务，同进程加载会让它的
   `process.exit` 与 dispatcher 的退出路径互相干扰；分进程还让它的崩溃不带崩 dispatcher。
2. **`stdio: "inherit"`**：子进程直接写调用方的 fd 1，协议帧不经过本进程任何缓冲。
   这是「stdout 纯净」唯一可靠的保证 —— 用 `pipe` 再转发一遍，等于自己制造一个可能出错的中间层。
3. **显式转发 SIGINT / SIGTERM / SIGHUP**：不转发的话调用方断开后子进程变孤儿，
   stdio 与提案端口都不释放。Node 里注册了 handler 就不再走默认退出，所以这三个信号必须自己接管。

**遗留（本次未做，别当成已完成）**：

| 项 | 说明 |
|---|---|
| `modu-mcp.mjs` 里的 studio 字样 | `SERVER_INFO` 是 `modu-studio-mcp`、stderr 打「studio『外部提案』拉取用」。改它要动 `verify:mcp` 的断言面，与本次范围无关 |
| `modu new` 的 `--dry` | 已随转发透传，未单独实测 |
| D6 门禁 | 仍只对拍 `npm run modu -- <sub>` 旧写法；改成 `modu <verb>` 口径要等 P1 消歧那批一起做 |

## 11. 实施计划（P0.5 → P2）

> **P0.5 已实施（2026-11-12）**：本节保留计划原貌（含三个取舍的备选项），实际落地结果与偏差见 §12。
> P1 / P2 未开始。

### 11.1 先修正两条被实测推翻的成本估算

§4.2 里「预编译 core 要重写整套模块解析」和「bundle 等于再造一个 build:server」都是估算，**实测都不成立**。
按实测重排，P0.5 的成本比原估低一档：

| 原估算 | 实测 | 结论 |
|---|---|---|
| 预编译 core 需「改写 dispatcher 的整套模块解析」 | core 的 395 处相对导入**本来就带 `.ts` 扩展名**；TS 5.9.3 的 `rewriteRelativeImportExtensions` emit 时自动改写成 `.js`（抽样：`./expr.js`、`./signals.js`）。全量 emit：**297 个 `.js` / 2.2 MB / 42 处类型错误**，`noEmitOnError:false` 下照样产出 | 不需要改任何 import 路径，只需一次 tsc emit |
| 静态化 core 会把 antd / react / echarts / refinedev 拉进包 | dispatcher 需要的 7 个 core 模块静态打包：**540 KB**，react / antd / echarts / refinedev / pglite 各 **0 个输入文件**，只带 zod（95 文件） | 真要走 bundle 也不贵，可作为备选路线 |

两条实测共同的结论：**P0.5 卡点不是「怎么编译」，是「运行时用哪份文件」**。
现有代码用 `import(path.join(root, "packages/core/src/xxx.ts"))` 拼路径（`modu-mcp.mjs` 12 处、dispatcher 7 处），
这类说明符静态分析看不到，所以 bundle 路线必须先把它改成静态 import；预编译路线则只需让这段解析在同一位置换个扩展名。

### 11.2 P0.5 · 打通 npm 安装形态

| # | 任务 | 验收判据 | 触碰面 |
|---|---|---|---|
| **P0.5-1** | 新增 `packages/core/tsconfig.build.json`（`moduleResolution: bundler` · `rewriteRelativeImportExtensions` · `jsx: react-jsx` · `noEmitOnError: false`） | `npx tsc -p` 后产出 297 个 `.js`，且抽样文件的相对导入已是 `.js` 后缀 | 新增 1 文件 |
| **P0.5-2** | 新增 `build:core` 脚本，产物目录待定（见 §11.6-B） | `npm run build:core` 幂等，重复跑不残留旧文件 | 根 `package.json` |
| **P0.5-3** | 新增 core 模块解析 helper：**`.js` 优先、`.ts` 回退**（仓库内开发态仍跑 `.ts`，发布态跑 `.js`），改造 `modu-mcp.mjs` 12 处 + dispatcher 7 处 | 开发态 `node scripts/modu.mjs mcp` 与 `modu check` 行为零变化；发布态同一命令走 `.js`。**这是唯一需要改 MCP 主体的任务**，`verify:mcp` 89 项必须全绿 | `scripts/*.mjs` 19 处调用点 |
| **P0.5-4** | `files` 白名单从 `packages/core/src/`（`.ts`）切到 `.js` + 资产；`.ts` 不再随包 | `npm pack` 后 tarball 内 `packages/core/**/*.ts` 计数为 0，`.wasm` 在场 | 根 `package.json` |
| **P0.5-5** | 运维动词（`serve/hub/backup/...`）在发布态指向 `modu-server/dist/modu.mjs`（已存在、自包含、1.8 MB），不再 spawn `modu-server/src/cli.ts` | 安装态 `modu hub --project <fixture>` 能起；源码态行为不变 | `scripts/modu.mjs` 转发表 |
| **P0.5-6** | 处理 `mbel/kernel.ts:140` 的 `?url` 说明符：emit 后保留原样，断言 Node 分支不触碰它；Node 宿主仍走 fs 注入（`kernel.ts:122`） | 安装态调 logic 相关 MCP 工具不报 `Cannot find module ...?url` | 可能需要 1 个 `.d.ts` shim |
| **P0.5-7** | 新增安装态门禁（`verify:*` 家族，命名实施时注册；本条门禁目前不存在） | `npm pack` → 装进临时目录 → `modu check --presets` / `modu new` / `modu mcp` 三连全绿。**当前红**：`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` | `scripts/verify-install.mjs` |
| **P0.5-8** | 回写 §4.2、§5、§10 与两处索引的状态 | 文档不再出现「npm 安装形态 ❌」与「P0.5 未做」的旧表述 | 4 份文档 |

**P0.5 完成的唯一判据**：干净目录 `npm i modu` 后，`modu mcp` 能被外部客户端以 `{"command":"modu","args":["mcp"]}` 拉起并列出 22 个工具。这条过了，§3.1 ④ 的收益才真正兑现。

### 11.3 P1 · 命令面收敛与消歧

| # | 任务 | 验收判据 | 触碰面 |
|---|---|---|---|
| **P1-1** | `apps` / `docker` / `platform` / `skill` 四族迁入 dispatcher（`await import` 保留按需加载） | 四个动词在源码态可跑，原 `npm run` 别名保留 | `scripts/modu.mjs` |
| **P1-2** | `check` → `validate` 消歧：`modu validate <file\|dir>`；`modu check` 不带 `--project` 时**显式报错并提示两个候选** | `modu check` 退出码 ≠ 0，stderr 同时提到 `validate` 与 `check --project`；不做静默兜底 | `scripts/modu.mjs` + 5 份文档 |
| **P1-3** | 新增 `modu doctor`：Node 版本、core 产物形态、项目绑定、端口占用、MCP 可启动性 | 五项各给一行结论；失败项带可操作提示 | 新增 1 文件 |
| **P1-4** | 升级 `verify:docs` 的 D6：除 `npm run modu -- <sub>` 外增加对拍 `modu <verb>` | 文档改用新写法后 D6 不空转（旧模式匹配数为 0 时判红） | `scripts/verify-docs.mjs:25-26` |
| **P1-5** | `AGENTS.md:654`（`modu:check` → `validate`）与 `:663-666`（入口等价表述）改写 | 纲领里不再出现 `modu check` 一词两义的自承段落 | 纲领 2 处 |
| **P1-6** | `ai-authoring.md` / `README.md:7` / `app-integration-boundary.md` §1 三处改口径 | 全仓 grep `<repo>/scripts/modu-mcp.mjs` 只在开发态备选里出现 | 3 份文档 |

P1-2 与 P1-4、P1-5 必须**同批提交**：消歧一落地，旧写法立刻失效，门禁与纲领晚一步就是假绿。

### 11.4 P2 · 二进制与输出契约

| # | 任务 | 验收判据 | 前提 |
|---|---|---|---|
| **P2-1** | `verify:binary` 从 2 个动词扩到 §2.2 全表 | 每个动词在二进制态有断言；失败项带退出码 | P1 命令表定型 |
| **P2-2** | `mcp` 进二进制：绕开 bun 单入口限制（把 `modu-mcp.mjs` 作为并行入口编入，或改用 `serve` 进程内挂 stdio 端点） | 二进制跑 `modu mcp` 能列 22 工具 | 需先定方案（§4.3） |
| **P2-3** | 全动词统一 `--json` 输出契约（一行一对象，错误也走 JSON） | 每个动词 `--json` 下 stdout 可被 `JSON.parse`；退出码语义统一 | 命令表稳定 |
| **P2-4** | 命令 ↔ MCP 双向等价门禁（§2.3 那张表逐行对拍） | 表里每一行两侧都存在；缺一边即红 | P1 完成 |

### 11.5 顺序与不可并行项

```
P0.5-1 → P0.5-2 → P0.5-3 → {P0.5-4, P0.5-5, P0.5-6} → P0.5-7 → P0.5-8
                                                              ↓
                        P1-1 ─┐                              P1-2/P1-4/P1-5（同批）
                        P1-3 ─┴───────────────→ P1-6
                                                              ↓
                                          P2-3 → P2-1 → P2-4 ；P2-2 独立选题
```

- **P0.5-3 是全链唯一的风险点**：它改的是 `modu-mcp.mjs`，而该文件由 `verify:mcp` 89 项守着。改完先跑该门禁再动 P0.5-4。
- **P1-2 不能早于 P0.5-7**：安装态门禁要用 `validate` 做冒烟，若先消歧再补门禁，门禁写完就得改一次。
- **P2-2 不阻塞其余**：它只是载体问题，命令面不受影响，可以单独排期。

### 11.6 三个需要拍板的点

| # | 问题 | 选项 | 影响 |
|---|---|---|---|
| **A** | 运维动词在 npm 形态要不要带 `modu-server/dist`（1.8 MB bundle + 20 MB 资产） | ① 带（`modu serve/hub/backup` 装完即用，包 ~25 MB）② 不带（npm 包只做研发类动词，运维仍走二进制/Docker，包 ~3 MB） | 决定 P0.5-5 做不做。选 ② 则 npm 形态与二进制形态能力不等，须在文档写明边界 |
| **B** | 预编译产物放哪 | ① 与 `.ts` **并列**写入 `packages/core/src/`（发布时按 `.js` 过滤，零路径改动）② 镜像到 `packages/core/dist/`（产物与源码目录分离，但 19 处调用点的相对路径要重算） | ①省事但仓库里会多 297 个 `.js`（须进 `.gitignore`）；②干净但改调用点 |
| **C** | 42 处预存类型错误怎么处理 | ① 只 emit 不修（`noEmitOnError:false`，当下零成本）② 顺手修干净（让 `build:core` 同时充当类型闸门） | 选 ② 会把 P0.5 拖长；选 ① 要在 §11.2 记下这 42 处是已知欠债 |

A 选 ①、B 选 ①、C 选 ① 时，P0.5 的实际改动是：**新增 2 个文件 + 改 19 处调用点 + 根 `package.json` 三行**。

## 12. P0.5 实施记录（2026-11-12）

三个取舍按 **A①带 bundle · B①并列产物 · C②修干净** 执行。

### 12.1 逐项结果

| # | 计划项 | 结果 | 落地物 |
|---|---|---|---|
| P0.5-1 | `tsconfig.build.json` | ✅ | `packages/core/tsconfig.build.json`：`strict` + `rewriteRelativeImportExtensions` + `noEmitOnError`，**不设 outDir**（并列写回 `src/`） |
| P0.5-2 | `build:core` | ✅ | `scripts/build-core.mjs`：先清旧 `.js`（只删 `.js`，绝不碰 `.ts`）→ 编译 → **自检产物里有无 `.ts` 说明符**。实测 297 个 `.js` / 1.6 MB，幂等 |
| P0.5-3 | core 解析 helper | ✅ | `scripts/core-loader.mjs`：`loadCore(relPath)`，`MODU_CORE_JS=1` 可强制走产物态。**实改 25 处**调用点（见 §12.2） |
| P0.5-4 | `files` 切 `.js` | ✅ | 见 §12.2 清单；`npm pack` 607 文件 / 25.6 MB / 自有 `.ts` **0 个** |
| P0.5-5 | 运维动词指向 bundle | ✅ | `resolveServerEntry()`：仓库态 `src/cli.ts`、发布态 `dist/modu.mjs`，`MODU_SERVER_BUNDLE=1` 可强制 |
| P0.5-6 | `?url` 说明符 | ✅（无需改代码） | `mbel/kernel.ts` 的 `?url` 分支本就被 try/catch 包住且只在浏览器路径触发；`strict` 下还有现成 ambient 声明，**没有引入 shim** |
| P0.5-7 | 安装态门禁 | ✅ | `verify:install`（`scripts/verify-install.mjs`）13 项全绿；登记为**按需重跑**（要外网 + 分钟级），`verify:all` 的 EXCLUDED 与矩阵条数已同步（64→65、12→13） |
| P0.5-8 | 文档回写 | ✅ | 本文 §3.1/§4.1/§4.2/§4.3/§5/§6 + 两处索引状态 |

### 12.2 与计划的四处偏差（都是实测逼出来的）

| 计划里写的 | 实际 | 为什么 |
|---|---|---|
| 19 处调用点 | **25 处** | 除了 `modu.mjs`(9) 与 `modu-mcp.mjs`(16)，`project-new.mjs` 与 `project-build.mjs` 也各自硬编码了 core 路径 —— 安装态 `modu new` 就是被 `project-new.mjs` 暴露的（`verify:install` 抓到） |
| 「42 处类型错误要修」 | **实际只改 6 处** | 36 处 TS2339 是 `strict` 未开导致的联合类型不窄化；打开 `strict` 后自行消失。真正的错误只有 5 处 TS2877（`@modu/core/xxx.ts` 别名带后缀，emit 不改写非相对路径）+ 1 处 TS2430（`fsa.ts` 的 `entries()` 与新版 lib.dom 不兼容，`extends` 改 `Omit`） |
| `files` 保留 `packages/core/src/` 目录 | 改成显式 glob：`**/*.js` + `**/*.wasm` + `*.css` | 目录整收会把 `.ts` 一起带走；`files` 没有可靠的排除语法，只能正向列举 |
| `files` 保留 `scripts/` | 改成 `scripts/**/*.mjs` | 42 个 `.ts` 入口（`dsl-test`、`grow-preview`、`verify-*`）在 `node_modules` 下跑不起来，带上只是死重量。代价见 §12.4 |

**25 处调用点的分布**：`scripts/modu.mjs` 9 处 · `scripts/modu-mcp.mjs` 16 处 · `scripts/project-new.mjs` 1 处 ·
`scripts/project-build.mjs` 6 处。全部改成 `loadCore("相对路径")`，开发态与发布态由 helper 单点决定。

### 12.3 验收证据

| 门禁 | 结果 |
|---|---|
| `verify:install` | **13 项全绿**：包内容 5 项（体积 / 无自有 `.ts` / core 产物与 wasm / 运维 bundle / 无 docs 图片）+ 安装与命令 6 项（安装 / `help` / `check --presets` 4 个预置 / `new` 建骨架 / `backup --help` 走 bundle / 未知动词非 0）+ 协议面 2 项（stdout 每行合法 JSON / 22 个工具含 `project_create`） |
| `verify:mcp` | 89 项全绿（改 16 处 MCP 调用点后零回归） |
| `verify:check` | 29 项全绿 |
| `verify:docs` | 12 项全绿（D7c 已是「总计 65 = 进 all 52 + 按需 13」） |

**最关键的一条**：干净目录 `npm i modu.tgz` 后 `modu check --presets` 跑通 4 个预置 spec，
不再出现 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`。§3.1 ④ 的
`{"command":"modu","args":["mcp"]}` 至此才真正可用。

### 12.4 已知边界（别当成 bug 去修）

| 边界 | 表现 | 原因与处置 |
|---|---|---|
| 安装态 `test` / `grow` / `drift` / `migrate` 不可用 | 打印「该动词需要仓库内源码态」+ 指向 `modu mcp` | 它们实现在 `scripts/*.ts`，而 `.ts` 在 `node_modules` 下无法运行。**刻意给可读报错**，否则会以 `MODULE_NOT_FOUND` 出现，被误判成安装损坏 |
| 包体 25.6 MB | `npm pack` 解包体积 | 主要是 `modu-server/dist`（决策 A：带 bundle 换「运维动词装完即用」）。若将来要瘦身，走 §11.6-A 的选项 ② |
| 仓库里多 297 个 `.js` | `packages/core/src/**/*.js` | 已进 `.gitignore`；**不要手改这些文件**，`build:core` 会覆盖 |
| 二进制无 `new` | `./modu-<platform> new` 不存在（刻意边界） | `new` 是工程脚手架，交付二进制的场景不存在「建新工程」；npm/仓库态限定。`mcp` 曾同在此列，已由 §14 方案 D 落地 |

### 12.5 一条踩坑记录（写进脚本注释了，这里留结论）

第一次跑 `verify:install` 时，门禁脚本只建了空目录就调 `npm install <tgz>`，而那个目录**没有 `package.json`** ——
npm 于是向上找到仓库根，把 `modu` 当成根项目的依赖装了，**根 `package.json` 被写进一行
`"modu": "file:.modu/verify-install/modu-0.1.0.tgz"`**，`package-lock.json` 同时被改。

处置：删掉那行依赖、`git checkout` 恢复 lock、删掉 `node_modules/modu`，并让门禁在安装前**先写一个最小 `package.json`**。
教训：任何「装到临时目录」的门禁，都必须先让那个目录成为一个独立项目，否则 npm 会向上攀爬，
污染的是仓库根 —— 而症状（依赖解析失败、报错路径里出现 `node_modules/modu/.modu/...`）跟意图完全不搭。

## 13. P1 + P2 实施记录（2026-11-12）

### 13.1 P1 逐项结果

| # | 计划项 | 结果 | 落地物与偏差 |
|---|---|---|---|
| P1-1 | 四族迁入 dispatcher | ✅ | `apps`/`docker`/`platform`/`skill` 经 `spawnOrchestrator()` 转发（不是 import：四脚本顶层即刻执行且会 `process.exit`，分进程让崩溃不带崩 dispatcher）。四个脚本都是 `.mjs` 随包分发，**安装态可用**（计划里的「await import」改为 spawn，理由写在脚本注释里） |
| P1-2 | `check` → `validate` 消歧 | ✅ | dispatcher 的 PageSpec 校验改名 `cmdValidate`；`modu check` 只保留交付态语义（强制 `--project`，不带则显式报错并提示两个动词；`--project=<dir>` 连写形态在边界归一化成 runCheck 认的两参形态）。文档 6 处、npm script `modu:check`→`modu:validate` 同批改 |
| P1-3 | `modu doctor` | ✅ | 七项自检：node 版本 / 运行形态（仓库态·安装态）/ core `.js` 产物新鲜度（mtime 抽样）/ modu-server 入口 / 命令面脚本齐全 / 二进制（可选不阻断）/ 环境开关提示。`--json` 走统一契约 |
| P1-4 | D6 升级 | ✅ | 增加裸 `modu <verb>` 对拍。豁免两类：`docs/archive/`、`platform/tasks/`（历史记录不回改）与行内 🟡/📋/❌（规划态动词不是欠账）。新对拍器首轮抓出 **12 处真漂移**（`modu push`/`modu spec apply`/`modu spec-migrate` 等不存在动词、以及 `modu token`/`modu hook` 这类名词短语误写成命令形态），全部修正 |
| P1-5 | 纲领改写 | ✅ | AGENTS.md 命令区：入口唯一表述、check 歧义自承段删除（已消解）、应用侧命令块补安装态能力边界 |
| P1-6 | 三处文档口径 | ✅ | `app-integration-boundary.md` §1 术语表改「命令面（唯一入口）」；`ai-authoring.md` 残留的 studio 日志样例顺手改为 modu mcp（studio 已删） |

### 13.2 P2 逐项结果

| # | 计划项 | 结果 | 落地物 |
|---|---|---|---|
| P2-1 | `verify:binary` 动词全覆盖 | ✅ | 从 cli.ts **源码**提取动词集（单一事实源），每个动词给「必然快速失败」的参数断言退出码与无崩溃签名；加负向断言：dispatcher 独有动词在二进制 = 未知命令退出 1。**20 项全绿** |
| P2-3 | `--json` 统一契约 | ✅ | 契约定为「stdout 独占单 JSON 文档、顶层 `ok`、失败也走 JSON 退出码 1」（**不是**计划里写的「一行一对象」——单文档让消费方 `JSON.parse(stdout)` 一次成功，NDJSON 只在流式场景有优势）。落地：`validate`/`doctor`/`new`/`compile-workflow`（含错误路径）/`catalog`（包一层 `{ok:true,catalog:…}`）；`new --json` 的人类摘要改走 stderr；`prompt` 不提供（文本交付物） |
| P2-4 | 命令↔MCP 等价门禁 | ✅ | 新增 `verify:cli`（进 `verify:all`）：§2.2 动词表双向对拍（✅ 行必须在 dispatcher、🟡 行必须未迁入、dispatcher 动词必须都在表里）+ §2.3 等价表 14 个工具逐一存在 tools/list 实况 + stdout 纯净。**7 项全绿** |
| P2-2 | `mcp` 进二进制 | ❌ 未做 | bun compile 单入口，`modu-mcp.mjs` 进不去；改 `serve` 进程内挂 stdio 端点是服务端架构变更（见 §4.3）。**不阻塞命令面**（npm 形态已可用），另立选题 |

### 13.3 验收证据（本轮新增）

| 门禁 | 结果 |
|---|---|
| `verify:cli` | 7 项全绿（新门禁，已登记进 `verify:all`） |
| `verify:binary` | 20 项全绿（原 12 → 20） |
| `verify:install` | 14 项全绿（原 13：+1「check 不带 --project 显式报错」；`check --presets` 断言随消歧改 `validate`） |
| `verify:docs` | 12 项全绿（D6 新对拍器先抓出 12 处漂移，修正后复绿） |
| 门禁条数 | 65→66、进 all 52→53（`capabilities.json` 与能力矩阵已同步） |

**踩坑两条**：① `files` 里 `"modu-server/dist/"` 整目录收，跑过 `verify:binary` 后 81 MB 二进制进包（解包 106.6 MB 触发体积上限红）—— 改成 `"!modu-server/dist/bin"` 排除（npm files 支持 `!` 否定）；② verify:cli 第一版握手状态机用「见到 initialize 响应」当标志，响应行永远留在缓冲里导致 tools/list 无限重发、双向 OOM —— 改为记「已发送」。

### 13.4 已消解：`mcp` 进二进制 → 决策 D（实施见 §14）

原三个候选方案（2026-11-12 上午决策，均以利弊评审后取舍）：
1. **双入口 bun compile**：不支持（bun 只吃一个入口）。
2. **`serve` 进程内挂 stdio 端点**：让二进制 serve 兼做 MCP host —— 动 L1 服务端架构，且
   HTTP 面随 MCP 会话起停的语义拧，否决。
3. **二进制内嵌 dispatcher**：把 `scripts/modu.mjs` 打进二进制 —— 动打包链且 `loadCore` 产物
   解析要适配 bun 内嵌模块面，与方案 4 等价但实现绕。
4. **决策 D · 独立 `modu-mcp` 二进制**（当日选定并落地）：bun 的限制是「一个二进制单入口」，
   不是「只能有一个二进制」——再编第二个单入口即可。实施记录见 §14。

`new` 保持 npm/仓库态限定（脚手架不进交付二进制），不再列为遗留。

## 14. 实施记录（方案 D：独立 `modu-mcp` 二进制，2026-11-12）

| 步骤 | 改动 | 结果 |
|---|---|---|
| ① 服务拆分 | `scripts/modu-mcp.mjs`（1668 行）拆成「启动壳（loadCore 解析依赖）+ 服务实现 `modu-mcp-service.mjs`（协议循环 + 工具实现）」；依赖经 `globalThis.__MODU_MCP_DEPS__`（17 符号）+ `__MODU_MCP_ROOT__` 注入——与 `__MODU_ENV__` 同款注入面，两入口共用同一份实现 | Node 行为不变：initialize/tools/list 烟测同结果；`verify:mcp`/`verify:cli` 全绿 |
| ② bundle 入口 | `scripts/mcp-entry.mjs`：14 个 core 模块静态 import（esbuild 静态分析看得见，绕开 core-loader 动态拼接的 17KB 教训）+ 同一服务实现。依赖闭包实测：react + zod + refinedev SDK + pglite/mbel wasm，**零 antd/echarts/casbin/@modu/native** | `modu-server/build.mcp.mjs` → `dist/modu-mcp.mjs`（0.9 MB）；Node 烟测 22 工具 |
| ③ 二进制 | `build.binary.mjs` 扩双产物：同一套资产内嵌（import attribute 通道，PGlite/MBEL 的 new URL 相对解析在 `/$bunfs/root/` 命中）→ `dist/bin/modu-mcp-<platform>` 与 `modu-<platform>` 并排分发；`build:binary` 链序 = build.mjs → build.mcp.mjs → build.binary.mjs | modu-mcp-darwin-arm64（77.9 MB）实机握手 + tools/list + list_materials 实调全通 |
| ④ 门禁 | `verify:binary` 扩到 26 项：产物形态双产物同标准（体积/文件头）、MCP stdio 协议冒烟（stdout 纯净每行合法 JSON-RPC / initialize / tools ≥22 / list_materials 实调）、dispatcher 独有动词负向断言保持（`mcp` 不是 modu 二进制的动词，由并排二进制承载） | **26 项全绿** |
| ⑤ 载体矩阵 | npm 形态不变（`{"command":"modu","args":["mcp"]}`）；二进制形态客户端配置 `{"command":"<bin>/modu-mcp-<platform>"}` | 三个载体同一实现：仓库态 / npm 态 / 二进制态 |

设计要点：为什么不把 mcp 塞回 modu 二进制的动词表——bun 单入口下两种形态的实现面完全不同
（dispatcher 的 `loadCore` 动态解析 vs bundle 的静态 import），强行合一要么让 npm 形态退化、
要么造第三份实现；独立二进制让两条线各用各的入口、共享同一份服务代码，语义与门禁都最干净。

### 14.1 载体能力边界（L25，2026-11-12）

> 命令面的载体契约（`REPO_ONLY` 集合与门禁）见 §2.4，本节只管 MCP 工具面的分级。

三个载体共享同一份服务实现，但**子进程工具的能力面不等**——它们假设 `process.execPath` 是 node、
`root` 是仓库根，这套假设只在仓库态成立。入口经 `__MODU_MCP_CARRIER__` 注入载体标记
（Node 壳 = `node`，bundle 入口 = `binary`），服务实现据此分级，**非仓库态明确拒绝、绝不假成功**：

| 工具 | 仓库态 | npm 安装态 | 独立二进制 | 非仓库态的替代 |
|---|---|---|---|---|
| 协议面 / 只读工具 / `submit_spec` / `submit_requirement` / `datasource_*` / `menu_replace` / `logic_apply` / `spec_apply`（`--allow-apply`） | ✅ | ✅ | ✅ | — |
| `project_create` | ✅（护栏拒平台仓库内部） | ✅（护栏不生效，无平台源码可污染） | ✅（护栏不生效） | — |
| `project_build` | ✅ | ⛔ 明确拒绝 | ⛔ 明确拒绝 | 发布打包是仓库态能力：`npm run project:build` |
| `project_serve` / `project_stop` / `preview_spec` | ✅ | ⛔ 明确拒绝 | ⛔ 明确拒绝 | 运行用并排 modu 主二进制：`modu hub --project <目录>` |

> **npm 安装态 = 独立二进制（2026-11-12 起）**：npm 载体改为纯二进制分发（§4.0）后，
> 「npm 安装态」列与「独立二进制」列已是同一产物（平台包装的就是 modu + modu-mcp 双二进制），
> 边界逐行同列；`verify:npm` 与 `verify:binary` 分别守护两侧。

**hub 静态壳随主二进制内嵌（L51，2026-11-14）**：`build.binary.mjs` 把 `modu-workbench/dist`
（`build:workbench` 产物，剥 sourcemap）拷进 `dist/wb-dist/`，与 wasm 同款 import attribute 通道内嵌。
⚠️ bun 的 `--asset-naming [name].[ext]` 把资产**按 basename 拍平**到 `/$bunfs/root/`（嵌套目录不保留，
探针实测；与 `logicFiles.ts` 的 mbel 根目录候选同源）——构建期有全资产 basename 唯一性断言防拍平互覆。
hub 的静态来源解析链 = `--dist` → 仓库两级目录 → 内嵌壳（`/$bunfs/root`，以 `index.html` 探测）→
cwd 回退；请求解析用「嵌套结构优先、拍平兜底」双候选（仅内嵌态，其余来源绝不 basename 重试）。
安装态 `modu hub --project <目录>` 缺省即内嵌壳起站，不再要求盘上有产物——**应用侧隔离闭环**：
`npm i -g modu-platform` + MCP `project_create` + `modu serve`/`modu hub` 全链不触 modu 仓库。
壳里没有项目内容：页面配置仍运行时经 `/__modu/config` 注入（§2.2.1「换项目目录就是换应用」不变）。
MCP 二进制不内嵌壳（不服务静态）。serve 形态 A 缺省不变（未配置 `MODU_SERVE_DIST` = 纯 API，
404 语义与历史版本一致）。验收：`verify:npm`（内嵌壳起站 + 隔离断言）与 `verify:binary`
（内嵌壳会话，与 `--dist` stub 会话互补）各守一侧。

**`validate` / `test` 进 server 载体（L53，2026-11-14）**：上面表格「`new` 等脚手架动词保持仓库态」
的清单**收窄两项**——`modu validate`（实现收敛到 `modu-server/src/specValidateCli.ts`：静态装载
catalog + contracts + refineContracts，与浏览器同一 validateSpec；输出与原 dispatcher 逐字段一致）
与 `modu test`（`modu-server/src/dslTestCli.ts`：同一 `@modu/core/dsltest` runner + 同一
`scripts/dsl-test/project.ts` 装载器；wasm 字节走 `initMbelForValidation` 候选链，二进制态命中
拍平根；多一条「缺 `.modu/` 快速失败」前置）。dispatcher 两动词改为转发（同 `check` 先例），
`scripts/dsl-test/cli.ts` 保留为仓库直跑入口（verify:dsl 打它，--json payload 逐字段一致）。
理由：应用侧研发闭环在安装态成立——跑校验与 `.modu/tests` 不再回仓库；这是载体边界的**有意变更**
（此前「dispatcher 独有动词」是刻意边界，现在仍刻意，只是清单短了两项），`verify:binary`
负向断言样本换成 `new`。连带 **CORE_SERVER_SAFE 白名单扩展**（v2.10 的「server 引 zod/catalog」
禁令按动词路径分叉：`spec_apply` 请求路径仍不校验；CLI 研发动词闭包——catalog + contracts/
+ refineContracts + dsltest/ + spec/runtime + micro/embedHost——进白名单，zod 为 R6B 第二个
依赖例外，逐文件显式列出；仅 CLI 路径消费，serve 热路径不触）。仍未进载体：`new` / `doctor` /
`catalog` / `prompt` / `grow` / `drift` / `migrate` / `compile-workflow` / 编排四族。

**`help` 与 `serve --project` 进 server 载体（L54，2026-11-14）**：补两处「文档里有、安装态没有」
的缺口——① `modu help` / `modu --help` 此前只住在 dispatcher，二进制态落到「未知命令：help」，
与 §2.2 的 ✅ 不符；现在 `modu-server/src/cli.ts` 的 help 分支退出 0，用法与「未知命令」
共用同一份 `USAGE`（`--help` / `-h` 同义），dispatcher 的 `help` 保留给仓库态。
② `modu serve` 此前只认 `MODU_PROJECT_DIR`，`--project` 被**静默忽略**——服务照样起来、
`/health` 却报「没有任何应用」，是「看起来起来了其实是空壳」的陷阱；现在 `--project <目录>` 被解析为
`MODU_PROJECT_DIR`（给旗标不给值 → 退出 1），与 `modu hub --project` 对齐。
门禁同步：`verify:binary` 的动词覆盖循环**排除** `help`（它是「成功退出」语义而非「坏输入快速失败」），
并对 `help` / `--help` 单独断言退出 0 + 用法；`verify:npm` ④/⑤ 扩为「真实项目 `validate` + `test`」
与「`serve --project` 起站（`/health` + `/api/logic/bundle` + 未知命令）」，两者都附
**进程级零仓库句柄断言**（lsof 监听进程，darwin/linux；Windows 明确跳过而不假装验过）。

为什么子进程工具不进二进制/npm：`project_build` 要 spawn `scripts/project-build.mjs`、`project_serve`
要 spawn `modu-server/src/cli.ts hub` 并静态 serve `modu-workbench/dist`——二进制里 `process.execPath`
是二进制自身（bun 编译产物忽略脚本参数，spawn 会重新拉起 MCP 服务并假成功）；npm 包不含仓库脚本
（workbench 壳虽已随 L51 内嵌，但那是 hub **直起**的缺省静态来源，不改变 spawn 假成功的问题——
运行入口是 `modu hub`，不是再垫一层子进程工具）。这与 `new`（脚手架不进交付二进制）同源，是**刻意边界**，不是待补缺口。

护栏语义：`project_create` 的「拒绝平台仓库内部」只在仓库态生效（`root` 确为平台仓库）；
二进制态 `root=cwd`、npm 态 `root=包根`，都没有平台源码可污染，护栏不生效（仍保留「非空目录/已有 `.modu` 拒绝覆盖」）。

`modu mcp` 在二进制态：modu 主二进制不含 mcp 动词，但对该动词**特判指路**（退出 1，提示用并排的
`modu-mcp-<platform>`），不再回死胡同「未知命令」。npm/仓库态 `modu mcp` 照常启动。

版本同源：MCP 握手 `serverInfo.version` 由入口注入 `__MODU_MCP_VERSION__`（Node 壳读 `package.json`，
bundle 入口构建期内联），不再硬编码——与包版本一致。
