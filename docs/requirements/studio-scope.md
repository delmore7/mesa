# studio 产品形态与实现路线 v2（项目模型）

> 状态：🟡 主线 S0–S5 已完成；**iam 项目接管已落地（2026-10-30，见 §1b）**；S6 出仓为可选逃生口，暂不做。
> 📦 **注意**：studio 应用本身已随 headless 收敛删除（2026-11-01，见 [headless-studio.md](headless-studio.md)）；
> 本文的**项目模型与 `.modu/` 文件形态仍是现行口径**（MCP/CLI 消费同一份目录），文中「studio 页面/WorkspacePort(FSA)」等 UI 描述属历史实现。
> **2026-11-02**：配置端的**新形态是 `modu-cockpit`**（只读驾驶舱 + 变更评审 + 权限矩阵只读视图），
> 不是本文 studio v2 的复活；见 [studio-cockpit.md](studio-cockpit.md)（✅ 已实现，2026-11-04 起含 P0–P3 与有界页面设计器）。本文只保留项目模型与文件形态口径。
> 背景（2026-10-29）：用户重新定位 studio —— **面向实施者的项目管理工具**：管理项目
> （每个项目一个 workbench）的发布与运行。五核心能力不变，但从「页面/配置的集合」
> 升级为「以项目为单位的接管模型」。本文取代同日早版《studio 功能范围（五核心）》；
> 其导航收敛部分已实施并继续有效。

## 一、五个评估结论（先给答案）

### 1a. 是否引入 Electron —— **现阶段不引入**

「管理项目 + 发布 + 运行」需要的本地能力是：目录读写、进程执行（构建/serve）、文件监听。
浏览器 FSA 只覆盖目录读写，覆盖不了进程 —— 因此**本地伴生服务（local hub）是必需的**，
但 Electron 不是：

| 路线 | 覆盖 | 判断 |
|---|---|---|
| FSA（浏览器文件系统 API） | 目录/文件读写，零依赖 | L1 立即做（Chromium；非 Chromium 降级提示） |
| 本地伴生 hub（Node） | 全部能力（含构建/serve/watch） | L2 必做；**现有 `scripts/modu-mcp.mjs` 已是半个** —— 提案 HTTP / contracts / validateSpec / introspect 都在 Node 侧，扩展成 hub 是顺势不是新架构 |
| Electron/Tauri 壳 | = hub 的能力 + 分发 | 仅当出现分发判据（目标用户跑不了命令 / 安装包自动更新 / OS 集成）再做；届时**壳只是 WorkspacePort 的 desktop 适配器，加载同一份 studio 产物**，三端纪律不破 |

### 1b. 权限等主题数据要不要在 studio 配置 —— **要，这正是既定架构**

- 纲领 2.3 硬规则 2 已定：用户/角色/组织的**授权修改只归 studio**。studio 打开项目 = 接管该项目
  workbench 的主题数据（用户/组织/权限/菜单/品牌），在 studio 里配置。
- workbench **必须有自己的独立体系**：L1 平台骨架（iamStore、AuthGate、casbin UX、data_scope
  过滤器）在 core，是 workbench 运行时自带的（登录门禁随项目 `auth` 档位可跳过，
  见 [auth-tiers.md](auth-tiers.md)）；个性化走 AppManifest（logo/accentColor/title/auth）。
  即：**体系独立（运行时自带执行），数据由 studio 按项目配置（权威源）**。
- 实现机制见 §2：打开项目 = 切换 ConfigSource 到项目目录，`iam.json` 就是该 workbench 的
  用户/组织/权限数据。store 层零改动。
- **硬约束（S1 前置决定）：`iam.json` 不落凭据。** 现有 `iamStore` 用户带 `passwordHash`
  （`security/password.ts` 的 `weakHash` 同步弱哈希，为浏览器本地认证设计，抗爆破能力约等于零）。
  项目目录要进 git，弱哈希进文件 = 可离线爆破。因此：`iam.json` 只存用户/角色/组织/权限策略
  等**授权数据**，凭据字段显式排除，文件永不承载口令材料。
- **凭据与认证模型（2026-10-30 落定，iam 接管随此实现）**：
  1. **授权数据**（`.modu/iam.json`，git 跟踪）：`{ version, users（无 passwordHash）, roles,
     userRoles, orgs, rolePermissions }`。session 是运行态，同样不进文件。
  2. **口令材料留浏览器本地库**（按项目 appId 命名空间，绝不进项目目录）：
     `oct-modu:<appId>:iam-credentials:v1`（userId → 口令摘要）与
     `oct-modu:<appId>:iam-session:v1`（当前会话，保持刷新不登出）。效果：同一台机器上
     studio 里配的账号口令，在 hub 起的 workbench 直接可用；项目目录拷到另一台机器后
     授权数据完整跟随，口令不在（在新机器的 studio 里重置即可）。
  3. **登录**：本机有该用户的口令记录 → 正常密码登录；没有（刚接管目录/新浏览器跑 hub）
     → 登录页提供「测试直登」（点选启用账号即建会话，UI 明示「本地项目模式」边界）。
     正式认证（IdP/服务端会话）等 modu-server 阶段，届时替换直登路径，文件格式不变。
  4. **拆分/合并全部做在 ConfigSource 层**（`config/workspaceSource.ts` / `config/hubSource.ts`，
     纯函数在 `iam/projectFile.ts`）：`iamStore` 业务逻辑零改动，读写它看到的仍是完整状态。
  5. **发布打包（release 内联）暂不含 iam**：静态发布物流向不可控，用户清单不进公开产物；
     认证随服务端发布（P1）一并解决。

