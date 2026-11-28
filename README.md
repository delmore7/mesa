# MESA · 低代码业务平台（server + workbench 两壳）

**MESA 是低代码业务平台：自有骨架 + 数据源驱动生成 + 外部集成。**（代码命名空间在 0.x 仍为 `modu`；1.0 再改。）
运行时结构：`modu-server`（认证/权限/数据源代理/配置/生成/审计/集成）、
`modu-workbench`（业务台：业务页面/工作台/嵌入）。
配置台 `modu-studio` **已随 headless 收敛删除（2026-11-01）**：页面编排/数据源/菜单等配置改走
MCP 服务（**MESA Pro / `mesa-pro`**；基础版 `modu mcp` 只做启动器）与项目文件，见 [docs/requirements/headless-studio.md](docs/requirements/headless-studio.md)。

基于 **`@refinedev/core` + `@refinedev/supabase`（supabase-js → postgrest-js）+ 自研 OpenAPI introspection**，
读取 PostgREST 的 OpenAPI 元数据（表 / 列 / 主键 / 外键 / 枚举 / 注释），
即可对数据库表**一键生成**列表 / 详情 / 表单页面，并在此之上快速搭出业务成品页
（示例：`ia_csc.region_org` 组织架构管理）。

> **默认强制只读**：data provider、supabase 的 fetch 层、UI 三层拦截写操作，绝不修改任何接入数据源。
> 数据源地址**由项目自己决定**（studio「数据源」页 → `项目/.modu/datasources.json`），
> 框架不内置任何客户库地址；开发时 `/pgrest` 默认指向一个**本地只读 fixture**。

> **铁律（违反即否决，改动前必读 [AGENTS.md](AGENTS.md)）**
> ① modu 的**所有配置只存 modu 自有的本地存储**（已落地：本地数据库 **IndexedDB**，库 `modu`；localStorage 仅作降级），
> **绝不写入任何数据源**；数据源里的 `public.app_menu` / `app_role` / `casbin_rule` 是数据源自己的业务表，不是 modu 配置表。
> ② **接入数据源默认只读**（当前示例数据源全只读），写入只能走受控通道：服务端代理 + 白名单 + 审计；
> 副作用操作（推进序列、写日志表等"看起来无害"的写）同样算写。
> ③ `VITE_PG_ALLOW_WRITE=false` 不得私放；要改必须先改 `AGENTS.md` 再改开关。

---

## 文档地图

modu 的定位是**低代码业务平台**，按三层组织：L1 平台骨架（用户/角色/组织/数据权限/存储）、
L2 数据源驱动生成、L3 外部集成（BI/工作流）。

> **文档体系总入口：[docs/README.md](docs/README.md)** —— 全部文档的分类目录、任务导向索引（「我要……」）、
> 铁律映射、状态标注与已知滞后清单。下表只是最常用的一部分。

| 文档 | 内容 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | **纲领**：十条铁律（含应用侧交互边界）、架构边界、强制验证（改代码前必读） |
| [docs/requirements/README.md](docs/requirements/README.md) | **需求细节索引**（可独立演进；35 份，见索引） |
| ↳ [iam.md](docs/requirements/iam.md) | 用户体系 · 角色权限 · 组织架构 · 数据权限（五档挂角色×权限码） · 服务端 JWT/casbin |
| ↳ [auth-tiers.md](docs/requirements/auth-tiers.md) | **权限档位**：项目 `auth: none/password/org` 三档声明 |
| ↳ [datasources.md](docs/requirements/datasources.md) | 数据源种类（PostgREST/REST/…）· schema 自动与人工定义（overlay 仍为规划） |
| ↳ [business-logic.md](docs/requirements/business-logic.md) | **v2**：业务逻辑分档 · MBEL 表达式内核 · 状态机/命令 · 四层覆盖 + 四算子 · 端归属 |
| ↳ [batch-steps.md](docs/requirements/batch-steps.md) | **命令批量求值**：读表 → 逐行规则求值 → 写结果（`prev` 上一数据日 · `@latest`/`reset`/shape） |
| ↳ [logic-write-and-check.md](docs/requirements/logic-write-and-check.md) | **逻辑写入与交付态自检**：MCP `logic_apply` · `modu check` |
| ↳ [enterprise-hardening.md](docs/requirements/enterprise-hardening.md) | 企业级硬化：授权器/数据范围 · 乐观锁 CAS · 时区 · 迁移 · outbox |
| ↳ [server-runtime.md](docs/requirements/server-runtime.md) | server 运行时：认证/JWT · casbin 数据代理 · 调度 · 导入 · outbox worker · 审计 |
| ↳ [integration.md](docs/requirements/integration.md) | BI/工作流集成 · SSO · 界面/数据/事件三种集成方式 |
| ↳ [embedding.md](docs/requirements/embedding.md) | postMessage 详解（面向非前端读者）· 微前端选型 |
| ↳ [headless-studio.md](docs/requirements/headless-studio.md) | **studio 收敛（headless）减法路线**：studio 已删除，编排走 MCP |
| ↳ [platform-capability-matrix.md](docs/requirements/platform-capability-matrix.md) | **平台能力矩阵与自省**（条数以 `platform/capabilities.json` 为准 · `verify:positioning`/`verify:docs` 双门禁） |
| ↳ [reference-simple-admin.md](docs/requirements/reference-simple-admin.md) | 参考项目 simple-admin-core：骨架表清单与可借鉴点（📦 参考） |
| ↳ [backend-reuse-and-permission.md](docs/requirements/backend-reuse-and-permission.md) | **后端复用评估 + 权限路线定论**（casbin + data_scope，放弃 RLS 主力） |
| [docs/architecture.md](docs/architecture.md) | 既有架构方案：一个运行时三种入口、生长模型、分阶段路线 |
| [docs/handbook.md](docs/handbook.md) | 编排手册：搭页面（1–7 章） · 扩展平台/AI（8–11 章） |
| [docs/dsl-guide.md](docs/dsl-guide.md) | 项目与 DSL 完整指南（五份 spec · PageSpec / 业务逻辑 DSL 逐项参考） |
| [docs/deploy.md](docs/deploy.md) | **部署操作手册**：交付物 · 构建矩阵 · 安装 · 运行形态 · license · 升级与排障 |
| [docs/archive/](docs/archive/README.md) | 📦 **归档文档**：已明确过时的历史快照（架构审查 / 旧嵌入 / 调研对标 / 设计会话），索引含原位置与现行替代 |

