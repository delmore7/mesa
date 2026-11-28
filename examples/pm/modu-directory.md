# pm · 项目管理 —— `.modu` 目录逐文件拆解

> 读者：要改这个案例、或者要照着它起一个新案例的人。业务语义在 [business.md](business.md)，怎么跑在 [README.md](README.md)。

## 1. 全景

```
examples/pm/
├── README.md / business.md / modu-directory.md
└── .modu/
    ├── project.json        manifest：auth=password、features、resources.include
    ├── datasources.json    一个 pglite（项目自有库）
    ├── models.json         5 张业务表（customer/project/task/milestone/closure）
    ├── rules.json          6 judge + 2 compute
    ├── commands.json       9 条命令（含 2 条 batch）
    ├── schedules.json      2 条 cron（08:30 / 08:45）
    ├── iam.json            4 角色 · 5 用户 · 数据范围 tenant/self
    ├── menus.json          「项目管理」分组 + 6 个链接
    ├── system.json         { "version": 1 }
    ├── specs/              6 个 PageSpec v2
    │   ├── pm-overview.json      总览：4 指标卡 + 2 服务端聚合图表 + 按项目燃尽图
    │   ├── project-list.json     台账：立项表单 + 行操作结项 + 结项表单
    │   ├── task-board.json       跟踪：DataSelect 信号 → Kanban/列表/Gantt 三视图 + 新建/编辑任务抽屉 + 进度抽屉
    │   ├── milestone-list.json   里程碑：挂/达成
    │   ├── customer-list.json    客户：建档 + 点行看关联项目
    │   └── overdue-board.json    预警：扫描表单 + 两张 late=true 表
    ├── seeds/              customers / projects / tasks / milestones / closures（演示锚点 2026-11-17）
    └── tests/              rules 9 · commands 9 · pages 6 · scenarios 1（107 用例）
```

## 2. project.json —— 端归位

`auth: "password"`：账号口令登录、无组织树。features 带 `system`（系统管理五页归骨架 React，v2.7 口径的 spec 化例外）。`resources.include = ^modu_app\..*$`：应用清单的资源白名单只放行项目自有库的表。

## 3. models.json —— 五张表的取舍

- **业务主键外键**：`projects.customer_code → customers.code`、`tasks/milestones/closures.project_code → projects.code`，全部指向声明了 `unique` 的业务键而非隐式 id——种子与用例都能按编码书写（shop 同款约定；种子导入已按 models.json 拓扑序，父表先铺）。
- **date 列**：`start_date` / `due_date` / `plan_date` / `closed_on` 用模型 `date` 类型，值是 "YYYY-MM-DD" 串——MBEL 的 `date()` 把它解析成 epoch-ns，与 `now()` 同基可比（规则与扫描命令的时间判定全部建立在这上面）。
- **两把乐观锁**：projects / tasks `optimisticLock: true`（迁移自动加 version 列）。命令通道不校验 ifVersion，所以 `task.progress-check` 里显式判 `expectedVersion`——并发保护说出口。
- **`late` 标记列**：任务和项目各一把，**唯一写入口是扫描命令**（task.progress 重算当行是第二入口）。页面只读——「谁改的标记」永远只有一个答案。
- **`closure` 只增不改**：一项目可有多条结项纪要（补记/复盘），不复写。

## 4. rules.json —— 六道闸门 + 两个延期定义

judge 规则把多条校验合并成一条（decision 以最后赋值为准），每条拒绝说人话（页面原样弹出）：

| 规则 | 读什么 | 拦什么 |
|---|---|---|
| `customer.create-check` | input/entity（beforeLoad 查重） | 编码空 / 已存在 |
| `project.create-check` | input/entity/customer | 查重 / 客户不存在 / 日期倒挂 |
| `task.create-check` | input/entity | 项目不存在 / 已结项 / 日期倒挂 |
| `project.close-check` | input/entity + **with 注入的三个探针** | 项目状态 / 日期必填 / todo / doing / pending 里程碑 |
| `milestone.create-check` | input/entity/project | 同名 / 项目不存在 / 已结项 |
| `milestone.reach-check` | input/entity | 不存在 / 已达成 |
| `task.progress-check` | input/entity | 不存在 / 越界 / 版本不符（expectedVersion 可选） |

compute 规则是两个延期定义（batch steps 与命令 compute 槽共用同一套判定语义）：

