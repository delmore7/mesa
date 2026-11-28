> **迁移提示（2026-11-28）**：MCP 实现已迁 MESA Pro（`mesa-pro`）；本文的 `scripts/modu-mcp*`、`verify:mcp`、工具路径均为迁移前记录，base 只保留 contracts/文档/`modu mcp` 指路。
# AI harness：modu 的领域循环供给与量化（ai harness）

> 状态：📋 提案(2026-11-25)。本文件回答三个问题：modu 的 harness 管什么、怎么供给（五入口）、
> 有无 harness 前后的变化怎么量化（含对模型能力的要求与评估）。
> 读者：维护 MCP/skill/提示词的人、评估模型选型的人、P6 路线决策者。
> 关联：[ai-authoring.md](ai-authoring.md)（core/ai 模块与 MCP 现状）· [authoring-recipes.md](authoring-recipes.md)（配方与工具边界，本文件修订其「harness=外部」表述）· [cli-surface.md](cli-surface.md)（命令与 MCP 一张皮的两面）· [zero-code-capability-roadmap.md](zero-code-capability-roadmap.md)（ZCR/KCR 口径与三波案例基线）

## 0. 一句话

**modu 提供的不是通用 agent harness（IDE），是「领域生成/修复循环 + 它的五个入口」**：循环的原子件
（LLM 客户端、提示词、提取、校验、修复回传、diff）全在 `packages/core/src/ai/`，缺的只是驱动方——
本提案补上驱动方，并让外部 harness（DSH/WorkBuddy/Claude Code/Mastra Factory）能借同一批领域件工作。

## 1. 背景与重评结论（2026-11-25）

既有结论（authoring-recipes.md §1/§7，2026-11-17）：「交互语义归 modu，视觉原型归外部 harness」——
当时把「harness」整体判为外部能力。重评结论：**过于绝对**，错在把「领域循环」连同「通用循环」一起外包。

### 1.1 证据：引擎在库里，方向盘扔了

| 原子件 | 位置 | 状态 |
|---|---|---|
| LLM 客户端（OpenAI 兼容，流式 SSE + 非流式 + 连通测试） | `packages/core/src/ai/providers.ts` | 在库，`verify:ai` 覆盖 |
| 提示词（系统/上下文/修复回传） | `packages/core/src/ai/prompt.ts:62/111/131`（`buildSystemPrompt` / `buildContextLines` / `buildRepairTurn`） | 在库 |
| 提取（容忍解说文字，取最后一个合法 JSON 块） | `packages/core/src/ai/extract.ts` | 在库 |
| diff / 会话持久化 | `diff.ts` / `store.ts`（键 `oct-modu:<appId>:ai:v1`） | 在库 |
| 校验器 / 提案通道 / MCP 工具面 | `validateSpec` / `.modu/proposals/` / `scripts/modu-mcp.mjs` | 在库 |

studio 时代的 `useAiChat` 状态机（发送→提取→校验→修复回传→提案/应用）就是平台内 harness，
2026-11-01 随 studio 整包删除——删的是壳，core/ai 一件没删。**「不做 harness」从未成立，成立的
是「循环没有调用方」。**

> **术语收口（2026-11-25 拍板）**：本仓「harness」一词一义——**驾驭层**：把 agent 的能力约束、引导成可交付
> 的那一层。它按**件**分，不按层分：**供给件**（H1 工具面）· **领域驾驭**（H2 生成/修复循环）· **交付台**
> （工作项/判决/准入/协作，见 [agent-delivery-loop.md](agent-delivery-loop.md)）· **通用驾驭**（H4，外部）。
> H3 是交互面、入口①–⑤ 是入口，都不是层。**收费边界在件上不在层上**：供给件与领域驾驭永久免费，
> 交付台的托管/协作部分收费（商业层分析在 `mesa-pro`，私有）。

### 1.2 分层：harness 切四层（H1–H4）

| 层 | 能力 | 归属 | 判据 |
|---|---|---|---|
| H1 工具面 | 物料目录 / 校验 / 提案 / 资源 schema | modu（已有，MCP + CLI 双面） | 领域契约 |
| H2 领域循环 | 生成 → 提取 → 校验 → 修复回传 → 提案 | **modu（本提案）** | 「错误→修法」映射是平台领域知识，循环效率可进门禁 |
| H3 对话壳 | 实施者与循环交互的界面 | modu 可选（cockpit，非新端） | 受众是零代码实施者 |
| H4 通用循环 | 文件系统 / bash / git / 任意工具编排 / 上下文压缩 | **保持外部**（DSH/WorkBuddy/Claude Code/Mastra Factory） | 无界动作空间，做 = 再造 IDE |

之前结论对的一半是「不做 H4」；错的一半是把 H2/H3 一起扔了。外部与内部共用 H1 同一张工具面、
同一个提案出口——是同一能力的多个驱动入口（cli-surface.md §2.3「一张皮的两面」的延长线）。

### 1.3 三个重评论据

1. **修复回传是领域知识**：`validateSpec` 错误 → 修复指令的映射（W1–W4、G14、物料词表约束）是
   modu 独有的；外部 harness 每轮靠 SKILL.md 文本重学，平台内可做成确定性一对一回传并进门禁。
2. **受众错位**：P6 愿景 ZCR 85–90% 的交付者是零代码实施者，要求他们先熟练外部 agent IDE 与
   「零代码」定位矛盾。
