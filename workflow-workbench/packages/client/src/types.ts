import type { FieldPermission, WorkflowForm } from "@workflow/form-runtime";

export type InstanceStatus =
  | "running"
  | "suspended"
  | "completed"
  | "rejected"
  | "withdrawn"
  | "cancelled"
  | "failed";

export type TaskStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "transferred"
  | "cancelled"
  | "skipped";

export type ActionKind =
  | "approve"
  | "reject"
  | "transfer"
  | "add-signatory"
  | "remove-signatory"
  | "withdraw"
  | "withdraw-approval"
  | "cancel"
  | "urge"
  | "comment"
  | "cc-read"
  | "suspend"
  | "resume"
  | "migrate";

export interface IdentityRef {
  id: string;
  name: string;
  avatarUrl?: string | null;
}

export interface RoleSummary {
  id: string;
  code: string;
  name: string;
  type: "system" | "business";
}

export interface OrgUnitRef {
  id: string;
  name: string;
}

export interface OrgUnitNode extends OrgUnitRef {
  parentId?: string | null;
  path?: string | null;
  children: OrgUnitNode[];
}

export interface Identity {
  subject: string;
  tenantId: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  avatarUrl?: string | null;
  roles: RoleSummary[];
  orgUnits: OrgUnitRef[];
  provider: string;
  attributes?: Record<string, unknown>;
}

export interface WorkbenchSummary {
  todo: number;
  initiated: number;
  ccUnread: number;
  done: number;
  drafts: number;
  generatedAt: string;
}

export interface InstanceSummary {
  id: string;
  businessKey?: string | null;
  title: string;
  definitionKey: string;
  definitionVersion: string;
  formKey: string;
  formVersion: string;
  status: InstanceStatus;
  applicant: IdentityRef;
  currentNodeId?: string | null;
  currentNodeName?: string | null;
  startedAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface TaskSummary {
  id: string;
  instanceId: string;
  nodeId: string;
  nodeName: string;
  status: TaskStatus;
  mode: "any" | "all" | "sequence";
  total: number;
  completed: number;
  assignee?: IdentityRef | null;
  candidateGroup?: string | null;
  createdAt: string;
  claimedAt?: string | null;
  dueAt?: string | null;
  actedAt?: string | null;
  actedBy?: IdentityRef;
  opinion?: string | null;
  allowedActions: ActionKind[];
}

export interface TaskPage {
  items: TaskSummary[];
  nextCursor: string | null;
}

export interface CcEntry {
  id: string;
  user: IdentityRef;
  addedAt: string;
  readAt?: string | null;
}

export interface InstanceDraft {
  id: string;
  definitionKey: string;
  title?: string | null;
  data: Record<string, unknown>;
  updatedAt: string;
}

export interface InstanceDraftPage {
  items: InstanceDraft[];
  nextCursor: string | null;
}

export interface CcPage {
  items: CcEntry[];
  nextCursor: string | null;
}

export interface InstanceDetail extends InstanceSummary {
  tasks: TaskSummary[];
  allowedActions: ActionKind[];
}

export interface InstancePage {
  items: InstanceSummary[];
  nextCursor: string | null;
}

export interface InstanceFormResponse {
  definitionKey: string;
  definitionVersion: string;
  formKey: string;
  formVersion: string;
  form: WorkflowForm;
  data: Record<string, unknown>;
  fields: Record<string, FieldPermission>;
  taskId?: string | null;
  allowedActions: ActionKind[];
}

export type TimelineEntryType =
  | "started"
  | "task-created"
  | "approved"
  | "rejected"
  | "transferred"
  | "add-signatory"
  | "remove-signatory"
  | "cc"
  | "comment"
  | "timeout"
  | "urge"
  | "withdrawn"
  | "withdraw-approval"
  | "cancelled"
  | "suspended"
  | "resumed"
  | "migrated"
  | "completed"
  | "integration"
  | "modified";

export interface TimelineEntry {
  id: string;
  instanceId: string;
  at: string;
  type: TimelineEntryType;
  actor?: IdentityRef;
  nodeId?: string | null;
  taskId?: string | null;
  summary: string;
  detail?: Record<string, unknown>;
  attachments?: Array<{ id: string; name: string; size: number; mimeType: string; url?: string | null }>;
}

export interface TimelinePage {
  items: TimelineEntry[];
  nextCursor: string | null;
}

export interface DefinitionSummary {
  key: string;
  name: string;
  description?: string | null;
  category?: string | null;
  icon?: string | null;
  latestVersion: string | null;
  latestPublishedVersion: string | null;
  updatedAt: string;
}

export interface DefinitionPage {
  items: DefinitionSummary[];
  nextCursor: string | null;
}

export interface DictionaryItem {
  key: string;
  label: string;
  value: unknown;
  parentKey?: string | null;
  sort?: number;
  enabled: boolean;
  extra?: Record<string, unknown>;
}

export interface DictionaryItemPage {
  items: DictionaryItem[];
  nextCursor: string | null;
}

export interface DirectoryUser {
  id: string;
  username?: string | null;
  name: string;
  email?: string | null;
  phone?: string | null;
  avatarUrl?: string | null;
  status: "active" | "disabled";
  roles?: RoleSummary[];
  orgUnits?: OrgUnitRef[];
  attributes?: Record<string, unknown>;
}

export interface DirectoryUserPage {
  items: DirectoryUser[];
  nextCursor: string | null;
}

export interface DefinitionNode {
  id: string;
  type: string;
  name: string;
  config?: {
    opinionRequired?: boolean;
    rejectTargets?: string[];
    operations?: Record<string, boolean>;
  };
}

export interface DefinitionVersion {
  key: string;
  version: string;
  status: string;
  revision: number;
  createdAt: string;
  publishedAt?: string | null;
  definition: {
    schemaVersion: string;
    key: string;
    name: string;
    version: string;
    description?: string | null;
    category?: string | null;
    form?: { key: string; version: string };
    nodes: DefinitionNode[];
  };
  validation: {
    valid: boolean;
    errors: unknown[];
    warnings: unknown[];
    checkedAt: string;
  };
}

export interface FormVersion {
  key: string;
  version: string;
  status: string;
  revision: number;
  createdAt: string;
  publishedAt?: string | null;
  form: WorkflowForm;
}

export interface StartInstanceInput {
  definitionKey: string;
  definitionVersion?: string;
  businessKey?: string;
  title?: string;
  formData: Record<string, unknown>;
  variables?: Record<string, unknown>;
  ccUserIds?: string[];
}

export interface ActionReceipt {
  instanceId: string;
  instanceStatus: InstanceStatus;
  taskId?: string | null;
  entry: TimelineEntry;
  nextTasks: TaskSummary[];
  completedAt?: string | null;
}

export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  code?: string;
  errors?: Array<{ path: string; code: string; message: string }>;
}

