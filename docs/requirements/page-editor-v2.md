# 页面编排 v2：组件积木化（数据源组件 + 分区布局 + 组件通信）

> 状态：✅ v2 已实施（B1–B7）；✅ v2.1 积木体验已实施（C1–C6，见 §12）；✅ v2.3 受控写通道已实施（§14.4）——**但编排 UI（studio）已随 headless 收敛删除（2026-11-01）**，本文件描述的是 spec/契约与运行时能力，现行入口是 MCP + 项目 `.modu/specs/*.json`（见 [headless-studio.md](headless-studio.md)）；原 `verify:editor` 门禁已退役（见 `platform/retired-gates.json`）。
> 前身：[page-editor.md](../archive/requirements/page-editor.md)（v1：结构树 + 属性面板，📦 已归档）
> 关系：**v1 解决"不用写 JSON"，v2 解决"像搭积木一样拼页面"**。v1 的结构树仍是底座，改的是组件模型。

---

## 0. 一句话

**组件 = 自带数据源 + 能对外广播 + 能监听别人**。页面 = 分区布局里摆这些组件。

---

## 1. 现状盘点：v1 之后仍缺什么

| 你的要求 | 现状 | 差距 |
|---|---|---|
| ① 知道 refine 能提供什么 | refine core 已装（v5.0.12），有 20+ hooks；**但物料层一个都没用** | 缺"refine 能力目录"（给人看的、可选项的） |
| ② 组件能定义数据源和数据表 | 物料全为展示型（Text/Card/DataTable），**数据靠外部 action 喂** | 缺"数据源组件"这一大类 |
| ③ layout 可配置 | `Row/Col/Stack/Card/Tabs` 已有，但只能在树里一个个加 | 缺"分区"概念（可视化划块再填） |
| ④ 分区里加组件 | 只能在树上往节点里插 | 缺"往分区拖/选组件"的入口 |
| ⑤ 组件间通信 | 有 `watch`（状态变化触发）+ `events`，但**要手写路径** | 缺"选 A 的值 → 喂给 B"的可视化连线 |
| ⑥ 任意拼、所见即所得 | 结构树 + 属性面板（填空式） | 缺画布式拼装 |

**根因**：v1 的组件模型是「**纯展示 + 外部喂数**」。
你必须先想清楚"数据从哪来、写到哪个路径、谁监听"，再去填表单 —— 这正是"还是不好用"的原因。

**v2 要扭转的**：组件自己声明「我读哪个数据源的哪张表」，选中行的值**自动**成为可被别的组件订阅的信号。

---

## 2. refine core 能力目录（要求 ①）

已装 `@refinedev/core@5.0.12`。**以下是本项目可直接用到的能力**（不是 refinedev 全量，只列与本平台相关的）：

### 2.1 数据 hooks（组件的数据面）

| hook | 用途 | 本平台落位 |
|---|---|---|
| `useList` | 列表查询（分页/筛选/排序） | 表格类组件 |
| `useTable` | 带分页器/筛选器状态的列表 | 需要内置分页 UI 的组件 |
| `useOne` | 按 id 取单条 | 详情/表单回显 |
| `useMany` | 按 id 批量取 | 关联字段回显（如把 user_id 渲染成姓名） |
| `useInfiniteList` | 无限滚动 | 长列表 |
| `useSelect` | 下拉选项（自动搜索/分页） | **下拉选择组件** |
| `useCreate` / `useUpdate` / `useDelete` | 写操作 | 表单组件（v2.3 起经受控写通道提交，见 §14.4；接入数据源仍只读） |
| `useForm` | 表单状态 + 提交 | 表单组件（同上） |
| `useCustom` | 自定义请求 | 非标准接口 |

### 2.2 支撑能力

| 能力 | hook | 用途 |
|---|---|---|
| 数据源切换 | `useDataProvider` | 多数据源路由 |
| API 地址 | `useApiUrl` | 诊断展示 |
| 资源元数据 | `useResource` / `useResourceParams` | 组件知道自己在操作哪张表 |
| 查询缓存键 | `keys()` | 与运行时共用 QueryClient（已用） |
| 通知 / 跳转 | `useNotification` / `useNavigation` | 动作层已用 |

### 2.3 明确不引入的