3. **部署边界**：本机回环/内网/数据不出域是 modu 卖点；内网现场没有外部 harness，本地 Ollama +
   平台内循环是唯一闭环。Retool「with your chosen agent harness」面向写代码的开发者，受众不同，
   不能反推。

## 2. 管理域（harness 管什么）

### 2.1 物理边界：一个项目目录的 `.modu/`

以 `examples/leave/.modu/` 实测为准（14 类）：

```
project.json  specs/*.json  models.json  menus.json  datasources.json
commands.json rules.json  machines.json  integrations.json  seeds/  tests/
iam.json  system.json  theme.json*  packs.lock.json
```

### 2.2 管理矩阵：对象 × 写通道 × 门禁（= harness 可写全集）

| 对象 | MCP 工具 | CLI 动词 | 直接编辑 | 门禁 |
|---|---|---|---|---|
| 页面 spec | `submit_spec` / `spec_apply` | 无（📋 `modu generate` 只产提案） | ✅ | `validateSpec` + W1–W4 |
| 菜单 | `menu_replace` | 无 | ✅ | `validateMenuFile` |
| 数据源 | `datasource_upsert` | 无 | ✅ | `validateDatasourcesFile` + 铁律 2 |
| 命令/规则/状态机/集成/调度/种子 | `logic_apply` | 无 | ✅ | 逻辑四键 + `modu test` |
| 模型 | — | `modu model apply` | ✅ | 模型 DSL + 迁移 |
| IAM 授权 | — | `modu admin iam` | ✅ | 校验/备份/审计 |
| 项目 / 数据包 | `project_create` / `pack_apply` | `modu new` / `modu pack apply` | ✅ | 骨架 / pack 门禁 |

### 2.3 管理动作四粒度——只管「生产」，不吞并「治理」

| 动作 | 归属 |
|---|---|
| 读现状（list/get/describe/直读文件） | harness |
| 校验与验证编排（validate/check/test/运行态走查） | harness 可编排 |
| **生成 → 提案**（唯一写产物形态：`.modu/proposals/`） | harness 核心 |
| 应用 / 评审 / 回滚 | **治理面（ChangeSet / `modu change` / cockpit），harness 不碰** |

### 2.4 域外六样（明确不管）

平台内核与物料实现（改动 = 平台发版，归 C2/C4）· 业务数据行（运行时命令通道，种子是配置例外）·
密钥值（只存引用名）· 外部系统本体（只管 `integrations.json` 定义）· host 环境（H4）· 运行态进程持有（ops）。

> **判定口诀**：文件化、可校验、可 diff、随项目目录走 → harness 可管；要发版才生效（内核）、
> 运行时才存在（数据行/进程）、平台外部（host/对端/密钥值）→ 域外。管理面 = 项目目录面，不多一格不少一格。

## 3. 供给面：五入口

### 3.1 入口清单

| 入口 | 驱动方 | 模型归谁 | 状态 |
|---|---|---|---|
| ① 外部 host 全权驱动（MCP + `repair_turn`） | WorkBuddy/DSH/Claude Code 会话 | host | P1 |
| ② ✅ `modu generate`（CLI 内循环；燃料 §4.3） | CLI 进程 | modu 侧 provider（本地/网关/自有 key） | P1 |
| ③ `spec_generate`（循环即 MCP 工具，host 一键） | host 调一步 | modu provider | 📋 提案候选（P2 后评估） |
| ④ A2A 借进程（外部 agent 当生成后端） | serve/CLI 循环，回合委托外部 agent | 工具侧 | 实验（P3+） |
| ⑤ cockpit 对话提案页 | 浏览器 + serve | 视燃料路径 | 可选（P2） |

全部收敛同一出口：`.modu/proposals/` 同一格式、`spec_apply` 同一门禁、应用必经人审/ChangeSet。

### 3.2 与 MCP 的关系：连接器给不了宿主，但能递领域件

MCP 是传输层（server 永远是被调方，循环在 host 进程里）。modu 经连接器外供的领域件：

| MCP 面 | 内容 | harness 角色 | 状态 |
|---|---|---|---|
| `tools`（22 个，以 `verify:mcp` 输出为准） | 物料/校验/提案/资源 | H1 工具面 | 已有 |
| `instructions` | initialize 返回 | 会话引导 | 已有 |
| `prompts`（协议原语） | ✅ 2026-11-25 已注册 `modu-authoring` / `modu-repair` 两个模板（正文复用 authoringGuide/buildRepairTurn，不新增副本），host 一键填参 | 配方递送 | ✅ |
| **`repair_turn(errors)`（新增工具）** | `buildRepairTurn` 的 MCP 化：结构化错误清单 → 确定性修复指令，**零网络零 LLM 纯查表** | 修复领域件外供 | ✅ 2026-11-25（`verify:mcp` 138 项） |

`repair_turn` 的效果：host 模型出坏 spec → `validate_spec` 报错 → `repair_turn(errors)` 拿修法 →
回传重出——外部 harness 的修复效率追平平台内循环。**入口①的成败押在它上**，优先级高于 `runner.ts`。

实现纪律：`modu generate` 与 MCP 不经协议自环，直调同源核心函数（先例：`modu validate` 直调 `validateSpec`
而非调 MCP 工具）。为此把 `scripts/modu-mcp.mjs` 里提案落盘/校验拒收逻辑提为共享模块，两面各包一层皮；
`verify:mcp` 现有断言面不破只增。

