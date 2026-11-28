# pm · 项目管理（案例）

平台自带的示例项目（AGENTS.md 铁律 2 v2.11 ⑦）：它不是教程截图，而是一份**能 `modu check`、能 `modu test`、能起 serve 真跑**的配置。
业务对标 NocoBase「一站式项目管理」方案（nocode.nocobase.com/cn/solutions/all-in-one/project）的**已交付范围**：
项目+任务两级管理、里程碑、延期预警自动跑、按负责人聚合工作量、KPI 看板、关联客户、结项闭环。
NocoBase 自己标注「规划中」的甘特图，本案例用 modu 的 M7 `Gantt` 物料做了**只读视图**（落库通道缺一环，见 G2）；工时与成本不在范围。

它存在的目的有两个：① 把「password 档 + 项目管理闭环 + 看板/甘特物料 + 定时批量扫描 + 存在性探针闸门」这条组合路径钉住；
② 把这条路径上的**平台缺口**说出口（见文末登记表，每条都带实测证据）。

业务只有一句话：客户的项目从立项到结项走一遍——拆任务、盯进度、逾期自动标红、收尾齐了才能结项。

## 1. 目录构成

| 文件 | 内容 |
|---|---|
| `project.json` | `auth: "password"`、features `dashboard/pages/datasources/system`、`resources.include = ^modu_app\..*$` |
| `datasources.json` | 一个 `pglite` 数据源（项目自有库，不是接入数据源） |
| `models.json` | 5 张业务表：customers / projects / tasks（`optimisticLock: true`）/ milestones / closures；date 列、枚举列、业务主键外键 |
| `rules.json` | 11 个 judge（建档/立项/拆任务/结项/里程碑/进度 + 四条编辑闸门）+ 2 个 compute（任务/项目延期标记，`date()` 与 `now()` 同基可比） |
| `commands.json` | 13 条命令：`customer.create` / `customer.update` / `project.create` / `project.update` / `task.create` / `task.update` / `task.progress` / `milestone.create` / `milestone.update` / `milestone.reach` / `project.close`（探针）/ `task.scan`（batch）/ `project.scan`（batch） |
| `schedules.json` | 两条 cron（08:30 / 08:45 Asia/Shanghai，`runMissed`），actor 是专用调度身份 `u-scheduler` |
| `specs/` | 6 个页面（ant design admin 形态：PageHeader + 统计卡 + 表格 + Drawer 弹层）：项目总览（KPI + 状态/负责人图表 + **按项目燃尽图**）、项目台账（新建/编辑/结项/详情抽屉）、任务跟踪（**新建/编辑任务抽屉 + 项目下拉**、Kanban / **带进度分段的甘特** / 列表 + 进度抽屉、列表展示故事描述）、里程碑（新建/编辑抽屉）、客户档案（新建/编辑/详情抽屉）、延期预警（扫描） |
| `seeds/` | 5 张表的铺底数据（演示锚点日 2026-11-17 附近；外键按 models.json 拓扑序导入） |
| `iam.json` | password 档（`orgs: []`）、4 角色、5 用户（含专用 `scheduler`）、数据范围只用 `tenant`/`self` 两档 |
| `tests/` | 34 个测试工件、156 个用例（rules 13 · commands 14（13 命令 + 1 权限桩） · pages 6 · scenario 1） |

## 2. 怎么跑

### 2.1 校验与测试（已实测通过）

```bash
node scripts/modu.mjs validate examples/pm/.modu/specs                            # 6 个 spec：0 错误
node modu-server/src/cli.ts check --project examples/pm                           # 交付态自检：7 块全过（1 条提示：0-100 是进度域常量）
node --no-warnings scripts/modu.mjs test examples/pm --report                     # 通过：156/156 用例、34/34 文件
```

覆盖率台账：`rules 13/13 · commands 13/13 · pages 6/6`；表达力档位 ①×13 ④×21。

### 2.2 本机起跑（workbench 真跑）

```bash
npm run apps -- add --app pm --dir "$PWD/examples/pm" --hub-port 3312 --serve-port 5198
npm run apps -- start --only pm                       # hub 127.0.0.1:3312 + serve 127.0.0.1:5198
node scripts/seed-example-credentials.ts --project examples/pm --password modu1234
```

打开 `http://127.0.0.1:3312`，用 `admin` / `pm.chen` / `dev.liu` / `qa.zhao`（口令 `modu1234`）登录：

| 账号 | 角色 | 走查要点 |
|---|---|---|
| `pm.chen` | 项目经理（`tenant` 全量） | 延期预警页点「扫描」→ P-2602 与它的三个任务翻红；给 P-2604 走结项 → 被探针拦（doing 任务 + pending 里程碑的人话拒绝） |
| `dev.liu` | 项目成员（任务 `self`） | 任务跟踪页只出现自己名下的任务；项目/客户/里程碑看全量（`tenant` 读）——「按负责人看工作量」的权限层表达；无 `pm.task.update`，不能编辑任务 |
| `qa.zhao` | 项目成员（任务 `self`） | 同上；没有 `pm.project.close` 权限码，结项按钮对他不可用（菜单/命令双闸） |
| `admin` | 超级管理员 | 系统管理五页可用；全部页面与命令 |