> **只读说明**：平台自身默认只读；接入数据源（客户生产库）只读是**为避免影响在线生产数据**，
> 不代表平台定位。平台目标是「自有骨架可读写 + 接入数据源受控写入」，见 AGENTS.md 铁律 2。
> 文档里出现的 `zh-sw.citicenvirotech.com` 一律是**历史示例地址**，不是框架默认值。

---

## 快速开始

```bash
npm install

npm run dev:workbench    # 业务台开发服务器 http://127.0.0.1:5189
npm run build            # 业务台生产构建（modu-workbench/dist）
npm run build:workbench  # 只构建业务台
npm run build:server     # 构建 server
# 原配置台（studio）的 dev:studio / build:studio 已随 studio 删除（2026-11-01）

npm run dev:server       # server 开发模式（认证/权限/数据代理/调度）
npm run demo:hub         # 本地 hub（项目目录 → workbench 只读配置注入）

./start.sh               # 一键（非容器）：默认示例 shop，workbench 缺产物先构一次，再起 hub+serve
./start.sh leave         # 指定示例 / --app <id>（读 .modu/apps.json）/ 项目目录；down|status|logs|doctor
npm run docker -- build --project examples/shop  # 容器发布：应用镜像（hub+serve 合一的基础镜像自动先出）
npm run docker -- up --project examples/shop     # 生成 compose 并起容器（hub :3300 / serve :5190）
docker compose -f examples/docker-compose.yml --profile shop up -d   # 示例（hub 3310 / serve 5210）

npm run modu:validate    # 校验内置页面 spec（与浏览器同一个 validateSpec）
npm run modu:catalog     # 列出物料契约（props / 事件 / 插槽）
npm run modu:prompt      # 输出给 LLM 的物料目录提示词

npm run verify:iam       # IAM 契约：用户/角色/组织/权限/数据范围/超管保护
npm run verify:surfaces  # 单壳产物裁剪：workbench 不含管理/编排入口
npm run verify:provider  # Data Provider 契约测试（默认打本地只读 fixture，零外网）
npm run verify:docs      # 文档-代码一致性：矩阵↔JSON / 退役门禁 / 链接 / 索引
npm run verify:all       # 全量契约门禁（收集式：一次跑完、末尾汇总失败清单）
npm run check:boundaries # 架构边界（0 违规）
npm run typecheck        # 三端 tsc --noEmit
```

> 各项断言条数以脚本输出为准（脚本会打印「N 项全部通过」），不在文档里写死数字。
> 完整的强制验证清单见 [AGENTS.md 第七节](AGENTS.md)。

> 依赖安装：本机 `~/.npm` 属主异常，仓库内用 `npm_config_cache=./.npm-cache` 安装。
> Playwright 复用本机 `~/Library/Caches/ms-playwright` 里已有的 chromium（无需下载）。

### 环境变量（`.env`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | 空 → 同源 `window.location.origin` | supabase-js 的 baseUrl；它会在后面拼 `/rest/v1` |
| `VITE_SUPABASE_KEY` | `postgrest-anon-placeholder` | 占位 key（纯 PostgREST 无意义，非空即可） |
| `VITE_PG_URL` | `/pgrest`（同源相对路径） | PostgREST 地址；默认即本地 `/pgrest`（dev/preview 挂只读 fixture）。**接真实库请在项目「数据源」页配 `baseUrl`，不要写进框架 `.env`** |
| `VITE_PG_PROXY_TARGET` | 空（不反代） | 可选：反代上游（填了才注册 `/pgrest` 与 `/rest/v1` 代理；框架不内置客户地址） |
| `VITE_PG_PROXY_PATH` | `/pgrest` | PostgREST 在上游的挂载路径 |
| `VITE_PG_SCHEMAS` | `public,ia_csc` | 启动时 introspection 的 schema |
| `VITE_PG_DEFAULT_SCHEMA` | `public` | 默认 schema |
| `VITE_PG_ALLOW_WRITE` | `false` | **写入总开关**，当前需求下必须保持 `false` |
| `VITE_PG_TOKEN` | 空 | 可选 Bearer Token（该 PostgREST 配了 JWT secret，非法 token 会 401） |
| `VITE_PG_RBAC` | `false` | 前端权限控制（casbin）默认开关；也可在 `#/permissions` 页里随时开合 |

---

## 数据链路：为什么需要一层适配

`@refinedev/supabase` 底层是 `postgrest-js`，可以指向任意 PostgREST，但对「非 Supabase 托管」有 3 处平台耦合，
全部实测确认并已处理：

