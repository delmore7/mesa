import { ApiError, problemMessage } from "./errors.ts";
import type {
  ActionReceipt,
  Bucket,
  DefinitionPage,
  DefinitionSummary,
  DefinitionVersion,
  DictionaryItemPage,
  DirectoryUserPage,
  FormVersion,
  Identity,
  InstanceDetail,
  InstanceFormResponse,
  InstancePage,
  InstanceStatus,
  Problem,
  StartInstanceInput,
  TaskStatus,
  TimelineEntry,
  TimelinePage,
  WorkbenchSummary,
  NotificationPage,
  ProviderConfig,
  NotificationChannel,
  OrgUnitNode,
  ProviderTestResult,
  RuntimeStats,
  OutboxDrainResult,
  TimerDrainResult,
  AuditEventPage,
  AdminMetrics,
  AttachmentMeta,
  AttachmentPage,
  AdminUser,
  AdminRole,
  UserInput,
  UserUpdateInput,
  RoleInput,
  RoleUpdateInput,
  TaskPage,
  CcPage,
  InstanceDraft,
  InstanceDraftPage,
  AdminTrigger,
  AdminTriggerPage,
  NodeMetricRow,
  DelegationRule,
} from "./types.ts";

export const TOKEN_KEY = "workflow.token";
let apiBase = (import.meta.env.VITE_API_BASE ?? "http://localhost:8090").replace(/\/$/, "");
try {
  const saved = localStorage.getItem("workflow.apiBase");
  if (saved) apiBase = saved.replace(/\/$/, "");
} catch {
  // Ignore storage restrictions; fall back to the build-time base.
}

export function getApiBase(): string {
  return apiBase;
}

export function setApiBase(value: string): void {
  if (!value.trim()) return;
  apiBase = value.trim().replace(/\/$/, "");
  try {
    localStorage.setItem("workflow.apiBase", apiBase);
  } catch {
    // Storage may be disabled in embeds; the in-memory value still applies.
  }
}
export const USE_MOCK = import.meta.env.VITE_USE_MOCK === "true";

let unauthorizedHandler: (() => void) | null = null;

export function onAuthExpired(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function readToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage can be disabled in hardened embeds; the caller keeps the token in memory.
  }
}

function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

function idempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `wf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  idempotency?: boolean;
  signal?: AbortSignal;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  try {
    if (USE_MOCK) {
      const { mockRequest } = await import("./mock.ts");
      return await mockRequest<T>(path, {
        method: options.method,
        body: options.body,
        headers: options.headers,
      });
    }

    const token = readToken();
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    if (options.idempotency) headers["Idempotency-Key"] = idempotencyKey();

    let response: Response;
    try {
      response = await fetch(`${apiBase}${path}`, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new ApiError(0, "NETWORK_ERROR", "无法连接 workflow-server，请检查网络或 API Base。");
    }

    if (response.status === 401) {
      notifyUnauthorized();
      throw new ApiError(401, "UNAUTHENTICATED", "登录已过期，请重新登录。");
    }

    if (!response.ok) {
      let problem: Problem | undefined;
      try {
        problem = (await response.json()) as Problem;
      } catch {
        problem = undefined;
      }
      throw new ApiError(
        response.status,
        problem?.code ?? `HTTP_${response.status}`,
        problemMessage(problem, `请求失败（HTTP ${response.status}）`),
        problem,
      );
    }

    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) notifyUnauthorized();
    throw error;
  }
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

export const api = {
  getMe(signal?: AbortSignal): Promise<Identity> {
    return request<Identity>("/v1/me", { signal });
  },

  devLogin(username: string, password: string): Promise<{ token: string; user: { id: string; name: string } }> {
    return request<{ token: string; user: { id: string; name: string } }>("/v1/dev/login", {
      method: "POST",
      body: { username, password },
    });
  },

  getSummary(signal?: AbortSignal): Promise<WorkbenchSummary> {
    return request<WorkbenchSummary>("/v1/workbench/summary", { signal });
  },

  listNotifications(signal?: AbortSignal): Promise<NotificationPage> {
    return request<NotificationPage>("/v1/notifications", { signal });
  },

  markCcRead(instanceId: string, ccIds: string[], signal?: AbortSignal): Promise<void> {
    return request<void>(`/v1/instances/${encodeURIComponent(instanceId)}/cc/read`, {
      method: "POST",
      body: { ccIds },
      idempotency: true,
      signal,
    });
  },

  listInstances(
    bucket: Bucket,
    params: { search?: string; businessKey?: string; limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<InstancePage> {
    return request<InstancePage>(
      `/v1/instances${query({
        bucket,
        q: params.search,
        businessKey: params.businessKey,
        limit: params.limit,
        cursor: params.cursor,
      })}`,
      { signal },
    );
  },

  deliverMessageByKey(
    message: string,
    body: { businessKey: string; data?: Record<string, unknown> },
  ): Promise<{ id: string; businessKey?: string; status: string; currentNodeId: string | null }> {
    return request(`/v1/messages/${encodeURIComponent(message)}`, {
      method: "POST",
      body,
      idempotency: true,
    });
  },

  listMyDelegations(): Promise<DelegationRule[]> {
    return request<DelegationRule[]>("/v1/me/delegations", {});
  },

  createMyDelegation(input: {
    agentId: string;
    definitionKey?: string | null;
    startAt: string;
    endAt: string;
  }): Promise<DelegationRule> {
    return request<DelegationRule>("/v1/me/delegations", { method: "POST", body: input });
  },

  deleteMyDelegation(id: string): Promise<void> {
    return request<void>(`/v1/me/delegations/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  getInstance(id: string, signal?: AbortSignal): Promise<InstanceDetail> {
    return request<InstanceDetail>(`/v1/instances/${encodeURIComponent(id)}`, { signal });
  },

  getInstanceForm(
    id: string,
    taskId?: string,
    signal?: AbortSignal,
  ): Promise<InstanceFormResponse> {
    return request<InstanceFormResponse>(
      `/v1/instances/${encodeURIComponent(id)}/form${query({ taskId })}`,
      { signal },
    );
  },

  getTimeline(id: string, signal?: AbortSignal): Promise<TimelinePage> {
    return request<TimelinePage>(`/v1/instances/${encodeURIComponent(id)}/timeline?limit=100`, {
      signal,
    });
  },

  listProviders(signal?: AbortSignal): Promise<ProviderConfig[]> {
    return request<ProviderConfig[]>("/v1/admin/providers", { signal });
  },

  updateProvider(
    kind: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ProviderConfig> {
    return request<ProviderConfig>(`/v1/admin/providers/${encodeURIComponent(kind)}`, {
      method: "PUT",
      body,
      signal,
    });
  },

  testProvider(kind: string, signal?: AbortSignal): Promise<ProviderTestResult> {
    return request<ProviderTestResult>(
      `/v1/admin/providers/${encodeURIComponent(kind)}/test`,
      { method: "POST", body: {}, signal },
    );
  },

  listNotificationChannels(signal?: AbortSignal): Promise<NotificationChannel[]> {
    return request<NotificationChannel[]>("/v1/admin/notification-channels", { signal });
  },

  createNotificationChannel(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<NotificationChannel> {
    return request<NotificationChannel>("/v1/admin/notification-channels", {
      method: "POST",
      body,
      signal,
    });
  },

  deleteNotificationChannel(id: string, signal?: AbortSignal): Promise<void> {
    return request<void>(`/v1/admin/notification-channels/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
    });
  },

  testNotificationChannel(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; latencyMs: number; status: number; issues: string[] }> {
    return request(`/v1/admin/notification-channels/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: {},
      signal,
    });
  },

  async uploadAttachment(
    file: File,
    instanceId: string,
    fieldId: string,
  ): Promise<AttachmentMeta> {
    const token = localStorage.getItem(TOKEN_KEY) ?? "";
    const search = new URLSearchParams({
      name: file.name,
      mime: file.type || "application/octet-stream",
      instanceId,
      fieldId,
    });
    const response = await fetch(`${getApiBase()}/v1/attachments?${search.toString()}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
      },
      body: file,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      throw new ApiError(
        response.status,
        problemMessage(body, `Upload failed (${response.status})`),
        body,
      );
    }
    return body as AttachmentMeta;
  },

  async downloadAttachment(id: string): Promise<Blob> {
    const token = localStorage.getItem(TOKEN_KEY) ?? "";
    const response = await fetch(
      `${getApiBase()}/v1/attachments/${encodeURIComponent(id)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!response.ok) {
      throw new ApiError(
        response.status,
        "ATTACHMENT_DOWNLOAD_FAILED",
        `Download failed (${response.status})`,
      );
    }
    return response.blob();
  },

  getAttachmentMeta(id: string, signal?: AbortSignal): Promise<AttachmentMeta> {
    return request<AttachmentMeta>(`/v1/attachments/${encodeURIComponent(id)}/meta`, {
      signal,
    });
  },

  listAttachments(
    instanceId: string,
    params: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<AttachmentPage> {
    return request<AttachmentPage>(
      `/v1/attachments${query({
        instanceId,
        limit: params.limit,
        cursor: params.cursor,
      })}`,
      { signal },
    );
  },

  deleteAttachment(id: string): Promise<void> {
    return request<void>(`/v1/attachments/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  getAdminMetrics(signal?: AbortSignal): Promise<AdminMetrics> {
    return request<AdminMetrics>("/v1/admin/metrics", { signal });
  },

  listAuditEvents(
    params: {
      limit?: number;
      action?: string;
      resourceType?: string;
      actorId?: string;
      from?: string;
      to?: string;
      cursor?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<AuditEventPage> {
    const search = new URLSearchParams();
    search.set("limit", String(params.limit ?? 50));
    if (params.action) search.set("action", params.action);
    if (params.resourceType) search.set("resourceType", params.resourceType);
    if (params.actorId) search.set("actorId", params.actorId);
    if (params.from) search.set("from", params.from);
    if (params.to) search.set("to", params.to);
    if (params.cursor) search.set("cursor", params.cursor);
    return request<AuditEventPage>(`/v1/admin/audit-events?${search.toString()}`, { signal });
  },

  archiveAuditEvents(
    beforeDays: number,
    signal?: AbortSignal,
  ): Promise<{ archived: number; archivedBefore: string }> {
    return request<{ archived: number; archivedBefore: string }>(
      "/v1/admin/audit-events/archive",
      { method: "POST", body: { beforeDays }, signal },
    );
  },

  getOutboxStats(signal?: AbortSignal): Promise<RuntimeStats> {
    return request<RuntimeStats>("/v1/admin/outbox", { signal });
  },

  drainOutbox(signal?: AbortSignal): Promise<OutboxDrainResult> {
    return request<OutboxDrainResult>("/v1/admin/outbox/drain", { method: "POST", body: {}, signal });
  },

  getTimerStats(signal?: AbortSignal): Promise<RuntimeStats> {
    return request<RuntimeStats>("/v1/admin/timers", { signal });
  },

  drainTimers(signal?: AbortSignal): Promise<TimerDrainResult> {
    return request<TimerDrainResult>("/v1/admin/timers/drain", { method: "POST", body: {}, signal });
  },

  listAdminUsers(signal?: AbortSignal): Promise<AdminUser[]> {
    return request<AdminUser[]>("/v1/admin/directory/users", { signal });
  },

  createAdminUser(body: UserInput, signal?: AbortSignal): Promise<{ id: string }> {
    return request<{ id: string }>("/v1/admin/directory/users", {
      method: "POST",
      body,
      idempotency: true,
      signal,
    });
  },

  updateAdminUser(id: string, body: UserUpdateInput, signal?: AbortSignal): Promise<{ id: string }> {
    return request<{ id: string }>(`/v1/admin/directory/users/${encodeURIComponent(id)}`, {
      method: "PUT",
      body,
      signal,
    });
  },

  deleteAdminUser(id: string, signal?: AbortSignal): Promise<void> {
    return request<void>(`/v1/admin/directory/users/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
    });
  },

  assignUserRoles(id: string, roleCodes: string[], signal?: AbortSignal): Promise<{ userId: string; roleCodes: string[] }> {
    return request(`/v1/admin/directory/users/${encodeURIComponent(id)}/roles`, {
      method: "PUT",
      body: { roleCodes },
      signal,
    });
  },

  listAdminRoles(signal?: AbortSignal): Promise<AdminRole[]> {
    return request<AdminRole[]>("/v1/admin/directory/roles", { signal });
  },

  createAdminRole(body: RoleInput, signal?: AbortSignal): Promise<{ id: string; code: string }> {
    return request<{ id: string; code: string }>("/v1/admin/directory/roles", {
      method: "POST",
      body,
      idempotency: true,
      signal,
    });
  },

  updateAdminRole(id: string, body: RoleUpdateInput, signal?: AbortSignal): Promise<{ id: string }> {
    return request<{ id: string }>(`/v1/admin/directory/roles/${encodeURIComponent(id)}`, {
      method: "PUT",
      body,
      signal,
    });
  },

  deleteAdminRole(id: string, signal?: AbortSignal): Promise<void> {
    return request<void>(`/v1/admin/directory/roles/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
    });
  },

  getDefinitionVersion(
    key: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<DefinitionVersion> {
    return request<DefinitionVersion>(
      `/v1/definitions/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}`,
      { signal },
    );
  },

  listDefinitions(signal?: AbortSignal): Promise<DefinitionPage> {
    return request<DefinitionPage>("/v1/definitions?limit=100", { signal });
  },

  /**
   * Walks the definition cursor to the end. The category catalog groups the
   * whole library, so one page would silently drop categories once a tenant
   * has more processes than a page holds.
   */
  async listAllDefinitions(signal?: AbortSignal): Promise<DefinitionSummary[]> {
    const items: DefinitionSummary[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;

    // Bounded: a server that never clears nextCursor must not spin here.
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await request<DefinitionPage>(
        `/v1/definitions${query({ limit: 100, cursor })}`,
        { signal },
      );
      for (const item of page.items) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        items.push(item);
      }
      if (!page.nextCursor) return items;
      cursor = page.nextCursor;
    }
    return items;
  },

  getFormVersion(key: string, version: string, signal?: AbortSignal): Promise<FormVersion> {
    return request<FormVersion>(
      `/v1/forms/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}`,
      { signal },
    );
  },

  startInstance(body: StartInstanceInput): Promise<InstanceDetail> {
    return request<InstanceDetail>("/v1/instances", {
      method: "POST",
      body,
      idempotency: true,
    });
  },

  listDictionaryItems(code: string, signal?: AbortSignal): Promise<DictionaryItemPage> {
    return request<DictionaryItemPage>(
      `/v1/dictionaries/${encodeURIComponent(code)}/items?limit=100`,
      { signal },
    );
  },

  getUsersByIds(ids: string[], signal?: AbortSignal): Promise<DirectoryUserPage> {
    if (!ids.length) return Promise.resolve({ items: [], nextCursor: null });
    return request<DirectoryUserPage>(
      `/v1/directory/users${query({ ids: ids.join(","), limit: ids.length })}`,
      { signal },
    );
  },

  searchUsers(
    search?: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<DirectoryUserPage> {
    return request<DirectoryUserPage>(
      `/v1/directory/users${query({ q: search, limit })}`,
      { signal },
    );
  },

  getOrgUnitTree(signal?: AbortSignal): Promise<{ items: OrgUnitNode[] }> {
    return request<{ items: OrgUnitNode[] }>("/v1/directory/org-units/tree", { signal });
  },

  listUsersByOrgUnit(orgUnitId: string, signal?: AbortSignal): Promise<DirectoryUserPage> {
    return request<DirectoryUserPage>(
      `/v1/directory/users${query({ orgUnitId, limit: 100 })}`,
      { signal },
    );
  },

  listUsers(signal?: AbortSignal): Promise<DirectoryUserPage> {
    return request<DirectoryUserPage>("/v1/directory/users?limit=100", { signal });
  },

  approve(
    instanceId: string,
    body: { taskId: string; opinion?: string; formData?: Record<string, unknown> },
  ): Promise<ActionReceipt> {
    return request<ActionReceipt>(`/v1/instances/${encodeURIComponent(instanceId)}/actions/approve`, {
      method: "POST",
      body,
      idempotency: true,
    });
  },

  reject(
    instanceId: string,
    body: { taskId: string; opinion: string; targetNodeId?: string },
  ): Promise<ActionReceipt> {
    return request<ActionReceipt>(`/v1/instances/${encodeURIComponent(instanceId)}/actions/reject`, {
      method: "POST",
      body,
      idempotency: true,
    });
  },

  transfer(
    instanceId: string,
    body: { taskId: string; toUserId: string; opinion?: string },
  ): Promise<ActionReceipt> {
    return request<ActionReceipt>(`/v1/instances/${encodeURIComponent(instanceId)}/actions/transfer`, {
      method: "POST",
      body,
      idempotency: true,
    });
  },

  urge(instanceId: string, message?: string): Promise<void> {
    return request<void>(`/v1/instances/${encodeURIComponent(instanceId)}/actions/urge`, {
      method: "POST",
      body: message ? { message } : {},
      idempotency: true,
    });
  },

  comment(instanceId: string, content: string): Promise<TimelineEntry> {
    return request<TimelineEntry>(`/v1/instances/${encodeURIComponent(instanceId)}/comments`, {
      method: "POST",
      body: { content },
      idempotency: true,
    });
  },

  withdraw(instanceId: string, reason: string): Promise<ActionReceipt> {
    return request<ActionReceipt>(`/v1/instances/${encodeURIComponent(instanceId)}/actions/withdraw`, {
      method: "POST",
      body: { reason },
      idempotency: true,
    });
  },

  cancel(instanceId: string, reason: string): Promise<ActionReceipt> {
    return request<ActionReceipt>(`/v1/instances/${encodeURIComponent(instanceId)}/actions/cancel`, {
      method: "POST",
      body: { reason },
      idempotency: true,
    });
  },

  addSignatory(
    instanceId: string,
    body: { taskId: string; userIds: string[]; opinion?: string },
  ): Promise<ActionReceipt> {
    return request<ActionReceipt>(
      `/v1/instances/${encodeURIComponent(instanceId)}/actions/add-signatory`,
      { method: "POST", body, idempotency: true },
    );
  },

  removeSignatory(
    instanceId: string,
    body: { taskId: string; userId: string; opinion?: string },
  ): Promise<ActionReceipt> {
    return request<ActionReceipt>(
      `/v1/instances/${encodeURIComponent(instanceId)}/actions/remove-signatory`,
      { method: "POST", body, idempotency: true },
    );
  },

  withdrawApproval(
    instanceId: string,
    body: { taskId: string; opinion?: string },
  ): Promise<ActionReceipt> {
    return request<ActionReceipt>(
      `/v1/instances/${encodeURIComponent(instanceId)}/actions/withdraw-approval`,
      { method: "POST", body, idempotency: true },
    );
  },

  instanceTasks(instanceId: string): Promise<TaskPage> {
    return request<TaskPage>(`/v1/instances/${encodeURIComponent(instanceId)}/tasks?limit=100`, {
      signal: undefined,
    });
  },

  claimTask(taskId: string): Promise<{ id: string; assignee: { id: string; name: string } | null; claimedAt: string | null }> {
    return request(`/v1/tasks/${encodeURIComponent(taskId)}/claim`, { method: "POST", idempotency: true });
  },

  unclaimTask(taskId: string): Promise<{ id: string; assignee: { id: string; name: string } | null; claimedAt: string | null }> {
    return request(`/v1/tasks/${encodeURIComponent(taskId)}/unclaim`, { method: "POST", idempotency: true });
  },

  listTriggers(): Promise<AdminTriggerPage> {
    return request<AdminTriggerPage>("/v1/admin/triggers", {});
  },

  updateTrigger(
    id: string,
    body: Partial<Pick<AdminTrigger, "name" | "enabled" | "intervalSeconds" | "formData">>,
  ): Promise<AdminTrigger> {
    return request<AdminTrigger>(`/v1/admin/triggers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body,
    });
  },

  deleteTrigger(id: string): Promise<void> {
    return request<void>(`/v1/admin/triggers/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  getNodeMetrics(
    query: { definitionKey?: string; from?: string; to?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ items: NodeMetricRow[] }> {
    const params = new URLSearchParams();
    if (query.definitionKey) params.set("definitionKey", query.definitionKey);
    if (query.from) params.set("from", query.from);
    if (query.to) params.set("to", query.to);
    const qs = params.toString();
    return request<{ items: NodeMetricRow[] }>(`/v1/admin/metrics/nodes${qs ? `?${qs}` : ""}`, {
      signal,
    });
  },

  taskPage(bucket: "todo" | "done"): Promise<TaskPage> {
    return request<TaskPage>(`/v1/tasks?bucket=${bucket}&limit=100`, {});
  },

  ccRecipients(instanceId: string): Promise<CcPage> {
    return request<CcPage>(`/v1/instances/${encodeURIComponent(instanceId)}/cc?limit=100`, {});
  },

  listInstanceDrafts(): Promise<InstanceDraftPage> {
    return request<InstanceDraftPage>("/v1/instance-drafts", {});
  },

  saveInstanceDraft(
    definitionKey: string,
    body: { title?: string | null; data: Record<string, unknown> },
  ): Promise<InstanceDraft> {
    return request<InstanceDraft>(
      `/v1/instance-drafts/${encodeURIComponent(definitionKey)}`,
      { method: "PUT", body },
    );
  },

  deleteInstanceDraft(definitionKey: string): Promise<void> {
    return request<void>(`/v1/instance-drafts/${encodeURIComponent(definitionKey)}`, {
      method: "DELETE",
    });
  },

  suspendInstance(instanceId: string, reason?: string): Promise<{ id: string; status: string }> {
    return request<{ id: string; status: string }>(
      `/v1/instances/${encodeURIComponent(instanceId)}/suspend`,
      { method: "POST", body: { reason }, idempotency: true },
    );
  },

  resumeInstance(instanceId: string): Promise<{ id: string; status: string }> {
    return request<{ id: string; status: string }>(
      `/v1/instances/${encodeURIComponent(instanceId)}/resume`,
      { method: "POST", body: {}, idempotency: true },
    );
  },

  migrateInstance(
    instanceId: string,
    targetVersion: string,
  ): Promise<{ id: string; definitionVersion: string; status: string }> {
    return request<{ id: string; definitionVersion: string; status: string }>(
      `/v1/instances/${encodeURIComponent(instanceId)}/migrate`,
      { method: "POST", body: { targetVersion }, idempotency: true },
    );
  },
};

export type { TaskStatus, InstanceStatus };
