# 评估：复用 workflow-server 作为 modu 后端 + 权限路线选型

> 状态：评估结论（2026-10-28）
> 评估对象：`~/workspace/workflow/workflow-server`（Apache-2.0，[GitHub 仓库族](../archive/architecture-review.md)）
> 结论一句话：**后端可复用（作为 modu 的服务端基座，收益很大），但必须接受它是「流程域微内核」而非「通用低代码运行时」；
> 权限选「纯 casbin + 应用层 data_scope」，放弃 PG RLS 作为权限主力。**

---

# 第一部分：后端体系与 workflow-server 保持一致，是否可行？

## 1. 它是什么（实测，非推测）

| 维度 | 事实 |
|---|---|
| 运行时 | Node.js 24 + TypeScript + NestJS（Fastify adapter） |
| 数据访问 | **Kysely**（类型安全 SQL builder）+ PostgreSQL；开发态可用 **PGlite** 单文件库 |
| 架构形态 | **模块化单体 + 独立 worker**，明确「不做微服务拆分」（boundary.md 非目标 4） |
| 契约 | OpenAPI 3.1（`contracts/openapi.yaml`）+ JSON Schema，**契约是唯一事实源** |
| 队列 | `pg-boss`（**不依赖 Redis/Kafka/对象存储**，boundary.md 非目标 5） |
| 认证 | JWT（HS256 dev / RS256·ES256 via JWKS）+ OIDC；**身份只来自 token** |
| 多租户 | 每张业务表带 `tenant_id`（迁移里 83 处），token 的 `tid` claim 定租户 |
| RLS | 已有 migration 008，**但只用于租户隔离**（见第二部分） |
| 角色权限 | **不用 casbin**。表驱动：`workflow_role_permissions` 存 `permission_code + data_scope`，`AccessService` 在应用层聚合与判定 |
| 组织 | `workflow_org_units`（`parent_id` + `path` 物化路径 `/root/sales/cn` + `depth`） |
| 身份来源 | **Provider 抽象**：`local`（库内）/ `http`（外部 REST）/ `hybrid`，带重试与熔断 |

## 2. 可行性判断：**可行，且是当前最优解**

### 2.1 高度契合的点（这是决定性的）

| modu 需求 | workflow-server 现成能力 | 契合度 |
|---|---|---|
| 必须有后端 | 已是可运行服务（Fastify + Kysely + 迁移 + 种子） | ✅ 直接省掉 2–3 周骨架搭建 |
| 用户/角色/组织 | `workflow_users` / `workflow_roles` / `workflow_user_roles` / `workflow_org_units` / `workflow_user_org_units` | ✅ 完整 |
| 组织树（集团-子公司） | `path` 物化路径 + `depth`，子树查询 `LIKE '/root/sales/%'` | ✅ 正是 modu 需要的，且格式比我原来的建议更成熟 |
| 功能权限 | `workflow_permissions` 权限码目录（`workflow.definition.publish` 这种三段式） | ✅ 可扩展成 `modu.<资源>.<动作>` |
| 数据权限 | `data_scope`: `self` / `own_org` / `own_org_subtree` / `tenant` / `custom` | ✅ **五档全覆盖**，比 modu 设计的四档更细 |
| 资源级 ACL | `workflow_resource_acl`（subject: user/role/org_unit/tenant，effect: allow/deny，deny 优先） | ✅ modu 没有，白捡 |
| 字段级权限 | `workflow_field_policies`（`read`/`write`/`hidden`，系统策略 > 节点策略） | ✅ modu 完全没有，这是刚需 |
| 字典 | `workflow_*dictionary*` + `/v1/dictionaries` | ✅ 正是 modu 缺的「值域」能力 |
| 审计 | `workflow_audit_events` + 归档 + 敏感字段脱敏 | ✅ modu 必加项，白捡 |
| 附件 | `/v1/attachments`（20MB，实例可见性校验） | ✅ 白捡 |
| JWT 可撤销 | token 表 + 黑名单（登出/踢人） | ✅ 我上一轮建议要自建，白捡 |
| SSO | OIDC（`AUTH_JWKS_URL` / `AUTH_ISSUER` / `AUTH_ROLE_CLAIM`） | ✅ 直接支撑 L3 集成 |
| 嵌入 | workbench 有 **Web Component + iframe 兜底 + postMessage token 传递** | ✅ 与 modu 的 embed 协议同构 |
| 技术栈一致性 | Node 24 + TS + Fastify，与 modu 前端同语言 | ✅ 团队只维护一种语言 |

