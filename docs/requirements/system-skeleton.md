# 系统管理骨架：用户 · 角色 · 菜单 · 数据字典

> 状态：✅ 已落地（N 卡 R2-A：服务端存储 + spec.json 声明 + workbench 五页切端点；浏览器不再持库）
> **2026-11-02 口径（v2.6）：本模块收窄为「菜单 + 字典」**——用户/角色不再作为授权源，
> 登录与授权统一到项目 IAM（[iam.md](iam.md) §6.4）；迁移（P2）前页面保留，但授权不看它们。
> 决策见 [studio-cockpit.md](studio-cockpit.md) §4.5。
> 属 **L1 平台骨架**，落在 **workbench**（业务台），是「新建项目」的默认模板。
> 相关代码：`packages/core/src/system/`（模型 / spec / 迁移 / 仓储 / 服务 / store）、
> `packages/core/src/pages/system/`（四个页面目录）。
> 验证：`npm run verify:system`（契约 + 真跑 PGlite，49 项，零浏览器）、
> `npm run verify:system:browser`（真实 Chromium + 契约服务端（真实 handler + 内存 PGlite）+ 真 hub，11 项，已进 `verify:all`）。
> 截图：`docs/screenshots/system-01-users.png`、`system-03-dicts.png`。

---

## 0. 目标 / 现状 / 差距 / 验收标准

**目标**：新建的**每个项目**，打开 workbench 就自带一套可用的系统管理——菜单、数据字典
（用户/角色见 v2.6 口径）；数据存在 modu 自有库，界面开箱即用，不需要先接数据源、不需要写页面。

> **2026-11-02 收窄**：用户/角色并入项目 IAM（一份 `.modu/iam.json`，按项目隔离），
> 本模块只保留**骨架导航**与**业务枚举**两件真正属于项目模板的东西。

**现状（M0）**：

| 项 | 状态 | 说明 |
|---|---|---|
| 存储 | ✅ | **服务端库**（`modu_sys_*`，PGlite 开发态 / 真 PG 生产态），与接入数据源物理隔离；浏览器不再开库 |
| 声明 | ✅ | `.modu/system.json`（= `system` 配置），**只落差异**（见 §3），可校验、可 diff、可版本化；缺省用内置 spec |
| 用户 | ✅ | CRUD、启停、改密、多角色、组织编码；用户名唯一 |
| 角色 | ✅ | CRUD、内置/受保护标记、数据范围、用户绑定；权限码计数 + 驾驶舱矩阵深链（`VITE_COCKPIT_URL` / `__MODU_COCKPIT_URL__`，本机默认 5191/5190） |
| 菜单 | ✅ | 骨架自身导航注册表（分组/页面/外链、可见性、排序、权限码） |
| 数据字典 | ✅ | 字典 + 字典项（值/标签/颜色/排序/停用），供业务枚举复用 |
| 审计 | ✅ | 所有写操作落 `modu_sys_audit`（actor / action / entity / detail） |
| 防事故 | ✅ | 最后一个管理员不可删除/停用/降权；不会删掉自己 |
| 服务端化 | ⏳ | PGlite 是当前阶段的**自有库实现**；服务端落地后换成 PG 连接，`repository.ts` 的 SQL 与 `service.ts` 的规则不变 |
| 密码哈希 | ⚠️ | 复用 `iam/seed.ts` 的 `weakHash` 占位，**不具安全性**；服务端阶段换 argon2/bcrypt |

**差距**：组织架构不在本模块（它属于 studio 的平台 IAM，见 §1）；字段级权限、资源 ACL 未接；
用户与 studio 平台 IAM 的用户表**不是同一张表**（见 §1.2）。

**验收标准**：

| 门禁 | 断言 |
|---|---|
| `verify:system` | 49 项：迁移幂等、种子幂等、唯一性、级联、事务原子性、防事故、spec 校验/合并、**scaffold 差异拷贝回归探针**、库隔离、**零网络** |
| `verify:system:browser` | 11 项：真实 Chromium + 真实 handler + 内存 PGlite + 真 hub；五页渲染、**单应用 `/api` 前缀**、菜单同步写入、无控制台错误 |
| `verify:layout` | 一页一目录：`pages/system` 4 个子目录 + 域入口 index.tsx |
| `verify:surfaces` | workbench 产物含骨架页特征串；studio 产物不含；routes 引用方向正确 |
| `verify:workspace` | 新项目骨架含极简差异 `.modu/system.json`（`{"version": 1}`，合并 base 后过 `validateSystemSpec`）、不含口令 |

---

