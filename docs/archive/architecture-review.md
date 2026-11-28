# Oct Modu 综合审查报告：架构合理性与功能距离

> 版本：2026-10-28 　审查对象：当前仓库 `oct-modu` 代码现状
> 状态：📦 **历史快照**｜已被 v2.4 系统骨架 / modu-server / headless 收敛（2026-11-01）取代：文中「纯前端 SPA / 用户体系 0%」等结论与 `modu-studio` 前端路径均已过期，**仅作考古，勿照抄**；现行口径见 [AGENTS.md](../../AGENTS.md) 与 [requirements/](../requirements/README.md)。
> 需求细节：[docs/requirements/](../requirements/README.md)　纲领约束：[AGENTS.md](../../AGENTS.md)
> 本文回答三个问题：**技术上是否满足目标、架构是否合理可扩展、功能还差多远。**

---

## 一、目标定位与三层架构

modu 的目标是一个**低代码业务平台**，不是只读数据看板。正确的分层是三层，每层的性质不同：

```
┌──────────────────────────────────────────────────────────────────────┐
│ L3 外部集成层（可选、可插拔）                                          │
│    BI 报表平台 · 工作流/流程平台 · 其他业务系统                        │
│    集成方式：界面集成（iframe/微前端/反代）· 数据集成（API/库）· 事件   │
├──────────────────────────────────────────────────────────────────────┤
│ L2 数据源驱动生成层（平台核心价值）                                    │
│    接入数据源 → 获取/定义 schema → 自动生成管理界面（列表/详情/表单）   │
│    数据源：PG 直连 · PostgREST · HTTP REST · OPC UA · MQTT（可多实例） │
├──────────────────────────────────────────────────────────────────────┤
│ L1 平台骨架（必须独立、自有，读写自如）                                │
│    用户体系 · 角色权限 · 组织架构 · 菜单管理 · 数据权限 · 数据存储层    │
│    自有库，与任何接入数据源物理隔离                                    │
└──────────────────────────────────────────────────────────────────────┘
```

**关键判断（本次审查的核心结论）**：

- **L1 是地基**，但当前代码里只有碎片（菜单 store、casbin 前端策略、IndexedDB 配置），**没有完整的用户/组织/数据权限骨架**，且组织数据是「借」示例库的只读表 —— 这违反「骨架独立」原则。
- **L2 是平台价值所在**，当前**自动 schema → 生成界面**这条链路已经跑通（73 表 → 73 页），但只覆盖「读」，且 schema 只能自动获取、不能人工定义，数据源种类只有 3 种。
- **L3 是锦上添花**，当前只有 iframe 展示级集成，没有 SSO 与数据集成。

---

## 二、L1 平台骨架：现状与差距

> 原则：**骨架必须独立建库，不与接入的示例/业务数据源混在一起。**

### 2.1 现状总览

| 骨架能力 | 现状 | 落地位置 | 成熟度 |
|---|---|---|---|
| 用户体系 | 无登录、无会话、无用户 CRUD；身份是策略文本里的字符串 `alice` | — | **0%** |
| 角色权限 | casbin 策略文本 + 身份切换；前端 UX 级，默认关闭 | `src/permission/` | **20%** |
| 组织架构 | 只有对示例库 `ia_csc.region_org` 的**只读树展示**（178 节点/4 层） | `src/pages/OrgManagement.tsx` | **15%** |
| 菜单管理 | 树形菜单编排（分组/资源/外链）、排序、图标、导入导出 | `src/lowcode/menuStore.ts` + `MenuBuilder` | **75%** |
| 数据权限 | 无。casbin 只管功能可见性，没有行级/字段级数据范围 | — | **0%** |
| 数据存储层 | IndexedDB 存配置（可读写）；**无业务数据存储**，业务数据全靠外部数据源 | `src/config/` | **20%** |

### 2.2 逐项评估

**用户体系（0%）** —— 这是最硬的缺口。
- 没有登录页、注册、密码、会话、JWT。
- 「当前身份」是 `#/permissions` 页里手动选的字符串，不是真实用户。
- 必须补：`modu_user` 表、登录/登出、会话、密码哈希、状态管理。

