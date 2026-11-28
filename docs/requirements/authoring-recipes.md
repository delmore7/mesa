> **迁移提示（2026-11-28）**：MCP 实现已迁 MESA Pro（`mesa-pro`）；本文的 `scripts/modu-mcp*`、`verify:mcp`、工具路径均为迁移前记录，base 只保留 contracts/文档/`modu mcp` 指路。
# 页面交互配方与工具边界（authoring recipes）

> 状态：✅ 落地（2026-11-17，本文件即规范；机械保障见 §5 的校验提示与门禁）
> 读者：用 modu 做零代码交付的实施者 / agent（MCP 客户端）/ 维护物料与提示词的人。
> 关联：[ai-authoring.md](ai-authoring.md)（AI 生成入口）· [materials.md](materials.md)（物料 = 契约 + 实现）· [page-layout.md](page-layout.md)（页面目录结构）· `examples/lab-compliance`、`examples/pm`（参考实现）

## 1. 结论（先给判断）

**交互语义与装配归 modu，视觉原型归外部 harness，品牌外观归 theme。**

- 列表点行弹框编辑、写后自动刷新、行操作、空态/加载、列渲染——这些都是**数据流 + 权限 + 审计 + 可回归**的一部分，
  必须落进 PageSpec，走「校验 → diff → 应用」，因此**固化在 modu 侧**：物料契约（词表）+ MCP `get_skill` / `get_authoring_guide`
  （agent 必读配方）+ `validateSpec`（机械拦截）。
- DSH 的 `ui-design` 这类**设计工作台**只做「视觉原型 / 设计评审」：产出 HTML 稿供人确认方向，**不进 `.modu/specs`**，
  不承担交互语义与验收。二者是「设计先行 → spec 落地」的上下游，不是二选一。
- 页面外观（配色/圆角/密度/品牌位）由项目 `theme.json`（ThemeSpec v1）+ 物料默认样式决定，
  **不允许在 spec 里写 CSS / 绝对定位**（物料词表本身也不提供）。

## 2. 边界表（谁管什么）

| 关注点 | 归属 | 产物 | 验收方式 |
|---|---|---|---|
| 交互语义（点行开什么、提交后做什么、失败怎么提示） | **PageSpec 词表**（DataTable/DataForm/Modal/Drawer/事件/动作树/watch/signals） | `.modu/specs/*.json` | `modu validate` + DSL 页面/场景用例 |
| 交互默认实现（怎么拼才不粗糙） | **MCP skill / prompt 配方**（§3，代码生成，不靠手抄） | `get_skill` / `get_authoring_guide` 输出 + `buildSystemPrompt()` | `verify:ai` / `verify:mcp` 断言配方段存在 |
| 交互完整性（声明了却没绑事件、写后没刷新） | **validateSpec 提示**（§5） | 校验 warnings | `verify:authoring` 正反例 |
| 数据行为（闸门、幂等、审计、事务） | 命令 / 规则 / 模型 DSL | `.modu/commands.json` 等 | `modu test`（命令/规则用例） |
| 视觉原型（布局探索、视觉评审） | **外部 harness**（如 DSH `ui-design`） | HTML 原型截图（**不进交付链**） | 人确认设计方向 |
| 品牌与外观（配色/圆角/密度/logo） | 项目 `theme.json` + 物料默认实现 | `.modu/theme.json` | `verify:theme` |

**判定口诀**：会被审核、会被回归、会影响数据正确性的 → modu；只影响「好不好看、方向对不对」的 → 外部 harness 出原型，人拍板后由 agent 按 §3 配方落 spec。

## 3. 默认交互配方（交付基线，IF-1…IF-6）

> 参考实现：`examples/lab-compliance/.modu/specs/cert-list.json`（ant design admin 风格：列表 + 四个 Drawer 表单 + 表单回填 + 写后刷新）；
> `examples/pm/.modu/specs/task-board.json`（信号过滤 + 点行驱动表单）、`project-list.json`（行操作结项 + 并排表单）。
> 新页面**先抄结构再改业务**，不要从空白页自由发挥。

### IF-1 列表点行弹框编辑（Drawer/Modal + 表单回填）

意图：点行 → 抽屉里带出该行数据 → 改 → 保存 → 列表刷新。

最小装配（Drawer 形态，Modal 同构）：

