# 评估：分布式多应用 —— 前端绑定 serve 实例 + 应用间通讯

> 状态：🟢 **平台侧 S1–S4 全部落地；仅剩应用侧 S5（规则 MBEL 化）**（2026-11-01 第六轮）
> 被评估提案：`trend/.modu/proposals/requirements/req-20261101-distributed-app-binding.json`（应用侧 trend 提交，位于另一个仓库，故不在此处做相对链接）
> 关联：[app-integration-boundary.md](app-integration-boundary.md)（铁律 10）· [server-runtime.md](server-runtime.md) · [deployment.md](deployment.md) · [multi-app-and-real-tables-evaluation.md](multi-app-and-real-tables-evaluation.md)

---

## 0. 结论（一句话）

**「多应用」在本轮被纠正为「分布式多应用」；此前评的进程内多应用不是同一件事。**
本轮只做了 P0 的两条硬阻塞（前端绑定 + 命令通道）和落地时发现的 CORS 缺口，全部带门禁；
P1 的跨应用命令互通、服务身份、应用清单仍未开始，且**配置源与后端绑定仍是两套参数**——这是下一轮最卡的点。

---

## 1. 概念纠偏（为什么上一轮结论不能复用）

| | 进程内多应用（上一提案 §2.1–§2.4） | 分布式多应用（本提案） |
|---|---|---|
| 部署 | 一个 `serve` 进程挂 N 个 app | 每 app 一套 `serve`，可跨主机/端口 |
| 路由 | `/api/app/<id>/…` 单端口前缀 | 每个实例一个 base URL |
| 前端如何找到后端 | 同源即可 | 必须显式绑定（`?server=` / 注入 / 构建期） |
| 应用之间 | 同进程直接调 | 网络 + 身份 + 审计 |

上一提案的 6 项接受只解决了同机形态；本提案把「前端绑定」与「互通」当成独立能力评。

---

## 2. 本轮修复（P0，带门禁）

### 2.1 前端绑定：`?server=` 优先序 + 真正接线

- **修复**：`packages/core/src/server/config.ts`
  - 新增纯函数 `resolveServerUrl()`：`?server=` > `window.__MODU_SERVER_URL__` > `VITE_MODU_SERVER_URL` > 同源；
  - `?app=` 解析为应用标识（与项目 id 分离），缺省 `null`（单应用兼容）；
  - 新增 `getServerBinding()`，暴露 `{url, appId, source}` 供自检/排障。
- **根因**：`initServerConnection()` 此前**全仓无调用点**（死代码），`configuredUrl` 恒空 → 登录页与 proxy 数据源打相对路径。
- **接线**：`packages/core/src/config/bootstrap.ts` 在读取配置前调用；连上时打印绑定来源。
- **发布产物**：`scripts/project-build.mjs` 支持 `--server=<url>`（或 `MODU_SERVER_URL`），内联 `window.__MODU_SERVER_URL__`；缺省不注入，纯静态行为不变。`release.json` 记 `server` 字段便于运维核对。
- **服务端自检**：`/health` 增 `appId`（单应用=该 id，多应用=null）、`appCount`、`version`、`logic{rules,commands,integrations}`；不回绝对路径、不回密钥。
- 门禁：`verify:binding` 21 项（优先序/去尾斜杠/appId/未连接零请求/请求形状/错误语义）；`verify:apps` 增 4 项 `/health` 断言。

### 2.2 命令通道：workbench 的 `command.invoke` 真能到达服务端

- **修复**：新增 `packages/core/src/server/command.ts`，`createServerCommandRunner()` → `POST {server}/api/cmd/<name>`，带 `Bearer`，body `{input, source:"ui"}`。
- **接线**：`modu-workbench/src/routes.tsx` 把 runner 传给 `SpecPageHost`（此前 workbench 一律不注入，运行期「零副作用失败」）。
- **错误语义**（不静默、不折成业务失败）：`SERVER_NOT_CONFIGURED`（纯浏览器模式，零请求）、`UNAUTHORIZED`（401 且清 token）、业务拒绝保留服务端 `code/message`、`HTTP_<status>`（响应不是约定形状）、`SERVER_UNREACHABLE`。
- **不自动重试**：命令可能扣费/写库；自动重试只属于 outbox。
- 门禁：`verify:binding` 覆盖上列五类；`verify:logic` 的「未注入 runCommand → 零副作用」断言不受影响。

