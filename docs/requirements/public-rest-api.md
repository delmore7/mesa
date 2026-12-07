# 对外 REST API（第三方集成）· 方案与计划

> 2026-11-19 · 提案。目标：**不依赖 workbench / hub**，只跑 `modu serve` 就能把项目里声明的业务
> 暴露成稳定的 REST 接口给第三方集成；业务模型仍由 **MCP**（modu-studio）定义，定义完再声明
> 「哪些资源/命令以什么字段对外」。

## 0. 一句话结论

**不新建数据协议，也不新建权限系统**：在 `modu serve` 上挂一层 `/v1` 门面（约 200–300 行），
鉴权用「API Key → IAM 用户」映射，暴露面用 `.modu/api.json` 白名单，字段裁剪复用已有的
IAM 字段策略，写路径只允许命令，文档由 `.modu` 配置生成 OpenAPI。

被否掉的方案写在 §7（为什么不直接暴露 `/api/data`、为什么不做 OAuth2、为什么不上 GraphQL）。

## 1. 现状盘点（先说清楚哪些已经有了）

| 能力 | 现状 | 结论 |
|---|---|---|
| 读数据 | `GET /api/data/:ds/:resource`（refine 协议：`range`/`sort`/`filter`/`count`，`Content-Range` 回头） | ✅ 复用底层 `proxy.read`，但**不直接对外**（参数是内部协议） |
| 写数据 | `POST/PATCH/DELETE /api/data/...` | ⚠️ 对外默认关闭（写通道纪律：业务写只能走命令） |
| 命令 | `POST /api/cmd/:command`，支持 `idempotentBy` 幂等 | ✅ 复用执行器 |
| 入向事件 | `POST /api/hooks/:hook`：Bearer `tokenRef` / HMAC 验签 / `dedupeBy` / `upsert` | ✅ 已可用（第三方推事件给 modu） |
| 出向事件 | `integrations.json#events` → outbox（至少一次 + 指数退避 + 死信） | ✅ 已可用（modu 推事件给第三方） |
| 权限 | casbin 权限码、资源 ACL（`resourceAllowed`）、**字段策略（`fieldPolicyFor` → hidden 列自动裁剪）**、数据范围（`scopeConditions`：self/own_org/tenant） | ✅ 全部复用，不需要第二套 |
| 身份 | JWT（人工登录）+ `.modu/apps.json` 服务令牌（仅应用间、仅命令） | ❌ **没有面向第三方的机器凭据** |
| 对外契约 | 无版本前缀、无 OpenAPI、无「暴露面」声明 | ❌ 本方案要补的三件 |
| 限流 | 无（只有反代层可做） | ❌ 补最小实现 |
| 审计 | 命令审计带 `source`；数据面有访问日志 | ⚠️ 需带 client 标识 |

**关键发现**：字段裁剪、资源 ACL、行级数据范围在 IAM 里全都实现了（`dataProxy.ts:1033` 起按
`fieldPolicyFor === "hidden"` 裁剪，聚合与 embed 连接键也覆盖）。所以本方案**不重造**这些，
只把它们接到一个机器身份上。

## 1.5 对外 API 怎么开（已落地）

**一个开关：`.modu/api.json` 存在即开放**，与有没有页面完全无关。

- 地址：`api.json#basePath`（缺省 `/v1`，可写 `/api/v1`；不得占用内部前缀 `/api`、`/metrics` 等）
- 总开关：`api.json#enabled`（false = 保留声明但整块 503）
- 页面：由启动参数 `MODU_SERVE_DIST` 决定；两者互不影响（详见 [serve-dist-and-pure-api.md](serve-dist-and-pure-api.md)）
- 脚手架：`modu new --template api` 只是**不生成**菜单/页面/系统管理，不改变运行期行为

