# Oct Modu 架构方案：一个运行时，三种入口

> 目标定位：modu 既是**可独立迭代的应用**，也是**可被嵌入的页面工厂**，还是**能被 AI agent 驱动的多数据源工具**。
> 本文说明如何让这三件事「统一又独立」——以及当前代码离目标有多远（用可执行的检查器量化，不靠感觉）。

---

## 一、核心判断

三种形态**不是三个产品，而是同一个运行时的三种入口**。差异只在两处：

1. **谁提供外壳**（菜单/顶栏/路由）：平台自己（独立）｜宿主应用（嵌入）
2. **谁提供数据**（数据源）：PostgREST ｜ REST ｜ WS ｜ …

因此统一与独立的切法是：

> **统一在契约与数据模型，独立在实现与部署。**

- 统一：资源标识、元数据模型、查询契约、页面 DSL、宿主通信契约、配置格式
- 独立：各数据源的 adapter、各业务 feature、各宿主 bridge、各部署形态

### 三条不变量（可执行，不是口号）

| 不变量 | 含义 | 检查方式 |
| --- | --- | --- |
| **内核不认识业务** | `core` 不 import `features` | `scripts/check-boundaries.mjs` R1–R3 |
| **内核不认识数据源** | 数据源 SDK 只允许出现在 adapter | 同上 R4 |
| **页面不知道自己在哪** | feature 不 import shell；嵌入只影响 shell 层 | 同上 R3 + 嵌入验证 |

第三点当前**已经做到**：`useEmbedState()` 只在 `packages/core/src/app/AppLayout.tsx` 与页面通用容器里用，
业务页（如 `OrgManagement`）完全不知道自己运行在 iframe 里。这是"嵌入不污染业务"的样板。

### 当前实测（`node scripts/check-boundaries.mjs`，截至 2026-11-01）

```
shell     9 个文件
features  65 个文件
adapters  4 个文件
core      89 个文件

R1～R3 违规：0 处
R4 SDK 渗入 core：0 处
R6a server 越出 CORE_SERVER_SAFE 白名单：0 处
耦合热点：postgrest/types 30× / spec/catalog 29× / system/types 29× / router/hashRouter 27× / config/configSource 19×
```

**结论：依赖方向已经接近干净**，不存在"先大扫除再谈架构"的问题。
真正的差距是**缺接缝（ports）**，不是代码乱：

| 差距 | 证据 |
| --- | --- |
| 数据源是全局单例 | `appConfig.pgUrl/supabaseUrl/defaultSchema` 硬编码在 6 个文件 10 处；`catalogStore` 只认一个客户端 |
| 元数据契约与 PostgREST 绑定 | 只有 `introspect.ts` 一个实现（Swagger 2.0） |
| 业务页与内核同层 | `src/pages/` 11 个文件；`AppRoutes.tsx` 里硬编码 import 了全部页面 |
| 无实时能力 | 无 RealtimePort |
| 配置只在 localStorage | `resourceStore / menuStore / permission.store` 三个 LS 单例，无法团队共享 |
| 无 AI 面向的接口 | 低码配置能导出 JSON，但没有 schema、没有校验、没有能力清单 |
| 宿主桥只有一种实现 | `src/micro/embed.ts` 仅有 postMessage（iframe/wujie）实现 |
| 发布单元无版本/权限 | `EmbedModal` 直接拼 URL，没有 Share 实体 |

---

## 一之一、应用是一等实体：一颗种子 → 任意多棵树

**定位修正**：种子不是"长出一个应用"，而是"**能种出任意多棵树**"——
接上不同业务场景（数据源 + 页面 + 权限 + 品牌）就是一个**独立应用**。因此：

```
应用 = 种子（内核 + 生成器 + 特性库） + 场景绑定（AppManifest）
```

### AppManifest 契约（已实现）

