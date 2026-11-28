# 三端划分：server / studio / workbench

> 状态：📦 **已被 headless 收敛取代（2026-11-01）**：studio 应用已删除，只剩 server + workbench 两端；本文保留为历史定论——**仅作历史快照，勿照抄**（§5 的 explorer/playground/`SchemaExplorer`/`VITE_APP_MODE`/api-client、§8.5 的「条件编译裁剪」、§8.1/§10.1 的准入表述均已失效），现行口径见 [headless-studio.md](../../requirements/headless-studio.md)。
> 背景：参照 workflow 产品族的三端划分，确定 modu 的端划分、每端职责、以及当前代码如何演进。
> 相关：[backend-reuse-and-permission.md](../../requirements/backend-reuse-and-permission.md)、[../architecture-review.md](../architecture-review.md)

---

## 一、结论先行

**三端划分正确，但对「系统管理（用户/角色/组织）」的归属要修正。**

| 端 | 职责 | 对应 workflow 产品族 |
|---|---|---|
| **server** | 运行时 + 管理 API：认证、权限、数据源代理、配置持久化、生成、审计、集成 | `workflow-server` |
| **studio** | 底层配置台：数据源、元数据 overlay、低码页面编排、规则配置、菜单/权限策略配置 | `workflow-studio`（设计器） |
| **workbench** | 业务 UI：业务页面（生成的 + 定制的）、工作台、个人中心 | `workflow-workbench` |

**修正点**：用户/角色/组织架构属于 **studio 的「平台配置」范畴**，不是 workbench 的业务界面。
理由见第四节 —— 这是权限模型的必然结果，不是分工偏好。

---

## 二、参照对象的三端实际划分（实测）

### 2.1 workflow 产品族

| 仓库 | 许可 | 实测职责 |
|---|---|---|
| `workflow-server` | Apache-2.0 | 运行期 + 管理 API + IAM 表 + 审计 + Provider + 字典 + 通知 |
| `workflow-workbench` | Apache-2.0 | PC（`WorkbenchView`/`InstanceDetailView`/`DefinitionsView`/**`AdminView`**/`SettingsView`）+ H5 + embed（Web Component + iframe） |
| `workflow-studio` | Proprietary | 流程画布 + 表单画布 + 发布前检 + 模拟运行；**无运行期逻辑、不直连数据库、只消费契约** |

关键观察：**workbench 里有 `AdminView`**（admin-lite：Provider 配置、通知渠道、outbox/timer、审计查看）。
也就是说，workflow 把「运维型管理」放在 workbench，把「设计型配置」放在 studio。

分界线是：**要不要画布/可视化编排？要 → studio；只是表单+列表的 CRUD → workbench/admin-lite。**

### 2.2 这个分界线对 modu 的适用性

modu 的低码平台里，「配置」分两类：

| 类型 | 例子 | 是否需要复杂可视化 | 归属 |
|---|---|---|---|
| **强可视化配置** | 页面编排（PageSpec 画布）、规则编排、数据源映射 | 是 | **studio** |
| **普通 CRUD 配置** | 数据源列表、字典维护、菜单树、用户/角色/组织 | 否（表单+表格即可） | studio 或 workbench 均可，但**建议 studio** |

---

## 三、三端职责的完整定义

### 3.1 server（后端）

```
modu-server
├── 认证与 IAM        登录/JWT/会话撤销/SSO
├── 权限引擎          casbin（功能）+ data_scope 下推（数据）+ ACL + 字段策略
├── 配置存储          低码配置/菜单/页面 spec/规则（替代 IndexedDB）
├── 数据源注册        连接测试、元数据 introspect 代理、凭据托管
├── 生成服务          growApp 服务端化（或接收前端生成的 spec 并校验）
├── 数据代理          对各数据源的受控读写（PG/PostgREST/REST/OPCUA/MQTT）
├── 审计              写入审计、权限拒绝记录
└── 集成              BI/工作流 API、Webhook 接收
```

**不负责**：任何 UI、任何画布、任何业务页面渲染。

### 3.2 studio（底层配置台）

