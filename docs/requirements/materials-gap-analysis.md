# 物料缺口分析：modu 物料 vs refine core 能力 vs antd 组件全量

> 状态：✅ 已全量补齐（2026-11-01）· v2.7 第一批 12 个 → v2.8 第二批 25 个 · 物料 32 → 69
> 关联：[materials.md](materials.md)（物料库与路线）· [page-editor-v2.md](page-editor-v2.md)（编排）· 铁律 4（物料 = 契约 + 实现）· 铁律 9（新 kind/物料只加适配层）

## 0. 结论（一句话）

**原缺口已全量补齐**：两轮共补 37 个物料（v2.7 展示/反馈 12 个；v2.8 导航/数据流/录入 25 个），
物料从 32 → **69 个**。剩下只有四类**明确不做**的能力（见 §5），各有硬理由。

盘点口径（三条基准，缺一不可）：

1. **@refinedev/core 的全部 `use*`**（数据 CRUD / 分页 / 批量 / 导出导入 / 权限 / 通知 / 订阅 / 导航）
   —— 物料是这些能力的**声明式外壳**，hook 有而物料没有 = 用户只能手写代码。
2. **antd 5.29 全部组件**（展示 / 录入 / 反馈 / 导航 / 布局）—— 物料是这些组件的**受控封装**。
3. **本仓库自身的使用频次**（studio + workbench + core 源码里的出现次数）—— 决定优先级，
   不用「别家低代码有什么」拍脑袋。

## 1. 现状（44 个物料）

| 族 | 物料 |
|---|---|
| 布局 | `Stack` `Row` `Col` `Card` `Section` `Tabs` `Divider`✳ `Collapse`✳ `Modal` `Drawer` `Tooltip` `Popover`✳ |
| 数据展示 | `Text` `Tags` `Stat` `DataStat` `Descriptions` `JsonViewer` `Badge`✳ `Progress`✳ `Image`✳ `Empty`✳ `Result`✳ `Skeleton`✳ `Timeline` `Steps` `Chart` |
| 数据取数 | `DataTable` `DataList` `DataDetail` `DataSelect` `ResourceList` `ResourceShow` |
| 表单录入 | `DataForm`（text/number/date/textarea/select/switch✳/checkbox✳/radio✳）`ResourceForm` `Input` `Select` |
| 动作交互 | `Button` `Buttons` `Popconfirm`✳ `Dropdown`✳ `Segmented`✳ |
| 业务 | `OrgTree` |

✳ = v2.7 本轮新增（12 个：`Popconfirm` `Dropdown` `Popover` `Badge` `Progress` `Empty` `Result` `Skeleton` `Divider` `Collapse` `Segmented` `Image`）。

## 2. 缺口矩阵（按 refine 能力 → antd 组件 → 优先级）

### A. refine 数据/流程能力（最影响「能不能作为业务系统用」）

