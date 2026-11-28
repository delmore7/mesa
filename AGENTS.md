# AGENTS.md · modu 平台纲领（违反即为否决级错误）

> 本文件是本仓库**唯一的规范文档**，不是建议。任何 agent、任何贡献者在本仓库做任何改动前必须先读本文件。
> 与本文冲突的需求，默认视为**需求本身需要先讨论**，而不是先写代码。
>
> - 文档总入口：`docs/README.md`（全量索引与导航；新增/改名/废弃文档先在那里登记）
> - 需求细节：`docs/requirements/`（可独立演进）
> - 综合审查结论：`docs/archive/architecture-review.md`（📦 历史快照）
> - 既有架构方案：`docs/architecture.md`
>
> 本文档旧名 `AGENT.md`，已合并入本文件并删除；仓库内引用一律指向 `AGENTS.md`。

---

## 一、平台定位（一句话）

**modu 是低代码业务平台：自有骨架 + 数据源驱动生成 + 外部集成。**

它不是只读数据看板，也不是低码页面生成器。它要有自己的用户、角色、组织、权限、数据存储，
在这个骨架上接入各种数据源（有 schema 的自动读、没 schema 的人工定义），快速长出管理界面，
并且能把外部的 BI、工作流等系统集成进来。

---

## 二、三层结构 + 两端（判断改动的第一把尺）

### 2.1 三层（纵向：能力归属）

| 层 | 内容 | 原则 |
|---|---|---|
| **L1 平台骨架** | 用户 · 角色 · 组织 · 菜单 · 数据权限 · 数据存储 | 必须独立、自有、可读写 |
| **L2 数据源生成** | 接入 → schema（自动/人工）→ 生成管理界面 | 平台核心价值 |
| **L3 外部集成** | BI · 工作流 · 其他系统（界面/数据/事件） | 可选、可插拔 |

### 2.2 端（横向：谁在用什么）

| 端 | 目录 | 职责 | 受众 / 频率 | 准入 |
|---|---|---|---|---|
| **server** | `modu-server` | 认证 · 权限 · 数据源代理 · 配置 · 生成 · 审计 · 集成 | — | — |
| ~~**studio**~~ | ~~`modu-studio`~~ | 已于 2026-11-01 删除（headless）：配置/管理全部转为 headless 通道 | — | — |
| **cockpit** | UI 在 `mesa-pro`；base 仅 `modu-server/src/cockpit*` | Pro：总览 · 变更评审 · 页面树/设计器 · 权限矩阵 · 发布检查；base：`modu cockpit --api-only` 数据 sidecar + ChangeSet/提案端点 | 实施人员（几人），低频 | Pro UI 消费；base sidecar 本机回环（`127.0.0.1`）+ Origin |
| **workbench** | `modu-workbench` | 业务页面 · 工作台 · 个人中心 · 嵌入 | 业务用户（几百人），每天，改错只影响自己 | 普通身份 |

**任何改动先回答两个问题：属于哪一层？落在哪一端？** 跨层依赖必须通过 port 隔离（见第六节）。

> **v2.15 口径（2026-11-28）**：cockpit UI 已迁 MESA Pro；base 删除 `modu-cockpit` 与 `pages/cockpit/**`，只保留
> `modu cockpit --api-only` 数据 sidecar、ChangeSet/提案端点与 contracts。workbench 仍是 base 唯一业务壳；
> 前端设计/运营面在 Pro。背景见 [open-core-split.md](docs/requirements/open-core-split.md) 与 Pro `runtime-decision`。
> cockpit 的写面仍是两条端点（`POST /api/changes`、`POST /api/changes/:id/decision`），只在 base sidecar 上——
> 应用服务器（`modu serve`）**没有**提案端点。
> 应用与回滚走 CLI：`modu change apply <id> --target uat|prod` / `modu change rollback <id>`；
> 环境晋升走 `modu env promote <env>`（按已批准/已应用的 ChangeSet 粒度回写 prod）。
> **配置写入仍是 headless 三条通道**：MCP（spec/菜单/数据源/项目）、`modu admin iam`（授权，带校验/备份/审计）、
> 直接编辑 `.modu/*.json` 后用 `modu check` 校验。cockpit **不新增第二个写路径**——它写的提案最后仍由上述通道之一执行。
> 历史设计（含旧 studio）见 `docs/requirements/headless-studio.md` 与 `docs/archive/requirements/three-surfaces.md`（📦 历史快照）。

### 2.2.1 一个应用 = 一份项目目录（多应用并行）

框架与业务是**目录级**分离的：`trend`、`shop` 这类应用不带代码，只有一份 `<项目>/.modu/` 配置
（pages/models/menus + rules/commands/integrations/schedules）。同一个 `workbench` 产物 + 同一个
`serve` 进程代码，换项目目录就是换应用。

**一个应用最少需要一个 `hub`（静态页）**；需要定时任务、密钥、真实取数时再多一个 `serve`（命令管道）。
`serve` 支持两种装配：`MODU_PROJECT_DIR` 单应用（一个进程一个应用），或 `MODU_APPS_FILE`
单进程多应用（见下表）。多应用时每个应用仍是独立的库/命令/集成/调度，只是共享同一份 wasm 内核。

多个应用用启动器编排，不要手工起 N 个进程（端口/目录/环境变量记错时，表现为「打开的是另一个应用」）：

```bash
npm run apps -- init                      # 生成 .modu/apps.json 样例
npm run apps -- add  --app trend --dir /abs/trend --hub-port 3305 --serve-port 5190
npm run apps -- check                     # 校验：端口冲突/相对路径/缺 project.json/未知字段
npm run apps -- start [--only trend]      # 起 hub+serve，健康检查就绪才返回
npm run apps -- status                    # 谁在跑、在哪个端口
npm run apps -- stop  [--only trend|--all]
```

清单纪律：`dir` 必须绝对路径且含 `.modu/project.json`；端口**显式指定时被占用即拒绝启动、绝不顺延**
（与 2.2 的端端口纪律同源）；密钥只写引用 `*_FILE`（启动器读文件注入 env，值不进清单/日志/状态）。

**容器形态**（第三种装配，镜像里 hub 与 serve 合一，见 [docs/deploy.md](docs/deploy.md) §10）：

```bash
npm run docker -- build --project examples/shop   # 基础镜像（缺则先建）+ 应用镜像
npm run docker -- up    --project examples/shop   # 生成 compose + 起容器（hub :3300 / serve :5190）
npm run docker:examples -- build shop             # examples 批量出镜像
docker compose -f examples/docker-compose.yml --profile shop up -d   # 示例（hub 331x / serve 521x）
```

容器里**配置进镜像、数据进卷**：`.modu/*.json` 随镜像走（可 diff 可回滚），
`.modu/.data`（PGlite）/`.modu/attachments`/`.modu/audit` 三个卷装数据；
宿主端口**只发 `127.0.0.1`**（`verify:docker` S5 拦）。

**两种装配形态，按规模选：**

| 形态 | 命令 | 隔离级别 | 适合 |
|---|---|---|---|
| 一进程一应用 | `npm run apps -- start`（每应用一个 serve） | 进程级（最强） | 应用少、要故障隔离 |
| **一进程多应用** | `MODU_APPS_FILE=<清单> node modu-server/src/cli.ts serve` | 实例级（共享 wasm 内核） | 应用多、想省内存、统一升级 |

单进程多应用的三条硬边界（`npm run verify:multi-app` 守护）：

1. **一个应用 = 一个 `CommandService` 实例**：项目库、执行器、集成执行器、调度器、参数表、IAM
   全部各有一套。共享 wasm 内核是唯一例外（同一份产物、同一 sha256，设计意图就是共享）。
2. **集成凭据按应用 env 解析**，不共享 `process.env` 的解析结果——否则后启动的应用会覆盖前一个
   的 `tokenRef` 解析环境（这正是把 `integrationRunner` 从模块单例改成执行器实例的原因）。
3. **骨架库与项目库必须是两个 dataDir**：`<项目>/.modu/.data/system`（modu_cmd_entity/param/
   audit/outbox）与 `<项目>/.modu/.data/app`（`modu_app.*` 业务表）。指向同一处会让两个 PGlite
   实例抢同一目录，后开的覆盖先建的 schema——表现成「命令写成功、真表是空的」。

路由：多应用时必须显式 `/api/app/<appId>/...`（未知应用 404，跨应用调命令得到
`COMMAND_NOT_FOUND`）；单应用时旧路径 `/api/...` 仍可用，向后兼容。

**后端地址从配置来，不进启动命令**（绝对 URL 是环境事实，写进命令会散落各处）：

| 顺序 | 位置 | 适用 |
|---|---|---|
| ① | `--server <url>` / `MODU_HUB_SERVER` | 临时排障的一次性覆盖 |
| ② | `<项目>/.modu/project.json` 的 `server`（字符串或 `{url, appId}`） | 项目自带绑定，URL 随项目走 |
| ③ | `.modu/apps.json` 里与本项目目录匹配的 `serve.port` / `serve.url` | `npm run apps` 起的应用，零额外配置 |

hub 命中后把地址注入 `index.html`（`window.__MODU_SERVER_URL__` + 可选 `__MODU_APP_ID__`），
页面直接打开即可，**不需要 `?server=`**；都取不到则不注入（纯浏览器模式），不猜地址。

两个**构建入口**陷阱（本次踩过，改入口/配置时必查）：

- `BUILD_SURFACE` 读 `import.meta.env.VITE_SURFACE`，**缺省值是 `workbench`**。
  两端的 `vite.config.ts` 必须用 `define` 显式写死自己的端；漏写会让配置壳构建把配置台菜单整段裁掉，
  表现是「超管登录后只有总览/组织架构/页面编排」。
- `packages/core/src/polyfills/buffer.ts` 必须是两端 `main.tsx` 的**第一个 import**。
  漏掉时浏览器直接白屏（`Buffer is not defined`，来自 casbin → csv-parse 的模块顶层求值），
  `verify:system:browser` 全挂，而且 `tsc` 与构建都不会报错。
- **`.env` 在仓库根，workbench 的 `vite.config.ts` 必须显式 `envDir: repoRoot`**。
  Vite 默认只读本包目录（`modu-workbench/.env` 不存在），于是 `import.meta.env.VITE_PG_*`
  在浏览器里全是 `undefined` —— 表现为「配置写了、运行时没生效」，典型症状是 PostgREST 返回
  `401 Anonymous access is disabled`，而 `tsc` / 构建 / 单测全绿。
- **两端 dev 端口必须彼此不同，且 `strictPort: true`**（2026-10-29 踩过）。
  曾两端都读同一个 `VITE_PORT`、缺省都是 5188，于是后启动的一端**静默顺延**到 5189：
  用户按文档打开 5188，看到的是**另一个端**（或没退干净的旧进程）的界面，
  表现成「我改的东西没生效」——实际服务端早就是新代码。
  现在端口写在 `vite-plugins/ports.ts`（单一事实源）：workbench 5189，预览 6189；
  **只认按端区分的** `VITE_PORT_WORKBENCH`（studio/cockpit 壳已不在 base），刻意不支持共用的 `VITE_PORT`；
  启动前探测端口，占用即**带可操作提示**失败，绝不顺延。
- **workbench 的 `vite.config.ts` 必须 `optimizeDeps.exclude: ["@electric-sql/pglite"]`**（2026-10-29 踩过）。
  esbuild 预打包会把 PGlite 入口搬到 `node_modules/.vite/deps/`，而它用
  `new URL('./pglite.wasm', import.meta.url)` 定位资产 → 拼成 `.vite/deps/pglite.wasm`，
  **那个目录里没有 wasm/data**，请求被 SPA 回退成 `index.html`（566 字节、`text/html`）。
  症状：系统管理页一直转圈，控制台
  `Invalid FS bundle size: 566 !== 6248509` + `Expected 'application/wasm'`。
  **只影响 `npm run dev:*`**（构建版由 Rollup 处理资产，`preview` 正常）——
  所以「构建绿、单测绿、dev 打不开」这类现象要优先查预打包，而不是查业务代码。

### 2.3 端划分的四条硬规则（详见 `docs/archive/requirements/three-surfaces.md`，📦 历史快照）

1. **配置的执行归 headless，评审归 Pro cockpit，业务归 workbench。**
   数据源、元数据 overlay、页面编排、规则、菜单、权限的**写入**一律走 headless 通道
   （MCP / `modu admin iam` / 直接编辑 `.modu/*.json` + `modu check`）；cockpit 只做总览、
   变更评审、权限矩阵只读视图与发布检查，**不直接改配置**；业务页面、工作台、个人中心在 workbench。
   **能被权限表达的，不要用端划分表达。** 例如「业务用户能否只读结构浏览」不写进端归属，
   而是配 `modu.schema.read` 权限码（默认关闭），按客户评估授予——端划分每改一次要发版，权限码不用。
   ⚠️ 这条**原则**现行，但结构浏览面本身随 studio 删除已下线（码只在 `iam/seed.ts` 定义、全仓零消费），
   所以它是「将来做结构浏览时按此授权」，不是「现在已经这样跑」；见 §七 断言 #9/#10。