### 2. AI 接入本地渠道 —— **OpenAI 兼容网关（已支持 95%）+ MCP agent（已实现），不内置供应商**

用户倾向 DSH-workbuddy-trae-qoder-connect 式的本地渠道聚合。评估（2026-10-29 代码核实）：

| 方案 | 现状 | 判断 |
|---|---|---|
| A. studio 内置对话 → **本地 OpenAI 兼容网关**（DSH / new-api / LiteLLM 等） | 已支持 95%：`ProviderSettings.tsx` 的 `baseURL` 必填可编辑，内置 5 个本地预设（Ollama / LM Studio / llama.cpp / one-api-LiteLLM / DeepSeek），「测试」按钮已调 `testProvider` 做连通性测试并按引用名解析密钥（窄例外 2） | **主路线**。聚合网关把各家协议统一成 OpenAI 兼容，studio 零协议适配。**S3 已补齐**：① 供应商表单可「拉取模型」（`GET /v1/models` → 点选，失败可继续手填）；② mixed-content 与 Ollama CORS 注意点已写进界面提示。**剩余为零**——本地渠道接入能力完整。 |

> 修正记录：上一版写「已支持 90%，补齐连通性测试 + 模型列表」——实测连通性测试已存在，模型列表是唯一形成缺口的功能项。

| 方案 | 现状 | 判断 |
|---|---|---|
| B. 外部 agent（Trae/Qoder/DSH/Claude Code）→ **MCP** | `scripts/modu-mcp.mjs` 已实现 6 工具 + 提案回环；**v2（2026-10-31）起升级为「MCP 管理面」：写通道分级，见 §8** | 与 A 并存。agent 类协作走这条（见 §4 skill） |
| C. 密钥后移到本地 hub / modu-server 代理 | 未实现 | 服务端阶段做（先改窄例外再改代码），现在不做 |

### 3. spec.json 最终是「加载 JSON 渲染」还是「生成传统 UI 代码」 —— **运行时渲染为主路线**

理由（结合现有代码）：

1. **渲染器已存在且是完备 DSL 路线的载体**：`packages/core/src/spec/renderer.tsx + runtime.ts +
   signals.ts` 已支撑查询/浏览/联动/看板类业务（完备度评估 ~85%）。
2. **所见即所得的前提是「预览 === 运行时」**：编辑器画布就是同一个 renderer。走代码生成，
   预览与产物是两套执行体，必然漂移；且生成代码无法无损回灌 spec，编辑闭环断裂。
3. **维护面**：每个物料都要再养一份 codegen 模板；而 DSL 的缺口（写通道、弹层物料等）是
   运行时能力问题，codegen 一个都解决不了。
4. **发布形态不受影响**：JSON 配置 + 固定壳 = 配置与壳分离，正好匹配「每个 workbench 主题
   框架相对固定」的要求；spec 是可 diff、可版本化、可 AI 生成的产物（铁律 4）。

**代码生成降级为可选「出仓」能力**（S6，暂不做）：客户要求拿走传统代码时的逃生口，
输出单向、不再回灌，明确不承诺双向同步。

### 4. MCP 围绕 DSL 方言提供支撑 —— **已具雏形，本轮补 skill 打包与既有页迭代**

spec.json 即 DSL 方言，MCP 已按方言要素覆盖：

| 方言要素 | MCP 工具（现状） |
|---|---|
| 组件 / 业务组件 | `list_materials`（props JSON Schema + refine 三件套） |
| 布局 / 事件 / 组件交互（信号）/ 数据服务 | `get_authoring_guide`（布局/事件/信号/取数配方） |
| 数据服务 | `list_data_resources` / `describe_resource`（introspect + mock） |
| 方言合法性 | `validate_spec`（与编辑器同一 validateSpec） |
| 交付闸门 | `submit_spec` → 提案 → 人工 diff 应用（铁律 4）；`spec_apply` 默认关闭，仅 `--allow-apply` 显式启动才直写（同一门禁） |

本轮补齐（S4）：`list_specs` / `get_spec`（迭代既有页 —— 依赖 §2 的 spec 文件化，
MCP 从 `<项目>/.modu/specs/` 直读）、`get_skill`（打包 SKILL.md：方言工作流 + 工具用法 +
指南全文，供 DSH/Trae/Qoder/Claude Code 作为项目 skill 安装）。

### 5. 可视化编排能否覆盖所有 DSL 配置项 —— **能覆盖绝大部分；高阶表达式保留 JSON 高级模式兜底**