| refine 能力 | 需要的物料/能力 | 现状 | 优先级 |
|---|---|---|---|
| `useDelete` + 确认 | **Popconfirm** | ✅ v2.7 | — |
| `useDeleteMany` / 批量选择 | 表格行选择 + 批量操作条（`BulkBar`） | ✅ v2.8（`selectable` + `BulkBar`） | — |
| `useUpdateMany` | 批量改状态（`BulkBar` 的 action 分发到 spec 动作） | 🟡 动作侧可接 `resource.update`，暂无批量动作 | P2 |
| `useTable` 的 filter/sort | **筛选条（FilterBar）** + 可排序列 | ✅ v2.8（FilterBar + `sortable`） | — |
| `useTable` 的 pagination | 分页控件（服务端翻页） | ✅ v2.8（`Pagination` 独立控件） | — |
| `useInfiniteList` | 无限滚动列表 | 🟡 **理由变了，结论没变**（2026-11-02）：「运行时游标状态机」本期已交付（键集分页 `x-modu-next-cursor` → provider `nextCursor` → spec 状态键，见 [relations-aggregation-forms-roadmap.md](relations-aggregation-forms-roadmap.md) §8.1 与 `verify:agg` H22–H25）。缺的只剩**滚动触发**（需要 `onVisible` 类动作），仍不做 | — |
| `useExport` / `useImport` | 导出/导入按钮（CSV） | ✅ v2.8（浏览器内 Blob/FileReader，零网络） | — |
| `useCreate/useUpdate` 后的回填 | 表单成功后回填/跳转（动作已有 into/navigate） | ✅ 动作组合可做 | — |
| `useCan` / `usePermissions` | **权限守卫物料（Can）**：无权限不渲染/降级 | ✅ v2.8（`rbacStore.can`） | — |
| `useMany` | 批量字段展示（id 数组 → 名称） | ✅ **翻案**（2026-11-02）：embed 关系读 `select=关系(列)` 就是它，服务端一次批量回捞，见 [relations-aggregation-forms-roadmap.md](relations-aggregation-forms-roadmap.md) §4 | — |
| `useSubscription` / `liveMode` | 实时刷新（轮询/订阅） | ❌ 明确不做（当前无长连接通道，§5） | — |
| `useBreadcrumb` / `useMenu` | 页内面包屑/导航 | ✅ v2.8（`Breadcrumb` / `Menu`） | — |
| 可编辑表格（`useEditableTable`） | 行内编辑 | ✅ v2.8（`EditableTable`，草稿 + 事件） | — |
| `useCustomMutation` | 自定义接口调用 | ✅ 有 `command.invoke` / 服务端管道 | — |

### B. 表单录入族（DataForm 字段类型 + 独立控件）

| 能力 | 现状 | 优先级 |
|---|---|---|
| text / number / date / textarea / select | ✅ | — |
| **switch / checkbox / radio** | ✅ v2.7 | — |
| 日期范围 / 时间 / 日期时间 | ✅ v2.8（`DateRangePicker` + 表单字段） | — |
| 密码 / 搜索框 | ✅ v2.8（表单字段类型） | — |
| 树选择（TreeSelect）/ 级联 | ✅ v2.8（`TreeSelect`）；Cascader 明确不做（TreeSelect 覆盖） | — |
| 上传（Upload）/ 附件 | ✅ v2.8（只取元数据、绝不上传；写入走服务端管道） | — |
| 标签输入（多值）/ 自动完成 | ✅ v2.8（表单字段 tags / autoComplete）；提及明确不做 | — |
| 评分 / 滑块 / 颜色 | ✅ v2.8（表单字段 rate / slider / color） | — |
| 富文本 / Markdown | 🟡 只读 `Markdown` ✅ v2.8；富文本编辑明确不做（XSS 面，§5） | — |
| 表单分组/分步 | 🟡 Steps + 多张 DataForm 可拼 | — |

### C. 展示族

| 能力 | 现状 | 优先级 |
|---|---|---|
| Avatar / QRCode / Watermark | ✅ v2.8 | — |
| Markdown 展示 / 代码块 | ✅ v2.8（`Markdown`，支持代码块） | — |
| 文件/图片字段 | ✅ `Image` v2.7 + `Upload` v2.8（元数据） | — |
| 趋势指标（环比/同比、涨跌色） | ✅ v2.8（`TrendStat`） | — |
| 进度环（dashboard） | ✅ Progress 支持 | — |
| 时间线/步骤条 | ✅ | — |

### D. 导航与布局族

| 能力 | 现状 | 优先级 |
|---|---|---|
| 折叠面板 / 分段切换 / 分隔线 | ✅ v2.7 | — |
| 页头（PageHeader：标题 + 返回 + 操作） | ✅ v2.8 | — |
| 页内导航（Menu / Anchor / Affix） | ✅ v2.8（Anchor 按元素 id 滚动） | — |
| 分栏拖拽（Splitter） | ✅ v2.8 | — |
| 轮播 / 悬浮按钮 / 引导（Tour） | ✅ Carousel / FloatButton v2.8；Tour 明确不做（需选择器锚点） | — |
| 通用树 / 树选择 | ✅ v2.8（`TreeSelect` 支持任意层级）；只读树用 OrgTree 或 DataTable 树形数据（P2） | — |
| 日历（Calendar） | ✅ v2.8 | — |

