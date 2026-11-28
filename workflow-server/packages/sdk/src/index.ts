/* eslint-disable */
/**
 * GENERATED FILE — do not edit.
 * Generated from contracts/openapi.yaml@1.0.0 by scripts/gen-sdk.mjs.
 * Regenerate with: npm run gen:sdk
 */

export const CONTRACT_VERSION = "1.0.0";

export interface RequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
  ifMatch?: string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  issues?: unknown;

  constructor(status: number, code: string, message: string, issues?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

export interface WorkflowSdkOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
}

function toQuery(query?: Record<string, string | number>): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export class WorkflowClient {
  private readonly baseUrl: string;
  private token: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WorkflowSdkOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
    if (options.ifMatch) headers["if-match"] = options.ifMatch;
    let payload: string | undefined;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      signal: options.signal,
    });
    const text = await response.text();
    const parsed = text.length > 0 ? JSON.parse(text) : null;
    if (!response.ok) {
      const problem = (parsed ?? {}) as { code?: string; message?: string; detail?: string; errors?: unknown };
      throw new ApiError(
        response.status,
        problem.code ?? `HTTP_${response.status}`,
        problem.message ?? problem.detail ?? `HTTP ${response.status}`,
        problem.errors,
      );
    }
    return parsed;
  }

  /** Get the authenticated identity */
  getCurrentIdentity(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/me`, options);
  }

  /** Get effective permissions and data scopes */
  getMyPermissions(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/me/permissions`, options);
  }

  /** List process definitions */
  listDefinitions(query: { status?: string | number; category?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/definitions + toQuery(query)`, options);
  }

  /** Create a definition and its first draft */
  createDefinition(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/definitions`, body, options);
  }

  /** Get a definition */
  getDefinition(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/definitions/{key}`, options);
  }

  /** List definition versions */
  listDefinitionVersions(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/definitions/{key}/versions`, options);
  }

  /** Create a draft definition version */
  createDefinitionVersion(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/definitions/{key}/versions`, body, options);
  }

  /** Get a definition version */
  getDefinitionVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/definitions/{key}/versions/{version}`, options);
  }

  /** Replace a draft definition version */
  updateDefinitionDraft(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/definitions/{key}/versions/{version}`, body, options);
  }

  /** Delete a draft definition version */
  deleteDefinitionDraft(options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/definitions/{key}/versions/{version}`, options);
  }

  /** Validate a definition version */
  validateDefinitionVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/definitions/{key}/versions/{version}/validate`, options);
  }

  /** Publish a definition version */
  publishDefinitionVersion(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/definitions/{key}/versions/{version}/publish`, body, options);
  }

  /** Deprecate a definition version */
  deprecateDefinitionVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/definitions/{key}/versions/{version}/deprecate`, options);
  }

  /** Archive a definition version */
  archiveDefinitionVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/definitions/{key}/versions/{version}/archive`, options);
  }

  /** List form definitions */
  listForms(query: { status?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/forms + toQuery(query)`, options);
  }

  /** Create a form and its first draft */
  createForm(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/forms`, body, options);
  }

  /** Get a form definition */
  getForm(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/forms/{key}`, options);
  }

  /** List form versions */
  listFormVersions(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/forms/{key}/versions`, options);
  }

  /** Create a draft form version */
  createFormVersion(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/forms/{key}/versions`, body, options);
  }

  /** Get a form version */
  getFormVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/forms/{key}/versions/{version}`, options);
  }

  /** Replace a draft form version */
  updateFormDraft(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/forms/{key}/versions/{version}`, body, options);
  }

  /** Delete a draft form version */
  deleteFormDraft(options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/forms/{key}/versions/{version}`, options);
  }

  /** Validate a form version */
  validateFormVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/forms/{key}/versions/{version}/validate`, options);
  }

  /** Publish a form version */
  publishFormVersion(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/forms/{key}/versions/{version}/publish`, body, options);
  }

  /** Archive a form version */
  archiveFormVersion(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/forms/{key}/versions/{version}/archive`, options);
  }

  /** List dictionaries */
  listDictionaries(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/dictionaries`, options);
  }

  /** Get a dictionary */
  getDictionary(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/dictionaries/{code}`, options);
  }

  /** List dictionary items */
  listDictionaryItems(query: { parentKey?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/dictionaries/{code}/items + toQuery(query)`, options);
  }

  /** Create a dictionary */
  createDictionary(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/dictionaries`, body, options);
  }

  /** Update a dictionary */
  updateDictionary(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/dictionaries/{code}`, body, options);
  }

  /** Delete a dictionary */
  deleteDictionary(options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/admin/dictionaries/{code}`, options);
  }

  /** Create a dictionary item */
  createDictionaryItem(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/dictionaries/{code}/items`, body, options);
  }

  /** Update a dictionary item */
  updateDictionaryItem(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/dictionaries/{code}/items/{itemKey}`, body, options);
  }

  /** Delete a dictionary item */
  deleteDictionaryItem(options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/admin/dictionaries/{code}/items/{itemKey}`, options);
  }

  /** List attachments of an instance */
  listAttachments(query: { instanceId?: string | number; limit?: string | number; cursor?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/attachments + toQuery(query)`, options);
  }

  /** Upload an attachment */
  uploadAttachment(body: unknown, query: { name?: string | number; mime?: string | number; instanceId?: string | number; fieldId?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/attachments + toQuery(query)`, body, options);
  }

  /** Download an attachment */
  downloadAttachment(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/attachments/${encodeURIComponent(id)}`, options);
  }

  /** Delete an attachment */
  deleteAttachment(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/attachments/${encodeURIComponent(id)}`, options);
  }

  /** Get attachment metadata */
  getAttachmentMetadata(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/attachments/${encodeURIComponent(id)}/meta`, options);
  }

  /** Search users */
  listUsers(query: { ids?: string | number; roleId?: string | number; orgUnitId?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/directory/users + toQuery(query)`, options);
  }

  /** Get a user */
  getUser(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/directory/users/${encodeURIComponent(id)}`, options);
  }

  /** List roles */
  listRoles(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/directory/roles`, options);
  }

  /** Get the organization-unit tree */
  getOrgUnitTree(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/directory/org-units/tree`, options);
  }

  /** List organization units */
  listOrgUnits(query: { parentId?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/directory/org-units + toQuery(query)`, options);
  }

  /** List all users for administration */
  adminListUsers(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/directory/users`, options);
  }

  /** Create a user */
  adminCreateUser(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/directory/users`, body, options);
  }

  /** Update a user */
  adminUpdateUser(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/directory/users/{id}`, body, options);
  }

  /** Delete a user */
  adminDeleteUser(options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/admin/directory/users/{id}`, options);
  }

  /** Replace a user's roles */
  adminAssignUserRoles(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/directory/users/{id}/roles`, body, options);
  }

  /** List all roles for administration */
  adminListRoles(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/directory/roles`, options);
  }

  /** Create a business role */
  adminCreateRole(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/directory/roles`, body, options);
  }

  /** Update a role */
  adminUpdateRole(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/directory/roles/{id}`, body, options);
  }

  /** Delete a role */
  adminDeleteRole(options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/admin/directory/roles/{id}`, options);
  }

  /** List provider configurations */
  listProviders(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/providers`, options);
  }

  /** Configure a provider */
  updateProvider(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/providers/{kind}`, body, options);
  }

  /** Probe a provider */
  testProvider(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/providers/{kind}/test`, body, options);
  }

  /** Outbox delivery statistics */
  getOutboxStats(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/outbox`, options);
  }

  /** Deliver due outbox events once */
  drainOutbox(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/outbox/drain`, options);
  }

  /** Requeue a dead-letter outbox entry */
  requeueOutboxEntry(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/outbox/${encodeURIComponent(id)}/requeue`, options);
  }

  /** Timer statistics */
  getTimerStats(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/timers`, options);
  }

  /** Fire due timers once */
  drainTimers(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/timers/drain`, options);
  }

  /** List webhook notification channels */
  listNotificationChannels(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/notification-channels`, options);
  }

  /** Create a webhook notification channel */
  createNotificationChannel(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/notification-channels`, body, options);
  }

  /** Update a webhook notification channel */
  updateNotificationChannel(id: string, body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/notification-channels/${encodeURIComponent(id)}`, body, options);
  }

  /** Delete a webhook notification channel */
  deleteNotificationChannel(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/admin/notification-channels/${encodeURIComponent(id)}`, options);
  }

  /** Send a test payload to a channel */
  testNotificationChannel(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/notification-channels/${encodeURIComponent(id)}/test`, options);
  }

  /** Tenant operational metrics */
  getAdminMetrics(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/metrics`, options);
  }

  /** Query audit events */
  listAuditEvents(query: { actorId?: string | number; resourceType?: string | number; resourceId?: string | number; action?: string | number; from?: string | number; to?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/audit-events + toQuery(query)`, options);
  }

  /** Archive audit events older than N days */
  archiveAuditEvents(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/audit-events/archive`, body, options);
  }

  /** Start a workflow instance */
  startInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances`, body, options);
  }

  /** List workflow instances */
  listInstances(query: { bucket?: string | number; businessKey?: string | number; status?: string | number; definitionKey?: string | number; from?: string | number; to?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instances + toQuery(query)`, options);
  }

  /** Get an instance */
  getInstance(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instances/{id}`, options);
  }

  /** Get the form and data visible to the caller */
  getInstanceForm(query: { taskId?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instances/{id}/form + toQuery(query)`, options);
  }

  /** List instance tasks */
  listInstanceTasks(query: { status?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instances/{id}/tasks + toQuery(query)`, options);
  }

  /** Get the instance timeline */
  getInstanceTimeline(query: { type?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instances/{id}/timeline + toQuery(query)`, options);
  }

  /** List CC recipients */
  listInstanceCc(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instances/{id}/cc`, options);
  }

  /** Mark CC entries as read */
  markInstanceCcRead(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/cc/read`, body, options);
  }

  /** Suspend a running instance */
  suspendInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/suspend`, body, options);
  }

  /** Resume a suspended instance */
  resumeInstance(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/resume`, options);
  }

  /** Migrate a running instance to another published definition version */
  migrateInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/migrate`, body, options);
  }

  /** Deliver a message to a waiting instance (message correlation) */
  deliverInstanceMessage(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/messages`, body, options);
  }

  /** Terminate up to 100 running instances */
  batchTerminateInstances(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/batch-terminate`, body, options);
  }

  /** List the caller's instance drafts */
  listInstanceDrafts(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/instance-drafts`, options);
  }

  /** Save (upsert) the caller's draft for a definition */
  saveInstanceDraft(definitionKey: string, body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/instance-drafts/${encodeURIComponent(definitionKey)}`, body, options);
  }

  /** Delete the caller's draft for a definition */
  deleteInstanceDraft(definitionKey: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/instance-drafts/${encodeURIComponent(definitionKey)}`, options);
  }

  /** Per-node task metrics (pending/overdue/acted, avg & max dwell seconds) */
  getNodeMetrics(query: { definitionKey?: string | number; from?: string | number; to?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/metrics/nodes + toQuery(query)`, options);
  }

  /** Archive terminal instances older than the retention window */
  archiveInstances(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/instances/archive`, body, options);
  }

  /** List schedule/webhook triggers */
  listTriggers(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/triggers`, options);
  }

  /** Create a trigger */
  createTrigger(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/admin/triggers`, body, options);
  }

  /** Update a trigger */
  updateTrigger(id: string, body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/triggers/${encodeURIComponent(id)}`, body, options);
  }

  /** Delete a trigger */
  deleteTrigger(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/admin/triggers/${encodeURIComponent(id)}`, options);
  }

  /** Fire a webhook trigger (public entry, HMAC verified) */
  fireWebhookTrigger(code: string, body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/triggers/webhook/${encodeURIComponent(code)}`, body, options);
  }

  /** Administratively terminate a running instance */
  terminateInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/terminate`, body, options);
  }

  /** Add a comment */
  addInstanceComment(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/comments`, body, options);
  }

  /** Approve a task */
  approveTask(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/approve`, body, options);
  }

  /** Reject a task */
  rejectTask(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/reject`, body, options);
  }

  /** Transfer a task */
  transferTask(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/transfer`, body, options);
  }

  /** Add signatories to a task */
  addSignatory(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/add-signatory`, body, options);
  }

  /** Remove a signatory from a task */
  removeSignatory(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/remove-signatory`, body, options);
  }

  /** Withdraw an instance */
  withdrawInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/withdraw`, body, options);
  }

  /** Cancel an instance */
  cancelInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/cancel`, body, options);
  }

  /** Withdraw an approval */
  withdrawApproval(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/withdraw-approval`, body, options);
  }

  /** Urge pending assignees */
  urgeInstance(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/instances/{id}/actions/urge`, body, options);
  }

  /** Pending tasks and unread CC notifications */
  listNotifications(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/notifications`, options);
  }

  /** List tasks */
  listTasks(query: { bucket?: string | number; status?: string | number; definitionKey?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/tasks + toQuery(query)`, options);
  }

  /** Deliver a message by business key (global message correlation) */
  deliverMessageByKey(message: string, body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/messages/${encodeURIComponent(message)}`, body, options);
  }

  /** List my delegation rules */
  listMyDelegations(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/me/delegations`, options);
  }

  /** Create a delegation rule */
  createMyDelegation(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/me/delegations`, body, options);
  }

  /** Delete one of my delegation rules */
  deleteMyDelegation(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", `/v1/me/delegations/${encodeURIComponent(id)}`, options);
  }

  /** List business calendar day overrides for a year */
  listCalendarDays(query: { year?: string | number }, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/admin/calendar + toQuery(query)`, options);
  }

  /** Upsert business calendar day overrides */
  upsertCalendarDays(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PUT", `/v1/admin/calendar`, body, options);
  }

  /** Claim a claim-pool task */
  claimTask(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/tasks/{id}/claim`, options);
  }

  /** Release a claimed claim-pool task */
  unclaimTask(options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/tasks/{id}/unclaim`, options);
  }

  /** Get a task */
  getTask(id: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/tasks/${encodeURIComponent(id)}`, options);
  }

  /** Get workbench counters */
  getWorkbenchSummary(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/v1/workbench/summary`, options);
  }

  /** Validate an expression */
  validateExpression(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/expressions/validate`, body, options);
  }

  /** Evaluate an expression */
  evaluateExpression(body: unknown, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", `/v1/expressions/evaluate`, body, options);
  }

  /** Liveness probe */
  getHealth(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/healthz`, options);
  }

  /** Readiness probe */
  getReadiness(options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", `/readyz`, options);
  }
}

export interface Problem {
  "type": string;
  "title": string;
  "status": number;
  "detail"?: string;
  "instance"?: string;
  "code": string;
  "requestId"?: string;
  "errors"?: ValidationIssue[];
  [key: string]: unknown;
}

export interface ValidationIssue {
  "path": string;
  "code": string;
  "message": string;
  "severity"?: "error" | "warning";
  "nodeId"?: string;
  "field"?: string;
  "expressionId"?: string;
}

export type VersionStatus = "draft" | "validating" | "published" | "deprecated" | "archived";

export interface IdentityRef {
  "id": string;
  "name": string;
  "avatarUrl"?: unknown | null;
}

export interface Identity {
  "subject": string;
  "tenantId": string;
  "name": string;
  "email"?: unknown | null;
  "phone"?: unknown | null;
  "avatarUrl"?: unknown | null;
  "roles": RoleSummary[];
  "orgUnits": OrgUnitRef[];
  "provider": string;
  "attributes"?: {
    [key: string]: unknown;
  };
}

export interface PermissionSet {
  "subject": string;
  "tenantId": string;
  "permissions": string[];
  "dataScopes": DataScope[];
  "roles"?: RoleSummary[];
}

export interface DataScope {
  "resource": string;
  "scope": "self" | "department" | "departmentAndChildren" | "all";
}

export interface DefinitionSummary {
  "key": string;
  "name": string;
  "description"?: unknown | null;
  "category"?: unknown | null;
  "icon"?: unknown | null;
  "latestVersion": unknown | null;
  "latestPublishedVersion": unknown | null;
  "updatedAt": string;
}

export interface DefinitionVersionRef {
  "key": string;
  "version": string;
  "status": VersionStatus;
  "revision": number;
  "createdAt": string;
  "publishedAt"?: unknown | null;
}

export type DefinitionVersion = DefinitionVersionRef & {
  "definition": WorkflowDefinition;
  "changelog"?: unknown | null;
  "validation": ValidationResult;
  "updatedAt": string;
  "createdBy"?: IdentityRef;
};

export interface DefinitionPage {
  "items": DefinitionSummary[];
  "nextCursor": unknown | null;
}

export interface DefinitionVersionPage {
  "items": DefinitionVersionRef[];
  "nextCursor": unknown | null;
}

export interface CreateDefinitionRequest {
  "definition": WorkflowDefinition;
  "changelog"?: string;
}

export interface CreateDefinitionVersionRequest {
  "definition": WorkflowDefinition;
  "changelog"?: string;
}

export interface UpdateDefinitionDraftRequest {
  "definition": WorkflowDefinition;
  "changelog"?: string;
}

export interface FormSummary {
  "key": string;
  "name": string;
  "description"?: unknown | null;
  "latestVersion": unknown | null;
  "latestPublishedVersion": unknown | null;
  "updatedAt": string;
}

export interface FormVersionRef {
  "key": string;
  "version": string;
  "status": VersionStatus;
  "revision": number;
  "createdAt": string;
  "publishedAt"?: unknown | null;
}

export type FormVersion = FormVersionRef & {
  "form": WorkflowForm;
  "changelog"?: unknown | null;
  "validation": ValidationResult;
  "updatedAt": string;
  "createdBy"?: IdentityRef;
};

export interface FormPage {
  "items": FormSummary[];
  "nextCursor": unknown | null;
}

export interface FormVersionPage {
  "items": FormVersionRef[];
  "nextCursor": unknown | null;
}

export interface CreateFormRequest {
  "form": WorkflowForm;
  "changelog"?: string;
}

export interface CreateFormVersionRequest {
  "form": WorkflowForm;
  "changelog"?: string;
}

export interface UpdateFormDraftRequest {
  "form": WorkflowForm;
  "changelog"?: string;
}

export interface PublishRequest {
  "changelog"?: string;
}

export interface ValidationResult {
  "valid": boolean;
  "errors": ValidationIssue[];
  "warnings": ValidationIssue[];
  "checkedAt": string;
  "contentHash"?: string;
}

export interface Dictionary {
  "code": string;
  "name": string;
  "description"?: unknown | null;
  "kind": "local" | "http";
  "providerCode"?: unknown | null;
  "itemCount": number;
  "updatedAt": string;
}

export interface DictionaryItem {
  "key": string;
  "label": string;
  "value": unknown;
  "parentKey"?: unknown | null;
  "sort"?: number;
  "enabled": boolean;
  "extra"?: {
    [key: string]: unknown;
  };
}

export interface DictionaryPage {
  "items": Dictionary[];
  "nextCursor": unknown | null;
}

export interface DictionaryItemPage {
  "items": DictionaryItem[];
  "nextCursor": unknown | null;
}

export interface CreateDictionaryRequest {
  "code": string;
  "name": string;
  "description"?: string;
  "kind": "local" | "http";
  "providerCode"?: string;
  "items"?: CreateDictionaryItemRequest[];
}

export interface UpdateDictionaryRequest {
  "name"?: string;
  "description"?: string;
  "providerCode"?: unknown | null;
}

export interface CreateDictionaryItemRequest {
  "key": string;
  "label": string;
  "value": unknown;
  "parentKey"?: string;
  "sort"?: number;
  "enabled"?: boolean;
  "extra"?: {
    [key: string]: unknown;
  };
}

export interface UpdateDictionaryItemRequest {
  "label"?: string;
  "value"?: unknown;
  "parentKey"?: unknown | null;
  "sort"?: number;
  "enabled"?: boolean;
  "extra"?: {
    [key: string]: unknown;
  };
}

export interface UserSummary {
  "id": string;
  "username"?: unknown | null;
  "name": string;
  "email"?: unknown | null;
  "phone"?: unknown | null;
  "avatarUrl"?: unknown | null;
  "status": "active" | "disabled";
  "roles"?: RoleSummary[];
  "orgUnits"?: OrgUnitRef[];
  "attributes"?: {
    [key: string]: unknown;
  };
}

export interface RoleSummary {
  "id": string;
  "code": string;
  "name": string;
  "type": "system" | "business";
}

export interface OrgUnitRef {
  "id": string;
  "name": string;
}

export type OrgUnit = OrgUnitRef & {
  "code"?: unknown | null;
  "parentId": unknown | null;
  "path"?: unknown | null;
};

export type OrgUnitNode = OrgUnit & {
  "children": OrgUnitNode[];
};

export interface Attachment {
  "id": string;
  "name": string;
  "mimeType": string;
  "size": number;
  "createdAt": string;
}

export interface AttachmentItem {
  "id": string;
  "instanceId": string;
  "fieldId"?: unknown | null;
  "name": string;
  "mimeType": string;
  "size": number;
  "createdAt": string;
  "uploader"?: {
    "id": string;
    "name"?: unknown | null;
  };
}

export interface AttachmentPage {
  "items": AttachmentItem[];
  "nextCursor": unknown | null;
}

export interface UserPage {
  "items": UserSummary[];
  "nextCursor": unknown | null;
}

export interface RolePage {
  "items": RoleSummary[];
  "nextCursor": unknown | null;
}

export interface OrgUnitPage {
  "items": OrgUnit[];
  "nextCursor": unknown | null;
}

export interface AdminUser {
  "id": string;
  "username"?: unknown | null;
  "name": string;
  "email"?: unknown | null;
  "mobile"?: unknown | null;
  "status": "active" | "disabled";
  "roles"?: {
    "code": string;
    "name": string;
    "kind"?: string;
  }[];
  "orgUnits"?: {
    "id": string;
    "name": string;
    "isPrimary"?: boolean;
  }[];
  "createdAt"?: string;
  "updatedAt"?: string;
}

export interface AdminRole {
  "id": string;
  "code": string;
  "name": string;
  "kind": "system" | "business";
  "isBuiltin": boolean;
  "description"?: unknown | null;
  "createdAt"?: string;
  "updatedAt"?: string;
}

export interface UserInput {
  "name": string;
  "username"?: string;
  "email"?: string;
  "mobile"?: string;
  "status"?: "active" | "disabled";
  "orgUnitIds"?: string[];
  "roleCodes"?: string[];
}

export interface UserUpdateInput {
  "name"?: string;
  "username"?: string;
  "email"?: string;
  "mobile"?: string;
  "status"?: "active" | "disabled";
  "orgUnitIds"?: string[];
  "roleCodes"?: string[];
}

export interface RoleInput {
  "code": string;
  "name": string;
  "description"?: string;
}

export interface RoleUpdateInput {
  "name"?: string;
  "description"?: string;
}

export type ProviderKind = "user" | "role" | "orgUnit" | "dict";

export interface NotificationChannelInput {
  "type"?: "webhook" | "feishu" | "wecom" | "dingtalk" | "email";
  "name": string;
  "endpoint": string;
  "headers"?: {
    [key: string]: string;
  };
  "events"?: string[];
  "enabled"?: boolean;
  "to"?: unknown | null;
  "subject"?: unknown | null;
  "template"?: unknown | null;
  "secret"?: unknown | null;
}

export type NotificationChannel = NotificationChannelInput & {
  "id": string;
  "type": "webhook" | "feishu" | "wecom" | "dingtalk" | "email";
  "enabled": boolean;
  "lastCheckedAt"?: unknown | null;
  "lastError"?: unknown | null;
  "createdAt": string;
  "updatedAt": string;
};

export interface ProviderConfig {
  "kind": ProviderKind;
  "mode": "local" | "http" | "hybrid";
  "http"?: HttpProviderConfig;
  "cache": ProviderCache;
  "timeoutMs": number;
  "failOpen": boolean;
  "updatedAt": string;
}

export interface HttpProviderConfig {
  "url": string;
  "method": "GET" | "POST";
  "headers"?: {
    [key: string]: string;
  };
  "auth"?: ProviderAuth;
  "query"?: {
    [key: string]: string;
  };
  "endpoints"?: {
    "users"?: string;
    "user"?: string;
    "roles"?: string;
    "orgUnits"?: string;
    "orgUnitTree"?: string;
    "dictionaryItems"?: string;
  };
  "mapping": ProviderMapping;
  "retry"?: ProviderRetry;
  "circuitBreaker"?: ProviderCircuitBreaker;
}

export interface ProviderAuth {
  "type": "none" | "bearer" | "basic" | "apiKey";
  "secretRef"?: unknown | null;
  "headerName"?: unknown | null;
  "username"?: unknown | null;
}

export interface ProviderMapping {
  "id": string;
  "name": string;
  "email"?: string;
  "roles"?: string;
  "orgUnits"?: string;
  "attributes"?: string;
  "itemsPath"?: string;
}

export interface ProviderCache {
  "ttlSeconds": number;
}

export interface ProviderRetry {
  "maxAttempts": number;
  "backoffMs": number;
}

export interface ProviderCircuitBreaker {
  "failureThreshold": number;
  "resetMs": number;
}

export interface ProviderList {
  "items": ProviderConfig[];
}

export interface ProviderTestRequest {
  "query"?: {
    [key: string]: string;
  };
  "sampleId"?: string;
}

export interface ProviderTestResult {
  "ok": boolean;
  "latencyMs": number;
  "checkedAt": string;
  "issues": string[];
  "sample"?: {
    [key: string]: unknown;
  };
}

export type InstanceStatus = "running" | "suspended" | "completed" | "rejected" | "withdrawn" | "cancelled" | "failed";

export type TaskStatus = "pending" | "approved" | "rejected" | "transferred" | "cancelled" | "skipped";

export type ActionKind = "approve" | "reject" | "transfer" | "add-signatory" | "remove-signatory" | "withdraw" | "withdraw-approval" | "cancel" | "urge" | "comment" | "cc-read" | "suspend" | "resume" | "migrate";

export interface MessageRouteRequest {
  "businessKey": string;
  "data"?: Record<string, unknown>;
}

export interface DelegationRuleInput {
  "agentId": string;
  "definitionKey"?: unknown | null;
  "startAt": string;
  "endAt": string;
}

export type DelegationRule = DelegationRuleInput & {
  "id": string;
  "principalId"?: string;
  "enabled": boolean;
  "createdAt": string;
  "updatedAt": string;
};

export interface CalendarPage {
  "year": number;
  "days": {
    "day": string;
    "kind": "workday" | "holiday";
  }[];
}

export interface CalendarUpsert {
  "days": {
    "day": string;
    "kind"?: "workday" | "holiday" | null | null;
  }[];
}

export interface MessageDeliveryRequest {
  "message": string;
  "data"?: Record<string, unknown>;
}

export interface MessageDeliveryResult {
  "id": string;
  "status": InstanceStatus;
  "currentNodeId": unknown | null;
}

export interface StartInstanceRequest {
  "definitionKey": string;
  "definitionVersion"?: string;
  "businessKey"?: string;
  "title"?: string;
  "formData": {
    [key: string]: unknown;
  };
  "variables"?: {
    [key: string]: unknown;
  };
  "ccUserIds"?: string[];
}

export interface InstanceSummary {
  "id": string;
  "businessKey"?: unknown | null;
  "title": string;
  "definitionKey": string;
  "definitionVersion": string;
  "formKey": string;
  "formVersion": string;
  "status": InstanceStatus;
  "applicant": IdentityRef;
  "currentNodeId"?: unknown | null;
  "currentNodeName"?: unknown | null;
  "startedAt": string;
  "updatedAt": string;
  "completedAt"?: unknown | null;
}

export type InstanceDetail = InstanceSummary & {
  "tasks": TaskSummary[];
  "allowedActions": ActionKind[];
};

export interface InstancePage {
  "items": InstanceSummary[];
  "nextCursor": unknown | null;
}

export interface ClaimResult {
  "id": string;
  "assignee"?: (IdentityRef) | (null);
  "claimedAt": unknown | null;
}

export interface TaskSummary {
  "id": string;
  "instanceId": string;
  "nodeId": string;
  "nodeName": string;
  "status": TaskStatus;
  "mode": "any" | "all" | "sequence";
  "total": number;
  "completed": number;
  "assignee"?: (IdentityRef) | (null);
  "candidateGroup"?: unknown | null;
  "createdAt": string;
  "claimedAt"?: unknown | null;
  "dueAt"?: unknown | null;
  "actedAt"?: unknown | null;
  "actedBy"?: IdentityRef;
  "opinion"?: unknown | null;
  "allowedActions": ActionKind[];
}

export type TaskDetail = TaskSummary & {
  "instance": InstanceSummary;
  "formKey"?: string;
  "formVersion"?: string;
};

export interface TaskPage {
  "items": TaskSummary[];
  "nextCursor": unknown | null;
}

export type TimelineEntryType = "started" | "task-created" | "approved" | "rejected" | "transferred" | "add-signatory" | "remove-signatory" | "cc" | "comment" | "timeout" | "urge" | "withdrawn" | "withdraw-approval" | "cancelled" | "completed" | "integration" | "modified";

export interface AttachmentRef {
  "id": string;
  "name": string;
  "size": number;
  "mimeType": string;
  "url"?: unknown | null;
  "uploadedAt"?: unknown | null;
}

export interface TimelineEntry {
  "id": string;
  "instanceId": string;
  "at": string;
  "type": TimelineEntryType;
  "actor"?: IdentityRef;
  "nodeId"?: unknown | null;
  "taskId"?: unknown | null;
  "summary": string;
  "detail"?: {
    [key: string]: unknown;
  };
  "attachments"?: AttachmentRef[];
}

export interface TimelinePage {
  "items": TimelineEntry[];
  "nextCursor": unknown | null;
}

export interface InstanceDraft {
  "id": string;
  "definitionKey": string;
  "title"?: unknown | null;
  "data": Record<string, unknown>;
  "updatedAt": string;
}

export interface InstanceDraftPage {
  "items": InstanceDraft[];
  "nextCursor": unknown | null;
}

export interface TriggerInput {
  "kind": "schedule" | "webhook";
  "name": string;
  "code"?: unknown | null;
  "definitionKey": string;
  "formData"?: Record<string, unknown>;
  "initiatorUserId": string;
  "intervalSeconds"?: number;
  "secret"?: unknown | null;
  "enabled"?: boolean;
}

export type Trigger = TriggerInput & {
  "id": string;
  "hasSecret": boolean;
  "lastFiredAt": unknown | null;
  "lastError": unknown | null;
  "createdAt": string;
  "updatedAt": string;
};

export interface TriggerPage {
  "items": Trigger[];
  "nextCursor": unknown | null;
}

export interface BatchTerminateResult {
  "terminated": number;
  "failed": number;
  "results": {
    "id": string;
    "ok": boolean;
    "status"?: InstanceStatus;
    "error"?: unknown | null;
  }[];
}

export interface CcEntry {
  "id": string;
  "user": IdentityRef;
  "addedAt": string;
  "readAt"?: unknown | null;
}

export interface CcPage {
  "items": CcEntry[];
  "nextCursor": unknown | null;
}

export interface FieldPermission {
  "visible": boolean;
  "readonly": boolean;
  "required": boolean;
}

export interface InstanceForm {
  "definitionKey": string;
  "definitionVersion": string;
  "formKey": string;
  "formVersion": string;
  "form": WorkflowForm;
  "data": {
    [key: string]: unknown;
  };
  "fields": {
    [key: string]: FieldPermission;
  };
  "taskId"?: unknown | null;
  "allowedActions": ActionKind[];
}

export interface ApproveRequest {
  "taskId": string;
  "opinion"?: string;
  "formData"?: {
    [key: string]: unknown;
  };
  "attachmentIds"?: string[];
}

export interface RejectRequest {
  "taskId": string;
  "opinion": string;
  "targetNodeId"?: string;
  "attachmentIds"?: string[];
}

export interface TransferRequest {
  "taskId": string;
  "toUserId": string;
  "opinion"?: string;
}

export interface AddSignatoryRequest {
  "taskId": string;
  "userIds": string[];
  "opinion"?: string;
}

export interface RemoveSignatoryRequest {
  "taskId": string;
  "userId": string;
  "opinion"?: string;
}

export interface WithdrawRequest {
  "reason": string;
}

export interface CancelRequest {
  "reason": string;
}

export interface WithdrawApprovalRequest {
  "taskId": string;
  "opinion"?: string;
}

export interface UrgeRequest {
  "message"?: string;
}

export interface CommentRequest {
  "content": string;
  "taskId"?: string;
  "attachmentIds"?: string[];
}

export interface CcReadRequest {
  "ccIds": string[];
}

export interface ActionReceipt {
  "instanceId": string;
  "instanceStatus": InstanceStatus;
  "taskId"?: unknown | null;
  "entry": TimelineEntry;
  "nextTasks": TaskSummary[];
  "completedAt"?: unknown | null;
}

export interface WorkbenchSummary {
  "todo": number;
  "initiated": number;
  "ccUnread": number;
  "done": number;
  "drafts": number;
  "generatedAt": string;
}

export interface ExpressionValidateRequest {
  "source": string;
  "dialect"?: string;
  "resultType": "boolean" | "int" | "float" | "string" | "array" | "map" | "any";
  "context"?: ExpressionContext;
  "functions"?: ExpressionFunctions;
}

export interface ExpressionEvaluateRequest {
  "source": string;
  "dialect"?: string;
  "resultType"?: "boolean" | "int" | "float" | "string" | "array" | "map" | "any";
  "context": ExpressionContext;
  "functions"?: ExpressionFunctions;
}

export interface ExpressionError {
  "code": "EXPR_SYNTAX" | "EXPR_UNKNOWN_NAME" | "EXPR_TYPE_ERROR" | "EXPR_UNDEFINED_VALUE" | "EXPR_NON_FINITE" | "EXPR_BUDGET_EXCEEDED" | "EXPR_TIMEOUT" | "EXPR_PROTOCOL_ERROR";
  "message": string;
  "field"?: string;
}

export interface ExpressionValidateResult {
  "valid": boolean;
  "inferredType"?: "boolean" | "int" | "float" | "string" | "array" | "map" | "any" | "unknown";
  "normalizedSource"?: unknown | null;
  "errors": ExpressionError[];
  "warnings": ExpressionError[];
  "elapsedMicros"?: number;
}

export interface ExpressionEvaluateResult {
  "value"?: unknown;
  "type": "boolean" | "int" | "float" | "string" | "array" | "map" | "null" | "undefined";
  "errors": ExpressionError[];
  "elapsedMicros"?: number;
}

export interface AuditEvent {
  "id": string;
  "at": string;
  "actor"?: IdentityRef;
  "action": string;
  "resourceType": string;
  "resourceId": string;
  "outcome": "success" | "failure";
  "ip"?: unknown | null;
  "userAgent"?: unknown | null;
  "detail"?: {
    [key: string]: unknown;
  };
}

export interface AuditEventPage {
  "items": AuditEvent[];
  "nextCursor": unknown | null;
}

export interface HealthStatus {
  "status": "ok" | "degraded";
  "version": string;
  "uptimeSeconds"?: number;
}

export interface ReadinessStatus {
  "status": "ready" | "not-ready";
  "checks": ReadinessCheck[];
}

export interface ReadinessCheck {
  "name": string;
  "status": "ok" | "failed";
  "latencyMs"?: number;
  "message"?: unknown | null;
}

export type WorkflowDefinition = unknown;

export type WorkflowForm = unknown;

export type ExpressionContext = unknown;

export type ExpressionFunctions = unknown;