## 4. 模型接入：燃料路径

**拍板（2026-11-25）：主路径 = ①借宿主 + ④借进程；直连能力保留（本地模型/网关/自有 key 兜底）。**
serve 不以直连云端大模型为主路径。

### 4.1 三条路径

| 路径 | 模型额度归谁 | 循环在哪 | LLM 出网点 | 定位 |
|---|---|---|---|---|
| **① 借宿主（主）** | WorkBuddy/DSH（其订阅/内置额度） | host 会话 | modu 侧**零** | 主线；`repair_turn` + `prompts` 是配套 |
| **④ 借进程（主，A2A 委托）** | 工具侧 | modu 侧循环，LLM 回合委托外部 agent | 零（走 A2A 通道） | modu 侧需要循环但无自有模型时 |
| **直连（保留）** | modu 自己 | modu 侧 | CLI/serve → 端点 | 无工具环境兜底：本地 Ollama / LM Studio / llama.cpp / one-api/LiteLLM 网关 / 云端自有 key |

硬事实（ai-authoring.md 既有调研）：WorkBuddy/DSH/Qoder/Trae **不对外暴露内置模型 API**——「借」
只能借宿主（连模型带循环）或借进程（A2A 委托），不存在「调它们的模型 API」第三条。借宿主路径下
`/api/ai` 代理端点根本不需要建；cockpit 对话壳（入口⑤）也随之变轻——低门槛入口本来就是工具会话，
cockpit 只需「提案工作台」（看 diff、走 ChangeSet），这个它已经会了。

### 4.2 A2A 借进程（④）的契约与边界

serve/CLI 的循环需要一次 LLM 回合时，不发 HTTP 而是给外部 agent 发任务：「按此 prompt 产出
PageSpec JSON」→ 收回复 → `extractSpec`（已容忍解说文字）→ 校验 → `repair_turn` 回传再委托。
外部 agent 相当于「自然语言 API」。已知代价：异步时延（邮件式轮次）、无流式、返回形状不可控、
额度对账难——P3+ 实验，不进主线交付承诺。

**opencode 借进程（2026-11-26 探测 + 适配器落地）**：

- 能力面（实测 v2.2.5）：`opencode models` 列模型（含免费模型如 `opencode/deepseek-v4.1-flash-free`、
  `litellm/Kimi-K3`、`ollama/qwen3.6`）；`opencode run --format json -m <model>` 输出 NDJSON 事件流
  （`type:"text"` 取正文，`step_finish` 带 cost/tokens）；另有 `serve`（v2 API/网页服务）与 `acp`（Agent Client Protocol）。
- **关键收益**：模型选择从「宿主 UI 的动作」变成**一个参数**，借宿主评估可以脚本化。
- 适配器：`scripts/ai-cli/opencodeFuel.ts`（仓库态研发入口；服务端二进制不背 catalog/zod，R6a）；`modu generate --opencode <model|default>`；
  NDJSON 解析 + 超时 + 不重试；`verify:ai` 56 项（假二进制端到端覆盖成功/非零退出）。
- **真机冒烟未通过（如实记录）**：首次手工 `opencode run` 成功（~4s，带 cost/tokens）；数分钟后**所有**调用
  （control / `-m` / `--auto` / `--standalone`）均 35–90s 无任何输出而超时；
  `opencode service status` 显示后台服务 `http://127.0.0.1:49374`，`opencode service stop` 未清掉
  `opencode serve --service`（pid 仍在）。**判断是 opencode 守护进程/会话状态卡住，不是适配器问题**。
  下一步：杀掉该 service pid → 重启后重试；仍不通就改走 `opencode serve` 的 HTTP API（显式端口 + OpenAPI）而非 CLI。

**pi 借进程（2026-11-26 实测打通 + 适配器落地）**：

- 真实冒烟通过：`modu generate --pi freeflow/kilo-auto/free --rounds 1` → 一轮产出合法提案（cost=0）；
- 适配器 `scripts/ai-cli/piFuel.ts`：`pi -p --mode json --model <m>`，取 `agent_end.messages[]` 里
  最后一条 assistant 的 `content[].text`；`stopReason:"error"` + 空正文必须抛错（不能当空串继续）；
- **不变量**：spawn 前必须 `delete env.NODE_OPTIONS`——WorkBuddy 的沙箱 shim 会注入每个 node 进程，
  pi 删自己的锁目录时被拒并抛栈退出（verify:ai 用假二进制回显 NODE_OPTIONS 把这条钉住）；
- 可用模型面：`pi --list-models freeflow` 32 个免费模型；本机实测 `freeflow/kilo-auto/free` 可用，
  `ovh-free/Qwen3.8-27B` 与 `nemotron` 当前 `stopReason:error`（上游不稳，不代表适配器问题）；
- opencode 侧（v2.4.1）已配 provider 均不可达（LM Studio :1234 / LiteLLM :4000 全拒），
  免费模型需 Zen 授权——所以本机「借进程」的现实可跑路线是 pi。
