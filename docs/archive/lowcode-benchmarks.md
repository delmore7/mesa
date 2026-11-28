# 低码平台对标清单（对表 / 对拍）

> 状态：📦 **历史对标快照（2026-10）**｜仅作历史快照，勿照抄：文中「modu 现状」列是 2026-10 前的代码状态，已大面积过期；现行能力以 [requirements/platform-capability-matrix.md](../requirements/platform-capability-matrix.md) 为准。
> 目标定位（你的 6 条）：**多数据源 → 基于 1..N 个数据源构建应用 → 应用内可复用组件（带钩子可互相交互/拼接）
> → 组件自由排版 → 描述需求直接生成组件/界面 → 发布并嵌入其他应用。**

先给结论：**这套定位有明确的成熟对标物，且不要从零发明。**
最有价值的三个参照是 **`json-render`（生成层 + 组件契约 + 状态/动作/联动，现成实现）**、
**阿里 LowCodeEngine（协议栈分层 + 物料协议 + 设置器 + 出码，架构范式）**、
**腾讯 tmagic-editor（自由布局 + 多端适配 + 物料/编排/发布三段式）**。

---

## 一、你的 6 条定位 = 5 个架构层次

| 层 | 你的需求 | modu 现状 |
| --- | --- | --- |
| ① 数据源层 | 管理 PostgREST / REST API / 数据库等多源 | 🟡 只有 PostgREST 单源（`DataSourceRegistry` 在计划里） |
| ② 组件层 | 可复用组件，**留有钩子**与他人交互、拼接 | ❌ 只有内置的通用页与手写业务页，没有组件契约 |
| ③ 编排层 | 组件与组件**自由排版**组合成页面 | ❌ 无 |
| ④ 生成层 | 描述需求 → 生成组件/界面 | ❌ 无（有 `growApp` 从元数据生长，但不是"按需求生成布局"） |
| ⑤ 发布层 | 发布并嵌入其他应用 | 🟢 已通（iframe/微前端/外链 + 协议），缺版本与身份 |

**必须承认**：①⑤ 是 modu 已有的强项，②③④ 是全新的一层。而 ②③④ 恰好是整个低码赛道**最卷也最成熟**的部分 ——
好消息是"不用自己想"，坏消息是"坑已经被踩过了，得按共识来"。

---

## 二、一张总表（对表用）

