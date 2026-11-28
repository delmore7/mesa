import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { addIsoDuration } from "@workflow/engine";
import type {
  Database,
  Row,
  WorkflowInstanceTable,
  WorkflowTimerTable,
} from "@workflow/persistence";
import { sql, type Kysely, type Transaction } from "kysely";
import { ActionsService } from "./actions.service";
import { DirectoryService } from "./directory.service";
import { DatabaseService } from "./database.service";
import { EngineHostService } from "./engine-host.service";
import { DocumentsService } from "./documents.service";
import { asRecord } from "./common/serialization";

interface TimeoutPayload {
  action?: "remind" | "escalate" | "autoApprove" | "autoReject" | "deliver-message";
  after?: string;
  escalateTo?: { source?: string; value?: string; field?: string } | null;
  maxReminders?: number;
  message?: string;
}

@Injectable()
export class TimerWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TimerWorkerService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly directory: DirectoryService,
    private readonly engine: EngineHostService,
    private readonly documents: DocumentsService,
    private readonly actions: ActionsService,
  ) {}

  onModuleInit(): void {
    const enabled =
      process.env.TIMER_WORKER ??
      (process.env.NODE_ENV === "production" ? "true" : "false");
    if (enabled !== "true") return;
    const interval = Number(process.env.TIMER_POLL_MS ?? 2000);
    this.timer = setInterval(() => {
      void this.drain().catch((error) => {
        this.logger.error(`timer drain failed: ${(error as Error).message}`);
      });
    }, interval);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async stats(): Promise<Record<string, number>> {
    const rows = await this.database.db
      .selectFrom("workflow_timers")
      .select(["status"])
      .execute();
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
    return counts;
  }

  /** 僵死租约回收：崩溃遗留的 processing 行按租约放回 pending。 */
  private async reapStale(): Promise<number> {
    const leaseMs = Math.max(Number(process.env.TIMER_LEASE_MS ?? 60_000), 10_000);
    const result = await sql`update workflow_timers
      set status = 'pending', locked_at = null
      where status = 'processing'
        and locked_at is not null
        and locked_at < now() - (${leaseMs}::text || ' milliseconds')::interval`.execute(this.database.db);
    return Number(result.numAffectedRows ?? 0);
  }

  async drain(): Promise<{ processed: number; fired: number; rescheduled: number; failed: number }> {
    if (this.running) return { processed: 0, fired: 0, rescheduled: 0, failed: 0 };
    this.running = true;
    try {
      await this.reapStale();
      const timers = await this.claim();
      let fired = 0;
      let rescheduled = 0;
      let failed = 0;
      for (const timer of timers) {
        const outcome = await this.process(timer);
        if (outcome === "fired") fired += 1;
        if (outcome === "rescheduled") rescheduled += 1;
        if (outcome === "failed") failed += 1;
      }
      return { processed: timers.length, fired, rescheduled, failed };
    } finally {
      this.running = false;
    }
  }

  private async claim(): Promise<Row<WorkflowTimerTable>[]> {
    // 单条原子语句 + FOR UPDATE SKIP LOCKED：多 worker 并发时各取各的批次，
    // 单机（PGlite）也不会长时间持锁阻塞 API。
    const batch = Number(process.env.TIMER_BATCH ?? 20);
    const result = await sql`with candidates as (
        select id from workflow_timers
        where status = 'pending' and fire_at <= now()
        order by fire_at
        limit ${batch}
        for update skip locked
      )
      update workflow_timers timers
      set status = 'processing', locked_at = now()
      from candidates
      where timers.id = candidates.id
      returning timers.*`.execute(this.database.db);
    return (result.rows ?? []) as unknown as Row<WorkflowTimerTable>[];
  }

  private async process(
    timer: Row<WorkflowTimerTable>,
  ): Promise<"fired" | "rescheduled" | "skipped" | "failed" | "cancelled"> {
    const payload = asRecord(timer.payload) as TimeoutPayload;
    const action = payload.action ?? "remind";
    if (action === "autoApprove" || action === "autoReject") {
      return this.applyAutoDecision(timer, action);
    }
    if (action === "deliver-message") {
      return this.deliverWaitingMessage(timer, payload.message ?? "");
    }
    try {
      return await this.database.transaction(async (trx) => {
        const instance = await trx
          .selectFrom("workflow_instances")
          .selectAll()
          .where("tenant_id", "=", timer.tenant_id)
          .where("id", "=", timer.instance_id)
          .executeTakeFirst();
        if (!instance) return this.mark(trx, timer, "cancelled", "instance missing");
        if (instance.status === "suspended") {
          // 挂起即冻结：定时器顺延一分钟重排，恢复后继续生效。
          await trx
            .updateTable("workflow_timers")
            .set({
              status: "pending",
              locked_at: null,
              fire_at: new Date(Date.now() + 60_000),
            })
            .where("tenant_id", "=", timer.tenant_id)
            .where("id", "=", timer.id)
            .execute();
          return "rescheduled";
        }
        if (instance.status !== "running") {
          return this.mark(trx, timer, "cancelled", "instance no longer running");
        }
        const task = timer.task_id
          ? await trx
              .selectFrom("workflow_tasks")
              .selectAll()
              .where("tenant_id", "=", timer.tenant_id)
              .where("id", "=", timer.task_id)
              .executeTakeFirst()
          : undefined;
        if (timer.task_id && (!task || task.status !== "pending")) {
          return this.mark(trx, timer, "cancelled", "task no longer pending");
        }

        if (action === "remind") {
          await this.engine.appendEvent(trx, instance, {
            type: "reminder",
            nodeId: timer.node_id,
            taskId: timer.task_id,
            actorType: "system",
            summary: `Reminder: ${timer.node_id} is still waiting`,
            detail: { attempt: timer.attempts + 1 },
          });
          await this.engine.enqueue(
            trx,
            timer.tenant_id,
            timer.instance_id,
            "instance.task.reminded",
            { taskId: timer.task_id, nodeId: timer.node_id },
          );
          const maxReminders = Number(payload.maxReminders ?? 3);
          const nextAttempt = timer.attempts + 1;
          const nextFire = payload.after
            ? addIsoDuration(new Date(), payload.after)
            : null;
          if (nextFire && nextAttempt < maxReminders) {
            await trx
              .updateTable("workflow_timers")
              .set({
                status: "pending",
                attempts: nextAttempt,
                fire_at: nextFire,
                last_error: null,
              })
              .where("id", "=", timer.id)
              .execute();
            return "rescheduled";
          }
          await this.mark(trx, timer, "fired", null);
          return "fired";
        }

        if (action === "escalate") {
          const target = await this.resolveEscalation(trx, instance, payload);
          if (!target) {
            return this.mark(trx, timer, "failed", "escalation target could not be resolved");
          }
          if (task?.mode === "any") {
            await trx
              .updateTable("workflow_tasks")
              .set({ status: "cancelled", updated_at: new Date() })
              .where("tenant_id", "=", timer.tenant_id)
              .where("instance_id", "=", timer.instance_id)
              .where("node_id", "=", timer.node_id)
              .where("attempt", "=", task.attempt)
              .where("status", "=", "pending")
              .where("id", "!=", task.id)
              .execute();
          }
          await trx
            .updateTable("workflow_tasks")
            .set({ assignee_id: target.id, updated_at: new Date() })
            .where("tenant_id", "=", timer.tenant_id)
            .where("id", "=", timer.task_id)
            .execute();
          await this.engine.appendEvent(trx, instance, {
            type: "escalated",
            nodeId: timer.node_id,
            taskId: timer.task_id,
            actorType: "system",
            summary: `${timer.node_id}: escalated to ${target.name}`,
            detail: { to: target.id, action: "escalate" },
          });
          await this.engine.enqueue(
            trx,
            timer.tenant_id,
            timer.instance_id,
            "instance.task.escalated",
            { taskId: timer.task_id, to: target.id, nodeId: timer.node_id },
          );
          await this.mark(trx, timer, "fired", null);
          return "fired";
        }

        return this.mark(trx, timer, "failed", `unknown timeout action ${action}`);
      });
    } catch (error) {
      await this.database.db
        .updateTable("workflow_timers")
        .set({ status: "failed", last_error: (error as Error).message })
        .where("id", "=", timer.id)
        .execute();
      return "failed";
    }
  }

  /**
   * 消息等待节点的超时自动投递：实例仍停在原 message 节点时投递本节点消息继续推进；
   * 已被外部投递/已离开则取消定时器。
   */
  private async deliverWaitingMessage(
    timer: Row<WorkflowTimerTable>,
    message: string,
  ): Promise<"fired" | "cancelled" | "failed" | "skipped" | "rescheduled"> {
    if (!message) {
      await this.markOutside(timer, "failed", "deliver-message payload missing message");
      return "failed";
    }
    try {
      return await this.database.transaction(async (trx) => {
        const instance = await trx
          .selectFrom("workflow_instances")
          .selectAll()
          .where("tenant_id", "=", timer.tenant_id)
          .where("id", "=", timer.instance_id)
          .forUpdate()
          .executeTakeFirst();
        if (!instance) {
          await this.mark(trx, timer, "cancelled", "instance missing");
          return "cancelled";
        }
        if (instance.status !== "running") {
          await this.mark(trx, timer, "cancelled", "instance no longer running");
          return "cancelled";
        }
        if (instance.current_node_id !== timer.node_id) {
          await this.mark(trx, timer, "cancelled", "instance already left the message node");
          return "cancelled";
        }
        const document = await this.documents.loadByVersionId(
          timer.tenant_id,
          instance.definition_version_id,
          trx,
        );
        const node = instance.current_node_id
          ? document.graph.node(instance.current_node_id)
          : undefined;
        if (!node || node.type !== "message") {
          await this.mark(trx, timer, "cancelled", "node is no longer a message node");
          return "cancelled";
        }
        const config = node.config as { message?: unknown };
        if (config.message !== message) {
          await this.mark(trx, timer, "cancelled", "node message name changed");
          return "cancelled";
        }
        await this.engine.appendEvent(trx, instance, {
          type: "message-received",
          nodeId: node.id,
          actorType: "system",
          summary: `Message '${message}' auto-delivered after timeout at ${node.name}`,
          detail: { message, timeout: true, nodeName: node.name },
          requestId: null,
        });
        await this.engine.advanceAfter(
          trx,
          instance,
          node.id,
          document,
          { id: instance.initiator_id, type: "system" },
          null,
        );
        await this.mark(trx, timer, "fired", null);
        return "fired";
      });
    } catch (error) {
      await this.markOutside(timer, "failed", (error as Error).message);
      return "failed";
    }
  }

  private async applyAutoDecision(
    timer: Row<WorkflowTimerTable>,
    action: "autoApprove" | "autoReject",
  ): Promise<"fired" | "failed" | "skipped"> {
    const task = timer.task_id
      ? await this.database.db
          .selectFrom("workflow_tasks")
          .selectAll()
          .where("tenant_id", "=", timer.tenant_id)
          .where("id", "=", timer.task_id)
          .executeTakeFirst()
      : undefined;
    if (!task || task.status !== "pending") {
      await this.markOutside(timer, "cancelled", "task no longer pending");
      return "skipped";
    }
    if (!task.assignee_id) {
      // 认领池任务未认领：没有可提醒/升级的对象，超时动作不适用，取消定时器。
      await this.markOutside(timer, "cancelled", "claim-pool task is unclaimed");
      return "skipped";
    }
    const user = await this.directory.getLocalUser(timer.tenant_id, task.assignee_id);
    if (!user) {
      await this.markOutside(timer, "failed", "timeout assignee not found");
      return "failed";
    }
    const caller = {
      subject: user.id,
      tenantId: timer.tenant_id,
      user,
      permissions: new Set(["workflow.instance.act"]),
      scopes: new Map(),
    };
    try {
      if (action === "autoApprove") {
        await this.actions.approve(
          caller,
          timer.instance_id,
          { taskId: task.id, opinion: "超时自动通过" },
          { requestId: null },
        );
      } else {
        await this.actions.reject(
          caller,
          timer.instance_id,
          { taskId: task.id, opinion: "超时自动驳回" },
          { requestId: null },
        );
      }
      await this.markOutside(timer, "fired", null);
      return "fired";
    } catch (error) {
      await this.markOutside(timer, "failed", (error as Error).message);
      return "failed";
    }
  }

  private async markOutside(
    timer: Row<WorkflowTimerTable>,
    status: "fired" | "cancelled" | "failed",
    error: string | null,
  ): Promise<void> {
    await this.database.db
      .updateTable("workflow_timers")
      .set({
        status,
        ...(status === "fired" ? { fired_at: new Date() } : {}),
        last_error: error,
      })
      .where("id", "=", timer.id)
      .execute();
  }

  private async resolveEscalation(
    trx: Transaction<Database>,
    instance: Row<WorkflowInstanceTable>,
    payload: TimeoutPayload,
  ): Promise<{ id: string; name: string } | null> {
    const target = payload.escalateTo;
    if (!target?.source) return null;
    if (target.source === "role" && target.value) {
      const users = await this.directory
        .withExecutor(trx)
        .listUsersByRole(instance.tenant_id, target.value);
      return users[0] ?? null;
    }
    if (target.source === "initiator") {
      const user = await this.directory.getLocalUser(instance.tenant_id, instance.initiator_id);
      return user ? { id: user.id, name: user.name } : null;
    }
    if (target.source === "formField" && target.field) {
      const value = asRecord(instance.data)[target.field];
      if (typeof value !== "string") return null;
      const user = await this.directory.getLocalUser(instance.tenant_id, value);
      return user ? { id: user.id, name: user.name } : null;
    }
    return null;
  }

  private async mark(
    trx: Transaction<Database>,
    timer: Row<WorkflowTimerTable>,
    status: "fired" | "cancelled" | "failed",
    error: string | null,
  ): Promise<"fired" | "skipped" | "failed"> {
    await trx
      .updateTable("workflow_timers")
      .set({
        status,
        ...(status === "fired" ? { fired_at: new Date() } : {}),
        last_error: error,
      })
      .where("id", "=", timer.id)
      .execute();
    if (status === "failed") return "failed";
    return status === "fired" ? "fired" : "skipped";
  }
}