三层事实（结合原编辑器现状：货架/画布/Inspector，属性面板**由物料契约生成**；编辑器随 studio 删除，原 `verify:editor` 门禁已退役，见 `platform/retired-gates.json`）：

1. **物料 props**：Inspector 契约生成 ⇒ 契约里有的天然可配。覆盖上限 = 契约质量。
2. **值表达式**（`$state/$event/$signal/$computed/$template`）：当前是最大痛点 ——
   org-workbench 案例实测 17 处要走字段级 JSON 粘贴。**难点所在**：需要一个通用
   「值绑定编辑器」（状态路径下拉 + 字面量输入 + `$computed` 小构建器）。做完可把
   JSON 粘贴降到 ≤3 处。纯前端，可行性高。
3. **顶层字段**（state / signals / watch / group / dataSource / actions 链）：不在元素属性
   面板内，是**有限清单**，逐个给编辑面即可（actions 编辑器已有，缺 sort/if 的 UI）。

**覆盖度门禁**（原 `verify:coverage`，S5 已落地，**2026-11-01 随 studio 删除退役**，替代者为
`verify:authoring`）：当时的断言是 catalogSchema 的每个 prop 必须能被 Inspector 渲染出控件、
spec 顶层每个字段必须有编辑入口。headless 之后没有 Inspector 了，「UI 覆盖 ⊇ DSL」不再有被测对象，
改由 catalog 级契约守护（物料目录 / 校验拒收 / spec 顶层形状）。
**边界**：这条门禁只保证**可达性**（有控件 / 有入口），不保证**好用**——复杂 `$template` 嵌套
与 `$computed` 函数体仍保留 JSON 高级模式作为兜底，这是有意取舍，不是缺口。

**S5+ 实际补齐（订单管理页实战驱动）**：新增 2 个物料与 2 个 computed，属**覆盖度缺口**的真实修补：
- 物料 `Input`（text/date/number）—— 之前**没有输入框与日期选择器**，「按日期过滤」无 UI 载体
- 物料 `Select`（静态枚举选项）—— 枚举过滤不需要取数，`DataSelect` 会列全表（重复项）
- computed `filterRows`（eq + from/to 区间，AND）—— 服务端 filter 只支持 `eq`，做不了日期区间
- computed `dayEnd`（"YYYY-MM-DD" → 当日末尾）—— 否则终止日期当天数据会被漏掉
- 修复校验器误报：state 声明 `/filter/from` 时不再误报「未声明」（原来只比对第一段）

**S5 实际补齐**：fx 绑定从 2 态扩到 4 态（状态 / 信号 / 计算 `$computed`+参数 / 模板 `$template`）；
新增「页面设置」卡（title/group/description，此前只能改 JSON）；新增「页面状态」面板
（声明 `spec.state` 初始值——表达式引用却没初值是首屏空数据的常见原因）。
其余缺口（Modal/Drawer/Steps 物料、DataTable 行事件、DataForm、动作 `$cond`）是 **DSL
增量**，不是编辑器问题，按既有 V1/A1/D1/S1 路线走。

## 二、项目模型（新增一等概念）

**项目 = 一个本地目录 = 一个 workbench 实例。**

```
<project>/
  .modu/
    project.json      # AppManifest 的文件形态（id/title/logo/accentColor/defaultRoute/features/schemas/resources/timeZone）+ 壳版本 pin
    datasources.json  # 数据源定义（凭据只存引用名，铁律不变）
    specs/*.json      # PageSpec v2（裸 spec，agent 可直读）
    menus.json
    iam.json          # 用户/角色/组织/权限策略（授权数据；**不含 passwordHash**，见 §1b 硬约束）
    system.json       # 项目自带系统管理骨架（用户/角色/菜单/字典的配置面；业务账号存 PGlite，与 iam.json 互不同步）
    ai.json           # AI 供应商配置（密钥仍只存引用名）
    theme.json        # 外观（ThemeSpec v1：preset/配色/圆角/密度/品牌位 logo）；见 theming.md
```

- **打开项目 = 切换 ConfigSource**：`ConfigSource` 接口（read/write/remove/keys + persist 钩子）
  增加 `workspace` 实现（WorkspacePort read/write 背书）；`initConfig()` 按当前项目水合。
  所有 store（pages/menus/datasources/iam/ai/rbac）**零改动** —— persist 钩子即文件写入点，
  保持「内存同步读 + 异步落盘」模型。IndexedDB 降级为缓存兜底；未连接项目时维持现状。
- **每个项目一个 appId（写死）**：`project.id` 就是 `appId`，一个项目一个 workbench 实例；
  现有 `oct-modu:<appId>:*` 命名空间、AppManifest、RBAC 数据范围直接复用。`?app=` 切换应用
  = 打开不同项目目录。切换项目 = 整页跳转（与 switchApp 同款，防状态残留）。
- **实现前置：AppManifest 文件化（S1 实际成本项）**：`apps/store.ts` 现在在**模块加载期**同步
  定死 `currentApp = resolveApp()`（来源是编译期 `APPS` 数组）。项目模型要求它从 `project.json`
  **异步读取** —— 因此 `apps/store.ts` / `manifests.ts` / `bootstrap.ts` 三处要改成
  「启动期加载 + 可注入」，`getApp()` 从动态值读。这不是顺手能省的工作量，排期要算进去。