```
modu-studio
├── 数据源管理        增删改、连接测试、凭据引用、多实例
├── 元数据管理        schema 浏览、overlay（字段/语义/枚举引用字典）
├── 页面编排          PageSpec 画布（拖物料、配属性、连动作）
├── 规则配置          判断/计算规则、阈值、按项目覆盖
├── 模板与预设        页面模板、应用 manifest
├── 菜单与权限配置    菜单树、角色权限矩阵、数据范围
└── 用户/角色/组织管理（平台配置）★ 见第四节
```

**不负责**：业务数据录入、业务流程操作、日常业务查看。

**用户画像**：平台实施人员、交付工程师、系统管理员。**低频、高权限、需专业能力**。

### 3.3 workbench（业务 UI）

```
modu-workbench
├── 业务页面          生成的列表/详情/表单（这是平台产出物）
├── 业务定制页        如组织架构树、水质看板（用物料拼装）
├── 工作台            待办、我发起的、抄送（若接入工作流）
├── 个人中心          改密码、偏好设置、我的组织
└── 嵌入形态          ?embed=1 / Web Component
```

**不负责**：数据源配置、页面编排、规则定义、权限授予。

**用户画像**：业务用户、审批人、业务管理员。**高频、低权限、需易用**。

---

## 四、关键修正：用户/角色/组织为什么属于 studio

你提到 workbench 含「系统管理（用户、角色、组织架构）」。这在**传统后台管理系统**里是对的（simple-admin 就是这样），
但在**低码平台**里会出问题。三个理由：

### 4.1 权限是 studio 的输入，不是 workbench 的功能

低码平台的核心动作是「**生成页面并授权**」：

```
studio 里：接入表 → 生成页面 → 为角色授予该页面的 read/update → 配置数据范围
```

如果用户/角色管理在 workbench，那么 studio 在**配置阶段**就要依赖 workbench，
形成「配置端依赖业务端」的反向依赖 —— 违反分层。

### 4.2 组织的树形维护与「数据权限」是同一件事

`modu_org` 的 `path` 物性路径直接决定 `own_org_subtree` 的过滤效果。
**改组织树 = 改数据可见范围**，这是高风险的配置动作，必须和权限矩阵在同一个界面（studio），
而不是散落在业务端。否则「谁改了组织层级导致某角色看不到了」无法追溯。

### 4.3 受众不同

| | studio | workbench |
|---|---|---|
| 谁用 | 实施/管理员（几人） | 业务用户（几百人） |
| 频率 | 上线期密集，日常偶发 | 每天 |
| 风险 | 改错影响全体 | 改错只影响自己 |
| 出错后果 | 权限放开、数据泄露 | 操作失败 |

把用户/角色管理放 workbench，等于让「每天高频使用者」看到「全平台权限配置入口」，
**既增加误操作面，也增加攻击面**。

### 4.4 建议的折中（如果确实想在 workbench 有）

workbench 可以有一个**只读**的「我的组织/我的角色」页面（个人中心），
但**授予、修改、删除**一律只在 studio。这与 workflow 的做法一致（workbench 的 `SettingsView` 只展示组织树与成员，不改）。

---

## 五、当前代码如何演进到三端

### 5.1 现状（三端已拆；页面一页一目录）

早期是单应用、14 个页面混在 `src/pages/*.tsx` 里。现在两端各有自己的路由表与页面目录，
且遵循「一页一目录」（见 [page-layout.md](../../requirements/page-layout.md)，`npm run verify:layout` 守护）：

```
modu-studio/src/pages/          ← studio（只被 studio/routes.tsx import）
├── datasources/                ← 数据源
├── builder/                    ← 低码工作台
├── menu/                       ← 菜单管理
├── permissions/                ← 权限矩阵（casbin UX）
├── explorer/                   ← 结构浏览器
├── pages/                      ← 页面编排列表
├── handbook/                   ← 可玩手册（章节在 chapters/）
├── playground/                 ← 查询 Playground
└── iam/                        ← 用户 / 角色 / 组织（organizations/ users/ roles/）

packages/core/src/pages/business/  ← workbench（只被 workbench/routes.tsx import）
├── dashboard/                  ← 业务总览
├── generic-list/               ← 生成的列表页
├── generic-show/               ← 详情页
├── generic-form/               ← 新建/编辑页
├── org/                        ← 组织架构（示例数据源上的成品页）
└── external-frame/             ← 外链嵌入
```

