# 原生工作流运行时（零依赖全量内化 · N 系列）

> 状态：🟡 **N1–N3 已落地（2026-11-29）**：N1 = 定义校验 + 图执行 + 条件边(MBEL) + any/all + approve/reject + 事件落 `modu_rt`；
> N2 = IAM 受派人解析（role/orgUnit/formField/expression）+ HTTP 路由 + 按需加载开关（`MODU_WORKFLOW_NATIVE`）
> + **原生零依赖设计器页**（流程/表单）；**以 kind 插件形式交付**（清单 `contributes` 声明 flow-engine/native + designer，
> Pro 启动器据此注入开关；不声明 = 零存在）；N3 = 校验错误码与引擎对齐（MISSING_START/MULTIPLE_START/DEAD_END/
> UNREACHABLE_NODE/FORWARD_CYCLE/UNKNOWN_EDGE_NODE…）+ 定义发布态状态机（draft→published→deprecated→archived）
> + 实例钉版本 + 迁移 API（待办节点兼容校验）；**N4a**：回退目标/轮次、顺序会签、加签/减签；**N4b**：并行分支+汇合（all/any）、
> 消息等待节点；**N5**：审批超时（remind/escalate/autoApprove/autoReject）+ 业务日历（跳过周末）+ 定时器 worker + `POST timers/run`。
> 门禁 `verify:workflow-native`（72 断言）。**N4c**（子流程/嵌套并行）与 N6 未开工（见 §4）。
>
> 决策（用户 2026-11-29）：**内化 = 在现有框架下零依赖、全量实现 vendored 引擎的能力**——
> 不依赖独立进程 / 独立 Postgres / NestJS；语义住 `modu-server` 进程内，状态落平台自有库（rt 段），
> 表达式用平台 MBEL（与引擎 wasm 对拍 34/34），发起/审批/事件与平台审计同源。

## 1. 目标与边界

| 内化（本系列） | 保留外部 |
| --- | --- |
| 定义校验与版本、图执行（条件/并行/汇合/子流程）、审批任务与动作、受派人解析（目录/角色/组织/表达式/代理）、字段级权限、定时器、消息/信号、集成节点、通知、管理 API | 流程/表单**设计器**（专有 studio，经 API 客户端对接）、工作台 UI（workbench 独立前端，消费契约） |

**神谕（oracle）**：vendored 引擎的 `schemaVersion:"1.0"` 定义格式 + `conformance/` 场景 + `capabilities.md`
A–G 清单。原版引擎树（`workflow-server/`）在 N 系列完成前**保持可运行**，作为对照与回归来源；
完成并过 `verify:workflow` 对照后，引擎服务从部署面移除（树可留作参考/归档）。

## 2. 运行形态（零依赖）

```
modu-server（单进程）
├── wfNative.ts        定义校验 + 图执行解释器（N1 起）
├── rt 段表            modu_rt.wf_definitions / wf_instances / wf_tasks / wf_events（N1 起）
├── MBEL               @modu/core/mbel（同一 wasm 与引擎对拍 34/34）
├── outbox / 定时器    平台既有（modu_outbox / Scheduler）——事件与定时不另起一套
└── IAM/审计           平台既有（受派人解析、权限、审计同源）
```

- 存储：PGlite/PG 由 `MODU_STORAGE_LAYOUT` / `MODU_DSN` 决定（同库三段，B1 已就绪）；
- 无外部服务与额外依赖：不加 NestJS/Kysely/新 DB；rt 表由 `RT_MIGRATIONS` 版本化；
- 引擎树（vendored）不 import 进 modu-server 产物（边界不变）。

## 3. N1 已实现（本批）

| 能力 | 实现 |
| --- | --- |
| 定义校验 | `validateDefinition`：schemaVersion/key/version、节点 id 唯一、单 start、必经 end、边引用存在、**前向环拦截**、可达性 |
| 图执行 | start → 条件节点按边条件（MBEL）选边，default 兜底；approval 建任务；end 完成 |
| 审批 | `any`（第一票推进 + 取消同节点其余待办）/ `all`（全部通过才推进）；approve / reject |
| 受派人 | 解析器注入（user/role/formField/initiator/expression 的统一入口；N2 接 IAM 目录与组织解析） |
| 持久化 | `modu_rt.wf_definitions / wf_instances / wf_tasks / wf_events`（migration v3） |
| 事件 | instance.started / node.entered / tasks.created / task.approved / task.rejected / completed / rejected / failed |
| 门禁 | `verify:workflow-native`（29 断言：条件分支两路、any/all、驳回、非法定义、事件与行核验、IAM 解析、HTTP 路由 e2e、设计器页） |

