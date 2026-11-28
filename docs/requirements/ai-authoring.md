> **迁移提示（2026-11-28）**：MCP 实现已迁 MESA Pro（`mesa-pro`）；本文的 `scripts/modu-mcp*`、`verify:mcp`、工具路径均为迁移前记录，base 只保留 contracts/文档/`modu mcp` 指路。
# AI 对话生成页面（core + MCP）

> 状态：🟡 core 模块 + **MCP 出口已落地**（`verify:ai` / `verify:mcp` 覆盖，条数以脚本输出为准）；**studio 对话页已随 headless 收敛删除（2026-11-01）**，生成入口改为 MCP（默认提案制，`spec_apply` 需显式 `--allow-apply`）；服务端代理仍为规划项。
> 端归属：原定 **studio**（配置类能力，见 `docs/archive/requirements/three-surfaces.md` 硬规则 1，📦 已归档）；studio 删除后本能力只剩 core + MCP，业务台仍不出现。

## 目标

在（原 studio，现 MCP）提供「对话式生成页面」的入口：用自然语言描述业务界面，AI 直接产出
**PageSpec v2 spec**（不是代码、不是截图、不是自由组件），走与手工编排完全相同的
「**校验 → diff → 应用**」闸门（铁律 4）。studio 的对话页已删除，现入口是 MCP（见下节「MCP 服务」）。

一句话：**AI 是 spec 的另一个生产入口，不是绕过校验的后门。**

### 为什么是这条路

- 手工编排（结构树 + 属性面板）解决"改得准"，AI 对话解决"从零起得快"——两者共用同一份
  物料契约（`catalog`）与同一份校验器（`validateSpec`），产物可 diff、可评审、可版本化。
- `catalogPrompt()` / `catalogSchema()`（`packages/core/src/spec/catalog.ts`）已经把
  「AI 只能在物料目录内生成」设计成代码生成的提示词——提示词与实现永远同步，不存在文档漂移。
- 手册第 6 章（`ChapterAi`）早已定义闭环：catalogPrompt → 模型只输出 PageSpec JSON →
  校验 → 预览 → 保存。本文档把这条闭环从"复制粘贴给外部 agent"升级为"平台内对话"——
  该对话页在 studio 时代落地，studio 已于 2026-11-01 删除，现行入口是 MCP（见「MCP 服务」节）。

## 交互配方（默认实现）

生成/改页面的交互装配不再靠「每次凭感觉拼」：默认交互配方（点行弹框编辑、写后 `refresh: true`、
列渲染、空态/加载、表单走命令）已固化进 `buildSystemPrompt()`，与 MCP `get_skill` / `get_authoring_guide`
同源；`validateSpec` 另有 W1–W4「空交互」提示兜底。规范与工具边界见
[authoring-recipes.md](authoring-recipes.md)（视觉原型归外部 harness，交互语义归 modu）。

## 现状（已实现）

### core 层：`packages/core/src/ai/`（core 分类，零 SDK，纯 fetch）

| 文件 | 职责 |
|---|---|
| `types.ts` | `AiProviderConfig`（LLM 供应商配置）、`AiChatSession`（会话与消息，消息内可携带 spec 提案） |
| `env.ts` | `resolveAiApiKey()`：凭据引用名 → 值（`window.__MODU_ENV__` → `import.meta.env`），纯函数可注入来源 |
| `providers.ts` | OpenAI 兼容 chat/completions 客户端：流式（SSE）+ 非流式 + `testProvider()` 连通性测试 |
| `prompt.ts` | `buildSystemPrompt()` = 输出契约 + `catalogPrompt()` + PageSpec 骨架与内嵌示例；`buildContextLines()` 把所选资源 schema 变成提示词上下文；`buildRepairTurn()` 把校验错误回传给模型 |
| `extract.ts` | `extractSpec()`：从模型输出提取 PageSpec v2（取最后一个合法 ```json 代码块，容忍前后解说文字） |
| `diff.ts` | `diffSpecs()`：新旧 spec 的可读 diff（新增/删除元素、属性变更、标题/状态变更） |
| `store.ts` | `aiStore`：供应商配置 + 会话持久化，键 `oct-modu:<appId>:ai:v1`（铁律 1：自有存储） |

### ~~studio 层：`modu-studio/src/pages/ai/`（路由 `#/ai`）~~ 📦 随 studio 删除（2026-11-01）