```
task.late-flag    = 有截止日 && 没做完 && date(due_date) < today_ns
project.late-flag = active && 有截止日 && date(due_date) < today_ns
```

`today_ns` 是 epoch-ns：`date("YYYY-MM-DD")` 与 `now()` 同基可比（v0.5.0，dsl-guide §402）。做完了不算延期、已结项不算延期——「延期预警」而不是「逾期追责」。

## 5. commands.json —— 9 条命令，三种幂等键形态

| 命令 | 幂等键 | 为什么 |
|---|---|---|
| `customer.create` / `project.create` | `["code"]` | 编码即业务键；重复提交返回首次结果，与「编码唯一」同向 |
| `customer.update` / `project.update` / `milestone.update` | `["reqId"]` | 编辑是反复操作（同一业务键会被改多次），幂等键必须每次现算；可选字段在 compute 槽回填当前值，不传的字段不会被打空 |
| `task.create` / `milestone.create` | `["projectCode","title"|"name"]` | 业务键组合，防表单双击 |
| `task.progress` | `["reqId"]` | 进度可反复改，业务字段当幂等键会把「设回 50」吞掉（shop inventory.adjust 同款）；页面用 `string(now())` 现算 |
| `milestone.reach` / `project.close` | `["milestoneId"|"code"]` | 一次性推进，同 id 重放返回首次结果 |
| `task.scan` / `project.scan` | `[]`（batch 专属） | 每次按基准日全量重跑 |

**完成时间戳**：`task.progress` 在状态推到 done 时写 `completed_at`（取显式传入的 today；重开任务清空）——数值列算不出「哪天完成的」，燃尽图的历史线只能靠这个时间戳重建（README G9）。

**结项的跨行闸门**：`project.close` 的 beforeLoad 挂三个受控读探针（`{from: modu_app.tasks, by: {project_code, status: "todo"}, into: "probeTodo"}`……），等值读返回首行——**绑定有值 = 存在跨行事实**；validate 槽用 `{rule, with: {probeTodo...}}` 注入给规则。内核没有「计数读」插槽，这是「全部完成才能结项」在受控读词汇内的表达，不需要改内核。

**可选字段一律 compute 兜底**：表单留空的字段在命令入参里是 undefined，persist 直写 `$input.x` 会整条拒绝（`STEP_REF_DANGLING`，README G6）。所以所有可选项先落 derived（`input.type == nil ? "delivery" : input.type`、其余 `x == nil ? nil : x`），persist 只写 `$derived.*`。注意**输入键名是 camelCase**（`startDate`），列名是 snake_case（`start_date`）——`nil("start_date")` 读的是 `input.start_date`，会静默取到 nil。

**扫描命令**：`slots: {}` + `persist: []` + `batch`（shop replenish.scan 同款）。steps 每行先算 `derived.today_ns`（`input.today != nil ? date(input.today) : now()`），再跑 `task.late-flag` / `project.late-flag` 规则，persist 写回**同一行**。today 缺省回退墙钟：调度 input 是静态 JSON 传不了「今天」（G1），回退让调度路径照样算对；页面/测试显式传 today 可复现。

## 6. schedules.json —— 双 cron + 专用身份

```
pm.task.overdue-scan     cron "30 8 * * *"  Asia/Shanghai  runMissed  command: task.scan     actor: u-scheduler
pm.project.overdue-scan  cron "45 8 * * *"  Asia/Shanghai  runMissed  command: project.scan  actor: u-scheduler
```

- `actor` 必须是 iam.json 里存在的用户——调度身份同样要过命令权限判定，`r-sched` 只授两条扫描码。
- `input` 不带 today（静态 JSON 取不到动态时间），compute 槽回退 `now()`。
- 两条错开 15 分钟，避免同窗口抢调度锁。

## 7. iam.json —— password 档的授权源

`orgs: []`、users 无 orgId。三个可登录业务角色 + 一个调度身份：

- **`r-manager`（项目经理）**：6 页 `tenant` + 全资源 read/update + 全部 9 条命令码。
- **`r-member`（项目成员）**：项目/客户/里程碑 `tenant` 读；**任务 `self`**（`owner_id` 是 `$actor` 盖章的创建人）；命令只有 `pm.task.progress` / `pm.milestone.reach`。
- **`r-sched`（调度）**：只有两条扫描命令码。
- **`r-super`**：系统管理五页 + 全部兜底。