2. **用户/角色/组织/授权归 IAM（唯一授权源）；workbench 只有只读视图与业务页。**
   理由：① 权限是配置的输入，若授权入口落在 workbench 会形成「配置端依赖业务端」的反向依赖；
   ② 改组织树 = 改数据可见范围（`path` 决定 `own_org_subtree`），必须与权限矩阵同源；
   ③ 受众与风险面不同（cockpit 几人低频高风险，workbench 几百人高频）。
   **workbench 可以有「我的组织/我的角色」只读页，但授权、修改、删除只在 cockpit 的只读矩阵（看）
   + headless 写入通道（改）。**

   > **v2.4 口径细化（2026-10-29，见 [system-skeleton.md](docs/requirements/system-skeleton.md)）**：
   > 上面约束的是**平台级** IAM（谁能进 cockpit、谁改哪份配置），一套平台只有一份。
   > **项目模板自带的系统管理**是另一件事：每个新建项目都是一套独立业务系统，
   > 需要**自己的**用户（业务账号）、角色（业务岗位）、菜单（骨架导航）、字典（业务枚举），
   > 随项目走、存该项目的自有库（PGlite，独立库名）。
   > 判定标准两条：① 数据随项目目录/项目库走 → workbench 骨架；② 影响谁能进配置台或改哪份配置 → cockpit。
   > 实现：`packages/core/src/system/`（模型/spec/迁移/仓储/服务）、`packages/core/src/pages/system/`（页面）。
   > 回滚：把 `system` 从项目 `features` 移除，页面与菜单立即消失（数据保留）。
   > ⚠️ **v2.6 修订（2026-11-02）**：本段「用户/角色随项目自有库、与 IAM 不同步」**不再成立**，
   > 见下方 v2.6 —— 授权统一到项目 IAM（`.modu/iam.json`，每个项目一份，不跨项目污染）；
   > 系统骨架保留菜单与字典，旧 `users/roles` 表只读保留。

   > **v2.6 口径：授权源唯一（2026-11-02，见 [studio-cockpit.md](docs/requirements/studio-cockpit.md) §4）**：
   > 判定链只有一条 —— workbench 菜单/页面用 `can()` / `scopeFilterOf()`，服务端用 casbin + data_scope，
   > 数据来自项目 `.modu/iam.json` 的 `users / roles / userRoles / rolePermissions`。
   > ① **权限矩阵是 `rolePermissions` 的只读视图**，不是新存储；三类对象分开表达，不混成一张表 ——
   >   页面可见性（`modu.page.<id>.read`）、数据源资源动作（`modu.resource.<schema.table>.read|update`）、
   >   系统页动作（`modu.system.<section>.read|write`）；
   > ② **删除类权限码暂不生成**（写网关开放前，不授予不可执行的东西）；
   > ③ **配置类权限码不进项目矩阵**（`modu.studio.access` 是平台配置入口码，属平台级；
   >   本机 cockpit sidecar 不设账号，见 v2.8）；
   > ④ **编辑路径**：cockpit 产出变更集草稿 → `modu admin iam set --dry-run` 校验 → 落文件并备份/审计，
   >    cockpit 自身不写；⑤ **回滚**：旧系统骨架 `users/roles` 表只读保留（不删数据），
   >    判定链不读它们即可复原，无需数据迁移。

   > **v2.7 口径：平台页不 spec 化 + 环境分层 + 写入路径的作用域（2026-11-03，见
   > [N 卡](platform/tasks/N-cockpit-workbench-pg.md) §2.1 / §4.0）**：
   > ① **平台管理页是 PageSpec 化的有界例外**——用户/角色/菜单/字典/配置审计五页留在骨架 React
   >   （`packages/core/src/pages/system/`），不改成 `spec.json` 声明。理由是它们的不变式是跨表命令式的
   >   （last-admin、受保护角色兜底、adminCode 解析、字典删级联），`resource.*` 只认识「资源 + 字段」，
   >   硬塞进声明式 spec 等于把 service 换个地方写。**业务页照旧全部 spec 化**，本例外不推广。
   >   回归条件：出现 `modu_sys_*` 的第一类资源适配器、且跨表不变式可声明化时，再评估。
   >   连带的两条硬约束：cockpit 页面树**排除**这五页（只标「可授权、不可编排」）；
   >   权限矩阵里它们仍按 `modu.system.<section>.read|write` 授权。
   > ② **写入路径分叉但判定同源**——业务页走 `/api/cmd/:command`（命令判定），管理页走端点
   >   （`GET|PUT /api/system/iam`，多应用为 `/api/app/<appId>/system/iam`）。两条入口**必须共用
   >   同一份判定实现**，验收要求同一组负例打两条入口结论一致，禁止出现「命令拒绝、端点放行」。
   >   唯一的有意例外：**IAM 端点不能用 IAM 权限码授权**（鸡生蛋）——它的判定是「操作者是否为
   >   当前 `iam.json` 里的 `super_admin`」，并且**首次引导只走本机 CLI**（`modu admin iam set`，
   >   端点返回 409）：没有 `iam.json` 时无法判断谁是超管，开放给端点等于谁先到谁占坑。
   >   校验/备份/原子写/审计的唯一实现在 `modu-server/src/iamWrite.ts`，CLI 与端点共用。
   >   **数据源双后端（2026-11-26，见 [iam-dual-source.md](docs/requirements/iam-dual-source.md)）**：
   >   `project.json#iam.source` 二选一（缺省 `file`；`db` 落骨架库 `modu_iam_state`），任一模式
   >   **授权数据源唯一**。读必须经 `iamFile` / `iamDbLoader`（工具走 `iamStorage` 端口），
   >   写必须经 `iamWrite.applyIamSet` / `applyIamSetDb`——禁止驾驶舱、check、CLI 工具另起直读
   >   iam.json 或直拼 SQL；`db` 模式下 ChangeSet 的 `iam` kind 禁用（授权变更走 CLI/端点）。
   > ③ **驾驶舱不写配置，标准管理可写 IAM**——「cockpit 只读 + 提案」约束的是驾驶舱；
   >   workbench 的标准管理五页保存即落 `.modu/iam.json`（复用 `modu admin iam set` 的校验 +
   >   `.modu/.backup/` 前置备份 + 审计），页面即入口。二者不矛盾：作用域不同。
   >   端点的两条额外纪律：内容与现状等价时**不写盘**（否则「保存」按钮会把 `.backup/` 堆满
   >   内容相同的文件，真要回溯时反而找不到）；现有 `iam.json` 校验不通过时**拒绝写**（409），
   >   不用一份新授权盖掉一份读不懂的授权。
   > ④ **环境分层（UAT）与发布端点是两件事**——环境是部署形态（第二个应用条目 + 独立库 + 独立端口，
   >   配置目录按 `modu env create` 派生），发布端点是 HTTP 写配置的 API（本阶段**不做**）。
   >   晋升走 CLI（`modu env promote`），驾驶舱自始至终不碰生产目录。
   >   环境**不隔离**账号（`iam.json` 落当前实例）与业务数据（不自动同步，靠种子/`modu backup`）。

   > **v2.5 口径：权限档位（2026-10-31，见 [auth-tiers.md](docs/requirements/auth-tiers.md)）**：
   > 项目用 manifest 的 `auth: none | password | org` 声明权限档位（缺省/非法 ≡ `org`），覆盖
   > 「免登录极简演示 ↔ 集团子公司组织打底」光谱。三条铁律级约束：
   > ① **档位只作用于 workbench 运行端**——cockpit 本机 sidecar 不设账号（回环 + Origin，见 v2.8），
   >   一个 `auth: "none"` 的项目不能反向打开配置台的门；
   > ② **「没有权限」是权限体系的特例，不是旁路**——短路只允许出现在 `iamStore` 的三个 accessor
   >   （`useAuthenticated` / `can` / `scopeFilterOf`），casbin + data_scope 判定链一条不改，
   >   `none` 档不造合成用户对象；禁止在判定链各处散写 `if (tier === "none")`；
   > ③ **静态一致性进校验**——`none` 档 features 不得含 `system`（系统管理绝不允许匿名可达）、
   >   `password` 档不得含 `org`（该档无组织语义），由 `validateManifest` + `modu check --project` 守护。
   > 档位不改变任何数据访问通道的读写策略：只读三层拦截与运行时写门禁（铁律 2/3）先于档位生效。
   > 实现：`packages/core/src/iam/tier.ts` + `iam/store.ts` 三处短路 + `apps/manifestFile.ts`。
   > 回滚：删 manifest 的 `auth` 字段即回 `org`；`iam/tier.ts` 单文件可整体摘除，无数据迁移。
   >
   > **v2.8 口径：cockpit 准入定为本机回环（2026-11-04）**：此前 2.3 硬规则 4 写「cockpit 准入共用
   > `super_admin` / `modu.studio.access`」，与 2.2 端表的「本机回环 + Origin、无账号体系」冲突；
   > 代码（`cockpitServer.ts`）实际取 2.2。现统一为：**本机 sidecar 不设账号，准入 = 回环 + Origin + 审计**；
   > `super_admin` / `modu.studio.access` 只用于平台配置入口与未来远程形态。远程 cockpit 单独立项，
   > 先做真实鉴权并先改本节。断言 #5 同步改为「sidecar 只绑回环 + 跨源拒绝」。

   > **v2.9 口径：cockpit 可有界地产出页面草稿（2026-11-04）**：页面设计器（`#/design/<id>`）允许
   > 结构树/属性面板/物料增删排序与 workbench 实时预览；**草稿只在内存**，提交后仍是 `kind: "page"`
   > 的 ChangeSet（唯一写路径仍是 `POST /api/changes` + CLI apply），cockpit 不写 `.modu/specs`。
   > 预览经 workbench 的独立入口 `preview.html?page=<id>`（不加载鉴权/菜单/项目配置，
   > ⚠️ v2.10 修订：预览升级为「只读配置 + 只读数据通道」，见下条），
   > `postMessage` 必须校验 `previewOrigin` 完全一致；
   > cockpit 产物仍不装载低码运行时。**不做**自由画布/绝对定位/任意 CSS/组件代码编辑；
   > 模型/规则设计器不在本次范围。回滚：删设计器入口与 `preview.html` 即回到只读页面树。

   > **v2.10 口径：B2 —— 真实数据预览与新建页面（2026-11-05）**：
   > ① **预览升级为「只读项目配置 + 只读数据通道」**——preview.html 启动时经 serve/hub 的只读
   >   `GET /__modu/config` 拉项目配置（datasources/models/resources/specs/theme），水合后用真实
   >   provider（proxy 通道，只发 GET）渲染；**仍不加载鉴权与菜单、不执行命令动作**（`runCommand`
   >   不传，`command.invoke` 零副作用——命令可能写库，预览绝不执行）、写动作照旧全拒。
   >   数据通道需要认证时预览不登录（保持无凭据），chip 明示降级；预览内所有取数仍是 GET。
   > ② **新建页面（`#/design/+new`，`+` 不在 pageId 字符集内故无碰撞）**——设计器可从空白草稿
   >   （stack 根 + 契约默认 props）产出 `kind: "page"` 的 ChangeSet，`beforeHash: null`、
   >   target 由输入 id 组装并先经 sidecar 查重（已存在禁止提交）；apply/rollback/promote 对
   >   新建文件的语义 applier 既有能力（created 标记、回滚删文件）。**不联动菜单**：menus.json
   >   是整文件覆盖语义，菜单挂载走既有 headless 通道（MCP `menu_replace` / 手改 + `modu check`），
>   cockpit 总览对 unlinked 页面有提醒。apply 侧仍不做 spec 校验（CORE_SERVER_SAFE 白名单
>   禁止 server 引 zod/catalog），门禁在设计器 `validateSpec`（提交前）+ `modu check --project`。
>   ⚠️ L53 更新（2026-11-14）：zod/catalog 的禁引按**动词路径**分叉——`spec_apply`（请求路径）
>   仍不校验；`modu validate` / `modu test`（CLI 研发动词）经白名单扩展（zod 为 R6B 第二例外）
>   随二进制分发，应用侧校验与 DSL 测试安装态可用。见 cli-surface.md §14.1。

   > **v2.11 口径：企业化加固批次（2026-11-05）**：
   > ① **iam ChangeSet 应用即校验**——`modu change apply` 对 `kind:"iam"` 项复用 `iamWrite` 的
   >   唯一实现（`validateIamAuth` + `countSuperAdmins` + 备份 + 审计）：悬空 roleId、无超管兜底
   >   在应用器被拒（LAST_SUPER_ADMIN 语义不缺席）， cockpit 权限矩阵的承诺与实现一致。
   >   v2.6④ 的「评审后走 `modu admin iam set --dry-run`」更新为「apply 内联同一校验」；
   >   `modu admin iam set` 仍是 CLI 直改通道，两条通道同一校验源。
   > ② **授权热生效**——iam.json 按请求惰性 mtime 检测重载；`.modu` 配置文件（commands/rules/
   >   machines/functions/integrations）变更经文件监视触发逻辑 bundle 重建（`MODU_CONFIG_WATCH=0`
   >   关闭）。「管理页改权限、MCP 改命令要重启」成为历史；多节点共享目录的生效时点仍以
   >   deployment.md 登记的边界为准。
   > ③ **token 生命周期**——`POST /api/auth/refresh` 滑动续期；TTL 走 `MODU_JWT_TTL_SECONDS`
   >   （缺省 8h）；`POST /api/auth/logout`（进程内 jti 吊销，多实例部署的吊销表随部署形态
   >   另立项）；改口令使旧 token 失效（签发时间早于口令变更时间即拒）；缺 `MODU_JWT_SECRET`
   >   时启动日志醒目告警且 `/health` 标记 `ephemeralJwtSecret: true`（重启即全员掉线，如实可见）。
   >   **RS256 签发可切（工作流集成 M1，[workflow-binding.md](docs/requirements/workflow-binding.md) §10.1-A）**：
   >   `MODU_JWT_PRIVATE_KEY_FILE` / `MODU_JWT_PUBLIC_KEY_FILE` 成对提供即切 RS256 并开
   >   `GET /.well-known/jwks.json`（iss=`MODU_JWT_ISSUER`，modu 以 IdP 身份给外部工作流引擎供身份）；
   >   缺省仍 HS256，半套密钥配置启动即拒。
   > ④ **outbox 单活**——`MODU_SCHEDULER_LOCK` 非 `off` 时 outbox worker 与调度同门（只有
   >   leader 启动）；DSN 模式投递用 `FOR UPDATE SKIP LOCKED` 认领，多实例不再重复外呼。
   > ⑤ **页面级乐观锁**——模型 DSL 新增 `optimisticLock: true`（迁移自动加 `version` 列、更新
   >   bump）；spec 写动作把行内 `version` 作为 `expectedVersion` 携带上行，服务端写网关不符回
   >   `409 VERSION_CONFLICT`，前端统一映射为「数据已被他人修改，请刷新后重试」。
   > ⑥ **嵌入缺省收紧（铁律 8 补强）**——`VITE_EMBED_PARENT_ORIGIN` 未配置时**禁用** postMessage
   >   桥（只渲染、不收不发）；配置后严格单值校验、`targetOrigin` 用该值，不再回 `*`。
   > ⑦ **examples/ 案例纪律**——应用侧示例项目集中放 `<仓库>/examples/<案例>/`（先例：
   >   examples/water-quality），每案例一份 `.modu/`，以 `modu check` + `modu test` 校验。
   >   它们是**平台自带的示例项目**（平台侧拥有、随二进制/门禁演进），不属于铁律 10 约束的
   >   「外部应用侧」；外部应用侧项目仍放仓库外（先例：`~/workspace/trend`）。

3. **cockpit、workbench 与 server 只消费契约，不复制、不共享源码。**
   契约（OpenAPI / PageSpec Schema / AppManifest Schema / 权限码目录）由 server 拥有；
   各端独立构建、独立部署、可独立发版；**workbench 产物不得包含 cockpit 代码**。
