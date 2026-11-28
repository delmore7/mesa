# 页面编排：从「手写 JSON」到「结构树 + 属性面板」

> 状态：📦 **已被 [page-editor-v2.md](../../requirements/page-editor-v2.md) 与 headless 收敛取代（2026-11-01）**｜仅作历史快照，勿照抄：studio 编辑器已随 headless 收敛删除（`verify:editor`/`verify:editor:browser` 退役，替代者见 `platform/retired-gates.json`），§5/§7 的目录树与「已验证」数字均为历史记录。v1 实施记录：A1–A6 + A7 全部落地。
> 纲领位置：[AGENTS.md](../../../AGENTS.md) 铁律 4（生成物必须是可校验的配置）
> 替代关系：本文定义「页面编排」这个**功能**的历史形态（v2 见 [page-editor-v2.md](../../requirements/page-editor-v2.md)）。

---

## 0. 一句话

**spec 是机器的产物，不是人的作业。** 用户面对的是「结构树 + 属性面板」，
spec 在背后自动生成、自动校验、随时可查看。

---

## 1. 现状与问题（为什么要改）

### 1.1 现状

| 入口 | 位置 | 用户看到的东西 |
|---|---|---|
| 页面编排 | `#/pages` | 一个列表：页面标题、分组、元素数、校验结果、打开/编辑/删除 |
| 页面的"编辑" | 点了「编辑」→ 跳 `#/handbook` | **一整块 JSON 文本框** + 右侧预览 |
| 可玩手册 | `#/handbook` | 6 个章节：心智模型 / 计数器 / 取数联动 / 物料目录 / 常见错误 / 交给 AI |
| spec 渲染 | `#/pages/<id>` | 只读渲染结果 |

### 1.2 问题（按严重度）

| # | 问题 | 后果 |
|---|---|---|
| P0-1 | **做页面 = 手写 JSON** | 唯一入口是 `<Input.TextArea>`。不会 JSON 的人无法做页面；会的人也要记住 16 个物料的 props 名 |
| P0-2 | **功能名与心智不符** | 「页面编排」是列表，「可玩手册」才是编辑器。用户点"编排"以为能编排，实际只能看列表；点"编辑"却被扔进"手册"，以为进了文档 |
| P0-3 | **手册承担了两种职责** | 既是教学（第 1/5/6 章），又是编辑器（第 2/3 章就是可编辑的 playground）。教学与干活混在一起，两边都不好用 |
| P0-4 | **看不见结构** | 扁平 `elements` + id 引用对机器友好，对人不可见。想知道"这个页面由什么组成"只能读 JSON |
| P0-5 | **错误反馈滞后** | 要写完整段 JSON 才在预览区看到校验错误，没有"边填边校验" |

**根因**：把 `PageSpecV2`（面向机器/AI 的交换格式）当成了人的编辑界面。
AGENTS 铁律 4 要求 spec 可校验、可 diff —— 那是**产物**的属性，不是**输入方式**的要求。

---

## 2. 目标形态

### 2.1 一个功能：「页面编排」

把 `/pages` 与 `/handbook` 合并为一个功能域，**一个菜单入口**，内部两个模式：

```
#/pages              → 页面列表（新建 / 打开 / 删除）
#/pages/<id>         → 页面编排器（默认：结构树 + 属性面板）
#/pages/<id>?tab=learn → 同一页面里的「学一学」侧栏（原来手册的精华）
```

| 模式 | 给谁 | 内容 |
|---|---|---|
| **编排（默认）** | 干活的人 | 左：结构树；中：属性面板；右：实时预览。底部可折叠「Spec（高级）」 |
| **学一学** | 新人 | 从当前页面出发解释概念（不是泛泛的 6 章），按需展开 |

> **为什么保留"学一学"而不是删掉手册**：手册里的"校验器会检查什么""物料目录""交给 AI"
> 是有价值的。改成**上下文相关**（看着当前页面学）比独立成 6 章更省心智。

### 2.2 三栏布局（编辑模式）