### 2.3 跨源（落地时才暴露的 P0 缺口）

- **事实**：前端在 hub/静态站（如 `:3305`），数据与命令在 `serve`（如 `:3300`）——浏览器会拦，**此前服务端没有 CORS**，绑定做通了请求也过不去。
- **修复**：`modu-server/src/main.ts` 增 `MODU_CORS_ORIGINS` 白名单（逗号分隔）：
  - 只回显命中白名单的 `Origin`，**不用 `*`**；缺省空白名单 = 不输出任何 CORS 头（同源部署零变化）；
  - 预检 `OPTIONS` → `204` + 允许 `authorization,content-type,x-modu-actor`；
  - 门禁：`verify:apps` 增 4 项（预检 204/回显 Origin、允许 authorization、白名单普通请求带 ACAO、非白名单不回 ACAO）。

### 2.4 顺手修掉的两个门禁缺陷（不是新能力，但门禁本来是红的）

- **示例项目缺 manifest**：`examples/water-quality/.modu/` 没有 `project.json`，而多应用启动器要求每个应用目录都有
  ——`verify:server` 在「源码态启动」这一步直接失败。补了一份 `auth:"none"` 的演示 manifest。
- **独立分发用例的三实例抢同一个 PGlite dataDir**：`verify:server` 同时跑源码态、产物态、独立目录态三个进程，
  共用 `<项目>/.modu/.data`（PGlite 单写）→ 第三个 `Aborted()`。改为先停前两个（等退出，5s 兜底）再起独立目录实例。
  顺带确认：单独启动产物 `modu.mjs` 时 `/health` 正确返回 `appId/version`，产物本身没问题。

### 2.5 P0 收尾：一个参数就够（配置源自洽）

- `serve` 新增 `GET /__modu/config`，与 hub 共用 `projectConfig.ts`（同一份快照、同一套纪律：只读、loopback Origin、无凭据）；
- 前端 `resolveConfigEndpoint()` 优先序改为 `?hub=` > `?server=` > `?project=`（同源）；
- 结果：`?project=trend&server=http://127.0.0.1:3300` 同时拿到配置与后端，不再需要 `?hub=`；
- 门禁：`verify:binding` 26（+5）、`verify:apps` 40（+2）。

### 2.6 S1 认证入口：401 可见、免登录档自动进登录页

- **401 变成可观察状态**：新增 `packages/core/src/server/authState.ts`（单一状态源，React `useSyncExternalStore`）。
  `proxyProvider`（数据读）与 `server/command.ts`（命令写）在 401 时上报、任一成功响应清除。
- **外壳横幅**：`AppLayout` 在「server 模式 + 需要登录」时显示 `Alert`（原因 + 「去登录」按钮 → `#/login`），
  不再让用户面对「空表 / 点了没反应」。
- **免登录档自动进登录页**：`auth:"none"` 只放行 IAM 门，serve 仍要 JWT；workbench 在 server 模式且无 token 时
  自动跳 `#/login`（非 none 档仍由 IAM 门禁处理，不掺和）。
- 门禁：`verify:binding` 31 项（+5：401 标记/原因/成功清除/幂等）；`verify:shell` 34 项保持不变。

### 2.7 S4 运维面：运维只认 id/版本，不认路径

- `GET /api/apps`：**去掉绝对路径 `dir`**，改为 `id + projectId + version + commands/schedules/rules/integrations`。
- `GET /health`：`project`（绝对路径）→ `projectId`；前端/脚本认 `appId + projectId + version` 即可定位实例。
- `modu apps status`：按状态文件并发探活（hub 查 `/healthz`、serve 查 `/health`，1.5s 超时），
  输出「健康 / 版本 / 项目 id / 地址」；`--json` 带 `health` 字段；不可达如实写原因，不吞。
- 启动器支持 `MODU_BIN=<二进制>`：交付态优先跑二进制，缺省回落 `node cli.ts`（开发态等价入口）。
- 门禁：`verify:apps` 43 项（+2 探活可达/带 projectId+version，+1 不再回绝对路径）。

### 2.8 本版发布物（S4 同批）

