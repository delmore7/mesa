# L2 数据源与 schema 驱动

> 状态：🟡 部分实现（3 种数据源可用；人工 schema、PG 直连、工业协议未实现）
> 相关代码：`packages/core/src/datasources/`、`packages/core/src/postgrest/`、`packages/core/src/rest/`、`packages/core/src/supabase/`、`packages/core/src/grow/`

---

## 1. 目标

**接上任意数据源 → 拿到 schema（自动或人工）→ 快速生成管理界面。**

- 数据源种类可扩展，新增一种不需要改内核。
- schema 两种来源：自动 introspection（有元数据的）+ 人工定义（没有元数据的）。
- 支持多个同类型实例（多库、多 PostgREST），资源命名空间化。
- 跨数据源不做自动 join，降级为跳转或编排层组合。

## 2. 现状

| 数据源 | 状态 | schema 来源 | 说明 |
|---|---|---|---|
| PostgREST | ✅ | OpenAPI introspection | 表/列/PK/FK/enum/注释齐全 |
| HTTP REST | ✅ | 手工声明资源名 | 无字段级 schema |
| Mock | ✅ | 内置 | 开发/测试 |
| PG 直连 | ❌ | — | 浏览器不能直连，需服务端 |
| OPC UA | ❌ | — | 需服务端网关 |
| MQTT | ❌ | — | 需服务端网关 |
| GraphQL | ❌ | — | 可选 |

### 已有扩展点（设计良好，继续沿用）

| 扩展点 | 位置 | 作用 |
|---|---|---|
| `DataSourceKind` | `packages/core/src/datasources/types.ts` | 数据源类型枚举 |
| `PROVIDER_KINDS` | `packages/core/src/datasources/kinds.ts` | kind → 配置表单字段描述 |
| `RegistryFactories` | `packages/core/src/datasources/types.ts` | `buildProvider` + `introspect` 两个工厂函数 |
| `parseResourceId` | `packages/core/src/datasources/registry.ts` | `ds:schema.table` 命名空间解析 |
| `TableMeta` / `ColumnMeta` | `packages/core/src/postgrest/types.ts` | 统一的元数据模型（所有数据源都产出这个形状） |

## 3. 设计

### 3.1 新增 kind 的统一接口

每种 kind 实现三件事：

```ts
interface DataSourceAdapter {
  /** 构造 refine DataProvider（列表/详情/写入） */
  buildProvider(descriptor: DataSourceDescriptor): DataProvider;
  /** 读取 schema；返回统一的 SchemaMeta[] */
  introspect(descriptor: DataSourceDescriptor): Promise<SchemaMeta[]>;
  /** 连接测试 */
  test(descriptor: DataSourceDescriptor): Promise<{ ok: boolean; detail?: string }>;
}
```

新增 kind 只需：① 加 `DataSourceKind` 枚举值；② 在 `PROVIDER_KINDS` 加配置字段；③ 在 adapter 层实现上面三件事；④ 在 `factories.ts` 注册。**内核零改动**（这已由 `check-boundaries` 保证）。

### 3.2 各数据源要点

#### PG 直连（`pg-direct`）

- **必须服务端**：浏览器无 TCP，无法直连 PostgreSQL。
- 元数据用 `information_schema.columns` + `pg_constraint` + `pg_description` + `pg_enum` 查询，映射到 `ColumnMeta`。
- 写入同样经服务端代理（不暴露数据库连接给前端）。
- 多实例：每个 `DataSourceDescriptor` 一个连接池，按 id 隔离。

#### OPC UA（`opcua`）

- **必须服务端**：工业协议栈跑在 Node/Gateway。
- schema 不是关系型：OPC UA 是**节点树**（NodeId / BrowseName / DataType / AccessLevel）。
- 映射策略（建议）：
  - 一个 OPC UA 对象（Object）→ 一个「资源」；
  - 对象下的变量（Variable）→ 字段；
  - `DataType` → `ColumnKind`；
  - 值域（Enumeration / Range）→ `enumValues`。
- 取数模式：**订阅推送**（Subscription）或**定时快照**（Read），不做 CRUD。写入需显式区分（OPC UA 可写节点），默认只读。
- 时序数据量大时，建议落时序库（TimescaleDB/InfluxDB）再由 PG 侧读取，而不是每条都过平台。

#### MQTT（`mqtt`）