| 问题 | 现象 | 处理 |
| --- | --- | --- |
| 路径写死 | supabase-js 固定请求 `<baseUrl>/rest/v1/...`，而真实挂载点是 `/pgrest`；`/pgrest/rest/v1/...` 是 `PGRST125 Invalid path` | 把 baseUrl 设为**同源**，由 vite/nginx 把 `/rest/v1` 反代到 `/pgrest`（见 `vite.config.ts`） |
| 强制鉴权 | supabase-js 注入 `Authorization: Bearer <key>`；本服务配了 JWT secret → `401 PGRST301` | `global.headers.Authorization = ""` 占位（实测空 Authorization 被服务端当匿名），并在 fetch 层兜底删除 |
| 噪声头 | `apikey` / `x-client-info` 不在服务端 CORS 白名单里 | fetch 层删除 |

另外 `@refinedev/supabase` 有 3 个能力缺口，由 `packages/core/src/supabase/dataProvider.ts` 补齐：

1. **多 schema**：它通过 `meta.schema` 切 schema，而平台内部统一用 `schema.table` 资源名 → 适配层做双向翻译，
   页面层完全不用关心 schema 头。
2. **主键定位**：它只支持 `meta.idColumnName`（单列）或 `match({id})`。联合主键（如 `app_role_permission`）
   由适配层降级成「带条件的单行 getList」，因此联合主键表照样能看详情。
3. `getApiUrl()` 与 `custom()` 在该 provider 里是 `throw Error("Not implemented")` → 适配层给出可用实现/明确报错。

### 只读三层拦截

1. **data provider 层**：`create/createMany/update/updateMany/deleteOne/deleteMany` 与 `custom` 的非 GET
   在 `fetch` 之前抛 `ReadOnlyViolationError`。
2. **supabase 的 fetch 层**（`createGuardedFetch`）：任何非 `GET/HEAD` 请求再次拦截，并写入请求日志（不出网）。
3. **UI 层**：只读模式下不渲染新建/编辑/删除入口，写入页直接呈现拦截说明。

契约测试的 `写操作未产生任何网络请求` 与浏览器验证的 `浏览器未发出任何写请求`（网络层统计）就是在断言这三点。

开启写入必须显式改 `VITE_PG_ALLOW_WRITE=true`。

---

## 界面能力

> 下表是 **workbench（业务台）现行路由**。原配置台（`modu-studio`）的页面——结构浏览器 `#/explorer`、
> 低码工作台 `#/builder`、菜单管理 `#/menu`、权限管理 `#/permissions`、查询 Playground `#/playground`、
> 页面编排列表 `#/pages`、数据源页 `#/datasources`、可玩手册 `#/handbook`、嵌入演示 `/embed-demo.html`——
> **已随 headless 收敛整包删除（2026-11-01）**，对应能力改走 MCP 服务 / CLI / 项目文件；
> 详见 [docs/requirements/headless-studio.md](docs/requirements/headless-studio.md)。

| 页面 | 路由 | 说明 |
| --- | --- | --- |
| 总览 | `#/` | 只读/可写横幅、统计卡、连接信息、各 schema 概览（表/视图） |
| **组织架构** | `#/org` | 业务台的只读组织视图（树 + 详情 + 下级 + 关联用户），数据来自平台 IAM |
| **系统管理骨架** | `#/system` · `#/system/roles` · `#/system/menus` · `#/system/dicts` | 项目自带的用户/角色/菜单/数据字典（PGlite 自有库，`verify:system` 守护） |
| 资源列表 | `#/{schema}.{table}` 或自定义路由 | 元数据驱动表格 + 筛选栏 + 排序 + 服务端分页；筛选写入 URL 可分享 |
| 资源详情 | `#/{schema}.{table}/show/{id}` | 按列类型渲染、外键跳转、原始 JSON；支持联合主键 |
| 新建 / 编辑 | `#/{schema}.{table}/create｜edit/{id}` | 元数据驱动表单（只读模式下呈现拦截说明） |
| **编排页面** | `#/pages/{id}` | 解释执行 PageSpec v2（如 `#/pages/org-workbench`）；`#/pages` 只提示「属配置台」 |
| 我的 | `#/account` | 只读：我的角色 / 我的组织 / 我的权限码（两端共享） |
| 登录 / 参数表 | `#/login` · `#/params` | server 模式认证入口 / 参数表编辑 |
| 项目自定义页面 | `#/script/<name>` | 可编程边界的注册制路由组件（`ProjectRouteHost`） |
| 外链容器 | `#/{自定义路由}` | 菜单里配成外链时，用 `ExternalFrame` iframe 在站内嵌页面展示 |
| 多应用 | `?app=<id>` | 同一构建产物承载多个独立应用（各自数据面/菜单/品牌/权限） |

> 📦 低码配置的落点已演进：现在是**项目目录内文件**（`.modu/*.json`，经 ConfigSource，git 可 diff），
> 早期浏览器键 `oct-modu:resources:v1` / `schemas:v1` / `menus:v1` / `rbac:v1` 仅作历史与降级说明。

### 四项低码增强

> 📦 以下四项是 **studio 时代**的低码面板行为（`#/builder` / `#/menu` 等面板已随 studio 删除，2026-11-01）；
> 能力本身（字段别名 / 菜单路由 / 嵌入 / 生成）仍在，入口改为 MCP 与项目文件。保留作能力清单参考。

**1. 字段显示名**：在低码工作台（`#/builder`）里为每张表逐个字段配置中文名，
列表列头、筛选栏、表单 label、详情页 label 四处同步生效（未配置时回落到列名 / PG 注释）。
存于资源配置的 `columnLabels`。