```ts
export interface AppManifest {
  version: 1;
  id: string;                 // 出现在 URL 上：?app=vehicle
  title: string;
  logo?: string;              // 品牌位（emoji/短文本即可）
  accentColor?: string;       // antd 主色
  defaultRoute: string;       // 落地页（应用没有总览时直接进这里）
  features: BuiltinFeature[]; // 能力面：启用哪些平台页
  schemas: string[];          // 数据面：只 introspect 这些 schema
  resources: { include: string[]; exclude?: string[] };  // 资源面：schema.table 正则
  readOnly?: boolean;
  allowOrigins?: string[];    // 发布/嵌入白名单
  timeZone?: string;          // 业务时区（IANA，如 Asia/Shanghai）；缺省 = 进程本地
}
```

**`timeZone` 的作用面**：`$today`（发号日期 / 台账 `found_at` / 规则里的「今天」）按它取；
调度条目没写自己的 `timeZone` 时继承它（写了则条目优先）。缺省不配 = 进程本地日期，存量项目
行为不变；显式写了非法 IANA 名 → `modu check --project` 报错、`serve` 拒绝启动（时区错没有
「安全默认值」可回，回进程本地正是这条配置要消灭的差一天）。

### 两种承载方式（同一份代码、同一次构建）

| 模式 | 做法 | 适用 |
| --- | --- | --- |
| **同源多应用** | URL 带 `?app=<id>`（顶栏有切换器） | 一个门户挂多个业务平台；演示/内部多租户 |
| **独立部署** | 构建期 `VITE_APP_ID=<id>` 固定，切换器隐藏 | 每个业务方独立域名/独立发版，互不影响 |

### 应用的四个隔离面（都已实测）

| 面 | 措施 | 效果 |
| --- | --- | --- |
| 数据面 | 只 introspect `manifest.schemas` | vehicle 应用「已加载 1 个 schema」，看不到 public 表 |
| 资源面 | `isResourceInScope()`（正则） | 菜单/路由/refine resources 三层同时生效 |
| 能力面 | `features` 门控 | vehicle/water 没有低码工作台、权限管理、组织架构 |
| 品牌面 | title / logo / accentColor + `document.title` | 侧边栏与浏览器标题都随应用变 |

越界访问不是 404，而是明确的**边界提示**：
「当前应用未启用该能力 … [切换到「组织管理平台」]」——
这是"应用互相独立"最直观的可见证据。

### 实测（三棵树，同一构建产物）

```
?app=org      🏢 组织管理平台   菜单含组织架构/低码工作台/权限管理   数据面 public+ia_csc
?app=vehicle  🚚 车辆监管平台   菜单只剩车辆/人员相关               共 134,376 条车辆抓拍
?app=water    💧 水质监测平台   菜单只剩水质/阈值相关               共 26 万+ 条进水超标
跨应用访问 ?app=vehicle#/org   →  「当前应用未启用该能力」+ 切换引导
```

浏览器验证第 12 段共 11 项断言，含一条回归：
**嵌入模式不得从 iframe 泄漏到顶层页面**（同源 iframe 与父页面共享 sessionStorage，曾因此把顶层页面变成裸布局）。

### 与生长模型的关系

- **应用级**：种子 → 哪棵树（`AppManifest` 决定场景绑定）
- **页面级**：树 → 枝叶（`growApp()` 依据元数据生成页面）

两者是**外层与内层**的关系：`growApp` 的 `schemas`/`exclude` 选项已经天然服务于应用级裁剪
（vehicle 应用只对 `ia_csc` 里 `vehicle_*` 生长）。

### 已知差距（下一块要补）

低码配置（`resourceStore`）、菜单（`menuStore`）、权限策略（casbin store）目前仍是**全局共享**的
localStorage 键。也就是说：同源多应用时，A 应用生成的低码页面会出现在 B 应用的配置列表里
（只是被 `isResourceInScope` 挡在菜单外，不会真的显示）。
正确做法是把这些 key 按应用命名空间化（`oct-modu:<appId>:resources:v1`），
并把 `grown / overrides / effective` 三层一起落地 —— 这与 P0（契约）和 P5（配置治理）是同一件事。

---

## 一之二、生长模型：种子 → 大树（已实现并跑通）

定位：**modu 是种子，接上数据就长出业务的大树。** 这不是比喻，它要求应用是
**数据源的纯函数产物**，否则"生长"会变成"重搭"，人的修剪每次都被冲掉。