权限码三段式：页面 `modu.page.<spec-id>.read`、资源 `modu.resource.modu_app.<table>.read|update`（删除类码不生成，v2.6 ②）、命令 `pm.<domain>.<action>`。口令不在这份文件里（铁律 1）——`node scripts/seed-example-credentials.ts --project examples/pm --password modu1234` 首启种入。

## 8. specs/ —— 六个页面的装配要点

| 页面 | 装配 |
|---|---|
| `pm-overview` | 4 个隐形 loader（项目/里程碑台账 + `select: "status(group),id(count)"` + `group` 的两条服务端聚合）→ `Stat`×4（`$computed` count/countWhere）+ `Chart` bar/hbar；**燃尽区**：DataSelect 广播 `burnProject` → `Burndown` 按 `project_code` 自取任务行，物料按 `completed_at` 重算每日剩余并画理想/实际两条线（未选项目不渲染，G7） |
| `project-list` | admin 形态：PageHeader + Buttons（新建项目）+ 4 张 Stat 统计卡 + DataTable（行操作「编辑 / 结项」按 key 分流打开对应抽屉）+ 三个 Drawer（新建表单直通 `project.create`；编辑表单 `initialValues` 按列回填 → `project.update`；结项表单 → `project.close`）+ 详情 Drawer（Descriptions + watch 按项目编码重取任务表）。表单字段名 = 命令入参名 |
| `task-board` | `signals.projectCode` + `DataSelect(broadcast)`；三视图全部 `filter: {"project_code": {"$signal": "projectCode"}}`（未选项目看板/甘特整块不渲染，G7）。**新建任务抽屉**：项目走 DataSelect（change → `/newExtra/projectCode`，提交时从 state 取；未选/已选各有提示），表单字段 title/description/assignee/priority/startDate/dueDate/note → `task.create`。**点行打开编辑抽屉**（`initialValues` 按列回填 → `task.update`，项目归属只读）；行操作「更新进度 / 编辑 / 标记完成」按 key 分流；列表展示故事描述列（列宽显式化 + `scrollX: 1200`：内容区窄时表格内部横滚，不再撑宽整页）；甘特 `progressField: "progress"` 分段显示已完成比例、**两行刻度**（上行自然月 `YYYY-MM`、下行周一对齐的 `MM-DD`，跨年自动换年）、悬停带进度 |
| `milestone-list` | admin 形态：PageHeader + 挂里程碑按钮 + 表格（点行开编辑抽屉 → `milestone.update`；行操作「标记达成」→ `milestone.reach`）。**挂里程碑抽屉的项目从下拉选**（DataSelect → `/newExtra/projectCode`，与任务新建同一口径，不再手输编码） |
| `customer-list` | admin 形态：PageHeader + 新建客户按钮 + 表格（行操作「编辑」）+ 三个 Drawer（新建 → `customer.create`；编辑 `initialValues` 回填 → `customer.update`；详情 Drawer：Descriptions + 关联项目表，watch 放在常驻 loader 上按 `customer_code` 重取） |
| `overdue-board` | 扫描表单（today 可留空）→ 两条扫描命令链式执行 → watch `/scanResult` 重取两张 `late=true` 表。页面自身零时钟依赖 |

**写后刷新口径（两条都必须有）**：① 命令成功后行集不自动回流，各表单/行操作的成功分支里显式再 `resource.list` 一次（预警页用 watch 触发重取）；② 这次重取必须带 `"refresh": true`——`resource.list` 默认吃 30 秒查询缓存，不带它拿回的是命令执行前的行集（表现为「点了、提示成功、表格不变」，README G8）。本案例全部 list 动作都带 refresh（含首屏 mount，代价是每次进页面都读库，可接受）。

**聚合图表语法**：`select: "status(group),id(count)"` + `group: "status"`——分组列必须在 select 里显式标 `(group)`（`pgliteQuery.ts` 的 AGG_FORM 校验），出口把聚合列改名 `id_count` 并保留分组列名 `status`，Chart 的 xField/yFields 直接吃这两个键。`group` 参数此前未被运行时下发（README「平台已修」），本案例是它的第一个真实使用者。

## 9. seeds/ —— 演示锚点