- **`@refinedev/antd`（UI 套件）**：会把整套 refine 页面范式（List/Show/Edit/Create）带进来，
  与本平台"页面即 spec"的模型冲突。只借 **hooks**，不借 UI。
- `useTable` 的分页器 UI：自己用 antd Table 拼，避免两套分页状态。

> **这条要求怎么落地**：把上表做成 `packages/core/src/spec/refineCatalog.ts` 的**能力清单**，
> 供编辑器「数据源组件」下拉与 `catalog.prompt()` 使用（给 AI 也一样要能查到）。

---

## 3. 组件模型 v2（要求 ②⑥）

### 3.1 三类组件（按"有没有数据"分）

| 类 | 例子 | 数据从哪来 |
|---|---|---|
| **布局组件** | Row / Col / Stack / Card / Tabs / **Section（新）** | 无数据 |
| **数据组件** | **DataList / DataTable / DataSelect / DataStat / DataDetail** | **自己声明 `resource`**（数据源 + 表），内部用 refine hooks 取数 |
| **动作组件** | Button / Buttons / Callout | 无数据，触发事件 |

### 3.2 数据组件的统一契约

所有数据组件共享同一组 **`data` 声明**（这是 v2 的核心创新）：

```jsonc
{
  "type": "DataList",
  "props": {
    "data": {
      "dataSource": "biz",              // 可选：多数据源；空=默认
      "resource": "ia_csc.region_org",  // 必填：哪张表/接口
      "select": "org_id,org_name",      // 可选：只取这些列
      "filter": { "status": "0" },      // 可选：固定条件（值可写 $state 表达式）
      "sort": [{ "field": "order_num", "order": "asc" }],
      "pageSize": 20
    },
    "title": "组织列表",
    "rowKey": "org_id"
  }
}
```

**关键**：`data` 由组件**自己**消费（内部调 `useList`），不再需要外部 action 先写进 state。
这消除了「先配动作、再绑路径」的两步思考。

### 3.3 两种数据模式并存（不破坏 v1）

| 模式 | 写法 | 何时用 |
|---|---|---|
| **自取数（新，默认）** | 组件 props 里有 `data` | 绝大多数场景 |
| **受控（v1 保留）** | props 里写 `{ $state: "/rows" }`，由 action 喂 | 跨组件共享同一份数据、或需要复杂变换时 |

运行时按「props.data 存在 → 自取数；否则按 `$state` 求值」分派，**同一套渲染器**。

---

## 4. 分区布局（要求 ③④）

### 4.1 新增 `Section` 物料

```jsonc
{ "type": "Section", "props": { "title": "筛选区", "span": 24, "height": 120 } }
```

- 页面根默认是**纵向 Section 栈**（不是裸 Stack），每个 Section 是一个可视区块。
- Section 内可放任意组件；Section 之间可调顺序、宽度（span）、折叠。
- 编辑器里 Section 显示为**带边框的块**，点块内空白处 → 弹出"加什么组件"。

### 4.2 布局配置入口

编辑器的结构树升级为「**区块树**」：

```
页面
├─ ① 筛选区（Section, span=24）
│   └─ 组织选择器（DataSelect）
├─ ② 主内容区（Section, span=24）
│   ├─ 组织列表（DataTable）
│   └─ 成员列表（DataList）
└─ ③ 右侧信息（Section, span=8）
```

每个 Section 行内可：改名、调 span、上移/下移、删除、**往里面加组件**。

### 4.3 所见即所得（要求 ⑥）

**分两步走，先做能验证的**：

| 阶段 | 做法 | 为什么 |
|---|---|---|
| **v2.0（本轮）** | 结构树 + **预览区可点击选中**（点预览里的元素 ↔ 结构树高亮联动） | 成本低，解决"改了不知道改的是哪块" |
| v2.1（后续） | 真正的拖拽画布（拖组件到分区、拖动排序） | 需要拖拽库与坐标换算，风险高，单独评估 |

> 明确不做：一步做到"自由拖拽 + 绝对定位"。那是设计工具（Figma）的模型，
> 与"页面是 spec、可 diff、可响应式"冲突。**分区式布局**已经能覆盖 90% 的管理页。

---

## 5. 组件通信（要求 ⑤，核心）

### 5.1 目标体验

```
[组织选择器]  ──选中 org_id──▶  [成员列表]
   (DataSelect)                    (DataList, filter: { org_id: $signal.orgId })
```