### 生命周期隐喻 → 工程实体

| 隐喻 | 工程实体 | 状态 |
| --- | --- | --- |
| 种子 Seed | 内核 + 生长器（纯函数，零业务） | ✅ `src/grow/generator.ts` |
| 土壤 Soil | `DataSourceDescriptor` + Catalog 元数据 | ✅ catalog + introspection |
| 生长 Growth | `growApp(schemas) → AppSpec` | ✅ **实测：73 个对象 → 73 个页面，一次调用** |
| 修剪 Pruning | `overrides`（人工/agent 增量，只存差异） | ❌ **关键缺口** |
| 结果 Effective | `merge(grown, overrides)` | ❌ 待做 |
| 落叶/更新 Drift | 目录变化 → 增量报告 → 审阅 → 再长一轮 | ✅ `src/grow/drift.ts` |
| 嫁接 Grafting | Share/嵌入 + 多数据源并存 | 🟡 嵌入已通，多源待做（P1/P2） |
| 移栽 Seedling | 长成的树导出为种子，种到另一套数据 | 🟡 `resourceStore` 导出是雏形 |

### 三层模型（生长的安全前提）

```
grown      = growApp(catalog)        纯函数生成 · 永不落库 · 随时可重算
overrides  = 人/agent 的修剪          只存"与生成物的差异"
effective  = merge(grown, overrides) 渲染用的最终结果
```

当前 `resourceStore` 把"生成物"和"人的改动"**混在一条记录里**（`createDefaultConfig` 出来的对象被就地编辑），
所以无法回答"这个字段还是默认值吗" —— 直接用新目录重生成就会覆盖人工配置。
**这是"接上数据就生长"必须补的第一件事，也是 P0/P1 之前的前置项。**

### 判定"开箱即构建"是否真的成立（5 条）

| # | 判据 | 现状 |
| --- | --- | --- |
| 1 | 连上数据源，秒级得到可用应用，无需配置 | ✅ 73 页一次调用生成、确定性可复算 |
| 2 | 无需任何配置就能看数据 | ✅ 通用列表/详情/筛选/分页（且通用页已能作为物料被编排复用） |
| 3 | 数据演进时只长增量，不冲掉人的修剪 | 🟡 `PageSpec v2` 已可编辑/校验/diff；`grown/overrides/effective` 三层待补 |
| 4 | 长成的应用可导出为种子，种到另一套数据 | 🟡 配置可导出，但缺版本与迁移 |
| 5 | 生长质量随元数据质量提升 | 🟡 需元数据 overlay |

### 实测输出（`npm run grow:preview`）

```
public: 12 个对象 / ia_csc: 61 个对象
指纹 4c898297   页面 73   菜单分组 2（系统管理:12, ia_csc:61）
提示：19 个对象是只读列表（视图或无主键）· 18 个无主键 · 5 个联合主键
可增删改查 54 / 只读列表 19
确定性：同源再长一次 → 指纹一致、73 个页面完全一致 ✅
漂移：与上次快照对比 → 无变化 ✅（合成变更后：新表/新列/类型变化/需新增页面 全部捕捉 ✅）
```

产物：[docs/grown-app.json](grown-app.json)（73 个页面的完整 DSL，52.7 KB）。

### 一个暴露真实问题的观察

生长器给 `ia_csc.region_org.org_type` 生成的是 **文本包含筛选**（`org_type:contains`），
而人工显然想要下拉（集团/中心区域/项目公司/项目）。

原因：该列是普通 `varchar`，数据库里没有 enum 类型、也没有外键可借 —— **元数据里没有"值域"信息**。
这正说明判据 5：**生成质量 = 元数据质量**。所以「多种数据源」的投入重点不是多写几个 adapter，
而是 **元数据 overlay 能力**（人工/agent 补充 PK、label、enum、值域、显示名），
让种子在贫瘠土壤里也能长好。overlay 应作为 `overrides` 的一种，与修剪层共用同一套机制。

### 与 P0–P5 的衔接