- **opencode 免费模型实测（2026-11-26，按你的偏好优先试）**：短 prompt（"只回复 pong"）在
  `opencode service restart` 之后 **3.7s 返回、cost=0**；但拿整份 catalog 当 transcript 时
  **单条任务 >10 分钟仍未返回**（`opencode run` 超时被杀）。结论：opencode 免费模型适合短交互，
  **不适合作为循环燃料**（除非把系统提示词压到很小，那是另一项工程）。
- **免费模型门槛表未产出（外部阻塞，非代码）**：2026-11-26 第三轮扫了 4 路上游——
  `kilo-auto/free`、`nvidia/nemotron-3.5-lightning:free`、`openrouter/free` 均回
  `429 PROMOTION_MODEL_LIMIT_REACHED`，`cline/nemotron-3.5-super-vl` 秒回 `stopReason:error`；
  判断是 freeflow 网关侧共享的推广额度用尽。恢复后的执行命令：
  `modu eval --tasks scripts/fixtures/benchmark-ledger.json --pi freeflow/kilo-auto/free --rounds 4 --json`。
  以下是首轮观察到的现象，保留备查：批量调用约 3–5 次后上游回
  `429 PROMOTION_MODEL_LIMIT_REACHED`（KiloCode 网关：「Sign up for free… Or come back later」）；
  其余 freeflow 上游（OVH / nemotron / openrouter）当前 `stopReason:error`。
  已拿到的事实：**单次真实链路成功**（`generate --pi` 一轮出合法提案，cost=0）；
  批量数字等配额恢复或换上游后补。`MODU_AI_PI_TIMEOUT_MS` 可调超时（缺省 240s）。

**◐ 2026-11-26 A2A 客户端已落地**（`packages/core/src/ai/a2a.ts`）：

- 发现 `GET {base}/.well-known/agent-card.json`；调用 `POST {base}` JSON-RPC `message/send`（A2A v0.3 形状）；
  返回体兼容 `Message.parts[]` 与 `Task.artifacts[].parts[]`；
- `modu generate --a2a <url>` / `modu eval --a2a <url>` 直接可用（不需要模型与密钥）；
  transcript 按角色标注后合成一条 user 消息（A2A 侧只有 user/agent 两种角色）；
- 失败不自动重发（对端可能计费），交回循环决定；
- **口径**：A2A 评估的是「对端 agent + modu 循环」，与直连“裸模型”不可横比；
- **边界**：这是一条出网通道，上生产前必须在 AGENTS.md 第八节登记（当前仅实验开关）。
- 已用本地 stub agent 端到端钉住形状（verify:ai 55 项），真宿主接上只需核对两个常量。

### 4.3 直连路径的配置与密钥纪律（保留能力）

| 优先级 | 来源 |
|---|---|
| ① | flag：`--base-url` / `--model` / `--api-key-ref`（一次性排障） |
| ② | env：`MODU_AI_BASE_URL` / `MODU_AI_MODEL` / `MODU_AI_KEY_FILE`（密钥文件引用，对齐 apps.json `*_FILE` 纪律） |
| ③ | 项目 `.modu/ai.json`：`{ baseURL, model, apiKeyRef, temperature? }`——URL 随项目走，**只存引用名不存值** |
| ④ | 都缺 → 显式报错给两条路，不猜地址 |

`resolveAiApiKey()` 注入 Node 源（浏览器 `window.__MODU_ENV__` → `import.meta.env`；CLI `process.env`）。
密钥永远只在环境里，不进任何配置文件/日志/提案。本地端点（Ollama `127.0.0.1:11434/v1` 等）匿名可用，
✅ `modu doctor --ai` 直调 `testProvider()` 先给 0/1 判定（查燃料不发请求；连通才发一条 ping）。Anthropic 原生协议仍不支持（走网关转译），边界不变。

### 4.4 网络通道声明（AGENTS.md 第八节落地时同步）

窄例外形状不变、进程换了：仍是「除认证 token 外唯一非 GET 出网 POST」，目标仍只有显式配置的
OpenAI 兼容 endpoint，内容仍只有 prompt 文本 + schema 元数据（不发送业务行数据）。变化仅一句：
出网主体为 CLI 与 serve 两个后端进程（浏览器直连随 P2 服务端代理落地收敛）。A2A 借进程路径走
集成通道不走此例外。

## 5. 形态与端（进程与 UI）

### 5.1 对话框不是循环的必需件

