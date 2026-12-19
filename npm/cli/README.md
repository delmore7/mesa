# mesa-platform

MESA 命令行：低代码业务平台的二进制命令面。**纯二进制分发**——本包不含任何源码，`npm install` 只下载当前平台的预编译单文件二进制。

应用侧通过 `mesa` 命令完成项目建立、研发、运维等全部活动（MCP 在 `mesa-pro`）。

## 安装

```bash
npm i -g mesa-platform        # 全局命令 mesa
npx -y mesa-platform <verb>   # 一次性执行（注意：包名是 mesa-platform，不要用 npx mesa）
```

> npm 上裸名 `mesa`、`mesa-cli` 已被无关的第三方包占用；命令与包名的对应关系是：包 `mesa-platform` → 命令 `mesa`。
> 0.8.0 起 `mesa-platform` **只提供 `mesa` 命令**，不再提供 `modu` 别名；旧 `modu-platform*` 包停止发新版本（将 `npm deprecate` 指向新包）。

## 命令

安装后 `mesa` 是主入口（服务端子命令缺省 `serve`）：

| 动词 | 作用 |
|---|---|
| `mesa new --dir <dir> [--id] [--title] [--dry] [--json]` | **造项目工程**（骨架与 studio「创建工程」同一份；不写 `iam.json`） |
| `mesa serve [--project <dir>]` | 服务端命令管道（缺省动词；`--project` 单应用，等价 `MESA_PROJECT_DIR`） |
| `mesa hub --project <dir> [--port] [--dist]` | 本地运行 hub：静态托管（缺省用二进制**内嵌壳**，零仓库起站；`--dist` 可覆盖）+ 只读配置端点 |
| `mesa check --project <dir>` | 交付态项目自检（`--fix` 剥离陈旧全量拷贝） |
| `mesa package [--project <dir>] [--out <dir>] [--json]` | 打包纯净部署版到 `<项目>/target/`（只带运行期配置，排除 tests/proposals/.data 等） |
| `mesa validate <file\|dir\|--presets>` | PageSpec 校验（与浏览器同一 validateSpec） |
| `mesa test <projectDir>` | DSL 测试工件（跑生产执行器） |
| `mesa admin iam <get\|validate\|set\|migrate>` | IAM 管理通道 |
| `mesa admin credential set --project <dir> --password <pw> [--username] [--dsn]` | **设初始口令**（打破「首个账号没口令登不进去」） |
| `mesa backup` / `mesa restore` | 项目库备份 / 恢复 |
| `mesa env <create\|list\|promote>` | 派生环境（UAT / 预发） |
| `mesa cockpit --project <dir>` | API-only sidecar（Pro cockpit UI 的数据源；只绑 127.0.0.1） |
| `mesa change <list\|show\|apply\|rollback>` | 变更集管理 |
| `mesa release <show\|note>` | 发布记录 |
| `mesa mcp` | 指路 MESA Pro（MCP 本体在 `mesa-pro` / `mesa-mcp`） |
| `mesa help` / `mesa --help` | 用法（缺少动词时也会打印） |

## 从零起一个应用（六条命令）

```bash
mesa new --dir ../demo-app --id demo-app --title "我的第一个应用"
mesa admin iam set --project ../demo-app --file iam.min.json   # 组织/角色/超管（可先 validate）
mesa admin credential set --project ../demo-app --password '改我'  # 只在 serve 停着时
mesa check --project ../demo-app
MESA_PROJECT_DIR=../demo-app mesa serve          # 业务 API，缺省 :5190
mesa hub --project ../demo-app --port 3300       # 工作台，另开一个终端
```

打开 <http://127.0.0.1:3300> → 用上一步的账号登录（口令由服务端校验，拿到 JWT）。

## 0.8.0（2026-12-19 发布）基础版切割到 mesa 口径

- npm 主包由 `modu-platform` 改为 **`mesa-platform`**，平台包改为 `mesa-platform-<darwin-arm64|linux-x64|windows-x64>`；
  旧的 `modu-platform*` 不再发新版本（已 `npm deprecate` 提示迁移，不 unpublish）。
- 主命令改为 **`mesa`**，`mesa-platform` 只提供 `mesa` 这一个 bin，不再提供 `modu` 别名。
- 环境变量对外统一写 **`MESA_*`**（`MESA_PROJECT_DIR`、`MESA_JWT_SECRET`、`MESA_S3_*` 等），旧的 `MODU_*` 仍被读取作为回退。
- 磁盘上的 `.modu/` 项目目录、`@modu/*` 内部包名与数据库 `modu_*` schema 仍保持兼容，不在本次发布面切割内。

