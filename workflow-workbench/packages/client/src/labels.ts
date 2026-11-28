import type { Bucket, InstanceStatus, TaskStatus, TimelineEntryType } from "./types.ts";

export const bucketLabels: Record<Bucket, string> = {
  todo: "待我处理",
  initiated: "我发起的",
  cc: "抄送我的",
  done: "已完成",
};

export const statusLabels: Record<InstanceStatus, string> = {
  running: "审批中",
  suspended: "已挂起",
  completed: "已完成",
  rejected: "已驳回",
  withdrawn: "已撤回",
  cancelled: "已取消",
  failed: "异常",
};

export type PillTone = "blue" | "green" | "amber" | "red" | "gray";

export const statusTones: Record<InstanceStatus, PillTone> = {
  running: "blue",
  suspended: "amber",
  completed: "green",
  rejected: "red",
  withdrawn: "gray",
  cancelled: "gray",
  failed: "red",
};

export function statusLabel(status: string): string {
  return statusLabels[status as InstanceStatus] ?? "未知状态";
}

export function statusTone(status: string): PillTone {
  return statusTones[status as InstanceStatus] ?? "gray";
}

/**
 * Human labels for definition keys. The API normally supplies the name, but
 * this keeps cached/offline list rows Chinese instead of leaking raw codes.
 */
export const definitionLabels: Record<string, string> = {
  "expense-approval": "费用报销审批",
  "leave-approval": "请假审批",
  "purchase-approval": "采购申请",
  "contract-approval": "合同审批",
  "budget-approval": "预算申请",
  "travel-approval": "差旅申请",
  "qa-flow": "QA 审批",
};

export function definitionLabel(key: string, fallback = "未知流程"): string {
  return definitionLabels[key] ?? fallback;
}

export const taskStatusLabels: Record<TaskStatus, string> = {
  pending: "待处理",
  approved: "已同意",
  rejected: "已驳回",
  transferred: "已转交",
  cancelled: "已取消",
  skipped: "已跳过",
};

export const timelineLabels: Record<TimelineEntryType, string> = {
  started: "发起",
  "task-created": "待办",
  approved: "同意",
  rejected: "驳回",
  transferred: "转交",
  "add-signatory": "加签",
  "remove-signatory": "减签",
  suspended: "挂起",
  resumed: "恢复",
  migrated: "版本迁移",
  cc: "抄送",
  comment: "评论",
  timeout: "超时",
  urge: "催办",
  withdrawn: "撤回",
  "withdraw-approval": "撤回审批",
  cancelled: "取消",
  completed: "完成",
  integration: "集成",
  modified: "修改",
};

export function timelineLabel(type: string): string {
  return timelineLabels[type as TimelineEntryType] ?? type;
}