循环内的「对话」是模型↔校验器（`buildRepairTurn` 全自动，人不可见）。人的参与点只有三个：
**输入一句、过目 diff、（不满意）再给一句**。P1 的产品形态就是命令行——✅ `modu generate`
--project <dir> --prompt "..." [--resource x] [--target <pageId>] [--rounds 6]`，跑完到
`.modu/proposals/` 看提案。循环幂等：不满意改 prompt 重跑，新提案新 id；`aiStore` 会话持久化是
增强件不是前置件。

### 5.2 进程形态对账（「只有命令没有云」的答复）

| harness 服务性需求 | 承担者 | 结论 |
|---|---|---|
| 短任务循环（秒~分钟级） | CLI 进程即运行时 | 已成立 |
| 流式对话（若做入口⑤） | serve 加 `/api/ai`（既有进程加面，非新进程） | 可选 |
| 定时/后台（夜间 drift→提案、批量种子页） | serve 调度器（`schedules.json`，注册一条调度命令） | 机制已在跑 |
| 修复指令外供 | MCP stdio 子进程，host 按需拉起 | 已成立 |
| 多用户并发会话/团队看板 | **不做** | 受众单人低频；协作由 git + ChangeSet 承担 |

**为什么不需要云：状态在文件，进程只是执行器。** Mastra 需要 durable agents 是因为循环状态在进程里；
modu 的输入、过程（错误清单可落盘重放）、输出（提案文件）全在文件里——持久化=文件系统、版本化=git、
审计=既有 audit、协作=提案+ChangeSet。CLI 是无状态执行器，任何人可用 cron/CI/通用 harness 把它编排成
服务（modu 站在被组合一侧）。诚实边界三条：多会话流式并发（受众定义外）、goals 式天级长循环（`--rounds`
上限即拒绝）、事件驱动唤醒（远期提案，内网优先级低）。

### 5.3 端纪律

入口⑤若做，落 **cockpit**（实施者、低频、配置类），不进 workbench；形态有界——输入框 + 流式区 +
提案卡（校验/diff/提交），第一版可砍多轮会话，绝不长成「平台内 ChatGPT」（H4 滑坡）。P1 验收不含
任何 UI 断言。

## 6. 量化：指标与比较方法

### 6.1 对照组设计

「无 harness」基线 = 既有案例三波交付数据（pm/approval/asset，16 条需求全 C0、KCR=0，外部 host 裸
驱动：MCP 工具面 + skill 文本，无 `repair_turn`、无配方模板、无内循环）。量化 = 同一批需求台账重放，
三组对比：

| 组 | 驱动方式 | 数据来源 |
|---|---|---|
| 基线 A | 外部 host 裸驱动（现状） | 案例复盘已有（roadmap 三波 + gaps 台账） |
| 实验 B | 外部 host + `repair_turn` + MCP `prompts` | P1 后测 |
| 实验 C | `modu generate` 内循环（本地/网关燃料） | P1 后测 |

### 6.2 指标四组

**组 1 · 循环性能（机器测，零网络）**

| 指标 | 定义 | 测法 |
|---|---|---|
| FPR 一次通过率 | 模型首轮输出直接过 `validateSpec` 的比例 | 坏 spec 语料回放（§6.3） |
| RCR 修复收敛率 | ≤N 轮（默认 6）内收敛到零错误的比例 | 同上 |
| 收敛轮数分布 | 按错误码分组的平均修复轮数 | **直接量化 `repair_turn` 价值**：B/C 组应显著低于 A 组 |

**组 2 · 作者效率（人测）**

| 指标 | 定义 |
|---|---|
| TTSP | 需求 → 可用提案的时间（含人工等待） |
| 人工干预次数 | 每条需求人介入次数（改 prompt、手修 spec、贴错误回模型） |
| 每合格提案成本 | token 数（仅 C 组可测；B 组额度在 host 侧测不到——诚实边界） |

**组 3 · 覆盖与门槛（平台测）**

| 指标 | 定义 |
|---|---|
| 提案来源分布 | proposals 元数据 `source`（host/cli/manual）占比——harness 采纳度直接读数 |
| 入口步骤数 | 一次生成的前置操作数：A 组（装 host+配 MCP+装 skill）vs C 组（一条命令） |
| ZCR 增量 | 对齐既有口径（需求台账按用户可见需求计数） |

**组 4 · 不变量（守门，否决级）**

| 指标 | 判据 |
|---|---|
| KCR | **保持 0**——harness 引入后平台源码被改才能交付 = harness 越界，违规 |
| 提案制 | 应用动作 100% 经人审/ChangeSet，无绕过 |
| 出网点形状 | 仍是「认证 + LLM 端点」窄例外（A2A 走集成通道另计） |

### 6.3 测量设施：不建观测层，指标从文件和门禁里算

1. **坏 spec 语料库** ✅ 2026-11-25 落地：`scripts/fixtures/ai-bad-specs.ts`（从 canonical EXAMPLE_SPEC 派生 5 类坏法），
   `verify:ai` 逐条回放并锁「失败理由不变」（放宽校验器必须同时改语料=有意的）。
   纠正（2026-11-26）：**未知属性一直是 error**（`{ type: "DataTable", props: { bogusProp: 1 } }` → 报「无此属性」+ 可用清单）。
   此前记录的「能过」是探针把键写在元素顶层造成的误判，该结论已作废。

   原方案：现成材料——案例历史踩坑（隐式 uuid 主键、timestamptz、`concat` 误用、
   W1–W4 空交互、G14 props 形状）+ 各案例 `tests/` 反例工件，编成固定语料。`verify:ai` 用 mock
   provider 注入响应序列，三组跑同一语料输出轮数对比——**全零网络、进门禁**（与 MBEL 语料双跑
   `runConformance` 同一纪律）。
2. **提案文件即遥测**：`.modu/proposals/<id>.json` 加三个元数据字段——`source`（host/cli/manual）、
   `rounds`、`firstErrors`；`modu metrics` 聚合。零埋点。
3. **案例重放**：asset 16 条需求台账三组各跑一遍，人工干预用 git 历史与提案 diff 计数。

### 6.4 判据（P1 验收口径）

- `repair_turn` 有效性：同一坏 spec 语料，B 组收敛轮数比 A 组**降 ≥50%**，或 FPR 翻倍；
- 📋 `modu generate` 循环：RCR（≤6 轮收敛）≥ 90%；
- 组 4 全绿是**否决级**——效率指标再好看，KCR≠0 或提案制被绕过即失败。

### 6.5 诚实边界

量化覆盖**校验域**（合法性/收敛/成本），不覆盖**评审域**（页面好不好用、语义对不对业务）——后者
仍人工验收，指标只记录不判分。B 组模型成本测不到，主对比指标选轮数不选 token。单人重放不是严格
A/B，结论按「案例复盘」口径写（与三波案例同标准）。

## 7. 模型能力要求与评估（「中弱模型干好活」方案）

### 7.1 任务画像：循环对模型的每次要求

| 维度 | 实际负担 |
|---|---|
| 输入 | system = 输出契约 + catalogPrompt（物料词表）+ PageSpec 骨架与内嵌示例 + IF 配方段（`buildSystemPrompt` 代码生成）；user = 需求一句 + `buildContextLines` 资源 schema；修复轮 = 错误清单。**token 规模以 `modu prompt` 实测为准，文档不固定数字** |
| 输出 | 单个 PageSpec JSON 围栏块，2–6KB，嵌套 4–6 层，键名英文、值可中文；`extractSpec` 容忍前后解说文字 |
| 上下文 | ≥32K 足够——**这不是长上下文任务**（catalog+guide+context+errors 远小于 128K 级场景） |
| 轮次 | 1 次生成 + 0–N 次修复（默认上限 6，`--rounds`） |

### 7.2 能力维度六项

| 维度 | 对应判据层 | 为什么 |
|---|---|---|
| 指令遵循（输出契约：只出 JSON 围栏块） | L0 | 最关键；决定 `extractSpec` 成功率 |
| 结构化输出稳定性（长 JSON 语法/嵌套闭合） | L0/L1 | validateSpec 语法层错误 |
| 上下文容量 | 前置 | 32K 级即可 |
| 模式选择（需求 → IF 配方匹配） | L1 | W1–W4 警告率、IF 符合率 |
| 修复执行（把确定性修法应用到最小改动） | L1 | `repair_turn` 后的收敛轮数 |
| 双语（中文需求、英文键名） | L0 | 中文提示词里的英文结构词 |

### 7.3 四级判据（机器判到 L2，L3 人工）

| 级 | 名称 | 判据 | 含义 |
|---|---|---|---|
| L0 | 提取层 | `extractSpec` 取到合法 JSON | 「能出活」 |
| L1 | 校验层 | `validateSpec` 零错误零 W 警告 | 「能进提案」 |
| L2 | 行为层 | 页面 DSL 用例通过（案例 `tests/` 页面场景） | 「能用的活」 |
| L3 | 语义层 | 对参考实现的 diff 可接受（人工/结构相似度代理） | 「干好的活」 |

### 7.4 模型分档与目标

| 档 | 例 | 目标 |
|---|---|---|
| 强 | GPT-5.x / Claude / Gemini 级 | L3 直接过，harness 锦上添花 |
| **中（目标档）** | DeepSeek-V3 / GLM-4.x / Qwen3-14B+ / Kimi | **L1 全绿 + RCR(≤6 轮) ≥ 90%** |
| 弱/本地 | Qwen3:8b / Llama-3.1-8B 级 | 配 harness 四杠杆后 L1 ≥ 80% |

**为什么中弱模型有机会**（结构性原因，非侥幸）：输出空间有界（DSL 词表而非自由代码）；修复映射
确定性（`repair_turn` 查表非推理）；结构可模板化。通用编码对模型的隐性要求（多文件规划、API 记忆、
长上下文追溯）在 spec 生成里一个都不存在。

### 7.5 弱模型四杠杆（harness 降低模型门槛的手段，可消融量化）

| 杠杆 | 机制 |
|---|---|
| ① 配方约束 | IF-1..IF-6 先定结构，模型选模式不发明结构 |
| ② `repair_turn` | 错误→修法确定性查表，模型只执行编辑 |
| ③ scaffold 模板填空 | `modu scaffold` 已有——模板铺好结构，模型只填业务字段，**任务从「生成」降为「填空」** |
| ④ 任务拆小 | 一页一区块生成再合并，压低单次输出复杂度 |

### 7.6 评估方案

1. **基准任务集** ◐ 2026-11-25 骨架落地：`packages/core/src/ai/benchmark.ts`（结构期望打分器 + `runBenchmark`，零网络）
   + 案例台账 12 条：`scripts/fixtures/benchmark-ledger.json`（从 lab-compliance/asset/approval/bi-readonly 的真实案例 spec 派生，
   期望=参考实现的「功能物料」集合；用 `modu eval --tasks` 外挂）
+ `core/ai/benchmarkTasks.ts`（8 条骨架任务，覆盖列表/表单/详情/看板/时间线/指标/树/日历）；
   真实任务集可用 `modu eval --tasks <file.json>` 外挂，稳定后再进 core。
   诚实边界：期望只到「物料 + 根类型 + 轮数」，12–16 条真实任务集仍待从案例台账抽取。

   原方案：12–16 个任务，从案例（lab-compliance/asset/pm/shop）需求台账抽取，每任务 =
   prompt + 资源 schema + 参考实现（案例 spec 即参考答案）+ 页面用例。
2. **评估矩阵**：任务集 × 模型分档 × 消融（裸 prompt / +配方 / +配方+repair_turn / +scaffold）——
   消融列直接量化「harness 件对弱模型的抬升」。
3. **双层设施**：
   - **门禁层（零网络）**：固定录制的响应 fixture 进 `verify:ai`——只测循环逻辑不测模型（与
     verify:all 零网络纪律一致）；
   - **离线评估层（真网络，不进门禁）**：📋 `modu eval --model <id>`（规划动词，或 scripts/ai-eval），选型/
     季度时手动跑，报告按「案例复盘」口径归档，产出**模型门槛表**（哪些模型过线）。
4. **门槛画像（「最低可用模型」定义）**：L1 ≥ 80% 且 RCR(≤6 轮) ≥ 90% 且 token 成本可接受。
   过线模型进门槛表；门槛表随语料与配方演进季度复测（防模型/提示词漂移）。
5. **判读规则**：评估只覆盖 L0–L2 与成本；L3 永远人工（与 §6.5 同一条诚实边界）。

#### 门槛表 v1（2026-11-26 实测，离线，不进 CI）

命令（可复现）：`modu eval --tasks scripts/fixtures/benchmark-ledger.json --base-url https://api.deepseek.com --model deepseek-flash --rounds 6 --json`

