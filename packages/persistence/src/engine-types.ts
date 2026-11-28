/**
 * workflow engine 类型快照（全文照抄自 workflow-server `packages/engine/src/types.ts`，
 * Apache-2.0，2026-10-30）。本包只做 type-only 消费（schema/seed）；engine 运行时
 * 不随迁（AGENTS.md 铁律 8）。上游类型演进时以 diff 回灌本文件。
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface Expression {
  schemaVersion: "1.0";
  dialect: "standard";
  source: string;
  resultType: "boolean" | "int" | "float" | "string" | "array" | "map" | "any";
}

export interface ExpressionContext {
  form?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  initiator?: Record<string, unknown>;
  instance?: Record<string, unknown>;
  node?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AssigneeRef {
  source:
    | "user"
    | "role"
    | "orgUnit"
    | "formField"
    | "initiator"
    | "initiatorSelect"
    | "external";
  value?: string;
  field?: string;
  includeChildren?: boolean;
  scope?: "all" | "roles";
  roles?: string[];
  multiple?: boolean;
  provider?: string;
  params?: Record<string, unknown>;
}

export interface FieldPermission {
  field: string;
  access: "read" | "write" | "hidden";
}

export interface ApprovalOperations {
  approve?: boolean;
  reject?: boolean;
  transfer?: boolean;
  addSignatory?: boolean;
  removeSignatory?: boolean;
  modify?: boolean;
}

export interface ApprovalTimeout {
  after: string;
  action: "remind" | "escalate" | "autoApprove" | "autoReject";
  escalateTo?: AssigneeRef;
  maxReminders?: number;
}

export interface ApprovalConfig {
  assignee: AssigneeRef;
  mode: "any" | "all" | "sequence";
  samePersonPolicy?: "allow" | "autoApprove" | "block";
  noAssigneePolicy?: "block" | "autoApprove" | "skip" | "admin";
  adminFallbackUserIds?: string[];
  opinionRequired?: boolean;
  fieldPermissions?: FieldPermission[];
  operations?: ApprovalOperations;
  rejectTargets?: string[];
  timeout?: ApprovalTimeout;
}

export interface CcConfig {
  recipients: AssigneeRef[];
}

export interface JoinConfig {
  mode: "all" | "any";
}

export interface IntegrationConfig {
  channel: "http" | "webhook" | "event";
  endpoint: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Expression;
  onError: "fail" | "skip" | "retry";
  retry?: { maxAttempts?: number; backoffMs?: number };
  timeoutMs?: number;
}

export interface WorkflowNode {
  id: string;
  type:
    | "start"
    | "approval"
    | "cc"
    | "condition"
    | "parallel"
    | "join"
    | "integration"
    | "end";
  name: string;
  description?: string;
  config?: ApprovalConfig | CcConfig | JoinConfig | IntegrationConfig | Record<string, never>;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  condition?: Expression;
  isDefault?: boolean;
}

export interface BusinessKeyRule {
  enabled: boolean;
  prefix?: string;
  dateFormat?: "none" | "YYYY" | "YYYYMM" | "YYYYMMDD";
  separator?: string;
  sequenceLength?: number;
  sequenceReset?: "never" | "daily" | "monthly" | "yearly";
}

export interface WorkflowDefinition {
  schemaVersion: "1.0";
  key: string;
  name: string;
  version: string;
  description?: string;
  category?: string;
  icon?: string;
  form: { key: string; version: string };
  settings?: {
    initiatorRoles?: string[];
    allowAnyone?: boolean;
    title?: Expression;
    summary?: Expression;
    allowWithdraw?: boolean;
    allowModify?: boolean;
    allowUrge?: boolean;
    allowComment?: boolean;
    withdrawPolicy?: "always" | "beforeFirstApproval" | "never";
    businessKeyRule?: BusinessKeyRule;
  };
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface FormRule {
  id: string;
  target: string;
  effect: "visible" | "required" | "readonly" | "value";
  expression: Expression;
  message?: string;
  priority?: number;
}

export interface WorkflowForm {
  schemaVersion: "1.0";
  key: string;
  name: string;
  version: string;
  description?: string;
  jsonSchema: Record<string, unknown>;
  uiSchema: { layout: Array<Record<string, unknown>> };
  rules?: FormRule[];
  settings?: {
    clearHiddenValues?: boolean;
    validateOn?: "change" | "blur" | "submit";
  };
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
  severity?: "error" | "warning";
  nodeId?: string;
  field?: string;
  expressionId?: string;
}