- `npm run build:binary` → `modu-server/dist/bin/modu-darwin-arm64`（80.5 MB，wasm/data 内嵌）；
- `npm run verify:binary`：8/8 全绿（单文件启动、/health 命令清单、/api/logic/bundle、未知命令 422、
  hub 子命令、`/__modu/config`）；
- 启动器以 `MODU_BIN=<该二进制>` 实跑验证：进程确实是二进制、`status` 显示 `健康 ok / 版本 / 项目 id`；
- MCP 服务已重启（Host 重新拉起 stdio 进程，工具清单 20 个）。

### 2.9 S2 多应用路由：appId 贯穿数据 / 命令 / 配置

- 前端：`configureProxyServer({ serverUrl, appId })` → 数据前缀 `/api/app/<id>/data`、命令前缀 `/api/app/<id>/cmd`；
  单应用（无 appId）保持 `/api/data`、`/api/cmd` —— **零回归**。
- 绑定来源：`?app=<id>`（已在 P0 解析）；`?server=…&app=trend` 一个组合即可。
- 配置：`resolveConfigEndpoint` 在 `?server=` + `?app=` 时取 `/api/app/<id>/__modu/config`；`?hub=`（静态壳）不套前缀。
- 服务端：新增 `GET /api/app/:appId/__modu/config`（仍只认 loopback Origin；未知 appId → 404 + 清单）。
- 门禁：`verify:binding` 38 项（+7：两条前缀 / 命令前缀 / 配置前缀 / hub 不套前缀）、`verify:multi-app` 24 项不变。

### 2.10 S3 应用间命令互通：清单 + 服务身份 + traceId

- **清单** `.modu/apps.json`（项目级）：`{ apps: [{ id, baseUrl, outbound:{tokenRef}, inbound:{tokenRef, allowCommands} }] }`；
  形状错（重复 id / 非 http(s) URL / allowCommands 非数组）→ **启动失败**，不半启动。
- **服务身份（入站）**：Bearer 命中 inbound 令牌 → actor `service:<peer>`；命令必须在 `allowCommands` 内，否则 403；
  常量时间比较；用户 JWT 路径不受影响。授权在路由层完成后，执行器对 `service:` 前缀放行（不用伪造 IAM 用户）。
- **出站**：集成 `kind:"app"`（`app` + `command`）→ `POST {peer}/api/cmd/<command>`，带 `Bearer` 与 `x-modu-trace`；
  对端回显同一 trace，响应体带 `traceId` 供两端对账。
- **失败语义**：对端未声明 / 令牌未解析（绝不发空 token，零请求）/ 业务拒绝（http_error）/ 超时（timeout）。
- 门禁：新增 `verify:peers` 21 项；`verify:apps` 47 项（+4：服务令牌放行、trace 回显、未授权命令 403、错误令牌不放行）。

---

## 3. 复核（本轮实跑）

| 门禁 | 结果 |
|---|---|
| `npm run typecheck`（全仓） | ✅ 0 错误 |
| `npm run check:boundaries -- --strict` | ✅ 0 违规 |
| `npm run verify:apps` | ✅ 47/47（+ 服务身份 4） |
| `npm run verify:binding` | ✅ 38/38 |
| `npm run verify:peers` | ✅ 21/21（新增） |
| `npm run verify:multi-app` | ✅ 24/24 |
| `npm run verify:hub` | ✅ 21/21 |
| `npm run verify:release` | ✅ 22/22（含 `--server` 手工验收：注入与缺省两态都核对） |
| `npm run verify:server` | ✅ 13/13（本轮由红转绿：示例 manifest + 用例串行化） |
| `npm run verify:shell` | ✅ 34/34（AppLayout 加横幅后无回归） |
| `npm run verify:binary` | ✅ 8/8（本版二进制；跨平台 2 个缺席如实标注） |

---

## 4. 仍然最卡的（第二轮评估）

### 4.1 配置源 ≠ 绑定源 —— ✅ 已关闭（2026-11-01 第二轮收尾）

**修复**：
- `serve` 新增 `GET /__modu/config`（与 hub 共用 `modu-server/src/projectConfig.ts`，同一份快照、同一套
  「只读 / 只认 loopback Origin / 不含凭据」纪律）；多应用进程返回 400 + 应用清单，不猜。
- 前端 `resolveConfigEndpoint()`：`?hub=` > **`?server=`** > `?project=`（同源）> 不进入项目模式。
  所以分开部署只需 `?project=x&server=http://serve:3300`，配置与数据/命令同源。
