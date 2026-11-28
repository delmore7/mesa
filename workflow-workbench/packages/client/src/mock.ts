/**
 * Fixture-backed API for `VITE_USE_MOCK=true`.
 * Fixtures live in packages/client/fixtures and follow contracts/openapi.yaml.
 * Action endpoints mutate in-memory state only; a reload restores the fixtures.
 */

import type { WorkflowForm } from "@workflow/form-runtime";
import ccFixture from "../fixtures/instances.cc.json";
import definitionVersionsFixture from "../fixtures/definition-versions.json";
import definitionsFixture from "../fixtures/definitions.json";
import doneFixture from "../fixtures/instances.done.json";
import detailsFixture from "../fixtures/instance-details.json";
import formsFixture from "../fixtures/instance-forms.json";
import initiatedFixture from "../fixtures/instances.initiated.json";
import meFixture from "../fixtures/me.json";
import summaryFixture from "../fixtures/summary.json";
import timelinesFixture from "../fixtures/instance-timelines.json";
import todoFixture from "../fixtures/instances.todo.json";
import usersFixture from "../fixtures/users.json";
import { ApiError } from "./errors.ts";
import type {
  ActionReceipt,
  Bucket,
  DefinitionPage,
  DefinitionVersion,
  FormVersion,
  Identity,
  InstanceDetail,
  InstanceFormResponse,
  InstancePage,
  InstanceSummary,
  OrgUnitNode,
  OrgUnitRef,
  CcPage,
  TaskPage,
  InstanceDraft,
  InstanceDraftPage,
  TaskSummary,
  TimelineEntry,
  TimelinePage,
  WorkbenchSummary,
} from "./types.ts";

interface UserPage {
  items: Array<{
    id: string;
    username?: string | null;
    name: string;
    email?: string | null;
    phone?: string | null;
    avatarUrl?: string | null;
    status: string;
    roles?: Array<{ code: string; name: string }>;
    orgUnits?: OrgUnitRef[];
  }>;
  nextCursor: string | null;
}

interface MockDatabase {
  drafts: Record<string, InstanceDraft>;
  me: Identity;
  summary: WorkbenchSummary;
  buckets: Record<Bucket, InstancePage>;
  details: Record<string, InstanceDetail>;
  forms: Record<string, InstanceFormResponse>;
  timelines: Record<string, TimelinePage>;
  definitions: DefinitionPage;
  definitionVersions: Record<string, DefinitionVersion>;
  formVersions: Record<string, FormVersion>;
  users: UserPage;
  roles: Array<{
    id: string;
    code: string;
    name: string;
    kind: string;
    isBuiltin: boolean;
    description: string | null;
    createdAt?: string;
    updatedAt?: string;
  }>;
}

interface MockRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

function fixture<T>(value: unknown): T {
  return value as T;
}

let databasePromise: Promise<MockDatabase> | null = null;

function loadDatabase(): Promise<MockDatabase> {
  databasePromise ??= Promise.resolve({
    me: fixture<Identity>(meFixture),
    summary: fixture<WorkbenchSummary>(summaryFixture),
    buckets: {
      todo: fixture<InstancePage>(todoFixture),
      initiated: fixture<InstancePage>(initiatedFixture),
      cc: fixture<InstancePage>(ccFixture),
      done: fixture<InstancePage>(doneFixture),
    },
    details: fixture<Record<string, InstanceDetail>>(detailsFixture),
    forms: fixture<Record<string, InstanceFormResponse>>(formsFixture),
    timelines: fixture<Record<string, TimelinePage>>(timelinesFixture),
    definitions: fixture<DefinitionPage>(definitionsFixture),
    definitionVersions: fixture<Record<string, DefinitionVersion>>(
      definitionVersionsFixture,
    ),
    formVersions: {},
    users: fixture<UserPage>(usersFixture),
    drafts: {},
    roles: [
      { id: "role-member", code: "member", name: "成员", kind: "system", isBuiltin: true, description: "默认系统角色" },
      { id: "role-tenant-admin", code: "tenant_admin", name: "租户管理员", kind: "system", isBuiltin: true, description: "租户级管理" },
      { id: "role-finance", code: "finance", name: "财务", kind: "business", isBuiltin: false, description: "财务审批" },
      { id: "role-hr", code: "hr", name: "人事", kind: "business", isBuiltin: false, description: "人事审批" },
      { id: "role-manager", code: "manager", name: "主管", kind: "business", isBuiltin: false, description: "审批人" },
    ],
  });
  return databasePromise;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Views keep responses in reactive state. Return copies so in-memory fixture
// mutations do not alias the objects Vue has already tracked as reactive.
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function genericForm(formKey: string, formVersion: string): WorkflowForm {
  return {
    schemaVersion: "1.0",
    key: formKey,
    name: "申请信息",
    version: formVersion,
    description: "Mock 通用表单，字段权限由服务端下发",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: {
        reason: {
          type: "string",
          maxLength: 500,
          "x-wf": { widget: "textarea", label: "申请事由", colspan: 2 },
        },
        amount: {
          type: "number",
          minimum: 0,
          "x-wf": { widget: "number", label: "申请金额（分）" },
        },
        occurredAt: {
          type: "string",
          format: "date",
          "x-wf": { widget: "date", label: "生效日期" },
        },
        attachment: {
          type: "array",
          maxItems: 10,
          items: { type: "string" },
          "x-wf": { widget: "attachment", label: "附件" },
        },
      },
    },
    uiSchema: {
      layout: [
        {
          type: "section",
          title: "申请信息",
          columns: 2,
          fields: ["reason", "amount", "occurredAt", "attachment"],
        },
      ],
    },
    settings: { clearHiddenValues: true, validateOn: "blur" },
  };
}

function fallbackDetail(db: MockDatabase, summary: InstanceSummary): InstanceDetail {
  const initiatorCanAct = summary.status === "running" && summary.applicant.id === db.me.subject;
  return {
    ...summary,
    tasks: [],
    allowedActions: initiatorCanAct ? initiatorActions(db) : [],
  };
}

function synthesizeForm(detail: InstanceDetail): InstanceFormResponse {
  const fields = {
    reason: { visible: true, readonly: true, required: true },
    amount: { visible: true, readonly: true, required: false },
    occurredAt: { visible: true, readonly: true, required: false },
    attachment: { visible: true, readonly: true, required: false },
  };
  return {
    definitionKey: detail.definitionKey,
    definitionVersion: detail.definitionVersion,
    formKey: detail.formKey,
    formVersion: detail.formVersion,
    form: genericForm(detail.formKey, detail.formVersion),
    data: {
      reason: detail.title,
      amount: null,
      occurredAt: detail.startedAt.slice(0, 10),
      attachment: [],
    },
    fields,
    taskId: detail.tasks.find((task) => task.status === "pending")?.id ?? null,
    allowedActions: detail.allowedActions,
  };
}

