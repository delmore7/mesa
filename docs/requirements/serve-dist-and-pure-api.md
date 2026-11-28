# `MODU_SERVE_DIST` 与「对外 API 模式」· 设计文档

> 2026-11-19（修订版）。上一版把「纯后端」做成了「有 API 就不许有页面」，这个耦合是错的。
> 本版规则：**页面托管与对外 API 是两件独立的事**，各自一个开关，任何组合都允许。

## 1. 结论：三个互不影响的开关

| 开关 | 在哪 | 作用 | 缺省 |
|---|---|---|---|
| **页面托管** | 启动参数 `MODU_SERVE_DIST`（或 `modu serve --dist`，或 `hub --dist`） | 未命中路由时是否托管 workbench 静态壳 | 不托管 |
| **对外 API** | 项目文件 `.modu/api.json`（`enabled` + `basePath`） | 是否开放 `/v1`（或自定义前缀）给第三方 | 不存在 = 不开放 |
| **脚手架形态** | `modu new --template api`（只影响生成哪些文件） | 生成纯后端骨架（不写菜单/页面/系统管理） | `app` |

> 「有没有 UI」不影响接口；「有没有接口」也不影响页面。两者可以同时开、只开一个、都开都关。

## 2. `MODU_SERVE_DIST` 精确定义

### 2.1 来源与解析

```bash
modu serve --dist ./modu-workbench/dist     # CLI 旗标（cli.ts 转成环境变量）
MODU_SERVE_DIST=/abs/path/dist modu serve   # 或者直接给环境变量
```

- 进程启动时 `path.resolve()` 成绝对路径，**进程级生效**（多应用共用一个 dist）。
- 未设置 = 不托管静态（形态 B：页面交给 hub；或形态 C：根本没有页面）。

### 2.2 生效位置：只在「未命中路由」时

```
请求 → rewriteUrl 剥 /__srv__ 前缀
     → 匹配已注册路由（/health、/api/*、对外 API、/__modu/*、/.well-known/*、/metrics、/api/attachments…）
        命中 → 直接处理（与有没有 dist 无关）
     → 对外 API 通配分派（命中 basePath 才处理，否则 callNotFound 交回下一层）
     → 都没命中 → setNotFoundHandler（静态托管的唯一入口）
```

静态层是**兜底**，不是前置拦截：配了 dist 不会改变任何接口的行为。

### 2.3 启动期校验

- `MODU_SERVE_DIST` 指向的目录**没有 `index.html`** → 打印明确错误并 `exit 1`。
  （以前会静默启动、页面全 404——这是最难查的一类故障。）

### 2.4 未命中路由的处理矩阵

`API 前缀 = {/api, /__modu, /.well-known, /metrics, /health}`：