## 0.1.10（2026-11-19 发布）

新增 **`modu model`**：业务模型的设计面与建表面（都不启动 serve）。

| 命令 | 作用 |
|---|---|
| `modu model get --project . [--json]` | 看模型：每张表的列/类型/必填/关系 + 校验结果 |
| `modu model apply --project . --file models.json [--dry]` | 校验后整体替换（写前备份 + 原子替换） |
| `modu model migrate --project . [--dsn <url>] [--json]` | **把模型迁移成真表**（幂等；只执行安全变更，破坏性变更列出来等人确认） |

MCP 侧对应：`logic_apply(kind:"models")` 设计模型、`model_get` 查看、`model_migrate` 建表
（内部调 `modu model migrate`；PGlite 需先停 serve，DSN 可直接迁）。

安全迁移纪律（与 0.1.10 前的引擎行为一致，只是现在能独立触发）：新表/可空列/索引自动执行；
改列类型、改枚举、删列、删表**一律不自动**，只列 SQL 等人工确认。

## 0.1.9（2026-11-19 发布）

`/docs` 再加一层保险：**CDN 全不可达时切内置离线渲染器**。

0.1.8 修了「脚本没加载」的引号 bug，但如果部署环境完全拿不到 CDN（内网/断网），
页面还是只剩一句提示。0.1.9 内置了一个零依赖渲染器：

| 场景 | 行为 |
|---|---|
| 能连 CDN | Swagger UI（和 0.1.8 一样：分组、参数、Try it out、Authorize） |
| 三源都连不上（npmmirror / unpkg / jsdelivr） | **自动切换内置渲染器**：端点按资源分组、参数表、API Key 输入（存 localStorage）、每个操作可展开试调并显示状态码与响应 JSON；顶部标注「离线模式」 |
| 想固定用自建 Swagger UI | `MODU_API_DOCS_CDN=<镜像基址>`（目录下需有 `swagger-ui.css` 与 `swagger-ui-bundle.js`） |

## 0.1.8（2026-11-19 发布）

修 **0.1.7 的 `/docs` 白屏**（这一版务必升）：

| 问题 | 根因 | 修法 |
|---|---|---|
| 打开 `/docs` 只看到「文档渲染器没有加载成功」，Swagger UI 从不出现 | 模板里 URL 被 `JSON.stringify` 套了一层，生成 `src=""https://…""`——浏览器把双引号当相对路径，脚本压根没加载 | 属性用原始 URL（HTML 转义），`JSON.stringify` 只用于内联 JS |
| 单源 CDN 在国内时快时慢 | 只有 unpkg 一个源 | 多源顺序回退：`MODU_API_DOCS_CDN`（默认 npmmirror）→ unpkg → jsdelivr；全失败才显示回退说明（含 JSON 直链） |

升级建议：**用过 0.1.7 的 `/docs` 的都升**；只调 `/v1` 接口的不受影响。

## 0.1.7（2026-11-19 发布）

小版本，两件事：

| 新增/修复 | 说明 |
|---|---|
| **可视化文档页 `/docs`** | 浏览器打开即可看：Swagger UI 渲染 `/openapi.json`，按资源/聚合/命令分组，带 Try it out（填 `Bearer <key>` 直接调）。渲染器走 CDN（默认 `unpkg swagger-ui-dist@5`），内网/离线用 `MODU_API_DOCS_CDN=<镜像基址>` 指向自建副本；CDN 不可达时给回退说明与 JSON 链接（不白屏）。免鉴权；`enabled:false` 时与 `/openapi.json` 一起 503。 |
| 根路径 JSON 索引字段修正 | 不托管页面时 `GET /` 返回的索引里，旧的 `"mode":"api"` 改为 `"api":true`（`mode` 概念在该版本已撤销，字段不再误导） |

升级建议：需要**在线看接口文档**的直接升；纯机器对接不受影响。

## 0.1.6（2026-11-19 发布）

这一版把**对外 REST API** 做成可用能力：模型定义好之后，声明 `.modu/api.json` 就能给第三方开接口，
与有没有页面无关（配不配 `MODU_SERVE_DIST` 都行）。

### 新增

