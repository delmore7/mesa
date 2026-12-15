# 物料库：企业级物料包与个性化路线

> 状态：📋 规划落地中（2026-10-31 立项，本轮交付企业级物料包）
> 关联：[materials-gap-analysis.md](materials-gap-analysis.md)（**物料缺口全量分析**）· [page-editor-v2.md](page-editor-v2.md)（编排 v2 现行）· [page-editor.md](../archive/requirements/page-editor.md)（v1 前身，📦 已归档）· [dsl-guide.md](../dsl-guide.md)（PageSpec 逐项参考）· AGENTS.md 铁律 4（属性面板由物料契约生成）

## 0. 目标 / 现状 / 差距 / 验收标准

**目标**：把物料目录从「表单流够用」扩展到「企业级看板/管理页够用」——图表、表格富渲染、行操作、表单字段类型与字典；同时把「个性化物料」的路线定清楚，防止滑向不可校验的运行时代码注入。

**现状**（2026-10-31）：
- 物料 24 个（layout/data/form/action/business 五类），`MaterialCategory` 已预留 `"chart"` 但无图表物料。
- `DataTable` 只有 `columns: string[]` + `rowClick` 事件；列内富渲染完全依赖 `ValueCell` 按资源元数据隐式格式化，没有显式词汇。
- `DataForm` 的 `fields` 只有 `{name,label,required}`，实现把**所有字段一律渲染 `<Input />`**。
- 字典骨架完整（`modu_sys_dict` / `dictLabel` / `dictOptions`），但**没有任何物料消费它**。
- 全仓无图表库；编辑器 `SchemaForm` 对「对象数组」props（如 fields/items）只有 JSON 文本框兜底。

**差距**：外部看板移植实测卡在四处——无折线图、无悬停详情容器、列无法渲染成 tag/进度、表单无法选择字段类型。前三者是目录覆盖缺口，第四个是表单词表缺口。

**验收标准**：
1. 新增物料全部走既有管线：纯契约（`spec/contracts/`，Node 可加载）+ `defineMaterial` 实现；`verify:coverage` 全部 prop 可达。
2. `Chart` 支持 line/bar/pie，数据三模式（`metric` 指标聚合 / v1 `rows` / v2 `data: dataSourceSchema`）与 DataStat 等现有取数物料一致。
3. `DataTable` 列渲染显式词汇（tag/link/number/progress/datetime）+ `rowActions` 行操作 + `rowAction` 事件。
4. `DataForm` 字段类型（text/number/date/textarea/select）+ 静态 options 或系统字典（`dict` code）。
5. `SchemaForm` 新增**通用对象数组编辑器**（由 JSON Schema 驱动，不认具体物料——铁律 4 不破）。
6. `verify:editor` / `verify:layout` / `verify:dsl` / `check:boundaries` 全绿。

## 1. 本轮物料包（v2.4）

| 物料/能力 | 契约要点 | 落位 |
|---|---|---|
| `Chart` | `type: line\|bar\|pie`；`chartSpec`（ChartSpec id，最高优先）/ `metric`（指标模式）/ `rows`（v1）/ `data`（v2 dataSourceSchema）；`xField` / `yFields: string[]`（多序列）/ `colorField`（pie）；`granularity`（日/周/月）、`events.select`（点击→xField/xValue）；`height/smooth/stack` | `contracts/chart.ts` + `materials/chart.tsx` |
| DataTable 列渲染 | `columnStyle: Record<列名, {title?, width?, align?, render: auto\|tag\|tags\|avatar\|link\|number\|progress\|datetime\|date, precision?, unit?, hrefField?, colorMap?, valueMap?, subField?, emptyText?}>`；`auto` 落回 `ValueCell` 隐式格式化。`valueMap` 是「取值→显示文案」的静态映射（库里的英文枚举在界面上显示中文），`date` 只显示 YYYY-MM-DD（date 列回来是零点时间戳，直接渲染会多出并不存在的时刻） | `contracts/data.ts` + `materials/data.tsx` |
| DataTable 行操作 | `rowActions: {key,label}[]` → 行尾按钮列；事件 `rowAction`（payload `{row, key}`），动作写在 `events.rowAction` | 同上 |
| Descriptions 字段渲染 | `columnStyle` 只取 `title`（中文标签）与 `render`（同 DataTable 词汇）；传 `resource` 可复用列元数据做类型化格式化 | 同上 |
| DataForm 字段类型 | `fields` 扩展 `{type: text\|number\|date\|textarea\|select, placeholder?, options?: {label,value,color?}[], dict?: 字典code}`；select 选项 = options 或 `systemStore.dictOptions(code)`（字典空时优雅降级为空选项） | 同上 |
| `Timeline` | `items: {title, description?, color?}[]`，纯展示 | `contracts/layout.ts` + `materials/flow.tsx` |
| `Steps` | `items: {title, description?, status?}[]` + `current` | 同上 |