## 4. 批次路线（每批带退出条件与回滚）

| 批次 | 内容 | 退出条件 |
| --- | --- | --- |
| **N1 ✅** | 定义/图执行/审批/事件（上表） | `verify:workflow-native` 绿 |
| N2 | 受派人解析接 IAM：角色/组织（含下级）/部门负责人链/表单字段/表达式/代理委托；任务认领池 | 目录解析用例全绿（与引擎六类 source 对齐） |
| **N3 ✅** | 校验错误码与引擎对齐 + 定义发布态状态机（非法流转拒）+ 实例钉版本（审批按钉版本）+ 迁移 API（待办节点兼容校验） | `verify:workflow-native` 42 绿（含 draft 不可发起/弃用不可新发/迁移兼容与不兼容两路） |
| **N4a ✅** | 回退目标（rejectTargets + 轮次）/ 顺序会签（sequence）/ 加签减签（含 HTTP） | `verify:workflow-native` 55 绿 |
| **N4b ✅** | 并行分支 + 汇合（all/any，多活跃节点模型 `wf_active_nodes`）；消息等待节点 + `POST instances/:id/messages` 唤醒；校验 INVALID_PARALLEL/INVALID_JOIN | `verify:workflow-native` 65 绿（并行 all 等待另一支/any 合流取消、消息等待→投递→completed、HTTP 端点） |
| **N5 ✅** | 审批超时四动作（remind/escalate/autoApprove/autoReject）+ 业务日历（周末跳过）+ 定时器 worker（`MODU_WORKFLOW_TIMER_INTERVAL_MS`）+ `POST workflow/timers/run` | `verify:workflow-native` 72 绿（四动作各一例、周末跳过、缺 escalateTo 校验） |
| N4c | 子流程（父/子实例）、嵌套并行（父分支链） | 引擎 conformance 子流程场景绿 |
| N5 | 定时器（remind/escalate/autoApprove/autoReject + 业务日历 + 僵死租约）、定时/Webhook 触发、业务日历 | 定时器与触发场景全绿 |
| N6 | 表单/字段级权限/运行时表单模型、集成节点（outbox 重试/熔断/responseMapping）、管理 API（bulk terminate/requeue/归档）、通知/抄送/评论/催办 | `capabilities.md` A–G 逐项打勾；`verify:workflow` 对照跑通后移除引擎服务依赖 |

## 5. 回滚

每批新增表/函数均为**加法**：回滚 = 停用新路由与流程入口，`wf_*` 表保留（数据不删）；
原引擎服务在 N 系列完成前保持可部署，随时切回。


## 6. 设计器迁移（N2 起，N6 升级为画布）

专有 studio（workflow-studio，all rights reserved）**不进仓**；设计器改为**原生零依赖实现**，
随原生引擎按需挂出（`MODU_WORKFLOW_NATIVE=1`）：

| 设计器 | 入口 | 能力 |
| --- | --- | --- |
| 流程设计器（画布 v4） | `GET /api/.../workflow/designers/process` | SVG 画布（零依赖）：边中点"+"插入（审批/条件分支/并行分支/消息/定时/集成/决策/结束）、节点拖拽、**正交连线**、右侧节点配置检查器、自动布局、缩放/平移/适配画布、**小地图**、**多选/框选/复制粘贴**、**撤销重做**、JSON 预览/加载、校验问题面板、**运行态着色**（当前/已完成/驳回，数据来自 `tasksAll`）、发布/弃用/归档、发起与待办审批——全部调原生工作流 API |
| 表单设计器（v2） | `GET /api/.../workflow/designers/form` | 字段编辑（name/label/type/required/placeholder + number 的 min/max + text/textarea 的 maxLength + select 的 options）+ 实时预览 + **节点字段权限视角**（按定义的 `fieldPermissions` 显示只读/可写/隐藏）+ 从定义载入 / 保存 formSpec 到定义（运行时按 required/type/min/max/maxLength/options 校验） |