## 0.1 实战修复（2026-10-29：项目模式的三个接线缺口）

把一个真实项目（my-shop）跑起来时暴露的问题，都已修：

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 侧栏没有「系统管理」组 | 项目创建于 `system` feature 之前；`.modu/system.json` 缺失 | 补 `features += system` 与 `system.json`（当时曾落 `defaultSystemSpec()` 全量；2026-11-03 P1 起只落差异 `{"version": 1}`，见 §3） |
| 2 | 项目新模式**新建**的项目没有「总览」 | 脚手架 `features` 漏了 `dashboard`，而 `#/` 由它 gate | 脚手架补 `dashboard`（`workspace/scaffold.ts`） |
| 3 | 系统管理页**结构在、数据永远空** | ① `bootstrap.ts` 没调 `systemStore.hydrate()`；② hub 静态服务缺 `.wasm` MIME，浏览器拒绝编译 PGlite | ① bootstrap 在 workbench + 有 system feature 时唤起 hydrate（不 await）；② hub MIME 表补 `application/wasm` |

第 3 条的两个子问题各自都会导致"空表"，且**都不报错**——一个静默不初始化，一个把 wasm 当二进制下发。
`verify:hub` 新增 wasm 探测断言；`verify:workspace` 已有「脚手架含 dashboard」的可加断言点。

> 另：项目目录里曾有 77 条 `resources.json`（整库 introspection 的批量生成物，列配置全空），
> 让「已生成页面」显示 77。项目模式的 `resources` 应只含**显式生成的资源页**，已清理。

## 1. 归属：为什么在 workbench（历史判定；授权部分已被 v2.6 取代）

### 1.1 两个"系统管理"不是一回事

AGENTS.md 2.3 硬规则 2 的属性是「**平台**的用户/角色/组织归配置端」——那是**配置台自身**的
准入与授权（谁能进 cockpit、谁改哪个配置），一套平台只有一份。

本项目新增的是**项目模板自带的系统管理**：每个项目都是一套独立业务系统，
它需要自己的菜单（业务导航）、自己的字典（业务枚举）。这些数据**属于该项目**，随项目走。

| 维度 | 项目 IAM（唯一授权源） | 项目系统管理（workbench 骨架） |
|---|---|---|
| 数据表 | `.modu/iam.json`（`IamState`） | PGlite `modu_sys_*` |
| 作用域 | 项目级，每个 appId 一份 | 项目级，每个 appId 一套（库名带 appId） |
| 典型操作 | 建账号/角色、配数据范围、授权页面与资源 | 配骨架菜单、维护业务枚举 |
| 谁能改 | IAM 角色授权（`rolePermissions`） | 项目管理员（`modu.system.menu.*` / `modu.system.dict.*`） |
| 界面 | `modu admin iam` + cockpit 只读矩阵（📋） | `packages/core/src/pages/system`（菜单/字典） |

**v2.6 口径（2026-11-02）**：两者**收敛为一轨**——业务账号就是 IAM 用户，业务角色就是 IAM 角色
（`rolePermissions` 带数据范围），不再维护第二套用户表；`modu_sys_user/role` 只读保留，
不参与登录与授权。项目要接平台 SSO，走集成（`docs/requirements/integration.md`），不是共享表。

### 1.2 为什么数据必须落 PGlite，而不是 JSON 文件

- 用户/角色/字典是**有约束的关系数据**（唯一键、外键、级联、连接查询）。
  用 JSON 表达这些约束，等于在应用层重写数据库（本项目已经吃过 `iam` 状态数组的苦）。
- PGlite 是**真 PostgreSQL**：今天写的 SQL，服务端阶段原样搬到 PG 上跑，
  `repository.ts` 不用重写。用 JSON 存的骨架届时是**全量重写**。
- 「配置」与「数据」要分开：`.modu/system.json` 是**配置**（进 git、可 diff、可校验），
  PGlite 是**运行时数据**（含口令摘要，**绝不进项目目录**）。

---

## 2. 数据模型（PGlite，schema = 默认 public，表名前缀 `modu_sys_`）