> 注：组织维护（改层级/成员）属 studio，组织**查看**属 workbench——
> 两个页面是不同实现（studio 用自有库 `iam`，workbench 用示例数据源 `ia_csc`），不共享源码。

### 5.2 演进路径（不推倒重来）

**方案：单仓多入口（推荐，成本最低）**

```
oct-modu（monorepo，npm workspaces）
├── packages/
│   ├── core/           内核：catalog / runtime / expr / router / 元数据模型
│   ├── api-client/     共享 API 客户端（含 casbin 只读快照、data_scope）
│   └── ui-kit/         共享物料与组件
├── apps/
│   ├── studio/         配置台（Vite 入口 A）
│   └── workbench/      业务台（Vite 入口 B）
└── server/             modu-server（复用 workflow 的包与设计）
```

- 两个前端**共享 `core` 与 `api-client`**，但**独立构建、独立部署**。
- `?app=org|vehicle|water` 的多应用机制**保留在 workbench**（业务场景分区），studio 只有一份。
- 现阶段可以**先不拆仓**：用 `VITE_APP_MODE=studio|workbench` 做构建期入口切换，
  把 `AppRoutes` 的 feature gating 扩展为「端 gating」，等边界稳定后再物理拆分。

**分阶段：**

| 阶段 | 动作 | 成本 |
|---|---|---|
| S0（现在） | 给每个页面打「归属端」标记（源码注释 + feature 清单），不改代码 | 极低 |
| S1 | `BuiltinFeature` 增加 `surface: "studio" | "workbench" | "both"`，路由按入口过滤 | 低 |
| S2 | 拆 `apps/studio` 与 `apps/workbench` 两个 Vite 入口，共享 packages | 中 |
| S3 | 独立部署、独立域名、独立权限（studio 需 `modu.studio.access` 权限） | 中 |

### 5.3 页面归属对照表

| 页面 | 端 | 说明 |
|---|---|---|
| `DataSourceManager` | studio | 数据源配置 |
| `SchemaExplorer` | studio（主）；workbench 只读**由权限码控制** | 结构浏览是配置工具；是否对业务用户开放属数据权限范畴，见 §10 |
| `ResourceBuilder` | studio | 低码工作台 |
| `MenuBuilder` | studio | 菜单树 |
| `Permissions` | studio | 权限矩阵 |
| `SpecPages`（列表） | studio | 页面编排 |
| `SpecPages`（渲染 `#/pages/{id}`） | workbench | 编排产物是业务页 |
| `Handbook` / `Playground` | studio | 开发者工具 |
| `OrgManagement`（树维护/成员增删） | **studio** | 见第四节 |
| `OrgManagement`（我的组织只读） | workbench | 个人中心 |
| `Dashboard` | workbench | 业务总览 |
| `GenericList/Show/Form` | workbench | 生成的业务页 |
| `ExternalFrame` | workbench | 外链容器 |
| 用户/角色/组织 CRUD（待建） | **studio** | 平台配置 |

---

## 六、三端之间的契约

| 契约 | 归属 | 消费者 |
|---|---|---|
| OpenAPI（`/api/v1`） | server | studio + workbench |
| PageSpec JSON Schema | server（或 core 包） | studio 产出、workbench 渲染 |
| AppManifest Schema | server | studio 配置、workbench 消费 |
| 数据源描述符 Schema | server | studio 配置、server 执行 |
| 规则 Schema | server | studio 配置、server 执行 |
| casbin 模型 + data_scope 枚举 | server | studio 配置、server 执行、workbench 只读快照 |

**原则**：契约由 server 拥有（与 workflow 的做法一致），studio 与 workbench **只消费、不复制、不共享源码**。
这保证了三端可以独立发版（兼容矩阵方式）。