**2. 菜单与路由**：`#/menu` 提供树形菜单编排——新建分组、把已生成页面加入菜单、上下移动排序、
指定图标；每张表还可在工作台里设「自定义路由」（如 `org/region`），此时列表/详情/表单的 URL
全部走别名，`#/{自定义路由}` 与 `#/{schema}.{table}` 都能访问同一页面。
未被菜单引用的资源仍按原 `group` 自动分组，保持旧行为不回归。

**3. URL 导出与微前端嵌入**：工作台每行有「嵌入」按钮，给出三样东西——
可分享 URL（带当前筛选）、`<iframe>` 代码片段、微前端接入说明。
手写业务页面（组织架构管理）页头同样有「嵌入」按钮；`#/org?t=<org_id>` 可深链初始选中组织。
嵌入地址追加 `?embed=1` 即进入**裸布局**（不渲染侧边栏/顶栏/请求日志），
并通过 `postMessage` 与宿主通信：子页发 `oct-modu:ready` / `oct-modu:route-change`，
宿主可发 `oct-modu:navigate`（跳路由）、`oct-modu:readonly`（强制只读）、`oct-modu:theme`。
iframe 方案零改造、跨框架，无需 UMD 双构建。

Vue 主应用集成建议（按推荐度）：
1. **菜单外链 / iframe 容器**（零依赖）：主应用菜单项直接指向 `https://oct-modu…/?embed=1#/org`，
   或路由容器里 `<iframe :src>`；样式与 JS 双重隔离，升级互不影响。
2. **wujie**（腾讯，iframe + proxy）：`startApp({ name: "oct-modu", url: embedUrl, el: "#subapp" })`，
   保活、预加载、样式隔离都开箱即用，React 子应用兼容性最好。
3. **micro-app**（京东，WebComponent）：`<micro-app name="oct-modu" url={embedUrl} />`，接入面小。
4. **qiankun**：`registerMicroApps([{ name: "oct-modu", entry: "//host?embed=1", activeRule: "/org-arch", container: "#subapp" }])`；
   注意 antd v5 样式前缀与公共依赖去重需要额外配置。
宿主与子应用统一走 postMessage 协议控制（切页面/只读/主题），嵌入模式是唯一集成契约。


**4. casbin 权限控制**（默认关闭）：`#/permissions` 里可开关、切身份、编辑策略文本。
模型为 `RBAC + keyMatch2`（`m = g(r.sub, p.sub) && (p.obj == "*" || keyMatch2(r.obj, p.obj)) && (p.act == "*" || r.act == p.act)`），
客体用资源 id 或平台路径，如 `p, operator, *, read`、`g, bob, operator`。
接入点是**三处**：侧边栏菜单过滤（含平台页；「权限管理」始终保留，避免把自己锁在外面）、
资源路由与按钮（新建=create、编辑=update、删除=delete；无权限给 403）、
`#/permissions` 的策略矩阵（`enforceSync` 直接按策略求值，与总开关无关）。
> 这是 **前端 UX 级**拦截，不是安全边界：enforcer 未就绪或总开关关闭时 `can()` 一律放行（fail-open），
> 真正的鉴权仍必须由 PostgREST 的 JWT + RLS 承担。


### 组织架构页（`#/org`）

不是通用表格，而是针对组织表的层级语义（`parent_id` + `ancestors` 物化路径）做的专用页：

- 顶部统计：组织总数 / 层级深度 / 各 `org_type` 数量（集团 1、中心区域 8、项目公司 54、项目 115）
- 左侧组织树：按 `parent_id` 建树，节点带类型标签与子节点数，支持按名称/别名/org_id 搜索（自动保留祖先链并展开）
- 右侧详情：层级路径面包屑、上级组织（可点击跳转）、类型/别名/排口数/排序号/状态/创建时间/祖先链
- 下级组织表 + 关联用户表（`region_user`，含角色分布）
- 全链路只读，数据经 supabase provider 获取

### 领域组件（`packages/core/src/components/domain/`）

按「数据层 → UI 组件层 → 业务组装层」三层封装的基础表领域组件，业务页面零胶水复用：

- `orgTree.tsx`：`OrgTree`（树选择，可驱动业务筛选）与 `OrgTreeSelect`（受控组件，`Form.Item` 直接可用）。
  数据层 `useOrgRows` 用 react-query 缓存去重，多组件同屏只发一次请求。
- `relations.tsx`：外键关系工具。`fkTargetResource` / `isOrgReference` 识别外键目标；
  `useFkLabelMaps` 用 `useMany` 批量拉取目标记录显示名，列表单元格显示名称而非裸 ID（悬停可见原值，点击跳目标筛选页）。
- 自动接线：表单字段（`AutoFormFields`）与筛选栏（`FilterBar`）里，指向组织表的外键列自动升级为
  `OrgTreeSelect`，其余外键走 `ForeignKeySelect`（通用下拉，前 50 条）；筛选条件产出 `eq`。
- 显示名配置（低码工作台 `columnLabels`）同样作用于目标表的名称列，全站一致。

---

## 嵌入既有 Vue 应用

modu 的页面可以嵌进任何 Vue 应用的**内容区**，共用宿主原有的菜单与导航框架：

```
https://modu.example.com/modu/?embed=1#/org              组织架构管理
https://modu.example.com/modu/?embed=1#/ia_csc.region_org 组织表格
```

- `?embed=1` → 裸布局（不渲染自己的侧边栏/顶栏，避免双重导航）
- postMessage 协议：`oct-modu:ready / route-change / height / error`（子→父）、
  `oct-modu:navigate / readonly / theme / env`（父→子）；实现见 `packages/core/src/micro/embed.ts`
