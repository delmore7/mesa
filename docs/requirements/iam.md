# L1 平台骨架：用户 · 角色 · 组织 · 数据权限

> 状态：🟡 M0 已落地 + 服务端认证/授权已接（2026-11-01 复核）：`POST /api/auth/login` → JWT(HS256)，政策与前端同源于 `.modu/iam.json`，口令摘要落 server 自有库 `modu_auth_credential`（scrypt）。
> **2026-11-02 口径：IAM 是唯一授权源**——权限矩阵是 `rolePermissions` 的只读视图（§3.7），
> 系统骨架的用户/角色不再参与授权（§6.4），编辑仍走 headless。决策见 [studio-cockpit.md](studio-cockpit.md) §4。
> 相关代码：`packages/core/src/iam/`（model / seed / store / tier / projectFile）、`modu-server/src/{auth,authStore,jwtAuth}.ts`
> 验证：`npm run verify:iam` + `npm run verify:scope`（数据范围等价矩阵）+ `npm run verify:server`（认证/授权链路），断言条数以脚本输出为准；
> 原浏览器层门禁 `verify:iam:browser` 已随 studio 删除退役（替代者见 `platform/retired-gates.json`）
> **界面参考与差距清单**：[reference-simple-admin-vben5-ui.md](../archive/requirements/reference-simple-admin-vben5-ui.md)（📦 已归档；目标 studio IAM 页已删除）
> —— 本文件讲「骨架该有什么」（模型 / 表 / 权限语义），那份讲「骨架页该怎么长」（左树右表 / 树表 / 弹窗授权）。
> 2026-10-31 实测的判定层缺陷（`grant` 对超管不设防、`self` 范围不生效、组织树不按范围裁剪）**已修**，由 `verify:iam` 守口。

## 0. 实施进度（M0）

| 项 | 状态 | 说明 |
|---|---|---|
| IAM 数据模型 | ✅ | `packages/core/src/iam/model.ts`：组织 path / 权限码 / 数据范围五档（纯函数，可 Node 验证） |
| 种子数据 | ✅ | 四层组织、3 个内置角色、3 个演示账号（`admin` / `sha_admin` / `hz_admin`） |
| store 与防事故规则 | ✅ | 最后一个超管不可删/降权、不可自我降权、内置角色受保护、组织防环 |
| 登录门禁 | ✅ | 未登录只渲染登录页；嵌入模式（`?embed=1`）跳过 |
| IAM 管理页 | 📦 | 原 studio 的 IAM 管理页（组织树/用户表/权限矩阵）随 headless 收敛删除（2026-11-01）；编辑改走 MCP / `modu admin iam` / 手工 `.modu/iam.json`（§6）；**只读矩阵已随 cockpit 恢复（§3.7，✅ `pages/cockpit/permissions.tsx`）**，`verify:iam` 保模型与写路径守卫、不保 UI |
| cockpit 准入 | ✅ | 本机 sidecar **不设账号**：准入 = 回环 + Origin 校验 + 审计（AGENTS.md 2.3 v2.8）；`super_admin` / `modu.studio.access` 用于平台配置入口与 workbench 管理面端点（`iam/store.ts` 守口），远程 cockpit 需先立项做真实鉴权 |
| 数据范围裁剪 | ✅ | 唯一入口 `scopeFilter()` → `{ orgIds, ownerOnly }`；`visibleUsers()` / `visibleOrgs()` / `orgOptions()` / `orgMembers()` 全部经它裁剪（上海管理员只看到上海系 2 个组织，看不到杭州的人） |
| 服务端化 | ✅ | 已接 `modu-server`：`POST /api/auth/login` → JWT；casbin 授权器 + 数据范围条件注入（`modu-server/src/auth.ts`）；口令落 `modu_auth_credential` |
| 密码哈希 | ⚠️ | 服务端已用 scrypt（`modu-server/src/authStore.ts`）；浏览器本地键仍是 FNV-1a 占位（`packages/core/src/security/password.ts`），**不具备安全性** |

---

## 1. 目标