**角色权限（20%）** —— 模型对，载体错。
- casbin 模型（RBAC + keyMatch2）与策略编辑 UI 已经可用，但：
  - 策略存在前端 IndexedDB，**无法服务端执行**，只能隐藏按钮，不是安全边界；
  - 没有角色实体表、没有角色-权限矩阵（只有文本框）、没有角色-用户关联管理。
- 必须补：`modu_role` / `modu_user_role` / `modu_role_permission` 表 + 服务端 casbin 执行。

**组织架构（15%）** —— 有展示、无建模。
- `OrgManagement.tsx` 是针对 `ia_csc.region_org` 写死的业务页：树 + 详情 + 下级 + 关联用户，全部只读。
- 组织类型（集团/中心区域/项目公司/项目）来自示例库的 `org_type` 字段，不是平台自己的组织模型。
- 必须补：独立 `modu_org` 树（parent_id + path/ancestors）、组织类型字典、组织-用户归属、组织 CRUD。
- **注意**：当前展示页可以作为「组织树物料」保留，但数据必须切到自有库，不能继续依赖示例表。

**参考项目对照** —— 骨架表清单可借鉴 [simple-admin-core](../requirements/reference-simple-admin.md)，补三样 modu 现缺的：

| 借鉴点 | 解决 modu 什么问题 |
|---|---|
| **字典系统**（`sys_dictionaries` + `sys_dictionary_details`） | 直接补「值域缺失」：`org_type` 这类 varchar 字段可配字典，筛选自动变下拉 |
| **权限对象化**（`sys_apis` 把接口登记为可授权客体） | 让权限管理页能列出「所有可授权对象」；低码平台须升级为**生成即登记** |
| **岗位**（`position` + `user_position`） | 集团场景常用（厂长/值班员），与角色分离：岗位=干什么，角色=能干什么 |

> 不借鉴其 Go-Zero 微服务 / Ent ORM / API Gateway 分层 —— modu 的数据面是运行时动态的，
> 代码生成式架构不成立；单体服务 + 运行时适配器更适合。详见参考文档 §4。

**菜单管理（75%）** —— 相对完整。
- 树形结构、分组/资源/外链三种节点、排序、图标、导入导出都有。
- 缺：菜单与权限的绑定校验（现在菜单可见性靠 casbin 过滤，但没有「该菜单要求什么权限」的显式声明）、菜单按应用隔离已做。

**数据权限（0%）** —— 完全空白。
- 平台没有「角色 → 数据范围」的概念（全部/本组织/本组织及下级/自定义）。
- 没有行级过滤、没有字段级脱敏。
- 这是「集团-子公司」场景的刚需：子公司管理员只能看本公司数据。
- 必须补：`modu_data_scope` 配置 + 服务端查询条件注入 +（PG 场景）RLS 兜底。

**数据存储层（20%）** —— 有壳无肉。
- IndexedDB 是**配置存储**（`oct-modu:<appId>:<name>:v1`），不是业务数据存储。
- 平台自身没有业务表，所有业务数据都来自接入数据源。要支撑「骨架独立」，必须有自己的库（PG 优先）。
- 好处：现有 `ConfigSource` 抽象（`src/config/configSource.ts`）已经是可替换的 port，加服务端实现不用改调用方。

### 2.3 结论

> **L1 目前是「半个骨架」：菜单可用、权限有形无实、用户/组织/数据权限缺位。这三块是平台上线的硬前置。**

---

## 三、L2 数据源驱动生成：现状与差距

> 原则：**接上数据源 → 拿到 schema（自动或人工）→ 快速生成管理界面。**

### 3.1 数据源矩阵

| 数据源 | 目标 | 现状 | schema 来源 | 缺口 |
|---|---|---|---|---|
| **PostgREST** | 只读/受控读写 | ✅ 已实现 | OpenAPI introspection（表/列/PK/FK/enum/注释） | 写通道被铁律封死 |
| **PG 直连** | 受控读写、多库 | ❌ 未实现 | `information_schema` / `pg_catalog` 查询 | **必须服务端代理**（浏览器不能直连 PG） |
| **HTTP REST** | 读写外部接口 | ✅ 已实现 | 手工声明资源名 | 无字段级 schema（只有资源名） |
| **OPC UA** | 工业数据，订阅为主 | ❌ 未实现 | 节点树 + 人工标注 | 需服务端网关；节点到「表」的映射 |
| **MQTT** | 消息数据，订阅为主 | ❌ 未实现 | topic + 报文样例 + 人工定义 | 需服务端网关；报文 schema 推断 |
| **GraphQL** | 备选 | ❌ 未实现 | schema introspection | — |