---

## 七、与 workflow 三端的关系（最终形态）

```
                 ┌─────────────────────────────────────────┐
                 │  modu-server（后端）                     │
                 │  IAM · 权限 · 数据源 · 配置 · 生成 · 审计 │
                 └───────┬─────────────────────┬───────────┘
                         │ /api/v1             │ /api/v1
                 ┌───────▼────────┐   ┌────────▼──────────┐
                 │ modu-studio    │   │ modu-workbench     │
                 │ 配置台         │   │ 业务台             │
                 │ 数据源/页面/   │   │ 业务页/工作台/     │
                 │ 规则/权限/用户 │   │ 个人中心           │
                 └────────────────┘   └────────────────────┘
                                                │
                                    ┌───────────▼───────────┐
                                    │ workflow-workbench    │
                                    │ （外部嵌入，待办中心）  │
                                    └───────────────────────┘
```

**注意**：`workflow-workbench` 是**外部系统**，不是 modu 的 workbench。
modu 的 workbench 通过 iframe/Web Component + postMessage **集成**它（铁律 8：只集成、不重造）。

三端 vs workflow 产品族的对照：

| modu | workflow | 关系 |
|---|---|---|
| `modu-server` | `workflow-server` | 复用其包与设计（方案 B） |
| `modu-studio` | `workflow-studio` | 不同产品，各自独立；都可经 server 契约扩展 |
| `modu-workbench` | `workflow-workbench` | **集成**：modu 内嵌 workflow 的待办/审批 |

---

## 八、studio 的准入：靠超级管理员角色，不设独立鉴权域

### 8.1 决策

**studio 不设独立鉴权域（不搞内网/VPN/独立登录）。** 与 workbench 共用同一套认证与权限体系，
准入只由**超级管理员角色**控制。

理由：
- 一套认证 = 一套账号 = 一套审计，少一个运维面；
- studio 的使用者可能是**实施人员，也可能是客户自己的管理员**——两者只是「被授予超管角色的人」，不需要区分登录域；
- 独立鉴权域会把「同一个人的两个身份」变成两套密码，反而增加交付期协作成本。

### 8.2 超级管理员角色

```jsonc
{
  "code": "super_admin",
  "name": "超级管理员",
  "is_builtin": true,
  "is_protected": true,          // 不可删除、不可自我降权
  "permissions": ["*"],          // 全权限（casbin 的 p, super_admin, *, *）
  "data_scope": "tenant"         // 本租户全部数据
}
```

| 属性 | 取值 | 说明 |
|---|---|---|
| `is_builtin` | true | 系统预置，初始化时创建 |
| `is_protected` | true | **不可删除、不可被非超管修改**；防止把自己锁在外面 |
| 权限 | `*` | 含 studio 全部配置能力 + workbench 全部业务能力 |
| 数据范围 | `tenant` | 本租户内不设限；跨租户仍禁止（租户是硬边界） |

### 8.3 谁能拿到超管角色

**不预设身份，只看授予关系** —— 这正是「可以是实施人员也可以是客户」的落法：

| 阶段 | 谁持有 | 怎么拿到 |
|---|---|---|
| 平台初始化 | 第一个注册/被创建的用户 | 引导流程自动授予（bootstrap） |
| 交付期 | 实施人员 | 客户管理员在 studio 授予 |
| 运行期 | 客户自己的管理员 | 已由客户管理员持有；实施人员应**收回** |
| 应急 | 平台方 | 走 support 通道（带 `X-Support-Reason`，全程审计） |

**约束（防事故）**：
1. **超管至少保留一个**：删除/降权最后一个超管时拒绝（`403 LAST_SUPER_ADMIN`）。
2. **超管不能自我降权**：只能由另一个超管操作。
3. **超管的所有敏感操作写审计**：授权、改组织层级、改数据范围、改数据源、发布页面。
4. **交付退出检查**：交付完成清单里必须有一项「确认客户侧已有超管，并收回实施人员超管」。

### 8.4 与「独立鉴权域」方案的对比