4. **cockpit 是回环本机工具：准入 = `127.0.0.1` + Origin 校验，不设账号体系。**
   `modu cockpit` 起的 sidecar 只绑回环、不提供改 host 参数；写请求校验 Origin（不允许 `*`），
   每次请求（含被拒）落审计。**不引入独立鉴权域，也不复用 `super_admin` 做登录门槛**——
   能读写项目目录的人本来就能读 `.modu/`，给本机工具加一个没有身份来源的"登录"只会制造安全剧场。
   `super_admin` / `modu.studio.access` 仍是**平台配置入口**的授权口径（CLI/MCP 操作者审计、
   未来远程 cockpit），不是本机 sidecar 的准入条件。
   **若要做远程 cockpit（非 `127.0.0.1`）**，必须先立项做真实鉴权（OIDC/token + TLS + 审计），
   并先改本节；禁止把回环旁路直接暴露到网络。
   三条防事故约束保持不变：**最后一个超管不可删除/降权**（`403 LAST_SUPER_ADMIN`）、
   **超管不能自我降权**、**超管的授权/组织/数据源/发布操作必须写审计**。

> **与外部 workflow 的关系**：`workflow-workbench` 是**外部系统**，不是 modu 的 workbench。
> modu 的 workbench 通过 iframe/Web Component 集成它的待办/审批（铁律 8）。

---

## 三、铁律（按序编号，新增需求从这里找位置）

### 铁律 1 · modu 的配置只存 modu 自有的存储，绝不写入任何数据源

- 「配置」包括：应用清单、低码页面与资源定义、菜单、权限策略、数据源定义与**凭据引用**、发布/嵌入配置、用户偏好、业务规则。
- 「modu 自有存储」：当前为浏览器本地数据库（IndexedDB，库名 `modu`），不可用时降级 `localStorage → 内存`；
  将来引入服务端后是 **modu 自有库**（如独立 schema `modu_auth` / `modu_config`）。
- 「本地」强调**归属**，不是「只能放浏览器」。将来放服务端也**同样不得进入数据源**。
- **判断标准极简：只要目标是数据源，就一律不写。**

> ⚠️ 本仓库最容易被踩的陷阱：数据源里存在 `public.app_menu`、`public.app_role`、`public.app_permission`、
> `public.casbin_rule` 这些"看起来像 modu 配置表"的表 —— 它们是**数据源自己的业务表**，与本平台配置无关。

### 铁律 2 · 接入数据源默认只读；写入必须走受控通道

**只读是当前示例数据源的保护策略，不是平台定位。** 平台必须能管理数据，但写入必须受控。

| 数据归属 | 读 | 写 |
|---|---|---|
| **接入数据源**（客户生产库/第三方系统） | ✅ 允许 | ⚠️ **受控**：服务端代理 + 白名单 + 审计 + 权限校验；默认关闭，按数据源/表显式授权 |
| **modu 自有库**（用户/角色/组织/规则/配置/审计） | ✅ | ✅ 正常读写 |

- **前端永不直连数据源写入**。所有写请求经 modu 服务端（`POST/PATCH/DELETE` → 后端 → 数据源）。
- 只读含**读的克制**：大表不加 `range` 全量拉取；计数优先 `count=planned/estimated`；单次上限 `VITE_PG_MAX_ROWS`（默认 1000）。
- **禁止"看起来无害"的写**：`INSERT/UPDATE/DELETE/UPSERT/MERGE`、任何 DDL、`TRUNCATE`、`GRANT`、
  `setval`/`nextval`、临时表落库、写审计/日志/心跳表、调用内部会写库的第三方接口。
- 当前阶段（服务端未落地前）**接入数据源保持全只读**，三层拦截必须一直有效（见第五节）。

> **v2.3 修订（2026-10-29，spec 写动作受控）**：PageSpec v2 新增 `resource.create / resource.update / resource.delete`
> 动作与 `DataForm` 物料（采集值、抛 submit 事件，本身不发请求）。运行时**写门禁**：写动作只允许路由到
> **显式可写的数据源**，当前可写集合 = `{ mock }`（内存实现，不产生任何网络写请求，不含生产数据）；
> postgrest / rest 等真实数据源上的写动作在**发起任何请求之前**快速失败（第 0 层门禁），
> 既有 provider / fetch / introspection 三层拦截原样保留，`VITE_PG_ALLOW_WRITE` 语义不变
> （前端直连数据源写入仍被禁止）。服务端写入网关（P1）落地后，本门禁升级为
> 「数据源级白名单 + 服务端审计」，mock 写入随之关闭或保留为演示。**回滚**：把 `mock` 移出运行时可写
> kind 集合（单一常量 `WRITABLE_DATA_SOURCE_KINDS`），即刻恢复全只读。

> **v2.5 修订（2026-10-31，项目自有库可写；② 按 N 卡 R2-A 现行形态改写，2026-11-06）**：
> 新增数据源 kind `pglite`（项目自有库：`modu_app` schema，结构由项目模型声明）。它是
> **modu 自有存储**（铁律 1），不是接入数据源，故进入运行时可写集合：
> `WRITABLE_DATA_SOURCE_KINDS = { mock, pglite, proxy }`（proxy 为 v2.11 ① 追认）。约束（违反任一条即越界）：
> ① 业务表只允许存在于项目库的 **`modu_app` schema**，且必须先由**项目模型 DSL** 声明
> （`.modu/models.json`，见 [docs/requirements/project-model-and-programmability.md](docs/requirements/project-model-and-programmability.md)），
> 走「校验 → diff → 应用」迁移：只增不减，drop/rename 永不自动执行；
> ② pglite 的读写**归属服务端项目库**（serve 的 `.modu/.data/app` 或 DSN 真 PG）：N 卡 R2-A 起
> 浏览器不再持有项目库（`idb://` 通道已删除），浏览器端 pglite 数据源的 provider 即**服务端数据代理**
> （`/api/data/<id>`，与 proxy 同一写网关：白名单 → casbin → 资源 ACL → 字段策略 → 审计）；
> serve / Node 上下文（命令执行器、迁移、种子、DSL 测试）仍直查项目库，不经代理。
> 它不属于任何接入数据源（铁律 2 的保护对象不受影响）；
> ③ 页面 spec 的写动作仍受命令管道 / 审计 / 权限约束；④ 接入数据源（postgrest / rest 等）的
> 三层拦截与写门禁**原样保留**。**回滚**：把 `pglite`、`proxy` 移出 `WRITABLE_DATA_SOURCE_KINDS`，即刻恢复
> 全只读（已建的表结构与数据保留，不受影响）。

> **v2.11 修订（2026-11-05，写通道追认 + 附件通道 + 管理面鉴权）**：
> ① **追认 `WRITABLE_DATA_SOURCE_KINDS = { mock, pglite, proxy }`**——代码在 N 卡 R0「切真 PG
>   数据底座」时已把 `proxy`（浏览器 → serve 数据代理）放进可写集合，本条为「先改文档再改代码」
>   纪律补记追认：proxy 的写请求全部经**服务端写网关**（`modu-server/src/dataProxy.ts`：
>   数据源级白名单 → casbin → 资源 ACL → 字段策略 → 审计），浏览器前端仍不发任何直连数据源的
>   写请求（铁律 2 原意不变）。**回滚**：把 `proxy` 移出集合，写动作回到命令管道唯一通道。
> ② **新增附件通道（modu 自有存储，不是数据源）**：服务端 `POST /api/attachments`（上传）+
>   `GET /api/attachments/:id`（下载），多应用为 `/api/app/<appId>/attachments…`；文件落
>   `<项目>/.modu/.data/attachments/`、元数据落自有库 `modu_attachment` 表。约束：大小上限
>   `MODU_ATTACHMENT_MAX_MB`（缺省 10）、下载响应 `Content-Disposition: attachment`（防 inline
>   XSS）、上传/下载各落审计。物料 Upload 增加 `mode: "server"` 受控上传模式（缺省仍为
>   metadata-only，行为不变）。**回滚**：不注册端点 + Upload 回 metadata-only，已存文件保留。
> ③ **管理面端点鉴权（server-runtime.md §1b）**：`/api/logic/bundle|audit|audit/export|outbox|
>   data-access`、`/api/scope/*`、`/api/datasources/health`、`/api/apps`、`/api/apps/reload`
>   为**管理面端点**——`auth: "none"` 档位放行（与 workbench 匿名语义一致；该档位部署形态
>   必须是本机回环，绝不反代暴露）；`password / org` 档位要求已认证 actor 且为
>   `super_admin` 或持有 `modu.studio.access`（未认证 401、已认证无权 403）。
>   `/health`、`/metrics` 保持无鉴权（infra 探针，脱敏纪律由 verify:observability 守）；
>   设 `MODU_METRICS_TOKEN` 后 `/metrics` 额外要求 Bearer 匹配（给反代暴露的实例收口）。
>   `MODU_AUTH_DISABLED=1`（显式逃生口）下管理面同样放开——只限本地开发/测试。
> ④ **命令权限缺省拒绝（铁律 7 补强）**：`auth` 非 `none` 档位下，`POST /api/cmd/*` 未认证先 401；
>   命令 spec 未声明 `permission` 的**拒绝执行**（403 COMMAND_PERMISSION_REQUIRED），显式
>   `permission: null` 才豁免为「任何已认证 actor 可执行」——漏配权限码不再等于公开写端点。
>   `none` 档位行为不变（匿名主体方案语义不变）。

> **v2.12 口径（2026-11-18，审批域对照 G1–G14 修复的纲领级两条）**：
> ① **规则 params 表值优先（铁律 2「闸门参数不可伪造」扩围）**：命令规则的 `params.<key>` 一律以
>   参数表（`modu_param`，site→org→global）解析值为准；HTTP 请求体 `params` 只允许**填表里没有的键**，
>   同名键以表值覆盖（`{...body.params, ...resolvedValues}`）——不再允许 `body.params ?? resolve` 的
>   整体替换（approval 案例 G9 实证：自报阈值 999999 可让闸门失效）。fetch 闸门两键
>   （今日已花/日上限）维持原语义：服务端算出、**覆盖**请求体同名值。**回滚**：恢复
>   `body.params ?? resolve`（approval G9 重新打开）。验收：`verify:gate-params` + approval 案例走查。
> ② **审批回调命令只认引擎路径**：被 `approvals.json` 的 `onApprove/onReject` 引用的命令是
>   **回调命令**——`/api/cmd/*` 等非引擎入口直接调用一律 422 `APPROVAL_CALLBACK_SYSTEM_ONLY`，
>   只有 outbox 的 `approval.callback` 事件（引擎以提交人身份路由、带 decidedBy/decidedAt）能执行；
>   `spec` 的 `approval.submit` 动作（G5）只发起审批，不绕开该护栏。**回滚**：移除回调命令集合判定
>   （approval G1 重新打开）。验收：`verify:runtime` 审批段 + approval 案例 DSL/API 走查。

> **v2.13 口径（2026-11-25，integration ↔ slot 最小通路）**：
> ① **slot → integration 只有 `call`**：插槽里的外部 I/O 仍只经 `{ call, with, into }`，事务内零网络、
>   `effect:"write"` 仅 afterCommit 的既有边界一条不改；禁止新增 `fetch`/裸 URL 步骤。
> ② **integration → slot 走 `hooks.json` 的 `command` 目标**：入向 webhook 认证通过后，`payload` 作为
>   命令 `input`（固定附加 `event`）注入六个插槽，由插槽校验/决策/写库/再调其他集成；与 `into` 落表
>   目标互斥。命令的 `idempotentBy` 是唯一幂等机制，hook 不再叠一套；`actor` 显式声明时按该 IAM 身份
>   判权与数据范围，缺省 `hook:<id>` 不凭空获得权限（只够跑 `permission:null` 的显式公开命令）。
> ③ **落表仍是兼容形态**：`into` 目标保持不变（白名单映射 + dedupeBy + upsert）；新配置优先用
>   `command`，让业务校验留在插槽里，而不是散进 hook 的字段映射。**回滚**：移除 `command` 分支与
>   该键校验，`into` 目标原样可用。验收：`verify:runtime` §5d-12..14 + `verify:iam-api` hook command。

### 铁律 3 · `VITE_PG_ALLOW_WRITE=false` 不得私放

- 默认是硬约束。**禁止**为调试/演示/"先跑通"改成 `true`，禁止新增绕过开关的写路径。
- 需要写入时，必须**先改本文件**（写清铁律、范围、回滚方式），再改开关 —— **顺序不能反**。
- 服务端落地后，写入开关的语义从"前端直写"改为"经服务端代理写"，本铁律随之修订（同样先改文档）。

### 铁律 4 · 生成物必须是可校验的配置，走「校验 → diff → 应用」

- 页面/规则/菜单/数据源定义一律是**可序列化、可版本化、可 diff** 的 spec，不是只有 UI 能懂的状态。
- 用 `node scripts/modu.mjs check <file> --json` 校验（机器可读，退出码即门禁）。
  **DSL 测试**：`node scripts/modu.mjs test <项目目录> [--report]` 执行测试工件
  （`.modu/tests/` 下的规则/命令/页面/场景用例，跑的就是生产执行器）；
  形状见 [docs/requirements/dsl-testing-and-formal.md](docs/requirements/dsl-testing-and-formal.md)。
- **禁止"直接落库"式生成**；生成结果只能写 modu 自有存储。
- **spec 是产物，不是人的作业**：页面的默认入口是「结构树 + 属性面板」（`#/pages/<id>`），
  手写 JSON 只作为高级模式兜底。属性面板的字段必须**由物料契约生成**，不得硬编码 —— 
  否则新增物料后用户配不了它（见 [docs/archive/requirements/page-editor.md](docs/archive/requirements/page-editor.md)，📦 历史方案；现行编排走 MCP）。
  AI 对话（`#/ai`）是同一产物的**另一个生产入口**：产出物同样是 spec、同样必须过
  「校验 → diff → 应用」，且永远停在提案、人工过目后才落库
  （见 [docs/requirements/ai-authoring.md](docs/requirements/ai-authoring.md)）。

### 铁律 5 · 业务逻辑与内核分离，可按项目覆盖

- 内核**不认识业务**：不得 import 具体业务 feature；业务逻辑通过物料/规则/动作注册进入。
- 业务逻辑必须能**按项目覆盖**（典型：进水水质判断规则各项目不同）：
  `base（通用）+ override（项目级）`，按 id 合并、override 优先。
- 业务规则是**配置**（可版本化、可 diff），不是复制粘贴的页面代码。写入通道见 `docs/requirements/business-logic.md` §3.5。

### 铁律 6 · 骨架独立，不与接入数据源混合