## 1b. 悬浮提示（v2.6，2026-10-31，来自真实项目缺口）

**缺口**：应用项目要做「悬浮窗口」，但平台此前**只有一条悬浮路径**——`DataTable` 的 `json` 类型列
在 `ValueCell` 里用 antd Tooltip 包一层（`materials/data.tsx`），把计算过程/长文本塞进表格列才能悬停查看。
非表格场景（卡片角标、口径说明、图标提示）没有物料可用，只能把全文直接铺在页面上。

**方案**：新增容器物料 `Tooltip`（`contracts/layout.ts` + `materials/layout.tsx`），把「悬浮」从
表格列的内置行为升级为**可组合的普通物料**：

| 项 | 设计 |
|---|---|
| 触发器 | `default` 插槽的子元素（文本/图标/表格/卡片）；无子元素时用 `title` 自身当触发器（编辑器画布可见、可选中） |
| 富内容 | `content` 插槽（可选，优先级高于 `title`）：浮层里可放卡片/列表等普通元素——编辑器结构树已支持具名插槽（`treeDrop.ts`），不是隐藏能力 |
| 浮层内容 | `title: string`——由 spec 表达式求值后传入，支持 `$state` / `$template` / `$computed`（动态内容不写死） |
| 行为词汇 | `placement`（8 向，封闭枚举）· `trigger`（hover/click/focus）· `maxWidth`（120–800，长文换行）· `arrow` · `color`（`#rrggbb`） |
| 实现约束 | antd Tooltip 要求唯一可挂 ref 的子节点 → 统一包一层 `inline-block` 的 `<span>`；纯展示物料，不取数、不发请求 |
| 校验 | 契约进 zod → `validateSpec` / CLI / AI catalog / 属性面板同源；`verify:editor` 新增 6 条断言（枚举、插槽、动态 title 示例、非法值拒收、图标、DataTable 旧路径不回归） |

**与 DataTable `json` 列的关系**：两者并存、互不替代——表格列是「行内数据自动悬浮」，Tooltip 是
「任意位置显式悬浮」。既不把 Tooltip 实现进列渲染，也不要求用户把内容搬进表格。

**验收**：`verify:editor` 97 项（含 Tooltip 6 项）· `verify:coverage` 32 物料 / 161 props 全可达 ·
浏览器悬停实测（`mouseover` → 浮层出现、`title` 绑定 `$state` 后随状态更新）。

## 1c. 详情抽屉（v2.6，2026-10-31）

**缺口**：应用项目反馈「旧版点『详情』会弹 InstrumentDrawer / ResultDrawer（子句级三态 + 计算过程），
现在只能展开行看历史，没有等价抽屉」。平台虽有 `Drawer`（v2.3），但只有 `open/title/width/default` 四点，
拼不出「点行看详情」：没有标题栏操作区、没有底部操作区、点击行取不到当前行对象、详情组件只能按 id 二次取数。

**补齐三件**（都是加词汇，不新增运行时语义）：

| 件 | 改动 | 为什么 |
|---|---|---|
| `Drawer` | 加 `extra` / `footer` 插槽；`placement`（right/left/top/bottom）；`closable` / `maskClosable` / `destroyOnHidden` | 详情抽屉的标题栏要放「上一条/下一条/导出」，底部要放「关闭/保存」；`destroyOnHidden` 让大表格抽屉关闭即释放 |
| `DataDetail` | 加 `record`（直接给记录对象，常绑 `$state`） | 表格 `rowAction` 已带 `{row,key}`，写回状态即可展示——**不再按 id 二次取数**（零额外请求，也不会拿到过期行） |
| 页面模板 | 新增「列表 + 详情抽屉」（`templates.ts` 的 `detail-drawer`） | 四件套接线（rowAction 写行 + 开抽屉、close 写回、Descriptions 绑选中行）不该让用户自己拼 |

**标准形态**（模板即此形态，全部可在属性面板里看到）：

```jsonc
// DataTable
"events": { "rowAction": [
  { "kind": "state.set", "path": "/detailRow", "value": { "$event": "row" } },
  { "kind": "state.set", "path": "/drawerOpen", "value": true }
] }
// Drawer
"props": { "open": { "$state": "/drawerOpen" }, "width": 560, "placement": "right" },
"slots": { "footer": ["closeBtn"] },
"events": { "close": [{ "kind": "state.set", "path": "/drawerOpen", "value": false }] }
// 抽屉里的详情
{ "type": "Descriptions", "props": { "record": { "$state": "/detailRow" }, "column": 1 } }
```