| 表 | 关键列 | 说明 |
|---|---|---|
| `modu_sys_meta` | `key, value, updated_at` | 迁移版本等元信息 |
| `modu_sys_user` | `id, username(unique), password_hash, nickname, email, mobile, status, org_code, remark, created_at, updated_at` | ⚠️ 业务账号；**v2.6 起不参与登录与授权**，只读保留。收敛工具 `modu admin iam migrate` 已交付（见 [iam.md](iam.md) §6.4），**页下线要等存量项目逐次迁移完** |
| `modu_sys_role` | `id, code(unique), name, description, data_scope, is_builtin, is_protected, sort, status` | ⚠️ 角色；**无权限码**，`data_scope` 未接判定链；同上只读保留 |
| `modu_sys_user_role` | `(user_id, role_id)` | ⚠️ 多对多；只读保留（不再作为授权依据） |
| `modu_sys_menu` | `id, parent_id, code(unique), title, kind, path, icon, permission_code, sort, visible` | 骨架导航注册表；`kind ∈ group/page/link` |
| `modu_sys_dict` | `id, code(unique), name, description, status` | 字典（类型级） |
| `modu_sys_dict_item` | `id, dict_code, value, label, color, sort, status`，`unique(dict_code, value)` | 字典项 |
| `modu_sys_audit` | `id(bigserial), actor, action, entity, entity_id, detail(jsonb), created_at` | 审计流水，只增不改 |

**为什么单独一个库**：`modu_sys_*` 与配置走两条路——配置走 `ConfigSource`（项目目录 / hub），
数据走服务端 SQL，且骨架库与项目库是两个 dataDir（见 AGENTS 2.2.1）。混在一起会让
「项目目录可 git」这条约束失效（数据里有口令摘要/审计），也会让两个 PGlite 实例抢同一目录。

### 2.1 迁移

`schema.ts` 里是**版本化 DDL 数组**，`db.ts` 按 `modu_sys_meta.schema_version` 顺序执行，
每个版本一个事务。已执行版本不重跑（幂等）；版本号只能加，不能改（改历史版本会让老库漂移）。

### 2.2 管理审计落点（附件 / IAM，P-20261203）

此前附件通道与 IAM 写只有 `.modu/audit/admin.jsonl`，`modu_sys_audit` 只有业务命令审计——
管理操作因此不可 SQL 查询、不随库迁移。现在两者共享 `modu-server/src/adminAudit.ts`：

- 有库句柄时默认 `both`：同一事件先写文件、再写 `modu_sys_audit`（`create table if not exists`
  懒建，按库句柄缓存，不改上面 §2.1 的迁移数组）；
- 落点可配：`MODU_AUDIT_SINK=file|db|both`；`file` 只写 JSONL，`db` 只写库（无句柄直接抛）；
- 被拒请求（401/403/400/413/502）同样入库，`detail` 留 `result/code/reason`；
- 对账：每条事件一个 `eventId`（JSONL 行的 `eventId` = DB 行 `detail.eventId`）；
  `GET /api/system/audit` 在合并三源后按它去重（`counts` 仍是各源原始条数，
  且 `source=config` 过滤发生在去重之前，不会被吞掉）；
- DB 写失败抛出（fail-closed，不静默）；IAM 写与审计写**未同事务**，
  最终一致窗口 = 一次 SQL 往返（先文件后库，避免库回滚留下幽灵文件行）。

```sql
select created_at, actor, action, entity_id,
       detail->>'result' as result, detail->>'code' as code, detail->>'reason' as reason
from modu_sys_audit
where action like 'attachment.%' or action like 'iam.%'
order by created_at desc limit 50;
```

自检：`npm run verify:audit-sink`（PGlite 内存库 + 真附件 handler，30+ 断言，零外网）。

---

## 3. 声明：`.modu/system.json`（= 配置键 `system`）

铁律 4 要求生成物可校验；骨架的「长什么样」也必须是配置，而不是散落在 JSX 里的常量。

下面是 base（`defaultSystemSpec()`）的完整形状，供参考；**项目文件只写要定制的条目**
（如改某个页的标题/图标、加业务字典），不要把这份全量拷进项目：

```jsonc
{
  "version": 1,
  "title": "系统管理",
  "pages": [
    { "id": "users",  "title": "用户管理", "path": "/system/users",
      "icon": "TeamOutlined", "sort": 10, "permission": "modu.system.user.read" },
    { "id": "roles",  "title": "角色管理", "path": "/system/roles",
      "icon": "SafetyCertificateOutlined", "sort": 20, "permission": "modu.system.role.read" },
    { "id": "menus",  "title": "菜单管理", "path": "/system/menus",
      "icon": "MenuOutlined", "sort": 30, "permission": "modu.system.menu.read" },
    { "id": "dicts",  "title": "数据字典", "path": "/system/dicts",
      "icon": "BookOutlined", "sort": 40, "permission": "modu.system.dict.read" }
  ],
  "dictionaries": [
    { "code": "sys_user_status", "name": "用户状态",
      "items": [{ "value": "active", "label": "启用", "sort": 1 },
                { "value": "disabled", "label": "停用", "sort": 2 }] }
  ],
  "seed": {
    "roles": [{ "code": "sys_admin", "name": "系统管理员", "dataScope": "tenant",
                "isBuiltin": true, "isProtected": true }],
    "users": [{ "username": "admin", "nickname": "系统管理员", "roleCodes": ["sys_admin"] }]
  }
}
```