> 下表是**历史实现记录**（文件已随 studio 整包删除），保留作能力清单参考。

| 文件 | 职责 |
|---|---|
| `index.tsx` | 编排（≤120 行）：左对话 / 右上下文与提案 |
| `useAiChat.ts` | 会话状态机：发送（流式）、中止、提取+校验、修复回传、应用 |
| `ChatPanel.tsx` | 消息列表 + 输入框 + 停止按钮 |
| `ContextPicker.tsx` | 选数据资源（注入 schema 元数据）与目标页面（迭代修改既有 spec） |
| `ProposalPanel.tsx` | 提案面板：校验结果、实时渲染预览、diff、「应用到页面」 |
| `ProviderSettings.tsx` | 供应商配置（baseURL/model/apiKeyRef/temperature）+ 连通性测试 |

### 生成闭环（数据流）

> 📦 下面是**原 studio 对话闭环**（studio 已删，`ProposalPanel`/`specStore.upsert` 路径不再存在）；
> 现行闭环改由 MCP 承担，见下节「MCP 服务」。

```
用户描述需求（可选：勾选资源 schema / 选中既有页面）
  → buildSystemPrompt + buildContextLines → LLM（流式输出）
  → extractSpec 提取 PageSpec v2
  → validateSpec（与浏览器/CLI 同一校验器）
      ├─ 有错误 → buildRepairTurn 把错误清单回传模型 → 模型重出（可多轮）
      └─ 零错误 → ProposalPanel：SpecRenderer 实时预览 + diffSpecs
            → 用户过目 → 「应用到页面」= specStore.upsert()（只写自有存储）
            → 菜单按 spec.group 自动出现（AppLayout specNodes），无需额外登记
```

- 提案有错误时「应用」按钮禁用——与编辑器草稿「校验不过不落库」同一条规则。
- 应用前**必须人工过目 diff**；不做自动应用（非目标）。

## MCP 服务（外部 AI agent ↔ 项目 specs 协作）

**目的**：让 Trae / Qoder / DSH / Claude Code 这类外部 AI agent 直接「看见」modu 的编排能力——
有哪些组件、怎么布局、怎么注册事件、组件间怎么交互（信号）、数据从哪里取、取哪些数据——
最终产出可校验的 PageSpec v2 并交回人工过目。MCP 是传输层（手册第 6 章结论），
工具内容由代码生成，与实现永不漂移。**studio 已删除（2026-11-01），整条链路里没有 studio 的角色。**

**实现**：`scripts/modu-mcp.mjs`（零依赖 Node 脚本，stdio 传输，另在本机回环端口提供提案拉取）。
启动：装好的 modu 用 `modu mcp`；仓库内开发态用 `node scripts/modu-mcp.mjs`。接入示例：

```json
{
  "mcpServers": {
    "modu": {
      "command": "modu",
      "args": ["mcp"],
      "env": { "MODU_PROJECT_DIR": "<项目目录>" }
    }
  }
}
```

`command: "modu"` 依赖 npm 安装形态（`npm i -g modu`，2026-11-12 起可用，见
[cli-surface.md](cli-surface.md) §4.2 / §12）。不装包、直接在仓库里用时，把上面两行换成
`"command": "node"` / `"args": ["<repo>/scripts/modu-mcp.mjs"]` —— 效果相同，只是绑定了仓库路径。

`MODU_PROJECT_DIR` 决定 agent 能读到**哪个项目**的既有页面（不设则从 cwd 向上找 `.modu/project.json`）。
典型工作目录 = 项目目录本身，此时连 env 都不用写。

**技能安装**（P2 新增）：`npm run skill:export -- --out <技能目录>` 生成 `SKILL.md`
（frontmatter + 工作流 + 硬约束 + 指南全文，251 行）。装到 DSH / Trae / Qoder / Claude Code 后，
agent 无需人工贴提示词。技能内容由 `get_skill` 实时生成，与代码永不漂移。

**先厘清方向（最容易搞反）**：不是 studio 去连 MCP，而是 **agent 以 stdio 启动 MCP 子进程**：