| | 超管角色（采纳） | 独立鉴权域（不采纳） |
|---|---|---|
| 账号数 | 1 套 | 2 套（易错配） |
| 实施/客户切换 | 授予/收回角色即可 | 需两套凭据 |
| 审计 | 单一来源 | 需跨域关联 |
| 安全边界 | 靠权限 + 审计 | 靠网络隔离 |
| 适用 | 实施人员与客户共管 ✓ | 只适合「平台方绝不应触达客户数据」 |

> 若未来某客户要求「实施人员绝对不能进 studio」，可用**租户级策略**实现
> （`modu_tenant_settings.studio_access_policy = "customer_only"`），而不需要引入独立鉴权域。

---

## 8.5 实施状态（S1 已落地）

| 阶段 | 状态 | 落地内容 |
|---|---|---|
| S0 打归属标记 | ✅ | `src/surface/index.ts`：`ROUTE_SURFACE` + `surfaceOf()` + `BUILD_SURFACE` |
| S1 端 gating | ✅ | 路由门禁（不属于本端 → 明确提示而非 404）、菜单按端裁剪、业务页里的配置入口按端隐藏 |
| S2 双入口构建 | ✅ | 各自 `vite.config.ts` 用 `define` 写死 `import.meta.env.VITE_SURFACE`（`"studio"` / `"workbench"`），产物落各自 `dist/` |
| S3 独立部署 | ⏳ | 已具备条件（产物分离），待部署编排 |

**关键手法：构建期死代码消除（不是运行期 if）**

```ts
export const BUILD_SURFACE: BuildSurface =
  import.meta.env.VITE_SURFACE === "studio" ? "studio" : "workbench";
```

必须写成**字面量表达式**，Vite 才会在 build 时替换成 `"studio"`/`"workbench"`，
使 `if (BUILD_SURFACE === "studio")` 被 Rollup 折叠为 `if (false)` 并消除死分支。
**写成函数调用（`currentSurface() === "studio"`）会导致无法消除** —— 这是实测踩到的坑。

**裁剪范围（实测 workbench 产物差值 143KB）**

| 位置 | 处理 |
|---|---|
| `AppRoutes` 的 studio 页面 switch | 包在 `BUILD_SURFACE === "studio"` 内 |
| `AppLayout` 的内置菜单数组 | studio 段用条件展开 |
| `Dashboard` / `GenericList` / `Forbidden` / 404 页的配置入口 | 条件渲染 |
| `bootstrap` 的 PRESETS 播种 | 只在 studio 执行，且用**动态 import** |
| `SpecPageHost`（渲染器）| 从 `SpecPages.tsx` 拆出，workbench 只引渲染器不引 presets |

**验证**：`npm run verify:surfaces`（28 项）断言 workbench 产物不含
「低码工作台 / 查询 Playground / 可玩手册 / 打开菜单管理 / org-workbench / handbook-counter」，
且 studio 产物必须包含它们（防裁剪方向搞反）。

## 九、验收标准

1. studio 与 workbench 独立构建、独立部署，任一端的入口不加载另一端的页面代码（bundle 可验证）。
2. **非超管用户访问 studio 的任何路由，返回 403**；超管可正常访问。
3. 在 studio 生成一个页面并授权给角色后，该角色登录 workbench 立即看到该菜单。
4. workbench 里没有任何「修改权限/组织层级」的入口（只读展示允许）。
5. studio 未登录不可用；workbench 未登录跳登录页。
6. 两端的 API 契约来自同一份 OpenAPI，不各自维护。
7. **删除或降权最后一个超管时返回 403**（`LAST_SUPER_ADMIN`）。
8. **超管不能修改自己的角色**（须由另一超管操作）。
9. 超管的授权、组织调整、数据源变更、页面发布**均产生审计记录**。
10. **未授予 `modu.schema.read` 的用户在 workbench 看不到结构浏览入口**；授予后立即可见。
11. 有 `modu.schema.read` 但资源范围外的表**不出现**在只读结构浏览中（与 `data_scope` 一致）。
12. **workbench 产物不含 studio 页面代码**（`npm run verify:surfaces` 断言特征串与体积差）。
13. workbench 里直接敲 `#/builder`、`#/iam`、`#/datasources`，给出「该功能属于配置台」的提示而非 404。