用户看到的是**一条连线**，不是"写 /selectedOrg 再监听"。底层仍落到 `$state`，但**不让用户碰**。

### 5.2 机制：signal（命名信号）

在 `PageSpecV2` 上增加一级（**向后兼容，可选**）：

```jsonc
{
  "signals": {
    "orgId": { "from": "org-selector:value", "initial": null }
  }
}
```

- **发信号**：数据组件的选中/改变**自动**写入信号（不需要配动作）：
  `DataSelect` 选中 → 写 `signal.orgId`；`DataTable` 点行 → 写 `signal.<组件id>.row`。
- **收信号**：任何 `filter` / `data.id` / props 里可写 `{ "$signal": "orgId" }`。

### 5.3 为什么要包一层 signal（而不是直接用 `$state`）

| | 直接 `$state`（v1） | `signal`（v2） |
|---|---|---|
| 用户心智 | "先配动作写到 /selectedOrg，再让 B 监听 /selectedOrg" | "A 选中了什么，就叫 orgId，B 用 orgId" |
| 编辑器 | 要填两个地方（A 的 action + B 的 filter） | **一次连线**，两端自动填 |
| 改名 | 改路径要改多处 | 信号改名，引用一起改 |

> `signal` 是 `state` 的**语义化别名**：运行时把它编译成 `state` 路径（`/__signals/orgId`），
> 因此**不改运行时数据模型**，只加一层编译期糖。这样 v1 的页面不受影响，diff 也干净。

### 5.4 编辑器的交互

1. 选中 `DataSelect` → 属性面板出现「**对外广播**」区：勾选要广播的字段（`value` / `row`），起个信号名（默认 `<组件id>.value`）。
2. 选中 `DataList` → `filter` 的值输入框旁有「**从信号取值**」按钮 → 列出当前可用信号 → 选一个。
3. 顶部有「**连线视图**」：一张小图显示 A → B（只读，帮助理解），可点线删除。

---

## 6. 组件清单（v2 新增）

| 物料 | 类 | 关键 props | 内部 hook |
|---|---|---|---|
| `Section` | 布局 | title / span / collapsible | — |
| `DataSelect` | 数据 | data / labelField / valueField / placeholder / **broadcast** | `useSelect` |
| `DataList` | 数据 | data / columns / rowKey / onRowClick | `useList` |
| `DataTable`（改） | 数据 | 在 v1 基础上加 `data` 自取数 | `useList` |
| `DataDetail` | 数据 | data / id（可 `$signal`）/ fields | `useOne` |
| `DataStat` | 数据 | data / aggregate（count/sum/avg）/ field | `useList`（`count=exact`） |
| `DataForm` | 数据 | data / fields —— 采集值并抛 `submit`；**写动作 v2.3 已开**（受控写通道，见 §14.4） | `useForm` |

**约束**：数据组件的 `resource` 必须来自**已 introspect 的目录**（下拉选），
不允许手打表名 —— 与 `iam.md` 铁律 4「禁止猜测或硬编码表结构」一致。

---

## 7. 与既有铁律的冲突检查

| 铁律 | 本方案是否触碰 | 说明 |
|---|---|---|
| 铁律 1（配置只存自有库） | ✅ 不触碰 | spec 仍存 `pages` 键 |
| 铁律 2（接入源只读） | ✅ 守住 | 数据组件只发 GET；写只走 v2.3 **受控写通道**（§14.4）：运行时第 0 层门禁只放行 `mock`/`pglite`，接入数据源（postgrest/rest）在发请求前拒绝 |
| 铁律 4（可校验可 diff） | ⚠️ 需护住 | 加 `signal` 后仍须是纯 JSON、可 `validateSpec`；**校验器要检查信号引用是否存在** |
| 铁律 5（业务与内核分离） | ⚠️ 需护住 | 新组件是**物料**（feature 层注册），不进内核 |
| 铁律 9（数据源可扩展） | ✅ 增强 | `data.dataSource` 走既有 `dataSource` 路由，新 kind 自动可用 |

**新增一条校验**：`describeAction` 之外，加 `validateSignals(spec)`——
引用了不存在信号的 `$signal` 必须报错（与"悬空 children 引用"同级）。

---

## 8. 验收标准