平台骨架必须**独立、自有、可读写**，与任何接入的业务数据源**物理隔离**。

- 用户体系：登录、会话、用户 CRUD、密码策略、状态管理。
- 角色权限：角色实体、角色-权限矩阵、用户-角色绑定、服务端执行。
- 组织架构：组织树（集团 → 区域 → 子公司 → 项目）、组织类型字典、组织-用户归属。
- 数据权限：**角色 × 权限码** → 数据范围（五档：`self` / `own_org` / `own_org_subtree` / `tenant` / `custom`，见 §3.3），行级过滤。
- 菜单管理：已有雏形，需补权限绑定。
- 数据存储层：modu 自有库（PG 优先），与接入数据源分离。

## 2. 现状

> 下表是 **M0 前基线（2026-10-28）**，为考古保留；当前进度见 §0。

| 能力 | 现状 | 说明 |
|---|---|---|
| 用户 | ❌ 0% | 无登录/会话；「身份」是策略文本里的字符串 |
| 角色 | 🟡 20% | casbin 模型可用，策略存前端 IndexedDB，无角色实体表 |
| 组织 | 🟡 15% | `OrgManagement.tsx` 只读展示示例库 `ia_csc.region_org` |
| 数据权限 | ❌ 0% | 无数据范围概念 |
| 菜单 | ✅ 75% | 树形编排、分组/资源/外链、排序、导入导出 |
| 存储层 | 🟡 20% | IndexedDB 仅存配置；无业务库 |

## 3. 设计

### 3.1 modu 自有库（独立 schema）

```sql
-- 建议独立 schema：modu_auth（或独立数据库）
-- 用户与角色
modu_user             (id, username, password_hash, nickname, email, mobile,
                       status, org_id, home_path, created_at, updated_at)
modu_role             (id, code, name, description, default_router,
                       is_builtin, is_protected, sort, status)
modu_user_role        (user_id, role_id)

-- 组织（集团-子公司-项目）
modu_org              (id, parent_id, code, name, org_type, path, leader, phone, email, sort, status)
modu_user_org         (user_id, org_id, is_primary)

-- 岗位（职务，与角色分离：岗位=干什么，角色=能干什么）
modu_position         (id, code, name, remark, sort, status)
modu_user_position    (user_id, position_id)

-- 权限（casbin + 可授权对象 + 数据范围）
modu_role_permission  (role_id, permission_code, data_scope, scope_config)
                                                       -- casbin p 行 + 数据范围（挂在角色×权限码上）
modu_permission       (code, resource, action, description, is_builtin)
                                                       -- 权限码目录，如 modu.definition.publish
modu_permission_object(id, obj, obj_type, title, group, resource_type)
                                                       -- 资源/页面/动作注册表，由生成器自动写入
modu_resource_acl     (id, resource_type, resource_id, subject_type, subject_id,
                       permission, effect, expires_at)
                                                       -- 单资源 ACL，deny 优先
modu_field_policy     (id, resource_type, resource_id, field_path,
                       subject_type, subject_id, access, effect)
                                                       -- 字段级 read/write/hidden

-- 菜单（带权限绑定）
modu_menu             (id, parent_id, menu_level, menu_type, code, path, name,
                       component, title, icon, hide_menu, permission_obj, sort, status)
modu_role_menu        (role_id, menu_id)

-- 字典（补值域缺口）
modu_dictionary       (id, name, title, description, status)
modu_dictionary_item  (id, dictionary_id, key, value, title, sort, status)

-- 会话（可登出、可踢人）
modu_token            (id, user_id, token_uuid, source, issued_at, expired_at, status, revoked_at)

-- 配置与审计
modu_config           (id, name, key, value, category, remark, sort, state)
modu_audit_log        (id, user_id, action, resource, detail, ip, created_at)
```

> 括号内为**建议表**；前八张参照 [reference-simple-admin.md](reference-simple-admin.md) 的骨架清单，
> 其余为 modu 特有（权限对象自动登记、数据范围、审计）。