```jsonc
// state："editOpen": false, "editRow": null, "editForm": null, "editVals": null, "editResult": null, "saving": false
{ "type": "DataTable", "props": { "rows": { "$state": "/rows" }, "rowActions": [{ "key": "edit", "label": "编辑" }] },
  "events": { "rowAction": [
    { "kind": "state.set", "path": "/editRow", "value": { "$event": "row" } },
    { "kind": "state.set", "path": "/editForm", "value": { "$event": "row" } },   // 表单回填
    { "kind": "state.set", "path": "/editOpen", "value": true } ] } }
{ "type": "Drawer", "props": { "open": { "$state": "/editOpen" }, "width": 640, "placement": "right" },
  "events": { "close": [{ "kind": "state.set", "path": "/editOpen", "value": false }] },
  "children": ["editForm"] }
{ "type": "DataForm", "props": { "initialValues": { "$state": "/editForm" }, "fields": [ /* … */ ] },
  "events": { "submit": [
    { "kind": "state.set", "path": "/editVals", "value": { "$event": "values" } },
    { "kind": "command.invoke", "command": "x.update",
      "input": { "id": { "$state": "/editRow/id" }, /* 字段从 /editVals 取 */ },
      "into": "/editResult", "loadingInto": "/saving" },
    { "kind": "if", "when": { "$state": "/editResult/ok" }, "then": [
      { "kind": "notify", "type": "success", "message": "已保存" },
      { "kind": "state.set", "path": "/editOpen", "value": false },
      { "kind": "resource.list", "dataSource": "pglite", "resource": "modu_app.x", "pageSize": 50, "into": "/rows", "refresh": true } ] } ] } }
```

要点：
- `$event` **只支持单键读取**（`{"$event": "row"}` / `{"$event": "values"}`）；`{"$event": "row.id"}` 不生效——
  需要嵌套值先 `state.set` 到 `/xxx` 再 `$state` 引用。
- 表单回填用 `DataForm.props.initialValues` 绑 state（lab-compliance 的 `editForm` 即此法）。
- 保存失败**不要**再写 else notify：运行时会按错误码弹一条人话（重复提示是噪音）。

### IF-2 写后必刷新（`refresh: true`，否则「点了没反应」）

任何写动作（`command.invoke` / `resource.*` 写）成功后的重取，**必须带 `"refresh": true`**：

```jsonc
{ "kind": "resource.list", "dataSource": "pglite", "resource": "modu_app.x", "into": "/rows", "refresh": true }
```

原因：`resource.list` 默认吃 30 秒查询缓存，不带 `refresh` 的「写后重取」会拿回**命令执行前**的行集，
表现就是「提示成功、表格不动」（2026-11-17 实测，见 `examples/pm/README.md` G8）。
用 `watch` 触发的重取同样要带。

### IF-3 只读展示约定（不让默认表格裸奔）

- `DataTable` 必配 `columnStyle`：每列给中文 `title`；枚举列 `render: "tag"` + `valueMap` + `colorMap`；
  日期 `render: "date"`；进度 `render: "progress"`；金额/数量 `render: "number"` 或仅 `precision`。
- 列表给 `emptyText`（说人话，如「还没有项目：先在下方立项」）；必要时给 `total`/分页。
- KPI 卡用 `Stat` + `$computed: count/countWhere`；图表用 `resource.list` 的 `select: "列(group),id(count)"` + `group`（仅本机项目库）。
- 一个列表一行「操作」列（`rowActions`），一次只放 1–3 个动作；危险操作先过 `Popconfirm`。

### IF-4 空态 / 加载 / 失败

- 取数 filter 未就绪时默认**跳过整次查询**（防全表）；给一行 `Text` 提示「先选 X」。
- 表单提交挂 `loadingInto`；列表/看板要有 `emptyText` / 空态说明。
- 失败提示交给运行时（命令错误码 → 人话），页面只写成功分支与成功提示。

### IF-5 表单只走命令，可选字段在命令侧兜底

`DataForm` 不发请求：`submit → command.invoke`。表单留空的字段是 `undefined`，
命令的 persist 直写 `$input.x` 会 `STEP_REF_DANGLING` 拒绝——**可选字段在命令 compute 槽兜底成 nil/缺省值**
（`input.type == nil ? "delivery" : input.type`），页面不造默认值（服务端是唯一裁判）。

### IF-6 视觉纪律（写完自查）

- 分区用 `Section` / `Card`；表单放 `Card` 内；两张相关表单并排用 `Row`+`Col`（如立项 + 结项），不要纵向堆全宽长表单。
- 不加 CSS、不做绝对定位、不用第三方组件库——视觉差异走 `theme.json`。
- 页面 `description` 写给人看的一句话；工程口径写进元素 `note` 或案例文档（它会显示在页头）。