- 平台内「组织架构」页有**嵌入按钮**（`EmbedModal`），直接生成地址与 iframe 片段；
  原「低码工作台」的同类按钮随 studio 删除（2026-11-01）
- 本地演示：`/embed-demo.html` 已随 studio 删除；hub 只读配置注入由 `verify:hub` 守，
  浏览器层端到端随 studio 删除退役（替代者见 `platform/retired-gates.json`）

**选型结论**：优先 **iframe + 同源部署**（隔离最强、零改造、协议全功能；浏览器层断言随 studio 删除退役，
见 `platform/retired-gates.json`）；
要同页无缝且未来多子应用统一治理选 **wujie**；micro-app / qiankun 需要额外注意
（子应用 JS 在主文档运行 → postMessage 桥失效、qiankun 还需改造入口导出生命周期）。

完整对比、Vue 3 组件代码、wujie/micro-app/qiankun 接入要点与排错清单：**[docs/archive/embedding.md](docs/archive/embedding.md)**（📦 历史方案；现行口径见 [docs/requirements/embedding.md](docs/requirements/embedding.md)）。
其中回答了一个常见疑问：**微前端下 Vue 应用是基座（主应用），不是子应用** ——
判定标准是"谁被谁加载挂载"，引入 SDK 不等于变成子应用。

## 定位：一颗种子，长出任意多棵独立的树

modu 是**应用工厂**：同一份代码，接上不同业务场景就是一个**独立应用**。

```bash
# 同源多应用（一个构建产物，三个独立应用）
/?app=org#/org                             🏢 组织管理平台：组织架构 + 菜单/权限治理
/?app=vehicle#/ia_csc.vehicle_capture      🚚 车辆监管平台：13 万条车辆抓拍 + 人员抓拍
/?app=water#/ia_csc.inlet_exceed_record    💧 水质监测平台：26 万条进水超标记录

# 独立部署：一个镜像 = 一个应用（构建期固定，不可切换）
VITE_APP_ID=vehicle npm run build:workbench
```

应用 = **种子**（内核 + 生长器 + 特性库）+ **场景绑定**（`AppManifest`）。
四个隔离面均已实测：数据面（只 introspect 声明 schema）、资源面（正则范围）、
能力面（feature 门控）、品牌面（标题/logo/主色）。
跨应用访问会得到明确的边界提示 + 切换引导，而不是 404。

### 数据源凭据（只读 token）

数据源可能已关闭匿名访问（`401 PGRST302 Anonymous access is disabled`）。modu 的做法是**配置里只存引用名**：

```bash
# .env（只放"名字"，不是秘密）
VITE_PG_TOKEN_REF=MODU_PG_TOKEN
```
```html
<!-- 宿主/后端注入实际值：不进产物、不进本地数据库、换 token 不用重建 -->
<script>window.__MODU_ENV__ = { MODU_PG_TOKEN: "<只读 JWT>" };</script>
```

解析顺序：`window.__MODU_ENV__[名]` → `import.meta.env[名]` →（默认数据源）`VITE_PG_TOKEN`。
带 token 跑验证：`VITE_PG_TOKEN=<只读 JWT> npm run verify:provider`；不带 token 时验证会快速失败并给出提示。

**secret 绝不进前端**：申请 token 需要 `appid`/`secret`，那是服务端的事（后端注入或提供同源 `/modu/token` 端点）。

### 多数据源：按 refine provider 集成的可视化配置

一种数据源 = **一个 refine DataProvider 集成方式** + 一份配置表单描述。加一种数据源不用改界面代码
（`packages/core/src/datasources/kinds.ts` 声明字段 → 界面按描述动态出表单；`ProviderFactory` 提供实现）：

| 类型（kind） | 用哪个 refine provider | 读结构 | 说明 |
| --- | --- | --- | --- |
| `postgrest` | `@refinedev/supabase`（supabase-js → PostgREST） | ✅ OpenAPI introspection | 可自动生成低码页面、进度结构浏览器 |
| `rest` | simple-rest 约定（内置只读实现，一行可换官方包） | ✗ 手工声明资源 | `GET {baseUrl}/{resource}`、`/{resource}/{id}` |
| `mock` | 内核内存实现 | ✅ 内置样例 | 离线样例数据（`demo.*`），接口就绪前也能搭页面 |

**配置入口**：原 `#/datasources` 可视化页面已随 studio 删除（2026-11-01）；数据源配置改走
MCP `datasource_upsert` / 项目 `.modu/datasources.json`（同一份 descriptor 校验在 `packages/core/src/datasources/operations.ts`，
凭据只存引用名）。

**资源 id 与路由**：默认数据源 `schema.table`（向后兼容）；其它数据源 `<dsId>:schema.table`（PostgREST）
或 `<dsId>:<resource>`（REST）。页面 spec 用 `dataSource` 字段指定；通用页直接访问带前缀路径即可。

```jsonc
{ "kind": "resource.list", "dataSource": "crm", "resource": "crm:posts",
  "pageSize": 20, "into": "/posts" }
```

**随平台自带的 demo REST API**（`vite-plugins/demoRestApi.ts`，仅 dev/preview，**只实现 GET**）：
`/demo-api/posts`、`/users`、`/comments` —— 用来试跑 REST 集成，也让这条链路可自动化验证。

**边界与限制**：配置只存本地数据库（`oct-modu:<appId>:datasources:v1`，铁律 1）；凭据只存**引用**
（环境变量名，运行时读取），不存明文；只读是铁律（开关只能收紧，数据源级也只允许 GET）。
浏览器直连远端 PostgREST 需要目标 CORS 放行 `Range`/`Range-Unit`，因此推荐「走应用反代」。