| 类别 | 项目 | 最值得抄的一件事 | 对 modu 的价值 |
| --- | --- | --- | --- |
| **生成式 UI** | [json-render](https://github.com/vercel-labs/json-render)（Vercel Labs, Apache-2.0） | **Catalog（组件的 zod schema + 描述）+ Registry（实现）+ 扁平 Spec + `$state`/action/watch** —— 让 AI 只在你的组件目录内生成 | ⭐⭐⭐ 直接对应 ②③④，有 Vue 渲染器 |
| **低码引擎范式** | [阿里 LowCodeEngine](https://lowcode-engine.cn/site/docs/guide/design/summary) | **协议栈 / 引擎 / 生态 / 平台** 四层，＋"物料只是对既有 npm 组件的**描述**" | ⭐⭐⭐ 组件协议与生态分层的标准答案 |
| **自由布局 + 出码** | [腾讯 tmagic-editor](https://tencent.github.io/tmagic-editor/docs/guide/advanced/layout.html) | 物料 → 编排 → 发布三段式；**布局信息与逻辑分离**以支持多端 | ⭐⭐⭐ ③ 布局方案与"能不能自由拖"的边界 |
| **数据源插件化** | [ToolJet](https://github.com/ToolJet/ToolJet) / [NocoBase](https://docs.nocobase.com/v1/zh-CN/handbook/ui/blocks) | 数据源是**插件**；NocoBase 连"区块"也是插件 | ⭐⭐⭐ ① 的参考实现 |
| **组件 settings 驱动** | [Budibase component schema](https://docs.budibase.com/docs/component-schema) | 组件用 **`component.json` 声明 settings**，属性面板由 schema 自动生成 | ⭐⭐⭐ ② 属性配置面板不用手写 |
| **可复用单元** | [Appsmith Packages / Modules](https://docs.appsmith.com/packages/overview) | 把"查询 + JS + 组件"整体封装成可跨应用复用的包 | ⭐⭐ 对应 MODU 的"应用下可复用组件" |
| **LLM 原生 DSL** | [OpenUI Lang](https://www.openui.com/docs/openui-lang/specification-v01) | 专为 **LLM 流式生成**设计的紧凑语法（不是给人写的） | ⭐⭐ 生成层语法选型的另一条路 |
| **编辑器框架** | craft.js / [react-grid-layout](https://github.com/react-grid-layout/react-grid-layout) / dnd-kit | React 侧的节点树 + 拖拽 + 吸附/网格实现 | ⭐⭐ ③ 的工程实现，别自己写 DnD |
| **渲染协议参考** | 百度 amis（JSON 配置生成后台页面） | 纯 JSON schema 驱动渲染，**天然对 LLM 友好** | ⭐⭐ ④ 生成目标的形态参考 |
| **发布嵌入** | Retool Embed / Budibase public apps | 签名 token + 身份上下文下发 + 版本钉住 | ⭐⭐ ⑤ 的补强（见 retool-research.md） |

---

## 三、逐层对表

### ① 数据源层：抄「插件化 + 凭据集中」

- **ToolJet / NocoBase**：数据源是插件（`datasource plugin`），**凭据集中在平台侧**，应用只引用资源 id。
- **抄**：`DataSourceDescriptor + authRef`（modu 架构文档里已有雏形）＋ 能力声明（`capabilities: introspect|list|watch|rpc`）。
- **别抄**：把"每种数据源的查询语法"暴露给页面作者 —— 那是泄漏抽象（modu 的 Playground 已证明：一旦暴露就到处漏）。
- **modu 落点**：`DataSourceRegistry` + 每个源一个 `SchemaIntrospector`；**元数据 overlay**（人工/agent 补 PK/enum/label）比多写 adapter 更重要。

### ② 组件层：抄「物料 = 对既有组件的描述」+「catalog + registry」

- **LowCodeEngine 原文**：「这里仅是增加描述，而非重写一套，这样我们能最大程度复用 ProCode 体系已沉淀的组件」。
  物料协议（`metaSpec`）+ 设置器（setter 就是 `{value, onChange}` 的 React 组件）是配套的双件套。
- **json-render**：`defineCatalog(schema, { components: { Card: { props: z.object({...}), description } }, actions })`
  —— **用 zod 描述 props**，并**由 catalog 自动生成给 LLM 的 system prompt**（`catalog.prompt()`）。
- **Budibase**：`component.json` 声明 settings → 属性面板自动生成。
- **抄**：组件契约 = `{ 名称, props schema, events, slots, 数据绑定能力, 描述 }`；**契约与实现分离**（同契约可有不同渲染器）。
- **别抄**：为低码单独造一套组件库。**必须能直接描述你已有的 React/Vue 组件**，否则生态永远是零。
- **modu 落点**：把"组织结构树"这类业务组件提升为**注册进 catalog 的物料**，而不是写死在 `pages/` 里。

### ③ 编排层：抄「扁平 spec + 引用」而不是「深层嵌套树」

json-render 的 spec 形态很值得直接采用（注意是**扁平 map + id 引用**，不是嵌套 children）：

```jsonc
{
  "root": "org-tree",
  "elements": {
    "org-tree": { "type": "OrgTree", "props": { "dataSource": "pg", "resource": "ia_csc.region_org" },
                  "children": ["detail-panel"], "watch": { "/selection/orgId": { "action": "loadMembers", "params": { "orgId": { "$state": "/selection/orgId" } } } } },
    "detail-panel": { "type": "Descriptions", "props": { "record": { "$state": "/selection/record" } }, "children": [] }
  }
}
```

扁平化的三个好处：**增量 patch 友好**（流式生成/局部修改）、**diff 稳定**（可进 git 评审）、**引用不受嵌套深度限制**（跨组件联动）。

**组件间交互的三件套**（这正是你说的"钩子"）：

| 机制 | json-render 的写法 | 用途 |
| --- | --- | --- |
| 读状态 | `{ "$state": "/selection/orgId" }` | 组件间共享数据 |
| 条件/模板/计算 | `{ "$cond": ..., "$then", "$else" }` / `{ "$template": "…${/user/name}" }` / `{ "$computed": "fn", "args": {...} }` | 属性派生 |
| 动作 | 组件 `emit("press")` → `action: "loadMembers"`；内置 `setState` | 组件向外发事件 |
| 联动 | `watch: { "/path": { action, params } }` | A 变了自动触发 B（**声明式，不需要写胶水代码**） |
| 可见性 | `visible: [{ "$state": "/x" }, { "$state": "/y", "not": true }]` | 条件渲染 |

- **抄**：**声明式状态 + action + watch**，并且 **`setState` 内置**。这比 `{{ }}` 表达式更可治理（可静态分析、可校验、可 diff）。
- **别抄**：把任意 JS 表达式当绑定语言（Retool `{{ }}` 的代价是必须构建依赖图与沙箱；FreeMarker 式模板的调试体验极差）。
- **modu 落点**：编排层就是新的 `PageSpec v2`：`{ root, elements, state, actions }`；`PageSpec v1`（列表/详情/表单）退化为**内置物料**的预设组合。

### ④ 生成层：抄「schema→prompt + 流式 patch + 本地校验」

- **json-render**：`catalog.prompt()` 自动产出系统提示；`SpecStream` 把模型输出当 **JSON patch 流**逐块合并 → 边生成边渲染；
  AI 只能引用 catalog 里的组件与 action（"guardrailed / predictable"）。
- **OpenUI Lang**：走另一条路 —— 为 LLM 设计紧凑语法（人类可读性次要）。代价是自研语法 + 生态（Retool 从 YAML 迁到自研 `.rsx` 的教训）。
- **Retool 的教训**（见 [retool-research.md](retool-research.md)）：**校验要在本地、零成本、可进 CI**；`check → preview → publish` 三段。
- **抄**：生成目标是**受约束的 spec**，不是代码；生成必须有 **schema 校验 + 预览 + diff + 回滚**；catalog 即 prompt 来源。
- **别抄**：让模型自由生成 React 代码并直接上线（立刻失掉低码平台的治理优势，也失去"组件契约"的意义）。
- **modu 落点**（回答你"Trae + MCP 没想好"）：**MCP 只是传输层，不是设计决策**。真正要定的是三件事：
  ① 生成物是 spec（建议）还是代码；② catalog 如何暴露给模型（`catalog.prompt()` 或 MCP resource/tool）；
  ③ 反馈回路（本地 `modu check` → 预览 → diff → 应用）。定了这三件，用 Trae / Cursor / 自研都能接。

### ⑤ 发布层：抄「身份 + 版本」，这是 modu 已有优势的补强

- **Retool Embed**：签名 token、宿主用户身份与权限上下文随嵌入下发、版本钉住。
- **modu 已有**：`?embed=1` 裸布局 + postMessage 协议（ready/route-change/height/navigate/readonly）+ 微前端适配说明（[embedding.md](embedding.md)）。
- **缺**：① 身份/令牌传递（宿主登录态 → 子应用权限上下文）；② `preview / published` 两态 + 不可变版本 + 回滚。

---

## 四、跨项目共识（反复出现 ⇒ 大概率是对的）

1. **物料只是"对既有组件的描述"**，不是重写一套组件库（LowCodeEngine、Budibase、json-render 全这么做）。
2. **契约与实现分离**：catalog/协议是数据，registry/渲染器是代码；同一份契约可多端渲染（json-render 支持 React/Vue/Svelte/Solid/RN…）。
3. **分层：协议 → 引擎 → 生态 → 平台**，平台定制一律走插件（LowCodeEngine 明确表述）。
4. **编排产物是数据（spec/DSL），不是代码**；出码（codegen）是**逃生舱**，不是主产物。
5. **扁平 spec + id 引用**（便于 patch / diff / 流式生成）；嵌套树只适合静态页面。
6. **声明式状态与联动**（`$state` / action / watch）优于任意 JS 表达式。
7. **属性面板由 schema 自动生成**（Budibase `component.json`、LowCodeEngine setter 生态）。
8. **AI 生成要"受约束"**：catalog 即白名单，输出必须过 schema 校验（json-render 的核心卖点）。

---

## 五、三个高危误区

1. **把"自由拖拽 + 绝对定位"当核心能力**。
   tmagic 的解法是把**布局信息独立成 positions**（并与逻辑分离）以支持多端；modu 若把 x/y 写进 spec 主结构，
   会立刻遇到"响应式 / 多端 / 主题"三重地狱。**建议**：主路径用 **grid + slot + 容器嵌套**（可校验、可 diff、对 AI 友好），
   绝对定位自由画布作为**可选模式**（且 positions 单独存放）。
2. **组件契约不做 schema 校验**。
   没有 props schema 的组件系统会迅速退化成"每个需求写一个私有组件"，复用率趋零，AI 也无法安全生成。
3. **AI 直接生成代码而不是 spec**。
   会同时失去：契约约束、schema 校验、diff 评审、版本回滚、（以及 modu 的只读/权限治理）。

---

## 六、给 modu 的具体建议

### 1. 组件契约（最小可用版本，借鉴 LowCodeEngine 物料协议 + json-render catalog）

```ts
export interface ComponentContract {
  name: string;                       // "OrgTree"
  title: string;
  category: "data" | "layout" | "form" | "chart" | "action" | "custom";
  /** props 用 zod 描述：既是运行时校验，也是给 AI 的 schema，也是属性面板的来源 */
  props: ZodTypeAny;
  /** 组件向外抛出的事件（"钩子"） */
  events?: Array<{ name: string; payload?: ZodTypeAny; description: string }>;
  /** 具名插槽 → 支持嵌套组合 */
  slots?: Array<{ name: string; description: string }>;
  /** 数据绑定能力：能不能绑数据源/字段 */
  binding?: { source: boolean; fields: boolean };
  description: string;                // 进 prompt
  version: string;                    // 契约版本，保证兼容
}
```

配套：`ComponentRegistry`（name → 渲染实现）、`catalog.prompt()`（导出给模型）、`modu check`（校验 spec 是否只用契约内组件/属性）。

### 2. 编排 spec（PageSpec v2）

```jsonc
{
  "version": 2, "app": "org",
  "state": { "/selection/orgId": null },
  "actions": { "loadMembers": { "kind": "resource.list", "dataSource": "pg", "resource": "ia_csc.region_user",
                                "filter": { "org_id": { "$state": "/selection/orgId" } }, "into": "/members" } },
  "root": "root",
  "elements": {
    "root":        { "type": "Row",       "props": {}, "children": ["left", "right"] },
    "left":        { "type": "OrgTree",   "props": { "dataSource": "pg", "resource": "ia_csc.region_org" },
                     "events": { "select": [{ "action": "setState", "params": { "statePath": "/selection/orgId" } }] } },
    "right":       { "type": "Tabs",      "props": {}, "children": ["detail", "members"] },
    "detail":      { "type": "Descriptions", "props": { "record": { "$state": "/selection/record" } } },
    "members":     { "type": "DataTable", "props": { "rows": { "$state": "/members" } },
                     "watch": { "/selection/orgId": { "action": "loadMembers" } } }
  }
}
```

- 这份 spec **同时**是：渲染输入、AI 生成目标、git 评审对象、版本发布单元。
- `growApp()`（已有）负责把"数据源结构"变成这份 spec 的**初始种子**；人/agent 在其上**修剪**（对应 architecture.md 的 `grown/overrides/effective` 三层）。

### 3. 落地顺序（叠加到现有 P0–P5）

```
P0   契约（不变）
P1   多数据源（不变）
P1.5 组件契约 + Registry + 属性面板自动生成      ← 新增：② 的地基
P2   编排 spec v2（扁平 + $state/action/watch）+ 网格布局  ← 新增：③
P2.5 发布：preview/published + 版本 + 宿主身份传递        ← 补 ⑤
P3   feature 插件化（业务组件即物料）             ← 与 ② 合并考虑
P4   生成层：catalog.prompt + 本地 check + 预览 + diff + MCP  ← ④（MCP 只做传输）
```

### 4. 可以直接用/借鉴的开源件（省掉半年）

| 用途 | 建议 |
| --- | --- |
| 组件契约 + spec + 状态/动作/联动 + 流式生成 | **直接评估 `json-render`**（Apache-2.0、TS、有 Vue/React 渲染器、有 MCP 包、有 devtools） |
| 协议设计的"抄作业本" | LowCodeEngine 的《物料协议规范》《搭建协议规范》 |
| 自由布局 / 多端 | tmagic-editor 的布局原理（positions 与逻辑分离） |
| 编辑器交互 | craft.js（React 节点树编辑器框架）+ react-grid-layout / dnd-kit，别自己写拖拽 |
| 属性面板 | LowCodeEngine setter 生态 / Budibase `component.json` 思路 |
| 数据源插件 | ToolJet / NocoBase 的插件目录结构 |

**一句话**：②③④ 不要再从零设计 —— 用 `json-render` 的 catalog/registry/spec 范式做骨架，
用 LowCodeEngine 的分层与物料协议做架构纪律，用 tmagic 的布局分离做多端预案；
modu 的差异化仍然在 ①⑤ 与 `grow/overrides/effective` 三层（**"种子可生长 + 可修剪 + 可嵌入"**）。

---

## 七、参考

- [json-render（Vercel Labs，生成式 UI 框架）](https://github.com/vercel-labs/json-render)
- [阿里 LowCodeEngine 架构综述](https://lowcode-engine.cn/site/docs/guide/design/summary)
- [腾讯 tmagic-editor 布局原理](https://tencent.github.io/tmagic-editor/docs/guide/advanced/layout.html)
- [NocoBase 区块](https://docs.nocobase.com/v1/zh-CN/handbook/ui/blocks)
- [Budibase Component schema](https://docs.budibase.com/docs/component-schema)
- [Appsmith Packages](https://docs.appsmith.com/packages/overview)
- [OpenUI Lang 规范](https://www.openui.com/docs/openui-lang/specification-v01)
- [Retool 调研（本仓库）](retool-research.md)

---

## 八、与 refine 的关系：不是冲突，是分工

（问题：上面这份对标清单和 modu 现在用的 `@refinedev/core` 是否冲突？）

### 结论

**不冲突。** 两者在不同层：

```
编排 / 生成层     spec + 物料注册表（json-render catalog/spec、LowCodeEngine 协议栈）
      ↓ 需要"取数"——而且是普通函数调用，不是 hook
数据访问与治理层   refine DataProvider / 权限 / 缓存 / live / i18n / 审计
      ↓
数据源适配层       supabase-postgrest（+ 计划中的 rest / graphql / ws）
```

refine 恰好把**低码平台最难自研的那部分**做成了框架无关的契约：

| refine 提供的接缝 | 为什么正好够用 |
| --- | --- |
| `DataProvider` 是**纯函数契约**（`getList(params) → Promise<{data,total}>`） | spec 运行时（非 React 组件环境）可以直接调用，不需要 hooks |
| `keys` / `KeyBuilder`（queryKey 生成器）+ react-query `QueryClient` | spec 取数与组件内取数可共用同一套缓存 key，不会分裂 |
| `accessControlProvider` / `useCan` | 可在 spec 渲染前做**节点级**权限过滤（比现在页面级更细） |
| `liveProvider` | 订阅结果写进 spec 的 `$state`，组件自动更新 |
| `resources[].meta.dataProviderName` | 直接映射到 spec 里的 `dataSource` 字段（多数据源路由） |
| `i18nProvider` / `notificationProvider` / `auditLogProvider` / `MutationMode: "undoable"` | 编排层原样复用 |

### 真正的 4 个摩擦点（都需要处置，但都不是"二选一"）

**摩擦 1 · `resource` 语义过载（最需要重构的一处）**

现状：modu 把 refine 的 `resource` 同时当成 ①数据单位 ②页面单位 ③菜单单位 ④权限客体。
引入编排层后，**页面 ≠ resource**（一个页面可以组合多个 resource 的多个组件），于是：

- ✅ 处置：拆角色 —— `resource` 只保留「**数据单位 + 权限客体名**」；
  「页面 + 菜单」归 **page spec**。
- ⚠️ 约束：`resource` 作为 casbin 客体名必须**保持稳定**（现状 `can('ia_csc.region_org','read')`），不能为了页面改名。

**摩擦 2 · 两套取数机制（hooks vs spec 的 state/action）**

- 冲突点：组件内 `useList` + spec 里 `action: resource.list` 会形成两条数据路径
  —— 缓存 key 不统一、失效不可控；更根本的是 **React hooks 规则不允许"运行时决定调哪个 hook"**，
  所以 spec 驱动的组件无法靠 hooks 取数。
- ✅ 处置：**只走一条** —— spec 运行时直调 `dataProvider`（它是普通函数），结果写进 `$state`，组件只吃 props。
- ❌ 反模式：把数据依赖藏进组件契约（`dataRequirements` 之类）。那样 AI 推不出数据流，缓存也会分裂。

**摩擦 3 · 路由所有权**

- refine 的 routerProvider + `resources[].list/show/create/edit` 路径约定 vs 编排层的页面路由。
- ✅ 处置：**页面路由归 spec**；`#/{resource}` 保留为"自动页面"分支（因为 `growApp` 产出的就是内置物料的预设组合）。
  refine 的 `resources` 仍然注册，但只服务 hooks / 权限 / 审计，不再等同于菜单项。

**摩擦 4 · 表单模型**

- refine `useForm` 自带 create/edit 语义、redirect、脏值警告、undoable。
- ✅ 处置：**表单单列一层** —— 定义 refine-backed 物料白名单（`ResourceList` / `ResourceShow` / `ResourceForm`），
  它们**内部允许用 refine hooks**（那是实现细节），spec 只声明 `{ resource, mode }`。
  即：通用页（现在的 `Generic*`）从"页面"降级为"**内置物料**"。

### 一个必须选边的理念冲突

- refine 的页面哲学：**hooks + 路由 + 你写的 React 组件**（ProCode 化的低码）。
- 编排层的页面哲学：**数据描述 UI**（spec + 解释器）。

**在"页面"这一层，两者互斥，只能有一个真源。** modu 已经选边（`PageSpec` + 生成器），
需要做的只是把 `resources → 页面` 这条约定让位给 `spec → 页面`。

> 换句话说：**refine 留下的都是硬的（数据契约、缓存、权限、live、i18n、审计），
> 让位的是软的那一层薄约定（页面与菜单由 resources 直接生成）**。

### 影响清单（可执行）

| 现有 | 冲突/重叠 | 处置 |
| --- | --- | --- |
| `resources` = 菜单 + 路由 + 权限客体 | 与 spec 页面路由重叠 | 拆：菜单/路由归 spec；resource 保留数据与权限客体名 |
| `GenericList/Show/Form` | 与编排层的"页面"重叠 | 降级为**内置物料**，由 spec 组合调用 |
| `useList` 等 hooks 驱动页面 | 与 spec 的 state/action 取数重叠 | spec 运行时直调 `dataProvider` + 共用 QueryClient；组件内 hooks 仅限白名单物料 |
| `resourceStore`（低码页面配置） | 与 specStore 重叠 | 保留为"自动页面的预设"；spec 是超集，`growApp` 已产出 spec |
| 自研 hash router + refine routerProvider | 与新页面路由 | 不变（接口足够），仅把路由表来源改为 spec |
| casbin 客体名 = resource | 无冲突，但需稳定 | 保持 |
| `Scope/embed/HostBridge` | 无冲突 | 不变 |

### 关于 Vue

`json-render` 有 Vue 渲染器，但这**不是**把 modu 改成双框架的理由：
modu 是 React，宿主是 Vue 的问题已经用 iframe / 微前端解决了（见 [embedding.md](embedding.md)）。
双渲染器是另一个量级的产品决策，与当前 ②③④ 的目标无关。

### 一句话

**不是冲突，是分工。** 唯一要重构的是两者**混用的那一层**：
把 refine `resource` 的四重身份拆成「resource（数据 + 权限）」与「page spec（页面 + 菜单）」。
拆完既不冲突也不重复 —— refine 提供地基，对标清单提供上层建筑。