## 十、已决与待决

### 10.1 已定

| # | 问题 | 结论 |
|---|---|---|
| 1 | studio 是否需要独立鉴权域？ | **不设**，用 `super_admin` 角色控制（§8） |
| 2 | workbench 是否需要独立 H5 构建？ | **要，但优先级靠后**（P5，见 10.2） |
| 3 | `SchemaExplorer` 是否对业务用户开放只读？ | **不作为端归属问题，而是数据权限问题**——在 studio 里配权限码，按客户能力水平决定是否开放（§10.3） |

### 10.2 H5 构建（P5，优先级靠后）

**结论：workbench 单独出 H5 构建，但排在 P5。**

| 项 | 决策 |
|---|---|
| 是否独立构建 | **是**。与 PC 分开构建（参照 `workflow-workbench/apps/h5`），不共用布局 |
| 优先级 | **P5**（最后）。理由：先有可用的 PC 端与业务闭环，移动端才有意义 |
| 共享范围 | **共享 `packages/core` + `api-client`**（逻辑与契约）；**不共享 UI 组件** |
| 形态 | H5 是独立构建产物，可独立部署；嵌入形态复用 `?embed=1` 协议 |
| 触发条件 | 有明确的移动端使用场景（如现场巡检、水质移动查看）再启动 |

> 参照对象的选择值得注意：`workflow-workbench` 的 H5 **刻意不与 PC 共享 UI 组件**（README 明确写
> "both apps share the API client, fixtures, labels and form runtime, but no UI components — the PC is desktop-only
> and does not shrink into a phone layout"）。这个判断是对的：**强行让桌面布局挤压到手机，比不做移动端更糟。**

### 10.3 `SchemaExplorer` 对业务用户的只读开放

**结论：它不是「放不放 workbench」的端划分问题，而是「给不给权限」的数据权限问题。**

#### 为什么这么定性

我原先的建议（「不放 workbench，避免暴露表结构」）是**用架构约束替代权限设计**，方向错了：

- 表结构暴露的严重性因客户而异：内部客户可能乐于让业务方看字段含义（便于提需求），
  外部客户可能视之为信息泄露。**同一份代码要服务不同客户，就不能把结论写死在端划分里**。
- 端划分是「谁在什么界面工作」，权限是「谁被允许做什么」。**能用权限表达的，不要用架构表达** ——
  后者每次调整都要发版。

#### 落地方式

在 studio 的权限矩阵里配一个独立权限码，默认关闭：

| 权限码 | 默认 | 授予对象 | 效果 |
|---|---|---|---|
| `modu.schema.read` | **关闭** | 按客户评估决定 | workbench 中出现「结构浏览（只读）」入口 |
| `modu.schema.read.sensitive` | **关闭** | 极少 | 额外允许看到注释/默认值/外键等元数据细节 |

- **默认关闭**，需要显式授予；这样「不开放」是默认态，不需要为保守客户改代码。
- 只读页面在 workbench 中呈现，但**复用 `SchemaExplorer` 组件**（只读模式），不重复实现。
- 敏感信息（其他 schema 的表、无权限资源的列）即使有 `modu.schema.read` 也**按资源范围裁剪**——
  复用 `data_scope`，不引入第二套过滤逻辑。

#### 评估口径（给实施人员的判断依据）

| 客户能力水平 | 建议 |
|---|---|
| 有专职 IT / 数据团队，提需求频繁 | **开放** `modu.schema.read`，减少沟通成本 |
| 业务方为主，无技术背景 | **不开放**，避免误读字段含义 |
| 外部客户 / 合规敏感 | **不开放**；若必须开放，只给到字典化的显示名，不给原始表名 |

> 定性为数据权限还有一个好处：它随租户策略走，不随版本走 ——
> 同一份部署，A 客户开放、B 客户关闭，无需分支构建。