抽屉里要放**子句级三态表 / 计算过程**时，把 `Descriptions` 换成 `DataTable`（`rows` 绑选中行的子数组）
或 `JsonViewer`（`value` 绑计算过程对象）即可——模板里的 `detail` 节点是这两者的占位。

**顺带修的一个真 bug**：`Modal` / `Drawer` 原来用 `Boolean(props.open)`。状态若来自 JSON/REST
（`"false"` 字符串），`Boolean("false") === true` → **写 false 也会弹出来**。现统一走 `openOf()` 收口
（`""/"false"/"0"/"no"/"null"` 一律视为关闭）。

**验收**：`verify:editor` 101 项（新增 Drawer 契约 / DataDetail record / 详情抽屉模板接线 3 项）·
浏览器实测 10 项（开/关/换行/extra/footer/零额外请求/无控制台错误）· 模板过 `validateSpec`。

## 1d. 物料补全第一批（v2.7，2026-11-01，缺口分析的落地）

**来自一次全量盘点**（详见 [materials-gap-analysis.md](materials-gap-analysis.md)）：以 @refinedev/core
全部 hook + antd 5.29 全部组件 + 本仓库使用频次三线对照，物料 32 → **44 个**。

新增 12 个：`Popconfirm`（危险动作确认）· `Dropdown`（菜单/行操作收纳）· `Popover`（可交互浮层）·
`Badge`（状态/计数）· `Progress`（进度）· `Empty`（空态）· `Result`（结果页）· `Skeleton`（骨架屏）·
`Divider`（分隔线）· `Collapse`（折叠面板）· `Segmented`（分段切换）· `Image`（图片+预览）。

同时：
- `DataForm` 字段类型 + `switch` / `checkbox` / `radio`；
- `DataTable` + `sortable`（声明式客户端排序）；
- **修 bug**：`FieldControl` 未透传 `Form.Item` 注入的 `value/onChange` —— 文本/数字/日期字段
  **提交值一直是空**（浏览器实测发现）。现采集值完整。

**优先级依据与下一批（P0/P1/P2）见 [materials-gap-analysis.md](materials-gap-analysis.md) §4–§5。**

## 1e. 物料全量补齐第二批（v2.8，2026-11-01）

在 v2.7（展示/反馈 12 个）基础上，把缺口分析里其余的 P0/P1/P2 一次补完，物料 **44 → 69 个**：

| 族 | 新增 |
|---|---|
| 导航与布局 | `PageHeader` `Breadcrumb` `Menu` `Anchor` `Splitter` `Affix` `FloatButton` `Carousel` `Watermark` `Avatar` `QRCode` `Calendar`（12） |
| 数据流与动作 | `FilterBar` `BulkBar` `Can`（权限守卫）`Pagination` `ExportButton` `ImportButton` `EditableTable` `TrendStat` `Transfer`（9） |
| 展示与录入 | `Markdown` `Upload` `TreeSelect` `DateRangePicker`（4） |

同时增强三处：
- `DataTable` + **`selectable` 行选择** + `selectionChange` 事件（与 `BulkBar` 组成批量操作）；
- `DataForm` 字段类型再扩 **10 种**（dateRange / datetime / time / password / search / tags /
  autoComplete / rate / slider / color），并修好日期类字段的序列化；
- `Chart` + **gauge / sparkline**（仪表盘与迷你趋势，仍不透传 echarts option）。

**边界（重要）**：
- `ExportButton` / `ImportButton` 全在浏览器内完成（Blob 下载 / FileReader 解析 CSV），**零网络**；
- `Upload` 只取文件元数据，**绝不发请求**——真正上传必须走服务端命令管道（铁律 2）；
- `EditableTable` 只维护草稿，`save` / `delete` 只抛事件，持久化由 spec 的受控动作决定；
  **列可带元数据**（`{name,title,type,required,readonly,options}`，字符串列名向后兼容）——控件形态与「保存时预检必填」由声明决定，不靠猜值（2026-11-11，workflow-binding.md §3 活 2）；
- `DataForm` 字段有 **`readonly` / `readonlyIf`** 两个只读位（静态 + 联动），联动条件可写结构化比较或 MBEL 表达式 `{expr}`；只读字段不挂必填预检（填不进去又非填不可会把提交堵死），服务端仍是裁判；
- `Can` 走 `rbacStore.can(obj, act)`（UX 级 fail-open），服务端仍是权威（铁律 7）。

## 1f. 附件物料（打印链路，2026-11-16/17）

命令插槽 `print` 步骤（[print-templates.md](print-templates.md)：模板 → 渲染服务 → PDF → 落附件）产出
`result.data.printed[0].attachmentId` 后，页面按 id 消费附件：