**物理隔离要求**：
- 不与任何接入数据源同库同 schema。
- 接入数据源里若存在 `public.app_menu` / `app_role` / `casbin_rule`，它们是**数据源自己的业务表**，绝不作为 modu 的 IAM 存储（见 AGENTS.md 铁律 1）。

### 3.1.1 内置角色：super_admin

```jsonc
{
  "code": "super_admin",
  "name": "超级管理员",
  "is_builtin": true,      // 初始化时创建
  "is_protected": true,    // 不可删除、不可被非超管修改
  "permissions": ["*"],    // casbin: p, super_admin, *, *
  "data_scope": "tenant"   // 本租户内不设限；跨租户仍禁止
}
```

**它是 studio 的唯一准入条件**（studio 不设独立鉴权域，详见
[three-surfaces.md](../archive/requirements/three-surfaces.md) §8）。持有者可以是实施人员，也可以是客户管理员 ——
**只看授予关系，不看身份来源**。

| 防事故约束 | 行为 |
|---|---|
| 最后一个超管不可删除/降权 | 返回 `403 LAST_SUPER_ADMIN` |
| 超管不能自我降权 | 只能由另一个超管操作 |
| 超管的敏感操作必须审计 | 授权、改组织层级、改数据范围、改数据源、发布页面 |
| 交付退出检查 | 确认客户侧已有超管，并收回实施人员的超管 |

> 若某客户要求「实施人员绝不能进 studio」，用租户策略
> `modu_tenant_settings.studio_access_policy = "customer_only"` 实现，**不引入独立鉴权域**。

### 3.2 组织模型

```
集团 (org_type=group)
 └── 中心区域 (region)
      └── 项目公司 (company)
           └── 项目/厂站 (project)
```

- 用 `parent_id` + `path`（物化路径，如 `/1/12/35/`）实现树查询与「本组织及下级」的快速判定。
- `path` 前缀匹配 `LIKE '/1/12/%'` 比递归 CTE 快，适合数据权限过滤。
- 组织类型用字典表或枚举约束，避免自由文本（示例库里 `org_type` 是 varchar，导致低码只能生成「文本包含」筛选——这是要避免的反例）。

### 3.3 权限模型：单一路线（详见 [backend-reuse-and-permission.md](backend-reuse-and-permission.md)）

| 层 | 职责 | 执行位置 |
|---|---|---|
| casbin | 功能权限：`subject, object, action` | 服务端 API |
| **data_scope** | **数据权限：五档范围 → 生成 SQL 条件** | **服务端（唯一路线）** |
| 资源 ACL / 字段策略 | 单资源例外、字段裁剪 | 服务端 |
| ~~PG RLS~~ | ~~数据权限兜底~~ → **可选，仅租户隔离，默认关闭** | 数据库 |

**结构浏览权限（示例：把「端归属」问题降级为权限问题）**

| 权限码 | 默认 | 状态 | 说明 |
|---|---|---|---|
| `modu.schema.read` | **关闭** | 📋 已定义、未消费 | 允许在 workbench 只读浏览已授权资源的表结构。码在 `packages/core/src/iam/seed.ts` 注册，但**没有任何入口读它**——结构浏览面（原 studio 的 `#/explorer`）随 studio 删除已下线 |
| `modu.schema.read.sensitive` | **关闭** | 📋 未定义 | 额外允许看注释/默认值/外键等元数据细节（属将来面，当前 `iam/seed.ts` 无此码） |

> ⚠️ 本节是**口径示例**（原则：能被权限表达的不要用端划分表达），不是现状描述。
> 恢复结构浏览时先补消费点（菜单/路由 `canCode("modu.schema.read")`），再把
> AGENTS.md §七 断言 #9/#10 从 📋 升回 ✅——两条 📋 的完整理由见那里。

只读浏览仍受 `data_scope` 裁剪：范围外的表不出现。详见 [three-surfaces.md](../archive/requirements/three-surfaces.md) §10.3（📦 历史方案）。

**数据范围五档**（`self` / `own_org` / `own_org_subtree` / `tenant` / `custom`）挂在
**「角色 × 权限码」**上（`modu_role_permission.data_scope`），不是挂在角色上：
同一角色可以「对资源 A 看全部、对资源 B 只看本组织」。