### E. 数据可视化

| 能力 | 现状 | 优先级 |
|---|---|---|
| 折线/柱/饼 | ✅ Chart | — |
| 仪表盘 / 迷你趋势 | ✅ v2.8（Chart 的 gauge / sparkline） | — |
| 热力图 / 日历热图 | ❌ 明确不做（等真实项目提需求） | — |
| 同比环比组合卡 | ✅ v2.8（`TrendStat`） | — |

### F. 业务物料（feature 层，不进内核）

| 能力 | 现状 | 优先级 |
|---|---|---|
| 组织树 | ✅ `OrgTree` | — |
| 审批流/时间线 | 🟡 Timeline 可拼 | P2 |
| 看板（Kanban） | ❌ 明确不做（拖拽语义与 spec 可校验性冲突，业务侧用 Board feature 实现） | — |
| 审计日志查看 | ✅ 可拼（Timeline + JsonViewer + DataTable） | — |

## 3. 本轮已交付（v2.7 第一批）

| 物料 | 解决的痛 | 浏览器实测 |
|---|---|---|
| `Popconfirm` | 危险动作（删除/停用/重置）**没有确认就执行**；`resource.delete` 可直接被误点 | 弹出气泡 / 确认抛事件 ✅ |
| `Dropdown` | 行操作多了挤成一片；没有「更多」收纳 | 菜单弹出 / select 事件 ✅ |
| `Popover` | 只有 `Tooltip`（纯文本、悬停即走），放不了可交互面板 | 富内容浮层 ✅ |
| `Badge` | 状态/计数没有视觉锚点 | 计数徽标 ✅ |
| `Progress` | 仓位占用/完成度只能靠文字 | `$state` 百分比 42 ✅ |
| `Empty` | 空数据一片空白 | 空态说明 ✅ |
| `Result` | 成功/失败/403/404 没有整体反馈 | 结果页 ✅ |
| `Skeleton` | 首屏加载白屏 | 骨架占位 ✅ |
| `Divider` | 分区靠留白，层次不清 | 带文字分隔线 ✅ |
| `Collapse` | 详情/口径一长条，无法收起 | 折叠面板 ✅ |
| `Segmented` | 视图/时间范围切换只能用 Tabs | 分段切换 ✅ |
| `Image` | 图片只能塞链接文本；无预览、无破图兜底 | 占位/预览 ✅ |

同时增强：
- `DataForm` 字段类型 + `switch` / `checkbox` / `radio`（并按类型处理 `valuePropName`）；
- `DataTable` 新增 **`sortable`**（声明式客户端排序）；
- **修掉一个真 bug**：`FieldControl` 没有透传 `Form.Item` 注入的 `value/onChange` ——
  文本/数字/日期字段**提交值一直是空**（浏览器实测发现）。现在采集值完整（含布尔/数组/单选）。

## 4. 优先级依据（仓库内使用频次）

studio + workbench + core 源码里 antd 组件出现次数（2026-11-01 统计）：

| 组件 | 次数 | 对应缺口 |
|---|---|---|
| Empty | 102 | ✅ 本轮补 |
| Popconfirm | 42 | ✅ 本轮补 |
| Result | 36 | ✅ 本轮补 |
| Spin | 30 | P1（Skeleton 已覆盖大部分场景） |
| Switch | 28 | ✅ 本轮补（表单） |
| Radio | 23 | ✅ 本轮补（表单） |
| Badge | 15 | ✅ 本轮补 |
| DatePicker | 9 | P0（日期范围） |
| Dropdown | 8 | ✅ 本轮补 |
| Collapse | 7 | ✅ 本轮补 |
| Divider | 5 | ✅ 本轮补 |
| Breadcrumb | 3 | P2（页内导航） |
| Popover | 3 | ✅ 本轮补 |
| ColorPicker | 3 | P2 |
| TreeSelect / Segmented / Slider / Progress | 2 各 | Segmented/Progress ✅；TreeSelect P1；Slider P2 |
| Upload / Image / Avatar / Calendar / Transfer / Skeleton（平台侧） | 0–1 | Image/Skeleton ✅；Upload P1；其余 P2 |