- **P0** 把生长器与启发式收敛到 `core/grow`（现在 `grow` 反向引用 `lowcode/resourceStore` 的启发式，P0 反转依赖）
- **P1** 多数据源 = 多种土壤；`growApp` 已按 `dataSource` 打标，天然支持
- **P2** 嫁接 = Share 发布
- **P3** feature 化后，"通用资源页"本身就是生长器的渲染端
- **P4** agent 的入口就是 `growApp` 的产物 + `overrides` 的补丁通道（生成 → 修剪 → 再生成）

> 换句话说：**P4 的 AI 通道，本质是"让 agent 替人做修剪"。**
> 修剪层没建好之前，AI 只能重新生成整棵树（危险），不能做增量。

### 新增自检命令

```bash
npm run grow:preview   # 接上真实数据源生长一次，写 grown-app.json，验证确定性 + 漂移
npm run grow:drift     # 额外做一次合成 schema 变更，验证漂移识别完整
```

---

## 二、目标架构

```
┌──────────────────────────────────────────────────────────────────────┐
│ shell（可替换）                                                       │
│   StandaloneShell（自己的菜单/顶栏）  EmbedShell（?embed=1 裸内容）     │
│   HostShell（modu 作为宿主承载外链/子应用，见 ExternalFrame）           │
├──────────────────────────────────────────────────────────────────────┤
│ features（业务插件，独立可跑）                                         │
│   generic-resource（通用低码页）  org-tree（组织架构）  …              │
├──────────────────────────────────────────────────────────────────────┤
│ core（内核，只依赖 ports）                                            │
│   catalog  lowcode  router  components  permission  realtime          │
├──────────────────────────────────────────────────────────────────────┤
│ ports（契约 = 「统一」的载体）                                         │
│   DataSourceRegistry · SchemaIntrospector · RealtimePort ·            │
│   HostBridge · ConfigSource · ActionPort                              │
├──────────────────────────────────────────────────────────────────────┤
│ adapters（「独立」的载体）                                             │
│   postgrest · rest-openapi · graphql · ws · mock                      │
└──────────────────────────────────────────────────────────────────────┘
```

### 2.1 数据源契约（需求 1）

```ts
// src/core/ports/datasource.ts
export type Capability =
  | "introspect"   // 能读出表/列/PK/FK/enum
  | "list" | "get" | "create" | "update" | "delete"
  | "watch"        // 能订阅变更
  | "rpc";         // 能调用服务端动作

export interface DataSourceDescriptor {
  id: string;                       // "pg" | "crm" | "alarm"
  kind: "postgrest" | "rest-openapi" | "graphql" | "ws" | "mock";
  label: string;
  baseUrl: string;
  authRef?: string;                 // 指向 secrets，不落明文
  capabilities: Capability[];
  readOnly?: boolean;               // 数据源级只读（叠加在平台只读之上）
  options?: Record<string, unknown>;// postgrest: { schemas } ; rest: { specUrl }
}

export interface DataSourceRegistry {
  list(): DataSourceDescriptor[];
  get(id: string): DataSourceDescriptor | undefined;
  /** refine 多 provider：一次性喂给 <Refine dataProvider={...} /> */
  toRefineProviders(): Record<string, DataProvider>;
  /** 元数据：按数据源聚合的目录 */
  introspect(id: string): Promise<SchemaMeta[]>;
}
```

**关键手法：资源标识命名空间化 + 默认数据源免前缀（向后兼容）**

```ts
// ds:resource  —— 省略 ds: 即默认数据源，现有书签/链接全部继续有效
parseResourceId("pg:ia_csc.region_org") // { datasource: "pg", schema: "ia_csc", table: "region_org" }
parseResourceId("ia_csc.region_org")    // { datasource: DEFAULT, schema: "ia_csc", table: "region_org" }
```

好消息：**这个解析已经集中在一处**（`src/supabase/dataProvider.ts:65` 的 `parseResourceName`），
扩展成三段命名空间只需改这一个函数 + 给 refine 传多个 provider（refine 原生支持
`resources[].meta.dataProviderName` 路由），**不需要改任何页面**。