已实现的安全语义：默认全关（没写进 api.json 的资源/命令不可达）、字段白名单必填、
写只走命令、API Key 只在环境变量、限流令牌桶、`/v1` 只读。
门禁 `verify:api`（24 项）覆盖骨架、api.json 校验与真实起站行为。

**已实现聚合发布**：`bundles`（主实体 + 从实体，1+K 次查询，字段各自白名单，缺权即 403）。

**还没做的**（按 §8 计划）：MCP 工具 `api_set` 等、`modu api client create`、多应用下的对外前缀。

## 2. 推荐架构

```
第三方系统
  │  Authorization: Bearer <API Key>
  ▼
反代（nginx/caddy，TLS + 可选 IP 白名单）
  ▼
modu serve ── /v1/* 门面 ──┬─→ 认证：api.json → IAM userId（service user）
                           ├─→ 读：proxy.read(userId, ds, resource, …)   ← 复用 ACL/字段策略/数据范围
                           ├─→ 写：executor.invoke(command, input, …)    ← 复用权限/幂等/审计/事务
                           └─→ /openapi.json 由 api.json + models.json 生成
```

**没有 hub 参与**：`/v1` 由 `serve` 直接提供，第三方只需要一个地址；`hub` 仍是内部工作台的可选项。

## 3. 凭据：API Key → IAM 用户（不新增权限系统）

`.modu/api.json`（新增文件，与 `iam.json` 同一条纪律：**密钥值只写引用名**）：

```json
{
  "version": 1,
  "clients": [
    {
      "id": "erp-connector",
      "name": "ERP 对接（只读报价单 + 触发发送）",
      "keyRef": "MODU_API_KEY_ERP",        // ← env 引用名，值从环境注入
      "userId": "u-erp",                  // ← IAM 用户（用角色/ACL/字段策略给它授权）
      "enabled": true,
      "rateLimit": { "rpm": 120 },
      "expose": {
        "resources": [
          { "resource": "modu_app.quotes",
            "fields": ["no", "title", "amount", "status", "sent_at"] }
        ],
        "commands": ["quote.send"]
      },
      "note": "只读 + 一个命令；不给删除、不给直接写表"
    }
  ]
}
```

设计要点：

1. **身份落到 IAM 用户**（`u-erp` + 一个 `r-api-erp` 角色）。这样 `allow()`、`resourceAllowed()`、
   `fieldPolicyFor()`、`scopeConditions()` **一行都不改**就能用；审计里也是真实主体（`api:erp-connector → u-erp`）。
2. **`expose` 是第二道闸**（defense in depth）：即使角色被多授了权限，这个 client 也只能碰白名单里的资源与命令。
   `fields` 白名单是**对外字段清单**（默认拒绝，必须显式列出；要全字段就写 `"*"`，逼配置者做决定）。
3. **读默认开、写默认关**：`resources[].write` 缺省 `false`。第三方要写业务，必须暴露**命令**——
   与「写通道唯一」一致（事务/幂等/审计/状态机都在命令里，绕过它等于绕过全部治理）。
4. **密钥轮换**：换 env 值 + 重启（P0 接受）；`enabled: false` 立即断（P1 支持热重载）。
   密钥只存 env，`api.json` 进 git，不落明文。
5. **服务用户不需要口令**：`modu api client create` 同时建 IAM 用户（`status: "service"`，不允许登录）+ 角色 + api.json 条目。

## 4. 对外契约（`/v1`）

### 4.1 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/health` | 信封 `data` = `{ ok, version, project, … }`，不需要鉴权（探活） |
| GET | `/v1/resources` | 信封 `data.items` = 本 client 可访问的资源与字段（发现用） |
| GET | `/v1/{resource}` | 列表：`limit`（≤200，默认 50）、`page`（1 起始页码）、`offset`、`sort=field:asc,field2:desc`、`<字段>=值`（算子由 `api.json` 的 filters 绑定，见 §4.2） |
| GET | `/v1/{resource}/{主键}` | 单条；路径参数名跟随 `api.json#idField`（缺省 `id`，业务键就写 `no`） |
| GET | `/v1/{bundle}` | **聚合读**：主实体 + 从实体一次返回（订单 + 明细 + 物流），见 §4.4 |
| GET | `/v1/{bundle}/{主键}` | 聚合读单条（路径参数名同样跟随 `idField`） |
| POST | `/v1/commands/{command}` | 执行命令；`Idempotency-Key` 头可选：**仅当命令声明了 `idempotentBy`** 时生效，参与缓存键（同一键的重复调用返回首次 runId） |