### IF-7 关系字段 + 提交时替换连接表（M2M）

意图：表单里多选负责人/标签/参与者，提交后整体替换连接表，读回用 embed。

表单字段（`relation` 是 DataForm 的字段类型，选项来自数据表）：

```jsonc
{ "type": "DataForm", "props": { "fields": [
  { "name": "assigneeIds", "label": "负责人", "type": "relation",
    "relation": { "dataSource": "modu_iam", "resource": "modu_iam.user",
                  "labelField": "nickname", "multiple": true } }
]},
  "events": { "submit": [
    { "kind": "state.set", "path": "/editVals", "value": { "$event": "values" } },
    { "kind": "command.invoke", "command": "task.set-assignees",
      "input": { "taskId": { "$state": "/editing/id" }, "assigneeIds": { "$state": "/editVals/assigneeIds" } },
      "into": "/saveResult", "loadingInto": "/saving" },
    { "kind": "if", "when": { "$state": "/saveResult/ok" }, "then": [
      { "kind": "notify", "type": "success", "message": "已保存" },
      { "kind": "resource.list", "dataSource": "pglite", "resource": "modu_app.tasks",
        "select": "id,title,assignees(nickname)", "into": "/rows", "refresh": true } ] } ] } }
```

命令（**同一事务**先删旧连接行，再写新集合；空数组 = 清空关系）：

```jsonc
{
  "id": "task.set-assignees",
  "permission": "pm.task.update",
  "persist": [
    { "kind": "delete", "resource": "modu_app.task_assignees", "where": { "from_key": "$input.taskId" } },
    { "kind": "insertMany", "resource": "modu_app.task_assignees",
      "rows": "$input.assigneeIds",
      "values": { "from_key": "$input.taskId", "to_key": "$item" } }
  ]
}
```

要点：
- 关系字段只采集 id / id 数组，**不发写请求**；写入仍走命令（事务/审计/权限统一）。
- `delete.where` 空条件会被 check 拒绝；`insertMany` 的 `$item` 只在单行作用域。
- 读回用 `select: "assignees(nickname)"`；N:M 走连接表，不生成 SQL join。
- 连接表列固定 `from_key` / `to_key`，迁移由 `models.json` 的 `manyToMany` 声明自动建。

### IF-8 保存视图（个人筛选/排序记忆 v1）

```jsonc
"mount": [
  { "kind": "pref.load", "key": "order-list.view", "into": "/view", "default": { "status": "todo", "pageSize": 20 } }
],
"events": { "save": [
  { "kind": "pref.save", "key": "order-list.view", "value": { "$expr": "{ status: view.status, pageSize: view.pageSize }", "env": { "view": { "$state": "/view" } } } }
] }
```

- 按 actor 存服务端 `modu_pref`，跨设备可用；服务端不可达时回退浏览器 `localStorage`。
- 团队共享视图未做；列集自动绑定仍未做。

### IF-9 计算列 / 嵌套关系展平

```jsonc
{ "kind": "resource.list", "resource": "modu_app.tasks", "into": "/rows",
  "select": "id,title,department(name),assignees(nickname)",
  "derive": {
    "department_name": { "$expr": "row.department.name", "env": { "row": { "$row": true } } },
    "assignee_names": { "$computed": "pluckJoin", "args": { "rows": { "$state": "/rows" }, "field": "nickname", "sep": "、" } }
  } }
```

- `derive` 每行用 `$row` 求值后并入行对象；适合嵌入关系展平、行内算金额/进度。
- 跨页汇总用 `resource.list.rollup`（服务端 group-by，继承主列表 filter/where，按组回填）；只算当前行集时用 `$computed:"rollup"`。
- FK 单值关系要平铺成列用 `resource.list.join`（服务端 left join）；N:M 用 embed/derive，平铺 join 会复制主行。



### IF-10 批量更新（命令级）

```jsonc
"persist": [
  { "kind": "updateMany", "resource": "modu_app.tasks",
    "rows": "$input.rows", "key": "id",
    "values": { "status": "$item.status", "updated_by": "$actor" } }
]
```

- `rows` 是数组；`$item` 只在单行作用域可见；任一行缺 `key` → `UPDATE_MANY_KEY` 整单回滚。
- 页面多选批量入口未做；页面把选中行拼成 `input.rows` 调命令即可。

### IF-11 页面配方（list-detail v1）