**为什么不用 RLS 做业务数据权限**：多数据源（REST/OPCUA/MQTT）没有 RLS，
若权限依赖 RLS，平台会分裂成两套语义；且换库即废。详见评估文档。

### 3.4 菜单与权限绑定 ✅

`MenuItem.permission?: { obj, act }`，渲染时经纯函数 `filterMenuTree(tree, can)`：
- 声明了 `permission` 的菜单项要求 `can(obj, act)` 通过；
- 未声明视为可见（向后兼容）；
- 分组在子节点全不可见时自动消失（不留下空目录）；
- `enabled=false` 先被过滤。

侧边栏（`AppLayout`）已接入；菜单编辑抽屉可配「权限客体 + 动作」。断言见 `verify:iam` F 段。

### 3.5 可授权对象：生成即登记（关键）✅

权限管理页必须能列出「系统里所有可授权的对象」。低码平台每天生成新页面，**不能靠手工登记**。

```
生成页面 / 接入资源
        ↓
自动写入 modu_permission_object
   { obj: "ia_csc.region_org", obj_type: "resource", title: "组织架构", group: "ia_csc" }
   { obj: "/pages/org-workbench", obj_type: "page",     title: "组织工作台" }
   { obj: "/permissions",       obj_type: "platform",  title: "权限管理" }
        ↓
权限管理页列出全部对象 → 勾选 → 写 modu_role_permission（casbin p 行）
```

> 参考 simple-admin 的 `sys_apis` 思路，但**反其道**：它是手工逐条 `SetPath` 初始化，
> 低码平台必须由生成器自动写入（见 [reference-simple-admin.md](reference-simple-admin.md) §4）。

**已落地（P1-1）**：

| 件 | 位置 | 职责 |
|---|---|---|
| 对象构造 | `iam/model.ts` `buildPermissionObjects()` | 资源页 → `read`+`update` 两条；低码页面 → `read` 一条（纯函数） |
| 注册表 | `iam/store.ts` `registerPermissionObjects()` / `unregisterPermissionObjects()` | 内存持有；`permissionDefs()` = 内置 8 条 + 动态对象；内置码拒绝注销 |
| 同步器 | `iam/registry.ts` `installPermissionRegistry()` | 订阅 `resourceStore`/`specStore`，**全量重算**而非增量累加（避免「资源删了、权限码还在」） |
| 装配 | `config/bootstrap.ts` | 水合后安装；只出现在 shell 层，iam 不反向依赖 L2 |

**为什么注册表不持久化**：资源页/低码页面本身已经持久化（各自的 store），
权限对象是它们的**派生视图**。存两份必然漂移；每次变更全量重算 + 差异注销才是自洽的。

**实测**：生成 3 张 mock 表后，权限矩阵的 `resource` 域自动出现
`demo.customers` / `demo.orders` / `demo.tickets` 各 2 条（read + update）；
`page` 域出现 3 条低码页面权限。停用某资源后其权限码自动消失。

### 3.6 字典系统：补 modu 的值域缺口

`modu_dictionary` + `modu_dictionary_item` 提供二维枚举，直接喂给 `ColumnMeta.enumValues`：

```
modu_dictionary      : { name: "org_type", title: "组织类型" }
modu_dictionary_item : { dictionary_id: ..., key: "group",    value: "集团" }
                       { dictionary_id: ..., key: "region",   value: "中心区域" }
                       { dictionary_id: ..., key: "company",  value: "项目公司" }
                       { dictionary_id: ..., key: "project",  value: "项目" }
```

`SchemaOverlay.semantics` 允许 `enumRef: "dict:org_type"`，生成器据此把筛选渲染成下拉。
一个字典可被多表复用（多个表的 `status` 共用一个字典），改字典全局生效。

### 3.7 权限矩阵：只读视图（✅ cockpit `pages/cockpit/permissions.tsx`）

矩阵不是第四张表，**只是 `rolePermissions` 的展示层**。三类对象分开表达，不混成「页面 × 动作」一张表：