设计器产物落定义：`layout`（画布坐标，仅 UI 用途）与 `formSpec`（运行时表单 schema）随定义一起
保存/版本化；N6 起 formSpec 在发起时被运行时校验。

**以 kind 插件形式交付**（验证 kind 通用性/简洁性）：
```json
{ "contributes": [
  { "face": "flow-engine", "kind": "native", "capabilities": ["start","complete"] },
  { "face": "designer", "kind": "process", "title": "流程设计器",
    "endpoint": "http://<modu>/api/app/<id>/workflow/designers/process", "capabilities": ["process"] },
  { "face": "designer", "kind": "form", "endpoint": "http://<modu>/api/app/<id>/workflow/designers/form", "capabilities": ["form"] }
] }
```
同一份清单、同一套校验/装载/生命周期，同时承载数据源 kind、流程引擎面、设计器面——kind 插件的通用性；
声明里只写"端点/能力"，无专用接线代码——简洁性。Pro 启动器据 `flow-engine/native` 声明注入
`MODU_WORKFLOW_NATIVE=1`；不声明 → 路由 404（零存在）。


### 6.1 画布交互借鉴（oct-edge-functions）

原生画布第二版借鉴了 `oct-edge-functions/web/src/designer/graphOps.ts` 的**图操作 + 边插入**交互
（不在依赖上收编 AntV X6，只借语义与交互，保持零依赖）：

- `designer/graph-ops.js`（纯函数、可单测）：`insertInline`（边上插节点）、`insertExclusive`
  （条件边 + default 边的隐式 XOR）、`insertParallel`（parallel + 克隆分支 + join）、
  `appendBranch` / `collapseParallel`（加分支 / 折叠分支并旁路孤立 join）、`layeredLayout`
  （Kahn 拓扑分层布局，替代 dagre）。
- 页面对应：边中点"+"插入菜单、右侧节点配置检查器、自动布局 + 适配画布、滚轮缩放/空白平移、
  JSON 预览/加载、校验问题面板（错误按 `；` 分行）。
- 门禁：`verify:workflow-native` 7p 段直接 import `graph-ops.js` 验证六个操作与布局产物，
  并用运行时 `validateDefinition` 校验产物（插入/并行的图必须可直接保存）。
- 画布 v4（X6 类交互的零依赖等价）：正交折线 + 小地图视口、Shift 框选/多选、Ctrl+C/V 复制粘贴、
  Ctrl+Z/Y 撤销重做（快照栈）、运行态节点着色（`GET instance` 的 `tasksAll` + `current_node` + 驳回事件）；
  门禁断言 `tasksAll` 返回已处理任务，设计器页面标记覆盖 minimap/撤销/粘贴。
- **PageSpec 编排入口（FlowDesigner 物料）**：`packages/core/src/spec/contracts/flowDesigner.ts`
  （category=business，props: src/title/height/allowDomains/auth，events: ready/error）+
  `packages/core/src/spec/materials/flowDesigner.tsx`（iframe + 受控宿主桥，与 Embed 同一套协议）；
  设计器页面支持 `?def=<key>`（从服务端载入定义）与 `?readonly=1`（只读嵌入），作为物料嵌入时上报
  `oct-modu-embed:ready` / `oct-modu-embed:height`。`verify:authoring` 6b 段断言：物料注册、
  合法 spec、缺 src / 通配 origin / 越界高度拒绝、未声明事件告警。
- **表单分区（sections）**：`WfFormSpec` 新增 `sections`（id/title/fields），运行时校验拒绝重复分区 id / 引用不存在字段 /
  字段跨多个分区；表单设计器可增删分区并编辑标题与字段列表，预览按分区渲染、未分组字段落到"其他"；
  分区不影响 `validateFormData`（表单数据校验与分区正交）。