```jsonc
{
  "version": 1, "kind": "recipe", "recipe": "list-detail",
  "id": "task-list-detail", "title": "任务台账", "model": "modu_app.tasks",
  "fields": ["title", "status", "due_date"],
  "formFields": [{ "name": "title", "label": "标题", "required": true }],
  "createCommand": "task.create", "updateCommand": "task.update"
}
```

```bash
modu recipe task-list-detail.recipe.json --out .modu/specs/task-list-detail.json
```

- 编译产物仍是 PageSpec v2，必须过 `validateSpec` 才落盘。
- 搜索：`search: { "field": "title" }` 生成搜索表单 + `where contains`。
- 导入：`ImportButton` 的 `mapping.columns` 做表头映射，`required` 必填预检，`errors` 带行号。
- v1 有 `list-detail`（可配 search）/ `master-detail` / `dashboard`（统计卡+基础图表+单字段筛选）/ `settings`（表单+命令）/ `wizard`（Steps + 每步 DataForm + 最终命令）/ `calendar` / `tree` / `map`（需 GeoJSON）/ `search`（跨资源）。`dashboard` 的图表/筛选器仍是后续。
- 配方可版本化、可 diff、可覆盖；不引入第二套运行时。

## 4. 交付前验收清单（6 问 + 门禁）

人工自检（每页逐条过）：
1. 点每一行、每个行操作按钮，都有明确反应（开抽屉/执行/提示），没有「死的」按钮。
2. 任何写成功后，列表/表格**当场**变化（不是要手动刷新或重进页面）。
3. 失败路径有且只有一条人话提示（不重复、不暴露内部错误码原文）。
4. 每个列表都有空态文案；筛选未选时页面显示提示而不是空表。
5. 每个枚举列显示中文（tag + 颜色），日期/进度/金额按 `render` 词表渲染。
6. 表单留空的非必填字段提交不报错（命令 compute 兜底）。

机械门禁：
```bash
node scripts/modu.mjs validate .modu/specs        # 零错误
node --no-warnings scripts/modu.mjs test <项目>   # 页面/场景用例绿（交互链路可回归）
node modu-server/src/cli.ts check --project <项目>
```

## 5. 机械保障（已落地）

`validateSpec` 对以下「空交互」给出 **warning**（不阻断存量页，引导修正）：

| 编号 | 提示 | 触发 |
|---|---|---|
| W1 | 行操作按钮点了不会发生任何事 | 元素声明了 `props.rowActions` 但没有 `events.rowAction` |
| W2 | Modal/Drawer 永远不会打开 | 元素 `props.open` 缺省（契约缺省 false） |
| W3 | 表单提交没有任何落库动作 | 有 `events.submit` 但动作树里没有 `command.invoke` / `resource.*` 写动作 |
| W4 | 写后重取可能读到旧数据 | 同元素事件树里既有 `command.invoke` 又有未带 `refresh: true` 的 `resource.list` |

配方本身由代码生成，不靠手抄：
- `buildSystemPrompt()`（`packages/core/src/ai/prompt.ts`）与 `catalogPrompt()`（物料目录）→ AI 生成与 MCP `get_skill` 同源；
- `verify:ai` 断言提示词含「默认交互配方」段；`verify:mcp` 断言 skill 含参考实现指针；`verify:authoring` 断言 W1–W4 正反例。

## 6. 非目标（不在配方内，需先提案）

- 拖拽排序、右键菜单、键盘快捷键、动画过渡：spec 词表未提供，走 `submit_requirement` 提案再评审。
- 任意 CSS / 像素级还原设计稿：违反物料契约边界，拒绝。
- 页面内自建数据聚合/循环计算：用 `$computed` 注册函数或 `resource.list` 的 `select`+`group`（服务端），不在 spec 里写循环。

## 7. 与外部 harness 的协作协议

1. **设计先行**（可选）：用户先要「看看样子」→ 用外部设计工作台出 1–2 屏 HTML 原型（含交互说明文字），人确认方向与信息架构。
2. **spec 落地**（必须）：agent 按 §3 配方把确认过的结构落成 PageSpec，走 validate → 提案/应用 → 菜单挂载。
3. **视觉差异**：设计稿与物料的样式差（圆角/密度/配色/品牌）→ 落 `theme.json` 或提物料提案，**不逐页改样式**。
4. **边界一句话**：外部 harness 的产物是**讨论材料**，modu 的产物是**可运行、可回归、可审计的配置**；验收只认后者。