```
agent(Qoder/Trae/DSH)  ──stdio──►  MCP 服务（scripts/modu-mcp.mjs）
                                      ├─ 默认：写提案 ──► .modu/proposals/<id>.json ──► 人工过目 ──► 改项目 .modu/specs/
                                      └─ 显式 --allow-apply：spec_apply 直接走同一套门禁写项目 specs
```

- **MCP 是 agent 的插件**，由 agent 侧启动（stdio 子进程）；本仓库没有任何进程去「连接」它。
- **人工过目**发生在**项目文件**上：读 `.modu/proposals/<id>.json`（提案）或直接看 `.modu/specs/<id>.json`（已应用），
  确认后用编辑器/MCP `spec_apply` 落到项目 specs。
- `submit_spec` 默认**永不**直接写 spec 存储（铁律 4）；`spec_apply` 只在显式 `--allow-apply`
  启动时可用，且走与校验器完全相同的门禁（不是后门）。
- 原「studio 外部提案卡拉取」链路**已不存在**（studio 删除）；本机只读提案端口 3218 仍保留，
  但**没有内置消费者**，仅用于外部工具/脚本按需 GET。

### 完整接入步骤（以 Qoder / Trae / Claude Code 为例）

**第 1 步：起 MCP**（一个终端窗口，保持运行）

```bash
# 在仓库根；--project 指向你要编排的项目（不传则用 cwd 向上找 .modu/project.json）
MODU_PROJECT_DIR=/Users/dexter/workspace/my-shop node scripts/modu-mcp.mjs
```

看到这两行就成功了：

```
[modu-mcp] modu mcp 编排协作 已就绪（stdio；物料 26 个；项目：/Users/dexter/workspace/my-shop）
[modu-mcp] 提案服务：http://127.0.0.1:3218/proposals（只读 GET；无内置消费者，供脚本/外部工具按需读）
```

**第 2 步：在 agent 里注册 MCP**（各家的配置文件位置不同，内容一致）

```json
{
  "mcpServers": {
    "modu-studio": {
      "command": "node",
      "args": ["/Users/dexter/workspace/modu/scripts/modu-mcp.mjs"],
      "env": { "MODU_PROJECT_DIR": "/Users/dexter/workspace/my-shop" }
    }
  }
}
```

- Claude Code：`~/.claude.json` 或项目 `.mcp.json`
- Qoder / Trae：设置里的 MCP / 工具面板，选 stdio，command + args 同上
- DSH：会话的 MCP 配置同款

**第 3 步：装技能（强烈建议，省掉每次贴提示词）**

```bash
npm run skill:export -- --out .claude/skills/modu-spec   # 或 Qoder/Trae 的技能目录
```

**第 4 步：让 agent 干活，然后在项目目录里过目**

在 agent 里说「用 modu 给订单页加个统计卡」。agent 会走：
`list_materials` → `list_data_resources` → `get_spec`（改既有页）→ `validate_spec` → `submit_spec`
（或 `spec_apply`，需 MCP 以 `--allow-apply` 启动）。

然后到项目目录人工过目：看 `.modu/proposals/<id>.json` 的 diff（或已应用的 `.modu/specs/<id>.json`），
确认无误后保留/落盘——**没有 studio 可回**；要改就把意见交回 agent 重新提交。

**协议合规（曾导致 Host 注册不上工具）**：JSON-RPC 2.0 要求**每个响应都带** `"jsonrpc": "2.0"`。
早期实现漏了这个字段——自写测试（verify:mcp）能跑通，但严格的 Host（如 DSH）会判定消息不合规，
表现为 **`host-tools-pending` / 状态未知 / 工具不出现**。已修复，并在 `verify:mcp` 加了断言守这条。
另外 `initialize` 现在会回显客户端提议的 `protocolVersion` 并返回 `instructions`（Host 会展示它）。

**排错对照**：

