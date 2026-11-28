# 面向 agent 宿主的 DSH 插件（提案）

> 状态：**🟡 已实现（2026-11-15：独立仓 `~/workspace/modu-dsh-plugin` 全量交付，P0–P3；门禁 19 + 行为断言 26 + 端到端 8 全绿，见 §10）** · 插件仓未发 npm 包 · modu 侧两项后续见 §10 · 两项待拍板见 §8
> 归属：L3 外部集成 / **交付面**（不是平台能力层）· **不新增任何写通道**
> 上游：[cli-surface.md](cli-surface.md)（命令面唯一入口）· [app-integration-boundary.md](app-integration-boundary.md)（铁律 10 唯二通道）· [ai-authoring.md](ai-authoring.md)（MCP / skill 接入现状）

## 0. 一句话

**MCP 承担宿主无关的调用面（零维护），DSH 插件只承担宿主特定的三件事：项目绑定解析、长驻进程归属、破坏性操作的更早失败。插件是进程包装 + 治理层，不是第三条写通道；它以独立工程管理（`modu-dsh-plugin`），运行期在用户授权下获取 modu CLI，不 vendor、不进 modu 仓。**

## 1. 结论

可以做，且应该做小。三条判断：

| # | 判断 | 依据 |
|---|---|---|
| 1 | **不做**「一套命令统一所有 agent」的集成框架 | §3.1（被否方案与原因） |
| 2 | **不做**按动词表镜像的工具集（5 个） | §3.2 |
| 3 | **治理先下沉到 CLI，插件是第二层** | §3.3 —— 否则「只做 DSH 插件」会在其他宿主上留下真空 |
| 4 | **独立工程 + 授权获取 CLI** | §4.5 —— modu 仓不该知道 DSH 存在；CLI 经 npm 在用户同意后安装，零静默下载 |

插件对外只出 **3 个稳定原语**（§4.1），不是 5 个动词包装，也不是 24 个动词的镜像。

## 2. 事实基线（2026-11-14 实测，不是推断）