function entryTypeSummary(type: TimelineEntry["type"]): string {
  switch (type) {
    case "started":
      return "发起流程";
    case "approved":
      return "审批通过";
    case "rejected":
      return "驳回申请";
    case "completed":
      return "流程完成";
    default:
      return "流程更新";
  }
}

function synthesizeTimeline(detail: InstanceDetail): TimelinePage {
  const items: TimelineEntry[] = [
    {
      id: `mock-${detail.id}-started`,
      instanceId: detail.id,
      at: detail.startedAt,
      type: "started",
      actor: detail.applicant,
      nodeId: "start",
      summary: `发起流程 · ${detail.title}`,
    },
  ];
  for (const task of detail.tasks) {
    if (task.status === "pending") {
      items.push({
        id: `mock-${detail.id}-${task.id}-created`,
        instanceId: detail.id,
        at: task.createdAt,
        type: "task-created",
        nodeId: task.nodeId,
        taskId: task.id,
        summary: `待处理 · ${task.nodeName}${task.assignee ? ` · ${task.assignee.name}` : ""}`,
      });
    } else if (task.status === "approved" || task.status === "rejected") {
      items.push({
        id: `mock-${detail.id}-${task.id}-${task.status}`,
        instanceId: detail.id,
        at: task.actedAt ?? task.createdAt,
        type: task.status,
        actor: task.actedBy,
        nodeId: task.nodeId,
        taskId: task.id,
        summary: `${task.nodeName} · ${entryTypeSummary(task.status)}`,
        detail: task.opinion ? { opinion: task.opinion } : undefined,
      });
    }
  }
  if (detail.completedAt) {
    items.push({
      id: `mock-${detail.id}-completed`,
      instanceId: detail.id,
      at: detail.completedAt,
      type: detail.status === "rejected" ? "rejected" : "completed",
      summary: detail.status === "rejected" ? "流程已驳回" : "流程已完成",
    });
  }
  return { items, nextCursor: null };
}

function getDetail(db: MockDatabase, id: string): InstanceDetail {
  return db.details[id] ?? fallbackDetail(db, findSummary(db, id));
}

function findSummary(db: MockDatabase, id: string): InstanceSummary {
  for (const bucket of ["todo", "initiated", "cc", "done"] as Bucket[]) {
    const summary = db.buckets[bucket].items.find((item) => item.id === id);
    if (summary) return summary;
  }
  throw new ApiError(404, "NOT_FOUND", "流程不存在或无权查看。");
}

function getForm(db: MockDatabase, id: string): InstanceFormResponse {
  return db.forms[id] ?? synthesizeForm(getDetail(db, id));
}

function getTimeline(db: MockDatabase, id: string): TimelinePage {
  db.timelines[id] ??= synthesizeTimeline(getDetail(db, id));
  return db.timelines[id];
}

function summaryOf(detail: InstanceDetail): InstanceSummary {
  const { tasks: _tasks, allowedActions: _allowedActions, ...summary } = detail;
  return summary;
}

function persistSummary(db: MockDatabase, detail: InstanceDetail): void {
  const hasMyPendingTask = detail.tasks.some(
    (task) => task.status === "pending" && task.assignee?.id === db.me.subject,
  );
  let removedFromTodo = false;
  for (const bucket of ["todo", "initiated", "cc", "done"] as Bucket[]) {
    const page = db.buckets[bucket];
    const index = page.items.findIndex((item) => item.id === detail.id);
    if (index === -1) continue;
    if (bucket === "todo" && !hasMyPendingTask) {
      page.items.splice(index, 1);
      removedFromTodo = true;
      continue;
    }
    page.items[index] = { ...page.items[index], ...summaryOf(detail) };
  }
  if (detail.status !== "running") {
    const done = db.buckets.done.items;
    if (!done.some((item) => item.id === detail.id)) {
      done.unshift(summaryOf(detail));
      db.summary.done += 1;
    }
  }
  if (removedFromTodo) db.summary.todo = Math.max(0, db.summary.todo - 1);
  db.summary.generatedAt = new Date().toISOString();
}

function pendingTask(detail: InstanceDetail, taskId: string): TaskSummary {
  const task = detail.tasks.find((item) => item.status === "pending" && item.id === taskId);
  if (!task) {
    throw new ApiError(409, "NOT_PENDING_APPROVER", "当前没有待你处理的任务，请刷新后重试。");
  }
  return task;
}

function definitionVersionFor(
  db: MockDatabase,
  detail: InstanceDetail,
): DefinitionVersion | undefined {
  return db.definitionVersions[`${detail.definitionKey}@${detail.definitionVersion}`];
}

function nodeConfig(db: MockDatabase, detail: InstanceDetail) {
  const version = definitionVersionFor(db, detail);
  return version?.definition.nodes.find((node) => node.id === detail.currentNodeId)?.config;
}

function nodeName(db: MockDatabase, detail: InstanceDetail, nodeId: string): string {
  const version = definitionVersionFor(db, detail);
  return version?.definition.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;
}

/**
 * Fixtures only pin one definition version. Definitions without a fixture get a
 * deterministic start → approval → end graph so every card stays startable.
 */
function definitionVersionByKey(
  db: MockDatabase,
  key: string,
  version: string,
): DefinitionVersion {
  const cacheKey = `${key}@${version}`;
  const cached = db.definitionVersions[cacheKey];
  if (cached) return cached;

  const summary = db.definitions.items.find((item) => item.key === key);
  if (!summary) throw new ApiError(404, "NOT_FOUND", "流程定义不存在。");
  const now = summary.updatedAt;
  const synthesized: DefinitionVersion = {
    key,
    version,
    status: "published",
    revision: 1,
    createdAt: now,
    publishedAt: now,
    definition: {
      schemaVersion: "1.0",
      key,
      name: summary.name,
      version,
      description: summary.description,
      category: summary.category,
      form: { key: `${key}-form`, version },
      nodes: [
        { id: "start", type: "start", name: "开始" },
        {
          id: "approve",
          type: "approval",
          name: "审批",
          config: {
            opinionRequired: false,
            operations: { approve: true, reject: true, transfer: true },
            rejectTargets: ["start"],
          },
        },
        { id: "end", type: "end", name: "结束" },
      ],
    },
    validation: { valid: true, errors: [], warnings: [], checkedAt: now },
  };
  db.definitionVersions[cacheKey] = synthesized;
  return synthesized;
}