export type Bucket = "todo" | "initiated" | "cc" | "done";

export interface NotificationItem {
  id: string;
  kind: "task" | "cc";
  instanceId: string;
  instanceTitle: string;
  definitionKey: string;
  nodeId?: string | null;
  summary: string;
  at: string;
}

export interface NotificationPage {
  items: NotificationItem[];
  unreadCount: number;
}

export type ProviderMode = "local" | "http" | "hybrid";

export interface ProviderConfig {
  kind: "user" | "role" | "orgUnit" | "dict";
  mode: ProviderMode;
  http?: {
    url?: string;
    headers?: Record<string, string>;
    auth?: { type?: string; secretRef?: string | null };
    mapping?: Record<string, string>;
    circuitBreaker?: { failureThreshold: number; resetMs: number };
  };
  cache: { ttlSeconds: number };
  timeoutMs: number;
  failOpen: boolean;
  updatedAt: string;
}

export interface NotificationChannel {
  id: string;
  name: string;
  type: string;
  endpoint: string;
  headers: Record<string, string>;
  events: string[];
  enabled: boolean;
  template: string | null;
  lastCheckedAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  checkedAt: string;
  issues: string[];
  sample?: Record<string, unknown>;
}

export interface RuntimeStats {
  [status: string]: number;
}

export interface OutboxDrainResult {
  processed: number;
  sent: number;
  failed: number;
}

export interface TimerDrainResult {
  processed: number;
  fired: number;
  rescheduled: number;
  failed: number;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor?: { id: string; name: string; avatarUrl?: string | null } | null;
  action: string;
  resourceType: string;
  resourceId: string;
  outcome: string;
  ip?: string | null;
  userAgent?: string | null;
  detail?: Record<string, unknown>;
}

export interface AuditEventPage {
  items: AuditEvent[];
  nextCursor: string | null;
}

export interface AdminMetrics {
  generatedAt: string;
  instances: {
    total: number;
    byStatus: Record<string, number>;
    running: number;
    completed: number;
    rejected: number;
  };
  tasks: { pending: number };
  definitions: { total: number; published: number };
  forms: { total: number; published: number };
  channels: { total: number; enabled: number };
  outbox: Record<string, number>;
  timers: Record<string, number>;
  series: Array<{ date: string; started: number; completed: number }>;
}

export interface AttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export interface AttachmentItem extends AttachmentMeta {
  instanceId: string;
  fieldId: string | null;
  uploader: { id: string; name: string | null };
}

export interface AttachmentPage {
  items: AttachmentItem[];
  nextCursor: string | null;
}

export interface AdminUserRole {
  code: string;
  name: string;
  kind?: string;
}

export interface AdminUserOrgUnit {
  id: string;
  name: string;
  isPrimary?: boolean;
}

export interface AdminUser {
  id: string;
  username?: string | null;
  name: string;
  email?: string | null;
  mobile?: string | null;
  status: "active" | "disabled";
  roles?: AdminUserRole[];
  orgUnits?: AdminUserOrgUnit[];
  createdAt?: string;
  updatedAt?: string;
}

export interface AdminRole {
  id: string;
  code: string;
  name: string;
  kind: "system" | "business";
  isBuiltin: boolean;
  description?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserInput {
  name: string;
  username?: string;
  email?: string;
  mobile?: string;
  status?: "active" | "disabled";
  orgUnitIds?: string[];
  roleCodes?: string[];
}

export interface UserUpdateInput {
  name?: string;
  username?: string;
  email?: string;
  mobile?: string;
  status?: "active" | "disabled";
  orgUnitIds?: string[];
  roleCodes?: string[];
}

export interface RoleInput {
  code: string;
  name: string;
  description?: string;
}

export interface RoleUpdateInput {
  name?: string;
  description?: string;
}

export interface AdminTrigger {
  id: string;
  kind: "schedule" | "webhook";
  name: string;
  code?: string | null;
  definitionKey: string;
  formData: Record<string, unknown>;
  initiatorUserId: string;
  intervalSeconds?: number | null;
  secret?: string | null;
  enabled: boolean;
  hasSecret: boolean;
  lastFiredAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminTriggerPage {
  items: AdminTrigger[];
  nextCursor: string | null;
}

export interface NodeMetricRow {
  nodeId: string;
  nodeName: string;
  pending: number;
  overdue: number;
  acted: number;
  avgSeconds: number;
  maxSeconds: number;
}

export interface DelegationRule {
  id: string;
  principalId: string;
  agentId: string;
  definitionKey?: string | null;
  startAt: string;
  endAt: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}
