import { Injectable } from "@nestjs/common";
import type { Row, WorkflowInstanceEventTable, WorkflowInstanceTable, WorkflowTaskTable } from "@workflow/persistence";
import type { DirectoryUser } from "@workflow/providers";
import type { Caller } from "./access.service";
import { requiredIso, toIso } from "./common/serialization";
import type { Database } from "@workflow/persistence";
import type { Kysely } from "kysely";
import { DirectoryService } from "./directory.service";
import type { LoadedDocument } from "./documents.service";
import {
  completionCounts,
  identityRef,
  instanceAllowedActions,
  instanceSummary,
  taskCountKey,
  taskSummary,
  timelineEntry,
} from "./mappers";

@Injectable()
export class ProjectionService {
  constructor(private readonly directory: DirectoryService) {}

  async usersFor(
    tenantId: string,
    ids: Array<string | null | undefined>,
    db?: Kysely<Database>,
  ): Promise<Map<string, DirectoryUser>> {
    const unique = [
      ...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0)),
    ];
    const directory = db ? this.directory.withExecutor(db) : this.directory;
    const users = await directory.listUsersByIds(tenantId, unique);
    return new Map(users.map((user) => [user.id, user]));
  }

  async taskSummaries(
    tenantId: string,
    tasks: Row<WorkflowTaskTable>[],
    document: LoadedDocument,
    caller: Caller,
    db?: Kysely<Database>,
  ): Promise<unknown[]> {
    const counts = completionCounts(tasks);
    const users = await this.usersFor(
      tenantId,
      tasks.flatMap((task) => [task.assignee_id, task.completed_by]),
      db,
    );
    return tasks.map((task) =>
      taskSummary(task, document, users, caller, counts.get(taskCountKey(task)) ?? 0),
    );
  }

  async instanceDetail(
    tenantId: string,
    instance: Row<WorkflowInstanceTable>,
    document: LoadedDocument,
    tasks: Row<WorkflowTaskTable>[],
    caller: Caller,
    db?: Kysely<Database>,
  ): Promise<Record<string, unknown>> {
    const users = await this.usersFor(tenantId, [instance.initiator_id], db);
    return {
      ...instanceSummary(instance, document, users),
      tasks: await this.taskSummaries(tenantId, tasks, document, caller, db),
      allowedActions: instanceAllowedActions(instance, document, tasks, caller),
    };
  }

  async instanceSummaries(
    tenantId: string,
    rows: Array<{ instance: Row<WorkflowInstanceTable>; document: LoadedDocument }>,
  ): Promise<unknown[]> {
    const users = await this.usersFor(
      tenantId,
      rows.map((row) => row.instance.initiator_id),
    );
    return rows.map((row) => instanceSummary(row.instance, row.document, users));
  }

  async timelineEntries(
    tenantId: string,
    events: Row<WorkflowInstanceEventTable>[],
  ): Promise<unknown[]> {
    const users = await this.usersFor(
      tenantId,
      events.map((event) => event.actor_id),
    );
    return events.map((event) => timelineEntry(event, users));
  }

  async receipt(
    tenantId: string,
    instance: Row<WorkflowInstanceTable>,
    document: LoadedDocument,
    event: Row<WorkflowInstanceEventTable>,
    createdTasks: Row<WorkflowTaskTable>[],
    caller: Caller,
    taskId: string | null,
    db?: Kysely<Database>,
  ): Promise<Record<string, unknown>> {
    const users = await this.usersFor(tenantId, [event.actor_id, instance.initiator_id], db);
    return {
      instanceId: instance.id,
      instanceStatus: instance.status,
      taskId,
      entry: timelineEntry(event, users),
      nextTasks: await this.taskSummaries(tenantId, createdTasks, document, caller, db),
      completedAt: toIso(instance.finished_at),
    };
  }

  async taskDetail(
    tenantId: string,
    task: Row<WorkflowTaskTable>,
    instance: Row<WorkflowInstanceTable>,
    document: LoadedDocument,
    caller: Caller,
  ): Promise<Record<string, unknown>> {
    const summary = await this.taskSummaries(tenantId, [task], document, caller);
    const users = await this.usersFor(tenantId, [instance.initiator_id]);
    return {
      ...(summary[0] as Record<string, unknown>),
      instance: instanceSummary(instance, document, users),
      formKey: document.form.key,
      formVersion: document.form.version,
      allowedActions: (summary[0] as Record<string, unknown>).allowedActions,
    };
  }

  async identityFor(tenantId: string, userId: string) {
    const users = await this.usersFor(tenantId, [userId]);
    return identityRef(users.get(userId), userId);
  }

  static startedAt(instance: Row<WorkflowInstanceTable>): string {
    return requiredIso(instance.started_at);
  }
}