### 2.2 关键冲突：它是「流程域微内核」，不是「通用低代码平台」

**boundary.md 明确写了两条非目标：**

> 2. **不做通用低代码平台**：不开放任意页面搭建、任意数据建模、任意脚本执行。
> 3. **不做任意 JS/TS 表达式**：只用 MBEL standard 方言；不执行宿主代码。

这两条**直接与 modu 的核心定位冲突**：modu 就是要「任意数据建模 + 任意页面搭建」。

但——**冲突不在代码，在边界声明**。它实际的实现方式恰好适合扩展：

| 冲突点 | 实际影响 | 处理方式 |
|---|---|---|
| 「不做通用低代码」 | 它没有 modu 的数据源/低码页面/生成器，**这些本来就该 modu 自己做** | 不冲突：**modu 在前端 + 一层薄 BFF，它在后端做域服务** |
| 「不做任意表达式」 | modu 的业务规则需要表达式（进水水质判断） | 用它的 **MBEL 表达式引擎**（`@workflow/expression-mbel`，WASM，沙箱）而不是自己造 DSL；若 MBEL 不够，另加 JSON 规则（不执行任意 JS）——这反而是**更安全**的设计 |
| 它是微服务单体、模块化 | 它把流程域做进内核；modu 的业务域要另建 | 可行：**新增 modu 模块目录，不动流程模块**；或更彻底——modu 后端独立仓库，只复用它的包 |

### 2.3 三种复用力度的权衡

| 方案 | 做法 | 优点 | 缺点 | 建议 |
|---|---|---|---|---|
| **A. Fork 并扩展** | 直接 fork workflow-server，加 modu 域（数据源、低码配置、字典扩展） | 起步最快，能力全拿 | 与上游分叉，升级困难；它的边界文档被破坏 | ⚠️ 短期可行 |
| **B. 复用其包 + 自建 API** | 把它当依赖：`@workflow/persistence`（Kysely schema）+ `@workflow/providers` + `@workflow/expression-mbel`，modu 自己的 NestJS API 组装 | 边界清晰，可升级 | 需要理解它的内部约定 | ✅ **推荐** |
| **C. 只做协议集成** | 把 workflow-server 当黑盒外部系统，modu 只经 HTTP 调用 | 隔离最好 | 拿不到用户/组织表的直接控制；数据权限需要它先支持 | ❌ 不够，因为 modu 需要 IAM 表 |

> **2026-10-30 收编更新**：方案 B 中的 `@workflow/persistence` / `@workflow/providers` 已收编进本仓库为
> `@modu/persistence`（packages/persistence）、`@modu/providers`（packages/providers）——src-only ESM、
> 包名去 workflow 化、对 engine 的 type-only 依赖以快照本地化；`modu-server` 不再有指向仓库外的
> `file:` 依赖。`@workflow/expression-mbel` 不随迁（MBEL vendor wasm 已在 `@modu/core/src/mbel/vendor/`）。
> 决策与上游回灌方式见 [deployment.md](deployment.md) §坑 2。

**推荐 B，落地形态：**

```
modu-server（新仓，NestJS + Fastify + Kysely + PG）
├── deps: @workflow/persistence (schema/migration 复用 IAM 部分)
│         @workflow/providers   (目录 Provider：local/http/hybrid)
│         @workflow/expression-mbel (规则表达式)
├── 模块 modu-iam      ← 复用 workflow_users/roles/org_units 的设计，前缀改 modu_
├── 模块 modu-config   ← 低码配置、菜单、页面 spec（把 IndexedDB 搬到服务端）
├── 模块 modu-datasource ← 数据源注册、连接测试、元数据 introspect 代理
├── 模块 modu-generate ← 调 growApp 生成页面（可在服务端跑，也可前端跑后上传）
├── 模块 modu-audit    ← 审计（复用 workflow_audit_events 的结构）
└── 模块 modu-integration ← BI/工作流集成、Webhook
```