### 2.3 API 级走查（只限本机回环）

```bash
MODU_AUTH_DISABLED=1 MODU_DEV_ACTOR=u-admin MODU_PROJECT_DIR=$PWD/examples/pm node modu-server/src/cli.ts serve
curl -H "X-Modu-Actor: u-chen" "http://127.0.0.1:5190/api/data/pglite/modu_app.tasks?late=eq.true"
curl -X POST -H 'content-type: application/json' -H "X-Modu-Actor: u-chen" \
  http://127.0.0.1:5190/api/cmd/project.scan -d '{"input":{"today":"2026-11-17"}}'
```

## 3. 权限口径速查

| 角色 | 页面 | 数据范围要点 |
|---|---|---|
| 超级管理员（`r-super`） | 全部 + 系统管理五页 | `tenant`；最后一个超管不可删/不可自我降权（断言 #7/#8） |
| 项目经理（`r-manager`） | 全部 6 个业务页 | 全资源 `tenant`（password 档无组织树，五档只剩 tenant/self 两档可用）；全部 9 条命令码 |
| 项目成员（`r-member`） | 总览 / 任务跟踪 / 里程碑 | 项目、客户、里程碑 `tenant` 读；**任务 `self`**（`owner_id` 由 `$actor` 盖章 = 创建者）；命令只有 `pm.task.progress` + `pm.milestone.reach` |
| 调度身份（`r-sched`） | 无页面 | 只有 `pm.task.scan` / `pm.project.scan` 两条命令码——schedules.json 的 actor 也要过权限判定 |

## 4. 平台缺口登记（案例暴露，应用侧只能提案）

每条给：现象 → 证据 → 案例里的绕行。编号供 `platform/claims.json` 与提案引用。

**G1 · 动态时间进不了配置（沿 shop G6，本案例把它推到了业务主线上）。** 调度 `input` 与页面动作 `input` 都是静态 JSON/值，MBEL 的 `now()`/`date()` 同基可比但没有「epoch-ns → YYYY-MM-DD 串」的反向格式化函数。后果：**一切日期结论只能显式传参**——结项日期是表单必填、扫描基准日是表单可选（缺省回退 `now()` 墙钟，调度路径照样跑对）。种子日期是静态演示锚点（2026-11-17 附近）：真实时间推移后「临期/延期」的演示语义会漂移（P-2602 永远逾期、P-2604 永远临期），换一批种子即可重置演示。

**G2 · 甘特图 reschedule 没有落库通道。✅ 显示已优化（2026-11-17，含后续增强）。** 已改物料（`packages/core/src/spec/materials/board.tsx`）：① 时间轴按天定宽（day 36 / week 10 / month 2.4 px，超出横向滚动）；② 刻度显示**年月日**（week → `2026-10-11`，month → `2026-10`，day 首刻度完整、其余 `MM-DD`）；③ 新增 `progressField`：进度条内部分段（深色 = 已完成比例、浅色 = 剩余），悬停提示带「进度 x%」；④ 左列只放任务名，负责人与起止日期在悬停提示里。**落库通道仍缺**（把新日期算回 `YYYY-MM-DD` 串需要反向格式化，G1 的另一半）——本案例甘特 `readonly: true`。

**G3 · DataForm 的 select options 是静态清单。** 立项表单的「客户」下拉写死种子里的四家；新客户建档后要手改 spec 才进下拉（`options` 不支持动态取数，`dict` 只接系统字典）。绕行：演示口径写死；动态下拉的正确形态应是 `DataSelect`（本项目已用于项目选择器）嵌进表单字段。

**G4 · 看板拖拽后卡片不回流。** `Kanban` 拖拽 move → `task.progress` 成功后，卡片留在原列直到组件重新取数（v2 自取数物料没有声明式刷新触发）。绕行：notify 文案说明「重进页面刷新列位」；声明式 refetch 触发（如 `refreshOn: "/result"`）是物料的待补词汇。

**G5 · batch 的行内求值拿不到「今天」以外的行间聚合。** `task.scan` 的 today_ns 在**每行**的 steps 里重算一次（刻意的幂等小浪费）；batch steps 没有「先算一次、全批共享」的批头计算形态。绕行即现状：逐行重算，代价可忽略，换来 steps 之间无隐藏顺序依赖。

