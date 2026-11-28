# 流程引擎能力清单与实现状态

> 本文档是引擎能力的**规范清单**：以 BPMN 语义、Workflow Patterns（van der Aalst
> WCP）与主流引擎（Camunda/Flowable/Temporal）及国内 OA 惯例为参照，逐项标注
> 当前实现状态。契约层面「声明了但未实现」的缺口见 `docs/integration-readiness.md`；
> 本文回答的是另一个问题——**一个流程引擎应该且必要的能力，我们还缺什么**。
>
> 状态标记：✅ 已实现且有验证 ｜ 🟡 部分/有骨架 ｜ ❌ 未实现（含于 Roadmap）

## A. 控制流表达

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 串行/条件分支（含 default 边） | ✅ | `graph.next()` 按条件边优先 + default 兜底 |
| 并行分支 + all/any 汇聚（含嵌套） | ✅ | `parent_branch_id` 支持嵌套（migration 005）；`join(any)` 自动取消兄弟分支与待办 |
| 多实例审批（any/all/sequence + 加签/减签） | ✅ | 加签减签通过 sequence_index 重排，不改历史 |
| 回退（rejectTargets 校验 + attempt 轮次） | ✅ | 未指定 target 的驳回终止实例（契约语义） |
| **前向环设计期拦截** | ✅ | `inspectDefinition` 报 `FORWARD_CYCLE`；回退只能走 rejectTargets |
| **包容分支出边条件** | ✅ | fork 出边条件运行时求值（2026-11-15 起支持条件并行）；仅激活真分支 |
| 条件求值失败处理 | ✅ | 不再静默跳边：记录 `condition-failed` 实例事件，按 default 边继续 |
| **子流程 / 子实例** | ✅ | `subprocess` 节点（migration 015 `parent_instance_id`）：同发起人启动子定义最新/钉住版本，`input` 映射父数据、`outputField` 回写子数据；子完成父继续、子驳回/取消父 cancelled、子失败父 failed；深度护栏 8 层；设计器画布/配置已支持 |
| **包容分支（条件并行）** | ✅ | fork 出边条件按序求值，仅激活为真的分支（无条件出边恒激活）；join(all) 等待所有**激活**分支；零激活且无 default 出边运行时 `INCLUSIVE_NO_ACTIVE_BRANCH`、设计期警告 `INCLUSIVE_NO_GUARANTEED_BRANCH`；复杂事件网关仍 ❌ |
| 事件子流程 / 边界事件（BPMN boundary event） | ❌ | Roadmap P3；当前超时只挂审批节点 |

## B. 组织与受派人解析

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 用户 / 角色 / 部门 / 表单字段 / 发起人 / 发起人选人 | ✅ | `assignee.source` 六类，权限与可见性服务端裁决 |
| **部门负责人链（initiatorLeader / orgUnitLeader）** | ✅ | `org_units.leader_id`（migration 014）；`initiatorLeader` 沿发起人主属部门取负责人，`orgUnitLeader` 按 value 指定部门、逐级向上兜底；种子数据含各部门负责人 |
| 外部身份源（external + 命名 HTTP provider） | ✅ | `ref.value`=外部用户 id / `ref.params`=查询参数；failOpen 语义与目录一致 |
| **表达式动态受派人** | ✅ | `assignee.source=expression`（MBEL，上下文 {form, initiator}，结果 string/string[] 视为用户 id）；求值失败 `ASSIGNEE_EXPRESSION_FAILED` |
| **代理委托规则（按时间段自动改派）** | ✅ | `/v1/me/delegations` 自助 CRUD（migration 016）：时间窗内任务创建时改派给代理人（定义可限定范围；单跳、禁自委托、代理人须在职）；认领池任务不改写（池即缺勤兜底） |