| 能力 | 说明 |
|---|---|
| **对外接口声明** | `.modu/api.json`：`basePath`（默认 `/v1`，也可 `/api/v1`）、`enabled` 总开关、`resources`（字段白名单/filters/sorts）、`bundles`（聚合）、`commands`、`clients` |
| **API Key 鉴权** | key → IAM 用户，复用角色/资源 ACL/**字段策略**/数据范围/审计；key 只写 `keyRef` 环境变量名 |
| **资源读** | `GET {base}/tasks`：`limit/offset/sort=no:asc/filter[status]=eq.sent`；字段白名单投影；`{data, meta:{total}}` 信封 |
| **聚合读（bundle）** | 订单 + 明细 + 物流一次取回：主查 1 次 + 每个关系 1 次 `in(...)`（不是 N+1）；从实体各自权限/字段白名单；超限报 `BUNDLE_TOO_MUCH` |
| **命令面** | `POST {base}/commands/task-create`：写只走命令（事务/幂等/审计/状态机） |
| **外部幂等键** | `Idempotency-Key` 头：仅当命令声明了 `idempotentBy` 时生效，重放返回同一 runId |
| **OpenAPI** | `GET /openapi.json`；也可 `modu api openapi --out` 离线出文档（进 CI 产物） |
| **CLI** | `modu api check/openapi/clients/client create/call`；`client create --write-iam` 建服务用户（`status:"service"`，不能登录）+ 角色 + 授权 |
| **MCP** | `api_get` / `api_set`（同 `modu check` 校验、写前备份、支持 `dryRun`）/ `api_openapi`——建模型与声明暴露面都在 MCP 里完成 |
| **多应用** | `MODU_APPS` 下对外接口挂 `/api/app/<appId>{basePath}/…`；跨应用用错 key → 401 |
| **限流** | `rateLimit.rpm` 令牌桶 → 429 + `Retry-After` |

### 升级须知

1. **`/v1` 只读**（写表 405）：业务写必须走命令——这是事务/幂等/审计唯一入口。
2. **默认全关**：`api.json` 没声明的资源/命令不可达；没配 `clients` 时只有 `/v1/health` 与 `/openapi.json` 可用。
3. `basePath` 不得占用内部前缀（`/api`、`/__modu`、`/.well-known`、`/metrics`、`/health`、`/openapi.json`）。
4. 聚合的从实体读失败（多为未授权）返回 `403 BUNDLE_RELATION_FORBIDDEN`，**不会**把「看不到」伪装成「没有」。
5. `modu new --template api` 生成的骨架只是不含 UI 文件；运行期是否有页面由 `MODU_SERVE_DIST` 决定（两者正交）。

## 0.1.3（2026-11-16 发布）

只做一件事：**修 0.1.2 的图表白屏**。

| 问题 | 现象 | 根因 |
|---|---|---|
| 图表数据异步到达时永远空白 | 图表区域只有一个空 div，没有 canvas、控制台也不报错 | 0.1.2 里 `useEChart` 的初始化挂在「挂载一次」上；而 Chart 在数据为空时渲染的是占位文案（**没有容器 div**），那一跑拿到 `null` ref 就返回了，数据回来后容器出现却再没人初始化 |

修法：初始化挂到 **option 变化** 上（option 就绪 && 容器存在 → 建实例；实例已在 → 只 setOption），
卸载时统一断 `ResizeObserver` + `dispose`。

升级建议：**只要你的图表数据不是首屏同步就有的（自取数 / `$state` / `$expr` 派生），就从 0.1.2 升到 0.1.3。**

## 0.1.2 升级说明（2026-11-16 发布）

`npm i -g modu-platform@0.1.2`。这个版本把「平台能力」补成了能用的三件：**打印出 PDF、地图、看板/甘特**，
外加一个必须修的问题（见最后一节）。

### 新增

