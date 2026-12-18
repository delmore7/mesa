# modu 项目与 DSL 完整指南

> 本文回答四个问题：**这个平台是什么？DSL 有哪几份？复杂业务怎么用 DSL 描述？一个业务场景怎么一步步落地？**
> 规范以 [AGENTS.md](../AGENTS.md)（纲领）为准；需求细节在 [docs/requirements/](requirements/README.md)；
> 边改边学的练习在 [handbook.md](handbook.md) 与 `examples/` 的八个案例（`.modu/specs/*.json` 就是可读的真实 spec）。
> 文中所有 DSL 形状都以代码为权威：页面层 `packages/core/src/spec/types.ts`，业务逻辑层 `packages/core/src/logic/types.ts`，
> 求值语义 `packages/core/src/spec/expr.ts`、`packages/core/src/mbel/`、`packages/core/src/logic/`。

---

## 目录

- [第一部分 · 平台全景](#第一部分--平台全景)
- [第二部分 · DSL 总览：五份 spec 描述一个业务系统](#第二部分--dsl-总览五份-spec-描述一个业务系统)
- [第三部分 · PageSpec v2（页面 DSL）](#第三部分--pagespec-v2页面-dsl)
- [第四部分 · 业务逻辑层 DSL（描述复杂业务）](#第四部分--业务逻辑层-dsl描述复杂业务)
- [第五部分 · 落地业务场景（端到端）](#第五部分--落地业务场景端到端)
- [第六部分 · 治理、验证与常见陷阱](#第六部分--治理验证与常见陷阱)
- [第七部分 · 文档地图](#第七部分--文档地图)

---

# 第一部分 · 平台全景

## 1.1 一句话定位

**modu 是低代码业务平台：自有骨架 + 数据源驱动生成 + 外部集成。**

它有自己的用户、角色、组织、权限、数据存储（L1 骨架）；在骨架上接入各种数据源——
有 schema 的自动读、没 schema 的人工定义——快速长出管理界面（L2 数据源生成）；
并把外部的 BI、工作流等系统集成进来（L3 集成）。它不是只读看板，也不是页面生成器。

## 1.2 三层 × 三端

| 层 | 内容 | 原则 |
|---|---|---|
| **L1 平台骨架** | 用户 · 角色 · 组织 · 菜单 · 数据权限 · 数据存储 | 独立、自有、可读写 |
| **L2 数据源生成** | 接入 → schema（自动/人工）→ 生成管理界面 + 业务逻辑 | 平台核心价值 |
| **L3 外部集成** | BI · 工作流 · 其他系统（界面/数据/事件） | 可选、可插拔 |

| 端 | 目录 | 职责 | 准入 |
|---|---|---|---|
| ~~studio~~ | ~~`modu-studio`~~ | 已于 2026-11-01 删除（headless）：编排走 MCP，管理走 `modu admin iam` | — |
| **server** | `modu-server` | 认证 · 权限 · 数据源代理 · 命令执行 · 审计 · 集成 | — |
| **workbench** | `modu-workbench` | 业务页面 · 工作台 · 个人中心 · 嵌入 | 普通身份 |

对 DSL 而言分工是一句话：**spec 在生产侧写（文件 / AI / MCP 提案）、权威执行在 server、呈现在 workbench**；
`packages/core` 不是第四端，是共享源码库（DSL 类型、校验器、求值内核，三端复用同一份）。

## 1.3 一切产物都是 spec（铁律 4）

页面、规则、状态机、命令、集成、菜单、数据源定义——一律是**可序列化、可版本化、可 diff 的 JSON 配置**，
不是只有 UI 能懂的状态，更不是生成的业务代码。任何产物进系统都要过同一道闸门：

```
校验（validateSpec / validateLogic / modu check）
   ↓
diff（改了什么，给人评审）
   ↓
应用（只写 modu 自有存储，绝不写入任何数据源）
```

这个性质带来四个直接收益：**能进 git 评审、能被 AI 安全生成（AI 产物同样是 spec，永远停在提案）、
能被 CLI/CI 机器校验（退出码即门禁）、能回滚**。

## 1.4 配置存哪里

| 产物 | 浏览器模式（`oct-modu:<appId>:<name>:v1`） | 项目模式（项目目录） |
|---|---|---|
| 页面 | `pages:v1` | `.modu/` 下的 spec 文件 |
| 规则 | `rules:v1` | `.modu/rules.json` |
| 状态机 | `machines:v1` | `.modu/machines.json` |
| 命令 | `commands:v1` | `.modu/commands.json` |
| 集成 | `integrations:v1` | `.modu/integrations.json` |
| 数据源定义 | `datasources:v1` | 项目自有配置 |
| **参数（阈值/税率等）** | **业务表 `modu_param`，不是配置**（见 §4.9） | 同左 |

两条铁律贯穿始终：**① 配置只存 modu 自有存储，绝不写入任何接入数据源；
② 接入数据源默认只读，写入必须走受控通道**（详见第六部分）。

---

# 第二部分 · DSL 总览：五份 spec 描述一个业务系统

modu 的 DSL 不是一种语言，而是**职责分明的一组 JSON 契约**。
一个业务系统 = 一组页面 + 四份逻辑配置 + 一张参数表：

| DSL | 回答的问题 | 权威类型 | 谁生产（典型） |
|---|---|---|---|
| **PageSpec v2** | 这个页面长什么样、数据从哪来、交互触发什么 | `spec/types.ts` | 手写 `.modu/specs/*.json` / AI 生成 / MCP 提案 / 外部引擎编译 |
| **RuleSpec**（规则） | 这行数据合不合格、这个值怎么算 | `logic/types.ts` | 实施配置 |
| **StateMachineSpec**（状态机） | 这张单现在能做什么、谁能把它推进到哪 | `logic/types.ts` | 实施配置 |
| **CommandSpec**（命令） | 一次写库的完整用例（校验/计算/决策/落库/副作用） | `logic/types.ts` | 实施配置 + 平台/开发填代码插件 |
| **IntegrationSpec**（集成） | 调哪个外部系统、怎么认证、超时重试多少 | `logic/types.ts` | 实施配置 |
| （参数表 `modu_param`） | 这个项目的阈值/税率/班次是多少 | 业务表 | 客户管理员在界面改，**不发版** |

它们如何协作（一张图看懂读写两条链路）：

```
【读】页面挂载/联动
  PageSpec action(resource.list/get) ──▶ 数据源 provider（只读 GET）
        └─ 写入状态(/path) ──▶ 组件经 $state/$signal 读取 ──▶ 渲染
              └─ 需要「判断/算值」时：$expr / 规则求值（MBEL wasm，只吃 JSON env，与数据源无关）

【写】任何来源（界面 / 导入 / 外部 API / 定时）
  command.invoke("xxx") 或 POST /api/cmd/xxx
        ──▶ server 命令执行器：权限 → 幂等 → 插槽管道 → 事务落库 → 审计 + outbox
        ──▶ 页面拿到 { ok, data?, error? } 写回状态、刷新
```

**分工边界**（第四部分展开）：PageSpec 管「呈现与交互」，**永远不用它拼业务流程**——
页面里用 `sequence` 串多个写动作是反模式；一切写库走 CommandSpec，
一切「能不能过」的判断走 RuleSpec / 插槽 validate，一切「能做什么」的约束走 StateMachineSpec。

---

# 第三部分 · PageSpec v2（页面 DSL）

## 3.1 心智模型

```
① 数据源     PostgREST / REST / mock …         ← 只读输入（写走命令，见第四部分）
② 页面 spec  elements + 动作 + 联动             ← 扁平、可 diff、可校验
③ 物料       可复用组件 + 契约（props/事件/插槽）
④ 运行时     解释 spec：状态、取数、事件、watch
```

**页面是数据，不是代码**——所以它能被生成、被 diff、被回滚、被 AI 安全修改。
数据流只有一条：动作取数 → 写状态（JSON-Pointer）→ 组件经表达式读取 → 渲染 → 状态变化触发 watch 联动。

## 3.2 顶层结构与元素

```jsonc
{
  "version": 2,
  "id": "org-workbench",          // 稳定 id：文件名、状态隔离键；路由由 menus.json 的 path 定
  "title": "组织架构工作台",
  "app": "org",                   // 归属应用（省略 = 所有应用可见）
  "group": "业务页面",             // 侧边栏分组
  "description": "…",             // 给人和 AI 看的意图说明
  "state": { "/orgs": [], "/selected": null },  // 初始状态（显式声明表达式引用的路径）
  "root": "root",                 // 根元素 id
  "elements": { "…": { "…": "…" } },  // 扁平 map：id -> 元素
  "signals": { "…": { "…": "…" } }    // 命名信号（可选，见 §3.6）
}
```

**元素（ElementSpec）是扁平的**：`elements` 是 `id → 元素` 的 map，父子关系只存 id 引用（`children`/`slots`），
不是嵌套树。这带来增量 patch 友好、diff 稳定（可进 git 评审）、跨组件引用不受嵌套深度限制三个收益。

| 字段 | 说明 |
|---|---|
| `type` | **物料名**（必须已在 catalog 注册） |
| `props` | 物料属性；值可以是字面量或**值表达式** |
| `children` / `slots` | 默认插槽 / 具名插槽的子元素 **id 列表** |
| `mount` | 动作或动作数组，**首次挂载跑一次**（初始取数） |
| `watch` | `{ "/path": 动作或数组 }`，被监听状态**值变化**时触发（声明式联动） |
| `events` | `{ "事件名": 动作或数组 }`，组件抛事件时触发（用户交互） |
| `when` / `visible` | 条件可见（单条件 / 全部为真才渲染） |
| `note` | 备注，不参与渲染——写给人和 AI 看的设计意图 |

## 3.3 值表达式：管道与计算的分工

表达式刻意保持**小且可静态分析**（不做任意 JS）。所有算子：

| 写法 | 语义 | 求值者 |
|---|---|---|
| `"字面量"` | 原样使用 | — |
| `{ "$state": "/selection/orgId", "$default": x }` | 读状态（JSON-Pointer，支持数组下标） | 管道 |
| `{ "$signal": "orgId", "$default": x }` | 读命名信号（编译期落到 `/__signals/<名>`） | 管道 |
| `{ "$event": "record" }` | 读事件载荷字段（仅事件动作内；`"$event":"."` 取整个载荷） | 管道 |
| `{ "$template": "共 ${/total} 条" }` | 模板插值（只支持 `/path`） | 管道 |
| `{ "$computed": "count", "args": { … } }` | 调用注册的**纯函数** | 管道 |
| `{ "$expr": "row.cod > params.cod", "env": { "row": {…}, "params": {…} } }` | **MBEL 计算**（比较/逻辑/聚合） | wasm 内核 |
| `{ "$cond": e, "$then": a, "$else": b }` | 条件取值（**存量兼容**，新配置一律用 `$expr` 的三元 `a ? b : c`） | 管道 |

三条硬规则（校验期与运行期双重强制，曾出过「算子拼错恒为真」的生产事故模板）：

1. **未知 `$` 键一律报错**（`$stat` 拼错不允许静默返回对象）；
2. **一个表达式只能有一个主算子**，修饰键（`$default`/`$then`/`$else`/`env`）只能跟着自己的主算子出现；
3. **`$expr` 的 `env` 必填且显式**——env 的值本身是值表达式（管道先跑、计算后跑，单向依赖），
   不允许把整棵状态树隐式塞进求值环境，否则静态引用分析形同虚设。

内置 `$computed` 纯函数（`spec/expr.ts` 注册，可扩展）：

| 名称 | 参数 | 用途 |
|---|---|---|
| `count` | `value` | 数组长度 |
| `countWhere` | `rows, field, value` | 按字段等于某值计数（统计卡） |
| `filterRows` | `rows, field, eq/from/to` | 客户端过滤（多条件 AND；空条件跳过） |
| `splitColumns` | `rows, sep, keys` | 把「一行一条、字段用分隔符拼起来」的字符串数组摊成对象数组，供 DataTable 直出表格（如「点位 \| 项目 \| 频次 \| 限值」） |
| `dayEnd` | `value` | 日期补到当日末尾（区间上界防漏当天） |
| `numberSample` | `template, at?` | 号码模板预览：`SP-YYYYMMDD-###` → `SP-20261112-001`。与命令发号共用 `logic/numbering.ts` 的同一个渲染函数，示例号不会与实际发号不一致 |
| `pluck` / `pluckJoin` / `pick` | `rows/field…` | 取列 / 拼层级路径 / 取单字段 |
| `add` / `join` / `upper` / `formatDate` | — | 算术 / 拼接 / 大写 / 格式化 |
| `dateAdd` / `dateDiff` | `from, days?/months?` / `from, to` | 日期加减（`YYYY-MM-DD`）/ 天数差（甘特改期、逾期判断） |
| `rollup` | `rows, by?, field?, agg?, as?` | 当前行集按组汇总（sum/count/avg/min/max）并回填每行，供列表显示「项目合计/任务数」 |

需要比较、逻辑、聚合时不要堆 `$computed`——**用 `$expr` 写 MBEL**（语法见 §4.2）。

## 3.4 动作（ActionSpec）全表

| `kind` | 关键参数 | 说明 |
|---|---|---|
| `state.set` | `path`, `value` | 写状态（值可表达式） |
| `state.merge` | `path`, `value` | 合并对象到某路径 |
| `state.reset` | `path?` | 重置某路径；不传则回到 spec 初始状态 |
| `resource.list` | `resource`, `dataSource?`, `filter?`, `where?`, `sort?`, `select?`, `derive?`, `pageSize?`, `currentPage?`, `into`, `totalInto?`, `loadingInto?`, `allowUnsetFilters?`, `cursorFrom?`, `cursorInto?` | 取列表 → 写状态；`derive` 用 `$row` 逐行算/展平 |
| `resource.get` | `resource`, `id`, `into`, `loadingInto?` | 取单条 → 写状态 |
| `navigate` | `to`, `external?` | 路由跳转 / 新窗口 |
| `notify` | `type`, `message` | 弹提示 |
| `if` | `when`, `then[]`, `else?[]` | 条件分支（v2.3；校验器递归检查） |
| `sequence` | `actions[]` | 顺序执行（**只用于读侧组合；拼多个写动作是反模式，会被校验告警**） |
| `resource.create` / `resource.update` / `resource.delete` | `values` / `id` | **受控写动作**（v2.3）：见下方写门禁 |
| `command.invoke` | `command`, `input?`, `into?`, `loadingInto?` | 调用业务命令（写用例的**唯一正规入口**，第四部分） |
| `pref.load` / `pref.save` | `key`, `into` / `value` | 个人视图记忆（服务端 modu_pref；不可达回退 localStorage） |
| `resource.invalidate` | `resource`, `dataSource?` | 让同资源 list/one 查询失效（写后刷新；写动作成功时同资源已自动失效） |
| `resource.export` | `rows`, `filename?`, `columns?`, `into?` | 当前行集导出 CSV（浏览器下载；`into` 写字符串供测试/预览） |

**保存视图 / 计算列 / 平铺投影**：

```jsonc
// 打开：恢复上次的筛选与排序
{ "kind": "pref.load", "key": "order-list.view", "into": "/view",
  "default": { "status": "todo", "pageSize": 20 } },
{ "kind": "pref.save", "key": "order-list.view", "value": { "$state": "/view" } }

// 逐行计算/展平：select 里的嵌套关系 → 平铺列
{ "kind": "resource.list", "resource": "modu_app.tasks", "into": "/rows",
  "select": "id,title,department(name)",
  "derive": { "department_name": { "$expr": "row.department.name", "env": { "row": { "$row": true } } } } }
```

`pref.*` 按 actor 存服务端（`modu_pref`），跨设备可用；服务端不可达时回退本地。`derive` 是客户端展平，不替代 SQL `left join`。

平铺关系投影（FK 单值）用 `resource.list.join`（服务端 left join，目标先投影成别名防撞名）：

```jsonc
{ "kind": "resource.list", "resource": "modu_app.employee", "into": "/rows",
  "select": "name", "join": [{ "relation": "department", "field": "name", "as": "department_name" }] }
```

N:M 不适用（会复制主行）；平铺列不能过滤/排序。

服务端跨页汇总用 `resource.list.rollup`（继承主列表 filter/where）：

```jsonc
{ "kind": "resource.list", "resource": "modu_app.tasks", "into": "/rows",
  "rollup": { "by": "project_id", "select": "project_id,amount(sum)",
              "valueField": "amount_sum", "into": "project_total" } }
```


**文案词典（P2 i18n v1）**：页面可声明 `labels`，用 `$t` 取：

```jsonc
"labels": { "task.title": "任务", "common.save": "保存" },
"props": { "text": { "$t": "task.title", "default": "任务" } }
```

未命中回落到 `default`，再回落 key。项目级 `.modu/i18n.json` 会在启动时并入每页 `labels`（页面 labels 优先）；模型/列 label 的 key 自动解析仍未做。

**表尾汇总 / 导出**：

```jsonc
{ "type": "DataTable", "props": {
  "rows": { "$state": "/rows" }, "columns": ["amount", "status"],
  "columnStyle": { "amount": { "render": "currency", "currency": "CNY" } },
  "summary": [{ "field": "amount", "agg": "sum", "precision": 2 }]
} },
{ "kind": "resource.export", "rows": { "$state": "/rows" }, "filename": "orders.csv" }
```

`summary` 是客户端当前行集口径；跨页合计用 `resource.list.rollup`。

**两个安全默认**：

1. **filter 未就绪就跳过整次查询**：任一 `filter` 求值为 `null/undefined/""` 时，本次 `resource.list` 直接跳过——
   避免「还没选组织就把全表拉下来」。确需无条件查询时显式写 `"allowUnsetFilters": true`。

   **结构化过滤 `where`（P1）**：`filter` 是等值简写；需要算子时写
   `where: [{ "field": "status", "op": "in", "value": ["todo", "doing"] }]`。
   算子白名单：`eq/neq/gt/gte/lt/lte/in/contains/startsWith/isNull`；`in` 的 value 必须是数组，`isNull` 不需要 value。
   未就绪语义与 `filter` 相同（任一值 `null/undefined/""` 跳过整次查询）。
   同字段多条件会合并成服务端 `and=(...)` 组（AND，不静默变 OR）。
   **关系过滤（join filter v1）**：`where: [{ "relation": "department", "field": "name", "op": "eq", "value": "平台部" }]`
   会编译成 EXISTS 子查询；FK 与 `manyToMany` 都支持，目标资源的读权限/数据范围/字段策略先判。
   计算列在模型里声明 `computed: { expr: "row.qty * row.price" }`：读时求值、不建物理列、写入拒绝；不能按它过滤/排序。
关系排序写 `sort: [{ "relation": "department", "field": "org_id", "order": "asc" }]`，服务端编译成标量子查询（M2M 用 min/max）；与键集游标互斥。
   v1 限制：只做过滤/排序，不做跨表投影；`in` 的值不能含逗号/双引号。
2. **watch 级联有最大深度（默认 8）**，防止动作互相触发成环。

**写门禁（第 0 层，v2.3）**：`resource.create/update/delete` 与命令在**发起任何请求之前**校验
数据源是否在运行时可写白名单——当前白名单 `WRITABLE_DATA_SOURCE_KINDS = { mock, pglite, proxy }`。
真实数据源上的写动作快速失败并给出可读错误；workbench 不注入白名单回调 → 一律拒绝。
`DataForm` 物料只负责采集字段值并抛 `submit` 事件（payload: `values`），本身不发请求。

**游标分页（深翻页的正解，替代 `currentPage`）**：`offset` 付的是「先扫掉前面那些行再丢掉」的钱，
十万行表翻到中点实测 P50 19.0ms；游标只读这一页（同一深度、同一批行 P50 **11.7ms**，且与深度无关）。
数字口径与复现方式见 [deployment.md](requirements/deployment.md) §容量口径 → §聚合、总数与翻页。页面里两个键就够：

```jsonc
{ "kind": "resource.list", "resource": "sale", "sort": [{ "field": "seq", "order": "asc" }],
  "pageSize": 50, "into": "/rows",
  "cursorFrom": "/cursor", "cursorInto": "/cursor" }
```

- `cursorFrom` 求值为 `null`/未设置 → 读第一页；点「下一页」= 再跑一次这个动作，游标自己往前滚；
  求值为 `""`（服务端说到底了）→ **不发请求**（当成没游标就等于「点下一页回到第一页」，且永远停不下来）；
- 服务端用 `x-modu-next-cursor` 头回三种状态，**不能折成两种**：有 token = 还有下一页；空串 = 到底了（按钮该置灰）；
  **头里没有这个键** = 这条通道发不出游标（外部上游、或 `select` 没带全部排序列）——那是「不知道」，不是「到底」，
  状态里写 `null`，页面照常按 `range` 读第一页，不会被钉死在空表上；
- 游标绑定发出它的那串排序键：换 `sort` 等于换队列，服务端直接 `CURSOR_MISMATCH` 报错，不会静默跳到别的行；
- 带了游标就不再发 `range`/`offset`（互斥，`PAGING_CONFLICT`），但**总数照问**：游标只改「取哪些行」，不改「符合条件的一共多少行」。

**取数查询语法（`select` / `count`：页面能写什么）**：`resource.list` 的 `select` 与 `pageSize` 一路拼成服务端查询串，
一个 `select` 只有三种形态，**互斥且必须先定形态**（写混会被服务端直接拒，不会静默丢掉哪一种）：

| 形态 | 写法 | 回来的行 | 通道 |
|---|---|---|---|
| ① 普通投影 | `select: "id,name,amount"`（不写 = 全部列） | 每行一个对象，键 = 列名 | 两条通道 |
| ② 关系展开（embed） | `select: "id,name,department(name)"` | 每行的 `department` 是 `{name: …}` 或 `null` | 仅项目自有库；HTTP 上游不代理解析（原样透传，由上游自己的语法决定） |
| ③ 服务端聚合 | `select: "region(group),amount(sum)"`（`amount` 是 `decimal` 列） | 每组一行：`{region:"east", amount_sum:"111.20"}`；不写 `(group)` 则整表一行 | 仅项目自有库；HTTP 上游**转发前就拒**（`AGGREGATE_UNSUPPORTED_UPSTREAM`） |

②**关系展开**：`关系(列…)` 里的名字必须是 `.modu/models.json` 里该模型 `relations` 声明过的外键名，
深度固定一层（`department(manager(name))` 报 `EMBED_DEPTH`）。它是服务端**第二次批量回读**，不发 SQL join、不建视图，
所以页面拿到的形状与关系基数无关，代价是「一次取数变成两次」。未关联的行回 `null`（三态：没关联 ≠ 没权限 ≠ 没这行），
被权限/范围/悬空外键挡住时分别标 `__permission_denied` / `__scope_denied` / `__fk_missing`——**页面按这三个标记出文案，不猜**。
`department(*)` 要的是**这一行关系目标的全部可见列**，不是「全部列」：服务端在这一支不写 `select`，
裁剪交给目标资源自己的字段策略出口，所以「全部」的定义就是这个账号直接读那张表能看到的列集合。
`department(*,name)` 这种把 `*` 和具体列并列的写法直接 400（`EMBED_FORM`）——它会被静默改写成的少几列的意图，
依据只是一次解析歧义。

③**聚合**：括号里的函数名只认服务端白名单（`sum`/`avg`/`min`/`max`/`count`…），写错会在请求里点名支持哪些；
分组列在 `select` 里用 `(group)` **标记**（服务端另一个 `group=列` 参数只决定分组与排序的**顺序**，页面写不到它，
且必须是已标记列的子集——不允许「按没读的列分组」）。聚合是**本机项目库通道的能力**：外部 HTTP 上游在转发前就被拒
（`AGGREGATE_UNSUPPORTED_UPSTREAM`），代理不把 modu 的聚合语法塞给上游、`DataStat` 因此显示
「该数据源通道不支持服务端聚合」而不是 0。hidden 列既不能被聚合、也不能当分组列：请求 403 并点名是哪一列，
不会让「看不到这一列」在合计数字里悄悄回来。**同一只列也不能出现在过滤或排序里**（`?col=eq.1`、
`?order=col:desc`、`?order=col.desc`）：命中 hidden 直接 403 `HIDDEN_FIELD_FILTER` / `HIDDEN_FIELD_ORDER`
并点名这一列，两条通道都在分派前拦。原因是出口裁剪只解决「看不见这一列的值」，解决不了
「用这一列的名字去探测」——回不回行是一个比特，按它排序等于把整列的顺序交出去。金额类列（`decimal`）以**字符串**回来并始终是字符串，
展示那一步才取整——中途 `Number()` 就退回 double 误差，钱的合计会算不平（这是「禁止前端算钱」的数据层前提）。
`count(列)` 不数 null：「这张表几行」要数主键，物料 `DataStat` 已按此默认代理列，页面不需要自己挑。

**总数（`count`）**：这是**服务端参数** `?count=exact|planned|estimated`，不是 `resource.list` 的键——
自有库的 provider **恒问 `exact`**（口径写死在 [proxyProvider.ts:254](../packages/core/src/datasources/proxyProvider.ts#L254)，
页面不能悄悄降级；要换估算口径只有物料侧显式传 `meta.count`）。代价实测在
[deployment.md](requirements/deployment.md)：10 万行上每次列表多付 4.8ms，相对一次页面请求可忽略，但**每次请求都付**。
服务端在 `Content-Range` 里回 `起始-结束/总数`，前端 `total` 就是那个总数而不是当前页行数；
`totalInto` 把它写进状态给分页控件。没问总数时**这个头不存在**；估不出数时总数位是**星号**，
不会被折成 `0`。「没问」「一行都没有」「估不出来」是三件事。

**与游标的组合**：`cursor` 与 `range`/`offset` 互斥，但 `count` 照问——游标只改「取哪些行」，不改「一共多少行」。

取数语法（`select=` 关系展开、`?count=exact|planned|estimated`、`cursor`、`decimal` 出字符串）在服务端，见
`docs/requirements/server-runtime.md` §3.3；页面只编排参数，不解析语义。

## 3.5 signals：组件间通信的语义化别名

```jsonc
{
  "signals": {
    "orgId": { "description": "当前选中组织", "initial": null, "from": { "elementId": "orgSelector", "field": "value" } }
  }
}
```

- **发**：数据组件的选中/变化自动写入信号（`DataSelect` 选中 → `orgId`；表格点行 → `<组件id>.row`）；
- **收**：任何 `filter` / props 里写 `{ "$signal": "orgId" }`；
- 运行时信号编译成 `/__signals/<名>` 的状态路径，**不改数据模型**，v1 页面不受影响、diff 干净。

对比直接 `$state`：不用「先在 A 的动作里写到 /selected，再让 B 监听 /selected」两处思考，
编辑器里**一次连线**完成，改名时引用一起改。编辑器信号面板有 SVG 连线图（广播源 → 消费者）。

### 3.5.1 下钻 drills：层级、路径与上下文

下钻是 PageSpec 的一等语义：**层级定义在 MetricSpec，上下文声明在 PageSpec.drills，路径由运行时维护**。
组件不各自记层级；Chart 只需要 `"drill": "<context>"`，DrillNav 只需要 `"context": "<context>"`。

```jsonc
// .modu/metrics.json（指标侧：声明可走的层级；祖先列必须在 filterable）
{
  "id": "metric.tickets.online",
  "dimensions": ["region", "city", "channel"],
  "filterable": ["region", "city", "channel"],
  "hierarchies": {
    "geo": {
      "title": "区域到城市",
      "levels": [
        { "field": "region", "label": "区域", "note": "先找掉量的大区" },
        { "field": "city", "label": "城市" },
        { "field": "channel", "label": "渠道" }
      ]
    }
  }
}

// .modu/specs/tickets.json（页面侧）
{
  "version": 2,
  "id": "tickets",
  "state": { "channel": "在线" },
  "drills": {
    "geo": {
      "metric": "metric.tickets.online",
      "hierarchy": "geo",
      "rootLabel": "全国",
      "filter": { "channel": { "$template": "eq.${/channel}" } }
    }
  },
  "elements": {
    "title": {
      "type": "Text",
      "props": { "text": { "$template": "9月${/__drills/geo/scopeText}各${/__drills/geo/current/label}在线工单量" } }
    },
    "nav": { "type": "DrillNav", "props": { "context": "geo" } },
    "chart": { "type": "Chart", "props": { "type": "bar", "drill": "geo", "height": 320 } }
  }
}
```

规则与语义：

- `drills.<ctx>` 绑定 `metric + hierarchy`，可选 `rootLabel`、`filter`（基线过滤，值可为 `$state`/`$template` 表达式）、`url`（缺省 `true`）。
- `Chart` 写 `drill` 后由 `compileDrills` 接管 `metric/dimensions/metricFilter`，`select` 自动追加 `drill.enter`；不能再手写 `metric`、`dimensions`、`xField`、`metricFilter`、`chartSpec`、`granularity`、`yFields`、`colorField`。
- `DrillNav` 的面包屑/是否可返回/层级 `note` 由运行时注入；点面包屑触发 `drill.to`，返回触发 `drill.back`。
- 新增动作：`drill.enter {context,value}`、`drill.back {context}`、`drill.to {context,depth}`。一般页面不用手写——由 `drill`/`DrillNav` 自动绑定；需要自定义按钮时可直接用这三个动作。
- 运行时只读命名空间 `/__drills/<ctx>` 暴露：`dimensions`（当前层字段）、`filter`（基线 + 祖先 `eq.<值>`）、`scopeText`（当前父级值路径，根层=rootLabel）、`current {field,label,note?}`、`path`、`depth`/`canBack`/`canDrillDown`/`breadcrumb`。**禁止**用 `state.set` 写 `/__drills/**`。
- 每个子层仍走普通 `/api/analytics/query`：当前层字段 `GROUP BY` + 祖先 `eq` 过滤，权限/行级下推不变。回退、面包屑跳转只是截断路径，所以下级过滤自动清空，不存在残留旧值。
- `url: true` 的上下文把路径同步到 hash 路由的 `?drill=<encoded JSON>`；刷新/分享恢复同一层，浏览器前进后退恢复对应路径；根路径不写参数。
- 只支持**声明的线性层级**：层级层数受指标 `dimensions`（≤3）约束；不支持跨表/任意维度自由钻取（仍属外部 BI）。

## 3.6 物料目录（catalog）

物料分三类 + 一层白名单，契约（zod）与实现分离——契约是纯数据（Node 可加载，CLI/CI/MCP 复用），实现只在浏览器注册：

| 分类 | 物料 | 事件 | 说明 |
|---|---|---|---|
| 布局 | `Stack` `Row` `Col` `Card` `Tabs` `Text` `Section` `Modal` `Drawer` `Tooltip`（v2.6） | `close`（弹层） | 分区/弹层布局；Section 支撑「分区页面」模板；Tooltip 把子元素包成悬浮触发体（`title` 可绑 `$state`，`placement`/`trigger`/`maxWidth`）；Drawer 有 `extra`/`footer` 插槽 + `placement`（详情抽屉模板：点行「详情」右侧看明细） |
| 数据（v2 自取数） | `DataSelect` `DataList` `DataTable` `DataDetail`（`record` 可直出选中行） `DataStat` | `change` / `rowClick` / `rowAction`（v2.4） | 组件声明 `data: { dataSource?, resource, select?, filter?, sort?, pageSize? }` **自己取数**，选中/变化自动广播信号；DataTable 支持 `columnStyle` 列渲染词汇（tag/tags/avatar/link/number/currency/progress/date/datetime）与 `rowActions` 行操作，`summary` 出表尾合计 |
| 表单（v2.3/v2.7/v2.8） | `DataForm` `Upload` `TreeSelect` `DateRangePicker` | `submit` / `change` | 采集字段值抛 `submit`（payload: `values`），**本身不发请求**；v2.4 起字段有类型，v2.7 增 switch/checkbox/radio，v2.8 再增 dateRange/datetime/time/password/search/tags/autoComplete/rate/slider/color；v2.9 增 `relation`（选项来自数据表，多选时值为 id 数组；M2M 用 `delete.where + insertMany` 同事务替换连接表，配方见 [authoring-recipes.md §IF-7](requirements/authoring-recipes.md)）；选项可来自静态 options、系统字典（`dict` code）或 `relation` 声明的数据表。Upload 只取元数据、绝不上传；与写动作/命令组合完成受控写入 |
| 图表（v2.4） | `Chart` `DrillNav` | `select`（图表）；`back`/`select`（DrillNav） | `Chart` 支持指标/ChartSpec/data/rows 与 13 种类型；加 `drill` 后按 PageSpec 上下文下钻。`DrillNav` 展示下钻路径/返回/层级提示，只表现不取数 |
| 展示（v2.4） | `Timeline` `Steps` | — | 纯展示：`items` 声明节点（title/description/color/status），Steps 加 `current` |
| 状态与反馈（v2.7） | `Badge` `Progress` `Empty` `Result` `Skeleton` `Divider` `Collapse` `Image` | — | 计数/状态徽标、进度（percent 常绑 $state）、空态、结果页（403/404/500）、加载骨架、带文字分隔线、折叠面板、图片预览 |
| 浮层（v2.6/v2.7） | `Tooltip` `Popover` | — | Tooltip 纯文本悬停；Popover 有 `content` 插槽，可放按钮/表单（可交互） |
| 导航与骨架（v2.8） | `PageHeader` `Breadcrumb` `Menu` `Anchor` `Splitter` `Affix` `FloatButton` `Carousel` `Watermark` `Avatar` `QRCode` `Calendar` | `back` / `navigate` / `select` | 页头（返回+操作区）、面包屑、页内菜单、锚点（按元素 id 滚动）、分栏、图钉、悬浮按钮、轮播、水印、头像、二维码、日历 |
| 列表增强（v2.8） | `FilterBar` `BulkBar` `Can` `Pagination` `ExportButton` `ImportButton` `EditableTable` `TrendStat` `Transfer` | `query` / `reset` / `action` / `change` / `import` / `save` / `delete` | 筛选条、批量条、权限守卫（`rbacStore.can`）、分页、CSV 导出导入（浏览器内、零网络）、行内编辑表、环比指标、穿梭框 |
| 数据（v1 受控） | `Descriptions` `Stat` `Tags` `JsonViewer` `Callout` `DataTable` | `rowClick` | 数据由动作喂（`rows: { "$state": "/…" }`）；两种模式可同页共存 |
| 动作 | `Button` `Buttons` `Input` `Select` `Popconfirm`（v2.7） `Dropdown`（v2.7） `Segmented`（v2.7） | `press` / `change` / `confirm` / `select` | 交互与采集；Popconfirm 包住危险动作的触发元素，确认后抛 confirm——删除类动作必须先过它 |
| 附件（打印链路） | `AttachmentButton` `AttachmentPreview` | `error` | 命令的 `print` 步骤产出附件（`data.printed[0].attachmentId`）后，页面按 id 下载 / 内嵌预览；两端点都带 token 取 blob（裸 `<a href>`/iframe 打不开——下载端点只认 Authorization 头）；Preview 只内联 pdf/图片（与服务端 inline 白名单同源），空 id 显示空态 |
| 业务 | `OrgTree` | `select` | 封装建树/层级/搜索；事件载荷 `{ org, record, children, chain }`——**领域逻辑封装在物料里，spec 只拼接** |
| refine 白名单 | `ResourceList` `ResourceShow` `ResourceForm` | — | 把低码自动生成的整页作为物料嵌入（feature 层注册） |

约定：数据组件的 `resource` 必须来自**已接入的目录**（`.modu/models.json` 的项目模型，或数据源声明里真实存在的资源，不允许手打表名）；
新物料 = 契约（`spec/contracts/*.ts`，zod 描述 props/事件/插槽）+ 实现（`spec/materials/*.tsx`）两文件，`import` 即注册。
zod 契约同时是运行时校验、**AI 的生成边界**、CLI 校验依据和 catalog / 文档来源。

## 3.7 校验

编辑器实时校验与 CLI 是**同一个实现**（`validateSpec`）：

| 检查 | 级别 |
|---|---|
| 未知物料 `type`、属性名拼错、字面量类型不符（对照 zod） | 错误 |
| `children`/`slots` 引用不存在的元素 id；`version≠2` / `root` 缺失或悬空 | 错误 |
| 动作缺字段、未知 `kind`；未知表达式算子；`$expr` 缺 `env`；引用不存在的信号 | 错误 |
| 事件名未在物料契约声明；表达式引用未在 `state` 声明的路径 | 提示 |
| 元素写在 `elements` 里但没被任何父元素的 `children` / `slots` 引用（页面不会渲染它，`mount` 与 `events` 都不生效） | 提示 |

最后那条值得单独说一句：**孤儿元素能过 check、也能过页面测试**。页面的 DSL 测试是按元素 id 直接派发事件的，不经过「这个元素在 DOM 里存不存在」这一关，所以「抽屉定义了但忘了挂到 root 上」这种错，状态断言照样全绿，人到浏览器里才发现点不开。`lab-compliance` 的编号规则页就撞过——三个抽屉全在 `elements` 里，`root.children` 里一个都没有。校验器现在会点名提示，但判断标准只有一条：**看父元素的引用列表，而不是看元素定义存不存在**。

```bash
node scripts/modu.mjs validate <file|dir> --json   # 机器可读，错误时退出码 1（CI 门禁）
node scripts/modu.mjs test <项目目录> --report  # 执行 .modu/tests/ 测试工件（规则/命令/页面/场景；跑的就是生产执行器）
node scripts/modu.mjs catalog [--json]          # 物料契约清单（props/事件/插槽）
node scripts/modu.mjs prompt                    # 给 LLM 的物料目录提示词（与实现永远同步）
```

---

# 第四部分 · 业务逻辑层 DSL（描述复杂业务）

> 权威文档：[requirements/business-logic.md](requirements/business-logic.md)（设计论证与 18 条验收断言）。
> 本部分是**使用者视角**的提炼。

## 4.1 先分档，再选机制（最重要的方法论）

「每个项目逻辑都不一样」落到代码上变化集中在五处，**各档用不同机制承载，不允许一种机制通吃**：

| 档 | 类型 | 例子 | 承载机制 | 谁能改 |
|---|---|---|---|---|
| ① | 单行校验/派生 | 水质是否超标、金额=单价×量 | **MBEL 表达式规则**（RuleSpec） | 实施 |
| ②a | **有界行集**内的聚合 | 同批次累计超 3 次告警 | **MBEL 聚合函数**（`len`/`sum`/`filter`/`map`/`groupBy`/`reduce`，仍属表达式；**无 `any`**，数组计数用 `len` 而非 `count`） | 实施 |
| ②b | **无界/跨表**聚合 | 全年度汇总、跨表 join | **命名查询**（PG 上是视图）+ ① | 实施 |
| ③ | 状态流转 | 工单/审批生命周期 | **StateMachineSpec** | 实施 |
| ④ | **写用例**（service 层） | **所有写库操作**（录入/汇总/编号/导入/副作用） | **CommandSpec：固定骨架 + 六插槽** | 实施 + 开发 |
| ⑤ | 算法/协议/批量性能 | 特殊计量公式、万行批处理 | **项目代码插件**（填同一个插槽契约） | 开发 |

**判定流程（按序问，取第一个「是」）**：

```
能用一个表达式对「一行数据 + 参数」算出结论吗？        → ① 规则
需要在「已取到手的有限行」上聚合/存在性判断吗？        → ②a MBEL 聚合
需要跨表 join 或量大到不可能全取到手吗？              → ②b 命名查询 + ①
有「现在能做什么」的状态约束吗？                      → ③ 状态机
**要写库吗？**（哪怕只写一张表）                     → ④ 命令
以上都不行（算法内核、协议、批量性能）？               → ⑤ 代码插件
```

两个关键判断：

- **约 80% 的「复杂逻辑」落在 ①②a③④**——它们全是配置（可 diff、可校验、可覆盖），
  把它们当代码处理就等于「每接一个客户 fork 一份仓库」；
- **④ 是主干**：只要写库就走命令，哪怕普通增删改——「普通增删改」的插槽可能全空，
  但事务、审计、幂等、乐观锁由骨架统一提供。这是本设计与「低代码直接配 CRUD 接口」的分水岭。

## 4.2 MBEL：表达式内核（wasm，不自研算子、不做 JS 降级）

所有表达式（规则、guard、`$expr`）由 **MBEL**（MoonBit 编译为 wasm-gc，vendor 进仓库 + sha256 校验）在**受控内核**里求值：

- **方言锁定 standard**：类型化，`1 + "a"` 运行时报错（业务结论不能依赖隐式类型转换）；
- **沙箱**：`this`/`globalThis`/`process` 不可达，无法逃逸到宿主；自带嵌套/步数预算；
- **静态分析**：`dump_ast` 可采集全部字段引用 → 校验器能把「表达式引用」与「声明入参」逐一对齐；
- **定义期检查**：保存规则时用 `eval_checked` 静态检查（带行列的 parse 错误、未知变量名）；
- **表达式函数（UDF）**：项目可在 `.modu/logic/functions.json` 声明可复用函数，规则/guard/`$expr`
  直接调用（不再需要把函数体内联进每条规则）。注册时对每个 body 做 checked 体检（类型/未知函数/arity），
  运行期按表达式只注册其**可达子集**；不含 UDF 调用的表达式仍走无函数快路径；
- **能力面**：算术 / 比较 / 逻辑 / 三元 / 正则（`matches`，RE2）/ 日期（`date`、`duration`、`??`、`..`）/
  聚合（`map`、`filter`、`len`、`sum`、`groupBy`、`reduce`；数组计数用 `len`、`count()` 对数组报错）/ 管道（`\|`）/ 相对过滤（`items[.price <= 2]`）；
- **同一内核处处同语义**：CLI 校验与浏览器预览、server（**唯一权威**）、workbench（呈现）跑同一份 wasm、同一份表达式文本，
  不存在第二套语义。前端求值结果仅用于预览，**落库结论必须来自服务端**；
- 时间基：`now()` 与 `date()` 自 v0.5.0 起**同为墙钟 epoch-ns、可比较**（2026-11-07 双端统一，L20）；
  时间类规则仍推荐通过 env 显式传时间戳（如 `params.nowNs`，由参数表/命令输入提供）——时间成为显式入参，求值可复现。

## 4.3 规则（RuleSpec）：判断与计算

```jsonc
// .modu/rules.json
{
  "id": "inlet-exceed",
  "resource": "inlet_water_record",     // 挂靠资源（文档/编辑器用；求值与数据源无关）
  "kind": "judge",                      // judge=有序判断 | compute=单一计算
  "inputs": ["row", "params"],          // 声明入参 = MBEL env 顶层键；引用超出即校验失败
  "rules": [
    { "when": "row.cod > params.cod",     "then": { "conclusion": "COD 超标", "level": "warn" } },
    { "when": "row.nh3n > params.nh3n",   "then": { "conclusion": "氨氮超标", "level": "warn" } },
    { "when": "row.ph < 6 || row.ph > 9", "then": { "conclusion": "pH 异常", "level": "error" } }
  ],
  "default": { "conclusion": "达标", "level": "ok" },  // 全部落空时
  "sealed": [],                          // 项目 override 不可触碰的字段
  "note": "进水水质超标判定；阈值在参数表，改阈值不改这份配置"
}
```

- `judge`：分支**有序，首个命中胜出**；结论是任意 JSON（对象/字符串/数值）。
- `compute`：`"expr": "…"` 单一表达式（如 `"input.qty * item.unitPrice"`），可被 judge 与页面共用。
- **阈值不写死**：规则里只允许引用 `params.<key>`，**禁止内联阈值数字**（校验器用 AST 扫描比较节点右侧的
  字面量数字；pH 的 0–14、百分比 100 这类「结构常量」走白名单豁免，避免校验器退化成噪音）。
- 有界聚合直接写表达式：`len(items[.qty > params.limit]) > 3` 这类 ②a 形态（数组计数用 `len`；`count()` 对数组报错，见语料 `packages/core/src/mbel/conformance.ts`）。
- **无界/跨表聚合（②b）走命名查询**：`resource.list` 的 `resource` 直接指向只读投影
  （PG 上是 `v_` 前缀视图、REST 上是聚合接口、mock 上是内存函数——三者在 spec 里**长得完全一样**）。
  禁止手写 SQL 塞进 spec（不可 diff、换库即废、权限链路分裂），也禁止拉全表回浏览器再算。

## 4.4 状态机（StateMachineSpec）：流转是一等公民

```jsonc
// .modu/machines.json
{
  "id": "work-order",
  "resource": "work_order",
  "stateField": "status",
  "states": ["draft", "pending", "approved", "rejected", "void"],
  "initial": "draft",
  "transitions": [
    { "from": ["draft"],   "event": "submit",  "to": "pending",
      "permission": "biz.order.submit", "guard": "row.completeness == 100" },
    { "from": ["pending"], "event": "approve", "to": "approved",
      "permission": "biz.order.approve", "effect": "order.approve" },
    { "from": ["pending"], "event": "reject",  "to": "rejected", "permission": "biz.order.approve" },
    { "from": ["draft", "rejected"], "event": "void", "to": "void" }
  ],
  "sealed": ["initial"]
}
```

收益：

- **状态图就是验收依据**——能画出来给客户确认；
- **静态校验**：不可达状态、无出边状态、`initial` 不在 `states` 里都会被报告；
- **页面不再散落 `if (status === …)`**：运行时 `transitionEvents(machine, from)` /
  `availableTransitions(machine, from, env)`（guard 用 MBEL 求值）决定按钮显隐，只渲染当前可用事件；
- **流转即命令**：页面触发 `command.invoke { "command": "transition.<machine>.<event>" }`，
  走命令同一条管道（权限/事务/审计），状态机校验插在 validate 之后、persist 之前；`effect` 指向流转后要执行的命令名。

## 4.5 命令（CommandSpec）：固定骨架 + 六个命名插槽

> 这一节是「用户输入 → 中间处理 → 结果落库」的答案，也是本 DSL 最核心的部分。

**反模式（禁止）**：页面用 `sequence` 把 `resource.update` + `resource.create` + `notify` 拼起来当业务流程——
多入口必然复制 N 份、事务边界碎在页面里、幂等/审计/权限无处安放。

**设计哲学：不做「可配置的大洞」，做「一组有契约的命名插槽」。**
骨架对每个项目**完全一样**，只有插槽内容不同；插槽可声明式表达 → 可校验、可 diff、可回滚。
**把业务语义留空（插槽），把工程语义焊死（固定段）**——权限、事务边界、幂等机制、审计、错误码、乐观锁
**绝对不可配置**（可配的那天平台就退化成脚手架）；每个插槽填什么、填几步，才是项目差异。

### 一次写请求的时序（两段固定、六个插槽）

```
入口（唯一）：command.invoke 或 POST /api/cmd/<name>
│
├─[固定]   认证 / 权限（casbin，先于任何读写）→ 幂等检查（idempotentBy）
├─[插槽 1] beforeLoad  定位实体、粗粒度拒绝（事务外，可调外部，仅 read）
├─[插槽 2] enrich      补全字段（事务外，可调外部，仅 read）
├─[插槽 3] compute     纯计算：派生、汇总、税率（事务外，I/O 禁止）
├──────── 事务开始（读 + 写同一快照）────────
├─[插槽 4] validate    校验：能不能过？（事务内，只读库，跨行约束用受控读）
├─[插槽 5] decide      决策：auto 放行 / 其余结论拒绝（事务内，纯计算）
├─[固定]   persist + emit  声明式写库（insert/update/delete）+ 声明式发事件（同一事务落 outbox）
├──────── 提交 + 审计 + outbox 落库 ────────
└─[插槽 6] afterCommit 副作用：通知、外部推送（事务外，失败可重试、不回滚）
```

三条边界规则（违反即事故；这条时序是修过的——曾把「事务开始」放在 enrich 之前，等于在事务里发 HTTP）：

| 规则 | 原因 |
|---|---|
| **事务内零网络调用** | 慢接口占死连接池；外部调用无法随事务回滚 |
| **外部数据先取、再开事务** | beforeLoad/enrich/compute 都在事务前 |
| **外部写副作用后置** | afterCommit 走 outbox，用户不等，失败可重试 |

### 配置长什么样（`.modu/commands.json`）

```jsonc
{
  "id": "measurement.create",
  "permission": "biz.measurement.create",     // 命令级权限码，先于一切校验（不可被 override）
  "idempotentBy": ["itemId", "period"],       // 幂等键（机制焊死、键可配）；重复调用返回首次结果
  "slots": {
    "beforeLoad": [
      { "from": "measurement", "by": { "itemId": "$input.itemId", "period": "$input.period" }, "into": "existing" }
    ],
    "enrich": [
      { "from": "contract_item", "by": "$input.itemId", "into": "item" }           // 受控读：事务内也要靠它
    ],
    "compute": [
      { "into": "derived.amount", "expr": "input.qty * item.unitPrice * (1 + params.taxRate)" }
    ],
    "validate": [                                   // 引用具名规则，结论写入 decision（见下方要点）
      { "rule": "measurement.over-qty",   "into": "decision" },
      { "rule": "measurement.period-open", "into": "decision" }
    ]
  },
  "persist": [                                   // 固定段：声明式写库，事务语义不可覆盖
    { "kind": "insert", "resource": "measurement", "values": {
        "itemId": "$input.itemId", "qty": "$input.qty",
        "amount": "$derived.amount", "status": "$decision" } }
  ],
  "emit": [                                      // 固定段：声明式发事件，与 persist 同一事务落 outbox
    { "name": "measurement.created", "payload": { "itemId": "$input.itemId", "amount": "$derived.amount" } }
  ],
  "note": "录入计量；金额=量×合同单价×(1+税率)；超量/期次校验不过即拒"
}
```

**要点**：

- **步骤引用（StepRef）是点分路径** `$input.itemId` / `$derived.amount` / `$decision` / `$item` / `$actor` / `$org` / `$today`，
  与页面层 JSON-Pointer（`/x/y`）语法互斥。绑定环境由执行器累积：`{ input, params, entity, derived, decision, actor, org, …into 绑定 }`；
  `$decision` 特判解析为 decide 的**结论字符串**（不是整个 Decision 对象）。
- **`$actor` / `$org` 由执行器盖章，不从请求体取**：`$actor` 是当前操作者的 userId（`$actor` 裸用即 id，
  需要组织看 `$actor.orgId`），`$org` 是操作者的主组织 id（宿主从 IAM 解析后传入）。所以属主、组织这类列
  直接写 `"owner_id": "$actor"` / `"org_id": "$org"`——**不要**在表单里加一个「属主账号」输入框，
  那等于让用户自报身份（`self` 档数据范围就建在假字段上）。
  `$today` 是执行器盖章的本地日期串 `YYYY-MM-DD`（测试/回放可用 `options.today` 覆盖；HTTP 请求体不接受，防伪造），
  规则里可直接与 date 列比较，不必再自己格式化。
  `$org` 取不到时（未认证 / 定时任务的账号没有组织）该值解析为 undefined，写步骤以 `STEP_REF_DANGLING` 失败：
  宁可不写，也不写一个假组织。
- **`into` 落位**：`derived.*` 写进派生结果；`decision` / `entity` 特判；裸名（如 `item`）进绑定表供后续步骤引用。
- **`updateMany` 批量更新**：`{ "kind": "updateMany", "resource": "...", "rows": "$input.rows", "key": "id", "values": { "status": "$item.status" } }`；
  任一行缺 `key` 列 → `UPDATE_MANY_KEY`，整条命令回滚（不静默跳过）。
- **`update` 的定位二选一**：`{"id": "$entity.id"}`（有主键）或 `{"where": {"data_date": "$input.period"}}`（只有业务键）。
  两个都写或都不写，`modu check` 直接报 `UPDATE_TARGET_AMBIGUOUS`；`where` 命中 0 行是
  `STEP_UPDATE_NO_MATCH` 并回滚整条命令——「改成了 0 行」不许安静通过。
- **决策（decision）语义**：最终 `decision.allow` 为真才放行。写入 decision 有两种形态——
  `decide` 整槽字符串简写（`"derived.amount > params.manualThreshold ? 'manual' : 'auto'"`，
  结论 `auto`/`allow`/`true` 放行）或插槽步骤 `into: "decision"`（judge 规则命中分支给
  `{ "allow": false, "reason": "…" }`、默认分支给 `"auto"`）。**两者不要混用：decision 以最后一次赋值为准**
  （decide 在 validate 之后执行，会覆盖校验规则写入的结论）。被拒时错误码 `DECISION_REJECTED`，
  审计保留原始 `decision.value`（如 `manual`），转人工由外部流程按审计承接。
- **事件（`emit`）是产出，不是步骤**：`emit: [{ "name", "payload"?, "when"? }]` 与 persist 同批提交、落 `modu_outbox`；
  投递目标由集成用 `events: ["measurement.created"]` 订阅（`effect` 必须是 `write`——投递是外部写）。
  这是**纯配置项目发布事件的唯一通道**（代码插件另有 `patch.events`）；发布端无人订阅、或订阅端无人发布，
  校验给 `EVENT_NO_SUBSCRIBER` / `EVENT_NO_PRODUCER` 告警——否则症状是事件永远 pending 在 outbox 里，页面一切正常。
- **插槽步骤的六种填法对骨架完全等价**（配置与代码同契约）：

| 填法 | 形态 | 谁能改 |
|---|---|---|
| 具名规则 | `{ "rule": "measurement.over-qty", "with": {…}, "into": "…", "when": "…" }` | 实施 |
| 内联表达式 | `{ "expr": "…", "into": "…" }` | 实施 |
| 代码插件 | `{ "plugin": "special-metering" }` | 开发 |
| 外部集成调用 | `{ "call": "erp.contract-price", "with": {…}, "into": "…", "when": "…", "onError": "abort|continue", "default": … }` | 实施 |
| 受控读（存储读，非网络） | `{ "from": "resource", "by": "$input.id" 或 {字段: $ref}, "into": "…", "many"?: true }` | 实施 |
| 打印渲染（只允许 afterCommit） | `{ "print": { "template": "order-print", "data": { "order": "$entity", "items": "$items" } }, "into": "…" }` —— 见 [print-templates.md](requirements/print-templates.md) | 实施 |

> **受控读的 `many: true`**：`by` 用过滤对象时绑定**全部命中行**（数组）而不是首行——
> 打印单据要循环渲染明细（`{{#each items}}`）、批量校验要跨行比对，都需要数组绑定。
> 缺省仍绑首行（向后兼容）；`many` 不允许 `into: "entity"`（entity 永远是单行，状态机与乐观锁都靠它）。

- **每步可选 `when`（MBEL）只跳过不分支**；`onError: "continue"` 必须给 `default`（校验强制）。
- **多步 = 数据流水线**：插槽本身是有序列表，后步天然引用前步 `into` 的绑定。
  **循环 / 并行 / 分支 / 补偿一概不支持**（校验直接拒绝并给替代建议）——一旦需要这些，它就是**流程**不是数据流，
  交给插件或外部工作流系统（铁律 8）。
- 项目差异 = **插槽级覆盖**（覆盖记录 `op: "extend"` 的 spec 里写
  `{ "slots": { "validate": { "after": [ … ] } } }` 往校验后追加一条、`"replace"` 整段换掉 compute），
  不是 fork 整个命令——见 §4.7。

### 插件沙箱（⑤ 的出口）

插件实现与声明式步骤**同一个** `SlotHandler` 契约，骨架不区分。插件拿到的 ctx **没有** `uow`/裸连接/`fetch`/`emit`
（类型层面不可达 + 运行期断言），唯一 I/O 口是 `ctx.call(integrationId, args)`（白名单 + 凭据托管 + 快照）：

```ts
export const specialMetering: SlotHandler = async (ctx) => ({
  patch: { derived: { amount: Number(ctx.input.qty) * 1234.5 } },
});
```

### 发号（编号规则 / 序号管理）：为什么不能自己拼

「读一次计数器、算 +1、写回去」在三段之间**没有任何锁**：两个请求读到同一个 `last_value=7`，
各算出 8，后写的覆盖先写的——两张单据拿到同一个编号。号的唯一性不能靠「应该不会同时点」。

所以发号是 `persist` 里的一种步骤，不是三段配置：

```jsonc
"persist": [
  {
    "kind": "sequence",
    "resource": "modu_app.lab_seq_counter",   // 计数器表（必须有 unique 键列）
    "rule": "$entity.code",                   // 序列标识：改模板不重置序列
    "format": "$entity.format",               // SP-YYYYMMDD-###
    "at": "$input.bizDate",                   // 业务日期（缺省服务器今天）
    "into": "derived.no"                      // 写回 { seq, no, period, rule, bizDate }
  },
  { "kind": "insert", "resource": "modu_app.lab_seq_issue",
    "values": { "no": "$derived.no.no", "seq": "$derived.no.seq" } }
]
```

执行时是一条 SQL 拿到号：`insert ... on conflict (counter_key) do update
set last_value = last_value + 1 returning last_value`——PG 的行锁把并发请求排成队。

| 要点 | 说明 |
|---|---|
| 模板词汇 | `YYYY` `YY` `MM` `DD` `HH` `mm` + **一段** `#`（个数 = 补零位数）。其余字符原样保留；`mm` 与 `MM` 只差大小写（分钟 vs 月份） |
| 重置周期 | 由模板推导：有 `HH`→按小时（`mm` 不额外分桶）、有 `DD`→按日、有 `MM`→按月、只有年→按年、无日期→永续。**不另配字段**，避免「填了按日但模板没 DD」 |
| 时间口径 | `HH` / `mm` 取 `at` 的**服务器本地**时刻；`at` 是无时区后缀的 `2026-12-03T08:05:00` 时按本地时刻解释，不会变成 UTC 小时 |
| 分桶 | 计数器键 = `规则标识\|周期键`（如 `SP\|20261112`）。不靠「每天清计数器」的定时任务——漏跑一次就是重号 |
| 不可回滚 | 发号在业务事务**之前**（结果要参与后续写库），命令后续失败时号已消耗 → **跳号**。跳号无人受损，重号是两张单据争一个编号 |
| 配套 `kind:"numbering"` | 纯计算：模板 → `{ digits, period, sample }`。配置类命令用它把「重置周期 / 示例号」回填进规则表，不再由人手填 |
| 页面预览 | `$computed:"numberSample"`（`{ "template": { "$state": "/form/format" } }`）与发号共用同一个渲染函数，示例号不会与实际发号不一致 |

## 4.6 集成（IntegrationSpec）：唯一的真实 I/O 通道

**表达式里永不出现 URL / header / token**——外部调用是独立、可 diff 的配置：

```jsonc
// .modu/integrations.json
{
  "id": "erp.contract-price",
  "kind": "http",
  "method": "GET",
  "endpoint": "https://erp.example.com/api/contract-items/{itemId}",  // {var} 来自 with 参数
  "auth": { "type": "bearer", "tokenRef": "ERP_TOKEN" },   // 凭据只存引用名，值在服务端环境
  "timeoutMs": 3000,                                        // 默认 3000，上限 3000
  "retry": { "times": 2, "backoffMs": 500 },
  "response": { "unitPrice": "$.data.price", "name": "$.data.name" },  // JSONPath 映射
  "cache": { "ttlSeconds": 300 },                           // 同一命令内同参只调一次
  "effect": "read"                                          // read | write（决定可用插槽）
}
```

| 约束 | 内容 |
|---|---|
| **effect 与插槽匹配** | `effect:"read"` 可用于 beforeLoad/enrich/afterCommit；`effect:"write"` **只能**用于 afterCommit（校验期 + 运行期双保险）——外部已写成功而事务失败是无法回滚的 |
| **预算钉死链的形态** | 单命令外部调用 ≤ **8 步**；单次超时 ≤ **3s**；链总耗时 ≤ **10s**（预算是治理手段：让声明式链结构上长不成流程引擎） |
| **调用快照** | 每次 `ctx.call` 落 `integration_call_log`（参数/耗时/响应）——**回放**（重算用当时的响应，不重新调 ERP）与**对账**（外部说没收到时的唯一证据） |
| **同参缓存** | 同一命令内相同参数只发一次 |
| **默认零网络** | 集成执行器由 server 注入；未注入（如浏览器端）时 `ctx.call` 快速失败，不发任何请求 |

典型多步链（数据依赖，无编排语法）：

```jsonc
"enrich": [
  { "call": "erp.contract",  "with": { "no": "$input.contractNo" },   "into": "contract" },
  { "call": "hr.employee",   "with": { "id": "$contract.ownerId" },   "into": "owner" },
  { "call": "hr.department", "with": { "id": "$owner.departmentId" }, "into": "dept" }
]
```

## 4.7 覆盖与合并：四层来源 + 四个算子

同一类业务在不同项目「结构相同、逻辑不同」，靠**分层覆盖**而不是复制：

```
platform base（平台通用）→ vertical（行业模板，如「污水处理」）→ project（本项目）→ params（阈值，落表）
```

| 算子 | 语义 | 典型用途 |
|---|---|---|
| `merge`（默认） | 按 id 合并、逐字段覆盖 | 改一条规则的阈值引用、改某 transition 的权限 |
| `replace` | 整条替换 | 项目要完全另一套判断逻辑 |
| `extend` | 在 base 前后插（`before`/`after`） | 通用结论之上再叠一条项目特有校验 |
| `disable` | 显式关闭某条 base 规则 | **必需**：否则「客户不要这条」只能改名绕过 |

治理护栏：

1. **`sealed` 字段**：base 声明哪些字段项目不可覆盖（权限码、审计字段、状态机 `initial`、命令 `idempotentBy`）——
   防止项目改坏平台升级路径；违规即校验失败（`SEALED_VIOLATION`）。
2. **失配检测**：base 升级后扫描「指向已删除 id / 未知字段的 override」，出报告
   （`OVERRIDE_TARGET_MISSING` / `UNKNOWN_FIELD` / `DISABLE_UNKNOWN`）。
3. 引用被 `disable` 的规则 → 校验失败（`RULE_REF_DISABLED`）。

效果：项目 A 的配置里**没有**的那段走 base；两个项目对同一 base 规则各给不同阈值 → 各自求值结论正确；
事务、审计、幂等对所有项目**完全一致**。

## 4.8 校验（validateLogic）

`validateLogic(bundle)` + `npm run verify:logic`（断言条数以脚本输出为准，避免文档与门禁漂移）守护的典型检查：
悬空规则/命令/集成引用、`inputs` 与表达式实际引用逐一对齐（`dump_ast`）、sealed 违规、
不可达/无出边状态、缺幂等键、**内联阈值**（AST 扫描 + 结构常量豁免）、插槽不支持形态（给替代建议）、
`effect` 写集成出现在事务前插槽、`onError:"continue"` 无 `default`、工程语义字段被 override 触碰、
覆盖失配报告。规则/状态机/命令/集成的变更同样走「校验 → diff → 应用」闸门（铁律 4）。

## 4.9 结构 vs 参数：客户改阈值要不要发版

| 维度 | 结构（Structure） | 参数（Parameter） |
|---|---|---|
| 内容 | 有哪些规则、状态机长什么样、命令有哪些步骤 | 阈值、映射表、白名单、班次、组织编码 |
| 存放 | **配置**（`.modu/*.json`，进 git，可 diff） | **业务表** `modu_param(id, app_id, scope, key, value jsonb, version, …)` |
| 谁改 | 实施/开发（改 `.modu/*.json` + `npm run modu -- validate`，或走提案评审） | 客户管理员（业务界面） |
| 生效 | 发布/发版 | **即时** |
| 审计 | git history | `modu_audit_log` |

参数解析顺序：`site → org → global`，后者兜底。**规则里只允许 `params.<key>`，禁止内联阈值**——
这就是「同一份规则 spec，A 项目 COD 限 30、B 项目限 50，都不用改配置文件」的机制。

## 4.10 明确不做（边界即设计）

| 不做 | 原因 |
|---|---|
| 任意 JS / 用户上传脚本 | 可治理性崩塌；表达式 + 代码插件两条路已够 |
| BPMN 全量流程编排 | 工作流是外部系统（铁律 8）；本层只做单资源状态机 |
| 插槽里的循环/并行/分支/补偿 | 那是流程不是数据流；交给插件或外部工作流 |
| 表达式里拼 URL/凭据、写 SQL | I/O 只能经集成 id；表达式只能引用 env 字段 |
| 事务内调外部接口 | 长事务 + 不可回滚副作用（生产事故模板） |
| 业务逻辑进数据库触发器 | 不可 diff、不可单测、换库即废；仅留完整性兜底 |
| 前后端各实现一遍规则 | 同一条规则只有一个权威执行位置（server） |

---

## 4.10.1 手动自动化（P3 v1）

```jsonc
// .modu/automations.json
[{ "version": 1, "id": "auto.close-stale", "title": "关闭超期任务",
   "trigger": { "type": "manual" },
   "when": "input.days > 30",
   "command": "task.close",
   "input": { "reason": "automation" } }]
```

```bash
curl -X POST http://127.0.0.1:5190/api/automations/auto.close-stale/run \
  -H "authorization: Bearer <token>" -H "content-type: application/json" \
  -d '{"input":{"days":45}}'
```

- 条件 env 固定 `{ input }`；为假返回 `skipped`，不是失败。
- 动作只允许调用已注册命令（事务/审计/幂等仍由命令骨架负责）。
- v1 支持 manual / event / record / webhook trigger；event 来自命令 `emit` / 插件事件；record 来自命令写的行变化；webhook 由 `POST /api/hooks/<hook>` 成功后触发；`when` env 固定 `{ event }`，
  `input` 可用 `$event.payload.*` 映射事件载荷。深度超过 5 层自动停止，防自触发环。
- record trigger 同时覆盖命令写与数据代理写；schedule 仍用 `.modu/schedules.json`。

## 4.10.2 站内通知（P3 v1）

- 命令/automation 可写 `modu_notification`（按 actor 隔离）
- `automation.notify`：`{ "to": "u-1", "title": "…", "body": "…", "link": "…" }`
- 端点：`GET /api/notifications`、`POST /api/notifications/:id/read`、`POST /api/notifications/read-all`
- 当前只做站内信；邮件/短信渠道、模板、偏好、重试未做。
- P3 明确口径：通知全部走站内信，不保留未使用的渠道接口。

## 4.10.4 顺序审批（P3 v1）

`.modu/approvals.json`：

```jsonc
[{ "version": 1, "id": "appr.create", "title": "建单审批",
   "submitPermission": "biz.measurement.create",
   "steps": [{ "title": "录入员", "approver": "u-op" },
             { "title": "会签", "mode": "all", "approvers": ["u-op", "u-admin"] },
             { "title": "大额才审", "when": "payload.amount > 100", "approver": "u-admin" },
             { "title": "水厂A", "orgId": "o-a" },
             { "title": "超管", "role": "super_admin" }],
   "onApprove": "appr.create.approved", "onReject": "appr.create.rejected" }]
```

- `POST /api/approvals/:id/submit`（body: `resourceId`, `payload?`）；有 `submitPermission` 时先判权限
- `GET /api/approvals`（我发起的 + 当前待我审批的）
- `GET /api/approvals/definitions`（发起页选定义）
- `POST /api/approvals/instances/:instanceId/approve|reject|withdraw|transfer|add-sign`（transfer/add-sign body: `to`）
- `mode:"all"` 会签（全部通过才推进）、`mode:"any"` 或签（缺省）；`when` 为假的步骤提交时跳过
- 步骤可写 `timeoutHours` + `timeoutAction`（notify/approve/reject/escalate）；`escalate` 需 `escalateTo`；进入该步时写 `deadlineAt`，leader 每 60s 扫描
- 每步审批人可写 `approver` / `role` / `orgId`；提交时解析成用户快照（组织/角色后续变化不改历史）
- 通过/拒绝回调带 `payload`：`{instanceId, resourceId, payload, decision, comment}`
- 回调失败写 `modu_outbox` 的 `approval.callback`，按既有重试/死信语义处理，不再静默吞掉
- 审批推进用 CAS（`status=pending + current_step`）；通过/拒绝/撤回单独写审计
- `POST /api/approvals/instances/:id/add-sign`（body `to`）：当前审批人加签
- 代理：`.modu/delegations.json` 的 `{from,to,startsAt?,endsAt?}`；窗口内 `to` 可代表 `from` 投票，步骤记 `decidedBy` + `delegatedFrom`
- 页面：`#/approvals` 支持发起/通过/拒绝/转交/撤回；加签目前走 API
- SLA 超时只做单步动作（提醒/自动通过/自动驳回）；升级到上级/加签/代理未做

## 4.10.5 变更历史（P3 v1）

- 命令提交后按 `patch` 记录 `modu_history`：`resource / row_id / actor / command / run_id / snapshot`
- `GET /api/history?resource=modu_app.tasks&rowId=<id>` 返回按时间升序的快照 + 字段 diff
- 页面：`#/history`
- 权限：按资源 `read` 权限码校验
- 覆盖命令写 + 项目库数据代理写（POST/PATCH/DELETE）
- 查询按 `fieldPolicies` 裁剪 hidden 字段
- 命令 delete 仍无写前快照；外部数据源写不记录（没有 after 快照）；保留期/归档未做

## 4.10.6 打印模板中心（P3 v1）

- 模板文件：`.modu/templates/<id>.html` + 可选 `<id>.json`（`title` / `description` / `page`）
- 模板中心：`#/print-templates`（列表、JSON 数据、HTML 预览、生成 PDF）
- 端点：`GET /api/print/templates`、`POST /api/print/templates/:id/preview|render`
- 渲染服务：`MODU_PRINT_URL`（缺省不装 PDF 引擎；预览不需要渲染服务）
- 占位符仍是 `{{path}}` / `{{#each}}` / `{{#if}}`，数据 HTML 转义
- 写模板仍走 headless 文件通道，页面只读

## 4.10.6.1 软删除/恢复（P3 v1）

```jsonc
{ "version": 1, "id": "note", "table": "note", "title": "记录",
  "softDelete": true, "columns": [{ "name": "title", "type": "string", "required": true }] }
```

- 迁移自动加 `deleted_at`（引擎管理，spec 不声明）
- 项目库读默认 `deleted_at is null`
- `DELETE /api/data/<ds>/<resource>?id=<id>` 改为打标，不物理删
- `PATCH /api/data/<ds>/<resource>?id=<id>&restore=1` 恢复
- 命令 `delete` 仍是物理删除；外部数据源不支持软删

## 4.10.7 重复任务模板（P3 v1）

`.modu/recurrences.json`：

```jsonc
[{ "version": 1, "id": "daily-report", "title": "每日巡检",
   "cron": "0 9 * * 1-5", "timeZone": "Asia/Shanghai",
   "command": "task.create", "actor": "u-ops",
   "input": { "title": "巡检 {{today}}", "due_date": "{{today}}" } }]
```

- 只编译成普通调度条目（`recurrence.<id>`），写入仍走命令管道
- `cron` 或 `everyMinutes` 二选一
- 模板变量只有 `{{today}}` / `{{date}}` / `{{iso}}`，触发时展开
- 不是 RRULE 引擎；复杂重复规则用 cron 表达

## 4.11 页面配方（P2 v1）

常见页面装配可以写成**配方**，编译成普通 PageSpec 后再校验/渲染：

```bash
modu recipe task-list-detail.recipe.json --out .modu/specs/task-list-detail.json
```

```jsonc
{
  "version": 1, "kind": "recipe", "recipe": "list-detail",
  "id": "task-list-detail", "title": "任务台账", "model": "modu_app.tasks",
  "fields": ["title", "status", "due_date"],
  "formFields": [{ "name": "title", "label": "标题", "required": true }],
  "createCommand": "task.create", "updateCommand": "task.update"
}
```

```jsonc
{
  "version": 1, "kind": "recipe", "recipe": "master-detail",
  "id": "project-tasks", "title": "项目任务",
  "master": { "model": "modu_app.projects", "fields": ["name", "status"] },
  "detail": { "model": "modu_app.tasks", "fields": ["title", "status"], "foreignKey": "project_id" }
}
```

```jsonc
// 统计卡
{ "version": 1, "kind": "recipe", "recipe": "dashboard", "id": "shop-dashboard", "title": "经营总览",
  "model": "modu_app.orders",
  "stats": [{ "label": "订单数", "field": "id", "agg": "count" },
             { "label": "销售额", "field": "amount", "agg": "sum", "unit": "元" }],
  "charts": [{ "title": "按状态", "type": "bar", "select": "status,id(count)",
               "group": "status", "xField": "status", "yFields": ["id_count"] }],
  "filter": { "field": "status", "label": "状态" } }

// 分组设置表单
{ "version": 1, "kind": "recipe", "recipe": "settings", "id": "shop-settings", "title": "店铺设置",
  "model": "modu_app.settings",
  "fields": [{ "name": "shop_name", "label": "店名", "required": true }],
  "command": "settings.save" }

// 分步表单
{ "version": 1, "kind": "recipe", "recipe": "wizard", "id": "onboarding", "title": "入驻引导",
  "steps": [{ "title": "基本信息", "fields": [{ "name": "company", "label": "公司名" }] },
             { "title": "联系人", "fields": [{ "name": "contact", "label": "联系人" }] }],
  "command": "onboarding.submit" }

// 日历：选日 → 按 dateField 过滤
{ "version": 1, "kind": "recipe", "recipe": "calendar", "id": "shop-calendar", "title": "订单日历",
  "model": "modu_app.orders", "dateField": "order_date", "fields": ["order_no", "amount"] }

// 树：扁平行按 parentId 组树
{ "version": 1, "kind": "recipe", "recipe": "tree", "id": "org-tree", "title": "组织树",
  "model": "modu_app.orgs", "fields": ["id", "parent_id", "name"] }

// 地图：Chart map（必须提供 GeoJSON）
{ "version": 1, "kind": "recipe", "recipe": "map", "id": "region-map", "title": "区域分布",
  "model": "modu_app.orders", "select": "region,id(count)", "groupBy": "region",
  "nameField": "region", "valueField": "id_count", "mapName": "demo", "mapData": { "type": "FeatureCollection", "features": [] } }

// 打印按钮：命令 print → 附件下载
{ "version": 1, "kind": "recipe", "recipe": "print", "id": "invoice-print", "title": "打印发票",
  "command": "invoice.print", "input": { "id": { "$state": "/selectedId" } }, "label": "打印发票" }

// 全局搜索：每资源一个 contains 字段
{ "version": 1, "kind": "recipe", "recipe": "search", "id": "global-search", "title": "全局搜索",
  "resources": [{ "model": "modu_app.orders", "field": "order_no", "label": "订单" },
                { "model": "modu_app.customers", "field": "name", "label": "客户" }] }
```



v1 支持 `list-detail`（列表 + 详情 Drawer + 新建/编辑 Modal + 写后刷新；可配 `search` 搜索框）与 `master-detail`（主表选中 → 子表按外键过滤，只读子表）。配方是编译期模板，产出物仍是 PageSpec；`dashboard`/`wizard` 用同一编译器扩展。

# 第五部分 · 落地业务场景（端到端）

> 五个场景由浅入深，覆盖 §4.1 五档中的 ①③④ 与纯读页面。落地入口有三条，产出物**同一份 spec**：
> **A. 手写 JSON + CLI**（写 `<项目>/.modu/specs/<id>.json`，`npm run modu -- validate <目录>/.modu/specs` 校验，最常用）；
> **B. AI 生成**（把 `npm run modu:prompt` 的输出当系统提示词，产出 spec 落盘或经 MCP `submit_spec` 停在提案，人工过目后应用）；
> **C. 外部引擎编译**（工作流引擎的 `definition.form` 经 `npm run modu -- compile-workflow` 编译成 spec，见 workflow-binding.md）。
> 没有配置台（studio 已于 2026-11-01 删除）；评审面是驾驶舱 `npm run dev:cockpit`（只读 + 提案），
> 业务面是 `npm run dev:workbench`（:5189），后端是 `npm run dev:server` 或 `npm run apps -- start --only <案例>`。

## 场景 A · 只读监管工作台（浏览 + 联动 + 统计）

**需求**：左侧组织树，点组织 → 右侧出详情与该组织成员；顶部四个统计卡；全程只读（数据源是客户生产库）。

**分档**：纯读页面（PageSpec），无规则/命令。

**落地步骤**：

1. **接数据源**（写 `.modu/datasources.json`）：一条 `postgrest` 记录，填 `baseUrl` 与 `schemas`，凭据只填**引用名**
   （`authRef: "MODU_PG_TOKEN"`，值由运行时凭据后端解析，不落库、不进产物、不进日志）→
   `npm run modu -- validate <项目目录>/.modu/specs --project=<项目目录>` 校验形状（`--project` 附带校验 `project.json` 的 auth 档位一致性）。
   REST 类数据源用 `rest` kind 手工声明资源；体验用 `mock`（内存、零网络）。可照抄 `examples/bi-readonly/.modu/datasources.json`。
2. **编排页面**（写 `.modu/specs/org-workbench.json`）：`elements` 是扁平 map，先写根 `Stack(vertical)`，
   再放左右两个 `Col`：左列 `OrgTree`（业务物料），右列 `Descriptions` + `DataTable`；顶部 4× `Card+Stat`。
   （没有画布可拖，元素就是 JSON 节点；`examples/` 里有同类页面可参照。）
3. **装数据**：一个隐形 `Text` 挂 `mount` 动作（打开时 → `resource.list` 取 `ia_csc.region_org` → `into: "/orgs"`）。
4. **联动**：`OrgTree` 的 `select` 事件写 `/selected`、`/selectedRecord`；成员表挂 `watch /selected` →
   取 `ia_csc.region_user`、`filter: { "org_id": { "$state": "/selected" } }` → `into: "/members"`。
   （v2 自取数拼法更省：`DataSelect` 选中自动广播信号 `orgId`，成员表 `DataList` 的 filter 直接 `{ "$signal": "orgId" }`——
   一次连线完成，零动作配置。）
5. **统计**：`Stat.value` 绑 `{ "$computed": "countWhere", "args": { "rows": {"$state":"/orgs"}, "field": "org_type", "value": "中心区域" } }`，
   或整体用 `DataStat`（资源 + aggregate=count + filter 点选）。
6. **校验与挂载**：`npm run modu -- validate <项目目录>/.modu/specs` 过校验 → 在 `.modu/menus.json` 加一条
   `{ "kind": "link", "path": "/pages/org-workbench", "permission": {...} }` → 重启 `serve` 后 workbench 同应用可见。

完整逐步教程（每一步写什么、哪些坑、暴露的边界）见
[handbook-org-workbench-case.md](handbook-org-workbench-case.md)；页面 DSL 语法见第三部分。

## 场景 B · 业务判断规则（进水水质超标判定）

**需求**：同一套「进水水质记录」系统卖给多个污水厂，**各厂超标标准不同**（A 厂 COD 限 30、B 厂限 50）；
改阈值不能发版；超标记录在列表里高亮并给结论。

**分档**：②a 以内 → ① 规则 + 参数表。

**落地**：

1. **参数表**（客户管理员在业务界面维护，即时生效、带审计）：
   `modu_param` 里为 A、B 项目各录 `cod`/`nh3n` 等阈值（scope 可按 `site:<id>` 区分）。
2. **规则**（`.modu/rules.json`，即 §4.3 的 `inlet-exceed` 全文）——注意 `when` 里只有 `params.<key>` 引用，没有数字。
3. **项目差异** = 覆盖记录，不是第二份规则。阈值差异全部落在参数表，规则文件可以一字不改；
   B 厂要多一条判定时才需要动配置——用 `extend` 往 base 规则前/后追加分支：

   ```jsonc
   // 项目 B 的 rules.json：一条覆盖记录（layer/kind/op/spec 四键）；
   // judge 规则的 extend 形态是 { rules: { after/before: [分支] } }
   { "layer": "project", "kind": "rule", "op": "extend",
     "spec": { "id": "inlet-exceed",
               "rules": { "after": [ { "when": "row.tn > params.tn",
                                       "then": { "conclusion": "总氮超标", "level": "warn" } } ] } } }
   ```

4. **页面消费**（两处任选）：
   - 页面级即时计算（简单判断）：`Tags` 的 props 绑
     `{"$expr": "row.cod > params.cod ? 'warn' : 'ok'", "env": {"row": {"$state": "/selectedRecord"}, "params": {"$state": "/params"}}}`；
   - **规则级复用**（推荐）：结论要在多个页面/命令里一致时引用具名规则 `inlet-exceed`
     （judge 规则带有序分支与结论对象，页面里没法用一行 `$expr` 替代），
     由命令插槽或服务端求值落库——**落库结论唯一权威在 server**。
5. **验证**：`npm run verify:logic` 断言 7 就是这个场景——改参数表阈值，结论随之改变，spec 与代码零改动。

## 场景 C · 录入与写库（计量单录入）

**需求**：用户在界面录一条计量（选合同子项、填数量）→ 自动补合同单价 → 算金额（含税率）→
校验「累计不超合同量、期次已开放」→ 超人工阈值转人工 → 落库 + 审计 + 通知。**任何一步不能绕过权限与事务。**

**分档**：要写库 → ④ 命令（配置见 §4.5 的 `measurement.create` 全文）。

**落地**：

1. **定义命令**（`.modu/commands.json`，§4.5 原文）——注意 idempotentBy 用 `["itemId","period"]` 防重复录入。
2. **定义校验规则**（被 validate 引用、结论写入 decision 的具名规则；命中即拒、默认放行）：

   ```jsonc
   { "id": "measurement.over-qty", "kind": "judge", "inputs": ["existing", "input", "item", "params"],
     "rules": [
       { "when": "(existing.qty ?? 0) + input.qty > item.totalQty * (1 + params.allowOverPct)",
         "then": { "allow": false, "reason": "累计计量超出合同允许量" } }
     ], "default": "auto" }
   ```

   > 若业务要求「金额超阈值转人工」，改用 `decide` 整槽简写
   > `"derived.amount > params.manualThreshold ? 'manual' : 'auto'"`，此时不要再让 validate 写 decision
   > （见 §4.5 的「以最后一次赋值为准」）。

3. **页面接线**（弹层 + 表单 + 命令 + 分支反馈）：

   ```jsonc
   // Modal（open 绑状态）内放 DataForm，submit 事件驱动命令
   { "type": "DataForm",
     "props": { "fields": [ { "name": "itemId", "required": true },
                            { "name": "qty", "required": true }, { "name": "period", "required": true } ] },
     "events": { "submit": [
       { "kind": "command.invoke", "command": "measurement.create",
         "input": { "$event": "values" }, "into": "/cmdResult", "loadingInto": "/saving" },
       { "kind": "if", "when": { "$state": "/cmdResult/ok" },
         "then": [
           { "kind": "notify", "type": "success", "message": "已录入" },
           { "kind": "state.set", "path": "/formOpen", "value": false },
           { "kind": "state.reset", "path": "/rows" } ],
         "else": [
           { "kind": "notify", "type": "error",
             "message": { "$template": "录入被拒绝：${/cmdResult/error/message}" } } ] }
     ] } }
   ```

4. **写入通道**：命令执行器在 server（`POST /api/cmd/measurement.create`，fastify + PGlite 事务 + outbox + 审计 +
   各插槽耗时）。示例项目里可用 `mock` 数据源（内存、会话级）跑通全链；**真实数据源上的写动作在前端被第 0 层门禁拦截**，
   前端永不直连数据源写入（铁律 2）。多入口天然收敛：Excel 导入、外部 API 推数、定时重算**都调同一条命令**，逻辑只写一份。
5. **验证**：重复提交同 key → 返回首次结果（审计 `status: "replay"`）；超量校验命中 →
   `DECISION_REJECTED`（reason 即规则给出的拒绝理由，`decision` 原始结论进审计）；事务内任何失败整体回滚。
   全链路时序与幂等由 `npm run verify:logic` 断言 11 系列守护（含「persist 落库含 `$decision` 解析为结论值」）。

## 场景 D · 审批流转（整改单状态机）

**需求**：整改单 `draft → pending → approved/rejected → void`；提交前资料完整度必须 100%；
审批要 `biz.order.approve` 权限；审批通过触发台账生成。

**分档**：③ 状态机 + ④ 流转命令。

**落地**：

1. **状态机**（`.modu/machines.json`，§4.4 的 `work-order` 原文）。`guard: "row.completeness == 100"` 挡住资料不全的提交；
   `effect: "order.approve"` 指向审批通过后要执行的命令。
2. **页面**：操作区按钮由 `availableTransitions(machine, from, env)` 生成——**只渲染当前状态可用的动作**，
   页面里没有任何 `if (status === …)`；点击触发
   `command.invoke { "command": "transition.work-order.submit" }`，走命令同一条管道（权限/事务/审计），
   状态机校验插在 validate 之后、persist 之前。
3. **这张状态图直接画给客户确认——它就是验收依据**。缺驳回边、不可达状态会被 `validateLogic` 报告。
4. **权限**：`permission: "biz.order.approve"` 走 casbin（服务端判定；前端只管按钮显隐）。
   数据可见范围（谁能看到哪些单）另挂在「角色 × 权限码」的 `data_scope` 上，由服务端下推条件——与状态机正交。

## 场景 E · 外部集成（ERP 取价 + 通知推送）

**需求**：录入计量时从 ERP 取合同单价（§4.5 enrich 已接线）；审批通过后把结果推给外部工作流系统。

**分档**：④ 命令内的集成调用（read 在事务前、write 在提交后）。

**落地**：

1. **集成定义**（`.modu/integrations.json`，§4.6 的 `erp.contract-price` 原文，`effect: "read"`）。
2. **命令内使用**：enrich 插槽 `{ "call": "erp.contract-price", "with": { "itemId": "$input.itemId" }, "into": "price" }`
   ——多步链直接追加（合同 → 负责人 → 部门，后步引用前步 `into`），同参自动缓存。
3. **写副作用放 afterCommit**（`effect: "write"` 的集成只允许在这里）：

   ```jsonc
   "afterCommit": [
     { "call": "workflow.push", "with": { "runId": "$input.itemId", "amount": "$derived.amount" },
       "into": "push", "onError": "continue", "default": { "skipped": true } }
   ]
   ```

   失败不回滚已提交事务（审计标 `retryable: true`，可重试）；对账证据是每次调用落的 `integration_call_log` 快照。
4. **边界自检**：这个链最多 8 步、单次 3s、整链 10s——需要循环批量或人工审批分支时，
   说明它是**流程**，应整段交给外部工作流系统（铁律 8：集成，不重造）。

---

# 第六部分 · 治理、验证与常见陷阱

## 6.1 改完必须跑的验证

```bash
npm run verify:logic        # L2 业务逻辑契约（规则/状态机/命令管道/覆盖合并/预算/快照；零网络）
npm run verify:dsl          # DSL 测试工件：示例项目三层用例 + 完整性/零网络/反向断言（零网络）
npm run verify:formal       # 形式化保障：PBT 性质 + 穷举模型检查 + 实现回放 + MBEL 语料（零网络）
npm run verify:authoring    # 编排契约（catalog 级）：物料目录 / 校验拒收 / spec 顶层形状
npm run verify:provider     # 数据层：写通道被拦截 + 零写请求出网 + 请求全为 GET
npm run verify:iam          # IAM 契约（用户/角色/组织/权限/超管保护）
npm run check:boundaries    # 架构边界（内核不依赖数据源 SDK / 业务 feature；server 白名单）
npm run modu:validate       # 页面 spec 校验（与浏览器同一 validateSpec；--json 供 CI/agent）
npm run typecheck           # 各 workspace tsc --noEmit
npm run verify:surfaces     # 两个壳的产物裁剪与互不包含（workbench 不含 cockpit 六面，反之亦然）
npm run build               # 构建 workbench 产物（headless 后只剩一个壳）
# 浏览器层（需构建产物）
npm run verify:system:browser   # 系统管理骨架端到端：wasm 建库/增删改/刷新后仍在/零非 GET
```

三条不可妥协的断言：**写操作未产生任何网络请求**（provider 层拦截在 fetch 之前）、
**浏览器整场会话零非 GET**、**无控制台错误**。全绿才算完成。

## 6.2 权限与数据范围（DSL 的外部约束）

- **功能权限**：casbin（RBAC + keyMatch2 + `*`）管「谁能访问哪个资源/动作」→ 403 在服务端判；
  页面/命令上的 `permission` 码只是声明，前端判定仅 UX。
- **数据权限**：`data_scope`（五档 `self/own_org/own_org_subtree/tenant/custom`）挂在**角色 × 权限码**上，
  由服务端下推成查询条件；同一个 filter builder 对 PG/REST/Mock 产出一致效果（不依赖 RLS）。
- **评审面准入**：驾驶舱只绑 127.0.0.1（本机信任边界），配置写入仍只走 MCP / `modu admin iam` / 文件 + 校验；
  最后一个超管不可删除/降权，超管操作强制审计。

## 6.3 常见陷阱（多数在 AGENTS.md 有血泪记录）

| 现象 | 根因 |
|---|---|
| 菜单整段消失 | 各端 `vite.config.ts` 必须用 `define` 显式写死 `BUILD_SURFACE`（缺省是 workbench）；端归属靠它区分，别依赖默认值 |
| 浏览器白屏 `Buffer is not defined` | `packages/core/src/polyfills/buffer.ts` 必须是两端 `main.tsx` 第一个 import（tsc 与构建都不报错） |
| 配置写了、运行时没生效（如 PostgREST 401） | `.env` 在仓库根，两端必须 `envDir: repoRoot`，否则 `import.meta.env.VITE_PG_*` 全是 undefined |
| 后启动的一端「改了没生效」 | 端口必须按端区分（workbench 5189 / cockpit 5191，`vite-plugins/ports.ts` 单一事实源，`strictPort: true`，占用即失败绝不顺延） |
| dev 打不开、控制台 `Invalid FS bundle size: 566 !== …` / `Expected 'application/wasm'` | Vite 预打包搬走了 wasm/data 资产——`optimizeDeps.exclude: ["@electric-sql/pglite"]`；MBEL wasm 用 `?url` 导入、hub/静态服务返回 `application/wasm`。**只影响 dev**，优先查预打包不查业务代码 |
| 表达式条件「永远成立」 | 历史缺陷已修：未知 `$` 算子现在校验期与运行期都报错；新页面不要再写 `$cond` |
| 规则里写了 `100` 这类数字 | 内联阈值会被校验告警——阈值进参数表 `params.<key>`（结构常量走豁免白名单） |
| 页面里 `sequence` 串写动作 | 反模式：改用 `command.invoke`，事务/幂等/审计只在命令管道里有 |
| `now()` 与 `date()` 比较结果诡异 | v0.3.7 时代两者不同时基（已随 v0.5.0 升级修复，现为同基 epoch-ns）；时间仍推荐经 env 显式传（`params.nowNs`），求值可复现 |
| validate 明明拒了却落库成功 | `decide` 在 validate 之后执行、会覆盖 decision——校验写 decision 的命令不要再放 decide 槽 |
| 浏览器端集成调用报 `INTEGRATION_RUNNER_MISSING` | 设计如此：外部 I/O 执行器只有 server 注入；浏览器零网络 |

## 6.4 判定速查：这个改动落哪端 / 哪份 DSL

```
改「页面长什么样、怎么联动」            → PageSpec（手写 JSON / AI 生成 / MCP 提案 / 外部引擎编译）
改「一行数据合格吗、这个值怎么算」      → RuleSpec + 参数表
改「这张单现在能做什么」               → StateMachineSpec
改「一次写库的完整用例」               → CommandSpec（插槽；算法特殊才写插件）
调「外部系统」                        → IntegrationSpec + 插槽 call
改「阈值/班次/映射」                   → 参数表（业务界面，不发版）
改「谁能看/谁能做」                    → casbin + data_scope（编辑走 `modu admin iam set`，评审面看驾驶舱权限矩阵）
新增「一种数据源」                    → kind 注册（buildProvider/introspect/test），内核零改动
```

---

# 第七部分 · 文档地图

| 文档 | 内容 |
|---|---|
| [AGENTS.md](../AGENTS.md) | **纲领**（十条铁律 + 三层三端 + 边界 + 验证），与本文件冲突时以它为准 |
| [handbook.md](handbook.md) | 编排手册：PageSpec 逐字段参考、物料契约写法、CLI、可玩练习 |
| [handbook-org-workbench-case.md](handbook-org-workbench-case.md) | 全程可视化搭出组织架构工作台的逐步教程 |
| [requirements/business-logic.md](requirements/business-logic.md) | L2 业务逻辑设计全文（五档论证、MBEL 实测、18 条验收断言、端归属） |
| [requirements/dsl-testing-and-formal.md](requirements/dsl-testing-and-formal.md) | DSL 可测试性与形式化方案（spec 测试工件三层 + runner、TLA+/PBT/一致性语料、表达力台账） |
| [requirements/page-editor-v2.md](requirements/page-editor-v2.md) | 页面编排 v2–v2.3（组件模型、信号、画布、写门禁） |
| [requirements/datasources.md](requirements/datasources.md) | 数据源种类、schema 获取与人工定义 |
| [requirements/iam.md](requirements/iam.md) / [system-skeleton.md](requirements/system-skeleton.md) | 平台 IAM / 项目自带系统管理骨架 |
| [requirements/integration.md](requirements/integration.md) | L3 外部集成（BI/工作流/SSO/Webhook） |
| [requirements/backend-reuse-and-permission.md](requirements/backend-reuse-and-permission.md) | 后端复用评估 + 权限路线定论 |
| [requirements/studio-scope.md](requirements/studio-scope.md) | studio 产品形态 v2（项目模型、发布与运行） |
| [requirements/ai-authoring.md](requirements/ai-authoring.md) | AI 生成入口（LLM 通道边界、提案闸门） |

---

> **最后一句**：这套 DSL 的所有设计都服务同一个判断——
> **统一骨架、契约、扩展点和数据模型；逻辑差异只出现在可 diff 的配置或受控的代码插件里。**
> 当你想「写个组件把逻辑 hardcode 进去」时，先回到 §4.1 的判定流程问一遍。