## C. 人工任务运行时

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 同意 / 驳回 / 转办 / 加签 / 减签 / 撤回 / 撤回审批 / 催办 / 评论 / 抄送已读 | ✅ | 全部动作幂等（Idempotency-Key 覆盖 12+ 端点），允许动作由服务端下发 |
| 字段级权限（read/write/hidden，按节点） | ✅ | `fieldPermissions`，发起与审批双向校验 |
| **实例挂起 / 恢复** | ✅ | `POST /v1/instances/{id}/suspend|resume`（`instance:suspend`）；挂起冻结定时器（fire 时自动顺延 60s）、阻断审批动作；状态机扩展 `suspended`（migration 014） |
| **实例草稿（发起暂存）** | ✅ | `/v1/instance-drafts`（按 tenant+user+definitionKey 唯一 upsert）；发起请求带 `draftId` 成功后自动消费；workbench 发起页有保存/载入按钮 |
| 管理终止（单量 / **批量 ≤100**） | ✅ | `terminate` + `batch-terminate`（逐条结果，不因单条失败中断） |
| **运行中实例版本迁移** | ✅ | `POST /v1/instances/{id}/migrate`，节点兼容校验（待办 nodeId 必须存在于目标图），记 `migrated` 事件 |
| **任务认领池（candidate group + claim）** | ✅ | `approvalConfig.claimPool {source: role/orgUnit, value}`（migration 015 `candidate_group`/`claimed_at`，assignee 可空）：单条待办落池，候选成员待办可见（按角色/部门匹配）、`POST /v1/tasks/{id}/claim|unclaim`、行动作自动认领；超时对未认领池任务不适用 |
| 表单数据修改（modify） | ❌ | 契约 v1 有意不提供（schema 中 `allowModify` 标注 reserved） |

## D. 时间与事件

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 审批节点超时（remind / escalate / autoApprove / autoReject） | ✅ | `workflow_timers` + timer worker |
| **僵死租约回收** | ✅ | outbox 与 timer 的 claim 均写 `locked_at`，drain 前把超过 `OUTBOX_LEASE_MS`/`TIMER_LEASE_MS`（默认 60s）的 `processing` 行放回 pending——进程崩溃不再留下永久卡死的行 |
| 死信 + 管理重投 | ✅ | 重试耗尽进 `dead`（migration 012）；`POST /v1/admin/outbox/{id}/requeue` |
| **定时触发发起（schedule trigger）** | ✅ | `workflow_triggers`（kind=schedule，interval_seconds ≥ 60）；worker 按 `TRIGGER_POLL_MS` 轮询，last_fired_at + interval 到期即以指定发起人发起实例（claim-then-fire 防多 worker 重复） |
| **Webhook 入站触发** | ✅ | `POST /v1/triggers/webhook/{code}`（公开路由）；渠道级 HMAC-SHA256 验签（`x-workflow-timestamp` + `x-workflow-signature`）；body.data 覆盖模板 |
| **消息/信号事件与关联（message correlation）** | ✅ | `message` 等待节点 + `POST /v1/instances/{id}/messages {message, data?}`；**全局路由** `POST /v1/messages/{message} {businessKey, data?}` 按 businessKey 定位等待实例（无需 instanceId）；`timeoutAfter` 到点 worker 自动投递；事件 `message-wait`/`message-received` |
| **业务日历（轻量版）** | ✅ | 定义 `settings.businessCalendar` 开启后，审批/消息超时 dueAt 按工作日推进（跳过周末 + 租户覆盖表 `workflow_calendar_days`：workday/holiday，`/v1/admin/calendar` 维护）；缺省纯 UTC（向后兼容）；小时级精度不做 |
| 中间定时等待 / SLA 边界事件 | ❌ | Roadmap P3 |