- **历史版本不可覆盖（服务端）**：存在更新版本的已发布定义不可再被导入覆盖（`WF_DEFINITION_IMMUTABLE`，draft 豁免）；
  设计器在只读历史版本上提供「另存新版本」（建议 patch+1，保存后成为新版本）。
- **版本切换（历史只读）**：头部版本下拉由 `GET definitions?key=` 填充；切到非最新 published 版本时禁用
  保存/发布/弃用/归档/发起并标注"历史版本只读"（防止静默改写已发布版本体），切回最新版本恢复编辑。
- **保存失败也结构化**：导入（保存）失败时 422 响应同时带 `problems[{code,message,nodeId}]`，设计器保存失败与
  「验证」共用同一问题列表与点击定位。
- **检查器不改数据**：打开节点检查器不再因"查看"写入默认 config（修掉"点一下缺审批人节点就被自动补上审批人"
  的静默修复）；只有实际编辑控件才写回定义。
- **问题面板筛选**：按 全部/节点/连线/其他 过滤（与画布标记、检查器内联共用 `state.problems`）。
- **画布问题标记**：问题节点显示红色虚线边框 + 右下角计数角标；问题连线红色虚线；实时校验/手动校验/保存失败
  都会刷新标记（与问题列表、检查器内联提示同一份 `state.problems`）。
- **边级问题**：`WfProblem` 增加 `edgeId`（重复边/悬空引用等），设计器问题列表点击可定位连线
  （平移画布 + 选中边），边检查器顶部同样内联显示该边问题。
- **检查器内联问题**：实时/手动校验的 `problems` 按 `nodeId` 聚合，选中节点时在检查器顶部显示
  `⚠ [CODE] message`（当前节点的全部问题），不需要在左侧列表里对照。
- **实时校验（防抖）**：任何编辑（插入/删除/拖拽/检查器/撤销重做）后 650ms 防抖调用纯校验端点，
  面板显示"实时校验通过"或可点击的问题列表，并用序号只采纳最后一次结果（避免乱序覆盖）。
- **问题可定位**：`WfProblem` 增加 `nodeId`（节点级问题带归属节点），校验端点原样返回；设计器问题列表可点击
  定位并选中节点（平移画布 + 打开检查器）。
- **纯校验端点**：`POST workflow/definitions/validate`（不落库，返回结构化 `problems[{code,message}]`，合法 200 / 非法 422），
  供 CI/工具链与设计器「验证」按钮共用；设计器「验证」不再隐式保存。
- **头部撤销/重做按钮**：与 Ctrl+Z/Y 同一快照栈。
- **定义清单搜索/筛选/分页**：`GET definitions?q=&status=&limit=&offset=`（key/名称 ilike、状态过滤、分页 ≤200）；
  设计器头部搜索框（300ms 防抖）与状态下拉，选择后载入定义。
- **流程 ⇄ 表单互跳（双向）**：流程设计器「表单设计」新窗口打开表单设计器并携带 `?def=&version=`，表单页自动填入
  key/版本并载入定义；表单设计器「流程设计」反向跳回流程设计器（同样携带 `def/version`）。
- **PageSpec 内真实渲染（里程碑）**：`scripts/verify-flowdesigner-pagespec.mjs` 用真实 PageSpec 预览运行时
  （workbench `preview.html` + 驾驶舱 `modu:preview-ready`/`modu:preview-spec` 握手）渲染 FlowDesigner 物料，
  断言设计器 iframe 加载且画布节点/连线可见；截图 `design/designer-screenshots/flowdesigner-pagespec.png`。
  依赖 workbench 构建产物（`npm run build -w modu-workbench`），手动运行、不进 verify:all。
- **模板新建**：头部「新建流程」提供 3 个内置模板（费用审批/请假审批/合同会签——后者演示并行+汇合），
  另加载**项目模板** `.modu/workflow-templates/*.json`（团队共享；坏文件就地报错不入卡）；选择后填新 key 即保存并载入，
  画布自动分层布局。设计器「存为模板」把当前定义快照写入该目录（`POST workflow/templates`，已存在需 overwrite；
  定义先过校验、文件名按 key 白名单、原子写）；项目模板卡片支持删除（`DELETE workflow/templates/:key`，key 白名单、
  缺失报 `WF_TEMPLATE_MISSING`）。
