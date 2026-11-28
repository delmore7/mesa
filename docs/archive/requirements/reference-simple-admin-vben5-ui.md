# 参考项目分析：simple-admin-vben5-ui —— 骨架页的交互可借鉴什么

> 参考对象：[suyuan32/simple-admin-vben5-ui](https://github.com/suyuan32/simple-admin-vben5-ui)
> 状态：📦 **参考分析（非规范）/ 部分目标失效**｜本文瞄准的 modu 页面是 **studio 的 IAM 管理页**，该应用已随 headless 收敛删除（2026-11-01）：§5.2 的 D4 界面重构与 §9 的 `modu-studio/...` 目标文件均已不存在。**仅作界面参考，勿照抄为现状**；判定层现状见 [iam.md](../../requirements/iam.md)（`verify:iam` 104 项）。
> 核对的提交：`c364d3c`（branch `main`，2026-08-12），本地核对命令：
> `git clone --depth 1 https://github.com/suyuan32/simple-admin-vben5-ui.git`
>
> 姊妹文档：[reference-simple-admin.md](../../requirements/reference-simple-admin.md) 分析的是**后端** `simple-admin-core`
> （借数据模型与权限对象定义，不借 Go-Zero 架构）。**本文只分析它的前端**，
> 回答一个更窄的问题：**用户 / 角色 / 组织 / 菜单 / 字典 这几张骨架页，界面该怎么长。**

---

## 0. 目标 / 现状 / 差距 / 验收标准（四段速览）

**目标**：给 modu-studio 的 L1 骨架页提供一份**可执行的界面参考**——
哪些交互值得抄、哪些概念不能抄、以及 modu 当前页面到底差在哪几处（带文件行号）。

**现状（写作时 2026-10-31）**：参考仓库是 Vue3 + Vben5 + vxe-table + ant-design-vue 的后台模板，
`apps/simple-admin-core/src/views/sys/` 下 13 个目录，风格高度统一：
**「列定义 / 搜索表单 / 数据表单」三段式 schema + 弹窗表单 + 树表**。
modu 当时对应的骨架页是一个 808 行的单文件 `modu-studio/src/pages/iam/IamManagement.tsx`（三个 Tabs）——
该应用与页面**已随 headless 收敛删除（2026-11-01）**，此处记录仅作对比基准。

**差距**：结构性差距 4 项（P0）、能力缺口 5 项（P1）、规划中 4 项（P2），见 §5。
其中 3 项已用脚本实测确认（不是读代码猜的），见 §5.1。

**验收标准**：见 §7。文档本身不改变任何实现，**落地顺序与是否落地需另行确认**（见 §8）。

---

## 1. 它是什么（与本平台的关系）

| 维度 | simple-admin-vben5-ui | modu-studio |
|---|---|---|
| 技术栈 | Vue3 + Vben5 + vxe-table + ant-design-vue | React 18 + antd 5 |
| 端划分 | 单一后台，无 studio/workbench 之分 | 双端产物分离，配置/业务隔离 |
| 权限模型 | 角色 → 菜单 / 接口（二元），**无数据范围** | casbin + `data_scope` 五档（挂在角色×权限码上） |
| 骨架数据 | 全部来自后端 API（`#/api/sys/*`） | 当前在自有本地库（`iam` 键），服务端待接 |
| 页面组织 | 一页一目录：`index.vue` + `form.vue` + `schemas.ts` | 单文件多面板 |

**定位差异（决定"能抄什么"）**：它是"通用后台"的成品模板，页面按 CRUD 实体一一对应；
modu 是低码平台，骨架页要服务于**权限配置**（改组织 = 改数据可见范围），
所以**交互可以抄，页面切分与授权模型不能抄**（见 §4）。

**本文逐文件核对过的骨架页**（其余 `configuration` / `initialize` / `oauth` / `task` 与 IAM 骨架无关，未纳入）：

> 路径前缀均为 `apps/simple-admin-core/src/views/sys/`。

| 页面 | 文件 | 行数 |
|---|---|---|
| 用户管理 | `user/index.vue` + `form.vue` + `schema.ts` | 245 + 80 + 251 |
| 角色管理 | `role/index.vue` + `form.vue` + `schemas.ts` + `menu-authority.vue` + `api-authority.vue` | 221 + 69 + 108 + 87 + 208 |
| 部门管理 | `department/index.vue` + `form.vue` + `schemas.ts` | 185 + 71 + 173 |
| 菜单管理 | `menu/index.vue` + `form.vue` + `schemas.ts` | 127 + 81 + 410 |
| 字典管理 | `dictionary/index.vue` + `detail.vue` + `form.vue` + `schemas.ts` | 201 + 223 + 71 + 196 |
| 接口管理 | `api/index.vue` + `form.vue` + `schemas.ts` | 178 + 69 + 175 |
| 岗位管理 | `position/index.vue` + `form.vue` + `schemas.ts` | 179 + 70 + 132 |
| 令牌管理 | `token/index.vue` + `schemas.ts` | 140 + 89 |
| 个人中心 | `profile/index.vue` + `schemas.ts` | 84 + 57（改资料 + 改密两张表单） |

---

## 2. 值得借鉴的十件事（按价值排序）

### ① 用户管理 = 左组织树 + 右用户表（联动筛选）★★★★★

`user/index.vue:213-220` 用 `Row/Col` 做 5 : 19 分栏，左侧 `Card + Tree`，右侧表格；
`selectDepartment()`（`:44`）把选中的 `departmentId` 直接塞进列表查询（`:145`）。

**为什么值得抄**：组织树与用户列表**必须同屏**。用户归属是数据范围的计算输入
（`path` 决定 `own_org_subtree`），分两个页面看会让管理员反复跳转，也容易配错。

**modu 现状**：组织树与用户表被拆成两个 Tab（`IamManagement.tsx:775` 起），
左侧树只在"组织架构"页签里，用户页签里没有树。

**落位**：`modu-studio/src/pages/iam/`，studio 端（AGENTS.md 2.3 硬规则 2）。

### ② 「列定义 / 搜索表单 / 数据表单」三段式 schema，与页面分离 ★★★★★

每个页面目录下都有 `schemas.ts`，导出三个对象：`tableColumns`（列）、`searchFormSchemas`
（查询表单）、`dataFormSchemas`（新增/编辑表单）。页面只写编排与动作，字段定义全部在 schema 里。

参考 `user/schema.ts`：列里包含 `Status` 的 `Switch` 内联开关、`formatter: 'formatDateTime'`；
数据表单用 `z.string().min(1).max(50)` 声明校验、用 `dependencies.show: false` 隐藏 `id` 字段、
用 `help` 写字段说明；关联字段用 `ApiSelect / ApiTreeSelect` 声明"数据来自哪个接口、取哪个字段"
（`labelField/valueField/resultField`）。

**为什么值得抄**：① 同一字段在列表/搜索/表单三处的语义集中在一处，改一处即可；
② 这就是 AGENTS.md 铁律 4「生成物必须是可校验的配置」的前端形态——**schema 是可序列化的**，
未来 modu 的低码生成器产出的就是这种东西。

**modu 现状**：列与表单直接内联在 JSX 里（`IamManagement.tsx` 中 `columns={[...]}` 三处、
`<Form>` 三处），无法序列化、无法被生成器复用。

**注意（不照抄的部分）**：它的 schema 用 `String` 组件名 + `z` 校验器，是 **Vben 的运行时解析**；
modu 应产出**带类型的常量对象**（`ColumnDef<T>` / `FieldDef<T>`），由 React 组件消费，不引入组件名字符串。

### ③ 表单弹窗：垂直布局 + 显隐分区 ★★★★☆

`user/form.vue:39-43`：`useVbenForm({ layout: 'vertical', showDefaultActions: false })`——
表单自己不渲染提交按钮，由 Modal 的 `onConfirm → formApi.submitForm()` 统一驱动（`:51-59`）。
菜单表单更细：`menu/schemas.ts:184-212` 用 `dependencies.triggerFields/show` 让
"组件路径""权限标识"等字段**跟着 menuType 变化而显隐**。

**modu 现状**：`<Modal footer={null}>` 里内嵌 `<Form>` 并自带"保存/取消"按钮
（`IamManagement.tsx` 三处 Modal 都是这个写法），与 Modal 自身的确认语义割裂；
表单字段没有联动显隐。

### ④ 组织与菜单用「树表」而不是「左树右详情」★★★★☆

`department/index.vue:111-115`、`menu/index.vue:78`：

```ts
treeConfig: { transform: true, parentField: 'parentId', rowField: 'id' }
```

配合列上的 `treeNode: true`（`menu/schemas.ts:21`），一个平铺数组就被渲染成可展开的树表，
每行都能直接"编辑/删除"，新增时通过表单里的 `ApiTreeSelect` 选上级。

**为什么值得抄**：组织层级调整（`moveOrg`）本质是"改某行的 parentId"，
树表把这件事压成一次行内编辑；左树右详情则要"选中 → 打开详情 → 选新上级"三步。

**modu 现状**：组织面板是 `Tree` + 右侧 `Descriptions` + 独立"调整上级"`Select`
（`IamManagement.tsx:152` 的树、`:204-219` 的调上级下拉），改动一次层级要点三次。

**取舍**：modu 组织节点还挂了"成员表"与"本级及下级数量"，纯树表放不下。
建议 **树表为主 + 选中行下方展开详情区**（参考 `department` 的树表 + `user` 的分栏结合）。

### ⑤ 角色 = 列表 + 三个动作，授权走独立弹窗 ★★★★★

`role/index.vue` 的行操作是四个：编辑、**菜单授权**、**接口授权**、删除
（`:82-116`），后两者各是一个独立 Modal 组件（`menu-authority.vue` / `api-authority.vue`），
通过 `useVbenModal({ connectedComponent })` 注入，打开时把 `roleId` 传进去
（`role/index.vue:161-168`）。

**为什么值得抄**："给角色配权限"是一个**重交互、需要全屏面积**的任务（树 + 勾选），
不适合塞在列表的某一格里。modu 现在的做法是**在权限码表格的数据范围列里放 Select**
（`IamManagement.tsx:660-694`）——一列下拉同时承担"是否授予"和"范围多少"两个语义，
权限码一多（资源页生成即登记后会有几十上百条）就不可用了。

**modu 的正确形态**：角色列表选中一行 → 右侧/弹窗里是
**「权限码目录树（按域分组）+ 每条的 data_scope 选择」**，即参考的分组树 × modu 的数据范围。

### ⑥ 权限客体按「域 → 分组 → 客体」三级树呈现，必选项置灰 ★★★★★

`api-authority.vue:91-117` 把扁平的 `sys_apis` 先按 `serviceName` 分组、再按 `group` 分组建树，
叶子节点的 `key` 是接口 id；**`isRequired` 的接口 `disableCheckbox: true`**（`:117`）——
系统必需的接口不能被取消勾选。

**对 modu 的直接启示**（这条最重要）：
modu 的 `modu_permission_object`（[iam.md](../../requirements/iam.md) §3.5）是**扁平**的
`{ obj, obj_type, title, group }`；参考证明了**两级分组 + 叶子**的结构才够用：

```
域（obj_type / 数据源名）          例：资源 / 页面 / 平台 / ia_csc
 └── 分组（group）                 例：ia_csc.region_org 相关 / 页面编排
      └── 权限码（code）            例：modu.resource.ia_csc.region_org.read
```

且要有 `isRequired` 语义：**超管的 `*`、studio 准入、菜单自身的 read 权限不应可被取消**
（这正对应 AGENTS.md 2.3 硬规则 4 的三条防事故约束）。

### ⑦ 树表列直接承载"元信息"，而不是藏进详情页 ★★★★☆

`menu/schemas.ts` 的列：菜单名（`treeNode`）、图标（`Icon` 组件）、服务名、路由、排序、
**状态（Tag 红/绿）**、**是否隐藏（Tag 是/否）**。

**为什么值得抄**：菜单/资源的"是否启用""是否隐藏""权限客体"这类开关，
管理员需要**一眼扫完**再决定点谁。参考把它们做成只读 Tag，编辑放弹窗——
比 modu `MenuBuilder` 的"表格 + 抽屉"信息密度更高。

### ⑧ 字典：主表 + 明细子表，明细支持行内编辑 ★★★☆☆

`dictionary/index.vue` 行操作里打开 `detail.vue`（一个只有明细表格的 Modal），
明细列 `editConfig: { mode: 'row', trigger: 'click' }`（`detail.vue:55-58`）——
**点一下就改 key/value，不用开表单**。

**与 modu 的关系**：[iam.md](../../requirements/iam.md) §3.6 已经把字典列为"补值域缺口"的规划项，
参考页可以直接作为该规划的界面蓝本（`enumRef: "dict:org_type"` 的编辑入口）。

### ⑨ 令牌管理页 = 可撤销会话的可见证据 ★★★☆☆

`token/schemas.ts`：用户名、token、来源、状态（Switch 切换 1↔2）。
配合用户行的"强制下线"动作（`user/index.vue:204-209` `handleForceLogout`）。

**与 modu 的关系**：[iam.md](../../requirements/iam.md) §3.1 有 `modu_token` 表、验收标准第 9 条要求"可踢下线"，
但当前**没有对应界面**（`resetPassword` / 会话管理在 store 里有、UI 里没有）。

### ⑩ 个人中心：改资料 + 改密码两张表单 ★★★☆☆

`profile/index.vue` + `profile/schemas.ts`：改昵称/手机/邮箱 + 独立的改密表单，含 token 复制。

**落位提醒**：这是**唯一适合放 workbench 的骨架页**（"我的组织 / 我的角色 / 我的资料"只读+自助），
按 AGENTS.md 2.3 硬规则 2 的收尾句；授权、改组织、改角色仍然只在 studio。

---

## 3. 参考仓库的页面共性（可作为 modu 的界面规范草稿）

观察核对过的这些页面，几乎都是同一套骨架：

```
Page（自适应高度）
├── 查询表单（可折叠，回车不提交）      searchFormSchemas
├── 工具栏：新增（右） / 批量删除（左，有勾选才出现）
├── 表格：多选 + 分页 / 树表            tableColumns
└── 行操作：编辑 / 领域动作 / 删除（popConfirm）
```

其中两条**细节**值得单独记下：

1. **批量删除按钮"有勾选才出现"**（`showDeleteButton` 在 `checkboxChange`/`checkboxAll` 里置位）。
   比"置灰"更省视觉噪音。
2. **删除保护**：`admin` 账号不允许删、不允许停用（`user/index.vue:182`、`user/schema.ts:43-46`），
   与 modu 的 `LAST_SUPER_ADMIN` 是同一类事故防护，只是 modu 做得更严格（契约层拦，不只 UI 拦）。

---

## 4. 明确不借鉴的五件事

| 不借鉴 | 原因 |
|---|---|
| **Vben 的运行时 schema 解析（组件名字符串 + `useVbenForm`）** | 引入整套 Vben runtime 会破坏 `shell → features → core → ports → adapters` 的分层；modu 的 schema 应是**带类型的常量**，由 React 渲染，不需要组件解析器 |
| **`accessMode: 'backend'` 的动态路由**（`router/access.ts:22-92`：登录后拉菜单树、`import.meta.glob` 拼路由） | modu 的路由是**构建期静态**的（`studio/routes.tsx` / `workbench/routes.tsx`），这正是「workbench 产物不含 studio 代码」得以成立的前提（`verify:surfaces` 30 项在守）。改成运行期动态路由会直接毁掉这条断言 |
| **`check-strictly` 的父子半选语义**（`menu-authority.vue:82`） | 父子半选会让"授了父没授子"成为合法状态，权限判定要多一次推断；modu 的权限码是**扁平且唯一**的，勾选即授予，不做继承推断 |
| **`serviceName` / `service` 等微服务概念** | 那是 Go-Zero 的 RPC 产物；modu 的客体是"资源 / 页面 / 平台路径"，没有服务维度（`reference-simple-admin.md` §四 已论证） |
| **"角色 → 菜单 / 接口"二元授权，没有数据范围** | **这是最大的不能抄项**。全仓库 `grep -rn "dataScope\|data_scope"` **0 命中**——它只有"能不能点这个菜单/调这个接口"，没有"能看到哪些行"。modu 的差异化恰在 `data_scope`（铁律 7），授权界面必须**同时表达权限码与数据范围**，参考的勾选树还不够 |

---

## 5. 差距清单：modu 当前 IAM 页 vs 参考

> 现状基线：`modu-studio/src/pages/iam/`（一页一目录：`organizations/` `users/` `roles/`）
> + `packages/core/src/iam/{model,seed,store}.ts`。
> 门禁现状：`verify:iam` **86 项**、`verify:iam:browser` **24 项**、`verify:layout`、`verify:surfaces` 31 项全通过。

### 5.0 三处判定层缺陷已修复（D2 契约先行 → D3 修实现）

先补断言、确认变红（37 通过 / 4 失败），再改实现，现在 **41 项全绿**。
修复方式是**升级判定入口**，不是打补丁：

| 缺陷 | 修法 | 断言 |
|---|---|---|
| 超管范围可被收窄 | `grant()` 改为按 `role.code === SUPER_ADMIN_CODE` 判（与 `revoke()` 对称），返回 `ROLE_PROTECTED` | 「超管的数据范围不可被收窄（grant 与 revoke 对称设防）」 |
| `self` 等于不过滤 | 新增结构化 `scopeFilter()` → `{ orgIds, ownerOnly }`；`scopeOrgFilter()` 降级为它的便捷视图。`visibleUsers()` 消费 `ownerOnly`，self 只返回本人 | 「self（仅本人）必须真的按本人过滤，而不是放行全量」 |
| 组织树/下拉不裁剪 | 新增 `visibleOrgs(code)` 与 `orgMembers(orgId)`；`orgOptions()` 改为基于 `visibleOrgs()` 生成；组织页的树与成员列表改走新入口 | 「组织树与组织下拉按数据范围裁剪」「组织成员列表与用户列表使用同一范围入口」 |

**实测结果**（`sha_admin`，`own_org_subtree`）：

```
可见组织树根：上海项目公司
可见组织：    SHA, SHA-01（2 个，原为 6 个）
组织下拉：    上海项目公司, 上海一号厂
杭州组织成员：0（范围外，取不到）
上海组织成员：sha_admin
超管：        6 个组织（不裁剪）；收窄其范围 → ROLE_PROTECTED
```

### 5.1 修复前的三处实测证据（保留作背景）

| # | 现象 | 证据 | 影响 |
|---|---|---|---|
| **实测 1** | **超管的数据范围可以被收窄**：`iamStore.grant("role_super", "modu.iam.user.read", "self")` 返回 `ok: true` | `store.ts:526-528` 的守卫是 `if (role.isProtected && !role.isBuiltin)`；超管 `isBuiltin === true`，条件为假 → 放行。对比 `revoke()` 是**按 code 判**的（`store.ts:546-548`），守住了 | 「超管必须保有全部权限」在 UI 上靠 `isSuper` 隐藏控件（`IamManagement.tsx:674`），**契约层没守**。`verify:iam` 只测了 `revoke`，没测 `grant` |
| **实测 2** | **`self`（仅本人）实际等于不过滤**：`grant("role_admin", "modu.iam.user.read", "self")` 后，以 `sha_admin` 登录，`visibleUsers()` 仍返回全部 3 人（admin / sha_admin / hz_admin），`allowedOrgIds("modu.iam.user.read")` 返回 `null`（= 不限制） | `model.ts:289-291`：`case "self": return null`（注释写"由调用方加 owner 条件"，但全仓库无调用方加条件；`verify-iam.ts:148` 只测了 `SCOPE_RANK` 的排序，没测过滤效果） | 界面上选「仅本人」不会生效，属**语义与标签不符**；服务端落地前这里是空承诺 |
| **实测 3** | **组织树与其下拉未按数据范围裁剪**：`sha_admin`（组织管理员）能看到全部 6 个组织 / 6 个下拉项 | `store.ts:214-232`（`orgs()/orgTree()/orgOptions()` 完全不看 `allowedOrgIds`）；`allowedOrgIds()` 只在 `visibleUsers()`（`store.ts:334-340`）里被用，组织侧没有任何调用；`canSeeOrg()`（`store.ts:207-210`）除自身定义外**零调用** | 组织管理页与参考的"左树右表"一旦合体，树会把范围外的组织也暴露出来；`iam.md:212` 验收标准第 2 条（子公司管理员只看到本公司及下级）在 UI 层**未达标** |

### 5.2 结构性差距（P0，界面形态问题）—— ✅ 已修（D4）

| # | 差距 | 现状（D4 后） |
|---|---|---|
| P0-1 | 用户清单无组织树筛选 | **已修**：`users/index.tsx` 改为左树右表（`UserOrgFilter` + `UserTable`），树走 `orgTree("modu.iam.user.read")` 已裁剪 |
| P0-2 | 组织面板"树 + 详情 + 独立调上级"三步 | **已修**：改为树表 `OrgTable`（一次看全层级、行内编辑/加下级/删除），成员在下方；`moveOrg` 仍保留在详情区 |
| P0-3 | 角色授权 = 平铺表格一列下拉 | **已修**：改为三级树 `PermissionTree`（域 → 资源分组 → 权限码），每叶带数据范围下拉，必需项（studio 准入）置灰 |
| P0-4 | 组织成员列表绕过数据范围 | **已修（D3）**：改走 `iamStore.orgMembers(orgId)`，内部经 `visibleOrgs()` + `visibleUsers()` 双裁剪；`verify:iam` 有断言 |

### 5.3 能力缺口（P1）

| # | 缺口 | 证据 |
|---|---|---|
| P1-1 | ~~权限码目录只有 8 条内置码~~ | **✅ 已修**：`buildPermissionObjects()` + `iamStore.registerPermissionObjects()` + `installPermissionRegistry()`（订阅 resourceStore/specStore，增删启停自动跟随）。实测：生成 3 张 mock 表后 `resource` 域自动出现 6 条权限码，`page` 域出现 3 条 |
| P1-2 | 授权界面缺 `custom`（自定义组织）一档 | `IamManagement.tsx:684-685` 只列 `self/own_org/own_org_subtree/tenant` 四档；`model.ts` 有五档、`model.ts:111` 的 `scopeOrgIds` 无处可填 |
| P1-3 | ~~菜单没有权限绑定字段~~ | **✅ 已修（D4）**：`MenuItem.permission?: { obj, act }` + 纯函数 `filterMenuTree()` 接入侧边栏；菜单编辑抽屉可配；`verify:iam` 5 条断言覆盖 |
| P1-4 | 无「重置密码 / 改密 / 强制下线」入口 | store 已有 `resetPassword`（`store.ts:427`）、`changeOwnPassword`（`:440`），**UI 零调用**；参考有 `profile` 页与「强制下线」动作 |
| P1-5 | 角色面板左列无搜索/排序 | `IamManagement.tsx:603-620` 平铺 `Button` 列表；参考有查询表单 + 分页 |

### 5.4 规划项（P2，文档已有、界面未做）

| # | 项 | 文档出处 |
|---|---|---|
| P2-1 | 审计日志页（`modu_audit_log`） | `iam.md:97`，`reference-simple-admin.md:147` |
| P2-2 | 字典管理页（`modu_dictionary` + `item`） | `iam.md` §3.6 |
| P2-3 | 岗位（`modu_position` + `modu_user_position`） | `iam.md:66-67` |
| P2-4 | 会话/令牌列表（可踢人） | `iam.md` §3.1、验收标准第 9 条（`iam.md:219`） |

### 5.5 一致性债（顺手记录，不属界面）

- `Permissions.tsx:4`、`Permissions.tsx:44`、`permission/store.ts:5` 的注释与文案仍写
  "真正的鉴权应由 PostgREST JWT + **RLS** 承担"——与铁律 7（RLS 仅租户隔离、默认关闭）**直接冲突**。
- 内置角色 `org_admin` 被授予了 `modu.iam.user.write` 等权限（`seed.ts:236-241`），
  但它没有 `modu.studio.access` → **永远进不了用得上这些权限的页面**（实测 `can("modu.iam.user.write") === true`
  而 `canAccessStudio() === false`）。权限目录与实际可达性脱节，需要在权限码目录里显式标注"仅 studio 内生效"。

---

## 6. 落位建议（先回答"属于哪一层、落在哪一端"）

| 能力 | 层 | 端 | 目标位置 |
|---|---|---|---|
| 用户管理（左树右表 + 搜索/分页） | L1 | studio | `modu-studio/src/pages/iam/` |
| 角色管理（列表 + 授权弹窗） | L1 | studio | 同上 |
| 组织架构（树表 + 行内改上级） | L1 | studio | 同上 |
| 权限码目录树（域→分组→码，含数据范围） | L1 | studio | 同上 |
| 菜单权限绑定（`permission_obj`） | L1 | studio | `MenuBuilder` + `menuStore` |
| 字典管理 | L1 | studio | 新建 `pages/dictionary/` |
| 审计日志 | L1 | studio | 新建 `pages/audit/`（数据来自 server） |
| 个人中心（我的资料 / 改密 / 我的组织只读） | L1 | **workbench** | `packages/core/src/pages/` 或 workbench 端页面 |
| 令牌/会话管理（踢人） | L1 | studio | 与用户管理同页签 |

**两条硬约束（复述，避免落地时走偏）**：

1. **用户/角色/组织的写操作只在 studio**（AGENTS.md 2.3 硬规则 2）。
   workbench 只做"我的组织 / 我的角色 / 我的资料"只读或自助。
2. **不引入 Vue/Vben 运行时**。参考只提供**交互形态**；实现仍是 React + antd，
   且 schema 必须是可序列化的类型化配置（铁律 4）。

---

## 7. 验收标准（落地后应能自动断言）

| # | 断言 | 归属 |
|---|---|---|
| 1 | 组织树与组织下拉只展示 `data_scope` 范围内的组织（`sha_admin` 看不到杭州系） | `verify:iam` 补契约断言 |
| 2 | 组织成员列表与用户列表使用**同一个**范围裁剪入口（不得出现 `state.users.filter`） | 代码评审 + `verify:iam` |
| 3 | `grant("role_super", *, *)` 被拒绝（与 `revoke` 对称） | `verify:iam` 补断言 |
| 4 | `self` 要么真正按"仅本人"过滤，要么从五档中移除（不允许"标签说仅本人、行为是全量"） | `verify:iam` 补断言 |
| 5 | 权限码目录包含全部已生成资源（生成即登记），且按「域→分组→码」三级呈现 | `verify:iam` + 浏览器断言 |
| 6 | 授权界面能表达 `custom` 的组织多选 | 浏览器断言 |
| 7 | 菜单项可绑定 `permission_obj`，未授予时菜单不可见且直连路由 403 | 对应 AGENTS.md 断言 #5 的扩展 |
| 8 | 组织层级调整后 `path` 重算、子树数量随之变化（现有契约已覆盖，界面改造后不许回归） | `verify:iam` 既有断言 |

> 按 AGENTS.md 第七节：「补 📋 项时，断言先写、再改实现」。
> 现状（P1-1 后，`verify:iam` 86 项）：
> - **1、2、3、4、5、7 已生效**：5（生成即登记）由 `buildPermissionObjects` + `installPermissionRegistry`
>   落地，`verify:iam` 的 G / G2 段共 12 条断言覆盖（含「资源停用 → 权限码消失」「重复通知幂等」「取消订阅后不再跟随」）
> - 6（custom 组织多选）仍是目标：`SELECTABLE_SCOPES` 只给四档，`scopeOrgIds` 无处可填
> - 8（组织层级调整后 path 重算）既有断言覆盖，已随树表改造回归通过

---

## 8. 建议的落地顺序（需确认后执行）

| 阶段 | 内容 | 风险 | 主要成本 |
|---|---|---|---|
| **D1（纯文档）** | 本文 + 索引挂链（已做） | 无 | — |
| **D2（契约先行）** | 补 5.1 三处 + 验收 1–4 的契约断言，**先让测试红** | 低 | `verify-iam.ts` 增量 |
| **D3（修 D2 暴露的问题）** | `grant` 对称守卫、`self` 语义收敛、`orgTree/orgOptions` 按范围裁剪、组织成员走 `visibleUsers` | 中（改的是骨架判定，必须全绿） | `iam/store.ts` + `iam/model.ts` |
| **D4（界面重构）** | 用户页左树右表、组织树表、角色授权弹窗（三级树 + 数据范围）、菜单权限绑定 | 中高（`IamManagement.tsx` 808 行拆分为多文件） | 前端 |
| **D5（增量能力）** | 个人中心（workbench）、字典页、会话/踢人、审计页 | 低—中 | 前端 + 后续 server |

**D2 之前不动代码**：5.1 的三条都是"骨架判定"级缺陷，先有断言再改，否则界面重构会把它们埋进组件里。

---

## 9. 参考文件 → modu 目标文件 映射表

| 参考（`apps/simple-admin-core/src/views/sys/`） | modu 目标 | 借鉴点 |
|---|---|---|
| `user/index.vue`、`user/schema.ts` | `modu-studio/src/pages/iam/UsersPage.tsx`（新建） | 左树右表、三段式 schema、行内状态开关 |
| `user/form.vue` | 同上（`UserFormModal.tsx`） | 弹窗垂直表单、`Modal.onConfirm → validate` |
| `role/index.vue` | `modu-studio/src/pages/iam/RolesPage.tsx`（新建） | 列表 + 授权动作 |
| `role/menu-authority.vue`、`role/api-authority.vue` | `modu-studio/src/pages/iam/RoleGrantModal.tsx`（新建） | 三级分组树、必选项置灰；**再加 data_scope 列** |
| `department/index.vue`、`department/schemas.ts` | `modu-studio/src/pages/iam/OrgsPage.tsx`（新建） | 树表 + 表单内选上级 |
| `menu/index.vue`、`menu/schemas.ts` | `modu-studio/src/pages/MenuBuilder.tsx`（改造） | 元信息进列、权限客体列 |
| `dictionary/index.vue`、`detail.vue` | `modu-studio/src/pages/dictionary/`（新建，P2） | 主表 + 明细行内编辑 |
| `token/index.vue` | 用户页签内的会话子表（P2） | 会话可见、可撤销 |
| `profile/index.vue` | workbench 个人中心（P2） | 改资料 + 改密 |

---

## 十、一句话结论

> **抄它的排布（左树右表、树表、弹窗授权、三段式 schema），不抄它的权限模型（只有菜单/接口二元，没有数据范围）、
> 也不抄它的运行时路由与 schema 解析器（会摧毁 modu 的构建期端裁剪）。**
> 而真正的差距不在"界面像不像"，在于 modu 自己的 `data_scope` 在 UI 上**只表达了一半**：
> 五档只给了四档、`self` 不生效、组织树不裁剪、超管可被收窄——
> 这四处都是**判定层**问题，必须先有断言再改界面。