**关键结论**：
1. **只有 PostgREST 与 Mock 能「自动拿 schema」**。REST/OPCUA/MQTT 都必须补「人工定义 schema」的能力，否则接上了也生不出界面。
2. **PG 直连、OPCUA、MQTT 都绕不开后端**：浏览器无法直连数据库 TCP、无法跑工业协议栈。这三类数据源是「必须引入后端」的直接证据。
3. **多实例（多库/多 PostgREST）** 在配置模型上已支持（`DataSourceDescriptor.id` + 资源前缀 `ds:schema.table`），但**跨源关联不做自动 join**，只能降级为跳转或编排层组合查询。

### 3.2 schema 的两种来源

| 来源 | 适用 | 现状 |
|---|---|---|
| **自动获取**（introspection） | PG / PostgREST / GraphQL | ✅ PostgREST 已实现 |
| **人工定义**（overlay / 声明） | REST / OPCUA / MQTT / 无注释的 PG 表 | ❌ 无机制 |

**人工定义的三种粒度（建议）**：
1. **资源级**：声明「这是一个资源，名字叫 X」，字段靠采样推断（REST 当前只有这一层）。
2. **字段级**：声明字段名/类型/显示名/枚举/是否必填/是否主键（`ColumnMeta` 结构已具备，缺录入 UI）。
3. **语义级**：声明字段值域（如 `org_type` ∈ {集团, 中心区域, 项目公司, 项目}），让筛选自动变成下拉。

> 现有代码的痛点已经被文档记录：`ia_csc.region_org.org_type` 是普通 varchar，生成器只能给「文本包含」筛选，人工想要下拉 —— 这正是缺「语义级 overlay」的直接证据。

### 3.3 界面生成能力

| 能力 | 现状 | 说明 |
|---|---|---|
| 自动生成列表页 | ✅ 80% | 元数据驱动列/筛选/排序/分页；可配显示名/分组/路由 |
| 自动生成详情页 | ✅ 80% | 按列类型渲染、FK 跳转、联合主键 |
| 自动生成表单页 | ⚠️ 30% | 表单结构会生成，但**只读模式下直接显示拦截说明**，不能提交 |
| 新建/编辑/删除 | ❌ 0% | 三层拦截，全部抛 `ReadOnlyViolationError` |
| 页面编排（组合多资源） | ✅ 70% | PageSpec v2 + 物料 catalog + 运行时；但动作只有读 |
| 确定性/漂移 | ✅ 90% | 同一 schema 重复生成指纹一致；schema 变化能识别 |
| 生成物与人工修改分层 | ❌ 10% | `grown/overrides/effective` 三层未落地，重生成会冲掉人工配置 |

### 3.4 结论

> **L2 的「读」这条主链路已经通了，而且是项目最强的部分。缺的是三件事：写入、人工 schema、更多数据源种类。**

---

## 四、L3 外部集成：现状与差距

> 原则：工作流/BI 是**外部系统**，最终能集成即可；方式可以是界面集成或数据集成。

### 4.1 现状

| 集成方式 | 现状 | 成熟度 |
|---|---|---|
| 界面集成（iframe） | `ExternalFrame` 承载任意外链 URL；菜单 `kind=link` 可挂外链；`?embed=1` 反向嵌入 | **60%** |
| 界面集成（微前端） | postMessage 桥全功能（导航/只读/主题/env/高度）；wujie 可直接用 | **55%** |
| 反向集成（modu 嵌进宿主） | `?embed=1` 裸布局 + 桥协议 + 白名单 | **70%** |
| 数据集成（API） | 只能用 `rest` 数据源手工声明资源，无专门的外部 API kind | **20%** |
| 数据集成（直读对方库） | 作为普通数据源接入（PostgREST/PG 直连），不区分「业务系统」 | **40%** |
| 事件集成（Webhook） | ❌ 无服务端接收端点 | **0%** |
| SSO 单点登录 | ❌ 无；嵌出/嵌入都靠手工注入 token | **0%** |

### 4.2 集成方式的适用矩阵