function formVersionFor(db: MockDatabase, key: string, version: string): FormVersion {
  const cacheKey = `${key}@${version}`;
  const cached = db.formVersions[cacheKey];
  if (cached) return cached;

  let template: WorkflowForm | undefined;
  for (const form of Object.values(db.forms)) {
    if (form.formKey !== key || form.formVersion !== version) continue;
    template = form.form;
    break;
  }
  const createdAt =
    Object.values(db.definitionVersions)[0]?.createdAt ?? new Date().toISOString();
  const form: FormVersion = {
    key,
    version,
    status: "published",
    revision: 1,
    createdAt,
    publishedAt: createdAt,
    form: template ?? genericForm(key, version),
  };
  db.formVersions[cacheKey] = form;
  return form;
}

function identityRef(db: MockDatabase) {
  return { id: db.me.subject, name: db.me.name };
}

/** Mirrors the server's instance-level capabilities for the calling identity. */
function initiatorActions(db: MockDatabase): InstanceDetail["allowedActions"] {
  const actions: InstanceDetail["allowedActions"] = ["withdraw"];
  if (db.me.roles.some((role) => ["tenant_admin", "admin"].includes(role.code))) {
    actions.push("cancel");
  }
  return actions;
}

const taskActions: InstanceDetail["allowedActions"] = ["approve", "reject", "transfer"];

function pushTimeline(db: MockDatabase, detail: InstanceDetail, entry: TimelineEntry): void {
  getTimeline(db, detail.id).items.push(entry);
}

function approve(db: MockDatabase, id: string, body: Record<string, unknown>): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法审批。");
  }
  const task = pendingTask(detail, String(body.taskId ?? ""));
  const config = nodeConfig(db, detail);
  const opinion = String(body.opinion ?? "").trim();
  if (config?.opinionRequired && !opinion) {
    throw new ApiError(400, "OPINION_REQUIRED", "该节点必须填写审批意见。");
  }
  const now = new Date().toISOString();
  task.status = "approved";
  task.actedAt = now;
  task.actedBy = identityRef(db);
  task.opinion = opinion || null;
  task.allowedActions = [];
  detail.tasks = detail.tasks.map((item) => (item.id === task.id ? task : item));
  detail.allowedActions = [];

  // 会签（all/sequence）：同节点还有 pending 任务时节点不结束，实例继续运行。
  const siblings = detail.tasks.filter(
    (item) => item.nodeId === task.nodeId && item.status === "pending" && item.id !== task.id,
  );
  if (task.mode !== "any" && siblings.length > 0) {
    detail.updatedAt = now;
    pushTimeline(db, detail, {
      id: `tl-${Date.now()}`,
      instanceId: id,
      at: now,
      type: "approved",
      actor: identityRef(db),
      nodeId: task.nodeId,
      taskId: task.id,
      summary: `${task.nodeName}：${identityRef(db).name} 已同意（${task.mode}）`,
      detail: opinion ? { opinion } : undefined,
    });
    persistSummary(db, detail);
    return {
      instanceId: id,
      instanceStatus: "running",
      taskId: task.id,
      entry: getTimeline(db, id).items[getTimeline(db, id).items.length - 1],
      nextTasks: siblings,
      completedAt: null,
    };
  }

  detail.status = "completed";
  detail.currentNodeId = null;
  detail.currentNodeName = null;
  detail.updatedAt = now;
  detail.completedAt = now;
  const form = getForm(db, id);
  if (body.formData && typeof body.formData === "object") {
    form.data = { ...form.data, ...(body.formData as Record<string, unknown>) };
  }
  form.allowedActions = [];

  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: "approved",
    actor: identityRef(db),
    nodeId: task.nodeId,
    taskId: task.id,
    summary: `${task.nodeName}通过`,
    detail: opinion ? { opinion } : undefined,
  };
  pushTimeline(db, detail, entry);
  pushTimeline(db, detail, {
    id: `tl-${Date.now()}-done`,
    instanceId: id,
    at: now,
    type: "completed",
    summary: "流程已完成",
  });
  persistSummary(db, detail);
  return {
    instanceId: id,
    instanceStatus: "completed",
    taskId: task.id,
    entry,
    nextTasks: [],
    completedAt: now,
  };
}

function reject(db: MockDatabase, id: string, body: Record<string, unknown>): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法驳回。");
  }
  const task = pendingTask(detail, String(body.taskId ?? ""));
  const opinion = String(body.opinion ?? "").trim();
  if (!opinion) {
    throw new ApiError(400, "OPINION_REQUIRED", "驳回时必须填写意见。");
  }
  const target = body.targetNodeId ? String(body.targetNodeId) : "";
  const config = nodeConfig(db, detail);
  if (target) {
    if (!config?.rejectTargets?.includes(target)) {
      throw new ApiError(400, "INVALID_REJECT_TARGET", "该节点不允许驳回到指定节点。");
    }
  }
  const now = new Date().toISOString();
  task.status = "rejected";
  task.actedAt = now;
  task.actedBy = identityRef(db);
  task.opinion = opinion;
  task.allowedActions = [];
  detail.tasks = detail.tasks.map((item) => (item.id === task.id ? task : item));
  detail.updatedAt = now;

  const targetNode =
    target && target !== "start"
      ? definitionVersionByKey(db, detail.definitionKey, detail.definitionVersion).definition.nodes.find(
          (node) => node.id === target && node.type === "approval",
        )
      : undefined;
  let createdTasks: TaskSummary[] = [];
  if (targetNode) {
    const nextTask: TaskSummary = {
      id: `task-mock-${Date.now()}-reject`,
      instanceId: id,
      nodeId: targetNode.id,
      nodeName: targetNode.name,
      status: "pending",
      mode: "any",
      total: 1,
      completed: 0,
      assignee: identityRef(db),
      createdAt: now,
      claimedAt: null,
      dueAt: null,
      actedAt: null,
      opinion: null,
      allowedActions: [...taskActions],
    };
    detail.tasks = [
      ...detail.tasks.map((item): TaskSummary =>
        item.status === "pending"
          ? { ...item, status: "cancelled", actedAt: now, actedBy: identityRef(db), allowedActions: [] }
          : item,
      ),
      nextTask,
    ];
    detail.status = "running";
    detail.currentNodeId = targetNode.id;
    detail.currentNodeName = targetNode.name;
    detail.allowedActions = [...taskActions, ...initiatorActions(db)];
    createdTasks = [nextTask];
  } else {
    detail.tasks = detail.tasks.map((item): TaskSummary =>
      item.status === "pending"
        ? { ...item, status: "cancelled", actedAt: now, actedBy: identityRef(db), allowedActions: [] }
        : item,
    );
    detail.status = "rejected";
    detail.currentNodeId = null;
    detail.currentNodeName = null;
    detail.completedAt = now;
    detail.allowedActions = [];
  }
  getForm(db, id).allowedActions = detail.allowedActions;
  getForm(db, id).taskId = createdTasks[0]?.id ?? null;

  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: "rejected",
    actor: identityRef(db),
    nodeId: task.nodeId,
    taskId: task.id,
    summary: target ? `驳回至 ${nodeName(db, detail, target)}` : "流程被驳回",
    detail: { opinion, targetNodeId: target || undefined },
  };
  pushTimeline(db, detail, entry);
  persistSummary(db, detail);
  return {
    instanceId: id,
    instanceStatus: detail.status,
    taskId: task.id,
    entry,
    nextTasks: createdTasks,
    completedAt: detail.completedAt ?? null,
  };
}