规则：

1. **项目只落差异（决策 D5）**：创建项目时 scaffold 只写极简骨架 `{"version": 1}`，
   **不拷贝 base 全量**——base 随运行时版本演进（改图标/加字典），由 `mergeSystemSpec()`
   的合并语义兜底到达项目；全量拷贝会让平台对骨架的修复永远到不了老项目。
   项目没写 `.modu/system.json` 时用 `defaultSystemSpec()`；写了则**按 id 合并**
   （缺的字段取默认），坏字段给校验错误而不是白屏。
2. **校验对象是合并后的 spec**：`validateSystemSpec()` 是纯函数，零副作用，可在 Node 跑。
   运行时（`store.readSpec`）与 `verify:system` 校验的都是 `mergeSystemSpec(raw)` 的**结果**，
   不是原始差异文件（直接校验 raw 会把合法的极简骨架误判成缺 title/pages 的坏文件）；
   原始文件不是对象仍报错，不静默降级。
3. **陈旧全量拷贝**：历史项目里与 base 逐字段全等的条目即陈旧拷贝，`modu check` 的
   system.json section 逐条 warning「平台对该字段的修复不会生效」，`modu check --fix`
   把它们剥离、收敛为纯差异（与 base 不全等的条目与未知键原样保留，不碰用户定制）。
   **`--fix` 的边界**：只能识别与**当前** base 逐字段全等的条目；base 已演进过的历史文件，
   旧拷贝与真实定制无法机械区分（会被当定制保留）。
4. **只声明"长什么样"**：页面标题、图标、排序、权限码、初始角色/账号、内置字典都在这里；
   不在这里写任何口令（种子账号的初始口令来自 `SEED_PASSWORD` 常量，**不进文件**）。
5. **页面实现是强类型 React，不由 spec 动态渲染**：骨架需要事务、约束、校验、联动，
   PageSpec 的物料层表达不了；spec 只负责**配置面**（这是与「页面编排」的分工，
   见 `docs/archive/requirements/page-editor.md`）。

---

## 4. 权限码（并入平台权限目录，铁律 7）

> **2026-11-02**：`modu.system.user.*` / `modu.system.role.*` 随用户/角色迁移**下线**（P2）；
> 保留 `modu.system.menu.*` / `modu.system.dict.*`，在权限矩阵里属「系统页动作」类（iam.md §3.7）。

| 权限码 | 说明 |
|---|---|
| `modu.system.user.read` / `.write` | 查看 / 增改停用用户 |
| `modu.system.role.read` / `.write` | 查看 / 增改角色与授权 |
| `modu.system.menu.read` / `.write` | 查看 / 维护骨架菜单 |
| `modu.system.dict.read` / `.write` | 查看 / 维护数据字典 |

- **超管不靠权限码授予通过**：`builtinPermissionDefs()` 里**没有** `modu.system.*`（见 `packages/core/src/iam/seed.ts`）；
  超管恒通过靠判定入口 `canRead()` / `canWrite()` 先查 `currentIsSuperAdmin()`（`components/system-kit/permissions.ts`）。
- 老库（已持久化的 `iam` 状态）没有这些授予时，判定回退到平台 IAM 读写码
  （`modu.iam.user.read` / `.write`），避免「升级后管理员进不去自己的系统」。
- 权限码全集由 `system/types.ts` 的 `allSystemPermissionCodes()` 提供；**前端判定只是 UX**。
  截至 2026-11-01，服务端 casbin 执行覆盖的是平台 IAM 权限码（`modu.iam.*`）与资源权限，
  `modu.system.*` 尚未在服务端执行（待补，见平台矩阵）。

---

## 5. 页面（一页一目录，`verify:layout` 守护）

```
packages/core/src/pages/system/
├── index.tsx              编排：Tab + 守卫 + 加载态；当前分区由 URL 段 useMemo 推导（无独立 hook 文件）
├── users/{index.tsx,UserTable.tsx,UserFormModal.tsx,useUserActions.ts}
├── roles/{index.tsx,RoleTable.tsx,RoleFormModal.tsx,RoleNotice.tsx}
├── menus/{index.tsx,MenuTable.tsx,MenuEditModal.tsx}
└── dictionaries/{index.tsx,DictTable.tsx,DictItemTable.tsx,DictFormModal.tsx,DictItemModal.tsx,useDictActions.ts,useDictSelection.ts}
```

