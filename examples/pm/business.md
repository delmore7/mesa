# pm · 项目管理 —— 业务说明

> 读者：想搞清楚「这个案例在演什么业务」的人。配置细节在 [modu-directory.md](modu-directory.md)，怎么跑在 [README.md](README.md)。

## 1. 一句话业务

一家交付型团队管理自己的项目：客户档案打底，项目挂客户、指项目经理；项目拆任务、排里程碑；到期没做完的自动标红（延期预警）；任务收齐、里程碑清完才能结项，结项落台账。

## 2. 业务背景与边界

对标 NocoBase「一站式项目管理」方案的**已交付部分**：

| NocoBase 方案能力 | 本案例的对应 | 说明 |
|---|---|---|
| 项目+任务两级管理 | `projects` / `tasks` 两张表 + 立项/拆任务命令 | 任务挂在项目上，项目结了就不能再拆 |
| 里程碑管理 | `milestones` 表 + 挂/达成命令 | 结项闸门会探测未达成里程碑 |
| 延期预警（自动跑） | `task.scan` / `project.scan` 两条 batch 命令 + 每天 08:30 cron | 逾期且未完成 → `late=true`；全量重算，标记可清除 |
| 按负责人聚合工作量 | 项目总览「各负责人任务数」图表 + 任务 `self` 数据范围 | 权限层（只看自己的）+ 展示层（聚合图）各演一半 |
| 燃尽图（按项目看进度节奏） | 项目总览的「项目燃尽」卡：选项目 → 实际剩余线 vs 理想燃尽线 | 按 `completed_at` 重算每日剩余；虚线是「匀速干完」的理想线 |
| 甘特进度可视化 | 任务跟踪甘特：进度条深色段 = 已完成比例，刻度年月日，悬停看负责人与进度 | 一眼看出「哪条任务拖了后腿」 |
| 项目状态看板 KPI | 项目总览四张指标卡 + 状态分布图 | 全部 `$computed` 现算，零时钟依赖 |
| 关联客户 | `customers` 表 + 客户详情页关联项目列表 | 点客户看它名下所有项目 |
| 交付物登记 | 里程碑的 `deliverable` 文本字段 | 附件通道在 lab-compliance 案例，不重复演示 |
| （规划中）甘特图 | `Gantt` 物料只读视图 | modu 反超一步，但拖拽落库缺日期格式化（G2） |
| （规划中）工时/成本、依赖图 | 不做 | 超出案例体量；结项记录只留纪要 |

**边界**：单团队演示（password 档，无组织树）；不接外部数据源；不做审批流（工作流集成见 workflow-binding 需求线）。

## 3. 谁在用

| 角色 | iam.json 里的身份 | 干什么 |
|---|---|---|
| 项目经理 | `pm.chen`（`r-manager`） | 立项、拆任务、挂里程碑、结项、跑扫描；看全部 |
| 项目成员 | `dev.liu` / `qa.zhao`（`r-member`） | 更新自己任务的进度、拖看板、标记里程碑达成；项目/客户/里程碑看全量，**任务只看自己的** |
| 调度身份 | `scheduler`（`r-sched`） | 每天 08:30 跑两条延期扫描（专用身份，只授两条命令码） |
| 管理员 | `admin`（`r-super`） | 系统管理五页 + 兜底超管 |

## 4. 核心业务流程（页面 → 命令）

```
客户建档（customer-list → customer.create）
        │
立项    （project-list → project.create）      闸门：编码查重 · 客户必须存在 · 日期次序
        │
拆任务  （task-board「新建任务」抽屉 → task.create）项目从下拉选，填标题/故事描述/负责人/优先级/起止日
        │
编辑任务（task-board 点行 → 抽屉 → task.update）  项目归属不改；标题/描述/人员/优先级/日期可改
        │
编辑    （project-list 行操作「编辑」→ 抽屉表单 → project.update）
        │   未填字段回填当前值；编码与状态不在此路
        │
        │
跟踪    （task-board 三视图 → task.progress）   闸门：进度 0-100 · 可选乐观锁版本
        │   Kanban 拖拽 / 标记完成 / 手动表单，三条入口一条命令
        │
预警    （overdue-board → task.scan + project.scan）
        │   每天 08:30 自动跑；页面可随时补跑（基准日显式传参）
        │
结项    （project-list 行操作 → project.close）  闸门：无 todo/doing 任务 · 无 pending 里程碑 · 日期必填
        │                                       落库：项目 status=closed + 结项记录（closed_by=$actor）
```