| 文件 | 行数 | 走查价值 |
|---|---|---|
| `customers.json` | 4 | 客户下拉的静态 options 与它对齐（G3） |
| `projects.json` | 5 | P-2602 逾期 / P-2604 临期 / P-2509 已结项 / P-2601、P-2603 健康 |
| `tasks.json` | 16 | 覆盖 todo/doing/done × 是否逾期；每行带**故事描述**；**done 行补 `completed_at`**（燃尽图的历史剩余线靠它重建）；T-014 是结项闭环的靶子 |
| `milestones.json` | 7 | P-2602 的 pending 里程碑挡结项；P-2601 三节点 |
| `closures.json` | 1 | P-2509 的结项纪要（closed_by=u-chen） |

锚点日 2026-11-17：扫描一次后 P-2602 与它的 3 个任务翻延期；P-2604 补完 t-014 + 达成里程碑后可完整结项。时间推移后语义漂移，换种子重置（G1）。

**种子行的列必须在模型声明里**：装载器按 models.json 校验列名（防 typo），**隐式 `id` 不在声明里**——种子里写 `"id"` 会让整张表被跳过，日志只有一行 `种子跳过 tasks：第 1 行的列 "id" 不在模型 task 的声明里`。本案例初版就这么踩过（tasks 16 行全丢、customers/projects 正常，症状是「页面没数据但启动没报错」）。种子只写声明过的业务列；行 id 由库生成，页面/测试按业务键或运行时行 id 引用。

**重置演示数据**：种子只在首次铺底（表已有行即跳过）。要把卖完的卖场恢复原样：`npm run apps -- stop --only pm` → 删 `examples/pm/.modu/.data` → 再 start（口令需重种）。

## 10. tests/ —— 三层工件怎么分工

- **rules/（①，13 文件）**：每条 judge/compute 的纯函数用例，`env` 显式给绑定——探针拒绝、幂等语义、日期临界（截止日 = 基准日不算逾期）都在这层钉住。
- **commands/（④，14 文件：13 命令 + 1 权限桩）**：真执行器 + 内存库。三种幂等键各有一个重放用例；`project.close` 用四个项目的 setup 把三个探针的拒绝各演一遍再走成功路径；`project.close.permission.test.json` 用 `setup.permission: "deny"` 桩钉权限先于读写；两条扫描各验证显式 today 与（project.scan 的）墙钟回退路径。
- **pages/（④，6 文件）**：mount 断言请求序列与状态；task-board 钉「信号未就绪零取数 → 写信号路径 → eq 过滤回本项目」的联动；页面不触发命令流（命令由上一层守）。
- **scenarios/（④，1 文件）**：`pm-delivery-loop` 全闭环 9 步对账——建档 → 立项 → 拆任务 → 推进 → 达成 → 双扫描 → 结项 → 页面表单挂里程碑，最终库态逐行核对（closed_by / priority 兜底 / late 重算）。

## 11. 文件如何串起来 —— 一次「结项被拒再成功」的完整路径

1. `project-list` 行操作「结项」→ `events.rowAction` 把整行写进 `/actRow`（同时记 `/actKey`），按 key 分流打开结项 Drawer。
2. Drawer 表单 submit → `state.set /closeVals` → `command.invoke project.close`（input 组装自 `/actRow/code` + 表单值）。
3. serve 的 `/api/cmd/project.close` → casbin 判 `pm.project.close`（成员没有，403）→ 幂等查 `code` → beforeLoad 四个受控读（项目 + 三探针）。
4. validate 槽 `project.close-check`（with 注入探针）→ `probeDoing != nil` → `DECISION_REJECTED / 尚有进行中（doing）的任务，不能结项` → 主事务回滚，页面 error notify 原样弹出。
5. 成员把 t-014 拖到 done（`task.progress`，reqId 现算）→ 任务 done、late 按基准日重算 → 里程碑标记达成（`milestone.reach`）。
6. 再开结项 Drawer 提交 → 探针全空 → persist：projects.status=closed + closures 落一行（closed_by = `$actor`）→ 成功 notify + 关抽屉 + 带 `refresh: true` 重取列表（统计卡同步变化）。
7. 这条链的全部判定与副作用，在 `tests/commands/project.close.test.json` 与 `tests/scenarios/pm-delivery-loop.test.json` 里各有一份机器可读的对照。