多应用（`MODU_APPS`）时对外接口挂在 **`/api/app/<appId>{basePath}/…`**（与 `/api/data` 的多应用约定一致）；
单应用仍用裸 `{basePath}/…`。跨应用用错 key → 401（key 只对声明它的那个应用有效）。
| GET | `/openapi.json` | OpenAPI 3.1（只描述本项目的暴露面；按 client 过滤的版本放 `/v1/openapi.json`） |
| GET | `/docs`（与 `{base}/docs`） | **可视化文档页**：Swagger UI 渲染 `{base}/openapi.json`，免鉴权、带 try-it-out |

`{resource}` 用**逻辑名**：`quotes`（映射到 `modu_app.quotes`）。为什么不暴露 `modu_app.quotes` 全名：
schema 是内部实现细节，改名不该破坏外部契约；映射表就是 `expose.resources[].resource`。

`GET /v1/resources` 的 `filters` 返回**归一化后的绑定** `[{ "field": "status", "operator": "eq" }]`，
`idField` 返回单条接口的路径参数名（缺省 `id`）：对接方按它决定能传哪些查询键、怎么拼单条地址，
不需要读内部配置。

**文档分组**：`resources` / `bundles` / `commands` 条目都可写 `group`（缺省 `resources` / `commands`），
生成 OpenAPI 时映射为 `tags`——Swagger UI 与内置离线渲染器都按它分组，组顺序 = `api.json` 声明顺序。
接口不再平铺成一份；写业务模块名（如 `"group": "采样管理"`），资源与命令可以共组。
分组说明写 `groups`（`{ "采样管理": "采样计划、采样单与样品瓶" }`），进 `tags[].description`。

**平台固定接口也进文档**：`{base}/health`（探活，免鉴权）与 `{base}/resources`（发现）由生成器固定写入，
对接方不必靠口头约定猜地址与响应形状。

### 4.2 响应与控制

所有 JSON 接口（含命令与探活）统一一个信封：

```jsonc
// 成功（所有 2xx 同形）
{ "code": 200, "message": "Success",
  "data": { "items": [ { "no": "Q-1", "title": "一期", "amount": "120000.00", "status": "sent" } ],
            "total": 42, "limit": 50, "offset": 0 } }

// 单条：data 直接是行
{ "code": 200, "message": "Success", "data": { "no": "Q-1", "title": "一期", … } }

// 命令：data = 命令结果（ok/runId/data/error/durationMs/replay）
{ "code": 200, "message": "Success", "data": { "ok": true, "runId": "run-…", "durationMs": 12 } }

// 失败（所有非 2xx 同形；message 以业务码开头，便于日志检索）
{ "code": 403, "message": "FORBIDDEN：缺少权限码：modu.resource.modu_app.quotes.read", "data": null }
```

- `code` **恒等于 HTTP 状态码**（成功 200）；判成功用 HTTP 状态，`data` 只在成功时非空。
- 列表一律 `data.items + total/limit/offset`；单条 `data` 直接是行，不再套第二层。
- 用 `page` 请求时，`data` 额外回显 `page`，其中的 `offset` 是**换算后**的值（便于对账）；
  走 `offset` 的请求响应形状不变，不含 `page` 字段。
- **例外（不套信封）**：`/docs`（HTML 文档页）与 `/openapi.json`（OpenAPI 规范）——它们是给浏览器与工具直接消费的，
  套信封会让 Swagger UI / SDK 生成器解析失败。