权限判定与通用反馈在 `packages/core/src/components/system-kit/`（`permissions.ts` / `gate.tsx` / `feedback.tsx`）。

路由：`#/system` → 用户；`#/system/roles`、`#/system/menus`、`#/system/dicts`。
端归属：`ROUTE_SURFACE.system = "workbench"`（`packages/core/src/surface/index.ts`）。

**侧栏接入**：workbench 的内置「系统」组由 `systemStore` 的菜单注册表生成
（spec.pages + `modu_sys_menu` 覆盖），因此每个项目可以按需改名/隐藏/排序，
不需要改代码或重新构建。业务菜单仍来自 `menus.json`（两套不混：骨架导航 vs 业务导航）。

---

## 6. 与其他模块的边界

| 相邻能力 | 关系 |
|---|---|
| 页面编排（PageSpec） | 骨架页不是 spec 渲染产物；spec 只声明骨架配置面 |
| 平台 IAM（唯一授权源） | 用户/角色/组织/授权在项目 `.modu/iam.json`（[iam.md](iam.md) §6.4）；本模块只保留菜单与字典，旧用户/角色表只读 |
| 接入数据源 | **零关系**：PGlite 是 modu 自有库，读写在自有库内（铁律 2「自有库正常读写」）；接入数据源仍全程只读 |
| 组织架构 | 本模块只存 `org_code` 文本；组织树属于平台 IAM，待项目级组织需求明确后再单独设计 |
| 服务端 | 换 PG 连接即可；`service.ts` 的规则（唯一性、防事故、审计）先于存储实现，不依赖 PGlite 特性 |

---

## 7. 验收（已实现，`npm run verify:system`）

| # | 断言 | 状态 |
|---|---|---|
| 1 | 迁移可重复执行，`schema_version` 单调递增且不重跑 | ✅ |
| 2 | 出厂种子：2 个内置角色 + 1 个管理员 + 4 个内置字典（12 项）；重复播种不重复 | ✅ |
| 3 | 用户 CRUD：用户名唯一（大小写归一）、口令只存摘要、编辑不改口令则保留、停用后校验被拒 | ✅ |
| 4 | 角色 CRUD：受保护/内置角色不可删、有成员不可删（IN_USE）、受保护不可停用 | ✅ |
| 5 | **最后一个管理员不可删除 / 停用 / 摘掉管理员角色**；不能删除/停用自己 | ✅ |
| 6 | 菜单：spec 声明驱动分组与子项、`#/system` 落到排序最前的分区、全部页有权限码 | ✅ |
| 7 | 字典：`(dict_code, value)` 唯一、改值=删旧插新、删除字典级联删项 | ✅ |
| 8 | 审计：每个写操作恰好一条；**失败的写操作不留审计也不留半截数据**（事务原子性） | ✅ |
| 9 | spec：缺省可用、坏 spec 报错可读、合并后不丢默认、非法分区 id 被忽略 | ✅ |
| 10 | 隔离：库名带 appId、两个应用数据互不可见、**过程中零网络请求** | ✅ |

浏览器层（`npm run verify:system:browser`，需先 `build:workbench`；已进 `verify:all`）：

| # | 断言 | 说明 |
|---|---|---|
| 11 | 五页渲染（用户/角色/菜单/字典/审计） | 端到端链路 |
| 12 | 所有系统请求都带 `/api` 前缀 | 守住单应用 `/system/*` 404 的回归 |
| 13 | 菜单「按 spec 重新同步」写入走通 | 真实 handler + 审计 |
| 14 | 无控制台错误 | 渲染与请求都干净 |
| 15 | 用**契约服务端**（真实 handler + 内存 PGlite）而非手写 JSON | 契约不漂移；不引 Fastify/JWT/MBEL wasm |

---

## 8. 回滚

- 关闭：把 `system` 从项目 `project.json` 的 `features` 移除 → 菜单与路由自动消失，
  数据仍在地（下次开启即恢复）。
- 用户/角色迁移（P2）：旧 `modu_sys_user/role` 表**不删、只读**；回滚 = 恢复系统页读它们（数据未动），
  `.modu/iam.json` 不受影响——两条路互不写对方。
- 换存储：只替换 `db.ts`（PGlite → 服务端 PG 连接），`repository.ts` 的 SQL 与
  `service.ts` 的规则不动；`verify:system` 注入内存 PGlite 继续跑。