- **导出 / 另存**：头部「导出 JSON」下载 `<key>@<version>.json`；「另存为新定义」把当前定义复制成新 key/版本
  （新流程复用旧流程的起点），保存后切换为副本并刷新清单。
- **打开定义（清单选择）**：`GET workflow/definitions`（key/version/status/name）供设计器头部「打开定义」下拉；
  `GET workflow/definitions/:key?version=` 支持按版本读取；切换后清空选中/运行态/回放并 fitView。
- **引擎定义导入**：`POST workflow/definitions/import-engine`（`modu-server/src/wfEngineImport.ts`）把 vendored 引擎
  `schemaVersion 1.0` 定义映射为原生定义（单 assignee→assignees、claimPool→claimGroup、cc 节点合并到前驱审批
  config.cc 并重连边、rejectTargets 过滤非审批目标），可同时传引擎 `form`（jsonSchema + uiSchema）映射为
  `formSpec`（widget/required/min/max/maxLength/enum→options、uiSchema sections→sections；缺选项的 select 降级 text 并告警）；
  settings 已知项（**initiatorRoles / allowWithdraw / withdrawPolicy(always)**、businessCalendar、triggers webhook/schedule，
  非法触发类型与未知策略丢弃并告警）映射，未知项逐条告警；
  产物再走 `validateDefinition`；
  `verify:workflow-native` 7u 段直接导入全部引擎 conformance 定义（12 份，0 结构性问题）。设计器头部
  「导入引擎定义」选 JSON 文件 → 调该端点 → 映射结果载入画布（标注"未保存"，提示逐条进日志，保存后落库）。
- **发起人角色限制**：`settings.initiatorRoles`（引擎 initiatorRoles 映射）——非空时发起需发起人角色码命中
  （IAM 快照查询；`system:*` 不受限），否则 `WF_INITIATOR_FORBIDDEN`。
- **流程设置面板**：设计器「流程设置」编辑发起角色（initiatorRoles）、允许撤回（allowWithdraw）、业务日历
  （businessCalendar），应用后触发实时校验、保存落库。
- **撤回开关**：`settings.allowWithdraw`（引擎同名字段映射，缺省允许）——为 false 时发起人撤回被拒
  （`WF_WITHDRAW_DISABLED`）；`withdrawPolicy` 当前仅支持 `always`（其它值校验拒绝）。
- **事件时间线**：实例面板「事件」把实例全部事件（类型/时间/操作者）按行列出，供审计与排障
  （与回放、步骤详情互补）；可按 **全部/实例/任务/其它** 过滤（事件名重叠时以包含判定，如 `instance.tasks.created` 归任务类）。
- **加签 / 减签**：实例面板「加签」（给当前审批加签某用户，`POST add-signatory`）与「减签」（取消某个待办任务，
  `POST remove-signatory`，提示当前待办列表），成功刷新实例。
- **实例评论**：实例面板「加评论」调 `POST workflow/instances/:id/comments`（decide 权限），成功后刷新实例，
  评论进入事件时间线（回放/详情可见）。
- **撤回实例**：实例面板「撤回实例」以发起人身份撤回当前实例（可填原因），成功刷新运行态；失败如实显示错误。
  撤回可用性由**服务端**在实例详情返回 `withdrawable {allowed, reason}`（非发起人/已结束/定义禁止撤回），设计器据此
  禁用按钮并展示原因——不在前端复制一套规则。
- **待办分页**：`GET workflow/tasks` 支持 `limit`（≤200）/`offset`，供待办中心分页拉取；设计器「我的待办」每页 20 条，
  满页时显示「加载更多」（追加下一页，失败如实报错）。
- **待办聚合 API**：`GET workflow/tasks?assignee=&status=&limit=`（跨实例 join，返回 businessKey/definitionKey；
  缺省 assignee = 当前 actor，缺省 status = pending），供应用侧"我的待办"中心消费；设计器实例面板「我的待办」
  按钮消费该端点（可填待办人查看他人待办、可按"当前定义"过滤、可选状态 pending/approved/rejected/all；
  `status=all` 表示不过滤状态；点击行打开对应实例并加载运行态/回放）。
