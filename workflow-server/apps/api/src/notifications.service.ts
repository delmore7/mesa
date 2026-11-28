import { Injectable } from "@nestjs/common";
import { AccessService, type Caller } from "./access.service";
import { DatabaseService } from "./database.service";
import type { ServiceResult } from "./instances.service";

interface NotificationItem {
  id: string;
  kind: "task" | "cc";
  instanceId: string;
  instanceTitle: string;
  definitionKey: string;
  nodeId: string | null;
  summary: string;
  at: string;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
  ) {}

  async list(caller: Caller): Promise<ServiceResult> {
    this.access.require(caller, "workflow.task.read");
    const tasks = await this.database.db
      .selectFrom("workflow_tasks as task")
      .innerJoin("workflow_instances as instance", (join) =>
        join
          .onRef("instance.id", "=", "task.instance_id")
          .onRef("instance.tenant_id", "=", "task.tenant_id"),
      )
      .select([
        "task.id as task_id",
        "task.instance_id as instance_id",
        "task.node_id as node_id",
        "task.created_at as created_at",
        "instance.title as title",
        "instance.definition_key as definition_key",
      ])
      .where("task.tenant_id", "=", caller.tenantId)
      .where("task.assignee_id", "=", caller.subject)
      .where("task.status", "=", "pending")
      .orderBy("task.created_at", "desc")
      .limit(20)
      .execute();

    const cc = await this.database.db
      .selectFrom("workflow_cc_recipients as cc")
      .innerJoin("workflow_instances as instance", (join) =>
        join
          .onRef("instance.id", "=", "cc.instance_id")
          .onRef("instance.tenant_id", "=", "cc.tenant_id"),
      )
      .select([
        "cc.id as cc_id",
        "cc.instance_id as instance_id",
        "cc.node_id as node_id",
        "cc.created_at as created_at",
        "instance.title as title",
        "instance.definition_key as definition_key",
      ])
      .where("cc.tenant_id", "=", caller.tenantId)
      .where("cc.user_id", "=", caller.subject)
      .where("cc.status", "=", "unread")
      .orderBy("cc.created_at", "desc")
      .limit(20)
      .execute();

    const taskCount = await this.database.db
      .selectFrom("workflow_tasks")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("assignee_id", "=", caller.subject)
      .where("status", "=", "pending")
      .executeTakeFirst();
    const ccCount = await this.database.db
      .selectFrom("workflow_cc_recipients")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("user_id", "=", caller.subject)
      .where("status", "=", "unread")
      .executeTakeFirst();

    const items: NotificationItem[] = [
      ...tasks.map((row) => ({
        id: `task:${row.task_id}`,
        kind: "task" as const,
        instanceId: row.instance_id,
        instanceTitle: row.title,
        definitionKey: row.definition_key,
        nodeId: row.node_id,
        summary: "待你审批",
        at: new Date(row.created_at).toISOString(),
      })),
      ...cc.map((row) => ({
        id: `cc:${row.cc_id}`,
        kind: "cc" as const,
        instanceId: row.instance_id,
        instanceTitle: row.title,
        definitionKey: row.definition_key,
        nodeId: row.node_id,
        summary: "抄送给你",
        at: new Date(row.created_at).toISOString(),
      })),
    ].sort((left, right) => right.at.localeCompare(left.at));

    return {
      status: 200,
      body: {
        items: items.slice(0, 20),
        unreadCount: Number(taskCount?.count ?? 0) + Number(ccCount?.count ?? 0),
      },
    };
  }
}