| 指标 | deepseek-flash | deepseek-chat |
|---|---|---|---|
| **v0.2.0 复测（2026-11-26，核心物料口径）** | **L1 12/12 · 核心命中 100% · 平均 2.0 轮 · FPR 0** | 旧口径数据见下表（未重跑） |
|---|---|---|
| L1（生成合法 PageSpec） | **12/12 = 100%** | 9/12 = 75%（3 条 6 轮未收敛） |
| RCR（≤6 轮收敛） | **100%**，平均 **2.0 轮** | 75%，平均 2.3 轮 |
| FPR（首轮就过） | 0/12 | **8%**（1/12） |
| **核心物料命中** | **92%**（11/12） | 67%（8/12） |
| 旧口径（全集匹配，仅存档） | 25% | 17% |

**判读**：`deepseek-flash` 更适合这条循环（更稳、更全）；`deepseek-chat` 有 3 条 6 轮不收敛，
表现为反复生成不完整/被修复回传打转——**假设**是它的推理输出挤占了生成长度，导致 JSON 被截断
（未验证，不做结论）。两者共同的一处偏差是把 `DataStat` 写成 `Stat`（近义词）。

**口径变更（2026-11-26）**：期望从「参考实现全集」收敛为**核心数据面子集**
（`DataTable`/`DataForm`/`Chart`/`Gantt`/`Kanban`/`Tree`/`Calendar`/`Timeline`/`Stat`/…），
prompt 补了「至少做出该页面的核心数据面」。同一模型（flash）从 25% → **92%**，
唯一未中的一条是把 `DataStat` 写成 `Stat`（同类近义词）——证明旧口径测的是「猜排版」。