### 树内的生长：页面 = 数据（PageSpec v2）

业务页面不再是手写 React，而是**可读、可改、可 diff 的编排数据**：

```jsonc
{
  "version": 2, "id": "org-workbench", "title": "组织架构工作台", "app": "org",
  "state": { "/orgs": [], "/selected": null, "/members": [] },
  "root": "root",
  "elements": {
    "root": { "type": "Row", "props": { "gutter": 16 }, "children": ["left", "right"] },
    "left": { "type": "Col", "props": { "span": 9 }, "children": ["tree"] },
    "tree": {
      "type": "OrgTree",
      "props": { "rows": { "$state": "/orgs" }, "typeField": "org_type" },
      "mount":  [{ "kind": "resource.list", "resource": "ia_csc.region_org", "pageSize": 500, "into": "/orgs" }],
      "events": { "select": [
        { "kind": "state.set", "path": "/selected", "value": { "$event": "org" } },
        { "kind": "state.set", "path": "/selectedRecord", "value": { "$event": "record" } }
      ]}
    },
    "right": { "type": "Col", "props": { "span": 15 }, "children": ["detail", "members"] },
    "detail":  { "type": "Descriptions", "props": { "record": { "$state": "/selectedRecord" } },
                 "when": { "$state": "/selected" } },
    "members": { "type": "DataTable", "props": { "rows": { "$state": "/members" } },
                 "watch": { "/selected": { "kind": "resource.list", "resource": "ia_csc.region_user",
                            "filter": { "org_id": { "$state": "/selected" } }, "into": "/members" } } }
  }
}
```

多数据源时 `action` 里加一行 `"dataSource": "biz"`（资源 id 写 `biz:ia_csc.region_org`）即可切库：

```jsonc
{ "kind": "resource.list", "dataSource": "biz", "resource": "biz:ia_csc.region_org",
  "pageSize": 500, "into": "/orgs" }
```

要点：**扁平 elements + id 引用**（便于 patch/diff/流式生成）、**取数只走 action**（结果写状态，组件只读 `$state`）、
**联动用 watch 声明**（不用写胶水代码）、**物料契约由 zod 描述**（运行时校验 + 属性面板 + AI 生成边界）。

- 组件契约（Catalog）：`packages/core/src/spec/catalog.ts`（`defineMaterial` + `validateSpec` + `catalogPrompt()`）
- 运行时：`packages/core/src/spec/runtime.ts`（state / action / watch，取数走 refine `dataProvider` + 同一 QueryClient）
- 物料：`packages/core/src/spec/materials/*`（layout/data/action/business）、`packages/core/src/pages/materials/*`（refine 白名单）
- **详细文档**：[docs/handbook.md](docs/handbook.md)（应用内 `#/handbook` 可玩版已随 studio 删除）
- **命令行**：`node scripts/modu.mjs check/{"{"}catalog,prompt,grow,drift{"}"}` ——
  契约是纯数据（`packages/core/src/spec/contracts/*.ts`），所以**校验器能脱离浏览器运行**，可直接做 CI 门禁与 agent 工具

### 树内的生长

数据源是**土壤**：连上即长出页面，随后由人（或 AI agent）**修剪**。

```bash
npm run grow:preview   # 接上真实 PostgREST：73 个对象 → 73 个页面（确定性可复算）
npm run grow:drift     # 合成 schema 变更，验证漂移识别（新表/新列/类型变化/需新增页面）
```

实测：一次调用长出 73 个页面（54 个可增删改查 + 19 个只读列表），
同源再长一次**指纹与页面完全一致**；目录未变时漂移报告为「无变化」。
产物见 [docs/grown-app.json](docs/grown-app.json)。