- 金额等 `decimal` 一律**字符串**进出（与平台内部一致，不丢精度）。
- **过滤算子由配置绑定，调用方只传值**：`"filters": ["status", { "field": "amount", "operator": "gte" }]`
  → `?status=sent&amount=100`。字符串写法 = 等于（存量配置零改动）；支持
  `eq/neq/gt/gte/lt/lte/like/ilike/in`（`in` 的值用逗号分隔）。
  接口面因此**收窄但明确**：能查哪些字段、每个字段什么算子，全在配置里。
- **文档只写业务语义**：OpenAPI 参数说明写成「按『状态』筛选：等于」这种对接方看得懂的话，
  **不出现内部查询语法、配置文件名或实现名词**。需要提兼容写法时只说「值也可写成 `eq.值`」，
  不解释它是什么、由谁翻译。
- **兼容写法仍接受**：值自带算子（如 `?status=eq.sent`）时原样接受——存量对接方零改动；
  两条路径并存，互不影响。
- 未在 `api.json#filters` 声明的字段**一律 400**（不静默忽略：忽略过滤条件 = 以为过滤了却拿回全表）。
- `total` 总在 `meta` 里（无需 `count=true`）。
- 分页两种写法，**`page` 与 `offset` 等价互通**（不用游标：P0 数据量在本平台是「项目级」，游标收益不足以抵消复杂度）。
  - `?page=1&limit=20` = `?offset=0&limit=20`；`?page=2&limit=20` = `?offset=20&limit=20`
    （1 起始页码，`offset = (page - 1) × limit`）；
  - 两者同传时 **`page` 优先**，`offset` 被忽略，不报 400（调用方常常新旧两套都发）；
  - `page` 只收正整数，`page=abc` / `page=0` / `page=-1` / `page=` → `400 PAGE_INVALID`（不静默当首页：
    静默会让人以为翻到了指定页、实际拿到第一页）；
  - `offset` 保持原语义（非数字回落 0、负数夹到 0），新增 `page` 不改老调用方行为；
  - 页码越界（`(page - 1) × limit ≥ total`）返回 `items: []` + 真实 `total`，与越界的 `offset` 一致。
- 所有响应带 `x-modu-trace`（回给调用方，便于与我方审计对账）。

### 4.3 限流

`rateLimit.rpm` → 进程内令牌桶，超限 `429` + `Retry-After` + `x-ratelimit-*` 头。
单实例内存计数（`ponytail:` 多实例部署时各算各的，先够用；需要全局配额时接 Redis 或放到反代）。

### 4.3.1 可视化文档页（`/docs`）

`GET /docs`（以及 `{base}/docs`）返回自包含 HTML，用 Swagger UI 渲染同一个 `openapi.json`：
按资源/聚合/命令分组、参数表、示例、**Try it out**（可贴 API Key 直接调）。

- **渲染器不打进二进制**：默认从 `https://unpkg.com/swagger-ui-dist@5` 加载；内网/离线用
  `MODU_API_DOCS_CDN=<镜像基址>` 指向自建副本（页面只把 spec URL 交给渲染器，不用重建前端）。
- **CDN 全挂也不白屏**：页面自带一个零依赖的**内置渲染器**（端点列表 + 参数 + 试调），
  CDN 三个源都取不到时自动切换，并在顶部说明「离线模式」与 `MODU_API_DOCS_CDN` 的用法。
- 免鉴权；`enabled:false` 时 `/docs` 与 `/openapi.json` 一起 503；无 `api.json` 时 404。
- 只渲染**暴露面**（与 `/openapi.json` 同一份；未暴露的资源/命令不出现）。

### 4.4 聚合发布（bundle）：多个关联实体打包成一个对外资源