**读法**：两个模型都过 L1/RCR 门槛（≥80% / ≥90%），flash 更稳、chat 更快但有一次不收敛；
严格物料匹配都低——原因主要是**任务给得不够细**（prompt 只说「与该案例一致」，没给字段与资源 schema），
模型合理地做出更简的页面。所以这一列只作结构代理，**不能**当作「模型不行」的证据。

**下一轮改进（已定方向，不需决策）**：台账任务的期望从「参考实现的全集」改成「核心物料子集」
（`DataTable`/`DataForm`/`Chart`/`Gantt`/`Kanban`/`Tree`/`Calendar`/`Timeline` 这类骨架物料），
并给 prompt 补一行资源与字段提示——否则测的是「猜我们排版」而不是「能不能干活」。

**判读**：主体物料（`DataTable`/`DataForm`/`Drawer`/`FilterBar`/`Chart`/`Stat`）几乎都出现，
缺的是提示条、附件上传、页签、详情块这类「做得更完整」的物料——说明该模型**已过 L1 门槛**，
差距在需求理解深度而非语法/结构。严格物料匹配只作**结构代理**，不作质量判决（L3 仍人工）。

**踩坑记录（影响过一版结论，必须记）**：首次跑 12 条全 0%，原因不是模型，而是 `eval`/`generate`
**没有注册物料契约**（`import "@modu/core/spec/contracts/index.ts"` 的副作用）——`validateSpec`
在空物料表上把所有元素判成「未知物料（可用：）」。该坑会让**任何**新加的 CLI 校验路径全红，
已修复并写成注释纪律（见 `specValidateCli.ts` 同款 import 顺序）。

## 8. 与 Mastra Factory 对照（业界佐证，2026-11 检索）

| 维度 | Mastra Factory | modu 本方案 |
|---|---|---|
| harness 定义 | 通用运行时管理（durable/goals/schedules/signals/AgentController） | 领域生产循环 |
| 宿主归属 | 框架自己当 harness（AgentController 进程内） | 领域循环内化；通用循环外置给 host |
| 管理对象 | 代码仓库（clone 进沙箱） | 一份 `.modu/` 配置目录 |
| 交付单元 | PR（diff + 测试，**人审**） | 提案（**validateSpec 机器先判**，人再审） |
| 门控性质 | 流程性（阶段门） | **语义性**（校验器判对错） |
| 动作空间 | 无界（`createCodingAgent` 给文件+shell） | 有界（DSL 词表） |
| 循环时长 | 长（天级 session、断线重连、steer） | 短（一条 prompt → 提案，轮数上限） |
| 受众/部署 | 工程师；三形态含云 | 零代码实施者；单二进制本机 |