| 外部系统 | 推荐集成方式 | 理由 |
|---|---|---|
| **BI 报表平台** | 界面集成（iframe/反代）+ 参数透传 | 报表渲染重、交互多，嵌页面最省事；参数（时间/组织）通过 URL 或 postMessage 传 |
| **工作流/流程平台** | 界面集成（待办工作台）+ 数据集成（待办数、状态）+ 事件（审批结果回调） | 用户要「在 modu 里点开待办」，同时要在 modu 列表里显示「审批中」状态 |
| **其他业务系统** | 数据集成（API/库）为主，界面集成为辅 | 数据要进 modu 的列表/报表，页面偶尔嵌入 |

### 4.3 结论

> **L3 方向没错，但停在「能框进来」。要支撑「流程待办在 modu 里可操作、BI 参数可联动」，需要 SSO + 参数桥 + 数据 API 集成三件事。**

---

## 五、postMessage 知识补齐（给非前端背景）

### 5.1 它解决什么问题

浏览器有**同源策略**：`a.com` 的页面不能读 `b.com` 页面的 DOM 和 JS 变量。当 modu 被 iframe 嵌进宿主（比如你们现有的 Vue 主应用）时，两边是「不同的窗口」，互相不能直接调用函数、读变量。

`postMessage` 是 HTML5 给出的**唯一合法跨窗口通道**：只能传「消息数据」，不能碰对方内部结构。这正是它安全的原因。

### 5.2 两个方向、四个要素

```js
// 发送：目标窗口.postMessage(消息, 目标源)
iframe.contentWindow.postMessage({ type: "oct-modu:navigate", to: "/org" }, "https://modu.example.com");
// 或子窗口往父窗口发
window.parent.postMessage({ type: "oct-modu:ready" }, "https://host.example.com");

// 接收：监听 message 事件
window.addEventListener("message", (event) => {
  if (event.origin !== "https://host.example.com") return; // 必须校验来源
  console.log(event.data);  // 消息体
  // event.source 可用于回消息
});
```

四个要素：**发给谁**（目标窗口）、**发什么**（结构化数据）、**谁能收**（targetOrigin，别用 `*`）、**谁发的**（接收端校验 `event.origin`）。

### 5.3 modu 现有协议表

| 方向 | type | 载荷 | 含义 |
|---|---|---|---|
| 子→宿主 | `oct-modu:ready` | `{ path }` | 子应用就绪，报当前路由 |
| 子→宿主 | `oct-modu:route-change` | `{ path }` | 子应用内部路由变化 |
| 子→宿主 | `oct-modu:height` | `{ height }` | 内容高度，宿主据此调 iframe 高度（防双滚动条） |
| 子→宿主 | `oct-modu:error` | `{ error }` | 子应用异常上报 |
| 宿主→子 | `oct-modu:navigate` | `{ to }` | 宿主控制子应用跳路由 |
| 宿主→子 | `oct-modu:readonly` | `{ value }` | 宿主强制子应用只读 |
| 宿主→子 | `oct-modu:theme` | `{ value: "light"\|"dark" }` | 主题切换 |
| 宿主→子 | `oct-modu:env` | `{ env: {...} }` | 注入运行时环境（短期 token 等） |

代码位置：`src/micro/embed.ts`（发送/接收/白名单/高度自适应都在这里）。

### 5.4 三个必须注意的点

1. **来源校验**：接收端必须检查 `event.origin`。modu 用 `VITE_EMBED_PARENT_ORIGIN` 白名单，未配置时放行所有来源（仅适合本地联调）。
2. **`targetOrigin` 不要写 `*`**：`*` 意味着「任何窗口都能收到这条消息」，token 之类会被第三方 iframe 截获。
3. **微前端差异**：iframe 与 wujie 里 `window.parent !== window`，桥可用；**micro-app / qiankun 的子应用 JS 跑在主文档里**，`window.parent === window`，`postMessage` 桥会静默失效，必须改用框架自己的通信 API（`microApp.setData` / `initGlobalState`）。这是选型时最容易踩的坑。

### 5.5 一句话总结

> postMessage 是「两个页面之间的对讲机」：只能喊话（传数据），不能进对方房间（碰 DOM）。modu 用它实现「宿主控制子应用」和「子应用汇报状态」，协议已定义好，集成方照着发消息即可。

---

## 六、权限路线：casbin 与 RLS 的取舍（已定论）