| 对象类 | 权限码 | 动作 | 来源 |
|---|---|---|---|
| 页面可见性 | `modu.page.<pageId>.read` | `read` | `specStore` → `buildPermissionObjects()` |
| 数据源资源 | `modu.resource.<schema.table>.read|update` | `read` / `update` | 资源注册 → 同上 |
| 系统页动作 | `modu.system.<section>.read|write` | `read` / `write` | `SYSTEM_PERMISSIONS` |

四条硬约束：

1. **删除类权限码暂不生成**：写网关开放前不展示不可执行的动作。
   **资源动作词表只有一份**：`RESOURCE_ACTIONS = read | update`（[iam/model.ts](../../packages/core/src/iam/model.ts)），
   矩阵的格子与服务端写网关（[dataProxy.ts](../../modu-server/src/dataProxy.ts) 的 `resourcePermission(resource, "update")`）
   共用同一构造器——历史上网关自造过 `.write`，表现是「矩阵勾了编辑、写照样 403」，`verify:iam` 已加源码扫描防复发。
   系统页的 `write`（`modu.system.<section>.read|write`）是另一套词表，与此无关。
2. **配置类权限码不进项目矩阵**：`modu.studio.access` 决定谁能进 cockpit，属于平台级，不按项目授予。
3. **数据范围仍挂「角色 × 权限码」**（§3.3 铁律 7）：矩阵每格展示 `dataScope` + `scopeOrgIds`，
   不把范围挪到角色上，也不写进 casbin。
4. **只读**：矩阵不改任何数据；勾选/改范围产出 **ChangeSet 草稿**（[studio-cockpit.md](studio-cockpit.md) §5），
   落文件由 `modu change apply` 完成——apply 对 `kind:"iam"` 内联复用 `iamWrite` 的同一校验实现
   （AGENTS.md 2.3 v2.11 ①：悬空 roleId、无超管兜底在应用器被拒），cockpit 自身不写。

> **差距补齐（2026-11-05，wip/iam-matrix 批次并入 main）**：`modu-server/src/cockpitMatrix.ts` 现已产出
> **三类对象齐全**的矩阵行——页面可见性、数据源资源（`read` / `update` 分格，附 `writable` 判定与
> 写通道 `writeHint`）、平台管理五页（读 + 维护行，全部「可授权、不可编排」）；每格经 `cellOf()`
> 带出 `dataScope` + `scopeOrgIds`。编辑侧 `pages/cockpit/permissions.tsx`（已挂 `frame.tsx`）+
> `permissionGrants.ts`（勾选 → `buildCandidateIam` 拼候选 iam.json → 提案）+ `permissionScopeEditor.tsx`
> （范围编辑）构成「只读查看并勾选产出提案」的完整链路。
>
> **已收口（2026-11-11）**：① 矩阵编辑链路（`permissionGrants` / `permissionScopeEditor` / 候选 iam 拼装）
> 现有门禁直接断言：`verify:changeset` §10 共 19 条，从「格子基线读 legacy `permission` 字段」一路走到
> 「候选 → ChangeSet(kind:iam) → approve → apply 落盘 → 回滚复原」，中途断言规范形态、`custom` 无组织的
> 双防线（`submitProblems` 提前拦 + `validateIamAuth` 兜底）、改档/撤销的 diff 行、三种锁定理由。
> `permissions.tsx` 头注那句「`verify:changeset` 直接调它跑断言」此前是**空头承诺**（脚本里一条相关断言都没有），
> 现在兑现了——头注承诺门禁而门禁不存在，比不写头注更坏。
>
> **仍登记的缺口**：② 浏览器本地密码键仍是
> FNV-1a 占位（§0 ⚠️）；③ §6.4 的 P2 账号**迁移工具已交付**（`modu admin iam migrate`，
> `iamMigrateCli.ts` + `packages/core/src/system/iamMigrate.ts`，由 `verify:iam-migrate` 守幂等与冲突上报），
> **未收口的是落地**：旧 `pages/system/{users,roles}` 两页仍在线（只读保留）、存量项目尚未逐个执行迁移。