订单不是一个字段包，它天然是「订单头 + 明细 + 物流」。`api.json#bundles` 让这种聚合
**一次请求**取回，而不是让对接方自己拼三次（也避免他们拿着 id 去猜我们的内部接口）。

```jsonc
"bundles": [{
  "name": "orders",                       // 对外路径：/v1/orders
  "table": "modu_app.orders",             // 主实体
  "fields": ["no", "status", "amount"],   // 主实体白名单（必填）
  "filters": ["status", { "field": "amount", "operator": "gte" }],
  "sorts": ["no"],
  "include": [                            // 最多 4 个从实体（与平台 embed 同一把尺）
    { "name": "items", "table": "modu_app.order_items",
      "on": { "order_id": "id" },         // 从表列 → 主表列（单列）
      "fields": ["sku", "qty", "price"], "many": true,
      "orderBy": [{ "field": "sku", "order": "asc" }],
      "limitPerParent": 100 },            // 每个主行最多带回多少从行
    { "name": "logistics", "table": "modu_app.shipments",
      "on": { "order_id": "id" },
      "fields": ["carrier", "tracking_no", "status"], "many": false,
      "orderBy": [{ "field": "created_at", "order": "desc" }] }   // 一对一必须约定取哪条
  ]
}]
```

响应：

```jsonc
{ "code": 200, "message": "Success",
  "data": {
    "items": [{
      "no": "SO-2", "status": "new", "amount": "88.00",
      "items": [{ "sku": "A-1", "qty": 2, "price": "500.00" }],       // many:true → 数组
      "logistics": { "carrier": "顺丰", "tracking_no": "SF002", … }    // many:false → 对象或 null
    }],
    "total": 2, "limit": 50, "offset": 0 } }
```

实现与边界：

| 项 | 语义 |
|---|---|
| 请求次数 | **1 + K**（K = 从实体个数）：主查一次，每个关系用 `in (...)` 一次，**不是 N+1** |
| 权限 | 从实体读走同一套 `proxy.read`：权限码 / 资源 ACL / 字段策略 / 数据范围对从实体独立生效；缺权直接 `403 BUNDLE_RELATION_FORBIDDEN`，**不把「看不到」伪装成「没有」** |
| 字段 | 每个实体各自白名单；连接键（如 `order_id`）不自动外泄 |
| 从行上限 | `limitPerParent`（缺省 100）× 主行数；超限 → `400 BUNDLE_TOO_MUCH`（不静默截断，与平台 embed 同一纪律） |
| 一对一 | `many:false` 必须写 `orderBy`（否则取哪条是数据库说了算） |
| 写 | 聚合只读；写仍走命令（建订单 + 明细应在同一个命令里完成，事务保证一致） |
| OpenAPI | `/openapi.json` 会为 bundle 生成嵌套 schema（`items` 数组、`logistics` 可空对象） |

**为什么不在数据层做 join**：平台已有 embed，但只支持「主表有外键」（多对一）与多对多，
**不支持一对多**（明细表里有 `order_id`，订单头没有指向明细的列）。为对外接口去改数据层
不划算；API 层用 `in (...)` 组合固定为 1+K 次请求，既不改 SQL 语义，也能沿用现有的
权限/字段策略/审计。

### 4.5 文档字段（应用侧可配置，全部可选）

`api.json` 同时是**对接文档的输入**。原则一句话：**平台写死协议，应用侧写业务语义**。

| 写死（协议，不可配） | 可配（业务语义，进 OpenAPI） |
|---|---|
| 路由形状（`{base}/{resource}`、`/{主键}`、`/commands/{name}`） | `resources[].title` / `note`、`bundles[].title` / `note`、`commands[].title` / `note` |
| 分页参数 `limit` / `offset` / `page`、排序参数 `sort` | `filters[].description`、`sorts` 列表 |
| 统一信封 `{ code, message, data }`、错误码 | `info.title` / `version` / `description`、`groups`（tag 说明） |
| 鉴权头 `Authorization: Bearer <key>`、`Idempotency-Key` | 命令 `input`（JSON Schema 请求体模型）、资源/聚合 `idField`（路径参数名） |