| 能力 | 说明 |
|---|---|
| **打印 / 报表**（`print`） | 命令的 `afterCommit` 里可声明 `{ "print": { "template": "quote", "data": {…} }, "into": "pdf" }`：读 `.modu/templates/<id>.html` → 服务端渲染占位符 → `POST $MODU_PRINT_URL/render` → PDF → 落附件。模板占位符只有三条（`{{path}}` / `{{#each}}` / `{{#if}}`），**不是模板语言**。中文字体在渲染服务里（Gotenberg 镜像自带），压缩包体积不变。 |
| 命令返回 `data.printed` | 打印产物 `{ template, attachmentId, filename, mime, size }` 回带给调用方——页面拿这个 id 去下载。 |
| `AttachmentButton` 物料 | 按 `attachmentId` 下载（带 token 取 blob 再保存）。附件端点只认 `Authorization` 头，所以不能用裸链接。文件名：显式 `filename` > `Content-Disposition` > 兜底。 |
| 图表 5 → 12 种 | 新增 `area` `hbar` `scatter` `funnel` `treemap` `radar` `heatmap` `map`。全部 ECharts 内置序列，**零新依赖**。 |
| `map` 图表 | `mapName` + `mapData`（内联 GeoJSON）或 `mapUrl`；`nameField` 对齐 `properties.name`。**不内置底图**：世界图约 800KB，中国地图还涉及审图号，必须由应用提供。 |
| `Kanban` / `Gantt` 物料 | 看板（antd Card + 原生拖拽）与甘特（CSS Grid 自绘）。**只抛事件**（`move` / `reschedule`），落库由页面绑 `command.invoke`。看板另有「移动到…」下拉覆盖触屏与键盘。 |

### 变了什么（升级须知）

1. **附件可以用对象存储了**：`MODU_ATTACH_DRIVER=s3` + `MODU_S3_*`。凭据只写引用名（`MODU_S3_ACCESS_KEY_REF`），值从环境进；配置不全**拒绝启动**，不会静默退回本地目录。库备份不含桶里的文件，对象存储要独立备份。
2. **`.modu/scripts/<name>.js` 的服务端插件现在真的加载了**（`export const surface = "server"`）。`modu check` 会报 `PLUGIN_REF_MISSING` / `PLUGIN_SURFACE_UI`；启动时加载失败直接退出（fail-closed）。
3. **`modu check` 会列已编入 feature**（14 个）。`project.json#features` 里写了不存在的 feature → `FEATURE_UNKNOWN`；写了存在但未编入 → `FEATURE_NOT_BUILT`。
4. **图表类型是契约的一部分**：`type` 写不在枚举里的值会被 `modu check` 拒绝。以前写错类型只是画不出来。
5. **物料层的 UI 依赖收口了**（内部重构，不影响你的 spec）：换 UI 库只改 `ui.ts`；换图表库只改 `chartAdapter.ts`。

### 修了什么

| 问题 | 影响 |
|---|---|
| **`modu_audit_log` 主键用 runId，导致「提交后失败」的审计被静默吞掉** | 一次执行有两条审计（事务内的 ok + afterCommit 失败追加的 failed），主键相同 → `on conflict do nothing` 把第二条丢掉。结果：**打印/投递失败在审计里查不到，命令还报成功**。现在主键是 `<runId>:<status>`。 |
| 图表在 option 未就绪时 `setOption(undefined)` 崩溃 | `Cannot read properties of undefined (reading 'baseOption')`。改成「先建实例、option 就绪再 setOption」，异步数据（地图）不再崩。 |
| `useEChart` 初始化把地图书签死 | 地图数据注册前渲染会画出空图且不重画；现在卡到注册完成。 |

### 已知边界

- **打印需要外部渲染服务**（`MODU_PRINT_URL`）：没配就是 `PRINT_UNAVAILABLE`，不会假装出文件。模板缺失 `TEMPLATE_NOT_FOUND`，渲染失败 `PRINT_FAILED`——三种都是 `afterCommit` 的 `failed` 审计，命令本身仍返回成功（事务已提交）。
- **地图不自带底图**：GeoJSON 自己准备。测试用合成数据（几个方块）就够，别去引第三方地图 SDK。
- **看板/甘特不做**：列内排序、WIP 上限、卡片徽标、甘特键盘改期。
- 通知域的「重试」交给 outbox（至少一次 + 指数退避 + 死信）；应用里不要再写一套。

## 0.1.1 升级说明（2026-11-16）

### 新增