- 用户、角色、组织、数据权限、审计日志、业务规则**必须建在 modu 自有库**，与任何接入数据源物理隔离。
- **禁止**把 `ia_csc.region_org` / `region_user` 这类示例业务表当作平台 IAM 的存储。
  它们可以作为**演示数据源**被读取、被生成界面，但不能是平台骨架的数据来源。
- 组织模型用 `parent_id + path`（物化路径）支持「本组织及下级」的快速判定，不依赖自由文本字段。

### 铁律 7 · 权限单一路线：casbin 管功能，data_scope 管数据，RLS 仅可选兜底

**详见 `docs/requirements/backend-reuse-and-permission.md`（含实证与选型论证）。**

| 层 | 机制 | 职责 | 执行位置 |
|---|---|---|---|
| 认证 | JWT（OIDC/JWKS 或本地账号） | 身份只来自 token | 服务端 |
| 功能权限 | **casbin**（RBAC + keyMatch2 + `*` 通配） | 谁能访问哪个资源/动作 → 403 | **服务端**（前端 casbin 仅 UX） |
| 数据权限 | **`data_scope` 下推生成 SQL 条件** | 谁能看到哪些行 | **服务端**（唯一路线） |
| 资源 ACL | `resourceAcl`（`.modu/iam.json` 扩展键；allow/deny，deny 优先） | 单资源例外 | 服务端 |
| 字段权限 | `fieldPolicies`（同上；read/write/hidden） | 序列化前裁剪 | 服务端 |
| 多租户 | `tenant_id` + 服务端强制注入条件 | 硬隔离 | 服务端 |
| RLS | **可选、默认关闭、仅用于 `tenant_id` 隔离** | 跨租户泄露兜底 | 数据库 |

**三条硬约束**：

1. **数据范围挂在「角色 × 权限码」上，不挂在角色上，也不写进 casbin。**
   参照 `workflow_role_permissions(role_id, permission_code, data_scope, scope_config)` 的设计：
   同一角色对 A 资源可看全部、对 B 资源只看本组织。五档：`self` / `own_org` / `own_org_subtree` / `tenant` / `custom`。

2. **业务数据权限永不进 RLS。**
   RLS 只做租户隔离（一条 `tenant_id = current_setting(...)` 的稳定策略）。
   业务规则（组织范围、自定义名单）随需求变化，写进数据库策略就是技术债，且**换库即废**。

3. **权限判定必须与数据源无关。**
   REST / OPC UA / MQTT 没有 RLS。若权限语义依赖 RLS，平台会分裂成「PG 一套、其他一套」。
   **唯一验收标准：同一个 filter builder 对 PG / REST / Mock 产出一致的过滤效果。**
   用「能不能生成 SQL WHERE」来检验一个数据权限设计是否合格。

> **为什么放弃 RLS 作为权限主力**（实证依据）：
> `workflow-server` 是带 5 档数据范围 + 资源 ACL + 字段权限的成熟实现，
> 它**不用 casbin 做数据权限、RLS 仅做租户隔离**，数据权限完全在应用层（`AccessService`）实现并跑通 conformance。
> 且它自己承认 outbox/timer worker 用 owner 连接跨租户扫描 —— RLS 的「绝对兜底」在后台任务处已经破了。
> 详见评估文档第二部分。

### 铁律 8 · 外部系统只集成、不重造

- BI 报表、工作流平台是**外部系统**，平台不重造它们的能力。
- 集成方式按场景选：**界面集成**（iframe/微前端/反代）、**数据集成**（API/读库/推送）、**事件集成**（Webhook）。
- 集成不得破坏"页面不知道自己在哪"：业务页不读环境变量判断是否被嵌入，嵌入只影响 shell 层。
- 跨窗口通信只用受控协议（见 `docs/requirements/embedding.md`），**必须校验来源**，`targetOrigin` 不用 `*`。

> **v2.15 口径：收编例外（2026-11-28，L182，见 [workflow-internalization.md](docs/requirements/workflow-internalization.md)）**：
> 工作流引擎经用户决策**收编进仓**（workflow-server/workbench，Apache-2.0，上游 commit 钉版于各仓
> `VENDORED.md`）——**收编不是重造**：代码原样迁入、有溯源、契约冻结纪律不变（openapi/JSON Schema
> 是唯一真相源）。收编后它不再是"外部系统"，作为**可插拔的独立进程**部署（不进 modu-server 产物，
> 不启用 = 零存在）；未收编的一切外部系统仍走本条集成路线，进程外适配器（workflow-binding 形态）
> 保留为引擎的替代部署形态。

### 铁律 9 · 数据源种类可扩展，内核零改动

- 一种数据源 = 一个 kind = 三个能力：`buildProvider` / `introspect` / `test`。
- 新增 kind 只改 `packages/core/src/datasources/kinds.ts` + adapter 层 + `factories.ts` 注册，**不得改内核**。
- 没有元数据的数据源（REST/OPCUA/MQTT）必须支持**人工 schema 定义**（资源级/字段级/语义级），否则无法生成界面。
- **浏览器不能直连的（PG 直连、OPC UA、MQTT）一律经服务端网关**。

### 铁律 10 · 应用侧只经「二进制命令 + MCP」与 modu 交互；改平台只能提案

**应用侧（使用 modu 的业务项目，如 `trend`、`shop`，及其 agent/实施人员）对 modu 只有两个合法入口：**

1. **modu 二进制命令**（`modu-server` 构建出的 `modu-<platform>`；开发态等价的 `node modu-server/src/cli.ts <cmd>`）
   —— 启停（`serve` / `hub`）、校验（`check`）、打包（`build`）。
2. **MCP 服务**（2026-11-28 已迁入商业仓 `mesa-pro` 商业发行版 MESA Pro；本仓只保留 `modu mcp` 启动器与公开契约，不再含 MCP 实现）
   —— 页面/菜单/数据源/模型/种子等**配置类读写**，以及 `project_*` 工程操作。

**禁止第三条通道**：应用侧不得直接改 modu 仓库的任何文件（core / cockpit / workbench / server / scripts / docs），
不得复制或内联 modu 源码到应用侧，不得绕过 MCP 直接写 `<项目>/.modu/` 配置以躲开校验与审计
（MCP 工具自身建档除外），不得修改/替换 modu 产物或 monkey-patch 运行时。
**只读**源码与文档不在禁止之列——那是写准确提案的前提。

**modu 做不到的事：应用侧只能提案，不能自己动手改。**

- 提案通道：MCP `submit_requirement` → `<项目>/.modu/proposals/requirements/<id>.json`，同时落审计
  `<项目>/.modu/audit/mcp.jsonl`（含被拒）；形状见
  [docs/requirements/app-integration-boundary.md](docs/requirements/app-integration-boundary.md) §3.1。
- modu 侧流程：**评估**（是否符合铁律 1–9、属于哪层哪端、有无既有替代）→ **实现 + 门禁**
  （§七全绿）→ **打包二进制**（`npm run build:binary`）→ **重启 MCP 服务**（stdio 进程重启后
  新工具/新校验才生效）→ 回填提案 `status: accepted | rejected` 并给交付说明。
- 应用侧只在拿到新二进制 + 新 MCP 进程后使用新能力；提案本身**不改任何页面/配置**。

**为什么**：应用侧直改会绕过铁律 4 的校验闸门与 §七 的全量门禁，一个项目的局部改动会让其它项目
跟着坏；平台能力必须走单一交付路径才能被所有应用复用、可审计、可回滚（`status` 只追加不删除）。
**回滚**：应用侧保留上一版二进制与 MCP 启动配置，回退即恢复；提案记录保留备查。

> **v2.14 口径：open-core 拆分（2026-11-27，见 [open-core-split.md](docs/requirements/open-core-split.md)）**：
> 本仓（产品名 **MESA**）是上游「核心库 + 基础发行版」（Apache-2.0）；MCP 已迁入独立私有仓 `mesa-pro`（商业发行版 **MESA Pro**，2026-11-28），
> 本仓只保留 `modu mcp` 启动器；依赖单向（Pro → contracts + `modu` CLI），本仓不得包含 Pro 代码/私钥/专有内容；
> `.modu/` 配置与事实仍只经 `modu` CLI 写入（Pro 只编排，`.modu/mcp/context/` 除外）；
> 许可只决定 feature/pack/service，不锁数据；校验、门禁、缺口回流、导出、备份、审计读永久免费。
> **已实施基础切分（2026-11-28）**：MCP 源/构建/门禁已迁 `mesa-pro`；contracts/CLI 端口（P1/P2）见该文 §9/§15。

---

## 四、数据访问的唯一入口

- 所有数据源访问必须经 `packages/core/src/supabase/**`（数据面）或 `packages/core/src/postgrest/**`（元数据面）的受控客户端；
  服务端落地后，前端经 modu 后端 API，后端再经受控适配器访问数据源。
- **禁止**为"方便"在页面/组件里新增 `fetch`/`axios` 直连数据源 —— 那会绕过拦截与请求日志。
- 元数据（表/列/PK/FK/enum）只能通过 introspection 或人工 overlay 获取；**禁止**猜测或硬编码表结构。

---

## 五、只读拦截位置（改数据访问代码时必须保持有效）

| 层 | 位置 | 作用 |
|---|---|---|
| 1. data provider | `packages/core/src/supabase/dataProvider.ts` | `create/createMany/update/updateMany/deleteOne/deleteMany` 与 `custom` 非 GET 在 fetch 前抛 `ReadOnlyViolationError` |
| 2. supabase fetch | `packages/core/src/supabase/client.ts` | 任何非 `GET/HEAD` 出网请求直接拦截，并记入请求日志（不出网） |
| 3. introspection 客户端 | `packages/core/src/postgrest/openapi.ts` | 元数据客户端只允许 `GET/HEAD` |
| 4. 错误类型 | `packages/core/src/postgrest/http.ts` | `ReadOnlyViolationError` |

第 5 层（P6 已落初版）：**服务端命令管道**（`modu-server`，UoW 事务 + 幂等 + 审计 + outbox 落 modu 自有库）；
数据源写入白名单 + casbin 在接 IAM 后补齐。
**新增任何数据访问通道（新 adapter、新数据源、新 SDK）都必须具备等价拦截**，
并在 `npm run verify:provider` 里加"写操作未产生任何网络请求"的断言。
命令插槽里的集成调用（`ctx.call`）同受此约束：**事务区间内一律拒绝**、
默认无执行器时零网络、每次调用落快照（`verify:logic` 断言 11f/11i/11j）。

---

## 六、架构边界（`npm run check:boundaries` 守护）

```
shell → features → core → ports → adapters
```

| 规则 | 含义 |
|---|---|
| R1–R3 | 内核不得依赖数据源 SDK / 业务 feature |
| R4 | 外部 SDK（含 casbin）不得渗入 core |
| R5 | core 不得 import features（业务物料由 feature 注册） |

**当前状态：0 违规**（历史上达到过全清，任何新增违规都是回归）。

新增能力时的落位：

| 能力 | 落位 |
|---|---|
| 数据源适配器 | `packages/core/src/<kind>/`（adapter 层），由 `packages/core/src/datasources/factories.ts` 在 shell 注入 |
| 业务页面/物料 | `packages/core/src/pages/<id>/`（边界检查器里的 `features` 层 = `src/pages/*`，见 `scripts/check-boundaries.mjs:30`）或 `packages/core/src/pages/materials/`（物料由注册表装入，铁律 5） |
| 通用能力（catalog/runtime/router/permission） | `packages/core/src/<name>/`（core 层） |
| 契约 | `packages/core/src/core/ports/*`（待建）或 `packages/core/src/datasources/types.ts` 等既有契约文件 |

### 6.1 页面结构：一页一目录 / 一功能一目录（`npm run verify:layout` 守护）

**这是硬规则，不是风格偏好。禁止单文件多面板。**

「单文件多面板」= 一个 `.tsx` 里用 `Tabs` / 多个 `function XxxPanel()` 承载**多个可独立路由的功能**，
靠注释横幅（`// ---- 组织 ----`）分区，膨胀到几百行。

| 规则 | 阈值 / 形态 |
|---|---|
| 每个页面必须是目录 | `<name>/index.tsx`，不允许散落的 `XxxManager.tsx` |
| `index.tsx` 只做编排 | ≤ 120 行；布局、路由参数、守卫，不含表单/表格细节 |
| 页面文件行数 | ≤ 400 行 |
| 一个文件里的 `function *Panel()` | ≤ 1 个（2 个以上即单文件多面板） |
| 一个文件导出的页面组件 | 1 个 |
| 目录内文件数 | ≤ 20（超过应再拆子目录） |
| `routes.tsx` | 只 import 目录入口，不 import 面板文件 |

```
modu-workbench/src/pages/overview/  ← 一个功能域（示例；base 无 cockpit 页面目录）
├── index.tsx                       ← 只做编排（布局 + 守卫，≤120 行）
├── changes/                        ← 子功能各自一个目录
│   ├── index.tsx
│   ├── ChangeList.tsx
│   └── ChangeDiffModal.tsx
├── matrix/{index.tsx, RoleTable.tsx, ScopeEditor.tsx}
└── release/{index.tsx, ReadinessList.tsx}
```

**为什么是硬规则**：① 改一处不必通读全部；② 两人改不同 Tab 不再冲突；③ 路由/权限能按功能粒度切；
④ 铁律 4 要求「生成物可校验」——页面结构也必须能被机器校验，否则必然退化回 800 行大文件。

**例外**：纯展示小组件（≤80 行、无状态）可留在使用处；物料注册文件（`materials/refineMaterials.tsx`）不是页面。
完整约定与迁移清单见 [docs/requirements/page-layout.md](docs/requirements/page-layout.md)。

---

## 七、强制验证（改完必须跑，全绿才算完成）

