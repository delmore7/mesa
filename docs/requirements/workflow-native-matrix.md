# 原生工作流能力对照（N7 收尾 · vs vendored 引擎 capabilities.md）

> 目的：把「全量内化」的进度从口号变成**可核对的清单**——逐项标注原生实现状态与剩余差距。
> 对照神谕：`workflow-server/docs/capabilities.md`（A–G 章节）。
> 门禁：`verify:workflow-native`（102 断言）；本表随批次更新（每次勾选都要有门禁断言对应）。

## A. 控制流表达

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 串行 / 条件分支（含 default 边） | ✅ N1 | — |
| 并行分支 + all/any 汇聚 | ✅ N4b / **嵌套并行 ✅ N8e**（父分支链 ancestors） | 并行×子流程组合未单独验证 |
| 多实例审批（any/all + 顺序会签） | ✅ N4a（sequence） | — |
| 多实例 sequence 与加签/减签组合 | ✅ N4a（sequence_index 重排） | — |
| 回退（rejectTargets + 轮次） | ✅ N4a | 仅审批节点间回退（同引擎） |
| 前向环设计期拦截 | ✅ N3（FORWARD_CYCLE） | — |
| 子流程 | ✅ N4c（父子实例/回写/传导/深度 8 层） | 子流程内嵌并行组合待验证（N8e 分支链已支持） |
| 包容分支（条件并行） | ❌ | N8 |
| 事件子流程 / 边界事件 | ❌（引擎 Roadmap P3） | 不在本仓计划 |

## B. 组织与受派人解析

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 用户 / 角色 / 组织（含下级） | ✅ N2（IAM 目录） | — |
| 表单字段 / 发起人 / 表达式受派人 | ✅ N2 | — |
| 部门负责人链（initiatorLeader / orgUnitLeader） | ✅ N8（含向上找负责人） | — |
| 外部身份源（external provider） | ❌ | N8 |
| 代理委托规则（时间窗自动改派） | ✅ N8b（委托窗口内任务落到代理人） | — |
| 认领池（candidate group + claim） | ✅ N8b（claimGroup role/orgUnit + claim 校验） | — |

## C. 人工任务运行时

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 同意 / 驳回 / 加签 / 减签 / 催办 / 评论 / 撤回 | ✅ N1/N4a/N6a/N6b/N8（撤回仅发起人） | 转办语义 ❌ |
| 字段级权限（read/write/hidden） | ✅ N6a | — |
| 实例挂起 / 恢复 | ✅ N8 | — |
| 实例草稿（发起暂存 → 提交入流程） | ✅ N8c | — |
| 管理终止（单量 / 批量 ≤100） | ✅ N6a/N6b | — |
| 运行中实例版本迁移 | ✅ N3 | — |
| 任务认领池 | ✅ N8b（未指派待办 + 候选人认领） | — |
| 跨实例待办聚合（我的待办） | ✅ N10（`GET workflow/tasks`，按 assignee/status） | — |

## D. 时间与事件

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 审批节点超时（remind/escalate/autoApprove/autoReject） | ✅ N5 | — |
| 业务日历（跳过周末） | ✅ N5 | 假日表（租户覆盖）❌ |
| 死信记录 + 重投 | ✅ N8d/N8g（`wf_dead_letters` + `admin/dead-letters/:id/requeue`） | — |
| worker 单活 / 定时行原子领取 | ✅ N8g（跟随平台调度 leader + waiting→active 原子更新） | 任务级僵死租约：**N/A**——本运行时是请求驱动（无后台 worker 领取任务池），定时/触发 worker 已按调度 leader 单活；若未来引入任务池再立项 |
| 定时触发 / 入站 Webhook 触发 | ✅ N8d/N8g（声明制、幂等、**条件过滤** MBEL） | — |
| 消息 / 信号事件（按 businessKey 路由） | ✅ N4b（消息节点 + 投递） | 按 businessKey 全局路由 ❌ N8 |
| 中间定时等待 | ✅ N8c（`timer` 节点 + runTimers 唤醒） | SLA 边界事件：**N/A**——审批节点超时四动作（N5）已覆盖常规 SLA 语义；引擎的边界事件是图模型扩展，无业务需求不引入 |

## E. 数据与决策

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 表单数据 + 变量 + MBEL 表达式 | ✅（平台 MBEL，与引擎 wasm 对拍 34/34） | — |
| 集成节点（http/webhook + onError + responseMapping） | ✅ N6b | 重试/熔断（依赖 outbox）❌ N8 |
| 决策表 / 规则集（DMN 类） | ✅ N8f（**MBEL 驱动**：行条件/输出表达式均走 MBEL；first/unique；未命中 fail/skip） | 复杂 DMN 语义（多输出列/规则优先级表/决策依赖图）未做 |

## F. 版本与留存

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 定义版本化 + 发布状态机 | ✅ N3 | — |
| 运行中实例钉版本 | ✅ N3 | — |
| 实例归档（终态迁入镜像表） | ✅ N7 | 归档查询 API（部分） |
| businessKey 反查 + 在途唯一 | ✅ N3/N8（同定义在途唯一，重复发起拒 `WF_BUSINESS_KEY_DUPLICATE`） | — |

## G. 运维与可观测

| 能力 | 原生状态 | 差距 |
| --- | --- | --- |
| 管理 API（终止/批量/归档/列表） | ✅ N6a/N6b/N7 | — |
| outbox 重投 / 死信管理 | ❌ | N8（若接 outbox） |
| 事件/审计（wf_events 全量事件流） | ✅ N1–N7 | 与平台审计表并流 ❌ N8 |

## 下线判定（N7）

- **原生已覆盖**：日常审批主路径（串/条件/并行/汇合/回退/会签/加签/子流程/消息/超时/集成/表单/字段权限/版本/迁移/归档/管理）。
- **部署面**：`MODU_WORKFLOW_NATIVE=1`（kind 声明 `flow-engine/native` 驱动）即可**不部署引擎独立服务**；
  引擎树（`workflow-server/`）保留为对照神谕与回滚形态，不参与运行。
- **未覆盖项**：无业务阻塞项。两处灰色项已按事实标 N/A（SLA 边界事件 = 超时动作覆盖；任务级租约 = 请求驱动模型无任务池）；
  复杂 DMN 语义（多输出列/优先级表/决策依赖图）未做——决策表已覆盖 first/unique 与 MBEL 输出表达式，需要时再立项。
  在有 ❌ 项之前，若项目需要这些能力，仍可回退到引擎服务部署（vended 树在仓）。