| 能力 | 说明 |
|---|---|
| `modu new` | 安装态即可造项目，不再需要仓库脚本 `scripts/project-new.mjs`。支持 `--dry`（只列将创建的文件）与 `--json`（单文档）。目标目录非空时拒绝覆盖，不做删除。 |
| `modu admin credential set` | 设初始口令。设口令的端点要求已登录，而新项目没有凭据可登——这条命令用同一份 `AuthCredentialStore` 在 CLI 侧打破死锁。口令强度走 core 的同一把尺；**serve 持数据目录锁时拒绝**（PGlite 单写者），`--dsn` 模式不受此限。 |
| serve → hub 运行态握手 | `serve` 起来后把「项目 → 服务地址」写进本机临时目录（`<tmp>/modu-serve-state/<项目路径 sha1>.json`，退出即删）；`hub` 读它装配 `/__srv__` 反代。**不再需要记 `?server=`，也不需要配 CORS。** |
| hub 探测 + 校验 | 没有运行态、也没有任何显式配置时，hub 探一次 `127.0.0.1:${VITE_PORT_SERVER:-5190}`，**`/health` 的 `projectId` 必须等于本案 `project.json` 的 id** 才采用；不匹配一律放弃。日志会写「探测到 … 正服务本项目（projectId=…）」。 |
| 壳的服务端登录 | 登录页在服务端模式下 `POST <server>/api/auth/login`，成功存 JWT 并重载；`AuthGate` 认 JWT。系统管理的分区 tab 也认 JWT 身份（`currentUserId()` 从令牌载荷取 `sub`）。 |

### 升级后要改什么

1. **`modu serve --project <dir>` 现在真的生效了。** 0.1.0 会静默忽略它（服务照样起、`/health` 报「没有任何应用」）。如果你之前靠 `MODU_PROJECT_DIR` 兜底，两种写法现在都对；旗标没给值会**快速失败**，不再静默。
2. **不再需要 `?server=` 与 `MODU_CORS_ORIGINS`。** hub 会自动装配同源反代 `/__srv__`。若你先前把 `http://127.0.0.1:5190` 写进了书签或脚本，可以去掉；显式 `--server` / `MODU_HUB_SERVER` / `project.json#server` 仍然优先。
3. **hub 的 `/` 重定向会带 `server=/__srv__`。** 壳的登录门按 URL 参数选认证通道；如果你有自己的反代或网关，确认它保留这个查询参数，否则会退回「本地项目模式」（登录页会出现「项目账号/直登」）。
4. **登录页行为变了。** 服务端模式下不再显示「项目账号/直登」，只有口令登录；口令错误时显示服务端文案，**不回落本地库**（混用会让本地任意账号进服务端页面）。真要用浏览器本地账号，用本地项目模式（不带 `server` 绑定）。
5. **系统管理页依赖 JWT 身份。** tab 的可见性由 `canRead()` 决定，而它要先解析出「当前是谁」。如果令牌被替换成非 JWT 或丢失 `sub`，页面会**只剩总览且不报错**——这是最容易误判成「功能没了」的一种状态。

### 已知边界

- `auth: "none"` 的项目 `features` **不得含 `system`**（系统管理不允许匿名可达，平台校验会报错）。要免登录开发，用 `MODU_AUTH_DISABLED=1` + `MODU_DEV_ACTOR=<iam 里的超管用户名>`，且仅限本机开发态。
- **PGlite 单写者**：`credential set`、`backup`、`restore` 这类要开项目库的动作，先停 serve（恢复用 `--dsn` 指向真 PG 时不受限）。
- 运行态握手是本机事实：**跨用户、跨容器、跨机器不生效**。那种场景显式给 `--server`，或让 `project.json` 声明 `server`。
- 空项目的默认页是平台自带的管理台（「Oct Modu · 低码管理平台」）。业务页面从你加第一张表/第一个页面开始出现。

## 项目脚本插件（`.modu/scripts/`）

平台提供的能力不够用时，项目可以放**一个 JS 文件**扩展命令管道里的某一步——不改平台源码。

| 文件 | `surface` | `default export` | 用途 |
|---|---|---|---|
| `.modu/scripts/<name>.js` | 缺省 / `"ui"` | React 组件 | 自定义页面（`#/script/<name>`，由 hub 托管） |
| `.modu/scripts/<name>.js` | `"server"` | `SlotHandler` | 命令插槽里的 `{ "plugin": "<name>" }` 步骤 |

```js
// .modu/scripts/double.js —— 名字就是插件名（文件名去扩展名）
export const surface = "server";
export const pluginApi = 1;           // 可选，缺省 1；宿主只支持 1
export default async function (ctx) {
  // ctx 只有：input / entity? / params / derived / decision? / call(integrationId, args)
  return { patch: { derived: { doubled: Number(ctx.input?.n ?? 0) * 2 } } };
}
```

```json
{ "id": "demo.double", "permission": null, "idempotentBy": ["n"],
  "slots": { "compute": [{ "plugin": "double", "into": "doubled" }] }, "persist": [] }
```

**规则**