> 详细论证见 [docs/requirements/backend-reuse-and-permission.md](../requirements/backend-reuse-and-permission.md)。
> 本节只给结论。

### 6.1 结论

> **采用单一路线：casbin 管功能权限，`data_scope` 在应用层下推管数据权限。
> PG RLS 从「权限主力」降级为「可选的租户隔离兜底，默认关闭」。**

### 6.2 为什么不把 RLS 当权限主力

| 问题 | 说明 |
|---|---|
| **与多数据源根本冲突** | REST / OPC UA / MQTT 没有 RLS。若权限语义依赖 RLS，平台必然分裂成两套（PG 一套、其他一套） |
| **换库即废** | 从 PG 换 MySQL/达梦/Oracle 时策略全部作废 |
| **策略双写** | 应用策略与 DB policy 不同步 → 「应用以为能看、数据库返回空」这类极难排查的故障 |
| **运维负担** | 需专用 DB 角色、`FORCE ROW LEVEL SECURITY`、每请求 `SET LOCAL`、连接池不能串会话 |
| **兜底并不绝对** | 后台任务（worker）跨租户扫描时必须用 owner 连接，RLS 边界在那里已经破了 |

**实证依据**：`workflow-server` 是带 5 档数据范围 + 资源 ACL + 字段权限的成熟实现，
它**不用 casbin 做数据权限、RLS 仅做租户隔离**，数据权限完全在应用层 `AccessService` 里实现并跑通 conformance。

### 6.3 推荐架构

```
浏览器 → modu 服务端
          ├─ 1. 认证：解析 JWT → user_id / roles / org_id / org_path
          ├─ 2. 功能权限：casbin.enforce(role, resource, action) → 不通过 403
          ├─ 3. 数据范围：取 role × resource 的 data_scope
          │      self              → AND owner_id = :uid
          │      own_org           → AND org_id = :myOrg
          │      own_org_subtree   → AND org_id IN (SELECT id FROM modu_org WHERE path LIKE :myPath || '%')
          │      tenant            → 不加条件
          │      custom            → AND org_id = ANY(:allowedIds)
          ├─ 4. 字段裁剪：按 field_policy 在序列化前移除 hidden 字段
          └─ 5. 下推到具体数据源（PG / PostgREST / REST / Mock 用同一个 filter builder）
```

### 6.4 数据范围模型

挂在**「角色 × 权限码」**上，不挂在角色上：

```
modu_role_permission
  role_id          → 角色
  permission_code  → 权限码，如 modu.resource.ia_csc.region_org.read
  data_scope       → self | own_org | own_org_subtree | tenant | custom
  scope_config     → custom 时的 { orgUnitIds: [...] }
```

好处：同一角色可以「对资源 A 看全部、对资源 B 只看本组织」，
比「一个角色一个范围」精细得多（这是 workflow-server 已验证的设计）。

### 6.5 唯一验收标准

> **同一个 filter builder，对 PG / REST / Mock 三种数据源产出一致的过滤效果。**

用「能不能生成 SQL WHERE」来检验任何数据权限设计是否合格 —— 这就是拒绝 RLS 主力的核心判据。

---

## 七、技术组件缺口清单

| # | 组件 | 现状 | 目标 | 优先级 |
|---|---|---|---|---|
| 1 | 后端服务 | ❌ 纯前端 SPA | **复用 workflow-server 的包与设计**（见 [backend-reuse-and-permission.md](../requirements/backend-reuse-and-permission.md)） | **P0** |
| 2 | 用户认证与会话 | ❌ 无 | 登录/登出/JWT/密码策略 | **P0** |
| 3 | 用户/角色/组织表 | ❌ 借示例表只读 | modu 自有库（独立 schema） | **P0** |
| 4 | 服务端 casbin | ❌ 仅前端 | 服务端执行 + 策略持久化 | **P0** |
| 5 | 数据权限（行级） | ❌ 无 | data_scope + 服务端过滤 + RLS | P1 |
| 6 | 受控写入通道 | ❌ 全只读 | 服务端代理 + 白名单 + 审计 | P1 |
| 7 | 业务规则/动作扩展 | ❌ 只有读动作 | 规则引擎 + 自定义 action | P1 |
| 8 | PG 直连数据源 | ❌ | 服务端代理 + `pg_catalog` 元数据 | P2 |
| 9 | 人工 schema 定义 | ❌ | 资源/字段/语义三级 overlay | P2 |
| 10 | OPC UA / MQTT | ❌ | 服务端网关 + 订阅 → 快照/时序 | P2 |
| 11 | SSO | ❌ | OIDC / JWT 透传 | P3 |
| 12 | 数据集成 API | ⚠️ 只有通用 REST | 外部系统专用 kind + 参数映射 | P3 |
| 13 | Webhook 接收 | ❌ | 服务端端点 + 签名校验 | P3 |
| 14 | 配置服务端共享 | ❌ 单浏览器 IndexedDB | 服务端 ConfigSource + 版本/回滚 | P3 |
| 15 | 实时能力 | ❌ | WebSocket/SSE 推送 | P4 |
| 16 | grown/overrides 分层 | ❌ 混存 | 生成物与人工修改分离 | P4 |