```
┌──────────────┬───────────────────────┬──────────────────────┐
│ 结构树        │ 属性面板               │ 预览                  │
│              │                       │                      │
│ ▾ 页面 root   │ 物料：DataTable ▾      │ ┌──────────────────┐ │
│   ▾ Card     │ ─────────────────     │ │ 实时渲染当前 spec  │ │
│     ▸ 标题    │ 数据来源              │ │                  │ │
│     ▾ Stack  │  资源  [ia_csc.xxx ▾] │ │ （所见即所得）      │ │
│       • 搜索  │  每页  [20]           │ └──────────────────┘ │
│       • 表格  │ 列      [id, name…]   │                      │
│   + 添加元素  │ 事件 / 联动            │ 校验：0 错误 2 提示    │
│              │                       │ ─────────────────    │
│              │                       │ ▸ Spec（高级，可折叠） │
└──────────────┴───────────────────────┴──────────────────────┘
```

### 2.3 属性面板由契约自动生成（关键设计）

`catalogSchema()` 已经导出每个物料的 **JSON Schema**（`z.toJSONSchema`）。属性面板据此渲染：
`string` → Input、`enum` → Select、`number`+min/max → InputNumber、`boolean` → Switch、
`array` → Select multiple、对象 → 递归分组。

**好处**：新增物料不需要改编辑器界面（物料注册即可用）；这与铁律 9「数据源种类可扩展、内核零改动」是同一种思路。

**数据来源**：`events` / `slots` 同样来自契约，所以"这个元素能响应什么事件、能放几个插槽"也是自动的。

---

## 3. 交互细则

### 3.1 结构树（左）

- 显示 `elements` 的层级（由 `root` + `children` 递归得出），每行：物料图标 + id + 物料名。
- 点击选中 → 中栏出属性面板。
- 悬停出现：上移/下移（同级排序）、添加子元素、复制、删除。
- 顶部「+ 添加元素」：从 catalog 选物料（按 category 分组），插入到选中节点的槽位。
- 空页面：给「从模板开始」（列表页/详情页/看板）或「空白页」。

### 3.2 属性面板（中）

分三组，都用折叠面板：

| 组 | 内容 | 来源 |
|---|---|---|
| **基础** | id（只读）、物料（只读，换物料需重建） | spec |
| **属性** | 按 JSON Schema 自动生成 | 契约 |
| **数据与联动** | 该元素相关的 action（mount/watch/events）—— 见 §3.6 | spec.actions |

「数据与联动」是**声明式取数**的入口 —— 用户不写 action JSON，而是填：
"资源 = 订单表，筛选 = 状态等于下拉框的值，结果写入 /orders"。底层仍生成 `resource.list`。

### 3.6 数据与联动：动作也走表单（A7）

原状态：`actions` 只能手写 JSON —— 这是最后一块需要写代码的地方，与"不写 JSON"的目标矛盾。

现在的形态（`editor/ActionEditor.tsx` + `actionTemplates.ts`）：

| 动作 kind | 表单字段 |
|---|---|
| `resource.list` 取列表 | 资源（**下拉选，来自已 introspect 的目录**）、结果写入、总数写入、加载态写入、每页条数、页码、只取这些列、筛选条件、条件为空也执行 |
| `resource.get` 取单条 | 资源、记录 id、结果写入 |
| `state.set` 写状态 | 状态路径、值（支持 `{"$state":"/x"}` 表达式） |
| `state.reset` 重置 | 只重置这段（可选） |
| `navigate` 跳转 | 目标、新窗口打开 |
| `notify` 提示 | 类型、内容 |

行列表显示「触发时机 + 一句话摘要 + 编辑/删除」，触发时机分 打开时（mount）/ 交互时（events）/ 状态变化时（watch）。

**两条明确取舍**：

1. **不做 `sequence` 的嵌套表单**：嵌套动作会让表单变成一棵树，心智成本比手写 JSON 更高。
   需要顺序执行时走 Spec 高级模式（显式降级，不假装支持）。
2. **空字段不写进 spec**：表单留空 = 该键不存在，保证 diff 干净（铁律 4）。

**双向映射有断言**：`readAction()` 与 `buildAction()` 的往返必须完全一致
（`verify:editor` 的「往返一致（关键：不丢字段）」），否则改一次动作就会静默丢字段。

### 3.3 预览（右）