字段说明的来源顺序：`models.json` 的 `label` / `note` / `enumValues` / `required`（自动映射为
`title` / `description` / `enum` / `required`）→ 文档不另行猜测。`decimal` 在文档里是 `string`
（金额不丢精度），`date` / `datetime` / `uuid` 带对应 `format`。

命令请求体的默认值是 `{ "type": "object" }`——平台只知道「入参是对象」，字段类型与必填只有业务知道。
要让 Swagger / SDK 生成器拿到可用模型，就在 `commands[].input` 里写 JSON Schema（只进文档，
**不参与运行期校验**；运行期校验仍在命令与规则里）：

```jsonc
{
  "id": "lab.order.create",
  "name": "sample-order-create",
  "title": "建采样单",
  "note": "按采样计划或计划外采样建单，同一次意图重复提交只建一单。",
  "input": {
    "type": "object",
    "properties": {
      "ticket": { "type": "string", "description": "去重票据" },
      "pointCode": { "type": "string", "description": "采样点位编码" },
      "stype": { "type": "string", "enum": ["液体", "污泥", "混合液"] }
    },
    "required": ["ticket", "pointCode", "stype"]
  }
}
```

写作口径（`modu check` 只校验形状，口径靠评审守）：

1. 读者是对接方的业务/技术人员：写「这个字段是什么、取什么值、这个动作做什么」，不写内部实现。
2. **不出现**：内部表名、配置文件/字段名、内部查询语法、实现库名、以及「平台怎么翻的」。
3. 兼容写法只提示形态（如「值也可写成 `eq.值`」），不解释其来源。
4. 路径参数名跟随 `idField`：`"idField": "no"` → `/v1/persons-by-no/{no}`；文档里不再出现泛化的 `{id}`。

普通 resource 仍是单表读，**不做表关联**；字典明细、一对多从实体用 `bundles` 打包（见 §4.4），
不要把关联结果硬塞进原接口。

生成器还会固定补上 `{base}/health`（探活，免鉴权）与 `{base}/resources`（暴露面发现），
以及 401/403/429 等标准失败响应；这些都来自运行期真实行为，不需要应用侧重复声明。

## 5. 与 MCP 的关系（模型定义不变，暴露面也走 MCP）

用户要求：**业务模型定义依然是 MCP**。因此：

| 步骤 | 谁做 | 用什么 |
|---|---|---|
| 1. 定义模型（表/字段/命令/状态机） | MCP 客户端 | 现有 `submit_spec` / 项目文件工具（`models.json`/`commands.json`） |
| 2. 声明暴露面（资源/字段/命令/聚合/限流） | MCP 客户端 | **已实现三个 MCP 工具**：`api_get` 查看当前声明+校验结果；`api_set` 整份替换（同 `modu check` 的校验；写前备份 `.modu/.backup/`；`dryRun` 只校验）；`api_openapi` 出文档 |
| 3. 建 client + 角色 + 服务用户 | MCP 或 CLI | `api_client_create(clientId, roleId, resources, commands)`；只用于新建，不改已有凭据 |
| 4. 取 OpenAPI 给对接方 | MCP 客户端 | `api_openapi(projectDir)` 返回 JSON（等同 `GET /openapi.json`；可给 `out` 写项目内文件） |
| 5. 对接方联调 | 第三方 | `/v1/*` + `openapi.json` |

**为什么把暴露面放 MCP 而不是「手工写 api.json」**：模型和暴露面是同一次变更的两半
（新增一张表 → 决定是否对外），分开做必然漏（漏了就是「接口不存在」或「暴露了不该暴露的字段」）。
MCP 侧一次提交、服务端校验（`modu check` 会校验 api.json 引用是否存在、字段是否在模型里）。

CLI 面（不开 MCP 时等价可用）：