三个结构性结论：① Mastra 曾把产品命名为 Harness 后改名 AgentController，自问「框架提供
tools+memory+runtime，框架本身不就是 harness 吗」——**是 H1/H2 判给 modu 的业界佐证**；
② 交付单元差异是本质的（PR 人审 vs 提案机器判），声明式 DSL 的结构红利；③ **非竞品是异构层，
可组合**——Factory 本身可充当某 modu 项目的外部 H4 harness（clone 仓库、沙箱改 `.modu/`、PR 交付），
与 DSH/WorkBuddy 经 MCP 驱动同属入口①。

借鉴清单：沙箱交付原则（从不碰本地 checkout——modu 提案制天然同构，引为设计印证）；显式门控阶段化
（每阶段独立自动/人工——P1 的「生成自动、应用人工」是其最小形态）。
不抄清单：durable agents/长会话/steer（状态文件化后无进程状态可保）、`createCodingAgent`（=H4）、
多 agent 专职团队（确定性循环不需分工）、schedules/signals 运行时（业务调度与 outbox 已有）、
云端托管形态（与单二进制/本机回环冲突）。

## 9. 分期与验收

| 期 | 内容 | 验收 |
|---|---|---|
| **P1a · 共享模块 + `repair_turn`** | ✅ 2026-11-25 已落地：`packages/core/src/spec/proposal.ts`（策略与 io 分离，MCP/CLI 共用）+ 两个入口注入 + `repair_turn` 工具（`verify:cli`/`verify:mcp`/`verify:ai` 全绿）；✅ `prompts` 原语已注册（两个模板，verify:mcp 142 项） | `verify:mcp` 138 项（原 135，+3 条 repair_turn 断言）；§6.4 的 B 组量化待真模型测量 |
| **P1b · 📋 `modu generate` CLI 循环（规划动词）** | ◐ 2026-11-25：`packages/core/src/ai/runner.ts`（生成→提取→校验→修复→收敛，燃料注入）+ 提案 `meta{source,rounds,firstErrors}` 已落地（`verify:ai` 40 项）；✅ 2026-11-25：`modu generate`（server 载体 + dispatcher 转发）、`core/ai/fuel.ts`（flag→env→`.modu/ai.json`，含 `resolveKeyRefValue`）、`modu doctor --ai`（燃料+连通）、`--dry-run` 零网络；📋 待补：`modu eval`、门槛表 | `verify:ai` 44 项（含燃料三级优先级与 CLI `--dry-run` 冒烟）零网络 ✅；RCR ≥ 90% 待真模型测量 |
| **P2 · 评估与门槛表** | ◐ 2026-11-25：坏 spec 语料库进门禁（5 类坏法）+ 基准骨架（打分器/`runBenchmark`/4 条任务，`verify:ai` 48 项）；✅ `modu eval` CLI 已落地（离线真模型；`--dry-run` 零网络列任务；门禁仍只跑 mock 回放）；✅ 案例台账任务集 12 条已落（`benchmark-ledger.json`，进 `verify:ai` 形状/物料门禁）；📋 待补：真模型跑一遍归档门槛表 v1 | 中档模型过目标线；弱档 + 四杠杆 L1 ≥ 80% |
| **P3+ · 可选演进** | `spec_generate`（入口③）、A2A 借进程（入口④）◐ 客户端已落地（`--a2a`）、cockpit 对话壳（入口⑤） | 各自另立提案，评估后定 |

每期独立可验收；组 4 不变量（KCR=0 / 提案制 / 出网点形状）全程否决级。

## 10. 明确不做

- ❌ 通用 agent IDE（H4：文件系统/bash/任意工具编排/上下文压缩）——外部 harness 的地盘。
- ❌ 视觉原型 harness 内化——沿用 authoring-recipes.md：原型归外部，产物不进交付链。
- ❌ 自动应用 / 第三条写通道——提案制铁律不变，应用只走 `spec_apply` 同门禁。
- ❌ durable agents / 长会话 / 多用户并发会话服务——状态在文件，进程只是执行器；受众单人低频。
- ❌ serve 以直连云端大模型为主路径——主路径借宿主/借进程，直连仅本地模型/网关/自有 key 兜底。
- ❌ 模型评估进网络门禁——离线评估层手动跑，门禁只测循环逻辑（fixture）。

## 11. 落地时必改的文档

| 文档 | 改什么 |
|---|---|
| `authoring-recipes.md` §1/§7 | 「harness=外部」表述改为 H1–H4 分层表述；视觉原型边界保留 |
| `ai-authoring.md` | 现状节补 📋 `modu generate` / `modu eval`（规划动词）与 `repair_turn`；「平台内对话」从已删除改为循环回归（CLI 形态）；服务端代理条目改为「燃料三路径」 |
| `cli-surface.md` §2.2/§2.3 | 动词表加 📋 `modu generate` / `modu eval`（规划动词）；对照表「写 spec \| 无」注记 `modu generate`（只产提案） |
| `AGENTS.md` 第八节 | 网络通道声明：出网主体为 CLI 与 serve 两个后端进程 |
| `zero-code-capability-roadmap.md` | P6 指标接 §6 四组（提案来源分布等） |