生长是**纯函数**，因此可以安全地"再长一轮"；但要真正做到数据演进不冲掉人的改动，
还需要把「生成物」与「人工修剪」分层（`grown` / `overrides` / `effective`）——
这是当前最关键的一块缺口，详见 [docs/architecture.md](docs/architecture.md#一之二生长模型种子--大树已实现并跑通)。

## 对标清单（组件化低码平台）

如果要实现"可复用组件 + 钩子交互 + 自由排版 + 需求生成"，不要从零设计，见
**[docs/archive/lowcode-benchmarks.md](docs/archive/lowcode-benchmarks.md)**（📦 2026-10 对标快照）。三个最重要的参照：

| 参照 | 抄什么 |
| --- | --- |
| [`json-render`](https://github.com/vercel-labs/json-render)（Vercel Labs, Apache-2.0） | **Catalog（zod props schema + 描述）+ Registry（实现）+ 扁平 Spec + `$state`/action/watch**，AI 只在组件目录内生成；有 Vue 渲染器与 MCP 包 |
| [阿里 LowCodeEngine](https://lowcode-engine.cn/site/docs/guide/design/summary) | **协议 → 引擎 → 生态 → 平台** 四层；"物料只是对既有组件的**描述**"；设置器 + 出码 |
| [腾讯 tmagic-editor](https://tencent.github.io/tmagic-editor/docs/guide/advanced/layout.html) | 物料/编排/发布三段式；**布局信息独立存放**以支持多端（自由拖拽的坑） |

结论：②③④（组件/编排/生成）有成熟范式可直接借；modu 的差异化在 ①⑤ 与 `grow / overrides / effective` 三层。

**与 refine 是否冲突？不冲突，是分工**：refine 是「数据与治理内核」（DataProvider 是纯函数契约、queryKey 生成器、
accessControl / live / i18n / 审计都能直接复用），对标清单是「UI 组合与生成层」。
唯一需要重构的是**混用的那一层**：现在 `resource` 同时充当数据单位 / 页面单位 / 菜单单位 / 权限客体，
要拆成「resource（数据 + 权限客体名）」与「page spec（页面 + 菜单）」。
详见 [docs/archive/lowcode-benchmarks.md 第八节](docs/archive/lowcode-benchmarks.md#八与-refine-的关系不是冲突是分工)。

## 调研：Retool 的借鉴意义

见 **[docs/archive/retool-research.md](docs/archive/retool-research.md)**（📦 2026-10 调研快照）。三个要点：

1. 你给的 `tryretool/retool-cli` 是**已弃用的 Classic CLI**（2027-03 从云实例移除）；Retool 现在主推
   **面向 AI 应用构建的新 CLI**（`@tryretool/cli`）+ Source Control。
2. **最大的信号**：Retool 自己从"拖拽优先"转向**代码优先 + agent harness**，并在本地做零成本校验闭环、
   附带两个 agent skill、用 CLI 而非 MCP 作为主开发通道 —— modu 走的"声明式 DSL + 生成器"被事后验证。
3. **最大的机会**：Retool 官方明说自家序列化格式（Toolscript）"不建议直接编辑"、缺 lint/type-check/testing。
   也就是说**连 Retool 都没有"人/agent 可写的 DSL"** —— 这正好是 modu `PageSpec` + `growApp` + 指纹/漂移的立身之处。

路线图据此调整：把 **ConfigSource（文件+git）** 与 **modu CLI + `modu check` + skills** 各提前一个阶段。

## 架构方案（一个运行时，三种入口）

modu 的定位是「**可独立迭代的应用** + **可嵌入的页面工厂** + **多数据源低码工具**」，
这三者统一在**契约**、独立在**实现与部署**。完整方案见 **[docs/architecture.md](docs/architecture.md)**：
分层模型、DataSourceRegistry / HostBridge / PageSpec 三个核心契约、AI agent 通道（manifest + DSL + 工具）、
6 阶段路线与验收标准、以及风险与反模式清单。

边界不变量可执行自检：

```bash
npm run check:boundaries          # 报告违规与耦合热点
npm run check:boundaries:strict   # CI：违规即失败
```

当前实测：`shell 4 / features 16 / adapters 4 / core 50` 个文件，
依赖方向违规 **0 处**、数据源 SDK 渗入内核 **0 处** —— 边界已全清，主要差距转为「缺后端与接缝」而非「代码乱」。

## 架构（monorepo · 三端）

```
modu-server/                    # 服务端（Fastify + Kysely + PG，复用 @workflow/* 包）
  src/main.ts                   # 入口
                                # 配置台 modu-studio 已于 2026-11-01 删除（headless 收敛，见 docs/requirements/headless-studio.md）
modu-workbench/                 # 业务台（普通身份）
  src/main.tsx                  # 入口
  src/routes.tsx                # 只 import 业务台页面
packages/core/                  # 共享内核（server + workbench 共用，不共享页面源码）
  src/supabase/                 # 数据链路（@refinedev/supabase）
    client.ts                   # supabase-js 客户端：同源 /rest/v1、空 Authorization、只读+日志 fetch
    dataProvider.ts             # schema.table 翻译 / 联合主键 / 只读包装 / getApiUrl
    instance.ts                 # 单例
  src/postgrest/                # 元数据与只读工具
    introspect.ts               # OpenAPI(Swagger 2.0) -> 表/列/PK/FK/enum 元数据
    http.ts                     # 轻量只读客户端（introspection 用）+ ReadOnlyViolationError
    openapi.ts                  # 只读 OpenAPI 客户端单例
    requestLog.ts               # 出网请求日志（只读可视化证据）
    types.ts / query.ts         # 元数据模型 / 查询对序列化
  src/catalog/catalogStore.ts   # 运行时元数据目录（可订阅 store，注入 provider 的表解析器）
  src/lowcode/
    resourceStore.ts            # 低码资源配置（字段显示名 / 分组 / 自定义路由，localStorage）
    menuStore.ts                # 菜单树（分组 / 资源 / 外链，localStorage）
    recordId.ts                 # 主键 / 联合主键 id 编解码
  src/permission/               # casbin 权限（UX 级，默认关）
    model.ts                    # RBAC + keyMatch2 模型与默认策略
    store.ts                    # enforcer store（策略/身份，localStorage）
    usePermission.ts            # useCan
  src/micro/embed.ts            # 嵌入模式（?embed=1）+ postMessage 桥 + URL/iframe 生成
  src/polyfills/buffer.ts       # 全局 Buffer（casbin → csv-parse 在模块顶层就需要它）
  src/router/hashRouter.tsx     # 自研 hash 路由 + refine RouterProvider
  src/components/               # 元数据驱动的表格 / 表单 / 筛选栏 / 值渲染 / 请求日志抽屉
  src/pages/business/           # 通用业务页（列表/详情/表单/组织架构），workbench 引用
  src/pages/iam/Login.tsx       # 登录页（两端共用）
  src/app/                      # <Refine> 装配、布局（菜单树 + RBAC 过滤）、路由分发
scripts/                        # 验证与 CLI（路径已适配 packages/core/src）
  verify-provider.ts            # 数据层契约测试
  verify-browser.mjs            # 浏览器端到端 + 截图
  verify-iam.ts                 # IAM 契约
  verify-surfaces.mjs           # 三端产物裁剪
  modu.mjs                      # modu CLI（check/catalog/prompt/grow/drift）
vite-plugins/
  demoRestApi.ts                # dev/preview 只读 demo REST API
```

### 查询语义（由 `@refinedev/supabase` 的 generateFilter 决定，已实测）

| refine | 实际落到 PostgREST | 备注 |
| --- | --- | --- |
| `eq/ne/gt/gte/lt/lte` | `eq/neq/gt/gte/lt/lte` | |
| `in` | `in.(...)` | |
| `contains` / `containss` | `ilike.%v%` / `like.%v%` | 平台筛选栏默认用 `contains` |
| `startswith` / `endswith` | `ilike.v%` / `ilike.%v` | |
| `null` / `nnull` | `is.null` / `not.is.null` | |
| `between` | `gte` + `lte` 两个条件 | |
| `or`（嵌套） | `or=(...)` | 平台筛选栏不生成嵌套逻辑 |
| `and` / `nbetween` | **provider 抛错，不支持** | 平台 UI 不会生成 |
| 分页 | `Range: 0-19` + `Prefer: count=exact`，总数取自 `Content-Range` | postgrest-js 用 Range 头（这也是浏览器必须走同源反代的原因：`Range`/`Range-Unit` 不在服务端 CORS 白名单） |
| 单条 | `meta.idColumnName` → `eq`；联合主键 → 带条件单行查询 | |

---

## 验证

**业务逻辑契约**（`npm run verify:logic`，条数以脚本输出为准）：MBEL 内核（sha256/能力检测/懒加载单例）、
未知算子报错、`$expr` + env 对齐、表达式函数（functions.json 解析 / body 体检 / 可达子集 / 页面共用）、
RuleSpec 判定（改阈值不改 spec）、override 四算子与 sealed、
命令插槽管道（事务内零网络、幂等重放零请求、8 步预算、调用快照）、状态机流转校验、
R6a/R6b 依赖纪律与 wasm seam。对应设计见
[docs/requirements/business-logic.md](docs/requirements/business-logic.md) §1.4。

**契约测试**（`npm run verify:provider`，40/40）：introspection（PK/FK/enum/数组/视图可写性）、
`meta.select`、分页与 `count=exact`、7 类过滤操作符、单列与联合主键的 getOne/getMany、
7 个写通道全部被拦截且零写请求、17 次出网请求全为 GET。

**浏览器层**：原 `verify:browser`（111 项端到端，跑 studio 产物）已随 studio 删除**退役**
（登记见 [platform/retired-gates.json](platform/retired-gates.json)，替代者为 `verify:system:browser`
+ `verify:surfaces` + `verify:hub`）。现存浏览器层门禁：

```bash
npm run build:workbench && npm run verify:system:browser   # 系统管理骨架：wasm 建库/增删改/刷新后仍在/零非 GET
npm run build:workbench && npm run build:server && npm run verify:datastat:browser   # 指标卡通道边界（发布物 + 真实 chromium）
```

单壳裁剪（`verify:surfaces`）与 hub 只读端点/Origin 校验（`verify:hub`）在 Node 层断言，
不需要起浏览器；「写操作未产生任何网络请求」「整场会话零非 GET」两条不可妥协断言的
provider 侧形态仍由 `verify:provider` 全量守护。
`verify:datastat:browser` 证的是**只有渲染层才看得见**的那件事：同页两张指标卡，项目库那张出合计、
外部通道那张把「该数据源通道不支持服务端聚合」说出口、数值位留「—」而不是 0
（夹具自备临时项目与 loopback 假上游，起的是 `modu-server/dist/modu.mjs` 发布物）。

截图见 `docs/screenshots/`（含 `02-org.png` 组织架构页）。

---

## 部署要求（MBEL 内核）

业务逻辑的表达式内核是 **MBEL（wasm-gc，v0.5.0）**，依赖 JS String Builtins 提案，
这是硬门槛（不做 JS 降级——静默降级会导致「同一规则两台机器结论不同」）：

| 环境 | 下限 |
|---|---|
| Chrome / Edge | 130+ |
| Firefox | 134+ |
| Safari | 18.4+ |
| Node（server / 校验脚本） | 24+ |

能力不足时启动即抛**可读错误**（含上述下限），不会静默回退。wasm 产物 vendor 在
`packages/core/src/mbel/vendor/mbel-0.5.0.wasm`（进 git，加载前做 sha256 校验）。

## 已知限制

- 元数据来自 PostgREST 的 OpenAPI：无法枚举 schema 清单，需手动维护（`.env` 或「结构浏览器」里添加）。
- 无主键视图不支持详情/按 id 定位（列表、筛选、预览正常）。
- provider 不支持 `and` / `nbetween` 过滤；复杂嵌套逻辑需要绕行（Playground 里可手写）。
- `supabase-js` 的 Auth/Realtime 能力在本平台用不到（已 `persistSession: false`），仅作依赖体积成本。
- 生产部署需要一条 nginx 规则：`/rest/v1` → `<postgrest>/pgrest`（开发/预览已由 vite 代理覆盖）。
- bundle 未做代码分割（约 1.93MB / gzip 594KB，含 casbin）。构建时 vite 会提示
  casbin 里 `import("fs")`（`FileAdapter` 用的）已被 externalize；平台只用 `StringAdapter`，该分支不会执行。
- 浏览器没有 `Buffer`，而 casbin 依赖的 `csv-parse` 在**模块顶层**就调用 `Buffer.from`：
  `packages/core/src/polyfills/buffer.ts`（在 `main.tsx` 里第一个 import）注入全局 Buffer，
  并在 vite 里把裸名 `buffer` 指向其浏览器实现（否则会被当成 Node 内置模块 externalize）。
- 权限控制是前端 UX 级拦截，可被绕过，不替代 PostgREST 的 JWT + RLS；默认关闭时行为与改造前一致。