- **iam.json 只存授权数据**（§1b 硬约束）：用户/角色/组织/权限策略，不含 passwordHash；
  写接管已落地（2026-10-30）：studio「系统」组的读写直接落在该项目的 iam.json，
  口令材料按 §1b 模型留浏览器本地库。
- **workbench 运行时**：L1 骨架自带（AuthGate/iam/casbin/data_scope），加载本项目配置渲染。
  AuthGate 登录门禁随项目 `auth` 档位可跳过（仅 workbench 端，见 [auth-tiers.md](auth-tiers.md)）。
  「主题框架相对固定」由固定壳保证，「个性化」由 project.json 的品牌字段与 spec 表达。

## 三、发布与运行

| 阶段 | 能力 | 机制 |
|---|---|---|
| L1（随 S1） | 页面预览 | studio 内 SpecPageHost（已有）+ 「在 workbench 打开」 |
| L2（S2） | **运行** | 本地 hub：`serve` 项目 workbench（构建产物或 dev server，命令白名单），配置经 hub 只读端点注入（workbench 增加 http 只读 ConfigSource kind；仅绑 127.0.0.1 + Origin 校验） |
| L2（S2） | **发布** | ✅ `npm run project:build` → `.modu/release/dist/`：配置内联进 index.html，纯静态部署、不需要 hub 进程；打包前强制 validateSpec。**不含 iam**（发布物流向不可控，用户清单不进静态产物；见 §1b 凭据模型第 5 条） |
| P1（server 阶段） | 服务端发布 | 配置上 modu 自有库（独立 schema），经服务端写入网关；届时发布语义从「文件包」升级为「服务端应用」 |

安全边界 = 拟新增的 AGENTS.md **窄例外 4（本地 hub）**，**先改文档再写代码**。草案条款：

1. 只绑 `127.0.0.1`（不绑 0.0.0.0 / 不对外暴露）。
2. 根目录白名单 = 用户显式选择的项目目录（启动参数或本地配置决定；**不接受请求里传任意
   绝对路径**，杜绝路径穿越）。
3. 回环**写**端点必须校验 `Origin`（仅允许 studio 源）+ 一次性 token（hub 启动时打印，
   studio 启动时注入）；拒绝无 Origin 的跨站简单请求 —— 防 CSRF（本地服务最易忽视的洞）。
   读端点同样校验 Origin，避免任意网页借用户浏览器读走项目配置。
4. 命令白名单：`serve` / `build` / `check` 三种；参数只接受项目 id 与固定开关，**不允许任意
   shell**、不允许传入自定义命令。
5. 日志脱敏：不回显凭据引用名的解析值；请求日志只记方法/路径/状态码。
6. 默认只读：GET `/config`、静态文件；**不开放任何写端点**（纲领窄例外 4：P3 不开放写通道）。
   发布走本地 CLI `npm run project:build`（产物落 `.modu/release/dist/`），不经 hub。
7. 不常驻、不注册开机自启；进程退出即释放端口。启停入口两个：`npm run demo:hub` 手动启停（MVP）；
   MCP `project_serve`/`project_stop`（2026-10-31，窄例外 3 v2 ①：执行者从人换成 agent，
   纪律不变——固定命令白名单、先试 3300 后探测、单实例幂等、**随 MCP 进程退出而终止**）。

## 四、五核心落位对照（结合现有代码）

| 核心 | 载体 | 本轮动作 |
|---|---|---|
| 1 项目/目录/文件 | 新增 `#/workspace` + `packages/core/src/workspace/`（WorkspacePort + FSA 适配器，壳注入；含**创建工程**骨架模板） | ✅ M1 已完成 |
| 2 AI 接入 | `#/ai`（供应商/对话/提案） | ✅ S3 完成（模型列表 + 接法文档） |
| 3 MCP/skill | `scripts/modu-mcp.mjs` + `#/ai` 外部提案 | ✅ S4 完成（9 工具 + skill:export） |
| 4 数据源+预览 | `#/datasources`（配置 / 数据预览 / 查询 三页签；旧路由重定向） | ✅ S0 完成 |
| 5 页面编排 | `#/pages` + 画布编辑器（契约生成 Inspector） | ✅ S5 完成（四态值绑定 + 页面设置 + 状态面板 + 覆盖度门禁） |
| — 系统折叠组 | `#/iam`、`#/permissions`、`#/menu`（已折叠，代码不动） | 已实施 |

## 五、实施路线