- 复用 `SpecRenderer`，但用**当前草稿**（不必保存）。
- 顶部显示校验状态：`0 错误 / N 提示`（可点开看，复用 `SpecErrors`）。
- 有错误时预览区显示"先修好错误"，避免渲染半成品。

### 3.4 Spec（高级，可折叠）

- 只读展示生成的 JSON（可复制）。
- 提供「直接编辑」开关 → 变成现在的 JSON 文本框（**保留，但降级**）。
- 为什么保留：`verify:layout` 之外还有 CI/CLI 场景要手改；且 AI 生成的 spec 需要粘贴入口。

### 3.5 保存

- 自动保存（防抖 800ms）到 `specStore`（本地库 `pages` 键，铁律 1）。
- 保存前必须过 `validateSpec`；有 error 时**不写库**，只在界面标红。
- 顶部显示"已保存 / 未保存 / N 处错误"。

---

## 4. 与既有能力的关系（不重造）

| 既有件 | 复用方式 |
|---|---|
| `validateSpec()`（`spec/catalog.ts`） | 校验唯一入口，编辑器与 CLI 共用（铁律 4） |
| `SpecRenderer` / `SpecErrors`（`spec/renderer.tsx`） | 预览区直接用 |
| `catalogSchema()` | 属性面板的数据源（含 props/events/slots） |
| `SpecPlayground` | 保留为「学一学」里的演示器 + 高级模式的 JSON 编辑器 |
| `specStore` | 存储不变（`oct-modu:<appId>:pages:v1`） |
| 手册第 5 章（常见错误） | 迁到「学一学」的"常见错误"折叠项 |

**不新增存储键**、**不改 PageSpecV2 格式**、**不改校验器** —— 这次只改「人的入口」。

---

## 5. 文件落位（一页一目录，遵循 page-layout.md）

```
modu-studio/src/pages/pages/            ← 页面编排（功能域）
├── index.tsx                           ← 列表（≤120 行）
├── SpecPageToolbar.tsx                 ← 已有
├── SpecPageTable.tsx                   ← 已有
├── editor/                             ← 编辑器（新增）
│   ├── index.tsx                       ← 三栏编排（≤120 行）
│   ├── StructureTree.tsx               ← 左：结构树
│   ├── Inspector.tsx                   ← 中：属性面板（按 JSON Schema 生成）
│   ├── SchemaForm.tsx                  ← JSON Schema → antd 表单（通用）
│   ├── ActionEditor.tsx                ← 数据与联动
│   ├── PreviewPane.tsx                 ← 右：预览 + 校验
│   ├── SpecDrawer.tsx                  ← Spec 高级模式
│   ├── LearnPanel.tsx                  ← 学一学（上下文相关）
│   └── useSpecDraft.ts                 ← 草稿状态 + 自动保存
└── templates.ts                        ← 起始模板（列表/详情/看板/空白）
```

`packages/core/src/spec/**` 不动（契约层）。

---

## 6. 验收标准

| # | 断言 | 归属 |
|---|---|---|
| 1 | 不写任何 JSON 也能新建一个可用的列表页（选资源 → 自动出列 → 预览出表格） | `verify:iam:browser` 或新 `verify:pages:browser` |
| 2 | 属性面板的字段集合 = `catalogSchema()` 里该物料的 props 集合（不硬编码） | 契约断言（Node） |
| 3 | 新增一个物料后，属性面板自动支持它（不需要改编辑器代码） | 契约断言 |
| 4 | 有校验错误时**不写库**（`specStore` 条目数不变） | 契约断言 |
| 5 | 结构树的层级与 `elements` 的 children 关系一致 | 契约断言 |
| 6 | 高级模式仍可粘贴 AI 生成的 spec 并保存 | 浏览器断言 |
| 7 | 「页面编排」与手册合并后，`#/handbook` 仍可达（重定向或保留） | 浏览器断言 |

---

## 7. 实施顺序