| # | 断言 | 归属 |
|---|---|---|
| 1 | refine 能力清单可枚举（≥10 个 hook，含用途），且被编辑器下拉消费 | `verify:editor`（Node） |
| 2 | 数据组件声明 `data` 后**不需要任何 action** 就能出数据 | 浏览器 |
| 3 | `DataSelect` 选中后，`DataList` 的 filter 自动带上该值（信号生效） | 浏览器 |
| 4 | 信号改名后，引用它的 filter 一起改（不出现悬空 `$signal`） | `verify:editor`（Node） |
| 5 | 引用不存在的信号 → `validateSpec` 报错 | `verify:editor` |
| 6 | `Section` 可调 span/顺序，子组件跟着走 | 浏览器 |
| 7 | 预览区点元素 ↔ 结构树高亮联动 | 浏览器 |
| 8 | 自取数组件与受控组件（`$state`）能同页共存，互不影响 | 浏览器 |
| 9 | 数据组件仍然**零写请求**（只发 GET） | `verify:provider` 扩展 |

---

## 9. 实施顺序

| 阶段 | 内容 | 依赖 |
|---|---|---|
| **B1** | `refineCatalog.ts`（能力清单）+ 契约断言 | 无 |
| **B2** | `validateSignals()` + 信号编译器（signal → state 路径） | B1 |
| **B3** | `DataSelect` / `DataList` / `DataStat` 三个自取数组件（物料 + 契约） | B2 |
| **B4** | `Section` 物料 + 编辑器的"区块树"改造 | B3 |
| **B5** | 属性面板的「对外广播」/「从信号取值」交互 | B4 |
| **B6** | 预览区点击选中 ↔ 结构树联动 | B5 |
| **B7** | 模板升级（用新区块模型重写"列表页"模板，作为范例） | B6 |

每阶段跑 `verify:editor` + `verify:layout`；B3 起加浏览器断言。

---

## 10. 明确不做（本轮）

- **真拖拽画布**：v2.1 单独评估（见 §4.3）。
- **组件市场 / 第三方组件**：物料仍由代码注册，不做运行期加载。
- **写通道**：v2.3 已开（见 §14.4），白名单 kind = `mock` / `pglite` / `proxy`；接入数据源仍只读。
- **自由绝对定位**：与响应式与 diff 冲突。

---

## 11. 一句话结论

> v1 让**不用写 JSON**；v2 要让**不用想数据流** ——
> 组件自己说"我读哪张表"，选中了什么自动变成信号，别的组件按名字拿去用。
> 用户看到的是"积木 + 连线"，spec 仍是底下那份可校验、可 diff 的 JSON。

---

## 12. v2.1：积木体验补全（已实施）

v2 解决了数据流心智，但编排动作仍偏"表单编辑器"。v2.1 补齐"货架 + 区块 + 直接动手"三件事：

| # | 能力 | 说明 |
|---|---|---|
| **C1** | **物料库面板（Palette）** | 编辑器左栏的"组件货架"：按布局/数据/动作分组、可搜索、带一句话说明；点击插入，**可拖拽**到预览分区。数据源就是物料契约 + `refineCatalog`（与 `modu:catalog` 同一份，不漂移） |
| **C2** | **新建页默认区块栈** | 新增「分区页面（推荐）」模板：①筛选区 ②主内容区（左列表/右信息）③信息区；Palette 加组件时若目标含分区，出现「插入到分区」引导下拉 |
| **C3** | **内联编辑** | 预览区选中元素后出现浮动工具条：Section 标题/描述直接改、span 用**右缘拖拽**调宽（也可用滑杆）、DataTable/DataList 在预览上**勾选列显隐**（列清单来自资源目录）。复杂配置仍走属性面板 |
| **C4** | **拖拽编排（HTML5 原生，不引库）** | Palette 物料可拖入预览；已渲染元素可拖动重排。落点三态：上缘=插到前面、下缘=插到后面、中部（容器）=放入其中；插入指示线实时可见。落点解析是 `tree.ts` 纯函数（`resolveDrop` / `insertElement` / `moveElementTo`），Node 断言覆盖（含"不能拖进自己的后代"防环） |
| **C5** | **信号连线图** | 信号面板升级：SVG 画出「广播源 → 消费者」的弧线；点节点跳到对应元素，点连线可删除信号。数据来自 `signals.ts` 新增纯函数 `signalWiring()` |
| **C6** | **数据源/资源下拉** | 属性面板里 `data.dataSource` 变成数据源注册表下拉（label · id · kind），`data.resource` 变成资源目录下拉（introspection 的 `schema.table` + REST 声明资源 + demo 内置表）——消灭手填 id，落实"resource 必须来自目录" |