```bash
# 契约与单元层（无需外网）
npm run verify:iam           # IAM 契约：用户/角色/组织/权限/数据范围/超管保护
npm run verify:logic         # L2 业务逻辑契约：MBEL 内核/规则/状态机/命令插槽管道/覆盖合并/乐观锁 CAS（零网络）
npm run verify:scope         # 数据范围与授权：五档×组织树 PGlite↔Mock 等价矩阵 + server 授权器（真跑 PGlite，零网络）
npm run verify:runtime       # server 运行时：认证/数据代理/参数表/outbox 投递（含死信告警）/调度/导入/重放/CAS（真跑 PGlite + loopback，零外网）
npm run verify:binding       # 前端↔server 绑定：?server=/>注入>env>同源、appId 路由前缀、命令通道 401/业务拒绝/不可达语义（零网络）
npm run verify:peers         # 应用间通讯：.modu/apps.json 清单/服务令牌解析/kind:app 调用与 traceId/失败语义（零外网）
npm run verify:admin         # 管理通道：modu admin iam 的校验/拒绝/干跑/备份/审计（零网络）
npm run verify:check         # modu check（交付态自检）：manifest/逻辑四键/模型/调度/org_id 跨文件校验，非法包非零退出；示例项目命令/菜单权限码 ↔ iam 授权交叉一致（DSL 权限桩与真实 casbin 之间的缝，零网络）
npm run verify:positioning   # 平台自省：定位能力矩阵 ↔ 代码/门禁/MCP 工具证据，主张漂移即失败（零网络）
npm run verify:migrate-pg    # PGlite→真 PG 搬运：参数防呆/DSN 脱敏/serve 锁拒跑/父先子后/提交前核对行数（真跑 PGlite↔PGlite，零外网）
                             # 证据列支持**符号锚点** `路径#标识符`：标识符在文件里搜不到即红；
                             # 已实现/部分实现主张必须至少有一条锚点证据（2026-11-05，防「文件在≠主张真」）
npm run verify:docs          # 文档-代码一致性：矩阵文档↔capabilities.json 双源一致 / 无退役门禁引用 / 相对链接可达 / 索引已登记 / 纲领数字不写死（零网络）
npm run verify:contracts     # contracts 包纯度 + 源码/构建态一致性 + npm pack 内容（零网络）
npm run verify:contract-cli  # contract/license/catalog + validate --kind + menu/datasource/spec/requirement/logic/proposal/build 写通道（零网络）
npm run verify:gap-cli       # gap list/report（server 载体 + dispatcher 转发）
npm run verify:gaps          # 能力目录/缺口台账：catalog 状态/证据/限制 + gaps 引用/来源/状态 + 双向覆盖（零网络）
npm run verify:zcr           # 零代码指标：ZCR/EIR/PTR/GCR 从 .modu/metrics.json + packs.lock + gaps.json 复算，低于目标即失败（PTR 在 O2 完成前为警告级；零网络）
npm run verify:pack          # 数据包 v1：manifest/文件清单/模板铺底/冲突拒绝/备份/lockfile/审计（零网络）
npm run verify:trace         # 可追溯性（需完整历史；迁移归属 notes 用 `git fetch origin refs/notes/claims:refs/notes/claims`）：platform/claims.json 台账形状 + 锚点可达 + 起点后的平台改动逐条指回 claim/N 卡/req-* 提案 + 未批先行漂移 + 合成提交自证非空转（零网络，需 git 历史）
npm run verify:backup        # 备份/恢复：库级快照/只读备份/恢复后数据回来/默认拒绝覆盖/--force 安全网/坏文件/--dry-run/清单无凭据（真跑 PGlite）
npm run verify:perf          # 性能基线：冷启动/迁移/单命令/批量写/batch 20000 行/审计 traceId 查与分页；硬阈值 + 2.5x 回归容忍（真跑 PGlite）
npm run verify:apps-reload   # 应用热加载：只重启变化的 / 坏清单不动手 / 新增移除变更语义 / 管理 API 来源校验（零外网）
npm run verify:logs          # 结构化日志：requestId/traceId 贯穿 / 脱敏（凭据与 body 不进日志）/ 双形态同字段 / 软轮转 / metrics / 外部 sink（http:整行 JSON 推送、file:追加不覆盖、有界队列丢最旧、端点 500/挂死不抛错不阻塞）（零外网）
npm run verify:instance-lock # 多实例运行件：调度文件锁单活（原子创建 / 心跳续租 / 陈旧接管 / 失锁即停 / 不误删别人的锁）+ 双 serve 共享锁 `MODU_SCHEDULER_LOCK` → `/health.schedulerLeader` + 登录限流 `MODU_RATELIMIT_STORE=file:` 跨进程累计 + **数据目录独占锁**（同目录第二个 serve 拒绝启动 / SIGKILL 后 pid 探活接管 / 跨主机拒绝 / `MODU_DATA_LOCK=off`）（真子进程实测，零外网）
npm run verify:observability # 可观测导出：GET /metrics（Prometheus v0.0.4 族名/模板路由 label/转义/不泄露凭据与路径）+ GET /api/logic/audit/export（csv/jsonl：过滤生效/RFC4180/防公式注入/封顶 5000 行 + x-modu-truncated）（零外网）
npm run verify:dsl           # DSL 测试工件：示例项目三层用例全绿 + 完整性/零网络/反向断言/产物泄漏（零网络）
npm run verify:formal        # 形式化保障：PBT 性质 + 穷举模型检查（INV-1..7）+ 实现回放 + MBEL 语料 + TLC 双跑（需 Java；MODU_TLC_OPTIONAL=1 显式降级；零网络）
                             # 注：TLC 运行产物（formal/states/、formal/*_TTrace_*）由脚本 exit 钩子清理 + .gitignore 兜底，不得进版本库
npm run verify:layout        # 页面结构：一页一目录、无单文件多面板、行数阈值
npm run verify:credential    # 凭据链路 + 凭据后端（S.secrets）：构建期 token/运行时引用名生效；`MODU_SECRET_BACKEND=env|file|http:<baseUrl>` 三后端、结构化错误码、值不进错误/日志、缓存命中不重复请求、失败不缓存、非法配置明确报错；覆盖逻辑集成 / 数据源代理 tokenRef / 应用间出站 tokenRef 三条链路（假 KMS 在本机 127.0.0.1，零外网）
npm run verify:authoring     # 编排契约（catalog 级，替代已删的编辑器门禁）：物料目录/校验拒收/spec 顶层形状（零网络）
npm run verify:ai            # AI 生成链路：提取/校验/diff/凭据/SSE + 提示词含 catalog 全文（零网络）
# MCP 门禁随 MCP 迁入 mesa-pro；基础仓只保留 `modu mcp` 启动器（见 open-core-split.md）
npm run verify:hub           # 本地 hub：只读配置端点/Origin 校验/路径白名单/启停边界（零外网）
npm run verify:apps          # 多应用启动器：坏清单拦截/两应用并行隔离/幂等 start/兜底回收（零外网；就绪等待缺省 60s，可用 `MODU_APPS_READY_TIMEOUT_MS` 调——冷启动要现建两个 PGlite 集群，20s 在负载高的机器上会假红）
npm run verify:multi-app     # 单进程多应用：清单解析/隔离/路由/业务表落真表/骨架库与项目库分离（零外网）
npm run verify:docker        # 容器发布（静态）：镜像非 root/容器内绑 0.0.0.0 而本机缺省仍回环/entrypoint 三分支/.dockerignore 排除数据与凭据/compose 端口只发回环 + hub-serve 成对 + 数据挂卷（零 docker；`MODU_DOCKER_BUILD=1` 追加真建镜像与起停探活）
npm run verify:platform      # 非容器一键启动：入口齐备/只绑回环/端口覆盖生效且不许占用顺延/JWT 只走 0600 文件引用/运行态在 .modu/platform/文档已登记（秒级，--up 追加真起停）
npm start                    # 一键启动（非容器）：<示例|目录|--app id> → hub+serve；down|restart|status|logs|list|doctor
npm run verify:gate-params   # 闸门参数：日上限读 modu_param、今日已花读 cost_ledger、请求体不可伪造（需 serve 在跑）
npm run verify:fetch-auth    # 取数授权单：授权→取数放行→消费→不可重复；调度器只免费探测（需 serve 在跑）
npm run verify:fetch-loop    # 取数闭环：无授权零调用、拒绝留痕、授权→付费取数→落 snapshot→消费（--paid 才真付费）
npm run verify:position-derive # 持仓结转：费率参数化（缺省/免手续费/最低费为0）、部分卖出、参数回落与重算幂等（零网络；算法住 trend 项目 .modu/scripts/holdings-rebuild.js，按 MODU_TREND_DIR 加载其导出的 carry 对拍；L171 迁移后已移出 verify:all——本机无 trend 项目会假红，进 EXCLUDED 按需跑）
npm run verify:trend-browser # 页面端到端：数据来自服务端 PGlite、份额=流水合计、无裸 true/false（需 hub+serve）
npm run verify:trend-discipline # 纪律口径对拍（以 纪律.md 为准，不参照旧实现）：条款落地 + 宏观/买入/卖出/持仓数据一致性
npm run verify:trend-tooltips # 计算量浮窗门禁：每个 Stat 必须被 Tooltip 包住且讲清来源/公式/口径（--browser 追加悬停实测）
npm run verify:trade-flow    # 流水契约：新增/编辑流水即重算持仓、买卖份额与已实现收益、非法输入被拒（需 serve）
# ↑ trend 系六道门禁的 serve/hub 地址不写死：TREND_SERVER_URL / TREND_HUB_URL 可指认实例（缺省 :5190 / :3305）；
#   注意 5190 也常被 `modu cockpit` 占用——cockpit 与 trend serve 分端口跑，门禁用 env 指认 serve。
npm run verify:release       # 发布打包：配置内联/非法 spec 拒收/无 sourcemap/项目只读（零外网）
npm run verify:server        # 服务端产物：bundle 可启动/与源码行为等价/无 sourcemap/wasm 随产物分发/独立于 node_modules（零外网）
npm run verify:ratelimit     # 登录限流 + /health 可观测：同 username+IP 连败 5 次锁 60s/成功清零/用户隔离/429 retryAfterSeconds/内存 Map 有界 + 15 分钟失败窗口衰减 + 惰性清理/可插拔存储由 `MODU_RATELIMIT_STORE` 初始化（file 后端落盘 + 策略同源）/observability 字段（outbox pending/deadLettered/skippedNoConsumer/oldestPendingAgeSeconds）（零外网；跨进程累计由 verify:instance-lock 守）
npm run verify:native        # 核心层 parity：TS 语义源 ↔ Rust 原生镜像（@modu/native）同语料逐例深度相等（零网络）
npm run verify:binary        # 服务端二进制：三平台产物头校验 + 原生单文件启动（wasm 内嵌通道）/行为抽查（零外网）
npm run verify:edition       # 版次裁剪（启动期）：MODU_FEATURES 白名单 probe——被裁 feature 不注册、manifest 引用报 FEATURE_DISABLED（零外网）
npm run verify:editions      # 版次清单：editions.json 形状校验（community ⊆ enterprise / feature ∈ KNOWN_FEATURES，零网络）
npm run verify:edition-build # 版次构建：社区版产物物理不含企业码——两版自包含构建 + strings 实现标记断言 + serve 冒烟；⚠️ 版次冻结（2026-11-18）转**按需**——改 seam/常量时手动跑，verify:all 不跑
npm run verify:workspace     # 工作区：创建工程骨架/项目文件读写/凭据纪律（零浏览器）
npm run verify:shell         # 应用外壳（ant-design-pro 形态）：菜单组装/面包屑/mock 排除/端隔离 + 外壳零硬编码色值（零浏览器）
npm run verify:theme         # 主题契约：默认基线（editorial/antd-pro 可回退）/解析链/双通道同源/校验器拒收/品牌位/diff（零网络）
npm run verify:system        # 系统管理骨架：迁移/种子/约束/防事故/审计/spec（真跑 PGlite，零网络）
npm run verify:model         # 项目模型 DSL：spec 校验/迁移 diff 分类/真实建表/CRUD 契约/零网络（真跑 PGlite）
npm run verify:seeds         # 服务端种子铺底：外键拓扑序（父先于子，非字母序）/非刷新表幂等不覆盖人工事实/可刷新表按指纹重灌/typo 与幽灵表逐表跳过/只写 modu_app.*（真跑 PGlite，零网络）
npm run verify:programmability # 可编程边界：注册唯一性/中间件无放行权/脚本护栏/未注册引用拒收/启用清单目录化/插件表按应用隔离/afterCommit 受控项目库（modu_app 白名单+单语句，事务内 db 缺省 fail-closed）（零网络）
npm run verify:plugin       # 项目插件端到端：serve 启动加载 → POST /api/cmd 跑通 → 重启后仍可用 → modu test 同源加载 → 坏插件拒绝启动（零外网）
npm run verify:surfaces      # 单壳（workbench）：不含管理/编排入口、业务页无作者入口、无命令执行器
npm run verify:provider      # 数据层契约：写通道被拦截 + 零写请求出网 + 请求全为 GET（默认打本地只读 fixture，零外网）
npm run check:boundaries     # 架构边界（内核不得依赖数据源 SDK / 业务）
npm run modu:validate           # 页面 spec 校验（与浏览器同一 validateSpec）
npm run migrate:check        # spec/物料迁移与漂移（--presets；可迁移项/漂移 → 退出码 1）
npm run typecheck            # 全仓 tsc --noEmit（根目录无 tsconfig，逐个 workspace 跑）

# 浏览器层（跑构建产物，需 dist）
npm run verify:system:browser # 五页端到端：真实 handler + 内存 PGlite + 真 hub（单应用路径，先 build:workbench；已进 verify:all）
npm run verify:datastat:browser # 指标卡通道边界：项目库出合计 / 外部通道把「不支持服务端聚合」说出口（先 build:workbench + build:server）

# 应用侧命令（命令面唯一入口；动词总表见 docs/requirements/cli-surface.md §2.2）
modu mcp                                        # 启动 MCP 服务（stdio JSON-RPC；--allow-apply / --http-port <n>）
modu new <dir> --id <id> --title <标题> [--dry]  # 建项目工程（与 MCP project_create 同一份骨架）
#   仓库内等价：node scripts/modu.mjs mcp | new；也可写 npm run modu -- mcp
#   发布形态（2026-11-12 起纯二进制）：npm run build:npm → npm/<platform>/ 双产物
#   （modu-<platform> + modu-mcp-<platform>）；npm 载体 modu-platform 经 wrapper 分发（§npm 发布章程）
#   安装态（npm i -g modu-platform）：服务端子命令 + modu mcp 可用（MCP 工具面建项目/研发）；
#   hub 静态壳已内嵌二进制（L51，2026-11-14）：安装态 modu hub --project <目录> 零仓库起站
#   （--dist 仍可覆盖）——应用侧隔离全链成立：装 CLI + MCP project_create + modu serve --project /
#   modu hub --project，全程不触 modu 仓库（cli-surface.md §14.1）；
#   dispatcher 独有动词（new/doctor/catalog/prompt/grow/drift/...）与 project_build/project_serve
#   仅仓库态——这是设计好的载体边界（cli-surface.md §14.1），不是缺陷；
#   pack 自任务卡 O 第 1 步起进 server 载体（安装态 `modu pack …` 与仓库态同一实现）；
#   MCP 面另有五个工具：pack_validate（只读）/ pack_apply（受控写，路径限项目内相对）/
#   script_write（项目插件写通道：路径锁死 .modu/scripts/，原子写 + 备份 + 审计；L160）/
#   extension_list（只读）/ extension_write（启用清单开关/移 scope/改组内插件；备份 + 审计；L162）。
#   validate / test / help 例外进 server 载体（L53/L54，2026-11-14）：校验、DSL 测试与用法
#   安装态可用，应用侧研发闭环不回仓库；serve 自 L54 起接受 --project（此前只认 MODU_PROJECT_DIR，
#   给旗标会被静默忽略）