function startInstance(db: MockDatabase, body: Record<string, unknown>): InstanceDetail {
  const definitionKey = String(body.definitionKey ?? "").trim();
  const summary = db.definitions.items.find((item) => item.key === definitionKey);
  if (!summary) throw new ApiError(404, "NOT_FOUND", "流程定义不存在或已下线。");
  const version =
    String(body.definitionVersion ?? "").trim() || summary.latestPublishedVersion || "";
  if (!version) {
    throw new ApiError(409, "DEFINITION_NOT_PUBLISHED", "该流程还没有已发布版本，暂时无法发起。");
  }
  const definition = definitionVersionByKey(db, definitionKey, version);
  const reference = definition.definition.form;
  if (!reference) throw new ApiError(422, "FORM_NOT_PINNED", "该流程版本没有关联表单，无法发起。");
  const formVersion = formVersionFor(db, reference.key, reference.version);
  const formData =
    body.formData && typeof body.formData === "object"
      ? (body.formData as Record<string, unknown>)
      : {};

  const required = formVersion.form.jsonSchema.required ?? [];
  const missing = required.filter((field) => {
    const value = formData[field];
    return value === undefined || value === null || value === "";
  });
  if (missing.length) {
    throw new ApiError(422, "FORM_VALIDATION_FAILED", "表单校验未通过。", {
      errors: missing.map((field) => ({
        path: `formData.${field}`,
        code: "REQUIRED",
        message: `${field} 为必填项`,
      })),
    });
  }

  const businessKey = String(body.businessKey ?? "").trim();
  if (businessKey) {
    const duplicate = listInstances(db, new URL("/v1/instances?bucket=all", "http://mock.local"))
      .items.some((item) => item.businessKey === businessKey);
    if (duplicate) throw new ApiError(409, "DUPLICATE_INSTANCE", "业务单号已存在。");
  }

  const now = new Date().toISOString();
  const id = `inst-mock-${Date.now()}`;
  const approvalNode = definition.definition.nodes.find((node) => node.type === "approval");
  const applicant = identityRef(db);
  const title = String(body.title ?? "").trim() || definition.definition.name;
  const task: TaskSummary = {
    id: `task-mock-${Date.now()}`,
    instanceId: id,
    nodeId: approvalNode?.id ?? "end",
    nodeName: approvalNode?.name ?? "审批",
    status: approvalNode ? "pending" : "approved",
    mode: "any",
    total: 1,
    completed: 0,
    assignee: applicant,
    createdAt: now,
    claimedAt: now,
    dueAt: null,
    actedAt: null,
    opinion: null,
    allowedActions: approvalNode ? [...taskActions] : [],
  };
  const detail: InstanceDetail = {
    id,
    businessKey: businessKey || null,
    title,
    definitionKey,
    definitionVersion: version,
    formKey: reference.key,
    formVersion: reference.version,
    status: approvalNode ? "running" : "completed",
    applicant,
    currentNodeId: approvalNode?.id ?? null,
    currentNodeName: approvalNode?.name ?? null,
    startedAt: now,
    updatedAt: now,
    completedAt: approvalNode ? null : now,
    tasks: [task],
    allowedActions: approvalNode ? [...taskActions, ...initiatorActions(db)] : [],
  };
  const fields: InstanceFormResponse["fields"] = {};
  for (const field of Object.keys(formVersion.form.jsonSchema.properties ?? {})) {
    fields[field] = { visible: true, readonly: false, required: required.includes(field) };
  }
  db.details[id] = detail;
  db.forms[id] = {
    definitionKey,
    definitionVersion: version,
    formKey: reference.key,
    formVersion: reference.version,
    form: formVersion.form,
    data: formData,
    fields,
    taskId: task.status === "pending" ? task.id : null,
    allowedActions: detail.allowedActions,
  };
  db.timelines[id] = {
    items: [
      {
        id: `tl-mock-${Date.now()}-started`,
        instanceId: id,
        at: now,
        type: "started",
        actor: applicant,
        nodeId: "start",
        summary: `发起流程 · ${title}`,
      },
      ...(task.status === "pending"
        ? [
            {
              id: `tl-mock-${Date.now()}-created`,
              instanceId: id,
              at: now,
              type: "task-created" as const,
              nodeId: task.nodeId,
              taskId: task.id,
              summary: `待处理 · ${task.nodeName} · ${applicant.name}`,
            },
          ]
        : []),
    ],
    nextCursor: null,
  };
  db.buckets.initiated.items.unshift(summaryOf(detail));
  if (task.status === "pending") {
    db.buckets.todo.items.unshift(summaryOf(detail));
    db.summary.todo += 1;
  }
  db.summary.initiated += 1;
  db.summary.generatedAt = now;
  return detail;
}

function transfer(db: MockDatabase, id: string, body: Record<string, unknown>): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法转交。");
  }
  const task = pendingTask(detail, String(body.taskId ?? ""));
  const toUser = findUser(db, String(body.toUserId ?? ""));
  if (toUser.id === db.me.subject) {
    throw new ApiError(400, "INVALID_TRANSFER_TARGET", "不能转交给自己。");
  }
  const opinion = String(body.opinion ?? "").trim();
  const now = new Date().toISOString();
  task.status = "transferred";
  task.actedAt = now;
  task.actedBy = identityRef(db);
  task.opinion = opinion || null;
  task.allowedActions = [];
  const replacement: TaskSummary = {
    ...task,
    id: `task-mock-${Date.now()}`,
    status: "pending",
    assignee: { id: toUser.id, name: toUser.name, avatarUrl: toUser.avatarUrl ?? null },
    createdAt: now,
    claimedAt: null,
    dueAt: null,
    actedAt: null,
    actedBy: undefined,
    opinion: null,
    allowedActions: [...taskActions],
  };
  detail.tasks = [...detail.tasks.map((item) => (item.id === task.id ? task : item)), replacement];
  detail.allowedActions = initiatorActions(db);
  detail.updatedAt = now;
  getForm(db, id).allowedActions = detail.allowedActions;
  getForm(db, id).taskId = replacement.id;

  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: "transferred",
    actor: identityRef(db),
    nodeId: task.nodeId,
    taskId: task.id,
    summary: `转交给 ${toUser.name}`,
    detail: { toUserId: toUser.id, opinion: opinion || undefined },
  };
  pushTimeline(db, detail, entry);
  persistSummary(db, detail);
  return {
    instanceId: id,
    instanceStatus: detail.status,
    taskId: task.id,
    entry,
    nextTasks: [replacement],
    completedAt: null,
  };
}