多数据源的边界要提前画死：
- **跨数据源的关联不做自动 join**，FK 跨源时降级为"跳转到另一数据源的页面"
- **WS 不是 CRUD**：`watch` 只解决订阅，写仍走 REST/PostgREST（避免把 WS 当第二个"表"）
- REST/GraphQL 的元数据质量差（通常没有 PK/注释）→ 必须支持 **元数据 overlay**（人工/agent 补 PK、label、enum）

### 2.2 宿主契约（需求 3）

嵌入方式不该渗透进业务代码，因此把 `src/micro/embed.ts` 收敛为一个 port：

```ts
// src/core/ports/host.ts
export type HostMode = "standalone" | "iframe" | "micro" | "link";

export interface HostBridge {
  readonly mode: HostMode;
  /** 子应用 -> 宿主 */
  ready(): void;
  routeChange(path: string): void;
  height?(px: number): void;        // iframe 专用；wujie 下无意义
  error?(payload: unknown): void;
  /** 宿主 -> 子应用 */
  onNavigate(cb: (to: string) => void): void;
  onReadOnly(cb: (value: boolean) => void): void;
  onTheme?(cb: (theme: "light" | "dark") => void): void;
  getToken?(): Promise<string | undefined>;
}
```

| 实现 | 机制 | 现状 |
| --- | --- | --- |
| `standaloneHostBridge` | 全部 no-op | 待补（当前代码靠 `window.parent !== window` 隐式退化） |
| `iframeHostBridge` | postMessage（`oct-modu:*`） | ✅ 已实现于 `packages/core/src/micro/embed.ts`；原浏览器端到端断言（`verify:browser` 51 项）随 studio 删除退役，替代见 `platform/retired-gates.json`（`verify:system:browser` + `verify:surfaces` + `verify:hub`） |
| `microHostBridge` | micro-app `setData` / qiankun `initGlobalState` | 待补（这两者子应用 JS 在主文档，postMessage 桥失效） |
| `linkHostBridge` | 外链，只同步 document.title | 待补（一行） |

**发布单元（Share）**：把现在 `EmbedModal` 临时拼 URL 的行为升级为可持久化的实体：

```ts
export interface ShareSpec {
  version: 1;
  id: string;
  page: string;                       // "/org"
  params?: Record<string, string>;    // { t: "3" }
  readOnly: boolean;
  allowOrigins: string[];             // 对应 VITE_EMBED_PARENT_ORIGIN / postMessage 白名单
  ttlMinutes?: number;                // 短期令牌，避免把凭据写进 URL
  render: Array<"iframe" | "wujie" | "micro-app" | "qiankun" | "link">;
}
```

同一份 Share 产出四种载体片段 —— 这就是「统一又独立」在最表层的体现：
**宿主选哪种承载方式，平台侧零改动。**

### 2.3 AI agent 通道（需求 1 后半）

Agent 需要的是**机器可读的能力清单 + 可校验的写回通道**，而不是截图和点击：

```jsonc
// 构建时生成 + 运行时 overlay：/modu.manifest.json
{
  "version": "1.0",
  "dataSources": [{
    "id": "pg", "kind": "postgrest", "readOnly": true,
    "capabilities": ["introspect", "list", "get", "watch"],
    "resources": [{
      "id": "ia_csc.region_org", "primaryKey": ["org_id"],
      "comment": "组织架构",
      "columns": [{ "name": "org_type", "type": "varchar", "enum": ["集团","中心区域","项目公司","项目"] }]
    }]
  }],
  "pages": [ /* PageSpec[] */ ],
  "pageSpecSchema": "/schemas/page-spec.v1.json",
  "tools": ["list_datasources", "introspect", "get_page_spec_schema",
            "validate_page_spec", "apply_page_spec", "publish_page"]
}
```

页面 DSL（低码配置的正式化；现在 `resourceStore` 的字段基本就是它，缺 schema 与版本）：