| 现象 | 原因 | 处理 |
|---|---|---|
| 提案端口 `3218` 连不上（无内置消费者，仅外部脚本用） | MCP 没起 / 端口被占 | 先起 MCP；或改 `MODU_MCP_HTTP_PORT=3219` |
| agent 说 `list_specs` 返回 0 个页面 | 没设 `MODU_PROJECT_DIR`，且 cwd 不在项目里 | 补 env，或把 agent 的 cwd 设成项目目录 |
| agent 提交了但项目里看不到提案 | 提案写到了另一个项目目录 / 提交被拒 | 看 agent 是否拿到 `accepted: true`；被拒有 errors 清单；查该项目 `.modu/proposals/` |
| `get_spec` 报「未找到页面」 | 项目 id 与 agent 读到的不是同一个 | 确认 `MODU_PROJECT_DIR` 指向含 `.modu/project.json` 的那一层 |
| Host 显示 `host-tools-pending` / 状态未知 | ① 响应缺 `jsonrpc: "2.0"`（已修）；② Host 重启后未重新握手 | 升级到本版脚本；在 Host 里重新连接/重启 Host |
| Host 里显示「项目：modu」 | 启动时没传 `MODU_PROJECT_DIR`，cwd 落到了仓库根 | 在 MCP 配置的 `env` 里显式写项目路径 |

**工具清单**：

| 工具 | 回答的问题 | 内容来源 |
|---|---|---|
| `list_materials` | 有哪些组件、各有什么 props/事件/插槽 | `catalogSchema()`（含 refine 三件套，Node 侧注册 `refineContracts.ts`） |
| `list_capabilities` | 平台有哪些能力类型、哪些缺、限制是什么 | `platform/catalog.json`（字段/视图/动作/逻辑/权限/运维/包/产品；MCP 与 `verify:gaps` 读同一份） |
| `get_authoring_guide` | 怎么布局、怎么注册事件、组件怎么交互、怎么取数 | `buildSystemPrompt()`（catalogPrompt 全文 + 输出契约 + 示例）+ 布局/信号/取数配方 |
| `list_data_resources` | 数据从哪里取 | `.env` 配置的 PostgREST introspection + demo mock 表 + IAM 只读目录（`modu_iam.user/org`，`dataSource:"modu_iam"`） |
| `describe_resource` | 取哪些数据（列/类型/主键） | 同上 |
| `validate_spec` | 这份 spec 合法吗 | `validateSpec`（与浏览器/CLI 同一校验器） |
| `submit_spec` | 提交提案给人工过目 | 严格校验零错误后写 `.modu/proposals/`；本机回环端口 `3218` 只读暴露给脚本（无内置消费者） |
| `spec_apply` | 直接把 spec 应用到项目 | 与 `submit_spec` 共用同一校验门禁；**仅当 MCP 以 `--allow-apply` 启动时可用**（默认关闭） |
| `list_specs` | 这个项目里已有哪些页面 | 读 `<项目>/.modu/specs/*.json`（项目文件化后 agent 可迭代既有页）；未接项目时回退提案目录 |
| `get_spec` | 某一页的完整 spec | 同上，按 `id` 取全文；优先项目文件，其次提案 |
| `get_skill` | 把编排能力装成本项目技能 | 输出完整 SKILL.md（frontmatter + 工作流 + 工具用法 + 指南全文），供 DSH/Trae/Qoder/Claude Code 安装 |

**提案回环（铁律 4 不变）**：默认情况下 `submit_spec` 永不写 spec 存储——MCP 服务**无法也绝不允许**
直接落库；提交后的提案留在 `<项目>/.modu/proposals/<id>.json`，由**人工**在项目目录里过目 diff 后
决定应用（`spec_apply` 只有显式 `--allow-apply` 启动时才可直写，且走同一套 `validateSpec` 门禁）。
`validate_spec` 不过关时 `submit_spec` 直接拒收并把错误清单还给 agent，agent 自行修正重交。
studio 时代「外部提案卡拉取 → ProposalPanel 应用」的链路**已随 studio 删除（2026-11-01）**，不再存在。

**边界**：

- stdio 传输：协议消息走 stdout，一切日志走 stderr；无内置端点、无网络出站
  （`list_data_resources` 的 introspection 目标只来自 `.env` 里用户显式配置的数据源）。
- 提案 HTTP：只绑 `127.0.0.1`、只读 GET、无凭据；端口默认 3218（`MODU_MCP_HTTP_PORT` 可改）；
  studio 删除后**无内置消费者**，仅供脚本/外部工具按需读取。