function addSignatory(db: MockDatabase, id: string, body: Record<string, unknown>): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法加签。");
  }
  const task = pendingTask(detail, String(body.taskId ?? ""));
  const userIds = Array.isArray(body.userIds) ? body.userIds.map(String).filter(Boolean) : [];
  if (userIds.length === 0) {
    throw new ApiError(400, "VALIDATION_ERROR", "userIds 至少需要一位用户。");
  }
  const now = new Date().toISOString();
  const created: TaskSummary[] = [];
  for (const userId of userIds) {
    const user = (db.users.items ?? []).find((entry: { id: string; name: string }) => entry.id === userId);
    const nextTask: TaskSummary = {
      id: `task-mock-${Date.now()}-add-${userId}`,
      instanceId: id,
      nodeId: task.nodeId,
      nodeName: task.nodeName,
      status: "pending",
      mode: task.mode,
      total: task.total + 1,
      completed: task.completed,
      assignee: user
        ? { id: user.id, name: user.name }
        : { id: userId, name: userId },
      createdAt: now,
      claimedAt: null,
      dueAt: null,
      actedAt: null,
      actedBy: undefined,
      opinion: null,
      allowedActions: ["approve", "reject", "transfer"],
    };
    created.push(nextTask);
    detail.tasks.push(nextTask);
  }
  detail.updatedAt = now;
  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: "add-signatory",
    actor: identityRef(db),
    nodeId: task.nodeId,
    taskId: task.id,
    summary: `${task.nodeName}加签：${created.map((item) => item.assignee?.name ?? "").join("、")}`,
    detail: body.opinion ? { opinion: String(body.opinion) } : undefined,
  };
  pushTimeline(db, detail, entry);
  return {
    instanceId: id,
    instanceStatus: detail.status,
    taskId: task.id,
    entry,
    nextTasks: created,
    completedAt: null,
  };
}

function removeSignatory(db: MockDatabase, id: string, body: Record<string, unknown>): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法减签。");
  }
  const task = pendingTask(detail, String(body.taskId ?? ""));
  const userId = String(body.userId ?? "");
  if (!userId) {
    throw new ApiError(400, "VALIDATION_ERROR", "userId 必填。");
  }
  const now = new Date().toISOString();
  const removed: string[] = [];
  for (const target of detail.tasks) {
    if (
      target.nodeId === task.nodeId &&
      target.status === "pending" &&
      target.id !== task.id &&
      target.assignee &&
      target.assignee.id === userId
    ) {
      target.status = "cancelled";
      removed.push(target.assignee.name);
    }
  }
  if (removed.length === 0) {
    throw new ApiError(409, "NOT_PENDING_APPROVER", "指定的用户在当前节点没有待办任务。");
  }
  detail.updatedAt = now;
  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: "remove-signatory",
    actor: identityRef(db),
    nodeId: task.nodeId,
    taskId: task.id,
    summary: `${task.nodeName}减签：${removed.join("、")}`,
    detail: body.opinion ? { opinion: String(body.opinion) } : undefined,
  };
  pushTimeline(db, detail, entry);
  return {
    instanceId: id,
    instanceStatus: detail.status,
    taskId: task.id,
    entry,
    nextTasks: detail.tasks.filter(
      (item) => item.nodeId === task.nodeId && item.status === "pending",
    ),
    completedAt: null,
  };
}

function withdrawApproval(db: MockDatabase, id: string, body: Record<string, unknown>): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法撤回审批。");
  }
  const task = detail.tasks.find((item) => item.id === String(body.taskId ?? ""));
  if (!task) throw new ApiError(404, "NOT_FOUND", "任务不存在。");
  if (task.assignee && task.assignee.id !== db.me.subject) {
    throw new ApiError(409, "NOT_PENDING_APPROVER", "只能撤回自己的审批。");
  }
  if (task.status !== "approved") {
    throw new ApiError(409, "NOT_PENDING_APPROVER", "该任务尚未同意或已撤回。");
  }
  const now = new Date().toISOString();
  task.status = "pending";
  task.actedAt = null;
  task.actedBy = undefined;
  task.opinion = null;
  task.allowedActions = ["approve", "reject", "transfer"];
  detail.tasks = detail.tasks.map((item) => (item.id === task.id ? task : item));
  detail.updatedAt = now;
  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: "withdraw-approval",
    actor: identityRef(db),
    nodeId: task.nodeId,
    taskId: task.id,
    summary: `${task.nodeName}：${identityRef(db).name} 撤回了已提交的同意`,
    detail: body.opinion ? { opinion: String(body.opinion) } : undefined,
  };
  pushTimeline(db, detail, entry);
  return {
    instanceId: id,
    instanceStatus: detail.status,
    taskId: task.id,
    entry,
    nextTasks: [task],
    completedAt: null,
  };
}

function instanceTasks(db: MockDatabase, id: string): TaskPage {
  const detail = getDetail(db, id);
  return { items: clone(detail.tasks) as TaskSummary[], nextCursor: null };
}

function ccRecipients(db: MockDatabase, id: string): CcPage {
  // mock 没有独立的收件人表：bucket=cc 即「抄送我的」，按登录用户展开。
  const inBucket = db.buckets.cc.items.some((item) => item.id === id);
  return {
    items: inBucket
      ? [
          {
            id: `cc-${id}`,
            user: identityRef(db),
            addedAt: getDetail(db, id).startedAt,
            readAt: null,
          },
        ]
      : [],
    nextCursor: null,
  };
}

function listDrafts(db: MockDatabase): InstanceDraftPage {
  const items = Object.values(db.drafts).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return { items, nextCursor: null };
}

function saveDraft(
  db: MockDatabase,
  definitionKey: string,
  body: Record<string, unknown>,
): InstanceDraft {
  const now = new Date().toISOString();
  const existing = db.drafts[definitionKey];
  const draft: InstanceDraft = {
    id: existing?.id ?? `draft-${Date.now()}`,
    definitionKey,
    title: typeof body.title === "string" ? body.title : null,
    data: (body.data ?? {}) as Record<string, unknown>,
    updatedAt: now,
  };
  db.drafts[definitionKey] = draft;
  return draft;
}

function deleteDraft(db: MockDatabase, definitionKey: string): void {
  if (!db.drafts[definitionKey]) {
    throw new ApiError(404, "NOT_FOUND", "草稿不存在。");
  }
  delete db.drafts[definitionKey];
}

function suspend(db: MockDatabase, id: string): { id: string; status: string } {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "只有运行中的流程可以挂起。");
  }
  detail.status = "suspended";
  detail.updatedAt = new Date().toISOString();
  pushTimeline(db, detail, {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: detail.updatedAt,
    type: "suspended",
    summary: "流程已挂起",
  });
  persistSummary(db, detail);
  return { id, status: "suspended" };
}

