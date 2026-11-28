# Conformance deviations

Adapter: `contract`  
Base URL: http://127.0.0.1:8091  
Generated: 2026-11-15T05:02:57.693Z

77 deviation(s) across 15 scenario(s). Each entry is a contract expectation the implementation did not meet.

## expense/expense-happy-path — 费用报销两级审批通过

- `manager-approves` `status`: expected "running", got null
- `manager-approves` `currentNodeId`: expected "approve-fin", got null
- `finance-approves` `status`: expected "completed", got "running"
- `finance-approves` `currentNodeId`: expected "end", got "approve-fin"
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-fin"
- `final` `timelineActions`: expected ["started","approved","approved","cc","completed"], got ["started","approved"]
- `final` `views.u5.done`: expected true, got false
- `final` `views.u4.todo`: expected false, got true
- `final` `views.u3.cc`: expected true, got false

## expense/expense-opinion-required — 主管审批缺少意见被拒绝

- `approve-without-opinion` `error`: expected "OPINION_REQUIRED", got "NOT_PENDING_APPROVER"

## expense/expense-approve-after-complete — 已完成实例不能再审批

- `approve-again` `error`: expected "INSTANCE_STATE_CONFLICT", got null

## expense/expense-reject-default — 主管驳回且未指定回退节点

- `manager-rejects` `status`: expected "rejected", got null
- `final` `status`: expected "rejected", got "running"
- `final` `timelineIncludes.rejected`: expected true, got false

## expense/expense-reject-target — 财务驳回到主管节点

- `finance-rejects-to-manager` `status`: expected "running", got null
- `finance-rejects-to-manager` `currentNodeId`: expected "approve-mgr", got null
- `final` `timelineIncludes.rejected`: expected true, got false

## inclusive/inclusive-single-branch — 条件为假时仅主管分支激活，join 单分支即过

- `start` `currentNodeId`: expected "approve-mgr", got "fork"
- `manager-approves` `status`: expected "completed", got null
- `manager-approves` `currentNodeId`: expected "end", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "fork"
- `final` `timelineActions`: expected ["started","approved","completed"], got ["started"]

## inclusive/inclusive-both-branches — 条件为真时两分支同开，join 等待全部

- `start` `currentNodeId`: expected "approve-fin", got "fork"
- `finance-approves` `currentNodeId`: expected "approve-mgr", got "fork"
- `manager-approves` `status`: expected "completed", got null
- `manager-approves` `currentNodeId`: expected "end", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "fork"
- `final` `timelineActions`: expected ["started","approved","approved","completed"], got ["started","approved"]

## leave/leave-short-other-manager — 另一位主管审批通过

- `manager-u5-approves` `status`: expected "completed", got null
- `manager-u5-approves` `currentNodeId`: expected "end", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-mgr"

## message/message-delivery-continues — 投递匹配消息回填数据并完成流程

- `manager-approves` `status`: expected "running", got null
- `manager-approves` `currentNodeId`: expected "wait-crm", got null
- `deliver-matching-message` `status`: expected "completed", got null
- `deliver-matching-message` `currentNodeId`: expected "end", got null
- `deliver-matching-message` `data.externalId`: expected "CRM-777", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-mgr"
- `final` `timelineActions`: expected ["started","approved","message-wait","message-received","completed"], got ["started"]

## message/message-wrong-name-conflict — 投递不匹配的消息名返回冲突

- `manager-approves` `status`: expected "running", got null
- `manager-approves` `currentNodeId`: expected "wait-crm", got null
- `deliver-correct-name` `status`: expected "completed", got null
- `deliver-correct-name` `currentNodeId`: expected "end", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-mgr"

## message/message-before-wait-conflict — 实例未停在消息节点时投递返回冲突

- `manager-approves` `status`: expected "running", got null
- `manager-approves` `currentNodeId`: expected "wait-crm", got null
- `deliver-after-approval` `status`: expected "completed", got null
- `deliver-after-approval` `currentNodeId`: expected "end", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-mgr"

## message/message-global-route-by-businesskey — 全局消息路由按 businessKey 定位等待实例

- `manager-approves` `status`: expected "running", got null
- `manager-approves` `currentNodeId`: expected "wait-crm", got null
- `route-by-businesskey` `status`: expected "completed", got null
- `route-by-businesskey` `currentNodeId`: expected "end", got null
- `route-by-businesskey` `data.externalId`: expected "CRM-GLOBAL-1", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-mgr"

## subprocess/subprocess-completes-parent — 子实例完成回写输出，父实例继续到结束

- `parent-manager-approves` `status`: expected "running", got null
- `parent-manager-approves` `currentNodeId`: expected "call-child", got null
- `child-manager-approves-via-subprocess` `status`: expected "completed", got null
- `child-manager-approves-via-subprocess` `currentNodeId`: expected "end", got null
- `child-manager-approves-via-subprocess` `data.childResult`: expected {"reason":"子流程对拍"}, got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-mgr"
- `final` `timelineActions`: expected ["started","approved","subprocess-started","subprocess-completed","completed"], got ["started"]

## subprocess/subprocess-child-approval-completes — 子实例由表达式链路推进到完成（直接对拍子定义）

- `child-manager-approves` `status`: expected "completed", got null
- `child-manager-approves` `currentNodeId`: expected "end", got null
- `final` `status`: expected "completed", got "running"
- `final` `currentNodeId`: expected "end", got "approve-child"
- `final` `timelineActions`: expected ["started","approved","completed"], got ["started"]

## subprocess/subprocess-child-reject — 子实例驳回释放（直接对拍子定义的驳回路径）

- `child-manager-rejects` `status`: expected "rejected", got null
- `final` `status`: expected "rejected", got "running"