- 门禁：`verify:binding` 26 项（新增 5 条端点优先序）；`verify:apps` 40 项（新增 serve 配置 + 非本机 Origin 403）。

**残留**：跨源取配置仍需 `MODU_CORS_ORIGINS` 放行（部署配置，不是代码）。

### 4.2 认证入口 —— ✅ 已关闭（S1，2026-11-01）

见 §2.6：401 标记 → 外壳横幅（去登录）→ 免登录档自动跳 `#/login`。
残留：登录成功后不会自动回跳原页面（仍在 `#/login` 的 onSuccess 里回首页）；如需「回跳原路径」归入 S2 之前的打磨项。

### 4.3 同进程多应用 × 远程绑定 —— ✅ 已关闭（S2，2026-11-01）

见 §2.9：`?app=` → `/api/app/<id>/{data,cmd,__modu/config}`；无 appId 时保持旧路径。
验收方式：`verify:binding` 的路由前缀断言 + `verify:multi-app` 的进程内隔离 24 项。

### 4.4 应用间命令互通 —— ✅ 已关闭（S3，2026-11-01）

见 §2.10。残留（下一轮候选）：
- outbox 投递器仍未在 `serve` 启动时挂载（`OutboxWorker` 只有定义与测试注入），所以「事件级」跨应用还只能靠同步 `call`；
- 服务身份的 `allowCommands` 目前是「整条命令」，没有按 input 做参数级约束；
- 入站服务调用不写独立 trace 列（审计记 `actor=service:<peer>`，trace 走响应头 + 日志）。

### 4.5 管理面 —— ✅ 已关闭（S4，2026-11-01）

见 §2.7：`/api/apps` 与 `/health` 不再回绝对路径；`modu apps status` 直接给健康/版本/项目 id；启动器支持 `MODU_BIN`。
残留：`/api/apps` 无鉴权（只绑 127.0.0.1，本地运维可接受；跨机暴露时需前置代理）。

### 4.6 S5 应用侧（规则 MBEL 化）—— 已离线验证，转应用侧提案

**平台侧不改代码**（内核与检查器已就绪），工作全部归应用侧。离线验证已完成（2026-11-01，零 API）：

| 项 | 结果 |
|---|---|
| UDF 宏展开内联后过平台定义期检查 | **65/65** |
| 与种子裁决（5724 条可比）对拍 | 5646 一致（98.64%），0 计算失败 |
| 剔除「种子早于口径变更」「prev 跨空档」后的可比子集 | **2403/2403 = 100%** |
| 差异归因 | 62 条口径演进（10-27 广义 / 10-29 温度腿）+ 16 条种子缺 prev 历史，无一例内核错误 |

产物：应用侧报告 `trend/_retired/mbel-migration-report.md`、脚本 `trend/_retired/scripts/verify-mbel-migration.mjs`；
应用侧提案 `trend/.modu/proposals/requirements/req-20261101-rules-mbel-migration.json`（生成器 / 子句取舍 / 基线重算 / 计算命令与调度 / 验收）。

---

## 5. 阶段总表

| 阶段 | 内容 | 规模 | 依赖 |
|---|---|---|---|
| ~~**S1**~~ | ~~认证入口：401 提示条 + 自动进登录页~~ **✅ 已完成** | — | — |
| ~~**S2**~~ | ~~proxy 带 appId：`/api/app/<id>/{data,cmd,__modu/config}` + 前端透传~~ **✅ 已完成** | — | — |
| ~~**S3**~~ | ~~应用间命令互通：`apps.json` 清单、服务身份、`kind:"app"` 集成、traceId~~ **✅ 已完成** | — | — |
| ~~**S4**~~ | ~~运维面：去绝对路径 / `apps status` / `MODU_BIN`~~ **✅ 已完成** | — | — |
| **S5**（应用侧） | trend 规则 MBEL 化：65 条规则 / 32 个 UDF 内联改写，用 6019 条种子裁决对拍 | 中（1–2 天） | 无 |

**平台侧四轮已全部完成（S1–S4）**，只剩应用侧 S5（trend 规则 MBEL 化）。
S3 的实现细节见 §2.10；下一轮候选（outbox 挂载、参数级授权、审计 trace 列）已列在 §4.4 残留。