> 注：「平台自己用得少」不等于「业务页面用得少」——Upload/Avatar/Calendar 在后台管理系统里是标配，
> 所以仍列为 P1/P2，而不是砍掉。

## 5. 全量补齐结果与「明确不做」

**已完成**：物料 **32 → 69**（v2.7 展示/反馈 12 个 + v2.8 导航/数据流/录入 25 个），
详见 [materials.md](materials.md) §1d / §1e。

**明确不做（附硬理由，不是排期问题）**：

| 能力 | 为什么不进物料 |
|---|---|
| 无限滚动列表（`useInfiniteList`） | 需要「滚动 → 游标 → 再取数」的**滚动触发**；spec 的动作是声明式一次性执行，硬塞会破坏可校验性。等 DSL 引入 `onVisible` 类动作再评估。<br>**2026-11-02 更正**：本行原来把「运行时游标状态机」整体当阻塞点，那半句已经过期——键集分页（服务端发游标、provider 读 `nextCursor`、页面状态存游标、三态不折叠）本期已交付并被 `verify:agg` H22–H25 钉住。**剩下的唯一缺口是触发方式**，不是取数能力 |
| 实时订阅（`useSubscription`/liveMode） | 当前没有长连接通道（webhook/WS 属于 L3 集成面），物料层无从订阅 |
| 富文本编辑 | 内嵌任意 HTML = XSS 面 + 不可校验（铁律 4）；只读 `Markdown` 已覆盖展示 |
| 引导 Tour | 依赖对具体 DOM 选择器的锚定，与「页面不知道自己长什么样」的 spec 语义冲突 |
| 看板 Kanban | 拖拽排序的持久化语义（位置/阶段）需要专门的数据模型，属于业务 feature，不是通用物料 |
| 级联 Cascader / 提及 Mentions / 通用只读 Tree | `TreeSelect` + `OrgTree` + `DataTable` 已覆盖 90% 场景；再加是重复词汇 |
| 热力图 | 等真实项目提需求（Chart 已覆盖 line/bar/pie/gauge/sparkline） |

> 原则：**物料是受控词汇表，不是 antd 的镜像**。能组装的（卡片网格、分步表单、审计日志）不新增物料；
> 需要新运行时语义的（无限滚动、订阅、拖拽持久化）先改 DSL，再加物料。

## 6. 怎么继续查缺口（可复现）

```bash
# 1) 当前物料清单（名称 + 类别 + props）
node --no-warnings -e "import('./packages/core/src/spec/contracts/index.ts').then(async()=>{const c=await import('./packages/core/src/spec/catalog.ts');for(const m of c.listMaterials())console.log(m.category,m.name,Object.keys(m.props.shape??{}).join(','))})"

# 2) refine 侧能力（hook 清单）
node -e "console.log(Object.keys(require('@refinedev/core')).filter(k=>k.startsWith('use')).sort().join('\n'))"

# 3) antd 组件全量
node -e "console.log(Object.keys(require('antd')).filter(k=>/^[A-Z]/.test(k)).sort().join(', '))"

# 4) 仓库内使用频次（决定优先级）
for c in Empty Popconfirm Result Switch Radio Badge DatePicker Dropdown Collapse; do
  printf "%-12s %s\n" "$c" "$(grep -rho "\\b$c\\b" modu-studio/src modu-workbench/src packages/core/src --include='*.tsx' --include='*.ts' | wc -l)"
done
```

## 7. 验收（本轮）

- `verify:editor` **109 项**（新增 v2.7 契约/示例/字段类型/排序/图标 6 条）
- `verify:coverage` **44 物料 / 222 props** 全可达
- 浏览器实测 **21/21**（12 个新物料逐项渲染 + 交互 + 表单提交值 + 零非 GET + 无控制台错误）
- 其余门禁见 AGENTS.md §七（本轮跑绿）