---

## 八、路线图

| 阶段 | 交付物 | 验收标准 |
|---|---|---|
| **P0 骨架后端**（1–2 周，复用后大幅缩短） | 以 workflow-server 为基座：`@workflow/persistence` schema + providers + expression-mbel；新建 `modu_*` IAM 表（照抄其字段设计）；登录/JWT；服务端 casbin | 能登录、能按角色隐藏菜单、越权接口返回 403 |
| **P1 受控写入 + 数据权限**（2–3 周） | 写入代理 + 审计表；`modu_role_permission.data_scope` 五档 + filter builder | **同一 filter builder 对 PG/REST/Mock 产出一致的过滤**；审计可查 |
| **P2 业务逻辑层**（2–3 周） | ActionSpec 扩展（create/update/delete/custom）；规则注册机制 | 「进水水质判断」用配置实现，不写死页面 |
| **P3 数据源扩展**（3–4 周） | PG 直连；人工 schema overlay（字段/语义）；OPC UA 只读接入 | 接一个无 OpenAPI 的库/设备，能生成列表页 |
| **P4 外部集成**（2–3 周） | SSO（workflow-server 的 OIDC 现成）；BI iframe 参数桥；工作流待办数据集成（其 `/v1/instances?bucket=todo` 现成） | modu 内可看待办、可跳 BI 并带参数 |
| **P5 治理**（持续） | 配置服务端化、版本/回滚、实时、grown/overrides；**workbench H5 独立构建** | 团队共享配置、可回滚；移动端可独立部署 |

> 顺序理由：P0 是所有能力的宿主（没有它，用户/写入/工业协议都无从落地）；P1 让平台从「看」变「管」；P2 让平台从「通用」变「懂业务」；P3 扩大数据面；P4 才谈生态。

---

## 九、总体结论

### 架构合理性：**较高**

- 分层干净（`check-boundaries` 0 违规），内核不依赖数据源/业务/宿主，这套边界在引入后端时能继续成立。
- 只读三层拦截与自动化断言是很好的工程习惯，改成受控写入时应保留同样的「多层 + 可验证」思路。
- `ConfigSource`、`DataSourceRegistry`、`ProviderKindMeta` 这几个 port/注册表设计得当，加数据源种类、加配置后端都不用改调用方。

### 可扩展性：**中等，瓶颈在「无后端」**

- 前端侧扩展点充足（数据源 kind、物料契约、应用 manifest、菜单/页面 spec）。
- 但所有需要「越过浏览器」的能力（PG 直连、OPC UA、MQTT、认证、服务端权限、写入审计、Webhook）全部依赖后端，当前一个都没有。

### 技术组件缺口：**16 项，P0 三项（后端/认证/自有 IAM 库）是硬门槛**

### 功能距离：按三层看

| 层 | 完成度 | 一句话 |
|---|---|---|
| L1 平台骨架 | **约 25%** | 菜单可用；用户/组织/数据权限缺位，且组织数据借了示例库 |
| L2 数据源生成 | **约 55%** | 读链路强（自动 schema→生成页面）；写入、人工 schema、数据源种类缺 |
| L3 外部集成 | **约 35%** | 能嵌入、能互控；缺 SSO、数据集成、事件 |

**综合约 40%**。当前是一个**架构优秀、只读能力扎实的半成品平台**：把 L1 补成真骨架、把 L2 补上写入与人工 schema，它就具备「低代码业务平台」的实质；L3 可以在骨架稳定后按需接入。
