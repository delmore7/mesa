import type {
  ApprovalConfig,
  WorkflowDefinition,
  WorkflowNode,
} from "@workflow/engine";
import type { Row, WorkflowInstanceEventTable, WorkflowInstanceTable, WorkflowTaskTable } from "@workflow/persistence";
import type { DirectoryOrgUnit, DirectoryRole, DirectoryUser } from "@workflow/providers";
import type { Caller } from "./access.service";
import type { LoadedDocument } from "./documents.service";
import { requiredIso, toIso } from "./common/serialization";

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

export function identityRef(user: DirectoryUser | null | undefined, fallbackId?: string) {
  if (!user) {
    const id = fallbackId ?? "unknown";
    return { id, name: id, avatarUrl: null };
  }
  return {
    id: user.id,
    name: user.name,
    avatarUrl: user.avatarUrl ?? null,
  };
}

export function roleSummary(role: DirectoryRole) {
  return {
    id: role.id,
    code: role.code,
    name: role.name,
    type: role.kind,
  };
}

export function orgUnitRef(unit: DirectoryOrgUnit) {
  return { id: unit.id, name: unit.name };
}

export function nodeName(definition: WorkflowDefinition, nodeId: string | null): string | null {
  if (!nodeId) return null;
  return definition.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;
}

export function findNode(definition: WorkflowDefinition, nodeId: string): WorkflowNode | undefined {
  return definition.nodes.find((node) => node.id === nodeId);
}

export function approvalConfig(
  definition: WorkflowDefinition,
  nodeId: string,
): ApprovalConfig | undefined {
  const node = findNode(definition, nodeId);
  return node?.type === "approval" ? (node.config as ApprovalConfig) : undefined;
}

export function taskAllowedActions(
  config: ApprovalConfig | undefined,
  task: Row<WorkflowTaskTable>,
  callerId: string,
  canAct: boolean,
): ActionKind[] {
  const actions: ActionKind[] = [];
  if (!canAct || task.status !== "pending" || task.assignee_id !== callerId) return actions;
  const operations = config?.operations ?? {};
  if (operations.approve !== false) actions.push("approve");
  if (operations.reject !== false) actions.push("reject");
  if (operations.transfer) actions.push("transfer");
  if (operations.addSignatory) actions.push("add-signatory");
  if (operations.removeSignatory) actions.push("remove-signatory");
  return actions;
}

export function instanceAllowedActions(
  instance: Row<WorkflowInstanceTable>,
  document: LoadedDocument,
  tasks: Row<WorkflowTaskTable>[],
  caller: Caller,
): ActionKind[] {
  const actions = new Set<ActionKind>();
  const canAct = caller.permissions.has("workflow.instance.act");
  for (const task of tasks) {
    for (const action of taskAllowedActions(
      approvalConfig(document.definition, task.node_id),
      task,
      caller.subject,
      canAct,
    )) {
      actions.add(action);
    }
  }
  if (instance.status === "running") {
    const isInitiator = instance.initiator_id === caller.subject;
    if (isInitiator) {
      const settings = document.definition.settings ?? {};
      if (settings.allowWithdraw !== false && settings.withdrawPolicy !== "never") {
        actions.add("withdraw");
      }
    }
    const isAdmin = caller.scopes.get("workflow.instance") === "all";
    if ((isInitiator || isAdmin) && caller.permissions.has("workflow.instance.cancel")) {
      actions.add("cancel");
    }
    if (caller.permissions.has("workflow.instance.suspend")) {
      actions.add("suspend");
    }
    if (caller.permissions.has("workflow.instance.migrate")) {
      actions.add("migrate");
    }
  }
  if (instance.status === "suspended") {
    if (caller.permissions.has("workflow.instance.suspend")) {
      actions.add("resume");
    }
    if (caller.permissions.has("workflow.instance.migrate")) {
      actions.add("migrate");
    }
  }
  return [...actions];
}

export function instanceSummary(
  instance: Row<WorkflowInstanceTable>,
  document: LoadedDocument,
  users: Map<string, DirectoryUser>,
) {
  return {
    id: instance.id,
    businessKey: instance.business_key,
    title: instance.title,
    definitionKey: instance.definition_key,
    definitionVersion: document.definition.version,
    formKey: document.form.key,
    formVersion: document.form.version,
    status: instance.status,
    applicant: identityRef(users.get(instance.initiator_id), instance.initiator_id),
    currentNodeId: instance.current_node_id,
    currentNodeName: nodeName(document.definition, instance.current_node_id),
    startedAt: requiredIso(instance.started_at),
    updatedAt: requiredIso(instance.updated_at),
    completedAt: toIso(instance.finished_at),
  };
}

export function taskSummary(
  task: Row<WorkflowTaskTable>,
  document: LoadedDocument,
  users: Map<string, DirectoryUser>,
  caller: Caller,
  completed: number,
) {
  const assignment = (task.assignment ?? {}) as Record<string, unknown>;
  const total = Number(assignment.total ?? 1) || 1;
  return {
    id: task.id,
    instanceId: task.instance_id,
    nodeId: task.node_id,
    nodeName: nodeName(document.definition, task.node_id) ?? task.node_id,
    status: task.status,
    mode: task.mode,
    total,
    completed,
    assignee: task.assignee_id
      ? identityRef(users.get(task.assignee_id), task.assignee_id)
      : null,
    candidateGroup: task.candidate_group,
    createdAt: requiredIso(task.created_at),
    claimedAt: toIso(task.claimed_at),
    dueAt: toIso(task.due_at),
    actedAt: toIso(task.completed_at),
    actedBy: task.completed_by
      ? identityRef(users.get(task.completed_by), task.completed_by)
      : null,
    opinion: task.opinion,
    allowedActions: taskAllowedActions(
      approvalConfig(document.definition, task.node_id),
      task,
      caller.subject,
      caller.permissions.has("workflow.instance.act"),
    ),
  };
}

export function timelineEntry(
  event: Row<WorkflowInstanceEventTable>,
  users: Map<string, DirectoryUser>,
) {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  return {
    id: event.id,
    instanceId: event.instance_id,
    at: requiredIso(event.created_at),
    type: event.type,
    actor: event.actor_id
      ? identityRef(users.get(event.actor_id), event.actor_id)
      : undefined,
    nodeId: event.node_id,
    taskId: event.task_id,
    summary: typeof payload.summary === "string" ? payload.summary : event.type,
    detail:
      payload.detail && typeof payload.detail === "object"
        ? (payload.detail as Record<string, unknown>)
        : undefined,
  };
}

export function completionCounts(tasks: Row<WorkflowTaskTable>[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.status !== "approved") continue;
    const key = `${task.node_id}:${task.attempt}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function taskCountKey(task: Row<WorkflowTaskTable>): string {
  return `${task.node_id}:${task.attempt}`;
}