**这样做的好处**：不 fork、不破坏它的边界；modu 的域在自己的模块里；
它未来升级（新增审批能力、修 bug）可以跟进；IAM 的成熟设计（data_scope 五档、资源 ACL、字段策略）直接继承。

### 2.4 必须接受的三个现实

1. **它的 IAM 表前缀是 `workflow_`**。若方案 B 直接复用其表，modu 的 IAM 就叫 `workflow_users` —— 语义别扭。
   **建议**：新建 `modu_*` 表，**照抄它的字段设计**（不是照抄代码），通过 modu 自己的 access service 实现同样语义。
   这样既拿到设计红利，又不被表名/模块耦合。→ 成本增加约 1 周，换来干净的所有权。

2. **它的 `data_scope` 是「按资源」而不是「按角色」**。看 ERD：
   `workflow_role_permissions (tenant_id, role_id, permission_code, data_scope, scope_config)` ——
   **数据范围挂在权限码上**，不是挂在角色上。这比 modu 原设计（`modu_data_scope(role_id, resource, scope_type)`）更精细也更合理：
   「同一角色对 A 资源可看全部、对 B 资源只看本组织」。**modu 应采纳这个设计。**

3. **它的租户模型是强制的**（每表 `tenant_id`）。modu 的「应用（app）」与它的「租户（tenant）」语义不同：
   app 是业务场景分区，tenant 是数据隔离。**建议**：`tenant` 对应「客户/集团」，`app` 作为租户内的场景分区（加 `app_id` 列或作为配置维度）。
   否则接入第二个集团客户时无隔离手段。

## 3. 结论

> **可行，推荐方案 B（复用包 + 自建 modu 模块 + 新 `modu_*` IAM 表照抄其设计）。**
> 收益：省掉后端骨架、IAM、审计、附件、SSO、字典、撤销登录等 8 类能力的重复建设（保守估计 6–8 周）。
> 代价：需要理解其 schema/迁移约定；需要划清「流程域 vs 平台域」的模块边界；不能破坏它的 boundary.md。
> **不建议方案 A（fork）**：低码平台与流程平台的演进节奏不同，fork 后必然长期分叉。

---

# 第二部分：纯 casbin 能否满足数据权限？RLS 该不该要？

## 1. 先纠正一个重要事实：workflow-server 自己已经给了答案

它是**真实运行的、有 5 档数据范围 + 资源 ACL + 字段策略**的系统，而它：

- **没有用 casbin**（全仓 grep 无 casbin 依赖）；
- **RLS 只用于租户隔离**，不用于数据权限；
- **数据权限在应用层实现**：`AccessService.loadPermissions()` 把 `data_scope` 加载进内存，`assertInstanceVisible()` 逐条判定。

```ts
// apps/api/src/access.service.ts —— 真实代码
async assertInstanceVisible(caller, instance) {
  this.require(caller, "workflow.instance.read");
  if (instance.tenant_id !== caller.tenantId) throw ApiError.notFound();
  if (this.hasTenantScope(caller, "workflow.instance")) return;   // data_scope=tenant 直接放行
  if (instance.initiator_id === caller.subject) return;            // 发起人可见
  // 再查 tasks / cc 表判断是否参与
}
```

**这说明：数据权限不需要 RLS 也能完整实现。** 这是一个成熟的、经过 smoke + conformance 验证的实证。

## 2. 纯 casbin 的能力边界（必须认清）

casbin 擅长的：`sub, obj, act` 三元组判定 —— 「**能不能做这个动作**」。
casbin 不擅长的：**「这条数据行我能不能看」** —— 因为行级判定的输入是「行的属性」（org_id、owner_id、status），而 casbin 的 `obj` 是**资源标识**，不是行实例。

补齐这个缺口有两条路：

### 路线甲：casbin ABAC（把行属性塞进 obj）