- **必须服务端**：MQTT 客户端在服务端（浏览器可用 MQTT over WS，但仍需 broker 与凭据管理）。
- schema：topic 模式（如 `plant/+/inlet/water`）+ 报文样例 → 推断字段。
- 建议定义「主题 → 资源 → 字段」的映射表，人工维护，因为报文结构多变。
- 取数：最近 N 条 + 订阅增量；不做历史 CRUD。

#### HTTP REST（现有，需增强）

- 现在只有「资源名」，无字段 schema。
- 增强：采样响应（GET 一条）→ 推断字段名/类型 → 生成 `ColumnMeta` → 允许人工修正。

### 3.3 人工 schema 定义（overlay）—— 关键缺口

> 状态：📋 **规划未实现**（截至 2026-11-01 仓库内没有 `SchemaOverlay` 实现，本节是设计草案）。

**三种粒度**：

| 粒度 | 内容 | 配置位置 |
|---|---|---|
| 资源级 | 资源名、显示名、主键、是否只读 | `DataSourceDescriptor.resources` 扩展 |
| 字段级 | 字段名、类型、显示名、是否必填、是否主键、FK | `SchemaOverlay.fields` |
| 语义级 | 枚举值域、单位、格式化、脱敏规则 | 草案里的 `semantics` 字段**尚未定义**（下方接口无此字段）；落地前先用字段级 `enumValues` / `unit` / `masked` 表达 |

```ts
interface SchemaOverlay {
  dataSourceId: string;
  resource: string;                  // "posts" 或 "ia_csc.region_org"
  primaryKey?: string[];
  fields?: Array<{
    name: string;
    kind?: ColumnKind;
    label?: string;
    required?: boolean;
    enumValues?: string[];
    unit?: string;
    masked?: boolean;
  }>;
  /** 来源：auto（introspect）/ manual（人工）/ sampled（采样推断） */
  source: "auto" | "manual" | "sampled";
}
```

**覆盖优先级**：`overlay` > `introspect` > `sampled`。存储于 modu 本地库（或服务端配置），**不写数据源**。

> 现有痛点实证：`ia_csc.region_org.org_type` 是普通 varchar，生成器只能给「文本包含」筛选；有 overlay 后即可声明为枚举，自动变下拉。

### 3.4 多数据源弥合

| 场景 | 方案 |
|---|---|
| 同一业务实体分布在多个库 | 资源别名映射到不同 `ds:` 前缀；界面层聚合（编排层多次查询后合并） |
| 跨源外键 | 不自动 join；FK 目标在另一数据源时，渲染为「跳转到该数据源的详情页」 |
| 跨源统计 | 服务端聚合接口，或 BI 层解决，不在前端拼 |

**2026-11-02 对账**（roadmap 方案 A/B 落地后，上表三行都还成立，但「同数据源」那一半不再是空白）：

