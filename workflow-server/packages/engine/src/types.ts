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
    | "external"
    | "initiatorLeader"
    | "orgUnitLeader"
    | "expression";
  value?: string;
  field?: string;
  includeChildren?: boolean;
  scope?: "all" | "roles";
  roles?: string[];
  multiple?: boolean;
  provider?: string;
  params?: Record<string, unknown>;
  /** source=expression：MBEL 表达式，返回 string|string[] 视为用户 id。 */
  expression?: Expression;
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

/** 任务认领池：配置后任务不带固定审批人落池，候选成员认领后处理。 */
export interface ClaimPool {
  source: "role" | "orgUnit";
  value: string;
}

export interface ApprovalConfig {
  assignee: AssigneeRef;
  claimPool?: ClaimPool;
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

/** 中间消息等待节点：实例停在节点上，直到对应消息投递（message correlation）。 */
export interface MessageConfig {
  message: string;
  /** 可选：等待超时（ISO duration）。到点由 timer worker 自动投递本节点消息继续推进（businessCalendar 开启时按工作日计算）。 */
  timeoutAfter?: string;
}

/** 子流程节点：以当前发起人启动子定义实例，父实例等待子实例终态。 */
export interface SubprocessConfig {
  definitionKey: string;
  version?: string;
  outputField?: string;
  input?: Array<{ field: string; pointer?: string }>;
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
  /** 响应回写：投递成功后把响应体（pointer 指定路径）写入 instance.data[field]。 */
  responseMapping?: { field: string; pointer?: string };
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
    | "end"
    | "message"
    | "subprocess";
  name: string;
  description?: string;
  config?:
    | ApprovalConfig
    | CcConfig
    | JoinConfig
    | IntegrationConfig
    | MessageConfig
    | SubprocessConfig
    | Record<string, never>;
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
    /** true：超时/dueAt 按租户业务日历计算（跳过周末与配置的节假日/调休）。 */
    businessCalendar?: boolean;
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