## 5. 业务规则白话版

| 规则 | 谁来判 | 人话拒绝 |
|---|---|---|
| 客户编码唯一 | `customer.create-check`（探针查重） | 「客户编码已存在：档案编码唯一，重复提交请走编辑而不是再建一条」 |
| 编辑不能改编码/状态 | `project.update-check` / `customer.update-check` / `milestone.update-check` / `task.update-check` | 编码是业务主键、状态只认结项/达成/进度命令、任务归属改了会换燃尽口径；标题/名称留空拒绝；日期倒挂拒绝（用回填后的值比较） |
| 立项三查 | `project.create-check` | 编码查重 / 客户不存在 / 计划完成早于启动 |
| 只给进行中的项目拆任务 | `task.create-check` | 「项目已结项，不能再拆任务」 |
| 结项前必须收尾 | `project.close-check`（三个存在性探针） | 「尚有进行中（doing）的任务，不能结项」等三条人话 |
| 进度是 0-100 | `task.progress-check` | 「进度必须是 0-100 的整数」；版本不符提示刷新重试 |
| 里程碑单向推进 | `milestone.create-check` / `milestone.reach-check` | 同名查重；「里程碑已达成，不用重复标记」 |
| 延期 = 有截止日 + 没做完 + 已过期 | `task.late-flag` / `project.late-flag`（compute） | 做完了不算延期（哪怕做得晚）；已结项的项目不算延期 |

## 6. 数据台账

| 表 | 内容 | 关键列 |
|---|---|---|
| `customers` | 客户档案（4 家种子） | `code` 业务主键 |
| `projects` | 项目台账（5 个种子：健康/逾期/研发/临期/已结项） | `code` 业务主键、`status` active/closed、`late` 扫描标记 |
| `tasks` | 任务（16 条种子，覆盖三状态×是否逾期） | `project_code` 外键、`description` 故事描述、`assignee` 负责人、`start_date`/`due_date`、`late` 标记、`progress` 0-100、`completed_at` 完成日期（燃尽图数据源）、`version` 乐观锁 |
| `milestones` | 里程碑（7 条种子） | `status` pending/reached |
| `closures` | 结项记录（只增不改） | `closed_on` 显式传参、`closed_by` = `$actor` |

种子演示锚点日是 **2026-11-17**：P-2602（计划完成 2026-11-10）扫描后翻延期；P-2604（2026-11-25 临期）补完任务与里程碑后可走完整结项闭环。真实时间推移后锚点语义会漂移——换一批种子即可重置（README G1）。

## 7. 权限与数据范围

password 档没有组织树，五档数据范围只剩两档可用，本案例各给一个靶子：

- **`tenant`（全量）**：项目经理看全部项目/任务/客户/里程碑；客户档案对成员也是全量读。
- **`self`（属主）**：成员的任务读写。`owner_id` 由命令执行器用 `$actor` 盖章（创建人），成员登录后看板/列表只出现自己名下的行——这是「按负责人看工作量」在**权限层**的表达（展示层的聚合图在项目总览）。
- **命令码缺省拒绝**（铁律 2 v2.11 ④）：成员没有 `pm.project.close`，经理没有系统管理写码，调度身份只有两条扫描码——漏配权限码不等于公开写端点，显式授予才放行。

## 8. 演示了平台的哪些能力

| 平台能力 | 在本案例的落点 |
|---|---|
| password 档（账号口令） | 全部页面走登录态；口令由 `seed-example-credentials.ts` 首启种入 |
| 项目模型 DSL（date/枚举/业务键外键/乐观锁） | `models.json` 5 张表 |
| 命令管道（幂等/探针/onReject 之外的三态） | 9 条命令；三种幂等键形态各演一遍（业务码 / 业务键组合 / 现算 reqId） |
| batch 命令 + cron 调度 + 专用调度身份 | 两条扫描 + 两条 cron |
| M7 Kanban / Gantt 物料 | 任务跟踪页三视图 |
| 信号（`$signal`）联动 | 项目选择器 → 看板/列表/甘特三处过滤 |
| 服务端聚合（select + group） | 项目总览两张图表的数据 |
| `$computed`（count/countWhere） | 项目总览四张指标卡 |
| columnStyle 列渲染（tag/progress/date/valueMap/colorMap） | 各列表页 |
| DSL 测试三层工件 + 场景对账 | 26 个工件 107 用例，`pm-delivery-loop` 全闭环对账 |