| 阶段 | 内容 | 状态 |
|---|---|---|
| S0 | 导航收敛：五核心一级入口 + 「系统」折叠组 + ai/workspace feature 门禁 + root 引导页更新；数据源三合一（explorer/playground 并入 + 旧路由重定向） | ✅ 已完成（数据源 = 配置/预览/查询 三页签） |
| S1 | 项目模型：WorkspacePort（port+FSA）+ **创建工程骨架** + **AppManifest 文件化** + ConfigSource workspace 实现（pages/menus/datasources；iam 仅授权数据）+ 项目列表/打开/切换 + `.modu/` 结构落定 | ✅ M1+M2 已完成（`verify:workspace` 83 项，截至 2026-11-01） |
| S2 | 发布与运行：本地 hub + workbench serve + **发布打包**（配置内联进静态产物）+ **iam 写接管** | ✅ 已完成（`verify:hub` 28 + `verify:release` 22；iam 接管 2026-10-30，见 §1b） |
| S3 | AI 本地渠道完善：`GET /v1/models` 模型列表、DSH 式接法文档（连通性测试已存在） | ✅ 已完成（`verify:ai` 35 项含 modelsUrl 归一） |
| S4 | MCP skill：list_specs/get_spec/get_skill + verify:mcp 覆盖 | ✅ 已完成（`verify:mcp` 覆盖，条数以脚本输出为准） |
| S5 | 编排覆盖度：值绑定编辑器（$state/$signal/$computed/$template 四态）、页面设置卡（title/group/description）、状态声明面板、when UI、覆盖度门禁 | ✅ 已完成（原 `verify:coverage`/编辑器浏览器断言，均随 studio 删除退役，见 `platform/retired-gates.json`） |
| S6 | （可选出仓）代码生成出口 | ❌ 暂不做主路线 |

依赖关系：S1 是 S2/S4 的地基（文件化的 spec/iam 才能被 hub 与 agent 读写）；S0/S3/S5 可并行。
**MVP = S1 的可演示切片（§7 的 M1–M4）**，先于 S2 的完整 hub 与发布能力。

## 六、验收标准

1. studio 打开一个项目目录后，iam/页面/菜单/数据源页面的读写全部落在 `<项目>/.modu/`；
   断开项目回退 IndexedDB，两边互不污染（铁律 1：项目目录就是 modu 自有存储的文件形态）。
2. 「系统」组内的用户/组织/权限修改实时体现在该项目的 iam.json；workbench（hub serve）
   登录与数据范围行为与之一致。
3. spec 导出/导入/MCP 读取全程过 validateSpec；MCP 仍无直写 spec 存储的通道（铁律 4）。
4. AI 对话可指向本地网关（http://127.0.0.1:*），凭据只存引用名（窄例外 2 不变）。
5. 覆盖度门禁绿灯：catalogSchema 每个 prop 有 Inspector 控件；spec 顶层字段有编辑入口。
6. 全量门禁绿：verify:layout / verify:editor / verify:ai / verify:mcp / verify:surfaces /
   check:boundaries / typecheck。
7. MVP 演示脚本 6 步全通（§7.1）；断开项目后 IndexedDB 数据与项目文件互不污染。
8. `iam.json` 中没有任何凭据字段（passwordHash 等），demo 项目同样遵守。

## 七、MVP：可演示的最小闭环

目标：10 分钟演示证明「项目 = 目录 = workbench」主线成立。范围 = S1 的可演示切片 + 最小 hub；
**完整发布打包、watch、全量字段编辑、iam 写接管不在 MVP**（各归 S2/S5）。

### 7.0 创建工程（M1 一等能力，不能省）

工作区的入口有**两个**，不是只有一个「打开」：

| 入口 | 语义 | 实现 |
|---|---|---|
| **创建工程** | 选一个空目录，**安装 modu-workbench 骨架**生成新项目 | `workspace/scaffold.ts`（纯模板）+ FSA 写入；CLI `npm run project:new` 同一份模板 |
| **打开项目** | 连接一个已有 `.modu/project.json` 的目录 | `WorkspacePort.connect()` |

骨架产物（`buildProjectSkeleton()`）：

```
<新项目>/
  .modu/project.json        # AppManifest + shell: { modu-workbench, <版本> }（壳版本 pin）
  .modu/specs/home.json     # 初始可编辑页面（过 validateSpec）
  .modu/menus.json          # []
  .modu/datasources.json    # []
  README.md / .gitignore
```

**不写 iam.json**：iam 首次启动由 `seedIamState()` 自动播种内置超管；写空壳反而导致「没有可登录账号」。
这同时天然满足 §1b 硬约束——**项目目录里永远不出现 passwordHash**（`verify:workspace` 有断言守这条）。
AI 供应商配置同理不预置。

两条入口共用同一份模板：studio 在浏览器里经 FSA 落盘，CLI 在终端直接落盘，
`verify:workspace` 对模板做零浏览器断言（文件齐全 / 无凭据 / spec 合法 / 文件名与 id 一致）。

**FSA 的两个硬前提（缺一个 API 就不存在）**：

| 前提 | 不满足时的现象 | 处理 |
|---|---|---|
| Chromium 内核（Chrome/Edge） | Firefox/Safari 无 `showDirectoryPicker` | 换浏览器；其余配置能力不受影响 |
| **安全上下文**（https 或 `localhost`/`127.0.0.1`） | 用 `http://192.168.x.x:端口` 访问时，**即使 Chrome 也不挂 API** —— 最容易被误判成"不支持" | 换成本机 `localhost` 同一端口打开；页面会给出可点开的确切地址 |