### 12.1 实现落位

> 编辑器已按"一页一目录"重组为 `modu-studio/src/pages/editor/`（inspector=属性面板 / shelf=左栏货架与信号 / preview=预览画布 / model=纯函数）。

| 件 | 位置 | 纯函数可断言 |
|---|---|---|
| Palette | `modu-studio/src/pages/editor/shelf/Palette.tsx` | —（UI） |
| 落点解析 | `editor/model/treeDrop.ts`：`resolveDrop` / `insertElement` / `moveElementTo` | ✅ `verify:editor` |
| 拖拽命中 | `editor/model/treeDrop.ts`：`positionFromPoint`（上/中/下三态） | ✅ `verify:editor` |
| 内联工具条 | `editor/preview/InlineToolbar.tsx` | —（UI） |
| 连线数据 | `packages/core/src/spec/signals.ts`：`signalWiring()` | ✅ `verify:editor` |
| 连线视图 | `editor/shelf/SignalGraph.tsx` | —（UI） |
| 下拉选项 | `editor/inspector/SchemaForm.tsx`（`dataSourceOptions` / `resourceOptions` props）+ `Inspector.tsx` 组装 | —（UI） |
| Section span 生效 | `packages/core/src/spec/materials/layout.tsx`：宽度 = `span/24`（span=24 时占满，视觉不变） | — |
| 元素可拖动 | `packages/core/src/spec/renderer.tsx`：`onDragElement` 可选回调（仅编辑态传入才启用） | — |

### 12.2 验收标准（并入 `verify:editor`）

| # | 断言 |
|---|---|
| C-1 | `resolveDrop`：容器中部 = 放入首个插槽末尾；上缘/下缘 = 同插槽前/后插入 |
| C-2 | `resolveDrop`：非容器 + "放入" 降级为"插到后面"；对 root 的 before/after 拒绝 |
| C-3 | `insertElement` 按索引插入不破坏兄弟顺序；`moveElementTo` 拒绝移入自身后代（防环） |
| C-4 | `positionFromPoint`：上 25% → before、下 25% → after、中部 → into |
| C-5 | `signalWiring`：广播源与 `$signal` 消费者配对准确；`props.broadcast` 未显式声明信号时仍识别为源 |
| C-6 | 新模板「分区页面」通过 `validateSpec`（模板循环自动覆盖） |

### 12.3 仍然不做

- **~~`DataForm` 写通道~~**：v2.3 已实施（§14.4），不再属"不做"；接入数据源仍只读。
- **绝对定位自由画布**：维持 §10 结论 —— 分区式布局覆盖管理页 90% 场景。
- **运行期组件市场**：物料仍代码注册，发现性靠 Palette 解决。

---

## 13. v2.2：画布为中心（已实施）

> 定位修正：**画布（原"预览"）不再是三栏之一的镜子，而是设计器的核心工作面**。
> 参照流程设计器的交互范式：左侧货架 → 画布（拖拽摆放）→ 右键菜单（配置入口）→ 右侧属性面板（跟随选中）。

| # | 改动 | 说明 |
|---|---|---|
| **D1** | **布局重排** | 三栏从「结构树 6 · 属性 9 · 预览 9」改为「组件库 4 · **画布 14** · 属性 6」——画布占最大面积 |
| **D2** | **右键菜单** | 画布元素右键 → 上下文菜单：属性配置 / 数据与联动 / 添加子元素（容器）/ 复制 / 上移 / 下移 / 删除（root 仅前两项）。菜单项定位到对应配置（属性或"数据与联动"卡片滚动聚焦） |
| **D3** | **结构树降级为抽屉** | 顶栏「结构」按钮打开页面结构抽屉——画布点选已覆盖日常选中需求，树留给"看全局层级 / 深层元素"场景 |
| **D4** | **右栏属性面板跟随选中** | 未选中时给引导文案；右键菜单的「属性配置 / 数据与联动」会滚动并聚焦到对应卡片 |

### 13.1 实现落位