```bash
modu api check   --project . [--json]      # 暴露面 + 环境变量就绪情况 + 校验（不启服务）
modu api openapi --project . [--out f]     # OpenAPI 3.1（可进 CI 产物）
modu api clients list --project . [--json] # 只列 id/绑定用户/keyRef 是否已设置，不打印密钥
modu api client create --project . --id erp --user u-erp \
    [--key-ref MODU_API_KEY_ERP] [--rpm 120] [--resources tasks] [--commands task.create] \
    [--write-iam]                          # 写 api.json（备份后原子替换）；--write-iam 同时建服务用户+角色+权限
modu api call --project . --client erp --path /v1/tasks [--method POST --data '<json>']
                                           # 用环境变量里的 key 本机联调（默认 :5190）
```

`client create` 的纪律与 IAM 一致：密钥只写 **引用名**（`keyRef`），值从环境变量取；
`--write-iam` 走的是 `modu admin iam set` 的同一份写入实现（备份/校验/审计都在里面），
服务用户 `status: "service"` **不能登录**，权限按「暴露的资源读 + 暴露的命令」授予 `tenant` 范围。

## 6. 安全边界（明确写死）

1. **对外默认全关**：没有 `api.json` → `/v1` 返回 `404`（不是空列表），避免「以为没暴露其实暴露了」。
2. **写只能走命令**；`resources[].write: true` 仅用于导入类场景，且必须在 `note` 写明。
3. **字段白名单必填**；`"*"` 是显式选择而不是默认。
4. **凭据只在 env**：`api.json` 不许出现明文 key（`modu check` 拦，与 `projectValidate.ts` 现有明文凭据规则同一把尺）。
5. **审计**：认证成功/失败、每条命令、每次数据读都带 `client` 标识；失败审计含原因码（`KEY_UNKNOWN` / `KEY_DISABLED` / `RATE_LIMITED` / `NOT_EXPOSED`）。
6. **密钥轮换**：`keyRef` 指向新 env 即生效（重启）；旧 key 立即失效。
7. **CORS 默认关**（服务端到服务端集成不需要）；要浏览器直连必须显式 `allowOrigins`（复用项目已有字段）。

## 7. 被否掉的方案与理由

| 方案 | 否掉的理由 |
|---|---|
| **直接对外暴露 `/api/data`** | 参数是 refine 内部协议（`range=[0,49]`、`filter` 是 JSON 数组），随前端库演进；错误体也不统一（`{error: "未认证"}` vs `{ok:false,error:{}}`）。对外契约要稳定，只能在上面加门面。 |
| **OAuth2 / OIDC client_credentials** | 平台已有 JWT 与 JWKS，再上 OAuth2 要引入授权服务器与 token 生命周期，对「项目级 B 端集成」是过度设计。P2 再评估：如果客户要求 SSO 统一授权，接他们的 IdP 换 JWT 即可（现有 `authenticateRequest` 已支持验签）。 |
| **GraphQL** | 字段裁剪/权限已有行级实现，GraphQL 只会把「白名单」变成「schema 生成器 + 解析器权限」，多一层；且 N+1 与查询成本控制要另做。REST + `filter[]` 够用。 |
| **为 API 单独一套权限表** | 现有 casbin + ACL + 字段策略 + 数据范围四件套已经解决；再造一套必然与 IAM 分叉（「IAM 给了权限、API 不给」这种 3am 问题）。 |
| **游标分页** | 项目级数据量（万级）下 `limit/offset` 足够；游标要维护排序键唯一性，收益低。 |
| **Webhook 订阅管理 API** | 出向事件已由 `integrations.json` + outbox 承载；给第三方开「自助订阅」需要额外的配额与防滥用设计，暂不做——改成我方运维配一条 integration（一条 JSON）。 |

## 8. 计划（3 期，合计约 5–6 人日 + 文档/演练 2 人日）