function resume(db: MockDatabase, id: string): { id: string; status: string } {
  const detail = getDetail(db, id);
  if (detail.status !== "suspended") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "只有挂起中的流程可以恢复。");
  }
  detail.status = "running";
  detail.updatedAt = new Date().toISOString();
  persistSummary(db, detail);
  return { id, status: "running" };
}

function migrate(db: MockDatabase, id: string, body: Record<string, unknown>): { id: string; definitionVersion: string; status: string } {
  const detail = getDetail(db, id);
  if (detail.status !== "running" && detail.status !== "suspended") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "该状态不支持迁移。");
  }
  const targetVersion = String(body.targetVersion ?? "");
  if (!targetVersion) throw new ApiError(400, "VALIDATION_ERROR", "targetVersion 必填。");
  detail.definitionVersion = targetVersion;
  detail.updatedAt = new Date().toISOString();
  return { id, definitionVersion: targetVersion, status: detail.status };
}

function urge(db: MockDatabase, id: string, body: Record<string, unknown>): void {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法催办。");
  }
  const message = String(body.message ?? "").trim();
  pushTimeline(db, detail, {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: new Date().toISOString(),
    type: "urge",
    actor: identityRef(db),
    nodeId: detail.currentNodeId ?? null,
    summary: message ? `催办：${message}` : "已催办当前审批人",
    detail: message ? { message } : undefined,
  });
}

function comment(db: MockDatabase, id: string, body: Record<string, unknown>): TimelineEntry {
  const detail = getDetail(db, id);
  const content = String(body.content ?? "").trim();
  if (!content) throw new ApiError(400, "COMMENT_REQUIRED", "评论内容不能为空。");
  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: new Date().toISOString(),
    type: "comment",
    actor: identityRef(db),
    nodeId: detail.currentNodeId ?? null,
    summary: `${db.me.name} 发表了评论`,
    detail: { content },
  };
  pushTimeline(db, detail, entry);
  return entry;
}

function endInstance(
  db: MockDatabase,
  id: string,
  status: "withdrawn" | "cancelled",
  body: Record<string, unknown>,
): ActionReceipt {
  const detail = getDetail(db, id);
  if (detail.status !== "running") {
    throw new ApiError(409, "INSTANCE_STATE_CONFLICT", "流程已结束，无法继续操作。");
  }
  const reason = String(body.reason ?? "").trim();
  if (!reason) throw new ApiError(400, "REASON_REQUIRED", "必须填写原因。");
  const now = new Date().toISOString();
  detail.tasks = detail.tasks.map((task): TaskSummary =>
    task.status === "pending"
      ? { ...task, status: "cancelled", actedAt: now, actedBy: identityRef(db), allowedActions: [] }
      : task,
  );
  detail.status = status;
  detail.currentNodeId = null;
  detail.currentNodeName = null;
  detail.updatedAt = now;
  detail.completedAt = now;
  detail.allowedActions = [];
  getForm(db, id).allowedActions = [];

  const entry: TimelineEntry = {
    id: `tl-${Date.now()}`,
    instanceId: id,
    at: now,
    type: status,
    actor: identityRef(db),
    summary: status === "withdrawn" ? "流程已撤销" : "流程已取消",
    detail: { reason },
  };
  pushTimeline(db, detail, entry);
  persistSummary(db, detail);
  return {
    instanceId: id,
    instanceStatus: status,
    taskId: null,
    entry,
    nextTasks: [],
    completedAt: now,
  };
}

function listInstances(db: MockDatabase, url: URL): InstancePage {
  const bucket = (url.searchParams.get("bucket") ?? "all") as Bucket | "all";
  const search = (url.searchParams.get("search") ?? "").trim().toLowerCase();
  const limit = Number(url.searchParams.get("limit") ?? 50);
  let items: InstanceSummary[];
  if (bucket === "all") {
    const seen = new Set<string>();
    items = [];
    for (const name of ["todo", "initiated", "cc", "done"] as Bucket[]) {
      for (const item of db.buckets[name].items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          items.push(item);
        }
      }
    }
  } else {
    items = db.buckets[bucket]?.items ?? [];
  }
  if (search) {
    items = items.filter((item) =>
      [item.title, item.definitionKey, item.applicant.name, item.id]
        .join(" ")
        .toLowerCase()
        .includes(search),
    );
  }
  return { items: items.slice(0, limit), nextCursor: null };
}

