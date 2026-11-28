# Conformance deviations

Adapter: `oracle`  
Base URL: http://localhost:18082  
Generated: 2026-10-25T01:19:20.896Z

14 deviation(s) across 7 scenario(s). Each entry is a contract expectation the implementation did not meet.

## expense/expense-wrong-approver — 非当前审批人不能审批

- `stranger-approves` `error`: expected "NOT_PENDING_APPROVER", got null
- `final` `currentNodeId`: expected "approve-mgr", got "approve-fin"

## expense/expense-unknown-field — 表单未知字段应被拒绝

- `start` `error`: expected "VALIDATION_ERROR", got null

## expense/expense-dedup-once — 相同申请重复发起应被去重

- `start-again` `error`: expected "DUPLICATE_INSTANCE", got null

## expense/expense-reject-default — 主管驳回且未指定回退节点

- `manager-rejects` `status`: expected "rejected", got "running"
- `final` `status`: expected "rejected", got "running"

## leave/leave-transfer-any-mode — 任意模式审批节点转交

- `transfer-to-u5` `error`: expected null, got "UNSUPPORTED_OPERATION"
- `transfer-to-u5` `status`: expected "running", got null
- `transfer-to-u5` `currentNodeId`: expected "approve-mgr", got null
- `transfer-to-u5` `timelineIncludes.transferred`: expected true, got false

## leave/leave-withdraw-after-complete — 已完成实例不能撤回

- `initiator-withdraws` `error`: expected "INSTANCE_STATE_CONFLICT", got null
- `final` `status`: expected "completed", got "withdrawn"

## leave/leave-short-reject-default — 主管驳回未指定回退节点

- `manager-rejects` `status`: expected "rejected", got "running"
- `final` `status`: expected "rejected", got "running"