# 研发与诊断（validate/test 安装态可用 L53；doctor 仅仓库态）
modu validate <file|dir|--presets>  # PageSpec 校验（与浏览器同一 validateSpec；--json 单文档顶层 ok）
modu test <projectDir> [--json] [--report]  # DSL 测试工件跑生产执行器（L53 起安装态可用）
modu doctor [--json]                # 环境自检（node 版本/core 产物新鲜度/bundle/脚本齐全；可当 CI 前置）
modu recipe <file> [--out <spec.json>] [--json]  # 页面配方 v1：list-detail → PageSpec（过 validateSpec）
modu pack validate <packDir> [--json]        # 数据包 v1：manifest/贡献文件/目标路径校验（安装态可用；实现唯一来源 packages/core/src/pack/packOps.ts）
modu pack apply <packDir> --project <dir> [--force] [--json]
                                    # 数据包 v1：模板铺底；冲突默认拒绝，--force 先备份；写 packs.lock + 审计

# 运维命令（备份/恢复；二进制态同样可用）
# 命令面唯一入口是 `modu <verb>`，仓库内三种写法等价：
#   modu <verb> ≡ npm run modu -- <verb> ≡ node scripts/modu.mjs <verb>
#   serve/hub/admin/backup/restore/env/cockpit/change/release/validate/test 由 scripts/modu.mjs 转发给
#   modu-server 入口（仓库态 src/cli.ts / 发布态 dist/modu.mjs）；
#   mcp/new/validate/doctor/check/catalog/prompt/test/migrate/grow/drift/compile-workflow
#   与编排四族 apps/docker/platform/skill 在 scripts/modu.mjs 本体内（check 强制 --project）。
#   `check` 两义已于 2026-11-12 消解（cli-surface.md §9 决策 1）：
#   modu validate = PageSpec 校验；modu check --project = 交付态自检（转发 cli.ts runCheck，
#   不带 --project 显式报错）。文档里写 PageSpec 校验一律用 validate。
npm run modu -- backup  --project <项目目录> [--out <路径>] [--dry-run] [--json]
npm run modu -- restore --project <项目目录> --from <备份文件> [--force] [--dry-run] [--json]
npm run migrate:pg-data -- --project <项目目录> [--only schema.table] [--dry-run] [--force] [--json]
                           # 存量 PGlite 数据搬到真 PG（DSN 只从 MODU_PG_DSN 取；缺省遇非空目标即拒绝）

# 驾驶舱数据 sidecar（UI 在 MESA Pro）
npm run modu -- cockpit --api-only --project <项目目录> [--port 5190] [--workbench <hub 地址>]
npm run modu -- change  <list|show|apply|rollback> --project <目录> --id <cs-...> [--target uat|prod]
npm run modu -- release <show|note> --project <目录> [--version <v>] [--note "…"]
npm run modu -- env promote <name> --project <目录> [--id <cs-...>]... [--dry-run]