```casbin
[request_definition]
r = sub, obj, act, org, owner

[matchers]
m = g(r.sub, p.sub) && keyMatch2(r.obj, p.obj) && (p.act == "*" || r.act == p.act) \
    && (p.scope == "*" || r.org == p.scope || ...)
```

**问题**：
- 行属性要**逐行求值** → 列表页 1000 行就是 1000 次 `enforce`，性能不可接受。
- 只能用于「单条资源访问」，不能生成 SQL `WHERE` 条件 → **必须先把全表拉回来再过滤**，直接违反「读的克制」（AGENTS.md 铁律 2）。
- 策略文本会迅速膨胀成伪 SQL。

**结论：ABAC 式 casbin 不适合做列表/检索的行级过滤。**

### 路线乙：casbin 管功能 + 应用层 `data_scope` 生成 SQL 条件（**推荐**）

```
1. casbin（或表驱动）判定：能不能访问这个资源/动作            → 403 或放行
2. 取出该角色对该资源的 data_scope（self/own_org/own_org_subtree/tenant/custom）
3. 据此生成 SQL 条件并下推到查询：
     self                → AND owner_id = :uid
     own_org             → AND org_id = :myOrg
     own_org_subtree     → AND org_id IN (SELECT id FROM modu_org WHERE path LIKE :myPath || '%')
     tenant              → 不加条件
     custom              → AND org_id = ANY(:allowedIds)
4. 数据库只返回过滤后的行，前端拿到的是「本就看不到不该看的」
```

**这就是 workflow-server 的做法，也是 modu 应该采用的路线。**

## 3. 三条路线的完整对比

| 维度 | 纯 casbin（功能）+ 应用层 scope | casbin + PG RLS | 纯 RLS |
|---|---|---|---|
| 功能权限 | ✅ 原生 | ✅ | ❌ 不适合 |
| 行级过滤性能 | ✅ 下推 SQL，走索引 | ✅ 数据库内执行 | ✅ |
| **数据源无关性** | ✅ **任何数据源都能用** | ❌ 只 PG | ❌ 只 PG |
| 多数据源（REST/OPCUA/MQTT） | ✅ 服务端代理统一加条件 | ❌ 无 RLS | ❌ |
| 实现复杂度 | 中（一个 filter builder） | 高（策略同步 + 会话变量 + 角色切换） | 中 |
| 运维复杂度 | ✅ 无特殊要求 | ❌ 需 `workflow_app` 角色、`RLS_ENABLED`、连接池 `SET LOCAL` | ❌ |
| 策略一致性 | ✅ 单一事实源（表） | ❌ 两处（应用 + DB policy），易不同步 | ⚠️ |
| 防"绕过应用直连库" | ❌ 拦不住 | ✅ 强 | ✅ 强 |
| 迁移成本 | ✅ 换库无感 | ❌ 换库重写 policy | ❌ |
| 调试难度 | ✅ 日志里能看到 WHERE | ❌ 出错只有空结果 | ❌ |

## 4. 关于「RLS 与数据库绑死是技术债」——这个判断是对的

具体债在哪里：

1. **多数据源平台的根本矛盾**：modu 要接 REST/OPCUA/MQTT，这些**没有 RLS 概念**。
   若权限依赖 RLS，则「PostgreSQL 有一条完整权限链路，其他数据源没有」——平台出现**两套权限语义**，这才是真正的债。
2. **换库即重写**：从 PG 换到 MySQL/达梦/Oracle（政企项目常见），RLS 全部作废。
3. **运维负担**：需建专用 DB 角色、`FORCE ROW LEVEL SECURITY`、每请求 `SET LOCAL`、连接池要保证不串会话。
4. **策略双写**：casbin 策略与 RLS policy 不同步时，会出现「应用以为能看、数据库返回空」这类极难排查的故障。
5. **worker 例外**：workflow-server 自己承认 —— outbox/timer worker 用 owner 连接跨租户扫描，
   **RLS 的边界在后台任务处就已经破了**。意味着 RLS 并未提供「绝对兜底」。

## 5. 最终建议：单一权限路线

> **采用「表驱动的功能权限 + 应用层 data_scope 下推」一条路线，不用 PG RLS 做数据权限。**

### 5.1 具体选型