| 条件 | 响应 |
|---|---|
| 命中已注册路由 | 正常处理（不受 dist 影响） |
| 以 API 前缀开头但没命中 | `404 {"error":"not found"}`（不吞 API 的 404） |
| 命中对外 API 的 `basePath` | 交给 `/v1` 门面处理（见 §3） |
| `P === "/"` 且**未**托管静态、项目有 `api.json` | `200` JSON 索引（`{ok, api:{…}, endpoints}`） |
| `P === "/"` 且托管静态 | `index.html`（注入 `__MODU_SERVER_URL__`、`__MODU_APP_ID__`，`no-store`） |
| 页面样子（无扩展名、无 `..`/`\`）且静态文件不存在 | SPA 回退 → `index.html` |
| 带扩展名且文件存在 | 按 MIME 返回 |
| 带扩展名但文件不存在 | `404`（**不**回 HTML，否则掩盖错误） |
| 解析出 `.map` | `404`（sourcemap 永不出网） |
| 路径含 `..` / `\` | 拒绝（防穿越） |

### 2.5 `/__srv__` 前缀剥离与 HTML 注入

- `rewriteUrl` 把 `/__srv__/api/...` 改写成 `/api/...` 再匹配路由，`/__srv__` 单独出现视作 `/`。
- 托管 `index.html` 时注入 `window.__MODU_SERVER_URL__="/__srv__"` 与单应用的 `__MODU_APP_ID__`，
  并强制 `cache-control: no-store`。
- 目的：形态 A（serve 自托管）与形态 B（hub 托管 + 反代）对前端**完全同构**，换形态不改前端。

## 3. 开启对外 API（`api.json`）

### 3.1 最小声明

```jsonc
// .modu/api.json
{
  "version": 1,
  "enabled": true,                 // 缺省 true；false = 保留声明但整块下线（503 API_DISABLED）
  "basePath": "/v1",               // 对外地址前缀，**独立于页面路由**；也可写 /api/v1
  "resources": [                   // 默认全关：没列的资源不可达
    { "name": "tasks", "group": "任务", "table": "modu_app.tasks",
      "fields": ["title", "status"],       // 字段白名单必填（"*" 是显式选择）
      "filters": ["status"], "sorts": ["title"],
      "read": true, "write": false }        // 写默认关：业务写只走命令
  ],
  "commands": [{ "id": "task.create", "name": "task-create", "group": "任务" }],
  "clients": [{ "id": "erp", "keyRef": "MODU_API_KEY_ERP", "userId": "u-api",
                "rateLimit": { "rpm": 120 } }]   // 凭据只写引用名，值在环境变量
}
```

- 存在该文件 = 开放对外 API；删除 = 关闭（不影响页面）。
- `basePath` **不得占用内部前缀**（`/api`、`/__modu`、`/.well-known`、`/metrics`、`/health`、
  `/openapi.json`），因为它们被壳与运维面占用；建议 `/v1` 或 `/api/v1`。`modu check` 会拦。

### 3.2 路由（挂载点 = `basePath`）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `{base}/health` | 免 | 探活 + 暴露面 + basePath |
| GET | `/openapi.json`（与 `{base}/openapi.json`） | 免 | OpenAPI 3.1，只描述暴露面 |
| GET | `{base}/resources` | Key | 本 client 能访问的资源与字段 |
| GET | `{base}/{resource}` | Key | `limit`/`offset`/`sort=a:desc`/`status=todo`（算子由 filters 绑定，调用方只传值；也兼容 `eq.v` 写法） |
| GET | `{base}/{resource}/{id}` | Key | 单条 |
| POST | `{base}/commands/{name}` | Key | 执行命令（复用执行器：事务/幂等/审计/状态机） |

- 所有 JSON 响应统一信封 `{ code, message, data }`：`code` = HTTP 状态，成功 `message: "Success"`；
  失败 `data: null`、`message` 以业务码开头。列表在 `data.items`（带 `total/limit/offset`），单条 `data` 直接是行。
  `/docs`（HTML）与 `/openapi.json`（规范）保持原样，不套信封。
- 鉴权：`Authorization: Bearer <key>` → `clients[].userId`（IAM 用户），复用 casbin/资源 ACL/
  字段策略/数据范围/审计。
- 写：`/v1` **只读**，直接写表一律 405（指引走命令）。
- 关闭（`enabled:false`）时 `{base}/*` 与 `/openapi.json` 全部 503，页面不受影响。

### 3.3 「独立地址」的三种做法

| 做法 | 怎么做 | 适合 |
|---|---|---|
| **同端口不同前缀**（推荐，默认） | `basePath: "/v1"` 或 `"/api/v1"` | 大多数集成：一个地址，页面与接口共存 |
| **同进程不同域名/端口**（反代） | 反代把 `api.example.com` 或 `:8443` 只转发 `{base}/*` 与 `/openapi.json`，其余 404 | 要求"接口地址与页面地址分开"的安全边界 |
| **不托管页面** | 不配 `MODU_SERVE_DIST` | 纯接口项目（没有页面可服务） |

不推荐在 `serve` 里再开第二个监听端口：会让鉴权/限流/审计/生命周期出现两套入口，
多出的那套迟早和主入口行为不一致（这是"能不做就不做"的那一类）。

## 4. 组合矩阵（页面 × 接口）

| `MODU_SERVE_DIST` | `.modu/api.json` | `/` | 页面路径 | `{base}/health` | 说明 |
|---|---|---|---|---|---|
| 无 | 无 | 404 | 404 | 404 | 纯内部 API（壳走 hub） |
| 无 | 有 | **JSON 索引** | 404 | 200 | 纯接口项目 |
| 有 | 无 | HTML | SPA 回退 | 404 | 纯页面项目（内部 API 仍有） |
| **有** | **有** | HTML | SPA 回退 | **200** | UI + 对外 API 同时开（推荐组合之一） |
| 有 | 有（`enabled:false`） | HTML | SPA 回退 | 503 | 接口临时下线，页面照常 |
| 有（坏目录） | 任意 | — | — | — | 启动失败（缺 `index.html`） |

## 5. 与 `modu hub` 的分工

| | `serve --dist`（形态 A） | `hub --dist`（形态 B） |
|---|---|---|
| 静态文件 | serve 自己托管 | hub 托管 |
| `/__srv__` | serve 自己剥离 | hub 反代 |
| 端口 | 一个 | 两个 |
| 对外 API | 与页面同端口、不同前缀 | 仍在 serve 的 `basePath` 上（hub 可只反代 API） |
| 适合 | 单容器交付 | 前端独立发布、开发态 |

共同纪律：`staticFiles.ts` 的同一份解析与 `.map` 拒绝，不允许两套语义。

## 6. 安全边界

1. **静态层不是权限边界**：壳是同源页面，能访问所有 `/api/*`；边界是 JWT/IAM/API Key。
2. **对外暴露面收敛**：对外只应放行 `{base}/*` 与 `/openapi.json`；`/api/*`（内部协议）、
   `/__modu/config`、`/metrics`、`/api/apps` 建议反代屏蔽。
3. `.map` 永不出网（构建侧已关，静态层再拦一次）。
4. `/` 的 JSON 索引只暴露项目 id、basePath、端点清单，无凭据、无内部配置。
5. 非回环监听（`MODU_BIND_HOST`）会告警。
6. API Key 只存 env（`keyRef`），`api.json` 进 git 不含明文。

## 7. 运维与排查

启动日志：

```
[modu-server] listening http://127.0.0.1:5190（应用: erp-api；来源: MODU_PROJECT_DIR=…；认证: JWT）
[modu-server] 静态托管（形态 A）：/path/dist（页面与 API 同端口，前端注入 /__srv__）   # 配了 dist 才有
```

`/health` 分别报告两个开关：

```json
{ "serve": { "static": "/path/dist", "api": { "basePath": "/v1", "enabled": true } } }
```

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面全 404 | dist 目录没有 `index.html` | 启动会直接报错退出；检查构建产物 |
| `/` 回 JSON 而不是页面 | 没配 dist（但项目有 api.json） | 预期行为；要页面就配 dist |
| `{base}/*` 全 503 | `api.json#enabled=false` | 改回 true 或删除该字段 |
| `{base}/health` 404 | basePath 与声明不一致 | 看 `/health.serve.api.basePath` |
| 改 basePath 后 404 | 服务未重启（路由在启动时装配） | 重启 serve |
| 接口返回 HTML | 反代把 `{base}/*` 也转给了静态站点 | 反代规则里 API 前缀指向 serve |

## 8. 实现现状与后续

**已实现（`serve`）**

| 项 | 位置 |
|---|---|
| 静态托管与 API 完全解耦（不再有「纯后端项目忽略 dist」） | `main.ts` |
| 启动校验 `index.html`（缺失 → exit 1） | `main.ts` |
| 对外 API 通配分派：`basePath` 动态生效，未命中 `callNotFound()` 交回静态/404 | `main.ts` + `apiV1.ts` |
| `api.json#enabled` 总开关（关闭 → `{base}/*` 与 `/openapi.json` 全 503） | `apiV1.ts` |
| `basePath` 校验（内部前缀不可占、不以 `/` 结尾） | `core/api/spec.ts` |
| `/health.serve = { static, api:{basePath,enabled} }` | `main.ts` |
| `modu new --template api`（只决定生成文件，不写 `mode`） | `core/workspace/scaffold.ts` |
| `api.json` 全量校验 + `modu check` 的 api 段 | `core/api/spec.ts`、`modu-server/src/check.ts` |
| `verify:api` 24 项（含真实起站：UI+API 共存、静态资源、SPA、health 双开关、坏 dist 退出非 0） | `scripts/verify-api.ts` |

**后续（按需）**

1. 静态资源长缓存（`assets/*` immutable，Vite 产物带哈希）。
2. CSP 头（自托管静态可加 `default-src 'self'`）。
3. 多应用下的对外 API 前缀（当前 `/v1` 只服务单应用；多应用需 `/api/app/<id>/…` 语义，未做）。
4. 独立监听端口的 API（§3.3 已说明为何暂不做）。

## 9. 验收（可直接照跑）

```bash
# 纯后端骨架（没有页面文件）
modu new --dir /tmp/api1 --id api1 --title API --template api
modu check --project /tmp/api1

# UI + API 同时开：配 dist 出页面，同时有 /v1
mkdir -p /tmp/d/assets && echo '<html></html>' > /tmp/d/index.html
MODU_PROJECT_DIR=/tmp/api1 MODU_SERVE_DIST=/tmp/d K=k modu serve &
curl -s localhost:5190/            | head -c 40     # → <!doctype html>（页面在）
curl -s localhost:5190/v1/health   | head -c 40     # → {"ok":true,...}（接口在）
curl -s localhost:5190/health | grep -o '"serve":{[^}]*}[^}]*}'   # → static + api 双开关

# 自定义地址：basePath: "/api/v1" → 重启后
curl -s localhost:5190/api/v1/health | head -c 40    # → ok
curl -s localhost:5190/v1/health                     # → 404（旧前缀不再应答）

# 关闭对外接口：enabled=false → 重启后
curl -s -o /dev/null -w '%{http_code}\n' localhost:5190/api/v1/health   # → 503
curl -s -o /dev/null -w '%{http_code}\n' localhost:5190/                # → 200（页面不受影响）

# 错误 dist：启动即失败
MODU_PROJECT_DIR=/tmp/api1 MODU_SERVE_DIST=/tmp/nope modu serve; echo $?  # → 1
```

## 10. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-11-19（修订） | **撤销**「`mode:"api"` 忽略 `MODU_SERVE_DIST`」的错误耦合：页面与 API 各自独立开关；删除 manifest 的 `mode` 字段；新增 `api.json#enabled`、`basePath` 校验与动态挂载（`callNotFound` 回退）；`/health.serve` 改为 `{static, api}`；`verify:api` 扩到 24 项 |
| 2026-11-19 | 首次实现：`mode:"api"`、忽略 dist、启动校验、`/` JSON 索引（后被修订） |
| 更早 | 形态 A：`serve --dist` 静态托管 + SPA 回退 + `/__srv__` 剥离 + `.map` 拒绝 |