## 4. 验收标准

1. 能登录/登出，会话失效后受保护接口返回 401。
2. 用户 A（子公司管理员）在组织管理中只能看到本公司及下级组织。
3. 用户 B（普通员工）看不到「权限管理」菜单，且直接访问 `#/permissions` 返回 403。
4. 组织树支持增删改，改动后 `path` 自动维护。
5. 角色-权限矩阵可在 cockpit **只读查看**并勾选产出提案；`modu change apply` 内联同一 IAM 校验后落盘（2026-11-05 v2.11 ① 口径）。**三对象类 + 数据范围齐全**是验收目标，当前差距见 §3.7 末尾登记。
6. modu 自有库与接入数据源无任何表重叠。
7. **生成一个新低码页面后，权限管理页立即出现该页面作为可授权对象**（生成即登记）。
8. **给字段配置字典后，列表筛选自动变为下拉**，且改字典项全局生效。
9. 登出后旧 token 立即失效；「踢下线」可一次性作废某用户全部会话。

## 5. 迁移影响

> 本节是 M0 前的迁移设想（`src/...` 为旧仓布局），**已被 §3.5「生成即登记」与 §6 项目文件形态取代（2026-11-01）**，仅留作历史记录。

- `src/pages/OrgManagement.tsx` 的数据来源从 `ia_csc.region_org` 切到 `modu_org`，页面结构（树+详情+下级+成员）可保留。
- `src/permission/store.ts` 的策略读写改为调服务端 API，前端只缓存只读快照。
- `src/config/keys.ts` 增加 `iam` 命名空间（或在服务端存储，前端不再落 IndexedDB）。
- `src/grow/generator.ts` 生成页面时增加一步：写入 `modu_permission_object`。

## 6. `.modu/iam.json` 字段说明（项目文件形态，2026-10-31）

> 项目模式下（打开项目 = 只读接管），L1 骨架的授权数据落 `<项目>/.modu/iam.json`，
> 一项目一份、git 跟踪。拆分/合并逻辑在 `packages/core/src/iam/projectFile.ts`，
> 载体演进（文件 → modu 自有库）见 studio-scope.md §1b；服务端落地后本节即导入格式说明。

### 6.1 文件纪律（先读这个再手改）

- **MCP 对本文件无写通道**（AGENTS.md 窄例外 3 v2 ③）：只读。人工手改允许——它是普通 JSON 文件，
  cockpit / workbench 刷新（重新水合）后生效。**推荐写路径**：`modu admin iam set --dry-run` 校验 → 落文件
  （备份到 `.modu/.backup/` + 审计 `.modu/audit/admin.jsonl`），避免手改绕过引用完整性检查。
- **永不承载口令材料**：`passwordHash` / `session` 出现在文件里会被加载时的 sanitize
  **防御性剥离并告警**（`WorkspaceLoadIssue`，见 bootstrap 控制台）。口令摘要只存浏览器本地键
  `oct-modu:<appId>:iam-credentials:v1`，会话存 `…:iam-session:v1`。
- **运行时防事故不守手改**：`LAST_SUPER_ADMIN` / 超管不可自我降权等守卫在 iamStore 的写路径上，
  手改文件绕过它们——把最后一个超管删掉/停用会导致**无人能进 cockpit**，只能用 git 回滚该文件。
  手改前先 commit 或备份；改完用 admin 登录验证一次再继续。
- 文件加载失败不静默：坏 JSON / 缺字段会以 `WorkspaceLoadIssue` 显式报出（工作区页可见）。

### 6.2 字段说明