- **实例面板（按定义反查 + 批量终止）**：`GET workflow/instances?definitionKey=...&status=...` 列表（状态 + businessKey），
  设计器「实例列表」点击任一行切换当前实例并加载运行态着色 + 回放；状态过滤下拉；勾选行后「批量终止」
  （`POST terminate-bulk`，显示成功数并刷新列表）。`listInstances` 新增 definitionKey 过滤。
- **运行态回放**：`GET instance` 的事件流（`instance.node.entered`）构建时间轴，实例面板提供滑杆与 ←/→
  逐步回放：已走过的节点标绿、当前步节点虚线橙环高亮，标签显示"回放 N/M · nodeId"，下方详情显示
  节点名/类型/审批人/任务状态/操作人（由 tasksAll 与 task.* 事件回填）；E2E 23 断言覆盖回放切换与详情。
- **决策表规则接入条件构建器**：规则卡片直接由字段/算子/值生成 MBEL 条件（与边检查器共用
  `createConditionBuilder`），手写条件仍可编辑；
- **表单设计器字段排序**：字段卡可拖拽（HTML5 drag）或用 ↑/↓ 调整顺序，顺序即 `formSpec.fields` 顺序
  （预览与运行时校验同序）。
- **决策表编辑器**：`designer/decision-table-ops.js`（纯函数：`parseOutputs`/`formatOutputs` 支持字面量与 `=expr` MBEL 输出、
  `makeRule`/`syncOutputs`/`validateTableModel`）；画布顶部「决策表」与决策节点检查器「编辑决策表」打开表格编辑器：
  表 id / hitPolicy（first/unique）/ 规则（MBEL 条件 + 键=值输出，`=expr` 为表达式），保存前结构校验，产物即
  `definition.decisionTables`；`verify:workflow-native` 7s 段 6 断言（字面量/表达式/往返/汇总/校验/运行时校验通过）。
- **条件构建器**：`designer/condition-builder.js`（纯函数：`buildCondition` / `parseCondition` / `listFormFields`，
  字段名与算子白名单校验、字符串 MBEL 转义、数字/布尔字面量）；边检查器提供"字段 + 算子 + 值（文本/数字/布尔）→ 生成条件"，
  已有简单比较式可回填编辑；复杂表达式仍走 MBEL 手写。`verify:workflow-native` 7r 段 6 断言（生成/转义/非法拒绝/回填/复杂式不硬解析）。
- **表单约束（v2）**：`WfFormField` 增加 `min/max/maxLength/options/placeholder`；`validateFormData` 在发起/提交草稿时校验
  数字范围、字符串长度、select 选项；formSpec 结构校验拒绝 select 缺 options、min>max、maxLength 非正整数。
  `verify:workflow-native` 7q 段 9 断言覆盖（含"违反 min 的发起 → WF_FORM_INVALID"运行时同源）。
- **语义事件回传闭环**：桥协议新增 `oct-modu-embed:event`（子→宿主 `{name, payload}`，纯函数
  `readEmbedEvent` 校验形状）；设计器保存/发布成功后回传 `saved({key, version, action})`，
  `FlowDesigner` 物料按契约 `emit`，页面即可用 `events.saved` 编排
  （如 `resource.invalidate` / `state.set`）。契约只声明 `ready/saved/error`，未声明事件在校验期告警。
- 画布 v5：**边检查器**（选中边编辑 MBEL 条件 / default 标记 / 删边）、**真机 E2E**
  （`scripts/verify-designer-e2e.mjs`，**15 断言**：起 serve → 浏览器保存/发起/审批/刷新断言运行态绿勾 →
  决策表经构建器编辑并保存到定义 → 表单设计器载入/保存 formSpec → iframe 嵌入保存时父页面收到
  `oct-modu-embed:event(saved)` → `?def=` 深链载入；截图 `design/designer-screenshots/designer-runstate.png`）；设计器静态模块由
  `GET /api/.../workflow/designers/graph-ops.js` 提供（白名单），本地开发 `MODU_AUTH_DISABLED=1` 时外壳页可匿名加载，
  页面 API 可用 `localStorage['modu-actor']` 注入开发态 actor（生产走 cookie/JWT）。