```ts
export interface PageSpec {
  version: 1;
  id: string;
  kind: "resource" | "composite" | "custom";
  title: string;
  group?: string;
  dataSource?: string;            // 默认 default
  resource?: string;              // "ia_csc.region_org"
  layout?: "list" | "tree-detail" | "dashboard";
  columns?: Array<{ field: string; width?: number; sortable?: boolean }>;
  filters?: Array<{ field: string; operator: CrudOperator; default?: unknown }>;
  form?: { fields: string[]; hidden?: string[] };
  permissions?: { read?: string; write?: string };   // 与 casbin obj 对应
  embed?: { readOnly?: boolean; allowOrigins?: string[] };
}
```

闭环：`manifest → agent 产出 PageSpec → 校验（JSON Schema）→ diff/预览 → 应用 → 发布 Share → 嵌入验证`。
**关键是把"能点出来"的状态全部变成"能序列化、能校验、能 diff"的状态** —— 这也是独立与统一的前提：
配置若不能序列化，就永远长在某个 shell 里。

### 2.4 业务迭代（需求 2）

业务页从 `src/pages/` 迁到 `src/features/<id>/`，每个 feature 自描述：

```ts
export interface FeatureModule {
  id: string;
  title: string;
  menu?: { group: string; icon?: string; order?: number };
  routes: Array<{ path: string; element: ReactElement }>;
  requires: Array<"catalog" | "lowcode" | "permission" | "host" | "realtime">;
  /** 可在没有 shell 的情况下独立挂载（独立开发/独立发布） */
  standalone?: boolean;
}
```

- 平台：`features/registry.ts` 收集，菜单/路由由 feature 声明驱动 → `AppRoutes.tsx` 不再硬编码 11 个 import
- 业务方：`npm run dev --feature=org-tree` 只装载一个 feature，迭代快、耦合低
- 验收方式很硬：**删掉一个 feature 目录，构建仍然通过**

---

## 二之三、编排层已落地（组件契约 + spec + 运行时）

需求 ②③（可复用组件带钩子 / 自由排版组合）已实现首版，见 [handbook.md](handbook.md)：

| 件 | 位置 | 说明 |
| --- | --- | --- |
| 组件契约 Catalog | `packages/core/src/spec/catalog.ts` | `defineMaterial`（zod props + events + slots）、`validateSpec`、`catalogPrompt()`、`catalogSchema()` |
| 物料 Registry | `packages/core/src/spec/materials/*` | layout / data / action / business（`OrgTree` 为业务物料样板） |
| refine 白名单物料 | `packages/core/src/pages/materials/refineMaterials.tsx` | 由 **feature 层**注册（内核不依赖业务页，见 R5） |
| spec 运行时 | `packages/core/src/spec/runtime.ts` | state / action（8 种）/ watch 级联（带深度保护与"filter 未就绪跳过"） |
| 渲染器 | `packages/core/src/spec/renderer.tsx` | 可见性、属性求值、**契约在运行时生效**（zod 默认值与校验）、事件转发 |
| 页面宿主 | `packages/core/src/pages/spec-host/index.tsx` | workbench 的 `#/pages/{id}` 由此渲染 PageSpec；studio 的页面列表/可玩手册入口已随 headless 收敛删除（见 [headless-studio.md](requirements/headless-studio.md)） |

**与 refine 的接缝**（兑现 architecture 里的判断）：spec 运行时通过 `useDataProvider()` 拿 refine 的
`dataProvider`（纯函数契约），用 `keys()` 构造与 `useList` 形状一致的 queryKey，共用同一个 `QueryClient`。

**新增边界规则**：`R5 core 不得依赖 features` —— 业务物料必须由 feature 注册，
而不是内核去 import 业务页面（`npm run check:boundaries` 截至 2026-11-01 为 0 处违规 + R5 零违规）。

## 二之四、多数据源已落地（可视化配置 + 运行时路由）