## E. 数据与决策

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 表单数据 + 变量 + 表达式（MBEL 标准方言） | ✅ | 服务端 wasm MBEL + 前后端同步求值器共享同一内置函数集/函数文件契约/三元/方法调用 |
| **集成响应回写** | ✅ | `integrationConfig.responseMapping = {field, pointer?}`：投递成功后 worker 把响应（JSON pointer 取值）写入 `instance.data[field]` |
| 出站集成（http/webhook/event + 重试/熔断/onError fail/skip） | ✅ | outbox 驱动；skip/fail 后续跑实例 |
| 决策表 / 规则集（DMN 类） | ❌ | Roadmap P3。多档位路由目前用多条条件边 |

## F. 版本与留存

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 定义/表单版本化（checksum + 契约校验 + 发布状态机） | ✅ | draft → published → deprecated → archived |
| 运行中实例钉住版本 | ✅ | 发起即 pin definition/form version |
| **实例归档** | ✅ | `POST /v1/admin/instances/archive`：终态实例（默认 365 天前，单批 ≤1000）连同任务/事件/抄送/分支/定时器原子迁入 `*_archive` 镜像表（migration 014） |
| businessKey 契约语义 + 反查 | ✅ | per-definition + 仅在途唯一（migration 013），撤回后可复用单号；**`GET /v1/instances?businessKey=` 精确反查**（integration-readiness §3.5 闭环） |

## G. 运维与可观测

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| **节点级运行指标 + SLA 逾期** | ✅ | `GET /v1/admin/metrics/nodes`：按定义聚合 pending/overdue（dueAt 逾期）与已办平均/最大停留秒数 |
| 管理总览（计数/状态分布/日序列） | ✅ | `/v1/admin/metrics` |
| 审计（追加式事件 + 归档 + CSV/JSON 导出） | ✅ | 所有管理/审批动作落审计 |
| 独立 worker（可分别扩缩容） | ✅ | `apps/worker`：outbox/timer/trigger 三个循环，`SKIP LOCKED` 多副本安全 |
| 幂等（Idempotency-Key，24h 重放 + 崩溃占位回收） | ✅ | completed_at 区分在途/完成；60s 后遗留占位可重新占用 |
| OpenTelemetry / 分布式追踪 | ❌ | Roadmap P3。当前有 requestId 贯穿与结构化日志 |

## H. 安全与多租户

| 能力 | 状态 |
| --- | --- |
| 租户隔离（tenant_id 全表 + RLS 可选启用） | ✅ |
| RBAC + 数据范围（self/own_org/tenant…） | ✅ |
| 出站/入站 HMAC 签名 + 私网地址阻断 | ✅ |
| 审计事件不可篡改（append-only） | ✅ |

## I. 工具链

| 能力 | 状态 |
| --- | --- |
| 设计器（闭源 studio）：流程画布（10 节点类型含消息/子流程）+ 表单画布 17 widget + 发布前校验；2026-11-15 修复契约序列化三缺陷（widget input/readonly 小写/person 对象）并以官方示例往返验收为回归门 | ✅ |
| 表单预览挂开放运行时（form-runtime，同一实现） | ✅ |
| conformance 对拍（oracle adapter + **contract adapter 50 场景 10 套件**：capability/message/assignee/subprocess/claimpool/inclusive/delegation，仅 contract 可执行） | ✅ |
| SDK（`npm run gen:sdk` 生成 119 个 operation 的 TS 客户端，钉住契约版本） | ✅ |
| API smoke（651 行）+ 各包单测 | ✅ |

## Roadmap（按优先级；2026-11-15 复评再排——包容分支/业务日历/委托规则/全局消息路由/定时消息已落地）

- **P3**：决策表、小时级工作时段精度、OpenTelemetry、事件子流程、跨实例 correlation key（当前全局路由按 businessKey 单实例定位）。
- 触发条件：决策表=真实定义出现 >4 条件边堆积；OTel=多副本部署或接入方要求 traceparent；事件子流程=BPMN 生态对接。

> 每一项进入实现前，先补 conformance 场景（如与 oracle 行为有分叉，按契约裁决），
> 并同步 `contracts/`、本文档与 `docs/status.md`。
