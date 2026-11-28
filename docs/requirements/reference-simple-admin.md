# 参考项目分析：simple-admin-core —— 骨架可借鉴什么

> 参考对象：[suyuan32/simple-admin-core](https://github.com/suyuan32/simple-admin-core)（[DeepWiki](https://deepwiki.com/suyuan32/simple-admin-core)）
> 状态：📦 **参考分析（非规范）**｜本文只提取可移植的设计思想，不是 modu 现状；落地状态以 [iam.md](iam.md) 为准（「生成即登记」P1-1 已落地、五档数据权限挂「角色×权限码」、RLS 仅租户兜底）。
> 结论：**借鉴骨架的「数据模型与权限对象定义」，不借鉴其技术架构（Go-Zero 微服务 + Ent + Redis）。**
> 本文件只提取可移植的设计思想；落地到 modu 的 DDL 见 [iam.md](iam.md)。
>
> 姊妹文档：[reference-simple-admin-vben5-ui.md](../archive/requirements/reference-simple-admin-vben5-ui.md)（📦 已归档） 分析同项目的**前端**——
> 用户/角色/组织/菜单/字典这些骨架页的**界面**该怎么长（本文只看后端模型，不看界面）。

---

## 一、它是什​么

基于 **Go-Zero** 的分布式微服务后台管理脚手架：API Gateway（HTTP）+ RPC Service（gRPC）+ Ent ORM + Casbin + JWT + Redis，面向中大型系统，支持 k8s 部署。

**定位差异**：它是「**后端管理系统的通用后台**」（用户/角色/菜单/API/字典/部门/岗位），业务模块靠**再写 RPC 服务**扩展；modu 是「**数据源驱动的低代码平台**」，业务靠**接入数据源 + 生成界面**扩展。二者在「骨架应该有什么表」上高度重合，在「业务怎么长出来」上根本不同。

---

## 二、它的骨架表清单（可直接对照）

| 域 | 表 | 关键字段 |
|---|---|---|
| 用户 | `sys_users` | id(UUID), username, password(bcrypt), nickname, email, mobile, **status**, **department_id**, home_path |
| 角色 | `sys_roles` | id, name, **code**, default_router, status, sort |
| 用户-角色 | `user_roles` | user_id, role_id |
| 菜单 | `sys_menus` | id, **parent_id**, **menu_level**, **menu_type**(0目录/1菜单), path, name, **component**, title, icon, **hide_menu** |
| 角色-菜单 | `role_menus` | role_id, menu_id |
| API | `sys_apis` | id, **path**, description, **api_group**, service_name, **method**, is_required |
| 角色-API | *（无表）* | **由 casbin policy 直接承载**：`[role_code, api_path, http_method]` |
| 部门 | `sys_departments` | id, name, **ancestors**(逗号分隔父ID), **parent_id**, leader, phone, email, remark, status, sort |
| 岗位 | `sys_positions` | id, name, code, remark, status, sort |
| 用户-岗位 | `user_positions` | user_id, position_id |
| 字典 | `sys_dictionaries` | id, **title**, **name**, desc, status |
| 字典项 | `sys_dictionary_details` | id, title, **key**, **value**, **dictionary_id**, status, sort |
| Token | `sys_tokens` | id(UUID), uuid, username, token, source, expired_at, status |
| OAuth | `sys_oauth_providers` | name, client_id, client_secret, redirect_url, scopes, auth_url, token_url, auth_style, info_url |
| 配置 | `sys_configuration` | name, **key**, **value**, **category**, remark, sort, state |

---

## 三、值得借鉴的五件事

### 1. 「API 即权限对象」——把接口登记成权限客体 ★★★★★

`sys_apis` 把每个接口 `(path, method, api_group)` 登记为**权限客体**，角色通过 casbin policy 关联。好处：

- 权限管理页能列出「系统有哪些可授权的接口」，而不是让管理员手写路径。
- 新接口上线 = 先登记、再授权，权限可审计。
- `api_group` 让权限按业务域分组展示（如「菜单管理」「用户管理」）。

**对 modu 的启示（重要）**：modu 的权限客体是「资源 id」或「平台路径」，**这是对的**；「可授权对象清单」的自动登记**已落地（P1-1，2026-10-31）**：
`buildPermissionObjects()` + `installPermissionRegistry()` 让生成的页面/资源自动成为可授权对象（见 [iam.md](iam.md) §3.5）。
低码平台每天生成新页面，**每个生成的页面都应自动成为一条可授权对象**，否则权限管理页永远只认识内置页。
建议：`modu_permission_object`（或复用 `sys_apis` 思路）= 资源/页面/动作的注册表，由生成器在生成页面时自动写入。

### 2. 字典系统 —— 直接解决 modu 的「值域缺失」痛点 ★★★★★

`sys_dictionaries` + `sys_dictionary_details`（title/key/value）就是一个**二维枚举表**。

**这恰好是 modu 的已知痛点**：`ia_csc.region_org.org_type` 是普通 varchar，生成器只能给「文本包含」筛选，人工想要下拉。
modu 的 `ColumnMeta.enumValues` 字段已经在等这个数据源 —— 补一个字典表，让 overlay 能引用字典名，生成器就能出下拉。

比「每个字段单独写死枚举」好得多：一个字典多处复用（多个表的 `status` 共享同一字典），改字典全局生效。

**建议 modu 采用**：`modu_dictionary` + `modu_dictionary_item`，并在 `SchemaOverlay.semantics` 里允许 `enumRef: "dict:org_type"`。

### 3. 部门树的 `ancestors` 物化路径 ★★★★★

`sys_departments` 用 `parent_id` + `ancestors`（逗号分隔的父 ID 链），**ancestors 由递归 CTE 在增改时自动重算**。

**这与我给 modu 的建议一致**（`parent_id + path`），且它已验证可行。差异只在于格式：
- 它：`1,12,35`（逗号分隔，无首尾斜杠）
- modu 建议：`/1/12/35/`（带斜杠，`LIKE '/1/12/%'` 前缀匹配更严谨，不会出现 `1,12` 误匹配 `1,120`）

**modu 应采取带斜杠的格式**，这是对它的一处改进。

### 4. JWT 里带 `deptId` —— 数据权限的传递载体 ★★★★☆

JWT claims = `userId` + `roleId`（逗号分隔的角色 code）+ `deptId`。

**启示**：数据权限过滤需要「当前用户属于哪个组织」，最经济的做法就是登录时写进 token，服务端每请求直接取，不用再查库。
modu 的服务端落地时应照此办理：`{ sub, roles[], orgId, orgPath }` —— 带上 `orgPath` 更好，服务端过滤可直接用 `LIKE` 前缀，不用递归查树。

### 5. Token 表 + Redis 黑名单 —— 可登出、可踢人 ★★★★☆

`sys_tokens` 持久化每个签发 token（uuid/source/expired_at/status），登出时把 status 置 banned 并写入 Redis 黑名单，中间件每次校验。
`BlockUserAllToken` 可一次踢掉某用户全部会话（多设备管控）。

**启示**：JWT 本身不可撤销，必须配「服务端可撤销机制」。modu 服务端设计时要预留：`modu_token` 表 + 缓存黑名单（不一定是 Redis，进程内 + 定期清理也可起步）。

---

## 四、明确不借鉴的四件事

| 不借鉴 | 原因 |
|---|---|
| **Go-Zero 微服务 + gRPC 拆分** | modu 是要快速长出业务页的低码平台，不是微服务集群；单体（或模块化单体）足够，拆微服务会把「生成一个页面」的成本抬高一个数量级 |
| **Ent ORM / 代码生成** | modu 的数据面是**运行时动态**的（接上任意数据源读 schema），代码生成模式的假设（表结构编译期已知）不成立 |
| **API Gateway 独立进程** | modu 一个服务端进程即可（认证 + 代理 + 审计 + 集成），不需要网关与 RPC 分层 |
| **`service_name` 字段与 RPC 概念** | 这是微服务产物；modu 的权限客体是「资源/页面」，不是「服务的方法」 |

另外两处**它做得不好、modu 应该做得更好**：

1. **API 登记靠手工插入**（`init_database_api_data.go` 里逐条 `SetPath` / `SetMethod`）。
   这在微服务下勉强可接受，但在低码平台是灾难 —— 页面天天生成，不可能手工登记。
   **modu 必须做「生成即登记」**：页面/资源一经生成，自动写入可授权对象表。

2. **多租户与数据权限不在开源核心**（属于付费模块）。它的核心只有 `department_id` + `ancestors` 作基础。
   这正是 modu 必须**自己补上**的部分：`modu_data_scope`（五档，挂「角色 × 权限码」）+ 服务端过滤；RLS 仅租户兜底、默认关闭（铁律 7 现行口径，见 iam.md §3.3）。

---

## 五、Casbin 模型对比（一处关键差异）

| | simple-admin | modu（现状） |
|---|---|---|
| matcher | `r.sub == p.sub && keyMatch2(r.obj,p.obj) && r.act == p.act` | `g(r.sub, p.sub) && (p.obj == "*" \|\| keyMatch2(r.obj,p.obj)) && (p.act == "*" \|\| r.act == p.act)` |
| 主体 | **角色 code 直接作为 sub**（用户角色在 JWT 里，`BatchEnforce` 遍历角色） | **用户作为 sub，通过 `g` 行继承角色** |
| 通配 | 仅 `keyMatch2` 的路径通配 | 额外支持 `p.obj == "*"` / `p.act == "*"` 全通配 |

**结论：modu 的模型更好，保留。**

- `g(r.sub, p.sub)` 让「用户→角色」与「角色→权限」解耦，加人只需加 `g` 行，不用改 `p` 行。
- `*` 通配让「超管」和「只读角色」可以一行定义，而 simple-admin 需要逐条列 API。

但可借鉴一点：simple-admin 的 `BatchEnforce`（一次批量校验多个角色）在聚合场景性能更好；
modu 服务端实现时，对「一次请求要校验多个客体」的场景可批量调用。

---

## 六、映射到 modu 的骨架（补充后的建议表）

在 [iam.md](iam.md) 原设计基础上，按参考项目补齐以下内容：

| 域 | modu 表 | 借鉴点 | 差异 |
|---|---|---|---|
| 用户 | `modu_user` | 字段清单（nickname/email/mobile/status/home_path） | 主键用 UUID（与 simple-admin 一致，避免自增暴露规模） |
| 角色 | `modu_role` | `code` 作为业务标识（casbin 用它） | 保留 `is_builtin` 防误删内置角色 |
| 组织 | `modu_org` | `parent_id` + `ancestors` + leader/phone/email | `path` 用 `/1/12/35/` 带斜杠格式 |
| **岗位** | `modu_position` + `modu_user_position` | **新增**：岗位与角色分离（岗位=职务，角色=权限集） | 集团场景常用（如「厂长」「值班员」） |
| 菜单 | `modu_menu` | `menu_type`(目录/菜单/按钮) + `component` + `hide_menu` | 增加 `permission_obj`（该菜单要求的权限客体） |
| **权限客体** | `modu_permission_object` | **新增**：`sys_apis` 的思路，登记资源/页面/动作 | **由生成器自动写入**，不手工维护 |
| **字典** | `modu_dictionary` + `modu_dictionary_item` | **新增**：直接补 modu 的值域缺口 | 供 schema 语义（enumRef）引用 |
| 数据权限 | `modu_data_scope` | 它没有（付费模块），modu 自研 | `data_scope`（挂 `modu_role_permission`，五档）：self / own_org / own_org_subtree / tenant / custom |
| Token | `modu_token` | **新增**：可登出、可踢人 | 起步用进程内缓存黑名单，量大再上 Redis |
| 配置 | `modu_config` | `sys_configuration`（key/value/category） | 与 modu 现有 ConfigSource 打通 |
| 审计 | `modu_audit_log` | 它没有（只有 status），modu 必加 | 写入审计是铁律 2 的配套 |
| OAuth | `modu_oauth_provider` | 可选，P3 做 SSO 时再加 | 同时支持 OIDC 即可，不必照搬 |

---

## 七、一句话结论

> **把 simple-admin-core 当作「骨架表清单 + 权限对象化 + 字典系统」的参考书，不要当作技术架构的模板。**
> 它验证了「用户/角色/菜单/API/部门/岗位/字典」这套骨架的必要性；
> 它没解决（且是付费）的「多租户 + 行级数据权限」，正是 modu 的差异化价值所在；
> 它手工登记 API 的做法，在低码平台必须升级为「生成即登记」。