**G6 · 声明式 persist 没有「可选列」。** 表单字段留空时值是 undefined，persist 里直写 `$input.x` 会整条命令拒绝：`$引用解析为 undefined：type = $input.type`（shop 案例 G2 同款）。后果：立项/建档时少填一个可选字段就是「点了没反应 + 报错」。绕行：所有可选字段在 compute 槽先兜底成 nil（`input.type == nil ? "delivery" : input.type`），persist 只写 derived。**建议的平台修复**：persist 值允许 `{ "$input": "x", "default": ... }` 或把「缺位」与「悬空」分开报错。

**G7 · v2 自取数组件对空信号不跳取。** `Kanban`/`Gantt` 的 `data.filter` 里 `$signal` 求值为 null 时，`toFilters` 丢掉空过滤、组件照常拉**全表**；而 v1 `resource.list` 的同款 filter 会跳过整次查询——同一页面两套口径（未选项目时看板 16 张卡、列表 0 行）。绕行：看板/甘特用 `when: {"$signal": "projectCode"}` 整块不渲染，未选项目时只显示提示。**建议的平台修复**：自取数组件的 filter 复用「未就绪即跳过」同一条读克制。

**G8 · 写后重取命中的是 30 秒查询缓存。** `resource.list` 默认吃 `fetchQuery` 的 `staleTime: 30s`：命令成功后的重取（显式动作或 watch 联动）拿回**命令执行前**的行集，表现为「按钮点了、提示成功、表格不变」。绕行：所有写后重取写 `"refresh": true`（运行时据此以 staleTime 0 读库）。本案例初版全遗漏此键，走查时表现为「扫描/立项后状态不更新」。**建议的平台修复**：命令通道触发后的重取默认 refresh（或把「同 queryKey 写后读」标脏）。

**G9 · 燃尽图依赖完成时间戳。** 燃尽图按「完成日期」重建每日剩余；完成日期只在 `task.progress` 把状态推到 done 时写入（取显式传入的 today，看板拖拽不带 today 则沿用旧值）。后果：绕过命令改库（SQL/导入）的 done 任务没有 `completed_at`，燃尽图把它们当作「从未完成」，剩余线不会下降。绕行：种子里的 done 任务已补 `completed_at`；批量导入的自有数据需自行补这一列（或经命令推进状态）。

**平台已修（2026-11-17，本案例走查驱动）**：
- `resource.list` 的 `group` 参数此前**声明了却从未下发**（runtime 的 meta 只带 `select`/`cursor`，proxyProvider 不转发），聚合查询只剩整表合计——总览两张图各只有一根总值柱。已修：`runtime.ts` meta 增加 `group`、`proxyProvider.ts` 透传 `group`、`types.ts` 的 `resource.list` 补 `group` 字段；聚合 select 的语法是 `status(group),id(count)`（分组列必须显式标 `(group)`，见 `pgliteQuery.ts` 的 AGG_FORM 校验）。
- 甘特时间轴按天定宽 + 年月日刻度 + 进度分段（`progressField`）+ 悬停提示（见 G2 的 ✅）。
- **新增 `Burndown`（燃尽图）物料**：自取任务行，按 `completedField`（缺省 completed_at）重算每日剩余，SVG 自绘理想/实际两条线；spec 里零脚本（物料只读渲染，与 Kanban/Gantt 同一纪律）。

## 5. 这个案例证明了什么、没证明什么

证明：password 档的授权判定与 `self`/`tenant` 数据范围在服务端逐条生效；「存在性探针」（`from`+`by` 等值读返回首行、绑定有值 = 存在跨行事实）能在不加内核能力的前提下表达「全部完成才能结项」这类跨行闸门；两条 batch 扫描命令 + 两条 cron 调度 + 专用调度身份的组合成立；M7 `Kanban`/`Gantt` 物料与信号（`$signal`）联动的装配正确；`date()` 与 `now()` 同基可比让时间规则在显式传参口径下完全可测（107 个用例零时钟依赖）。

没证明：看板拖拽的浏览器端真实交互（dsl-test 不渲染像素，move 事件的命令路径由命令用例覆盖）；甘特拖拽落库（G2）；真实调度的按时触发（cron 配置被 `/health` 认识，等待一轮 08:30 不在本轮走查内）；跨应用与 outbox（零集成、零外呼，见 leave / notify 案例）。

## 6. 延伸阅读

- [business.md](business.md) —— 业务向说明：项目管理的业务定位、立项到结项的流程走查、规则白话版、权限与数据范围
- [modu-directory.md](modu-directory.md) —— `.modu` 目录逐文件拆解：模型/规则/命令/调度/授权/页面/种子/测试逐文件讲透、一次「结项」的完整路径
- [approval 案例](../approval/README.md) —— 第二业务域对照（2026-11-18）：同一套 C0/C1 原语换到审批域 + 数据包，14 个新缺口 G1–G14（本案例 README 的 `?filter=` 示例已按 approval G11 修正为 `?列=eq.值` 语法）