| 物料 | 事件 | 说明 |
|---|---|---|
| `AttachmentButton` | `error` | 按 attachmentId 下载。**为什么不能用 `<a href>`**：下载端点只认 `Authorization: Bearer`，裸链接带不上头——物料内 fetch 取 blob 再触发保存，文件名优先取显式 props > Content-Disposition > 兜底 |
| `AttachmentPreview` | `error` | 按 attachmentId 内嵌预览（打印弹窗的「预览」面）。同样带 token 取 blob → objectURL → iframe；**只内联 pdf/图片**（与服务端 inline 白名单同源，html/svg/xml 服务端已强制降级 octet-stream，物料侧对齐）；空 attachmentId 渲染空态（「尚未生成」），`height` 可配 |

边界：两个物料都**只读**附件端点（GET），不新增任何写通道；`AttachmentPreview` 渲染的是服务端已消毒的响应
（UNSAFE_MIME 降级在服务端，物料只做同源收紧）。

## 2. 设计决策

1. **图表库选 echarts + 自写薄封装**（不引第三方 React 封装）：企业级事实标准，后续 gauge/map/sankey 可长；`import("echarts")` 动态加载不进主 bundle。**spec 词表完全自控**——物料契约只暴露 `xField/yFields/type` 这类声明式词汇，不透传 echarts option（透传等于把 spec 变成库配置转发器，AI 生成与校验都会失守）。
2. **列渲染是词汇不是表达式**：`render: "tag"|"link"|"number"...` 是封闭枚举，不是模板字符串/JS 片段。理由同铁律 4——spec 必须机器可校验；个性化格式需求长在 `ValueCell` 与 render 词汇里，不往 spec 里塞代码。
3. **行操作用声明式 `rowActions` 而非行内插槽**：行内渲染插槽元素需要把行数据注入每个子元素的 `$event` 上下文，运行时复杂度高；`rowAction` 事件 + `events.rowAction` 动作树覆盖同一场景且可校验。
4. **字典管道单向**：物料实现（feature 之下、core 之内）import `system/store.ts` 读字典，字典数据不进 spec——spec 里只有 `dict: "order_status"` 引用名。与凭据引用名（`authRef`）同一哲学。
5. **SchemaForm 对象数组编辑器是通用能力**：判断条件 `items.type === "object" && items.properties`，行内递归 `SchemaForm`。它由 JSON Schema 驱动、不认任何物料名，因此铁律 4（属性面板由物料契约生成、不得硬编码）不破；DataForm fields / Tabs items / rowActions 同时受益。

## 3. 个性化路线（定论）

| 路线 | 结论 |
|---|---|
| **feature 层注册物料**（`defineMaterial` / `defineContract`+`attachImpl`） | ✅ **既有正道**。业务物料由 feature 注册（R5：内核不认识业务），代码随壳发版；适合客户定制的通用物料沉淀 |
| **spec 组合复用**（presets / 模板 / 复制页面） | ✅ 已有，继续作为「不用写代码的个性化」主通道 |
| **每项目运行时加载 JS 物料**（项目目录放 `.modu/materials/*.js`，运行时动态 import） | ⛔ **本轮不做，立项需单独设计**。与铁律 4「生成物必须是可校验配置」直接冲突：动态加载的组件无法进 `validateSpec` / `catalogPrompt` / `modu check` 校验链，AI 生成与 DSL 测试对它不可见，且引入任意代码执行面。若将来立项，前置条件是：物料清单文件化（可校验）+ 沙箱执行 + verify 通道，三者齐备才动 |
| **物料库浏览页**（studio 独立页面展示契约+示例） | 📋 后续。当前编排器 Palette 已按类别分组展示全部物料，独立浏览页是体验增强而非能力缺口 |

## 4. 验收（verify 守护）

| 断言 | 脚本 |
|---|---|
| 每个新物料/新 prop 在 `SchemaForm` 有 UI 入口（可达性） | `verify:coverage`（自动，无需改脚本；跑绿为准） |
| Chart 契约 JSON Schema 可生成；对象数组编辑器路由标记存在；dashboard 模板过 `validateSpec` | `verify:editor`（新增断言） |
| 新文件符合一页一目录/行数阈值 | `verify:layout` |
| presets（含新 dashboard 模板）完整性/可迁移 | `verify:dsl` + `migrate:check` |
| echarts 落点合法（spec/materials 层） | `check:boundaries` |

## 5. 明确不做（本轮）

- 每项目运行时 JS 物料（见 §3，需单独立项）
- 物料库浏览页（📋 后续）
- `Chart` 的交互事件（点击序列/数据项 → 动作）：事件词表留给下一轮，先保证静态渲染闭环
- 定时刷新（轮询）、行 hover/展开行等交互词表（M3，另立项）