| 件 | 位置 |
|---|---|
| 右键事件（编辑态 chrome，workbench 不受影响） | `packages/core/src/spec/renderer.tsx`：`onContextMenuElement` 可选回调 |
| 右键菜单 | `editor/preview/PreviewPane.tsx` 内（画布自持，不新增文件——目录文件数已到上限） |
| 布局与抽屉 | `editor/index.tsx` + `EditorHeader.tsx`（「结构」按钮） |
| 属性聚焦 | `editor/inspector/Inspector.tsx`：`focusSection` prop → 卡片滚动定位 |

### 13.2 验收（并入 `verify:editor:browser`，断言随布局同步更新）

1. 编辑器左栏是组件库、中栏是画布（占最大列宽）、右栏是属性面板。
2. 画布元素右键出现菜单；「属性配置 / 数据与联动」选中并滚动到对应卡片。
3. 结构树经顶栏「结构」按钮打开抽屉可用；画布点击选中元素同样生效（浏览器断言改为走画布点选）。

> **完整使用案例**：用这套交互从零搭出内置预设 org-workbench 的逐步教程（含每一步是点选还是粘贴表达式、暴露的边界与改进清单）见 [../handbook-org-workbench-case.md](../handbook-org-workbench-case.md)。

---

## 14. v2.3：DSL 完备化 + 可视化补齐 + 受控写通道（已实施）

> 回答一个战略问题：**PageSpec v2 是否足以完整表达可交互业务界面？** 结论：读为主的管理页已完备
> （org-workbench 预设即证明）；本节补齐剩余能力，让 DSL 覆盖「录入 / 弹层 / 条件交互」，并让
> 可视化与 AI 两条生产通道都能快速迭代它。

### 14.1 V1：可视化缺口补齐（来自 org-workbench 案例 §8）

| # | 能力 | 落位 |
|---|---|---|
| V1.1 | **fx 表达式按钮**：任意属性字段可点选绑定 `$state`（路径自动补全）/ `$signal`；已绑定显示为可清除的标签 | `model/materialMeta.tsx`（共享微组件）+ `inspector/SchemaForm.tsx` |
| V1.2 | **显示条件卡**：`when` 支持「当状态路径非空时显示」点选 + 高级 JSON | `inspector/Inspector.tsx` |
| V1.3 | **取数动作排序字段**：resource.list 模板补 `sort` | `inspector/actionTemplates.ts` |
| V1.4 | **元素改名**：结构树重命名元素 id，父引用/信号来源自动同步（纯函数 `renameElementId`，root 不可改、重名拒绝） | `model/tree.ts` + `shelf/StructureTree.tsx` |
| V1.5 | **初始状态卡**：页面 `state` 声明进 Spec 抽屉（JSON 编辑 + 应用） | `SpecDrawer.tsx` |
| V1.6 | **动作值事件字段点选**：交互动作的「值」可从契约声明的事件载荷里选字段插入 `{"$event":"…"}` | `inspector/ActionModal.tsx`（载荷字段解析自契约 payload 文案） |

### 14.2 A1'：AI 修改此页入口

AI 对话通道本体已在 `#/ai` 落地（见 [ai-authoring.md](ai-authoring.md)）。v2.3 补最后一公里：
编辑器顶栏「AI 修改此页」→ 跳转 `#/ai?target=<pageId>` 并预选目标页，迭代修改既有 spec。

### 14.3 D1：DSL 运行时补全

| # | 能力 | 说明 |
|---|---|---|
| D1.1 | **DataTable rowClick 事件** | 契约声明 + 实现透传，「点行出详情」不再只能用 DataList |
| D1.2 | **动作条件分支 `if`**：`{ kind:"if", when: ValueExpr, then: [], else?: [] }` | 运行时按 `$state/$cond` 求值选择分支；校验器递归检查 |
| D1.3 | **Modal / Drawer 物料** | `open` 绑 `$state`，`close` 事件关闭（写回状态由动作完成）；弹层形态补齐 |

### 14.4 S1：受控写通道（铁律 2 v2.3 修订，先改文档再改代码）

- **DSL**：`resource.create`（values 单表达式求值为记录）、`resource.update`（id + values）、`resource.delete`（id）；
  `DataForm` 物料采集字段值并抛 `submit`（payload: values），与写动作组合完成录入——物料本身不发请求。