- ~~已知边界：spec 存储在浏览器自有库里，MCP 读不到用户已编排的页面~~ —— **已解决（2026-10-29）**：
  项目模型把页面落成 `<项目>/.modu/specs/*.json`，MCP 经 `list_specs`/`get_spec` 直读，
  agent 可以「看现状 → 改 → 交提案」。
- **写入通道**：默认只有提案（`.modu/proposals/`）；应用到项目走两条——**人工编辑项目 specs**
  或 `spec_apply`（仅 `--allow-apply` 启动时可用），两者都过同一套 `validateSpec` 门禁（铁律 4）。
  studio 时代「落库唯一通道是 studio 人工应用」的约束随 studio 删除而转移，语义不变。
- 项目目录的定位：MCP 从 `MODU_PROJECT_DIR` 环境变量（或当前工作目录向上查找 `.modu/project.json`）
  确定「当前项目」；找不到时退化为只读提案目录，不报错。

## 网络通道声明（唯一的非数据源出网 POST）

LLM 请求是本平台**除认证 token 端点之外**第二个允许的非 GET 出网请求，边界如下
（AGENTS.md 第八节已同步登记）：

1. **只发往用户显式配置的 LLM endpoint**（`AiProviderConfig.baseURL`，配置存 `aiStore`；
   原 studio 供应商设置页已随 studio 删除，配置改由 core/MCP 侧写入，边界不变——
   OpenAI 兼容 `/chat/completions`）。没有任何内置端点，没有默认供应商。
2. **请求内容只有两种**：用户在对话里输入的文本；用户显式勾选的资源的 **schema 元数据**
   （表名/字段名/类型）。**不发送任何业务行数据，不发送其他凭据。**
3. **凭据只存引用名**（`apiKeyRef`，如 `VITE_AI_KEY`），值从 `window.__MODU_ENV__` 或
   构建期 env 解析；不落库、不进前端产物。未配置引用时允许匿名请求（本地 Ollama 等场景）。
4. 目标不是数据源——铁律 1/2/3 的只读拦截体系不受影响；AI 产出的 spec 里的取数动作
   只有 `resource.list / resource.get`；若模型输出 `resource.create/update/delete`（v2.3 起存在于 schema），
   与手工编排一样受运行时写门禁约束——仅 mock 数据源可写，真实数据源在发起任何请求前快速失败
   （见 [AGENTS.md](../../AGENTS.md) 铁律 2 v2.3 修订）。
5. 服务端落地后，此通道收敛为「经 modu-server 代理」：密钥移交服务端持有，
   浏览器只与服务端通话（届时先改本文件与 AGENTS.md，再改代码）。

## 凭据与配置

| 项 | 约定 |
|---|---|
| 存储键 | `oct-modu:<appId>:ai:v1`（ConfigName 新增 `"ai"`） |
| 供应商配置 | `{ id, label, baseURL, model, apiKeyRef?, temperature? }` 存自有存储 |
| 密钥 | 只存引用名；`.env` 里放 `VITE_AI_KEY=…`（构建期）或由 env.js 注入 `window.__MODU_ENV__.VITE_AI_KEY`（运行时，生产推荐） |
| 匿名 | `apiKeyRef` 留空 → 不带 Authorization 头（本地 Ollama / 网关免鉴权） |
| 兼容面 | OpenAI 兼容 `/chat/completions`（DeepSeek / GLM / Qwen / Moonshot / OpenAI / Ollama / vLLM）；Anthropic 原生协议暂不支持（其浏览器直连需专用头） |

## 本地模型接入（Ollama / LM Studio / llama.cpp；与 WorkBuddy · Qoder · Trae 同源）

**结论：modu 不经 AI IDE 接模型，而是与它们直连同一批端点。**
WorkBuddy / Qoder / Trae 这类 AI IDE **不对外暴露内置模型的 API**（Trae 的本地代理 `trae-proxy`
是它自身的出站链路，不是可调用的服务）；它们接入模型的路径同样是「自定义 OpenAI 兼容端点」。
modu 的供应商配置直连下面这批端点，即可与这些 IDE 共用同一套模型；若 IDE 侧配的是
one-api / LiteLLM 统一网关，modu 配同一网关地址就是"同一套 Key、同一批模型"。