- 文件名 `^[a-z0-9_-]+\.m?js$`，只扫 `.modu/scripts/` 顶层；插件名 = 文件名
- 一个文件一个角色：`surface:"server"` 的 `default` 必须是函数，否则**拒绝启动**
- **加载失败就拒绝启动**（import 抛错 / `default` 不是函数 / `pluginApi` 不符）——不让坏插件活到第一次调度
- `modu check` 会静态校验（**不执行代码**）：缺文件 → `PLUGIN_REF_MISSING`（error）；
  文件在但没声明 `surface:"server"` → `PLUGIN_SURFACE_UI`（提示）
- 改脚本要**重启 serve**（不热更新，与 `.modu/commands.json` 同口径）
- 它**不是安全沙箱**：只是上下文只给那几个字段（防误用，不防恶意）。脚本能 `import("node:fs")`，
  所以插件与 `commands.json` 同属「项目作者权限」：进 git、走评审，不接受第三方脚本

## 附件存储（可选对象存储）

默认把附件写在本机 `<项目>/.modu/attachments/`（零依赖）。生产建议换成 S3 兼容的对象存储——
**Silo**（MinIO 社区分支）是推荐镜像，但也支持 MinIO / OSS / COS / AWS S3。

```bash
MESA_ATTACH_DRIVER=s3
MESA_S3_ENDPOINT=http://127.0.0.1:9000
MESA_S3_BUCKET=mesa-attachments
MESA_S3_REGION=us-east-1
MESA_S3_ACCESS_KEY_REF=MESA_S3_ACCESS_KEY   # 只存「引用名」，值从环境进
MESA_S3_SECRET_KEY_REF=MESA_S3_SECRET_KEY
MESA_S3_FORCE_PATH_STYLE=true               # 已忽略：实现恒为 path-style（AWS 原生 S3 不可用）
# MESA_S3_PREFIX=                           # 共享桶时的公共前缀；项目 id 由代码自动追加
```

**规则**

- 配置不全**拒绝启动**（不会静默退回本地磁盘——那会让备份策略全错）
- 对象 key 是 `{MESA_S3_PREFIX}{projectId}/yyyy/mm/…`（项目 id 取 `.modu/project.json`，自动补、
  不双拼、尾斜杠自动补）；自动补之前上传的对象读时回退旧前缀一次，升级不用搬
- 读走服务端代理流（不把签名 URL 发给前端）；写失败返回 `502 ATTACHMENT_STORE_FAILED`
- `/health` 的 `attachments` 是**真探测**（HEAD 专用对象，60s 缓存）：桶没了/凭据过期会给出
  `ready:false` + `error`，不再恒绿
- 对象存储要**独立备份**：`mesa backup` 只备份数据库，不含桶里的文件
- 多应用（`npm run apps`）把 env 写在清单的应用条目里；`env` 与 `serve.env` 等价（顶层优先），
  密钥用 `<VAR>_FILE` 指向项目内文件，启动器读内容注入
- 旧部署里的 `MODU_*` 环境变量仍兼容读取；新部署统一使用 `MESA_*`（两者同时存在时 MESA 优先）

## MCP 配置

MCP 已迁入 MESA Pro；基础包不含 MCP 本体。`mesa mcp` 只打印指路（安装 `mesa-pro` 后使用 `mesa-mcp`）：

```bash
mesa mcp   # → 提示使用 MESA Pro 的 mesa-mcp
```

## 安装态能力边界

本包是**纯二进制载体**，与仓库态 CLI 的边界：

- `project_build` / `project_serve` 等需要仓库态的子进程工具明确拒绝（不假成功）——本地运行请用 `mesa hub`；
- `doctor` / `catalog` / `prompt` / `grow` / `drift` / `migrate` 等工程脚手架动词不在此载体（建项目用 `mesa new`；校验与测试用 `mesa validate` / `mesa test`）；
- 运行时无 Node 依赖要求——二进制自包含（PGlite / wasm 与 workbench 壳产物已内嵌，`mesa hub` 不需要仓库里的 dist），Node 只用于执行本包的入口脚本。

## 平台支持

安装时按平台自动选择二进制包（optionalDependencies）：

| 包 | 平台 |
|---|---|
| `mesa-platform-darwin-arm64` | macOS arm64 |
| `mesa-platform-linux-x64` | Linux x64 |
| `mesa-platform-windows-x64` | Windows x64 |

不支持的平台会明确报错退出，不会假成功。平台包被跳过（`--omit=optional`）时，`mesa` 会报出修复指引。

## License

Apache-2.0