| 件 | 位置 | 说明 |
| --- | --- | --- |
| 配置模型 | `packages/core/src/datasources/types.ts` | id/kind/baseUrl/schemas/readOnly/enabled/useAppProxy/authRef（**凭据只存引用**） |
| 配置存储 | `packages/core/src/datasources/store.ts` | 本地数据库 `datasources` 键；默认数据源由 `.env` 播种；增删改 + 设默认 + 启用停用 |
| kind 注册表（内核） | `packages/core/src/datasources/kinds.ts` | 一种 kind = 一个 refine provider 集成 + 表单字段描述 |
| 注册表（内核） | `packages/core/src/datasources/registry.ts` | `ProviderFactory`（buildProvider/introspect/test/headers）、资源 id 解析/限定、多 provider 映射、逐源 introspection |
| REST provider | `packages/core/src/rest/dataProvider.ts` + `datasourceFactory.ts` | 与 `@refinedev/simple-rest` 相同约定；只读守卫（GET/HEAD）、凭据引用、连接测试、资源 id 前缀还原 |
| 装配点 | `packages/core/src/datasources/factories.ts` | shell 注入各 kind 的工厂（内核不 import adapter，R1 保持 0 违规） |
| demo REST API | `vite-plugins/demoRestApi.ts` | 仅 dev/preview，simple-rest 约定，**只实现 GET**（写方法 405） |
| Mock 数据源（内核） | `packages/core/src/datasources/mock/*` | 3 张样例表 + 内存 DataProvider（create/updateOne/deleteOne 只改会话内存、零网络；批量写抛 `ReadOnlyViolationError`），可确定性验证 |
| Adapter 工厂 | `packages/core/src/supabase/datasourceFactories.ts` | shell 注入：构造 supabase provider 与 introspection 客户端（内核不依赖 adapter） |
| 数据源配置入口 | （无 UI）MCP `datasource_upsert` / 项目配置 | studio 数据源页已随 headless 收敛删除（2026-11-01）；列表/编辑/测试连接/设默认/启停/删除改由 MCP 工具与 project 配置完成 |
| spec 路由 | `packages/core/src/spec/runtime.ts` | action 的 `dataSource` 字段 → 选对应 provider + queryKey 命名空间 |
| 查询/调试面板 | —（已随 studio 删除） | 原 `pages/datasources/QueryPanel.tsx` 与 studio 一起删除；看数走各页面本身或 MCP/CLI 查询 |

**资源命名**：默认数据源 `schema.table`（向后兼容）；PostgREST 的其它数据源 `<dsId>:schema.table`，
REST 手工资源 `<dsId>:<resource>`（在 `TableMeta.resourceId` 上显式指定）。

**应用范围三层规则**：① 数据源级 `exposeToApps`（未开放直接排除）；② 无 schema 的资源（REST）开放即在范围内；
③ 有 schema 的资源再过 manifest 的 include/exclude 正则（换数据源不改变业务范围语义）。
应用 manifest 的 `resources.include` 正则按 `schema.table` 写，匹配时会同时尝试带前缀与裸形式 —— **换数据源不改变应用范围语义**。

**顺带修掉的边界问题**：把"表解析器"从 adapter 下沉到内核注册表（adapter → core 方向），
`npm run check:boundaries` 的 R1 违规从 1 处降为 **0 处**（历史上第一次全清）。