**CLI 与 studio 的接缝（曾经的坑）**：CLI 在终端建项目，**写不到浏览器的项目清单**
（清单在 IndexedDB）。因此 CLI 建完项目后，studio 不会自动显示它 —— 必须点工作区的
**「接管已有项目」**选中该目录（要选到含 `.modu/` 的那一层），studio 读 `project.json` 后
才登记进清单。CLI 输出里已写明这一步与确切目录路径。
`verify:workspace` 有 5 项断言守这条链路（读 manifest 取 id / 登记 / 设为当前 / 清单刷新 / 拒绝非 modu 目录）。

**加载失败要说话（实战踩坑）**：`specs/*.json` 以前用「结构不合法就静默跳过」——
把 MCP 的提案文件（外层包了 `{id, spec}`）直接拷进 `specs/` 时，页面会**凭空消失且零提示**。
现在 `collectSpecs()` 会收集 `WorkspaceLoadIssue`（坏 JSON / 提案包装层 / 缺必需字段 / 重复 id），
每条带可操作 hint，并在 bootstrap 里 `console.warn` 输出。`verify:workspace` 有 4 项断言守这条。

**项目模式下的侧栏纪律（实战修复）**：hub 打开时曾出现三个问题，都属"项目模式继承了非项目行为"：
1. **根路径不带 `?project=`** → 落到内置应用（标题是「组织管理平台」、菜单不是项目的）。
   已改为 302 重定向带上真实项目 id。
2. **自动分组泄露整库表名** → `AppLayout` 会把所有 introspect 到的资源塞进侧栏，
   实测露出 `app_api` / `ia_csc.*` / `region_user` 等上百个表（违反铁律 6 骨架独立）。
   项目模式下禁用自动分组：侧栏只显示 `menus.json` 声明的菜单。
3. **workbench 出现「页面编排」** → 那是 studio 的措辞与能力，且与项目菜单重复。项目模式下隐藏。

**项目模式的侧栏只认 menus.json（2026-10-29 按要求收口）**：
spec 曾按 `spec.group` 自动进侧栏，与 `menus.json` 的条目**重复**——
侧栏同时出现「订单管理」（菜单）与「业务页面 → 订单管理」（spec 自动分组）。
现在项目模式下 `specGroups` 为空：**页面没挂菜单就是没入口**，要显示就在 studio 的菜单管理里加一条。
这正是「studio 为项目新增的功能按菜单和路由配置显现」的字面含义。

**ShellSider 品牌位（同日调整）**：原来固定显示产品名「Modu」。现在
**项目模式显示项目名**（`app.title`，一个项目就是一套独立业务系统），
非项目模式（studio 配置台）仍显示产品名，避免被某个项目的名字盖掉。
长名截断的顾虑用 `title` 属性兜住（hover 看全名）。`verify:shell` 两项断言守这条。

**项目模式不播种预设**：内置演示页（`handbook-counter` / `mock-orders`）曾因
「`!spec.app` 视为通用页」被写进每个新项目的 `specs/` 目录。项目模式的页面只应来自项目文件，
已改为 `projectMode` 时不播种。

**降级路径（不让"浏览器不支持"等于"做不了"）**：拿不到目录句柄时，工作区页内置 CLI 面板
（`project:new` 创建 / `demo:hub` 运行 / `project:build` 发布，均可一键复制）。
CLI 与 studio 共用同一份骨架模板与配置格式，CLI 建的项目之后可随时用 Chrome 打开 studio 接管。

### 7.1 演示脚本（验收即演示）

| # | 动作 | 期望 |
|---|---|---|
| 1 | 工作区 → **创建工程** → 选空目录，填 id/title | 目录出现 `.modu/` 骨架；项目卡显示 id/标题/壳版本 |
| 2 | 工作区 → 「打开项目」再选中同一目录（或换项目） | 复现「连接已有项目」路径；项目卡来自 `.modu/project.json` |
| 3 | 断开项目 | 回退未连接态，不残留句柄 |
| 4 | 页面编排列表 | 列出 `specs/*.json` 里的页面（M2 起；M1 在文件树中可见） |
| 5 | 改页面标题 → 保存 | `specs/<id>.json` 变化（`git diff` 可见） |
| 6 | `npm run demo:hub` → 运行 | 新标签打开 workbench，渲染文件里的页面与菜单 |

> 第 6 步 workbench 登录走项目 iam.json（§1b 凭据模型）：本机有该账号口令记录则验密码
> （同一台机器 studio 配的密码直接可用），没有则测试直登；正式认证等服务端阶段。

### 7.2 架构骨架（MVP 视角）