| 事实 | 证据 |
|---|---|
| 命令面唯一入口，动词表在 §2.2 | [cli-surface.md §2.2](cli-surface.md#L98-L129) |
| MCP 工具面（22 个，截至 2026-11-12）覆盖配置读写 + `project_*` | `tools/list` 实况；`verify:cli` 对拍 |
| **非仓库态下 `project_serve / project_stop / project_build` 被 MCP 明确拒绝**，替代列写的是「运行用并排主二进制」 | [cli-surface.md §14.1](cli-surface.md#L612-L621) |
| `--json` 已覆盖 validate / test / backup / restore / env / change / release / admin | `modu-server/src/*Cli.ts` 的 `--json` 分支 |
| `check` 与 `serve`/`hub` **没有** `--json`（前者用退出码，后者是长驻进程） | 同上（无该分支） |
| skill 分发已能把编排能力导出成可安装的 `SKILL.md` | [ai-authoring.md](ai-authoring.md#L99-L101) · `scripts/modu-skill.mjs` |
| `modu` 在干净机器上不一定在 PATH（本机实测 `command not found`） | 实操；安装态需 `npm i -g modu-platform` |
| **`modu` 没有 `--version`**（实测：按未知命令打 usage 后 exit 1，故用法入口写 `modu help`）；serve 端口读 `VITE_PORT_SERVER`（缺省 5190） | 2026-11-16 实测 `modu-platform@0.1.1`：`modu --version` → 「未知命令：--version」+ usage，exit 1 · `cli.ts` 用法行无该旗标 · `main.ts:19` 端口注释（2026-11-15 核实） |

两条决定设计方向的**传输层差异**：

| | MCP 面 | DSH 插件面 |
|---|---|---|
| 工具表从哪来 | 服务端每次 `tools/list` 现给 | 编译期写死 |
| modu 升级加了动词 | 所有宿主**自动**看到 | 必须改插件 + 重装 |
| 代码维护 | 0 行 | N 行，且随 DSH 插件 API 变 |
| 独特能力 | 只有调用面 | guard、进程归属、绑定解析 |

**推论（本文的总纲）：静态绑定的那一层，只应该包「服务端不会变的东西」。**
动词清单会变 → 不进插件；运维原语（起停、拦截、定位）不会变 → 可以进插件。

## 3. 决策记录（被否方案与原因）

本仓的规矩是把**被否的选项和原因**也写下来，否则半年后会有人重新提议同一件事，而当初否掉的理由已经没人记得（先例：[cli-surface.md §9](cli-surface.md#L350-L360)）。

### 3.1 ❌ 否：N 个宿主投射器框架（`integrate` 族）

曾提出的形态：一份能力清单 + 一套动词（list / plan / apply / verify）+ 每宿主一个投射器，把说明面（SKILL.md）、调用面（`mcpServers`）、治理面（guard / permissions）一次投射到 DSH / Claude Code / Cursor / Codex / Trae / Qoder。

**否掉的三条理由：**

1. **调用面已经被 MCP 完全覆盖，投射器的边际价值≈0。** 每个宿主真正需要的差异只是「配置文件写在哪、什么格式」——那是三行文档的事，不值得一个动词族。这一层已经在 [ai-authoring.md](ai-authoring.md#L135-L151) 手写清楚了。
2. **宿主配置格式不是 API。** `.mcp.json` / `~/.claude.json` / `config.toml` / 各家面板 UI 全是对方实现细节，随时改。N 个投射器 = N 份最脆的维护面，而且每份都要自带 `verify`，否则格式一变就悄悄坏。
3. **接口没有第二个消费者来定型。** 现在只有一个候选宿主（DSH）。只有一个消费者时抽出的「通用接口」，基本等于那个消费者的形状外面套一层间接——这正是 cli-surface 当年花一整篇文档消灭「`modu` 一词指三样东西」的教训。

> **否掉不等于永远不做。** 重开条件见 §7：出现第二个**有治理机制**的宿主（Claude Code 的 `permissions` + hooks 是唯一候选）时，接口才有第二个消费者来定型。

### 3.2 ❌ 否：按动词表镜像工具（5 个：env / verify / serve / backup / change）

初版设计抄的是「交付闭环」：`check → validate → test → serve/hub → backup → env promote → change apply`，于是想给每个动词族一个工具。

**否掉的理由**：这正是把**会变的东西**做成静态绑定。

- 动词表会变（cli-surface 自己就改过三轮：消歧 check/validate、四族迁入、L53/L54 收窄载体边界）；
- `--json` 的字段会变（P2-3 定型时就从「一行一对象」改成「单文档顶层 ok」）；
- 而插件的回报不来自「暴露更多动词」——那些动词 bash 一行就能跑。

**结论：能进 MCP 的一律不进插件**（`validate` 已有 `validate_spec`）；用 bash 一行就够的也不进插件（`check` / `test`）。

### 3.3 ✅ 采纳：治理下沉到 CLI，插件只做第二层

先修正一个容易犯的误判：**「破坏性运维零门禁」是错的**。CLI 里已经有三道状态机门禁：

| 操作 | 已有门禁 | 位置 |
|---|---|---|
| `change apply` | 只接受 `approved` 状态的 ChangeSet | `modu-server/src/changeApply.ts#状态准入` |
| `env promote` | prod 侧 `beforeHash` 并发保护，不符即跳过并报出 + 审计 | `modu-server/src/envPromote.ts#prod 侧并发保护` |
| `restore` | 默认拒绝覆盖，须显式 `--force` | `verify:backup` 的「默认拒绝覆盖」断言 |

所以其他宿主的 agent 走 MCP + CLI **不是裸奔**——判定在 CLI 里，与宿主无关。这正是「只做 DSH 插件」能成立的前提。

残余真空只有两条，都很窄：

1. **`--force` 是一次性旁路**——一条旗标就能盖掉唯一那层保护；
2. **项目目录绑错**——起错应用、改错项目（AGENTS.md §2.2.1 记过这类事故：端口/目录记错时表现为「打开的是另一个应用」）。

**处置**：

- 第 1 条**优先补在 CLI**（拟：`--force` 动词非 dry-run 时要求 `--yes` 显式确认）。判定与宿主无关的原则成立（铁律 7 同形），但插件独立成工程后它是**可选的平台硬化**、不是插件前置：插件侧 guard 已覆盖 DSH 宿主，且按铁律 10 应用侧只能提案、不能倒逼平台。CLI 改造作为独立提案推进（§6 前置行转为可选）。
- 第 2 条由插件的 `modu_project` 解决（§4.1），CLI 侧只做兜底报错。

## 4. 方案

### 4.1 工具表（3 个稳定原语）

| 工具 | 语义 | 为什么它必须是工具，而不是 bash / MCP |
|---|---|---|
| `modu_project` | 解析并回报：项目根（向上找 `.modu/project.json`）、二进制与形态（PATH / bundle / 仓库态）、版本、服务端地址与端口 | 消灭「起错应用」。MCP 的项目绑定是**每连接一份**，插件可以按调用时绑定，多项目不必堆连接 |
| `modu_serve` | `start / stop / status / logs`；start 返回 port + `/health` 摘要 | **长驻子进程挂 `ctx.effect`**：bash 的 background job 是会话级的，跨轮次会丢，也不会在插件卸载时收口 |
| `modu_apply_guarded` | 只放四个写动词：`backup` / `restore` / `env promote` / `change apply`；默认 dry-run，参数显式 | 破坏性操作需要语义级拦截（`ctx.tools.guard`），而 shell 审批是整条命令粒度的 |

**明确不做**：`check` / `test`（bash 一行）、`validate`（MCP 已有 `validate_spec`）、`catalog` / `get_skill`（MCP 已有）、`prompt` / `cockpit` / `docker`（与 agent 无关）。

### 4.2 形态与配置

Host-only bundle（**无构建工具**，直接分发 ESM JS），`inject = ['tools']`，在 `apply` 内用 `ctx.tools.register(def)` 注册，返回 disposer。唯一运行时依赖是 `@deepseek-ai/schemastery`——`Config` 必须用它声明才能生成设置 UI（参考实现 dsh-superagent 同款，DSH 公开 npm 面自带）；工具参数 schema 手写 JSON Schema，不引 zod。

**自守卫（2026-11-15 实现修订）**：破坏性拦截在**工具 execute 内**实现（版本契约、`allowProd`、`allowDestructive`、`confirm` 检查全部在自家工具入口），不用全局 `ctx.tools.guard`——宿主 guard 回调按现有参考资料无法可靠拿到「本次调用的是哪个工具」，挂插件作用域会拦到宿主全部工具（bash 等）。doc 初版写 `ctx.tools.guard` 是按引用实现照搬；语义不变（更早失败、结构化拒绝码），位置从宿主层移到工具层。

```jsonc
// package.json 关键字段
{ "name": "modu-dsh-plugin", "type": "module",
  "exports": { ".": "./index.js", "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } } }
```

```yaml
# cordis.patch.yml
- insert:
    - id: modu
      name: modu-dsh-plugin
      config: { moduBin: "", projectDir: "", servePort: 0, allowProd: false,
                allowDestructive: false, allowInstall: false, cliVersion: "", registry: "" }
      // 0 / "" = 未配置，走 §4.5 解析链与缺省值
```

二进制解析链收敛为一处，见 §4.5（四段、每段回显来源）。
`allowProd` / `allowDestructive` 默认 `false`，意味着插件**默认不能**晋升 prod、不能带 `--force`。

DSH 侧硬要求：`locale/*.json` 的 `meta.title` / `meta.description` + 原创 icon 不能省（缺了会落到默认美术资源）。

### 4.3 三条纪律（否则这个决定会在半年后后悔）

1. **工具定义是数据表，不是三段闭包。** 一个 `tools.js` 数组 + 一个通用 `execute`。将来要抽框架时是机械动作，不是重写。
2. **工具名不进 `SKILL.md`。** 技能文档永远只讲 CLI 与 MCP 的词汇（`modu check`、`spec_apply`），插件只是绑定同一语义。否则技能文档会退化成 DSH 专属，换宿主就得重写——那就绕回 §3.1 被否的东西。
3. **门禁归插件仓 CI，不进 modu 仓**：钉死 `modu-platform` 版本跑矩阵——`modu help` + 各动词 `--json` 形状 + mock ctx 行为断言（默认 dry-run / `--force` 拒绝 / `allowProd=false`），夜间任务 bump 钉版（**产出 PR、发版人工**——0.x minor 即 breaking，禁止自动 publish）。静态绑定的唯一致命失败模式是**悄悄过期**：动词改名了、插件还报旧参数，而没人发现——这是把它变成红的唯一闸门；放进 modu 仓会反过来让平台依赖宿主实现细节。

### 4.4 边界与红线

| 红线 | 说明 |
|---|---|
| **不写配置** | 插件绝不直接读写 `<项目>/.modu/*`，不内联 core 校验器，不做 spec apply。写配置仍只走 MCP（铁律 4 / 铁律 10） |
| **不打包 modu 产物** | 只依赖 PATH / `MODU_BIN` / 授权安装缓存里的入口（§4.5），不复制、不内联、不 monkey-patch |
| **不创建 ChangeSet** | `modu_apply_guarded` 只 apply 已存在的 ChangeSet，提案生成仍归 MCP / 人 |
| **不覆盖宿主配置** | 插件只写自己的 bundle 目录，不碰宿主的 `.mcp.json` 等文件 |

### 4.5 CLI 获取与版本契约（独立工程的核心）

插件是纯 L3 消费者：**只认已发布的 `modu-platform` 这一份外部产物**（与 `trend` 等项目地位相同），不 vendor、不内联、不进 `dependencies`——否则装插件就静默下载，违背「用户授权」。需求文档留在本仓（它约束 modu 对外暴露的面），代码在插件仓——契约归平台、实现归外部。

**解析链（四段，每段回显来源）**：

| 顺序 | 来源 | 说明 |
|---|---|---|
| ① | 插件 config `moduBin` | 用户显式指定 |
| ② | `MODU_BIN` env | 会话级覆盖 |
| ③ | PATH 上的 `modu` | 用户已 `npm i -g modu-platform` |
| ④ | 插件数据目录的授权安装 | `npm i --prefix <dataDir>/cli modu-platform@<pin>`——不碰全局、无需 sudo、registry 可配（镜像/私服） |

四段全空时 `modu_project` 返回 `MODU_CLI_MISSING` + 可复制的**固定**安装命令；插件不静默下载。安装由用户手动执行，或经宿主工具审批（guard 标记为需确认、收 `allowInstall: true`）后由插件代跑同一条固定命令（参数白名单，格式不变）。安装记录（版本 / bin 路径 / registry / 时间）落插件配置目录，不落 `.modu/`；升级 = 重走一次授权，不做自动升级。无 npm 环境给两条明路：手动安装后配 `moduBin`，或换 registry 重试。

**版本契约**：插件声明 `supportedModu` 范围（0.x 按 minor 钉紧，见 npm 发布章程 #4）；发布时固定一个默认 `<pin>`，config `cliVersion` 可覆盖。版本探测**读已解析 bin 同级的 `package.json`**——`modu` 没有 `--version`（§2 事实），这是唯一可靠途径（实读在 `modu-server/src/main.ts:79`）；将来加了 `--version` 插件切换即可，不构成平台依赖。**版本读不到（手动拷贝的二进制无同级 package.json）视为未知 → 写类 fail-closed 拒绝**，读类只告警。`modu_project` 每次回报 version + 兼容判定；不兼容或未知时**写类原语直接拒**（`modu_apply_guarded` 全部、`modu_serve start`——spawn 长驻进程按写类对待），读类（`modu_project` / `modu_serve status|logs`）只告警。

**serve 端口与进程**：serve 端口解析链 = 工具参数 `port` → config `servePort` → 项目 `project.json` 的 `server.url` 端口 → `VITE_PORT_SERVER`（缺省 5190，§2 事实），插件 start 必须显式传该 env、**被占即报错**（modu 纪律：拒绝启动、绝不顺延），不猜端口；子进程经 `ctx.effect` 收口（DSH 原型 `inject` 含 `subprocess`）。**项目绑定双传（2026-11-15 实现注）**：pin 0.1.0（L54 前）的 serve **静默忽略 `--project` 旗标**、只认 `MODU_PROJECT_DIR`——start 同时传 env 与旗标（指向同一目录），两代载体语义一致；门禁因此改为**逐动词无参探测**，不再信 help 散文（0.1.0 的 usage 行还漏列 `env promote`）。

## 5. 收益与成本

### 5.1 收益

| 项 | 现状（无插件） | 有插件 | 来源 |
|---|---|---|---|
| 起站一次 | 4–6 轮（起、找端口、探 `/health`、修错） | 1 轮（返回 port + health） | `modu_serve` |
| 跨会话续跑 | 需重新发现，可能撞上端口顺延 | `status` 一问即得 | `ctx.effect` 持有进程 |
| 起错应用 | 靠人记住目录 | 绑定时即报出项目根与版本 | `modu_project` |
| 破坏性操作 | 靠 `--force` 自我约束 | 默认 dry-run + guard 更早失败 | `modu_apply_guarded` |
| 插件维护面 | — | 1 个文件 + 1 条门禁 | 静态绑定成本 |

**收益结构**：主要来自 §3.3 的两条残余真空与进程归属，**不来自「省几个命令行字符」**。若只包 `check` / `validate`，这笔账是亏的。

### 5.2 成本

| 项 | 量级 |
|---|---|
| 一次性实现 | 约 4–5 人日（§6；独立工程：acquire 链 + 钉版 CI） |
| 持续维护 | 动词改名/新增时跟一次；DSH 插件 API 变更时跟一次 |
| 常驻上下文 | 3 个工具定义，约 0.4–0.6k tokens/turn |
| 单点风险 | 插件是唯一**有状态**的集成（有进程、有 config、有 API 耦合）；兜底是 MCP 通道独立存在（§7） |

对比被否的框架方案（约 2 周 + 每宿主一份维护面）：省下的是**可选性**，不是门禁成本。判断标准很实际——**未来 6 个月会不会给第二个「有治理机制」的宿主做集成**。若不会，本方案纯赚。

## 6. 分期与验收

| 期 | 内容 | 判据 | 估时 |
|---|---|---|---|
| **P0 探针** | bundle 骨架 + `modu_project`（含 acquire 四段解析链的最小闭环） | 工具出现且回报真实项目根；**插件加载失败时 MCP 通道仍在**（两者独立） | 0.5–1d |
| **P1** | `modu_serve`（`ctx.effect` 收口、端口探测、`/health` 摘要） | 起→status→停 全链；卸载插件后子进程不残留 | 1–1.5d |
| **P2** | `modu_apply_guarded`（默认 dry-run、`--force`/prod 走 guard） | 四动词负例全拒；dry-run 全绿 | 1d |
| **P3** | 插件仓 CI（钉版矩阵 + 夜间 bump + mock ctx 行为断言）+ 发布 + 文档回写 | 钉版漂移即红 | 1d |
| **前置（可选）** | CLI 侧 `--yes` 显式确认（§3.3 第 1 条，独立提案，不阻塞插件） | 非 dry-run 的破坏性操作默认拒 | 0.5d |

顺序：**P0 → P1 → P2 → P3**；前置 `--yes` 转可选（不阻塞插件）。防分裂靠负例集：P2 的 guard 与 CLI 侧判定用同一组负例对拍（§4.3-3）。

回滚：`plugin_manager` 移除 bundle 即复原；插件不持有任何状态，`.modu/` 不受影响。

## 7. 回退条件（什么时候重开框架评估）

| 触发 | 动作 |
|---|---|
| 出现第二个**有治理机制**的宿主（Claude Code 的 `permissions` + hooks） | 重开 §3.1：接口才有第二个消费者来定型 |
| 同一人跨 ≥3 个项目 → MCP 每项目一条连接（本机已有 2 条） | 重开「多项目绑定」是否值得做宿主无关方案 |

## 8. 待拍板

| # | 问题 | 选项 | 影响 |
|---|---|---|---|
| 1 | **归属** | **✅ 定案（2026-11-15）：独立仓库** `modu-dsh-plugin`，自发布 npm 包；不随 modu 仓、不做私有 profile 包 | modu 仓不该知道 DSH 存在（L3 可插拔）；门禁归插件仓 CI；「随仓发」会让平台依赖宿主实现细节，「本地 profile」会变成私有分支 |
| 2 | **prod 写权限默认值** | 建议 `allowProd: false`（插件自己永远不能晋升 prod，须人改配置放开） | 决定「谁批准上线」这件事落在哪 |
| 3 | **前置顺序** | 建议：**先前置**（`--force` + `--yes` 补在 CLI，独立提案），但插件 MVP 不依赖它——guard 先按现状 CLI 实现，前置落地后经同一负例集对拍 | 判定不能分裂成「CLI 一套、插件一套」；同时避免插件被平台改动卡住 |

## 9. 明确不做

| 不做 | 理由 |
|---|---|
| 给每个宿主做投射器 | §3.1 |
| 把命令面动词镜像成工具 | §3.2 |
| 让插件承担写配置（含 spec apply） | 铁律 4 / 铁律 10；那会是第三条通道 |
| 在插件里重新格式化 `--json` 输出 | 会造第二套输出契约，必然漂移；透传 + 3–5 行摘要即可 |
| 把 CLI 打进插件包 / 静默下载或自动升级 CLI | 违背「用户授权」；获取链见 §4.5，安装必须经宿主审批 |
| 解析散文输出 | `check` / `serve` 没有 `--json` 时走「退出码 + 端口探测 + 尾部若干行」，不猜语义 |

## 10. 交付记录（2026-11-15）

**位置**：独立仓 `~/workspace/modu-dsh-plugin`（零构建 ESM bundle；唯一依赖 `@deepseek-ai/schemastery`）。工具定义数据表在 `src/tools.js`，四段解析链与版本契约在 `src/resolve.js`，四动词装配与自守卫在 `src/verbs.js`。

**验证**（全部实测通过）：

| 层 | 内容 | 结果 |
|---|---|---|
| 行为断言（`npm test`，mock ctx + 真 socket + 真 node 子进程） | 工具表形状 / 解析链四段序 / 0.x minor 钉紧 / 默认 dry-run / `--force`·prod·confirm 三道拒绝 / 端口解析链与被占拒绝 / serve 真子进程 start→status→stop / dispose 收口 / 版本未知 fail-closed / `--json` 透传 / 安装命令形状白名单 | 26/26 |
| 钉版对拍门禁（`npm run gate`，装真 `modu-platform@0.1.0`） | pin 版安装 + 版本契约（bin 同级 package.json）+ 逐动词无参探测（backup/restore/env promote/change apply 存在且旗标齐）+ `validate --json` 单文档顶层 ok | 19/19 |
| 端到端（`scripts/e2e.mjs`，临时项目副本，仓库零写入） | 链④ install-cache 命中 + 版本回报 → 真实 serve 起站（health `apps:["bi-readonly"]` 证明双传绑定生效）→ status → stop 收口 → backup dry-run `--json` 透传 → `env_promote` PROD_REFUSED | 8/8 |

**DSH 宿主内的可见性未实测**（P0 判据「新会话里工具出现」）：需要 `dsh plugin --profile <p> add "link:$PWD"` 装进真 DSH 后验证；本仓门禁以 mock ctx 覆盖到行为层为止。这是插件仓的剩余判据，不阻塞 modu 侧。

**modu 侧两项后续（本插件实现过程发现，涉及 modu-server 源码，按铁律 10 走提案/台账，不由插件顺手改）**：

1. **发布物落后于 L54**：`modu-platform@0.1.0` 实测 `modu help` 是「未知命令」、`serve --project` 被静默忽略（只认 `MODU_PROJECT_DIR`）——即 0.1.0 构建于 L54 落地之前。建议发 0.1.1（含 L54）；插件已双传兼容两代载体，pin 不受阻塞。
2. **总用法行漏列 `env promote`**：`cli.ts` 用法总表列了 `env create` / `env list` 但没有 promote（动词本身存在且可用）。一句话修正，建议随 0.1.1 同车。

**与初版文档的实现偏差（已在 §4.2/§4.3-3 原地修订）**：拦截位置从全局 `ctx.tools.guard` 移到工具内自守卫（宿主 guard 回调拿不到工具名，全局挂会误伤 bash 等宿主工具）；Config 必须用 schemastery（DSH 设置 UI 硬要求）；门禁从解析 help 散文改为逐动词探测（散文会漏列动词）。