| 能力 | `pglite`（项目自有库） | `postgrest` / `rest`（HTTP 上游） | `jsondir`（本地 JSON） |
|---|---|---|---|
| 关系读 `select=关系(列)` | ✅ 服务端二次批量回读（深度 1，无 join） | ➖ 不代理解析：`select` 原样透传，关系语义归上游（不出现「服务端按 modu 的权限模型判一次、上游又按它自己的规则判一次」） | ❌ 同左 |
| 聚合 `列(sum)` + `group=` | ✅ `AGGREGATES` 白名单下推 SQL；hidden 源列在生成 SQL **之前**拒（P1-1） | ❌ **422 `AGGREGATE_UNSUPPORTED_UPSTREAM`，发生在转发之前**（2026-11-03 修 P1-3；与 `cursor` 同一条纪律）；`group` 仍单独删除。实测过这句发出去会怎样：上游把 `列(函数)` 读成**关系展开**（400 PGRST200「找不到外键」），且它自己的顶层聚合 `列.sum()` 默认关闭（400 PGRST123），开开关后结果列叫 `sum` 不是 `amount_sum`——所以「转发过去碰运气」三条路都不通（roadmap §9「P1-3 补录」） | ➖ 同上，且没有读路径 |
| 总数 `?count=exact/planned/estimated` | ✅ 三条口径自有实现 | ❌ **只有 `exact` 可用；`planned`/`estimated` → 422 `COUNT_MODE_UNSUPPORTED_UPSTREAM`，发生在转发之前**（2026-11-11 收口 P2-5）。理由：上游的估计值直接进界面，实测（PostgREST 14.16）一张 5 行的表回 `0-0/850`，而自有库未 analyze 时回的是**星号**——「不知道」与「一个错的数」不是同一格。`exact` 仍换回标准 `Prefer: count=exact` 交上游，代理只读上游回的 `Content-Range`（roadmap §9 的 P2-5） | ➖ 不适用：jsondir **不走代理读路径**，由 hub 按启动白名单直接回静态文件（`/__modu/data/<file>`，[hub.ts:269](../../modu-server/src/hub.ts#L269)），没有 `select`/`count` 可解释 |
| 键集游标 `cursor` | ✅ `x-modu-next-cursor` 三态 | ❌ **422 `CURSOR_UNSUPPORTED_UPSTREAM`**（明确拒绝，不让上游误解成「有个叫 cursor 的列」） | ➖ 同上，且没有翻页语义 |
| 过滤/排序点名 hidden 列 | ✅ **403 `HIDDEN_FIELD_FILTER` / `HIDDEN_FIELD_ORDER`**，在生成 SQL 之前、计数之前 | ✅ **同一判定在转发之前**（上游零命中）——列名由上游解释，但字段策略是 modu 的口径，不因「反正是上游执行」放行 | ➖ 不走代理读路径（hub 直接回静态文件），没有 `where`/`order` 可判 |

⇒ 三条纪律由此确立：① 「跨源统计」这一行里的**服务端聚合接口**只覆盖自有库，跨源仍需编排层或 BI；
② 指标卡（`DataStat`）无条件发 `select=列(函数)`，落在外部源上现在得到的是**一句说得出口的边界**而不是上游的自选文案
（`statFailureText` 读服务端码翻成人话，两种文案都留着「不是 0」；roadmap §9.7 P1-3 已修，
渲染层那一屏由 `npm run verify:datastat:browser` 守）；
③ 关系展开与聚合是**两条不同的通道能力**，页面写 `select` 时必须知道数据源走哪一条（语法见 [dsl-guide §3.4](../dsl-guide.md)，实现阶段见 [server-runtime §3.3](server-runtime.md)）。

### 3.5 本地 JSON 文件数据源（`jsondir`，2026-10-31 新增）

**场景**：项目的静态/报表类数据以 JSON 文件形式放在项目目录里（如 `reports/dashboard_trend.json`，
由外部脚本生成），页面要能像查表一样查它——而不是把数据烘焙进页面 spec 的 state 快照
（每次更新都要重跑脚本重应用，spec 体积也失控）。

**形态**：一种普通数据源 kind，铁律 9 三能力齐全，**只读**（不进 `WRITABLE_DATA_SOURCE_KINDS`，
铁律 2 不动；这些文件由外部工具/git 管理，modu 只消费）。

| 项 | 设计 |
|---|---|
| 描述符 | `id` / `kind: "jsondir"` / `label` / `files: string[]`（项目内相对路径白名单，`data/*.json` 形态）|
| 资源模型 | 一个文件 = 一个资源；资源 id = `<dsId>:<文件名去扩展>`（如 `trend:dashboard_trend`）|
| introspect | 读文件首批行推断列类型（数字/布尔/字符串/日期字符串），产出 `ColumnMeta`；人工 overlay 可覆盖 |
| provider | getList/getOne/getMany 内存过滤分页（读文件 → 缓存 → 查询）；文件即全量，无服务端分页 |
| 文件读取 | **按端解析**：studio（FSA 项目目录直读，仅白名单文件）；workbench hub 模式（`GET /__modu/data/<rel>`，白名单同源）；发布模式（project-build 把声明文件拷进 `dist/__modu/data/`，相对路径 fetch）|

**安全边界（窄例外 4 ⑤b）**：文件清单来自数据源描述符 `files` 字段——hub 数据端点只回
清单内文件，请求路径含 `..` 或不在清单 → 404（防穿越 + 防任意文件读，与 scripts 端点同一纪律）；
`files` 只接受 `^[A-Za-z0-9_./-]+\.json$` 形态的项目内相对路径；仅 GET。

**发布链路**：`project-build` 把 `files` 清单里的文件从项目目录拷到 `dist/__modu/data/`，
workbench 发布模式按相对路径 `fetch("/__modu/data/<rel>")`——静态产物因此仍可整目录部署，
不依赖 hub 进程。

### 3.6 凭据后端（env / file / http KMS 兼容，2026-11-01 新增）

**问题**：数据源/集成只存凭据**引用名**（`apiKeyRef` / `authRef` / `tokenRef`）是既有铁律，
但引用名过去只在进程 env 里解析。企业部署的凭据在 Vault / KMS / 云密钥服务里，
「无 secret store 集成」曾写在能力矩阵的真实边界里。

**实现**：`modu-server/src/secretStore.ts` 把「引用名 → 值」收敛成可插拔后端（`createSecretStore(env)`），
集成 HTTP 执行器（`logicService.ts` 的 `createHttpRunner`）统一走它。

| `MODU_SECRET_BACKEND` | 解析方式 | 说明 |
|---|---|---|
| 未设置 / `env` | `env[<ref>]` | **现有行为零变化**；解析不到仍报 `凭据引用 <ref> 未在服务端环境解析` |
| `file` | 先看 `env[<ref>_FILE]`（平台既有 `<REF>_FILE` 约定），否则读 `MODU_SECRET_FILE_DIR/<ref>`（缺省 `.secrets/`） | 文件尾部换行会 trim；空文件 = 无值；引用名白名单（禁路径穿越） |
| `http:<baseUrl>` | `GET <baseUrl>/v1/secret?name=<ref>`，`authorization: Bearer <MODU_SECRET_HTTP_TOKEN>`；200 JSON `{value}` | Vault/KMS 兼容适配层（零依赖，用 fetch） |

**相关环境变量**：

| 变量 | 缺省 | 语义 |
|---|---|---|
| `MODU_SECRET_BACKEND` | `env` | 后端选择（也接受直接写 `http://…` 的形态） |
| `MODU_SECRET_HTTP_TOKEN` | 空 | http 后端 Bearer token；**只从 env 读**，不落配置、不进日志；缺失 → 拒绝匿名访问（不发请求） |
| `MODU_SECRET_HTTP_TIMEOUT_MS` | `5000` | 单次取值超时 |
| `MODU_SECRET_CACHE_TTL_MS` | `60000` | 进程内缓存 TTL；`0` = 不缓存 |
| `MODU_SECRET_FILE_DIR` | `.secrets` | file 后端的目录 |

**错误码（结构化，凭据值/后端地址绝不出现在错误信息里）**：
`SECRET_UNAVAILABLE`（env/file 无值、http 404）、`SECRET_UNAUTHORIZED`（http 401/403）、
`SECRET_TIMEOUT`、`SECRET_BACKEND_ERROR`（http 5xx / 不可达）、`SECRET_RESPONSE_INVALID`
（200 但非 JSON / 非空字符串 value）、`SECRET_BACKEND_INVALID`（配置非法 / file 引用名不合法 / http 缺 token）。

**纪律**：
- **失败不缓存**（一次网络抖动不让「修好之后仍取不到」持续一整个 TTL）；成功才缓存，缓存键 = 引用名；
- 空值不算凭据（否则会发出 `Authorization: Bearer ` 空头，得到难查的 401）；
- 缓存是**进程内**的（多实例各自持有）；凭据**轮换/撤销**仍由外部系统 + TTL 到期生效——
  这里补的是「取值适配层」，不是「密钥管理生命周期」；
- **覆盖范围**：逻辑集成 `tokenRef`（`createHttpRunner`）、**数据源代理 `tokenRef`**（`dataProxy.forward`）、
  应用间通讯**出站** `outbound.tokenRef`（`callPeerCommand`）三条链路统一走本后端；
  **入站** `inbound.tokenRef` 仍从 env 解析（它在 HTTP 请求的同步匹配路径上，异步后端不适用）。

**验收**：`npm run verify:credential`（假 KMS 在本机 127.0.0.1，断言取值/错误码/缓存/TTL/不泄露）。

## 4. 验收标准

1. 接入一个没有 OpenAPI 的 REST 接口，通过「采样 + 人工修正」能得到字段级 schema，并生成列表/详情页。
2. 接入两个 PostgREST 实例，资源前缀区分，各自 introspection 互不干扰。
3. 为某字段人工声明枚举值，列表筛选自动变成下拉。
4. 新增一种 kind（如 graphql）不需要改 `packages/core/src/spec/`、`packages/core/src/pages/` 下任何文件。
5. OPC UA 只读接入：能浏览节点树、能把某对象映射为资源并展示最新值。

## 5. 分阶段

| 阶段 | 内容 |
|---|---|
| P2-a | 人工 schema overlay（资源级 + 字段级 + 语义级）+ REST 采样推断 |
| P2-b | PG 直连（服务端代理 + pg_catalog introspection） |
| P2-c | OPC UA 只读（节点树 → 资源映射） |
| P2-d | MQTT 只读（topic → 资源映射 + 最近值） |
| P2-e ✅（2026-10-31） | `jsondir` kind：本地 JSON 文件只读直连（studio FSA / hub 数据端点 / 发布拷贝三通道）|