```
┌──────────────────────────────────────┐
│ studio (Chromium)                    │
│  ┌────────────────┐   ┌────────────┐ │
│  │ 工作区页        │   │ 页面编排/   │ │
│  │ 连接/断开目录    │   │ 数据源/菜单 │ │
│  └───────┬────────┘   └─────┬──────┘ │
│          │ WorkspacePort(FSA)│        │
└──────────┼──────────────────┼────────┘
           ▼                  ▼
      <project>/.modu/  （唯一事实源，可 git）
        project.json   ← AppManifest（启动期异步加载）
        specs/*.json   ← 每页一文件（git diff 友好）
        menus.json  datasources.json  iam.json(授权数据，无凭据)
           ▲
           │ GET /__modu/config （只读，Origin 校验）
┌──────────┴───────────────────────────┐
│ modu-hub (Node, 127.0.0.1)           │
│  静态 serve workbench dist            │
│  GET /__modu/config → {pages,menus,datasources} │
└──────────┬───────────────────────────┘
           ▼
   workbench (?project=demo)
   bootstrap: 有 project → 远程只读配置源（iam 授权数据也来自项目文件；口令/会话留浏览器本地键）
```

一句话：**studio 通过 FSA 读写项目目录；workbench 通过 hub 只读消费同一个目录**——
中间没有复制、没有二次落库，目录就是事实源。

### 7.3 范围（MVP 内 / 外）

| 能力 | MVP | 不在 MVP（S2+） |
|---|---|---|
| FSA 连接/断开目录、项目卡、文件树 | ✅ | 多项目并行列表、拖拽导入导出 |
| project.json → AppManifest（文件化） | ✅ | 主题/品牌可视化编辑 |
| pages / menus / datasources 文件化读写 | ✅ | 全量字段编辑、watch 自动刷新 |
| spec 存盘前 validateSpec | ✅（复用现有） | — |
| iam 接管 | ✅ 授权数据文件化（`.modu/iam.json`，无凭据）+ 本机口令 + 测试直登 | 凭据安全模型（bcrypt/argon2、IdP —— server 阶段） |
| hub serve + 配置注入 | ✅ 最小（只读 GET） | 发布打包、写端点、命令白名单完整版（S2） |
| 出仓 codegen | ❌ | S6 |

### 7.4 里程碑

| 里程碑 | 内容 | 完成判据 |
|---|---|---|
| M1 工作区骨架 | `packages/core/src/workspace/`（port + FSA 适配器 + 句柄持久化 + **scaffold 模板**）+ `#/workspace` 页（**创建工程**/打开/断开、文件树、项目卡、非 Chromium 提示）+ CLI `project:new` | ✅ **已完成**（`verify:workspace` 含 M1 断言；页面随 studio 删除） |
| M2 接管（核心） | AppManifest 文件化（`apps/manifestFile.ts` + `setAppForProject`）+ WorkspaceConfigSource（pages 按文件聚合读写；menus/datasources 整文件；**iam/rbac/ai 委托本地源**）+ 项目清单/打开/切回 | ✅ **已完成**（`verify:workspace` 现 83 项，截至 2026-11-01） |
| M3 扩展接入 | menus/datasources 读写接页（数据源页/菜单管理从文件加载）；iam 只读清单面板 | ✅ 已完成（menus/datasources 经 ConfigSource 切换自动接页；iam 从「只读清单」升级为**写接管**，见 §1b） |
| M4 运行 | `scripts/modu-hub.mjs`（窄例外 4 最小版）+ workbench `?project=` 远程只读 ConfigSource + studio 运行卡 | ✅ **已完成**（`verify:hub` 28 项；浏览器端到端已验证渲染） |
| 门禁 | typecheck / verify:layout / verify:surfaces / check:boundaries / **verify:workspace** | ✅ 全绿（`verify:workspace` 83 项，截至 2026-11-01） |

M1→M2 是主干（不依赖 hub）；M3/M4 可并行。`verify:workspace` 断言（M1 已实现的部分）：
骨架文件齐全、**无任何凭据字段**、project.json 是合法 AppManifest 且钉住壳版本、
初始 spec 过 validateSpec、spec 文件名与 id 一致、项目 id 消毒。M2 起追加：文件读写 round-trip、
pages 按文件拆分合并一致、断开后 IndexedDB 不被污染。

### 7.5 关键实现决策（避免实现时纠结）

1. **pages 的 ConfigSource 映射**：`ConfigSource.read("pages")` 返回数组，而项目文件是每页一文件。
   workspace 实现对 `pages` 做**聚合读写**：读 = 扫 `specs/*.json` 拼数组（排序同 specStore）；
   写 = 按 id diff（新增/更新/删除各自落一文件），其余 name 直接 `<name>.json`。这保证
   `specStore` 零改动，同时 git diff 友好。
2. **AppManifest 文件化**：启动顺序 = 恢复项目句柄（若有）→ 读 `project.json` → 构造 manifest →
   `initConfig()`（以项目为源）→ 水合 store → 渲染。无项目时走现有静态 `APPS` 分支，行为不变。
3. **workbench 配置注入**：MVP 用 hub `GET /__modu/config` 一次拉取 `{pages,menus,datasources}`，
   启动期进内存只读源；**不做 watch、不做写**。iam 授权数据已接管（`iam.json`，2026-10-30 §1b）；口令/会话仍走浏览器本地键（MVP 有意边界）。