```jsonc
{
  "version": 1,                    // 固定为 1；缺失或其它值 → 整个文件判非法
  "users": [                       // 用户（授权数据；禁止 passwordHash）
    {
      "id": "u_admin",             // 稳定 id（userRoles 引用它）
      "username": "admin",         // 登录名，唯一
      "nickname": "管理员",         // 显示名
      "email": "", "mobile": "",   // 可选
      "status": "active",          // active | disabled（disabled 不可登录，含超管）
      "orgId": "org_root",         // 主组织 → 数据范围（own_org*）按它算
      "createdAt": 0, "updatedAt": 0
    }
  ],
  "roles": [                       // 角色
    {
      "id": "r_admin", "code": "super_admin",  // code=super_admin 即超管（cockpit 准入，isBuiltin+isProtected 语义）
      "name": "超级管理员", "description": "",
      "isBuiltin": true,           // 内置角色不可删
      "isProtected": true,         // 受保护：非超管不可改
      "sort": 1
    }
  ],
  "userRoles": [                   // 用户 ↔ 角色（多对多）
    { "userId": "u_admin", "roleId": "r_admin" }
  ],
  "orgs": [                        // 组织树：parent_id + path 物化路径（铁律 6）
    {
      "id": "org_root", "parentId": null,      // 根的 parentId 必须是 null
      "code": "HQ", "name": "总部",
      "orgType": "group",           // group | region | company | project
      "path": "/org_root/",         // 首尾带斜杠；own_org_subtree 靠前缀匹配，**手改后必须保持一致**
      "leader": "", "phone": "",    // 可选
      "sort": 1, "status": "active"
    }
  ],
  "rolePermissions": [             // 角色 × 权限码 → 数据范围（铁律 7：范围挂在这里，不进 casbin）
    {
      "roleId": "r_manager",
      "permissionCode": "modu.resource.demo.orders.read",  // 或 modu.page.<pageId>.read / modu.studio.access
      "dataScope": "own_org_subtree",  // self | own_org | own_org_subtree | tenant | custom
      "scopeOrgIds": ["org_a"]         // 仅 dataScope=custom 时生效
    }
  ]
}
```

### 6.3 改动生效方式

| 改动 | 生效 |
|---|---|
| 手改文件 | cockpit / workbench 刷新（重新水合 ConfigSource）后生效；hub 起的 workbench 重启 hub 后生效 |
| `modu admin iam set` | 校验 → 备份 → 原子写 → 审计；下一次水合生效（server 侧重启 `serve` 后读到新政策） |
| cockpit 矩阵（📋 规划） | 只读；勾选产出 ChangeSet 草稿 → 走上一行，不直接写 |
| 口令 | 不在本文件——登录口令摘要落 server 自有库 `modu_auth_credential`（scrypt）；浏览器本地键 `iam-credentials` 仅本地项目模式 |

### 6.4 账号单一来源（2026-11-02）

**一个项目只有一份账号与授权数据：`.modu/iam.json`（授权）+ `modu_auth_credential`（口令摘要）。**

- 系统骨架（[system-skeleton.md](system-skeleton.md)）的 `modu_sys_user` / `modu_sys_role` **不再参与登录与授权**：
  `iamStore` 的 `useAuthenticated` / `can` / `scopeFilterOf` 只读 IAM，判定链里没有系统骨架表。
- 为什么收敛：双轨会让同一业务人员有两个账号、两套角色，菜单可见性与数据范围各算一遍；
  原「不同步」的隔离理由（避免配置端依赖业务端）由「IAM 数据按项目隔离」实现，不再需要第二套用户表。
- **旧数据只读保留**：`modu_sys_user` / `modu_sys_role` 表不删（回滚安全），页面不再读写它们；
  需要展示历史账号时作为业务数据展示，不作为授权依据。
- 迁移（P2）：**工具已交付、落地未完成**。`modu admin iam migrate`（`modu-server/src/iamMigrateCli.ts`
  → `packages/core/src/system/iamMigrate.ts` 的 `planAccountMigration()`）按 username 合并进
  `.modu/iam.json`，同名不同 id / 角色名覆盖 / 超管为空 / 口令摘要残留四类冲突**逐条上报不自动裁决**，
  二次执行字节相同（幂等），缺 super_admin 拒绝落盘——由 `npm run verify:iam-migrate` 守。
  仍未完成：① 存量项目**各自执行一次**迁移（工具不会自动跑）；② 口令搬运不了，迁移后需重置；
  ③ 系统页面的用户/角色两页**尚未下线**（只读保留，判定链不读它们）。菜单与字典保留。