## 三、分阶段路线（每阶段都可运行、可验证）

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **P0 契约先行**（1–2 天） | 建 `src/core/ports/*`；把 `src/supabase/*` 迁为 `adapters/postgrest`（只挪位置，行为不变）；补 `standaloneHostBridge`；修掉 R1 那 1 处违规 | `check-boundaries --strict` 通过（0 违规）；契约测试 `verify:provider` 40 项 + 浏览器 51 项（当时口径；该浏览器门禁已随 studio 删除退役，见 `platform/retired-gates.json`）保持全绿 |
| **P1 多数据源**（3–5 天） | `DataSourceRegistry`；`parseResourceId` 支持 `ds:` 前缀；refine 多 provider；新增 `rest-openapi` 与 `mock` adapter；结构浏览器支持切换数据源 | 新增契约测试："两个数据源同时在线 + 各自 introspect"；浏览器验证切换数据源后列表/详情正常 |
| **P2 宿主抽象 + 发布**（2–3 天） | `HostBridge` 四实现；`ShareSpec` 持久化 + 版本参数；EmbedModal 产出四载体；`VITE_EMBED_PARENT_ORIGIN` 白名单 | 嵌入 9 项断言保持；新增 standalone（无宿主不发消息）与 link 模式断言 |
| **P3 Feature 插件化**（3–5 天） | `src/features/*` + registry；组织架构迁为第一个 feature；路由/菜单声明化 | 删除任一 feature 目录构建仍通过；`--feature` 独立启动可用 |
| **P4 AI agent 通道**（3–5 天） | `modu.manifest.json` 导出；PageSpec JSON Schema + 校验 + diff；工具接口（MCP 或 HTTP） | 脚本化端到端：manifest → 生成 PageSpec → 校验 → 应用 → 浏览器断言页面出现 |
| **P5 配置与治理**（部分已完成） | `ConfigSource` port **已落地第一实现：IndexedDB 本地数据库**（`src/config/`：按 appId 命名空间化 + 旧键合并迁移 + 启动水合）；后续补文件/git 与服务端实现 | 同浏览器内多应用配置互不污染 ✅；跨设备/团队共享与 diff/回滚待后续实现 |

**顺序理由**：P0 是纯搬家（风险最低、把不变量钉死）；P1 是需求 1 的硬核；
P2 把已经能跑通的嵌入升级为"可发布"；P3 让业务迭代与内核解耦；P4 才谈 AI —— 
**AI 通道是 DSL 与 manifest 的消费者，没有 P0/P1/P3 的契约，P4 只能是个 demo。**

---

## 四、取舍与风险（要提前认账）

1. **多数据源的复杂度主要来自元数据质量**，不是来自代码。REST/GraphQL 往往给不出 PK/注释/枚举，
   低码自动生成会明显退化 → 必须投入 **元数据 overlay**（人工/agent 补），否则"多数据源"只是能连上而已。
2. **refine 多 provider 的坑**：`resources[].meta.dataProviderName` 必须与 provider key 精确对应；
   跨数据源 FK 不能自动 join，UI 上要降级为跳转（这是设计取舍，不是缺陷）。
3. **WS 只做订阅**。把 WS 当 CRUD 通道会引入难以调试的一致性语义（写确认、重试、幂等）。
4. **不要做运行时插件沙箱**。feature 用编译期 TS 模块即可；沙箱是另一个量级的成本，收益在当前阶段几乎为零。
5. **配置存后端要慎重**：引入服务端就等于引入运维。建议先做 `ConfigSource` 抽象 + 文件/HTTP 两种实现，
   把"平台自身变复杂"的风险隔离在一个 port 后面。
6. **并发修改**：当前仓库有多个会话/协作者在改（权限 casbin、菜单构建、外链页都是并行产物）。
   大重构前建议先冻结目录搬迁（P0/P3 是搬文件，冲突面最大），或由单一会话串行执行。

---

## 五、反模式清单（不要做）

- ❌ 为独立应用/嵌入版分别维护两套 shell 或两套构建 → 会立刻分叉
- ❌ 让业务页面读取环境变量判断"我是不是被嵌入" → 破坏"页面不知道自己在哪"
- ❌ 在 `core` 里 import 任何数据源 SDK 或 `casbin`（已由 R4 守住）
- ❌ 把低码配置写成只有 UI 能理解的形状（无 version、无 schema、不可 diff）
- ❌ 用 postMessage 做 micro-app/qiankun 的通信（那两者子应用 JS 在主文档，`window.parent === window`）
- ❌ 让 agent 直接写 localStorage 或直接写数据库 → 必须走"校验 → diff → 应用"的通道

---

## 六、附：如何自检

```bash
node scripts/check-boundaries.mjs          # 报告（当前 0 处违规 + 耦合热点）
node scripts/check-boundaries.mjs --strict # CI 用：违规即失败
npm run verify:provider                    # 数据层契约：写通道被拦截 + 零写请求出网
npm run verify:surfaces                    # 单壳产物裁剪（workbench 不含管理/编排入口）
npm run verify:docs                        # 文档-代码一致性（矩阵↔JSON / 退役门禁 / 链接 / 索引）
```