function listUsers(db: MockDatabase, url: URL): UserPage {
  const ids = (url.searchParams.get("ids") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const search = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  const orgUnitId = (url.searchParams.get("orgUnitId") ?? "").trim();
  const limit = Number(url.searchParams.get("limit") ?? 100);
  let items = db.users.items;
  if (ids.length) {
    const wanted = new Set(ids);
    items = items.filter((user) => wanted.has(user.id));
  }
  if (orgUnitId) {
    items = items.filter((user) => user.orgUnits?.some((unit) => unit.id === orgUnitId));
  }
  if (search) {
    items = items.filter((user) =>
      [user.name, user.username, user.email, user.id]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(search),
    );
  }
  return { items: items.slice(0, limit), nextCursor: null };
}

/** Fixtures carry flat org memberships; expose them as a root-level forest. */
function orgUnitTree(db: MockDatabase): OrgUnitNode[] {
  const units = new Map<string, OrgUnitNode>();
  for (const user of db.users.items) {
    for (const unit of user.orgUnits ?? []) {
      if (!units.has(unit.id)) {
        units.set(unit.id, { ...unit, parentId: null, path: unit.name, children: [] });
      }
    }
  }
  return [...units.values()].sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

function findUser(db: MockDatabase, id: string): UserPage["items"][number] {
  const found = db.users.items.find((user) => user.id === id);
  if (!found) throw new ApiError(404, "NOT_FOUND", "用户不存在。");
  return found;
}

interface MockDictionaryItem {
  key: string;
  label: string;
  value: unknown;
  parentKey: null;
  sort: number;
  enabled: boolean;
  extra: Record<string, unknown>;
}

/**
 * Mock dictionaries are derived from the published form schema because the
 * fixture set predates the dictionary endpoints. This mirrors the server
 * contract (key/label/value/enabled) without requiring new JSON files.
 */
function dictionaryItems(db: MockDatabase, code: string): MockDictionaryItem[] {
  const byKey = new Map<string, MockDictionaryItem>();
  let sort = 10;
  const forms = [
    ...Object.values(db.forms).map((entry) => entry.form),
    ...Object.values(db.details).map((detail) => synthesizeForm(detail).form),
  ];
  for (const form of forms) {
    for (const schema of Object.values(form.jsonSchema.properties ?? {})) {
      const ui = schema["x-wf"];
      if (!ui || ui.dictCode !== code) continue;
      const options = ui.options?.length
        ? ui.options
        : (schema.enum ?? []).map((value) => ({ value, label: String(value) }));
      for (const option of options) {
        const key = String(option.value);
        if (byKey.has(key)) continue;
        byKey.set(key, {
          key,
          label: option.label,
          value: option.value,
          parentKey: null,
          sort,
          enabled: true,
          extra: {},
        });
        sort += 10;
      }
    }
  }
  return [...byKey.values()];
}

export async function mockRequest<T>(path: string, options: MockRequestOptions = {}): Promise<T> {
  await delay(options.method === "POST" ? 380 : 160);
  const token = localStorage.getItem("workflow.token");
  if (!token || token === "expired-token") {
    throw new ApiError(401, "UNAUTHENTICATED", "登录已过期，请重新登录。");
  }

  const db = await loadDatabase();
  const url = new URL(path, "http://mock.local");
  const method = (options.method ?? "GET").toUpperCase();
  const route = url.pathname;

  if (method === "GET" && route === "/v1/me") return clone(db.me) as T;
  if (method === "GET" && route === "/v1/workbench/summary") return clone(db.summary) as T;
  if (method === "GET" && route === "/v1/notifications") {
    const tasks = db.buckets.todo.items.slice(0, 8).map((item) => ({
      id: `task:mock-${item.id}`,
      kind: "task" as const,
      instanceId: item.id,
      instanceTitle: item.title,
      definitionKey: item.definitionKey,
      nodeId: item.currentNodeId ?? null,
      summary: "待你审批",
      at: item.updatedAt,
    }));
    const cc = db.buckets.cc.items.slice(0, 4).map((item) => ({
      id: `cc:mock-${item.id}`,
      kind: "cc" as const,
      instanceId: item.id,
      instanceTitle: item.title,
      definitionKey: item.definitionKey,
      nodeId: item.currentNodeId ?? null,
      summary: "抄送给你",
      at: item.updatedAt,
    }));
    const items = [...tasks, ...cc].sort((left, right) => right.at.localeCompare(left.at));
    return { items, unreadCount: tasks.length + cc.length } as T;
  }
  if (method === "POST" && /^\/v1\/instances\/[^/]+\/cc\/read$/.test(route)) return undefined as T;
  if (method === "GET" && route === "/v1/attachments") {
    // Mock mode has no binary store; the panel renders its empty state.
    return clone({ items: [], nextCursor: null }) as T;
  }
  if (method === "DELETE" && /^\/v1\/attachments\/[^/]+$/.test(route)) return undefined as T;
  if (method === "GET" && route === "/v1/instances") return clone(listInstances(db, url)) as T;
  if (method === "GET" && route === "/v1/definitions") return clone(db.definitions) as T;
  if (method === "GET" && route === "/v1/directory/users") {
    return clone(listUsers(db, url)) as T;
  }
  if (method === "GET" && route === "/v1/directory/org-units/tree") {
    return clone({ items: orgUnitTree(db) }) as T;
  }
  if (method === "GET" && route === "/v1/me/permissions") {
    return clone({
      subject: db.me.subject,
      tenantId: db.me.tenantId,
      permissions: [
        "workflow.workbench.read",
        "workflow.instance.read.self",
        "workflow.instance.action",
        "workflow.definition.read",
        ...(db.me.roles.some((role) => ["tenant_admin", "admin"].includes(role.code))
          ? ["workflow.directory.write", "workflow.directory.read", "workflow.provider.read", "workflow.provider.write"]
          : []),
      ],
      dataScopes: [{ resource: "instance", scope: "self" }],
      roles: db.me.roles,
    }) as T;
  }

  if (method === "GET" && route === "/v1/admin/directory/users") {
    return clone(db.users.items) as T;
  }
  if (method === "GET" && route === "/v1/admin/directory/roles") {
    return clone(db.roles) as T;
  }
  if (method === "POST" && route === "/v1/admin/directory/roles") {
    const body = (options.body ?? {}) as Record<string, unknown>;
    const id = `role-mock-${Date.now()}`;
    const role = {
      id,
      code: String(body.code ?? id),
      name: String(body.name ?? body.code ?? "新角色"),
      kind: "business",
      isBuiltin: false,
      description: body.description ? String(body.description) : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.roles.push(role);
    return clone({ id, code: role.code }) as T;
  }
  const adminRoleMatch = route.match(/^\/v1\/admin\/directory\/roles\/([^/]+)$/);
  if (adminRoleMatch) {
    const id = decodeURIComponent(adminRoleMatch[1] ?? "");
    if (method === "PUT") {
      const body = (options.body ?? {}) as Record<string, unknown>;
      const role = db.roles.find((item) => item.id === id);
      if (role) {
        if (body.name) role.name = String(body.name);
        if (body.description !== undefined) role.description = String(body.description ?? "");
        role.updatedAt = new Date().toISOString();
      }
      return clone({ id }) as T;
    }
    if (method === "DELETE") {
      db.roles = db.roles.filter((item) => item.id !== id);
      return undefined as T;
    }
  }
  if (method === "POST" && route === "/v1/admin/directory/users") {
    const body = (options.body ?? {}) as Record<string, unknown>;
    const id = `user-mock-${Date.now()}`;
    const user = {
      id,
      username: body.username ? String(body.username) : null,
      name: String(body.name ?? "新用户"),
      email: body.email ? String(body.email) : null,
      phone: body.mobile ? String(body.mobile) : null,
      avatarUrl: null,
      status: (body.status as "active" | "disabled") ?? "active",
      roles: Array.isArray(body.roleCodes)
        ? body.roleCodes.map((code) => ({ code: String(code), name: String(code) }))
        : [],
      orgUnits: [],
      attributes: {},
    };
    db.users.items.push(user);
    return clone({ id }) as T;
  }
  const adminUserRolesMatch = route.match(/^\/v1\/admin\/directory\/users\/([^/]+)\/roles$/);
  if (adminUserRolesMatch && method === "PUT") {
    const id = decodeURIComponent(adminUserRolesMatch[1] ?? "");
    const body = (options.body ?? {}) as Record<string, unknown>;
    const codes = Array.isArray(body.roleCodes) ? body.roleCodes.map((c) => String(c)) : [];
    const user = db.users.items.find((item) => item.id === id);
    if (user) {
      user.roles = codes.map((code) => ({ code, name: code }));
    }
    return clone({ userId: id, roleCodes: codes }) as T;
  }
  const adminUserMatch = route.match(/^\/v1\/admin\/directory\/users\/([^/]+)$/);
  if (adminUserMatch && method === "DELETE") {
    const id = decodeURIComponent(adminUserMatch[1] ?? "");
    db.users.items = db.users.items.filter((item) => item.id !== id);
    return undefined as T;
  }

  const dictionaryItemsMatch = route.match(/^\/v1\/dictionaries\/([^/]+)\/items$/);
  if (method === "GET" && dictionaryItemsMatch) {
    const code = decodeURIComponent(dictionaryItemsMatch[1] ?? "");
    return clone({
      items: dictionaryItems(db, code),
      nextCursor: null,
    }) as T;
  }

  const userMatch = route.match(/^\/v1\/directory\/users\/([^/]+)$/);
  if (method === "GET" && userMatch) {
    return clone(findUser(db, decodeURIComponent(userMatch[1] ?? ""))) as T;
  }

  const definitionMatch = route.match(/^\/v1\/definitions\/([^/]+)\/versions\/([^/]+)$/);
  if (method === "GET" && definitionMatch) {
    const key = decodeURIComponent(definitionMatch[1] ?? "");
    const version = decodeURIComponent(definitionMatch[2] ?? "");
    return clone(definitionVersionByKey(db, key, version)) as T;
  }

  const formVersionMatch = route.match(/^\/v1\/forms\/([^/]+)\/versions\/([^/]+)$/);
  if (method === "GET" && formVersionMatch) {
    const key = decodeURIComponent(formVersionMatch[1] ?? "");
    const version = decodeURIComponent(formVersionMatch[2] ?? "");
    return clone(formVersionFor(db, key, version)) as T;
  }

  if (method === "POST" && route === "/v1/instances") {
    return clone(startInstance(db, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const instanceMatch = route.match(/^\/v1\/instances\/([^/]+)$/);
  if (method === "GET" && instanceMatch) {
    return clone(getDetail(db, decodeURIComponent(instanceMatch[1] ?? ""))) as T;
  }

  const formMatch = route.match(/^\/v1\/instances\/([^/]+)\/form$/);
  if (method === "GET" && formMatch) {
    return clone(getForm(db, decodeURIComponent(formMatch[1] ?? ""))) as T;
  }

  const timelineMatch = route.match(/^\/v1\/instances\/([^/]+)\/timeline$/);
  if (method === "GET" && timelineMatch) {
    return clone(getTimeline(db, decodeURIComponent(timelineMatch[1] ?? ""))) as T;
  }

  const approveMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/approve$/);
  if (method === "POST" && approveMatch) {
    const id = decodeURIComponent(approveMatch[1] ?? "");
    return clone(approve(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const rejectMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/reject$/);
  if (method === "POST" && rejectMatch) {
    const id = decodeURIComponent(rejectMatch[1] ?? "");
    return clone(reject(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const transferMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/transfer$/);
  if (method === "POST" && transferMatch) {
    const id = decodeURIComponent(transferMatch[1] ?? "");
    return clone(transfer(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const urgeMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/urge$/);
  if (method === "POST" && urgeMatch) {
    const id = decodeURIComponent(urgeMatch[1] ?? "");
    urge(db, id, (options.body ?? {}) as Record<string, unknown>);
    return undefined as T;
  }

  const commentMatch = route.match(/^\/v1\/instances\/([^/]+)\/comments$/);
  if (method === "POST" && commentMatch) {
    const id = decodeURIComponent(commentMatch[1] ?? "");
    return clone(comment(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const withdrawMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/withdraw$/);
  if (method === "POST" && withdrawMatch) {
    const id = decodeURIComponent(withdrawMatch[1] ?? "");
    return clone(
      endInstance(db, id, "withdrawn", (options.body ?? {}) as Record<string, unknown>),
    ) as T;
  }

  const cancelMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/cancel$/);
  if (method === "POST" && cancelMatch) {
    const id = decodeURIComponent(cancelMatch[1] ?? "");
    return clone(
      endInstance(db, id, "cancelled", (options.body ?? {}) as Record<string, unknown>),
    ) as T;
  }

  const addSignatoryMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/add-signatory$/);
  if (method === "POST" && addSignatoryMatch) {
    const id = decodeURIComponent(addSignatoryMatch[1] ?? "");
    return clone(addSignatory(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const removeSignatoryMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/remove-signatory$/);
  if (method === "POST" && removeSignatoryMatch) {
    const id = decodeURIComponent(removeSignatoryMatch[1] ?? "");
    return clone(removeSignatory(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const withdrawApprovalMatch = route.match(/^\/v1\/instances\/([^/]+)\/actions\/withdraw-approval$/);
  if (method === "POST" && withdrawApprovalMatch) {
    const id = decodeURIComponent(withdrawApprovalMatch[1] ?? "");
    return clone(withdrawApproval(db, id, (options.body ?? {}) as Record<string, unknown>)) as T;
  }

  const instanceTasksMatch = route.match(/^\/v1\/instances\/([^/]+)\/tasks$/);
  if (method === "GET" && instanceTasksMatch) {
    return clone(instanceTasks(db, decodeURIComponent(instanceTasksMatch[1] ?? ""))) as T;
  }

  const ccListMatch = route.match(/^\/v1\/instances\/([^/]+)\/cc$/);
  if (method === "GET" && ccListMatch) {
    return clone(ccRecipients(db, decodeURIComponent(ccListMatch[1] ?? ""))) as T;
  }

  const draftsMatch = route === "/v1/instance-drafts";
  if (method === "GET" && draftsMatch) {
    return clone(listDrafts(db)) as T;
  }
  const draftKeyMatch = route.match(/^\/v1\/instance-drafts\/([^/]+)$/);
  if (method === "PUT" && draftKeyMatch) {
    return clone(
      saveDraft(db, decodeURIComponent(draftKeyMatch[1] ?? ""), (options.body ?? {}) as Record<string, unknown>),
    ) as T;
  }
  if (method === "DELETE" && draftKeyMatch) {
    deleteDraft(db, decodeURIComponent(draftKeyMatch[1] ?? ""));
    return undefined as T;
  }
  const suspendMatch = route.match(/^\/v1\/instances\/([^/]+)\/suspend$/);
  if (method === "POST" && suspendMatch) {
    return clone(suspend(db, decodeURIComponent(suspendMatch[1] ?? ""))) as T;
  }
  const resumeMatch = route.match(/^\/v1\/instances\/([^/]+)\/resume$/);
  if (method === "POST" && resumeMatch) {
    return clone(resume(db, decodeURIComponent(resumeMatch[1] ?? ""))) as T;
  }
  const migrateMatch = route.match(/^\/v1\/instances\/([^/]+)\/migrate$/);
  if (method === "POST" && migrateMatch) {
    return clone(
      migrate(db, decodeURIComponent(migrateMatch[1] ?? ""), (options.body ?? {}) as Record<string, unknown>),
    ) as T;
  }

  throw new ApiError(404, "NOT_FOUND", `Mock 未实现的接口：${method} ${route}`);
}
