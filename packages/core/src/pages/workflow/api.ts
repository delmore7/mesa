/** 原生工作流 API 客户端（流程中心 / 流程设计器外壳共用）。 */
import { isServerMode, serverFetch } from "../../server/config.ts";

export interface WfFormFieldOption {
  value: string;
  label?: string;
}

export interface WfFormField {
  name: string;
  label?: string;
  type?: "text" | "number" | "textarea" | "select";
  required?: boolean;
  placeholder?: string;
  options?: WfFormFieldOption[];
  min?: number;
  max?: number;
  maxLength?: number;
}

export interface WfFormSpec {
  version: 1;
  fields: WfFormField[];
  sections?: Array<{ id: string; title: string; fields: string[] }>;
}

export interface WfDefinitionMeta {
  key: string;
  version: string;
  status: "draft" | "published" | "deprecated" | "archived" | string;
  name: string;
  category?: string;
  description?: string;
  icon?: string;
}

export interface WfNode {
  id: string;
  type: string;
  name: string;
  config?: Record<string, unknown>;
}

export interface WfDefinition extends WfDefinitionMeta {
  schemaVersion: "1.0";
  nodes: WfNode[];
  edges: Array<{ id: string; source: string; target: string; condition?: unknown; isDefault?: boolean }>;
  formSpec?: WfFormSpec;
  settings?: Record<string, unknown>;
}

export interface WfTemplate {
  file: string;
  key?: string;
  name?: string;
  version?: string;
  definition?: WfDefinition;
  error?: string;
}

export interface WfTaskRow {
  id: string;
  instance_id: string;
  node_id: string;
  name: string;
  assignee: string;
  status: string;
  business_key: string;
  definition_key: string;
  comment?: string;
  decided_at?: string;
}

export interface WfInstanceRow {
  id: string;
  definition_key: string;
  business_key: string;
  status: string;
  current_node: string | null;
  round: number;
  initiator?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface WfEventRow {
  type: string;
  payload: Record<string, unknown>;
  created_at?: string;
}

export interface WfInstanceDetail {
  instance: WfInstanceRow & {
    data: Record<string, unknown>;
    definition_version?: string;
    initiator?: string | null;
    withdrawable?: { allowed: boolean; reason?: string };
  };
  tasks: WfTaskRow[];
  tasksAll: WfTaskRow[];
  events: WfEventRow[];
}

export class WfApiError extends Error {
  readonly code: string;
  readonly problems?: Array<{ code: string; message: string }>;
  constructor(code: string, message: string, problems?: Array<{ code: string; message: string }>) {
    super(message);
    this.name = "WfApiError";
    this.code = code;
    this.problems = problems;
  }
}

export async function wfApi<T>(path: string, init?: RequestInit): Promise<T> {
  if (!isServerMode()) throw new WfApiError("SERVER_NOT_CONFIGURED", "未连接 server：流程中心需要 serve 实例");
  const response = await serverFetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers as Record<string, string> | undefined) },
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body.ok === false) {
    const err = body.error as { code?: string; message?: string } | string | undefined;
    const code = typeof err === "object" && err ? err.code ?? "WF_ERROR" : "WF_ERROR";
    const message = typeof err === "string" ? err : err?.message ?? `HTTP ${response.status}`;
    throw new WfApiError(code, message, Array.isArray(body.problems) ? (body.problems as Array<{ code: string; message: string }>) : undefined);
  }
  return body as T;
}

export const WF_STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  published: "已发布",
  deprecated: "已停用",
  archived: "已归档",
  running: "审批中",
  suspended: "已挂起",
  completed: "已通过",
  rejected: "已驳回",
  cancelled: "已撤销",
  failed: "失败",
  pending: "待审批",
  approved: "已通过",
  waiting: "等待中",
  transferred: "已转交",
  skipped: "已跳过",
};

export function wfStatusLabel(status: string): string {
  return WF_STATUS_LABEL[status] ?? status;
}

export function wfStatusColor(status: string): string {
  if (status === "published" || status === "completed" || status === "approved") return "success";
  if (status === "running" || status === "pending") return "processing";
  if (status === "rejected" || status === "failed" || status === "deprecated") return "error";
  if (status === "draft" || status === "waiting") return "warning";
  return "default";
}

export const EVENT_LABEL: Record<string, string> = {
  "instance.started": "发起流程",
  "instance.node.entered": "进入节点",
  "instance.tasks.created": "生成待办",
  "instance.task.approved": "审批通过",
  "instance.task.rejected": "审批驳回",
  "instance.task.cancelled": "取消待办",
  "instance.completed": "审批完成",
  "instance.rejected": "流程驳回",
  "instance.withdrawn": "撤回流程",
  "instance.comment": "评论",
  "instance.migrated": "迁移版本",
  "instance.data.updated": "更新字段",
  "instance.signatory.activated": "顺序会签推进",
};

export function eventLabel(type: string): string {
  return EVENT_LABEL[type] ?? type;
}