| 阶段 | 内容 | 风险 |
|---|---|---|
| **A1** | `SchemaForm`：JSON Schema → 表单（纯组件 + 契约测试） | 低 |
| **A2** | `StructureTree` + `useSpecDraft`（增删改元素、自动保存） | 中 |
| **A3** | `Inspector` + `ActionEditor` | 中 |
| **A4** | 三栏 `editor/index.tsx` + 路由 `#/pages/<id>` | 低 |
| **A5** | `LearnPanel`（从手册迁移精华）+ 菜单改名 | ✅ 已做 |
| **A6** | 模板（列表/看板/两栏卡片/空白） | ✅ 已做 |

**实施结果**（与规划一致，外加两处推进）：

| 文件 | 作用 |
|---|---|
| `editor/SchemaForm.tsx` | JSON Schema → antd 表单（通用，不认具体物料） |
| `editor/tree.ts` | 结构树纯函数（buildTree / add / remove / move / duplicate） |
| `editor/StructureTree.tsx` | 左栏：层级 + 行内增删移复制 |
| `editor/Inspector.tsx` | 中栏：元素信息 + 属性（契约驱动）+ 备注 |
| `editor/PreviewPane.tsx` | 右栏：实时渲染 + 校验状态（有错不渲染半成品） |
| `editor/SpecDrawer.tsx` | Spec 高级模式（默认只读，需显式开编辑） |
| `editor/LearnPanel.tsx` | 学一学（从当前页面讲概念） |
| `editor/useSpecDraft.ts` | 草稿 + 防抖自动保存 + **有错不写库** |
| `editor/useEditorActions.ts` | 结构操作接线 |
| `templates.ts` | 4 个合法起始模板 |
| `editor/ActionEditor.tsx` | **数据与联动**：动作列表（触发时机 + 摘要 + 编辑/删除） |
| `editor/ActionModal.tsx` | 动作表单弹窗（按 `actionTemplates` 的字段定义渲染） |
| `editor/actionTemplates.ts` | 动作双向映射 + 字段定义（纯函数，可 Node 断言） |

**A7 补记**：原规划把 actions 留给"高级模式"，实际做下来发现它是最后一块必须写 JSON 的地方，
与"不写 JSON"的目标直接冲突，因此补做。现在一条完整链路（建页 → 加元素 → 配属性 → 配取数）全程零 JSON。

**A7 踩到的两个坑（写下来防重犯）**：

1. **自定义表单控件必须透传 `value` / `onChange`**。
   `Form.Item` 通过 `cloneElement` 注入这两个 prop，包装组件不透传的话，
   值既显示不出来、也改不了 —— 表现是「表单永远空着、校验一直失败」。
   我最初只透传了 `id`（为了 label 关联），结果连必填校验都过不去。
2. **不要在 `useEffect` 里给未挂载的 Form 赋值**。
   Modal 的 `open` 从 false→true 时，子 Form 还没挂载，`setFieldsValue` 会被丢弃；
   `afterOpenChange` 也可能抢在内部挂载之前。最可靠的做法是
   **用 `key` 绑定 draft 强制重建 Form**，让 `initialValues` 自然生效。

这两条都是**浏览器断言抓到的**（契约测试在 Node 里跑不到 DOM，测不出这类问题）——
说明"契约层测逻辑 + 浏览器层测接线"的分工是必要的。

**实施中发现并修掉的 bug**：我最初的「列表页」模板给 `Text` 写了 `value`/`size`，
而契约里是 `text`/`level` —— 校验器当场报错拦住。已修，并补了
「每个模板都必须通过 validateSpec」的断言（`verify:editor` 的模板段）。

每阶段跑 `verify:layout` + `typecheck`；A4 完成后补浏览器断言。

---

## 8. 明确不做

- **不做自由拖拽画布**（WYSIWYG 拖放）：成本高，且与"结构树"重复；先解决"能不写 JSON"。
- **不做自然语言生成**：需要模型接入，另立需求（见 §9）。
- **不改 PageSpecV2 格式**：它是契约，改了会让已有页面与 AI 提示词失效。
- **不删手册**：降级为「学一学」，不丢教学价值。

---

## 9. 后续（不在本轮）

- 自然语言 → spec（需要模型/API key；可复用 `catalogPrompt()` 作为系统提示词）。
- 生成物导出到 git（`specStore` 已有 `exportJson`，缺 CLI 落盘）。
- 页面版本与 diff 视图（铁律 4 的"可 diff"还未在界面上兑现）。