4. **断开 = 整页跳转回 IndexedDB 模式**，不尝试热切；避免两套配置源的内存残留。
5. **iam 拆分在 ConfigSource 层，store 零改动**（2026-10-30）：`WorkspaceConfigSource` /
   `HubConfigSource` 对 `iam` 做「授权数据 ↔ 项目文件 / 口令与会话 ↔ 本地键」的拆分合并
   （纯函数在 `iam/projectFile.ts`）。本地键沿用命名约定：
   `oct-modu:<appId>:iam-credentials:v1`（userId → 口令摘要）、`oct-modu:<appId>:iam-session:v1`。
   与 v2.4 系统管理骨架（`system/`，业务账号存 PGlite `modu-system-<appId>`）**互不同步**：
   iam.json 只承载 workbench L1 骨架（AuthGate 登录、casbin UX、data_scope）的授权数据，
   系统骨架管理的是项目业务账号——两套并存是纲领 2.3 v2.4 口径的既定边界，不是重复。

## 八、MCP 管理面（v2，2026-10-31）

**定位：MCP 是 studio 的第二个客户端（无头），不是 studio 的后端。**
studio UI（浏览器，FSA 直写项目目录）与 MCP agent（本机 Node 进程）消费**同一份服务层**：
同一 `buildProjectSkeleton`、同一 `validateSpec`、同一 apply 门禁、同一文件布局。
浏览器侧经 `WorkspacePort`（FSA 实现），MCP 侧经 `scripts/workspace-node-port.mjs`（fs 实现）
—— port 是唯一接缝，store 层与不变量零分叉。纲领修订见 AGENTS.md 窄例外 3 v2。

### 8.1 操作分级（写通道）

| 级别 | 操作 | 纪律 |
|---|---|---|
| **工程类直写** | `project_create`（拒绝非空目录/仓库内部路径）、`datasource_upsert`（校验服务层）、`datasource_test`（只发 GET）、`menu_replace`（结构校验）、`project_serve`/`project_stop`（hub 启停，随 MCP 退出终止） | 只写绑定项目目录 `.modu/`；每次调用（含被拒）落审计 `.modu/audit/mcp.jsonl`；凭据只收引用名 |
| **spec 显式应用** | `spec_apply` | 默认关：走 `submit_spec` 提案 → 人工 diff 应用；`--allow-apply` 显式启动后可用，门禁与 studio `useAiChat.apply` 完全一致（`spec/apply.ts` 共享）；回滚 = 不加开关 |
| **只读** | `iam.json` / `ai.json` | 无写工具；iam.json 允许**人工手改**（字段说明见 iam.md §6） |
| **禁止** | 数据源写入、凭据明文、绑定目录外路径 | 铁律 1/2/3 不动 |

### 8.2 服务层归属（UI 与 MCP 共用，防双轨）

| 能力 | 纯函数位置 | 两端消费者 |
|---|---|---|
| 项目骨架 | `workspace/scaffold.ts` | studio FSA / CLI `project:new` / MCP `project_create` |
| spec 校验 | `spec/catalog.ts validateSpec` | 编辑器 / `modu check` / MCP `validate_spec` |
| spec 应用门禁 | `spec/apply.ts`（文件布局 + 测试工件闸门） | studio `useAiChat.apply`（经 store 落盘）/ MCP `spec_apply`（经 port 落盘） |
| 数据源定义校验 | `datasources/operations.ts` | studio 数据源页 / MCP `datasource_upsert` |
| 菜单结构校验 | `lowcode/menuSchema.ts` | studio 菜单管理 / MCP `menu_replace` |
| 文件读写 | `WorkspacePort`（`workspace/types.ts`） | FSA 适配器（浏览器）/ `scripts/workspace-node-port.mjs`（Node） |

**工具形状 = studio 领域操作**（不造 agent 专用一次性工具）：新增 studio 能力时先落服务层
（MCP 同时可见），UI 只加表现层——这是「MCP 先行验证边界 → 可视化后补」不产生两套规则的机制。

### 8.3 工作流约束：skill（规程）+ MCP（门禁）双层

- **MCP 管「能不能」**：硬门禁、代码形态（非法 spec 拒收、iam/ai 无写工具、apply 必须 flag），
  agent 不遵守规程也绕不过；`verify:mcp` 的反向断言守它。
- **skill 管「怎么走」**：步骤规程（`get_skill` / `skill:export` 生成的 SKILL.md 含
  「项目生命周期工作流」节：建项目 → 接数据源 → 生 spec → validate → 提案/apply →
  build → hub serve → 浏览器验证，及何时必须停给人看）。文档形态，随代码生成、不靠手抄。

### 8.4 本地数据库读写层的路线结论（评估记录）

PGlite（`@electric-sql/pglite-socket`）+ 本地 PostgREST 技术上可通（wire-protocol 服务器，
`db-pool` 限 1），但那是给**前端**再造一条绕过服务端网关的直连写通道，撞铁律 2/3，**不做**。
正确落点（server 阶段，记 P5）：modu-server 持有 Node 侧 PGlite 作为**可写数据源 kind**，
经服务端写入网关（数据源白名单 + casbin + 审计）暴露——本地即可零外部依赖跑通完整读写层。
