import type { ColumnType, Kysely, Selectable } from "kysely";
import type { JsonValue } from "@workflow/engine";

export type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
export type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
export type JsonObject = Record<string, unknown>;
export type JsonColumn = ColumnType<JsonObject, JsonObject | string | undefined, JsonObject | string>;
export type NullableJsonColumn = ColumnType<
  JsonObject | null,
  JsonObject | string | null | undefined,
  JsonObject | string | null
>;

export interface WorkflowTenantTable {
  id: string;
  code: string;
  name: string;
  status: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowUserTable {
  id: string;
  tenant_id: string;
  provider_id: string | null;
  external_id: string | null;
  username: string | null;
  name: string;
  email: string | null;
  mobile: string | null;
  avatar_url: string | null;
  status: string;
  attributes: JsonColumn;
  synced_at: NullableTimestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowOrgUnitTable {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  code: string | null;
  name: string;
  path: string | null;
  depth: number;
  sort: number;
  leader_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowUserOrgUnitTable {
  tenant_id: string;
  user_id: string;
  org_unit_id: string;
  is_primary: boolean;
  created_at: Timestamp;
}

export interface WorkflowRoleTable {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  kind: string;
  is_builtin: boolean;
  description: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowUserRoleTable {
  tenant_id: string;
  user_id: string;
  role_id: string;
  source: string;
  valid_from: NullableTimestamp;
  valid_to: NullableTimestamp;
  created_at: Timestamp;
}

export interface WorkflowPermissionTable {
  code: string;
  resource: string;
  action: string;
  description: string | null;
  is_builtin: boolean;
}

export interface WorkflowRolePermissionTable {
  tenant_id: string;
  role_id: string;
  permission_code: string;
  data_scope: string;
  scope_config: NullableJsonColumn;
  created_at: Timestamp;
}

export interface WorkflowIdentityProviderTable {
  id: string;
  tenant_id: string;
  name: string;
  type: string;
  config: JsonColumn;
  status: string;
  last_checked_at: NullableTimestamp;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowDefinitionTable {
  id: string;
  tenant_id: string;
  key: string;
  name: string;
  category: string | null;
  icon: string | null;
  status: string;
  current_version_id: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowDefinitionVersionTable {
  id: string;
  tenant_id: string;
  definition_id: string;
  version: string;
  schema_version: string;
  status: string;
  definition: JsonColumn;
  form_version_id: string | null;
  checksum: string;
  expression_checksum: string | null;
  validation: NullableJsonColumn;
  changelog: string | null;
  revision: number;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  published_at: NullableTimestamp;
  published_by: string | null;
}

export interface WorkflowFormTable {
  id: string;
  tenant_id: string;
  key: string;
  name: string;
  status: string;
  current_version_id: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowFormVersionTable {
  id: string;
  tenant_id: string;
  form_id: string;
  version: string;
  schema_version: string;
  form: JsonColumn;
  checksum: string;
  status: string;
  validation: NullableJsonColumn;
  changelog: string | null;
  revision: number;
  created_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  published_at: NullableTimestamp;
  published_by: string | null;
}

export interface WorkflowDictionaryTable {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  description: string | null;
  kind: string;
  provider_code: string | null;
  enabled: boolean;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowDictionaryItemTable {
  id: string;
  tenant_id: string;
  dictionary_id: string;
  key: string;
  label: string;
  value: ColumnType<JsonValue, JsonValue, JsonValue>;
  parent_key: string | null;
  sort: number;
  enabled: boolean;
  extra: JsonColumn;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowInstanceTable {
  id: string;
  tenant_id: string;
  definition_id: string;
  definition_version_id: string;
  form_version_id: string;
  definition_key: string;
  business_key: string | null;
  title: string;
  summary: string | null;
  status: string;
  current_node_id: string | null;
  initiator_id: string;
  initiator_snapshot: JsonColumn;
  data: JsonColumn;
  context: JsonColumn;
  attempt: number;
  revision: number;
  parent_instance_id: string | null;
  parent_node_id: string | null;
  started_at: Timestamp;
  finished_at: NullableTimestamp;
  due_at: NullableTimestamp;
  updated_at: Timestamp;
}

export interface WorkflowCalendarDayTable {
  tenant_id: string;
  day: string;
  kind: string;
}

export interface WorkflowDelegationRuleTable {
  id: string;
  tenant_id: string;
  principal_id: string;
  agent_id: string;
  definition_key: string | null;
  start_at: Timestamp;
  end_at: Timestamp;
  enabled: boolean;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowTaskTable {
  id: string;
  branch_id: string | null;
  tenant_id: string;
  instance_id: string;
  node_id: string;
  attempt: number;
  task_type: string;
  status: string;
  assignee_id: string | null;
  assignee_role: string | null;
  candidate_group: string | null;
  claimed_at: NullableTimestamp;
  mode: string;
  sequence_index: number;
  assignment: JsonColumn;
  decision: string | null;
  opinion: string | null;
  data_patch: NullableJsonColumn;
  supersedes_task_id: string | null;
  activated_at: NullableTimestamp;
  due_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  completed_by: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowApprovalTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  node_id: string;
  task_id: string | null;
  attempt: number;
  actor_id: string;
  decision: string;
  target_node_id: string | null;
  opinion: string | null;
  data_patch: NullableJsonColumn;
  created_at: Timestamp;
}

export interface WorkflowCcRecipientTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  node_id: string;
  user_id: string;
  status: string;
  created_at: Timestamp;
  read_at: NullableTimestamp;
}

export interface WorkflowInstanceBranchTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  fork_node_id: string;
  join_node_id: string;
  branch_node_id: string;
  parent_branch_id: string | null;
  current_node_id: string;
  status: string;
  attempt: number;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowInstanceEventTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  sequence: number;
  type: string;
  node_id: string | null;
  task_id: string | null;
  actor_id: string | null;
  actor_type: string;
  payload: JsonColumn;
  request_id: string | null;
  created_at: Timestamp;
}

export interface WorkflowCommentTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  node_id: string | null;
  task_id: string | null;
  author_id: string;
  content: string;
  mentions: string[];
  created_at: Timestamp;
  deleted_at: NullableTimestamp;
}

export interface WorkflowTimerTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  node_id: string;
  task_id: string | null;
  kind: string;
  fire_at: Timestamp;
  status: string;
  attempts: number;
  payload: JsonColumn;
  last_error: string | null;
  fired_at: NullableTimestamp;
  locked_at: NullableTimestamp;
  created_at: Timestamp;
}

export interface WorkflowNotificationChannelTable {
  id: string;
  tenant_id: string;
  type: string;
  name: string;
  config: JsonColumn;
  enabled: boolean;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowOutboxTable {
  id: string;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: JsonColumn;
  status: string;
  attempts: number;
  available_at: Timestamp;
  locked_by: string | null;
  locked_at: NullableTimestamp;
  sent_at: NullableTimestamp;
  last_error: string | null;
  created_at: Timestamp;
}

export interface WorkflowAuditArchiveTable {
  id: string;
  tenant_id: string;
  actor_id: string | null;
  actor_type: string;
  impersonator_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  outcome: string;
  before: NullableJsonColumn;
  after: NullableJsonColumn;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  created_at: Timestamp;
  archived_at: Timestamp;
}

export interface WorkflowAttachmentTable {
  id: string;
  tenant_id: string;
  instance_id: string;
  field_id: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  checksum: string;
  storage_key: string;
  /** Which binary driver holds the object: `local` or `s3`. */
  storage_kind: string;
  uploaded_by: string;
  created_at: Timestamp;
}

export interface WorkflowInstanceDraftTable {
  id: string;
  tenant_id: string;
  user_id: string;
  definition_key: string;
  title: string | null;
  data: JsonColumn;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowTriggerTable {
  id: string;
  tenant_id: string;
  kind: "schedule" | "webhook";
  name: string;
  code: string | null;
  definition_key: string;
  form_data: JsonColumn;
  initiator_user_id: string;
  cron: string | null;
  interval_seconds: number | null;
  secret: string | null;
  enabled: boolean;
  last_fired_at: Timestamp | null;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface WorkflowIdempotencyKeyTable {
  id: string;
  tenant_id: string;
  key: string;
  method: string;
  path: string;
  request_hash: string;
  status_code: number;
  response_body: NullableJsonColumn;
  resource_id: string | null;
  completed_at: Timestamp | null;
  created_at: Timestamp;
  expires_at: Timestamp;
}

export interface WorkflowAuditEventTable {
  id: string;
  tenant_id: string;
  actor_id: string | null;
  actor_type: string;
  impersonator_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  outcome: string;
  before: NullableJsonColumn;
  after: NullableJsonColumn;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  created_at: Timestamp;
}

export interface WorkflowBusinessKeyCounterTable {
  tenant_id: string;
  definition_key: string;
  period: string;
  last_value: number;
  updated_at: Timestamp;
}

export interface Database {
  workflow_tenants: WorkflowTenantTable;
  workflow_users: WorkflowUserTable;
  workflow_org_units: WorkflowOrgUnitTable;
  workflow_instance_drafts: WorkflowInstanceDraftTable;
  workflow_triggers: WorkflowTriggerTable;
  workflow_user_org_units: WorkflowUserOrgUnitTable;
  workflow_roles: WorkflowRoleTable;
  workflow_user_roles: WorkflowUserRoleTable;
  workflow_permissions: WorkflowPermissionTable;
  workflow_role_permissions: WorkflowRolePermissionTable;
  workflow_identity_providers: WorkflowIdentityProviderTable;
  workflow_definitions: WorkflowDefinitionTable;
  workflow_definition_versions: WorkflowDefinitionVersionTable;
  workflow_forms: WorkflowFormTable;
  workflow_form_versions: WorkflowFormVersionTable;
  workflow_dictionaries: WorkflowDictionaryTable;
  workflow_dictionary_items: WorkflowDictionaryItemTable;
  workflow_instances: WorkflowInstanceTable;
  workflow_calendar_days: WorkflowCalendarDayTable;
  workflow_delegation_rules: WorkflowDelegationRuleTable;
  workflow_instance_branches: WorkflowInstanceBranchTable;
  workflow_tasks: WorkflowTaskTable;
  workflow_approvals: WorkflowApprovalTable;
  workflow_cc_recipients: WorkflowCcRecipientTable;
  workflow_instance_events: WorkflowInstanceEventTable;
  workflow_comments: WorkflowCommentTable;
  workflow_timers: WorkflowTimerTable;
  workflow_notification_channels: WorkflowNotificationChannelTable;
  workflow_outbox: WorkflowOutboxTable;
  workflow_idempotency_keys: WorkflowIdempotencyKeyTable;
  workflow_audit_events: WorkflowAuditEventTable;
  workflow_audit_archive: WorkflowAuditArchiveTable;
  workflow_attachments: WorkflowAttachmentTable;
  workflow_business_key_counters: WorkflowBusinessKeyCounterTable;
}

export type Row<T> = Selectable<T>;
export type WorkflowDatabase = Kysely<Database>;