# 构建
npm run build:workbench      # → modu-workbench/dist
npm run build:server         # → modu-server/dist（bundle+minify 产物，verify:server 守护）
npm run build:native         # → packages/native/<platform>/index.node（cargo/napi-rs：核心层下沉产物，verify:native 守护 parity）
npm run build:binary         # → modu-server/dist/bin/ 双产物：modu-<platform>（serve/hub 子命令）+ modu-mcp-<platform>（MCP stdio 服务）× darwin/linux/windows，verify:binary 守护
npm run build                # 构建 workbench（server 产物按需单独构建）
```

### npm 发布章程（命令面可安装形态的发布纪律，cli-surface.md §4/§5 落地）

包身份是 `npm/` 发布目录：主包 `npm/cli`（`modu-platform`，bin 名 `modu`，几 KB wrapper）+
三平台二进制包 `npm/darwin-arm64` / `npm/linux-x64` / `npm/windows-x64`
（`modu-platform-<platform>`，各含 modu + modu-mcp 双二进制，经主包 `optionalDependencies` 分发）。
裸名 `modu` 已被第三方占坑（0.0.0 死包），`@modu` 这个 npm org 名也不可用（2026-11-14 实测：组织名 not available），
所以包身份改为**非 scoped** 的 `modu-platform`（+ `modu-platform-<platform>`）；bin 名仍是 `modu`。
根 `package.json` **永久 `"private": true`**，不再是发布载体——发布动作发生在 `npm/<dir>/` 目录，逐目录进行。

1. **仓库态永不发布。** 根 package.json 的 private 是防手滑的机械闸门（npm 拒绝发布 private 包），
   不再存在「发布提交改 private: false」的路径。
   agent 在任何会话里都**不得主动执行 `npm publish`**，只在用户明确指示「发布」时按本章程走；
   发布前置的构建与验收由 agent 完成，最后一步 `npm publish --access public` 由用户执行。
2. **发布前置，全绿才允许发（顺序固定）：**
   `npm run build:npm`（workbench 壳产物重建（内嵌用）→ 三平台 bun compile 双产物 → 拷贝进 npm/<dir>/ → 版本与 optionalDependencies 同步）→
   `npm run verify:npm`（四包 pack 零源码断言 → 干净目录安装 → wrapper 冒烟 → hub 内嵌壳起站（仓库路径零出现）→ modu mcp 完整协议面）→
   `npm run verify:all` →
   逐目录 `npm pack --dry-run` 人工过目：主包只有 bin/modu.js + README/LICENSE/package.json，
   平台包只有双二进制 + 三件套——**零源码**（.ts/tsx、packages/、scripts/、docs/ 一概不得出现）。
3. **发布顺序固定：三平台包先、主包后。** 主包 optionalDependencies 引用 registry 上的平台包，
   平台包未发布就发主包 = 安装即 404（optional 语义不炸安装，但平台二进制永远缺席）。
   scoped 包首发必须 `--access public`（npm 对 scoped 包缺省 restricted，漏写即只有自己可见）。
4. **版本纪律：** semver；0.x 阶段 minor 即 breaking；根 package.json 的 `version` 是唯一事实源，
   `build:npm` 同步进四包（平台包与主包必须同版本号，主包引用精确版本无 `^`）。
   命令面动词**只增不改语义**——改动词语义必须先过 cli-surface.md §2.2 命令表评审 + D6 对拍升级。
5. **dist-tag：** 三平台不全（`--allow-partial` 降级产物）发 `next`；`latest` 只给全绿版本。
   安装态能力边界随 `npm/cli/README.md` 声明，不藏在发布说明里。
6. **不发布的东西：** 项目数据（`.modu/`）、凭据、审计目录永不进包；
   平台二进制目录 `npm/*/modu-*` 进 .gitignore（构建产物），只有 package.json/wrapper/README/LICENSE 进版本库。
   `npx modu` 命中第三方占坑包——对外文档一律写 `npx modu-platform`。
7. **版本标签与 GitHub Release（2026-11-20 起）：** 每次发版在**发布提交**（`release: ...`）上打
   annotated tag `v<version>`，tag message = 该版本发布说明（发布提交正文去掉 `Claim:` 行）；
   四包在 registry 可见后推送 tag，并用同一份说明建 GitHub Release：
   `git tag -a v<version> -F <notes> <release-commit>` → `git push origin v<version>` →
   `gh release create v<version> --title v<version> --notes-file <notes> --verify-tag`。
   **禁止 lightweight tag**，tag 必须指向 `main` 上的发布提交。仓库暂无 CHANGELOG，发布说明以
   发布提交正文为唯一来源（不另建第二份真相）。`v0.1.12` 为首个按此惯例的版本；0.1.0–0.1.10
   不追认回填（需要时按 registry 版本逐条补 Release，不在发版流程里顺手做）。
8. **谁执行 publish：** 构建、验收、tag、Release 由 agent 完成；`npm publish` 默认由用户执行——
   用户明确要求代发且本机有可用凭据时，agent 可按第 2–3 条顺序代为执行（凭据不足就停在发布前，
   不猜、不绕过 2FA）。

### 版次构建纪律（2026-11-18，详见 [docs/requirements/editions.md](docs/requirements/editions.md)）

**状态：冻结（2026-11-18），默认永不构建社区版；仅作 licensing 预留。** `verify:edition-build` 已从
verify:all 的 SEQ 转入 EXCLUDED（改 seam/常量/版次机制时手动跑）；未启用期间禁止把 `dist-community` 对外交付。

社区版产物**物理不含企业码实现**（`strings` 断言级，`verify:edition-build` 守护），三层叠加：
构建期裁剪（本节）+ `MODU_FEATURES` 启动期白名单（`verify:edition`）+ `platform/editions.json` 清单（`verify:editions`）。

- **企业码口径**：editions.json enterprise 清单 11 个 feature 的**实现**；认证/权限判定/数据代理/页面运行时
  是社区版也要跑的共享运行时，不在裁剪范围；**权限码字符串不算企业码**（门禁按实现标记断言，不按权限码）。
- **三条拍板（2026-11-18）**：① **system 管理面全切**——社区版用户/角色/字典走 CLI（`modu admin iam set`）+
  手改 `.modu/` 文件；`/api/system/*` 端点、`ensureSkeletonSeeded` 启动铺底、`migrateSystemSchema` 迁移、
  `modu check` 的 system 分节全部经 seam 裁掉；共享物料读字典降级为空选项（store 保留、水合被既有 feature 门管住）。
  ② **IAM CLI 写通道保留**（`iamWrite`/`admin`/`changeApply` iam 分支），`core/iam` 执行面必须留——
  否则社区版只能无校验手改 `iam.json`。③ **CLI 治理面（admin/change/release/env/cockpit）不算企业码**，全保留。
- **机制**：`BUILD_EDITION`（`packages/core/src/surface/index.ts`，字面量三元式 DCE，先例 `BUILD_SURFACE`）+
  `__MODU_BUILD_EDITION__`（esbuild define）+ `enterpriseSurface` seam（真实现/`enterpriseSurface.stub` 两份同签名，
  community 经 esbuild resolve plugin 重定向——**不依赖动态 import 的 DCE**，audit 实证单文件 bundle 会把动态导入内联）+
  `applyEditionFeatureCeiling()`（`modu-server/src/edition.ts`，cli.ts 分发前调用）运行时兜底。
  消费方（main.ts/logicService.ts/check.ts）**无条件调 seam，不散撒 `if (edition)`**。
- **构建**：`MODU_EDITION=community`（缺省 enterprise = 历史产物完全一致）；community 产物落 `dist-community/`
  （workbench/server 同名规则，不 clobber 标准 dist），binary 走 `build.binary.mjs --edition community`；
  `/health.edition` 自报版次。
- **边界**：`modu-mcp` 不裁（mcp-entry 静态 import workspace/scaffold + ai/prompt，与工具面纠缠，follow-up）；
  cockpit 壳显式 enterprise；npm 包分版待商业发布立项。**回滚** = 不设 env 重构建 enterprise，无数据迁移；
  已铺 `modu_sys_*` 表的存量项目在社区版下 feature 被 ceiling 拒（`FEATURE_DISABLED`，数据保留）。

> 每项的具体断言条数以脚本输出为准（脚本会打印「N 项全部通过」），本文不再固定数字，避免文档与门禁漂移。
> `verify:provider` 默认打**本地只读 fixture**（`scripts/fixtures/readonly-postgrest.mjs`，零外网、可重复）；
> 只有显式传绝对地址 `VITE_PG_URL=https://…` 时才打远端真实库（那时 401 说明 token 过期或未配置，不是代码回归）。
> 浏览器层门禁有两条。`verify:system:browser`（跑 workbench 产物，需先 `build:workbench`）：它起一个
> **契约服务端**（真实 `systemApi`/`systemSkeleton`/`systemAudit` handler + 内存 PGlite + 真实 schema）
> 和**真实 hub**，走**单应用**端点路径（不带 `?app=`），专门守「客户端把系统请求发到 `/system/*`」这类接线回归。
> 它不引 MBEL wasm，也不依赖 Fastify/JWT；后者由 `verify:iam-api` / `verify:system-skeleton` / `verify:runtime` 覆盖。
> `verify:datastat:browser`（**跑发布物** `modu-server/dist/modu.mjs` 起 serve + hub，需先 `build:workbench`
> `build:server`）：守指标卡通道边界（项目库出合计 / 外部通道把「不支持服务端聚合」说出口）；
> 自带临时项目与 loopback 假上游，不依赖任何外部服务，但不进 `verify:all`——
> 真实 chromium 与两次构建的成本和不确定性使它属于「按需重跑」。
> 原 `verify:browser` / `verify:iam:browser` 已随 studio 删除退役（见 `platform/retired-gates.json`）。
> **cockpit 的门禁已注册实名**：`npm run verify:changeset`（信封校验 / 状态机 / 两条提案端点 /
> `--target` 解析 / 应用器与回滚（含 beforeHash:null 新建语义）/ 六面快照 / 设计器 page 端点 +
> catalog 契约 / 草稿提案不落盘 / **新建页面（+new）与真实数据预览** / sidecar 边界 /
> `env promote`（含新文件晋升）/ 版本记录。条数以脚本输出为准。
> 它不起 Fastify、不碰 MBEL wasm（sidecar 是原生 `node:http`），所以在 Node 22 上也能跑出结论。
> 新增门禁的纪律不变：先注册脚本、再改本节，顺序不能反（`verify-docs` 的 D2 会扫不存在的门禁名）。
> 框架**不内置任何客户库地址**：数据源属于项目（`.modu/datasources.json`），`.env` 只是构建期缺省值（`/pgrest`）。
> 运行时告警出口只有一个环境变量 `MODU_ALERT_WEBHOOK`：`Scheduler`（`schedule.failure` / `schedule.stopped` / `schedule.catchup`）
> 与 `OutboxWorker`（死信 `outbox.dead_letter`）共用；未配置时不外发（outbox 死信仍打一行醒目日志、调度失败仍记在 `/health`），
> 推送失败不影响调度/投递与死信标记（只记一行 error）。
>
> **多实例运行件（2026-11-01）**：同一项目目录被两个 `serve` 拉起时，调度靠**文件锁**保证单活
> （`MODU_SCHEDULER_LOCK`：缺省 `<项目>/.modu/scheduler.lock`、`off` = 显式声明单实例不加锁、
> 其他值当路径；租约 `MODU_LOCK_TTL_MS`，缺省 30s，心跳 ttl/3，进程崩溃后租约过期即可接管）。
> 只有 leader 才 `scheduler.start()`，其余实例只读调度信息；`/health.observability.schedulerLeader`
> 回答「本实例是否在跑调度」，失锁会立刻停调度。登录限流设 `MODU_RATELIMIT_STORE=file:<共享卷路径>`
> 则跨进程累计（缺省内存、单进程行为不变）。**边界**：文件锁只覆盖单机多进程/共享卷，
> 跨主机仍需外部编排单活或真分布式锁（Redis / PG advisory lock）；`npm run verify:instance-lock` 守这些语义。
>
> **数据目录独占锁（2026-11-04）**：调度的文件锁**拦不住坏库**——两个进程同时**冷启动**同一个
> PGlite `.data` 会把库写坏（两个都起不来，之后单起也 `Aborted()`，只能删掉重建）。所以 `serve`
> 启动时还按**数据目录**取一把独占锁（`dataLock.ts`）：缺省 `<项目>/.modu/.data.lock`，
> `MODU_DATA_LOCK=off` 可关（仅限测试），其他值当路径。第二个实例**拒绝启动**
> （退出码 1，日志给持锁 pid / 锁路径 / 三步走），DSN 模式跳过（真 PG 不碰本地目录，多实例请走 DSN）。
> 陈旧判据是 **pid 探活**而不是 TTL：`kill -9` 后可立即接管，不必白等 30 秒租约。
> 同一条判据也用在 `modu restore` 上：serve 在跑就拒绝恢复（恢复要 `rmSync` 数据目录）。
> 边界：pid 只在同机有意义（锁记录带 `hostname`，跨主机一律拒绝），且 pid 被复用时倾向误拒而非误放。

>
> **凭据后端（2026-11-01，S.secrets P2）**：`MODU_SECRET_BACKEND` 选择「引用名 → 值」的后端——
> 缺省 `env`（现有行为零变化）；`file` 走 `<REF>_FILE` 约定 / `MODU_SECRET_FILE_DIR`；
> `http:<baseUrl>` 走 Vault/KMS 兼容端点（`GET <baseUrl>/v1/secret?name=<ref>`，
> `authorization: Bearer <MODU_SECRET_HTTP_TOKEN>`；token **只从 env 读、不进配置/日志**）。
> 缓存 `MODU_SECRET_CACHE_TTL_MS`（缺省 60s，0=不缓存；**失败不缓存**）、超时 `MODU_SECRET_HTTP_TIMEOUT_MS`。
> 错误信息只含 ref 名与错误码，**凭据值/后端地址绝不出现**；轮换仍归外部系统。
> **覆盖范围**：逻辑集成的 `tokenRef`、数据源代理的 `tokenRef`（`dataProxy.forward`）、应用间通讯的**出站** `outbound.tokenRef`
> 三条链路统一走同一套凭据后端（同一 env/file/http 语义与缓存纪律）；**入站** `inbound.tokenRef` 仍从 env 解析
> （它在 HTTP 请求的同步匹配路径上，异步后端不适用——跨主机入站仍建议用 env/文件注入）。
>
> **日志外部 sink（2026-11-01，O.logs P2）**：`MODU_LOG_SINK=http:<url>` 时每条日志
> `POST` 整行 JSON 给采集器（`file:<path>` 则追加写；两者都给 http 优先）；本地 stdout/文件输出不变。
> 有界队列 `MODU_LOG_SINK_QUEUE`（缺省 1000，满丢**最旧**并计数）、发送失败不重试、
> **绝不阻塞/抛错到业务**；`MODU_LOG_SINK_FLUSH_MS`（缺省 2s）管关服前 `flushLogSink()` 的上限；
> 单次 POST 超时 `MODU_LOG_SINK_HTTP_TIMEOUT_MS`（缺省 5s）。sink 收到的是**已脱敏**记录；
> 归档/检索仍归采集器。`npm run verify:logs` 的 L11 守这些语义。

三条不可妥协的断言（它们就是本文件的自动化形态）：

1. `写操作未产生任何网络请求`（provider 层拦截在 fetch 之前）
2. `浏览器未发出任何写请求`（整场会话网络方法统计只有 GET）
3. `无控制台错误`

> 服务端落地后，第 1、2 条升级为：`未经服务端网关的写请求为零`、
> `所有写入均有审计记录`。

三端拆分后新增的断言（✅ = 已被脚本覆盖，📋 = 目标，尚未写进脚本）：

| # | 断言 | 状态 |
|---|---|---|
| 4 | `workbench 的 bundle 不含 cockpit 页面代码` | ✅ `verify:surfaces`（双壳产物互不包含） |
| 5 | `cockpit sidecar 只绑 127.0.0.1，跨源 Origin 被拒，且不提供账号/登录端点` | ✅ `verify:changeset`（sidecar 段） |
| 6 | `在 cockpit 评审并应用后，workbench 立即可见该菜单` | 🟡 `verify:iam` 契约层只测「spec 页面授权 → 进 workbench 菜单」（`buildMenuItems` + `can()`），**cockpit 评审环节不在这条断言里**；全链 + 浏览器层 📋 |
| 7 | `删除最后一个超管被拒绝（LAST_SUPER_ADMIN）` | ✅ `verify:iam` |
| 8 | `超管不能修改自己的角色` | ✅ `verify:iam`（SELF_DEMOTION） |
| 9 | `未授予 modu.schema.read 的用户在 workbench 看不到结构浏览入口` | 📋 **前提未成立**：`modu.schema.read` 只在 `iam/seed.ts:203` 定义，全仓零消费；结构浏览面（`#/explorer`）随 studio 删除已不存在（`routeGuards.tsx`/`menu.ts` 里只剩死映射，`pages/business/org/OrgHeader.tsx` 还挂着死链）。`verify:iam` 标号「断言 9」的那条实测的是**通用** spec 页面按 `can()` 过滤出菜单，与本条口径不同 |
| 10 | `有 modu.schema.read 但资源范围外的表不出现在只读结构浏览中` | 📋 同上。`verify:iam` 标号「断言 10」的那条测的是应用清单 `resources.include/exclude` 正则白名单（`apps/store.ts` 的 `isResourceInScope`），**不是**「已授予的资源权限码 ∩ 结构浏览列表」——后者要先有结构浏览面才能测 |
| 11 | `auth: none 档下匿名访问者 can() 全放行、scopeFilterOf 全量，且 cockpit 端档位不生效` | ✅ `verify:iam`（G 节） |
| 12 | `auth: none 的项目 features 含 system（或 password 含 org）被 validateManifest 拒绝` | ✅ `verify:workspace` |
| 13 | `auth: none 档下匿名可见业务菜单、不可见系统菜单` | ✅ `verify:shell` |

**补 📋 项时**：断言先写、再改实现；不要把「目标」当「已生效」引用。

---

## 八、给 AI agent 的额外约束

- **【窄例外 1】获取认证 token**：允许向数据源配置里**显式声明的授权端点**发起 `POST`（或 `GET`），
  仅用于换取/刷新访问凭据。约束：① 默认必须同源（跨域需显式 `allowCrossOriginAuth`）；
  ② 请求体/请求头不得携带任何业务数据；③ appid/secret **不得进前端**，由同源后端代理持有；
  ④ 除此之外，所有业务数据请求仍然只发 `GET`。
  实现：`packages/core/src/datasources/tokens.ts`（缓存 + 过期前刷新 + 并发去重）。
- **【窄例外 2】AI 生成页面的出网请求**：允许向项目配置里用户**显式配置**的 LLM 端点发起
  `POST /chat/completions`（OpenAI 兼容，无内置端点、无默认供应商）。约束：
  ① 请求内容只有对话文本与用户勾选资源的 **schema 元数据**，不发送任何业务行数据、不发送其他凭据；
  ② 凭据只存引用名（`apiKeyRef`），值由 `window.__MODU_ENV__` / 构建期 env 解析，不落库、不进前端产物；
  ③ 目标不是数据源，铁律 2 的只读拦截体系不受影响；AI 产出的 spec 动作若含 `resource.create/update/delete`，与手工编排一样受运行时写门禁约束（白名单 = mock + pglite + proxy，见铁律 2 v2.11 修订）；
  ④ 产出物只能是 PageSpec v2，走「校验 → diff → 应用」闸门，**不允许自动应用**；
  ⑤ 服务端落地后此通道收敛为经 modu-server 代理（密钥后移），届时先改本文档再改代码。
  实现：`packages/core/src/ai/**`，需求见 `docs/requirements/ai-authoring.md`。
- **【窄例外 3】MCP 管理面（v2，2026-10-31）**：本机 MCP 服务（只绑 `127.0.0.1`，HTTP sidecar
  默认端口 3218，`scripts/modu-mcp.mjs`）是外部 agent 的**无头配置入口**：stdio 工具 +
  只读 HTTP sidecar（`GET /healthz`、`/specs`、`/proposals`；Origin 校验、绝不回 `*`）。
  cockpit 的「变更评审」页（规划中）只向它发只读 GET，不携带任何凭据与业务数据。
  **写通道分级（v2 核心修订；v1 为零写通道，只能 submit 提案）**：
  ① **工程类直写**：`project_create`（拒绝非空目录、拒绝 modu 平台仓库内部路径，创建后即绑定为
     项目目录）、`datasource_upsert`（服务层校验：kind 白名单、凭据只收引用名、readOnly 只能收紧、
     内置默认源不可改）、`datasource_test`（只发 GET）、`menu_replace`（结构校验）、
     `submit_requirement`（需求提案：只写 `<项目>/.modu/proposals/requirements/` + 审计，
     不改任何页面/配置，见铁律 10）、
     `project_serve`/`project_stop`（hub 启停：固定命令白名单 + 探测端口、单实例幂等、
     **随 MCP 进程退出而终止**——不常驻、不开机自启，执行者从人换成 agent，窄例外 4 纪律不变）——
     只写**绑定项目目录**下的 `.modu/`，写目标不接受路径参数（唯一收路径的写工具是 `project_create`，
     见下）；每次调用（**含被拒**）落审计
     `<项目>/.modu/audit/mcp.jsonl`（不含凭据值，只记工具/参数摘要/结果）。
  ② **spec 显式应用**：默认维持提案制 —— `submit_spec` → 人在 cockpit「变更评审」过目 diff 后
     手动应用（铁律 4 不变；cockpit 未建前用 `modu check --json` 的 diff 输出人工过目）；
     `spec_apply` 仅当服务以 `--allow-apply` **显式启动**时可用，
     且走与 headless 通道完全相同的门禁（`validateSpec` + 测试工件完整性 + 同一文件布局，
     `packages/core/src/spec/apply.ts`）；**回滚 = 不加该开关**。
     `submit_spec` / `spec_apply` 的 spec 既可内联传入，也可用 `specPath` 指定**绑定项目内的
     相对 `.json` 文件**（大快照免内联搬运；防穿越校验：相对路径、白名单字符、不含 `..`、
     解析后必须落在项目目录内）。`specPath` 是**读入参**——不改变任何写目标（落点仍是
     `.modu/specs/<id>.json` 或提案目录），也不放松门禁：读入后走完全相同的校验闸门。
  ③ **只读**：`iam.json` / `ai.json` 无 MCP 写工具。`iam.json` 允许人工手改
     （字段说明见 docs/requirements/iam.md §6；加载时 sanitize 防御性剥离凭据字段并告警）。
  ④ **禁止**：任何数据源写入（运行时写动作仍限 `WRITABLE_DATA_SOURCE_KINDS = {mock, pglite, proxy}`，
     铁律 2 v2.5 不变——pglite 是项目自有库，不是接入数据源）、任何凭据明文进配置、写绑定项目目录之外的任何路径。
  ⑤ **提案写端点（规划中，2026-11-02，见 [studio-cockpit.md](docs/requirements/studio-cockpit.md) §6）**：
     sidecar 默认只读，唯一例外是 `POST /changes`（提交变更集草稿）与 `POST /changes/:id/decision`
     （记录批准/退回）；**只写 `.modu/proposals/changes/` 与审计**，不写任何配置、不调用应用器、不执行 shell，
     Origin 校验 + 请求体上限 + kind 白名单，其余写端点一律不新增。cockpit 落地前不实现，实现时先改本节再改代码。
  与窄例外 4（hub）的差异：MCP 进程由 agent 自己启动、权限与 agent 相同，故约束的意义在
  **校验、审计与分级**，不在进程隔离；`project_create` 因此接受显式路径（这是唯一收路径的工具）。
  提案目录随项目走：`<项目>/.modu/proposals/`（未绑定项目时退回仓库根 `.modu/proposals/`）。
  实现：`scripts/modu-mcp.mjs` + `scripts/workspace-node-port.mjs` +
  `packages/core/src/spec/apply.ts` / `datasources/operations.ts` / `lowcode/menuSchema.ts`。
- **【窄例外 4】本地运行 hub（项目启停）**：允许一个只绑 `127.0.0.1` 的本地 Node 服务
  （`modu-server/src/hub.ts`，经 `modu-server/src/cli.ts` 的 `hub` 子命令启动；原 `scripts/modu-hub.mjs`
  已于 2026-10-31 并入产物）为 cockpit（以及本地开发调试）提供**项目运行**能力：静态 serve workbench 产物、
  以只读 GET 提供项目配置（`/__modu/config`）、并在白名单内启停。
  约束（违反任一条即视为越界）：
  ① **只绑 127.0.0.1**，不绑 `0.0.0.0`、不对公网暴露、不注册开机自启。
     **唯一例外：容器形态**（`MODU_BIND_HOST=0.0.0.0`；缺省仍是 `127.0.0.1`）——容器里的回环是
     容器自己的命名空间，宿主连不上，所以监听地址必须在容器内放开；安全边界改由**宿主侧端口发布**
     承担：compose / `docker run` 一律 `127.0.0.1:<宿主端口>:<容器端口>`，公网仍打不进来。
     裸机设 `MODU_BIND_HOST=0.0.0.0` 仍是越界（服务端启动日志会告警）。见 docs/deploy.md §10；
  ② **根目录白名单**：只读/只写**启动参数或本地配置显式指定的项目目录**，
     **绝不接受请求里传路径**（杜绝路径穿越）；MCP 侧同款约束见窄例外 3 的 `MODU_PROJECT_DIR`；
  ③ **写端点必须鉴权**：`POST /__modu/publish` 等写操作要求 `Origin` 为 cockpit 源
     （cockpit 未建前为启动参数显式声明的允许来源）**且** 携带一次性 token
     （hub 启动时打印，用户显式粘贴）——防 CSRF（本地服务最易忽视的洞）；
     读端点同样校验 `Origin`，避免任意网页借浏览器读走项目配置；
  ④ **命令白名单**：仅 `serve` / `build` / `check` 三类，参数只接受项目 id 与固定开关，
     **不允许任意 shell、不允许传入自定义命令**；
  ⑤ **默认只读**：GET `/__modu/config`、静态文件；写端点默认关闭（P3 只做 serve，不开放 publish）；
     ⑤b **jsondir 数据端点**：`GET /__modu/data/<相对路径>` 仅供 `kind: "jsondir"` 数据源取数——
     只允许读**数据源描述符 `files` 字段显式声明的文件清单**（启动时从 `datasources.json` 收集），
     不接受任意路径（防穿越 + 防任意文件读，与 scripts 端点同一纪律）；Origin 校验同 ③；
  ⑥ 日志脱敏：不回显凭据引用名的解析值，只记方法/路径/状态码；
  ⑦ 与数据源无关：hub 只读项目文件与 workbench 静态产物，**不经手任何数据源凭据**
     （jsondir 文件本身是**项目数据文件**，不是凭据；该端点只读、仅白名单文件）。
  实现：`modu-server/src/cli.ts`（`hub` 子命令）+ `packages/core/src/config/hubSource.ts`（workbench 侧只读远程配置源）。
- **【窄例外 5】Studio 驾驶舱（历史；UI 已迁 MESA Pro）**：base 不再有 `modu-cockpit` 前端壳；以下约束保留为 Pro cockpit 的设计依据。
  （与 workbench 同源构建、独立产物），为实施人员提供总览、变更评审、权限矩阵只读视图与发布检查。
  约束（违反任一条即越界）：
  ① **不直接写配置**：页面上的编辑只产出**变更集草稿**（ChangeSet v1），落 `.modu/proposals/changes/`，
     由 `modu admin iam set` / MCP 工具 / 应用器落地；cockpit 不新增第二条配置写路径；
  ② **只读数据面**：读项目文件与 MCP 只读 sidecar；不直连接入数据源、不经手任何凭据值；
  ③ **矩阵是视图**：权限矩阵只是 `rolePermissions` 的展示层（见 2.3 v2.6），不引入第二套授权存储；
  ④ **准入同源**：`super_admin` 或 `modu.studio.access`（权限码名沿用，不改名不迁移）；
  ⑤ **独立构建**：workbench 产物不得包含驾驶舱代码（`verify:surfaces` 同款断言），未启动时不产生任何端点。
  形态、变更集与分期见 [docs/requirements/studio-cockpit.md](docs/requirements/studio-cockpit.md)。
- **凭据只存引用名**（如 `MODU_PG_TOKEN`）：值由运行时 `window.__MODU_ENV__` 或构建期 env 提供。
  **不得**把 token/secret 明文写进配置、本地数据库或前端产物；**不得**在前端申请 token（appid/secret 只能存在于服务端）。
- **数据源配置也是 modu 配置**（铁律 1）：只存自有存储；凭据只存引用（`authRef`），禁止明文。
  新增/修改数据源**不得**放宽只读（只读由 provider / fetch / introspection 三层拦截；配置里的 readOnly 只能收紧）。
- `vite-plugins/demoRestApi.ts` 是**仅 dev/preview** 的示例接口，只允许 GET（写方法必须 405）；同样受只读约束。
- `scripts/fixtures/readonly-postgrest.mjs` 是**只读 PostgREST 子集 fixture**（仅 GET/HEAD，非 GET 一律 405）：
  供 `verify:provider` 默认拉起（零外网、可重复），并在未配 `VITE_PG_PROXY_TARGET` 时由
  `vite-plugins/postgrestFixture.ts` 挂到 dev/preview 的 `/pgrest`。**框架不内置任何客户库地址**：
  真实数据源属于项目（`.modu/datasources.json`），`.env` 只是构建期缺省值。
- **不确定某操作是否算"写"时，默认算写，先问。** 宁可少做，不可越界。
- **需求变更先改文档**（本文件 / `docs/requirements/`），再改代码。
- **平台侧改动必须可追溯**（铁律 10 的配套纪律）：改 `modu-server` / `packages/core` / `scripts` 的
  变更要能指回**提案 id**（`req-…`）、平台自提需求，或 `platform/tasks/` 的 N 卡——
  登记处是 **`platform/claims.json` 台账**（id → 状态 / 证据锚点 / 验收门禁），
  提交信息里**单独一行**写 `Claim: <id>`（多条用逗号分隔；散文里提一句提案名不算引用）。
  由 `npm run verify:trace` 守：
  台账形状、锚点可达、起点之后的平台改动逐条有引用、已交付主张 ↔ 应用侧提案状态一致。
  **交付后回填提案 `status`** 是平台侧的活，不是应用侧的——漏回填会被 T6 判红（「未批先行」）。
  应用侧未经提案直改平台 → 提案冻结 + 改动回滚，不走「事后补正」通道。
- **新增页面必须声明归属端**：`cockpit`（总览/评审）/ `workbench`（业务）/ `both`。
  未声明视为不确定，先问。**禁止把配置类页面放进 workbench**（见 2.3 硬规则 1、2）。
- **禁止 workbench 直连配置类 API**：数据源、元数据、权限授予、组织层级修改只能经 cockpit 的只读视图看、
  经 headless 写通道改；workbench 不持有这类写能力。

---

## 九、配置存储约定（当前已落地）

| 键 | 内容 | 位置 |
|---|---|---|
| `oct-modu:<appId>:resources:v1` | 低码资源/页面配置 | `packages/core/src/lowcode/resourceStore.ts` |
| `oct-modu:<appId>:menus:v1` | 菜单结构 | `packages/core/src/lowcode/menuStore.ts` |
| `oct-modu:<appId>:rbac:v1` | casbin 策略与当前身份 | `packages/core/src/permission/store.ts` |
| `oct-modu:<appId>:iam:v1` | IAM 授权数据（用户/角色/组织/权限策略/会话）。项目模式下授权数据落到 `.modu/iam.json`（**不含口令与 session**，见 studio-scope §1b） | `packages/core/src/iam/store.ts` |
| `oct-modu:<appId>:iam-credentials:v1` | 项目模式下各用户的口令摘要（userId → hash）。只在浏览器本地库，**绝不进项目目录/项目文件** | `packages/core/src/iam/projectFile.ts`（拆分逻辑） |
| `oct-modu:<appId>:iam-session:v1` | 项目模式下的当前会话（运行态，留本地；刷新保持登录） | `packages/core/src/iam/projectFile.ts`（拆分逻辑） |
| `oct-modu:<appId>:schemas:v1` | 额外加载的 schema | `packages/core/src/catalog/catalogStore.ts` |
| `oct-modu:<appId>:pages:v1` | PageSpec v2 页面 | `packages/core/src/spec/store.ts` |
| `oct-modu:<appId>:datasources:v1` | 数据源定义 | `packages/core/src/datasources/store.ts` |
| `oct-modu:<appId>:ai:v1` | AI 供应商配置与对话会话（密钥只存引用名） | `packages/core/src/ai/store.ts` |
| `oct-modu:<appId>:system:v1` | 系统管理骨架声明（页面/图标/排序/权限码/内置字典/初始角色；**不含口令**）。项目模式下落到 `.modu/system.json` | `packages/core/src/system/spec.ts` |
| PGlite 库 `modu-system-<appId>` | 系统管理骨架的**运行时数据**（用户/角色/菜单/字典/审计）。与配置库分开，含口令摘要，**绝不进项目目录** | `packages/core/src/system/database.ts` |
| `oct-modu:app` / `oct-modu:embed` | 当前应用 / 嵌入标记（session） | `packages/core/src/apps/store.ts`、`packages/core/src/micro/embed.ts` |
| `oct-modu:<appId>:theme:v1` | 外观主题（ThemeSpec v1：preset · 语义/表面色 · 圆角 · 密度 · 品牌位 logo/品牌名）。项目模式下映射到 `.modu/theme.json`（随项目走、发布内联）；运行时注入 `__MODU_ENV__.__MODU_THEME__` 优先级最高 | `packages/core/src/theme/store.ts` |
| `oct-modu:workspace-projects:v1` | 项目清单（id/title/rootName/时间戳，平台级、不按 appId 命名空间） | `packages/core/src/workspace/projects.ts` |
| `oct-modu:workspace-current:v1` | 当前打开的项目 id（平台级） | `packages/core/src/workspace/projects.ts` |
| `oct-modu:workspace-handle:<projectId>:v1` | 单个项目的目录句柄（FSA handle，非 JSON；按项目分存，坏句柄不毁清单） | `packages/core/src/workspace/fsa.ts` |

新增配置必须沿用：**`oct-modu:` 前缀 + 版本后缀 + 按应用命名空间化**。

**例外（已登记）**：项目清单/当前项目/项目句柄是**平台级**状态——它们必须先于「当前应用」存在
（要先知道有哪些项目，才知道 appId 是哪个），与 `oct-modu:app` 同一先例，故不带 `<appId>` 段。

### 本地数据库实现要点

| 组件 | 位置 | 职责 |
|---|---|---|
| 本地库封装 | `packages/core/src/config/localDb.ts` | 库 `modu` / 仓 `kv`；Promise 化；不可用时返回 null 由上层降级 |
| 配置源 | `packages/core/src/config/configSource.ts` | 内存缓存同步读 + 异步落库；`IndexedDB → localStorage → 内存` 降级链 |
| 键约定 | `packages/core/src/config/keys.ts` | `oct-modu:<appId>:<name>:v1` |
| 启动引导 | `packages/core/src/config/bootstrap.ts` | `initConfig()` → 水合 store → 再渲染 React |

**为什么是"内存 + 异步落库"**：`useSyncExternalStore` 要求 `getSnapshot()` 同步返回，
而 IndexedDB 是异步 API。因此启动时一次性读入内存；写操作同步更新内存 + 异步落库。

### 已知边界

- 配置仍局限于**单个浏览器 profile**：跨设备/团队共享需新增 `ConfigSource` 实现
  （服务端，或本地文件 + git）。**无论哪种实现，都同样不得进入数据源。**
- 隐私模式/旧浏览器会降级（IndexedDB 不可用 → localStorage → 内存），行为一致但不保证持久化。
- session 级状态（`oct-modu:app`、`oct-modu:embed`）按设计保留在 sessionStorage。

---

## 十、文档地图

| 文档 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | **文档体系总入口**：全量分类目录、任务索引（「我要……」）、铁律映射、状态标注、已知滞后清单与维护约定 |
| [AGENTS.md](AGENTS.md) | **本文件**：纲领（十条铁律 + 三层三端 + 边界 + 验证） |
| [README.md](README.md) | 项目介绍、快速开始、功能与实现说明 |
| [docs/archive/README.md](docs/archive/README.md) | **归档索引**：已明确过时的历史快照、原位置、过时原因与现行替代 |
| [docs/archive/architecture-review.md](docs/archive/architecture-review.md) | 综合审查报告（2026-10-28 历史快照，仅作考古） |
| [docs/architecture.md](docs/architecture.md) | 既有架构方案（运行时 / 多种入口 / 生长模型） |
| [docs/handbook.md](docs/handbook.md) | 可玩手册（编排、物料、调试） |
| [docs/dsl-guide.md](docs/dsl-guide.md) | 项目与 DSL 完整指南：五份 spec 总览、PageSpec / 业务逻辑 DSL 逐项参考、端到端业务场景 |
| [docs/requirements/auth-tiers.md](docs/requirements/auth-tiers.md) | 权限档位：项目 `auth: none/password/org` 声明（v2.5 口径，见 2.3） |
| [docs/requirements/materials.md](docs/requirements/materials.md) | 物料库：企业级物料包与个性化路线（物料 = 契约 + 实现，spec 词表不透传库配置） |
| [docs/requirements/studio-scope.md](docs/requirements/studio-scope.md) | studio 产品形态 v2（项目模型）：五核心、项目=目录=ConfigSource、发布与运行、Electron 取舍、DSL 渲染路线、编排覆盖度、MVP 演示闭环（📦 部分实现已随 headless 退役；项目模型仍现行） |
| [docs/requirements/studio-cockpit.md](docs/requirements/studio-cockpit.md) | **Studio 驾驶舱与变更治理（C 路径，📋 规划中）**：为何不复活旧 studio、cockpit 形态与页面、IAM 唯一授权源与三类权限对象、ChangeSet v1、提案端点、P0–P3 分期 |
| [docs/deploy.md](docs/deploy.md) | **部署指南**（操作手册）：交付物矩阵、构建矩阵、安装步骤、运行形态、license 流程、升级、已知边界、故障排查 |
| [docs/requirements/deployment.md](docs/requirements/deployment.md) | 部署形态与产物保护：分层（基线 bundle/minify vs 核心下沉 Rust）、server 产物构建与 `verify:server`/`verify:native`、单文件二进制路线 |
| [docs/requirements/app-integration-boundary.md](docs/requirements/app-integration-boundary.md) | **应用侧交互边界（铁律 10）**：二进制命令 + MCP 唯二通道、需求提案流程、明确禁止 |
| [docs/requirements/](docs/requirements/README.md) | 需求细节：IAM · 系统管理骨架 · 数据源 · 业务逻辑 · 企业级加固 · server 运行时 · DSL 测试与形式化 · 集成 · 嵌入 · 参考项目 · 后端与权限 · 端归属 · 页面结构 · 页面编排（v2；v1 已归档） · AI 生成 · studio 范围 · 部署 |

---

## 十一、为什么（便于未来的人不要"优化"掉它）

- **数据源多为客户生产库或第三方系统**：一次误写可能造成生产事故、审计问题与不可逆的数据污染。
- **配置属于 modu 自己的领域**：一旦混进数据源，就会同时污染权限模型、迁移路径与多租户隔离。
- **骨架必须自有**：用户/组织/权限若寄生在业务库里，接入新客户就得改业务库，平台失去可复制性。
- **业务逻辑必须可覆盖**：同类业务在不同项目规则不同，写死页面就等于每接一个项目复制一套代码。

**因此这些是纲领，不是可配置项。**