> 状态（2026-11-19）：**P0/P1/P2 的代码已全部落地**（含 CLI 与 MCP 工具）；
> 门禁 `verify:api` 41 项、`verify:mcp` 104 项覆盖。下面保留原始计划作为验收对照。

### P0 · 只读门面（约 2–3 人日）

| 任务 | 产出 | 验收 |
|---|---|---|
| `api.json` 契约 + 校验 | `packages/core/src/api/spec.ts`（纯校验，Node 可测） | `verify:api`：非法 key 明文/未知资源/未知字段/未知命令 全部报错 |
| API Key 认证 | `serve` 的 `/v1` 路由前置：`Bearer` → `api.json` → IAM userId（常量时间比较） | 错误码 `KEY_UNKNOWN`/`KEY_DISABLED`/`NOT_EXPOSED` 各自可复现 |
| `/v1/{resource}` 读门面 | 参数映射到 `proxy.read`，字段白名单投影 | 第三方用 key 拿到行；未暴露资源 403；hidden 字段不出现 |
| `/openapi.json` | 由 api.json + models.json 生成 | `openapi-generator` 能解析；paths 与暴露面一致 |
| 审计与日志 | `source: "api:<client>"`，请求日志带 client | 一次调用能在审计里按 client 搜到 |

### P1 · 命令面 + 限流（约 2 人日）

| 任务 | 产出 | 验收 |
|---|---|---|
| `POST /v1/commands/{command}` | 映射到执行器；`Idempotency-Key` → 同输入同 runId | 重复提交不产生第二条业务写 |
| 限流 | 令牌桶 + `429` + `Retry-After` + `x-ratelimit-*` | 120rpm 下第 121 次被拒，恢复按 rps |
| 写审计 | 命令审计 `source=api:<client>`、失败原因码 | 审计可回答「这条记录是谁改的」 |
| 本机联调命令 | `modu api call` | 一条命令跑通读+写+幂等 |

### P2 · MCP 集成 + 文档（约 1–2 人日）

| 任务 | 产出 | 验收 |
|---|---|---|
| MCP 工具 `api_get/api_set/api_openapi` | 提案制（与 spec 同一套门禁） | 通过 MCP 改暴露面 → `modu check` 通过 → `/v1/resources` 立即反映 |
| `modu api client create` | 建服务用户 + 角色 + api.json 条目 | 新建 client 后 key 立即可用；用户不能登录 |
| 文档站 | `how-to/expose-rest-api` + `reference/rest-api` | 对接方按文档 30 分钟内跑通第一个请求 |

### 不含（明确写出，避免误期待）

- 自助 API 门户 / 开发者注册 / 配额计费
- OAuth2、GraphQL、SDK 自动生成（OpenAPI 有了，SDK 由第三方生成即可）
- 多实例共享限流、IP 白名单（交给反代）
- 字段级脱敏规则引擎（用 IAM 字段策略：hidden 即不出现；要「脱敏成 138****」得加 `masked` 策略，P3 再说）

## 9. 风险

| 风险 | 影响 | 对策 |
|---|---|---|
| 第三方把 `limit` 拉到 200 全表扫 | 慢查询拖垮服务 | P0 上限 200；`filter` 必填字段提示；P1 加慢查询日志 |
| 服务用户被当成普通用户登录 | 凭据泄漏面 | 服务用户 `status: "service"`，登录端点拒绝；`api.json` 不含口令 |
| 暴露面与模型漂移（表改了字段没了） | 接口 500 | `modu check` 校验 `fields` 都在模型里；服务端启动时校验 `api.json`，失败**拒绝启动**（不静默降级） |
| 多实例限流各算各的 | 配额被放大 | 文档写明「配额按实例」；需要全局时放反代 |
| 数据范围 `self` 对机器身份无意义 | 权限配错就查不到数据 | `api.json` 校验：client 的角色不得只授 `self` 范围（提示改 tenant） |