| 层 | 选型 | 说明 |
|---|---|---|
| 认证 | JWT（OIDC/JWKS 或本地账号） | 复用 workflow-server 的做法 |
| 功能权限 | **casbin**（RBAC + keyMatch2，保留 modu 现有模型）**或** 表驱动（workflow-server 方式） | 见下方 5.2 抉择 |
| 数据权限 | `modu_role_permission.data_scope` + `scope_config` + 服务端 filter builder | 五档，挂在「角色×权限码」上 |
| 资源 ACL | `modu_resource_acl`（allow/deny，deny 优先，支持 user/role/org/tenant） | 单资源例外场景 |
| 字段权限 | `modu_field_policy`（read/write/hidden，系统策略优先） | 序列化前裁剪 |
| 多租户隔离 | `tenant_id` 列 + **服务端强制注入查询条件** | 不用 RLS，用代码保证 |
| 后台任务 | 显式 owner 连接 + 审计 | 与 workflow-server 一致 |

### 5.2 casbin 还是表驱动？——建议**保留 casbin 做功能权限**

理由：
- modu 现有 casbin 模型（`g(r.sub,p.sub) && keyMatch2(...) && *` 通配）**比 workflow-server 的 `r.sub == p.sub` 表达力强**，且已在前端跑通，改动面小。
- casbin 的 `keyMatch2` 天然适配「资源路径」这类客体（`/pages/org-workbench`、`ia_csc.region_org`）。
- 但**数据范围不要塞进 casbin**，从 `modu_role_permission` 表旁路读取（与 workflow-server 一致）。

**由此形成清晰的两段式：**

```
第 1 段  casbin.enforce(role, resource, action)     → 功能权限，决定 403
第 2 段  data_scope(resource) → SQL WHERE 条件       → 数据权限，决定看到哪些行
```

两段**都在服务端**，且**只在一处实现**（`modu-access` 模块），不引入第二套语义。

### 5.3 如果将来仍想要「数据库兜底」

保留**可选**、**默认关闭**的 RLS，但**只用于 `tenant_id` 隔离**（workflow-server 就是这个用法），不用于业务数据权限：

- 理由：租户隔离是**硬边界**（跨租户泄露是事故），单靠应用层代码风险较高；而租户维度简单稳定，RLS policy 只需一条 `tenant_id = current_setting(...)`，不会随业务变化。
- 业务数据权限（组织/自定义）**永不进 RLS** —— 它随需求变化，进 RLS 就是债。

这样既拿到「跨租户泄露」的兜底，又避免「业务规则写进数据库」的僵化。

## 6. 结论

> **纯 casbin（功能）+ 应用层 data_scope（数据）能满足 modu 的全部数据权限要求，且是与多数据源架构唯一自洽的方案。**
> 依据不是推测：workflow-server 用这套方案支撑了 5 档数据范围、资源 ACL、字段权限，并跑通了 conformance。
> **RLS 从「权限主力」降级为「可选的租户隔离兜底，默认关闭」**，避免与数据库绑死。
> **多数据源场景下这几乎是唯一选择**：REST/OPCUA/MQTT 没有 RLS，若权限语义依赖 RLS，平台必然分裂成两套。

---

## 附：对 AGENTS.md 铁律 7 的修订（已采纳）

本文结论已并入 [AGENTS.md](../../AGENTS.md) 铁律 7，此处保留修订对照，便于回溯为什么这样定：

铁律 7 早期版本把「casbin 与 RLS 两层」并列，现改为：

| | 原 | 新（当前 AGENTS.md） |
|---|---|---|
| 功能权限 | casbin | casbin（保留，服务端执行） |
| 数据权限 | data_scope + PG RLS | **data_scope 下推（唯一路线）** |
| RLS | 并列主力 | **可选，仅租户隔离，默认关闭** |
| 非 PG 数据源 | 服务端过滤 | 同一套 filter builder，天然一致 |

对应验收断言也要改：
- 原：`普通角色只能改自己组织的数据`（无法区分是 RLS 还是应用层做的）
- 新：`同一 filter builder 对 PG / REST / Mock 三种数据源产出一致的过滤效果`（这才是多数据源平台的正确验收）