- **运行时写门禁（第 0 层）**：`SpecRenderer` 新增可选 `isWritableDataSource` 回调；未提供 = **默认拒绝**。
  宿主注入实现（单一事实源 `datasources/writeGate.ts`，两端共用）：数据源 kind ∈ `WRITABLE_DATA_SOURCE_KINDS`（现为 `mock` + `pglite`）才放行；
  拒绝时**不发任何网络请求**，给出可读错误。真实数据源（postgrest/rest）三层拦截不变。
- **mock provider**：create/update/deleteOne 内存实现（会话级，刷新即还原）；写后由运行时失效同资源查询缓存。
- **workbench 同样注入**：业务台与 studio 共用同一门禁实现（v2.5 口径，见 `modu-workbench/src/routes.tsx`），因此 pglite（项目自有库）上的受控写在业务台可用；接入数据源仍一律拒绝。

### 14.5 验收（并入 `verify:editor`）

1. 写门禁：未注入回调 / kind 不可写 → 写动作快速失败、stub provider 零调用；mock 放行后 create 落内存并失效缓存。
2. `if` 动作：when 求值选择分支；校验器对缺 when / 缺 then 报错、对 then/else 递归。
3. `renameElementId`：父引用与 signals.from 同步；root 拒绝；重名拒绝。
4. 新物料（Modal/Drawer/DataForm）的示例 spec 过 `validateSpec` 零错误。
5. `catalogPrompt()` 输出包含写动作与门禁说明（AI 生成边界与实现同步）。

## 15. v2.4：企业级物料包（2026-10-31，实施中）

> 动机：外部看板移植实测暴露目录覆盖缺口——无图表、列无法富渲染、表单全是 `<Input />`。
> 逐项契约与设计决策（图表库选型、列渲染词汇化、字典管道、SchemaForm 对象数组编辑器）见
> [materials.md](materials.md) §1–2，此处只记落位与验收。

### 15.1 新物料 / 词表扩展

| # | 能力 | 落位 |
|---|---|---|
| M2.1 | **`Chart`**（category=chart，line/bar/pie；v1 rows / v2 data 双模式；echarts 动态 import + 自写薄封装） | `spec/contracts/chart.ts` + `spec/materials/chart.tsx` |
| M2.2 | **DataTable 列渲染词汇** `columnStyle`（tag/link/number/progress/datetime 显式枚举，auto 落回 ValueCell） | `spec/contracts/data.ts` + `materials/data.tsx` |
| M2.3 | **DataTable 行操作** `rowActions` + `rowAction` 事件（payload `{row, key}`） | 同上 |
| M2.4 | **DataForm 字段类型 + 字典**（type 五种；select 选项 = options 或 `systemStore.dictOptions(dict)`） | 同上 |
| M2.5 | **`Timeline` / `Steps`** 纯展示物料 | `spec/contracts/layout.ts` + `spec/materials/flow.tsx` |
| M2.6 | **SchemaForm 通用对象数组编辑器**（`items.type=object 且有 properties` → 行增删 + 行内递归，JSON Schema 驱动、不认物料名） | `modu-studio/.../inspector/SchemaForm.tsx` |
| M2.7 | dashboard 预设模板（Stat+Chart+DataTable，AI 生成与演示样板） | `spec/presets.ts` |

### 15.2 个性化路线定论（materials.md §3）

feature 层 `defineMaterial` 注册是**正道**；spec 组合复用（presets/模板）是无代码个性化的主通道；
**每项目运行时加载 JS 物料 ⛔ 不做**（与铁律 4 冲突，沙箱+清单文件化+verify 通道三者齐备才可立项）；
物料库浏览页 📋 后续（Palette 已按类别分组，非能力缺口）。

### 15.3 验收（并入 verify:coverage / verify:editor / verify:dsl）

1. `verify:coverage`：新物料/新 prop 全部可达（自动，跑绿）。
2. `verify:editor` 新增：Chart 契约 JSON Schema 可生成；对象数组编辑器路由标记存在；dashboard 模板过 `validateSpec`。
3. `verify:dsl` / `migrate:check`：presets 含 dashboard 模板且零漂移。
4. `check:boundaries`：echarts 只落 `spec/materials/`（core 层不限制 npm 依赖，R1–R6 照旧）。