| 端点 | baseURL | 模型名 |
|---|---|---|
| Ollama | `http://127.0.0.1:11434/v1` | 以 `ollama list` 为准（如 `qwen3:8b`） |
| LM Studio | `http://127.0.0.1:1234/v1` | 以 LM Studio 已加载模型为准 |
| llama.cpp server | `http://127.0.0.1:8080/v1` | 启动 server 时加载的模型 |
| one-api / LiteLLM 网关 | `http://127.0.0.1:3000/v1` | 网关内配置的模型名 |

约定（供应商设置里以上述预设一键填充，`ProviderSettings` 的 `LOCAL_PRESETS`；原 studio 设置页已删除，配置存 `aiStore`）：

- 本地端点免密钥：`apiKeyRef` 留空 = 匿名请求（`resolveAiApiKey` 不带 Authorization 头，verify:ai 有断言）。
- **http 边界**：本地端点是 http；若消费方页面部署为 https，浏览器按混合内容拦截该请求。
  本地模型适用于 dev（`http://127.0.0.1:5188` 时代）或 http 部署；https 部署请用网关 / 云端端点。
- **CORS**：浏览器直连本地端点是跨源请求（页面与端点端口不同）。Ollama 默认放行 localhost 来源
  （必要时设 `OLLAMA_ORIGINS`）；其余端点被拦时，在**本地服务的 CORS 配置**里放行页面来源，
  不在 modu 侧加代理绕过——保持「出网点只有一个、端点全部显式配置」的窄例外 2 边界。

## 验证门禁（`npm run verify:ai`，零网络）

| 断言 | 锁什么 |
|---|---|
| URL 归一化 | baseURL 各种写法都落到 `<root>/chat/completions`，且不重复拼接 |
| 提取器 | 围栏代码块 / 裸 JSON / 带解说文字 / 多个代码块取最后 / 坏 JSON 报错不炸 |
| 凭据解析 | 运行时注入优先 → env 回退 → 缺失不伪造；空引用拒绝 |
| prompt 构建 | 必含 `catalogPrompt()` 全文 + 输出契约；上下文资源与目标 spec 正确注入 |
| 内嵌示例 spec | `buildSystemPrompt()` 里的示例必须 `validateSpec` 零错误（提示词漂移即门禁红） |
| SSE 解析 | 跨 chunk 断行、`[DONE]`、增量内容提取 |
| diff | 新增/删除元素、属性变更、无变化 → 空 |
| aiStore | 配置与会话经 ConfigSource（Node 下内存降级）往返无损 |
| 应用闸门 | 有错误的提案提取后校验必报错（坏物料不能进预览/应用） |

## 非目标（明确不做）

- ❌ **自动应用**：默认仍提案制——`submit_spec` 只写提案，`spec_apply` 必须显式 `--allow-apply` 启动才可用，且走与 studio 完全相同的门禁。
- ❌ **MCP 默认直写 spec 存储**：`spec_apply` 关闭时 MCP 只产出提案文件与回环拉取；开启时才直写（同一门禁，非后门）。
- ❌ **绕过写门禁**：写动作（v2.3）在运行时只放行显式可写的数据源（当前仅 mock 内存源）；真实数据源零网络快速失败。
- ❌ **多模态/截图转页面**：只做文本对话。
- ❌ **AI 改平台配置**（权限/数据源/IAM）：产出物只有 PageSpec，边界由产出物类型物理限定。

## 差距 / 后续

- 📋 `verify:all` 已纳入 `verify:ai` 与 `verify:mcp`（断言条数以脚本输出为准，不在文档里固定）；浏览器级端到端（真实 LLM）不进门禁（网络依赖），保持零网络。
- 📦 原 studio 的「AI 修改此页」入口（`#/ai?target=<pageId>` 预选目标页）随 studio 删除；等价能力改由 MCP 承担：`list_specs` → `get_spec` 取现状 → `submit_spec`/`spec_apply` 交回。
- ✅ MCP 暴露用户已编排页面（`list_specs` / `get_spec`，读项目 `.modu/specs/`，2026-10-29）。
- 📋 服务端代理通道（密钥后移）——依赖 modu-server 落地。
- 📋 会话导出/导入（spec 沉淀进 git 评审的配套）。
