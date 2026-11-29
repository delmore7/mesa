import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { uuidv7, type Database, type Row, type WorkflowOutboxTable } from "@workflow/persistence";
import { sql } from "kysely";
import { signPayload } from "./notification-channel.service";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";
import { DocumentsService } from "./documents.service";
import { EngineHostService } from "./engine-host.service";

const MAX_ATTEMPTS = 5;
const CLAIM_ATTEMPT_LIMIT = 10;

@Injectable()
export class OutboxWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxWorkerService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly pollMs = Number(process.env.OUTBOX_POLL_MS ?? 2000);
  private readonly batch = Number(process.env.OUTBOX_BATCH ?? 20);
  private readonly webhookUrl = process.env.OUTBOX_WEBHOOK_URL;

  constructor(
    private readonly database: DatabaseService,
    private readonly documents: DocumentsService,
    private readonly engine: EngineHostService,
  ) {}

  onModuleInit(): void {
    const enabled =
      process.env.OUTBOX_WORKER ??
      (process.env.NODE_ENV === "production" ? "true" : "false");
    if (enabled !== "true") return;
    this.timer = setInterval(() => void this.drain().catch((error) => {
      this.logger.error(`outbox drain failed: ${(error as Error).message}`);
    }), this.pollMs);
    this.timer.unref?.();
    void this.drain().catch(() => undefined);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async stats(): Promise<Record<string, number>> {
    const rows = await this.database.db
      .selectFrom("workflow_outbox")
      .select(["status"])
      .execute();
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
    return counts;
  }

  /** 运维动作：把 dead 信件重新排队（attempts 归零，回到 pending）。 */
  async requeue(rowId: string): Promise<{ id: string; status: string }> {
    const row = await this.database.db
      .updateTable("workflow_outbox")
      .set({
        status: "pending",
        attempts: 0,
        available_at: new Date(),
        locked_by: null,
        locked_at: null,
        last_error: null,
      })
      .where("id", "=", rowId)
      .returning(["id", "status"])
      .executeTakeFirst();
    if (!row) throw ApiError.notFound("Outbox entry not found");
    return row;
  }

  /**
   * 僵死租约回收：claim 后进程崩溃会留下 status=processing 的行，
   * claim（只捞 pending/failed）与 requeue（需要人工拿 id）都够不到。
   * 每轮 drain 先把超过租约的 processing 行放回 pending。
   */
  private async reapStale(): Promise<number> {
    const leaseMs = Math.max(Number(process.env.OUTBOX_LEASE_MS ?? 60_000), 10_000);
    const result = await sql`update workflow_outbox
      set status = 'pending', locked_by = null, locked_at = null
      where status = 'processing'
        and locked_at is not null
        and locked_at < now() - (${leaseMs}::text || ' milliseconds')::interval`.execute(this.database.db);
    return Number(result.numAffectedRows ?? 0);
  }

  async drain(): Promise<{ processed: number; sent: number; failed: number }> {
    if (this.running) return { processed: 0, sent: 0, failed: 0 };
    this.running = true;
    try {
      await this.reapStale();
      const rows = await this.claim();
      let sent = 0;
      let failed = 0;
      for (const row of rows) {
        const result = await this.deliver(row);
        if (result.ok) {
          sent += 1;
          await this.markSent(row);
        } else {
          failed += 1;
          await this.markFailed(row, result.error ?? "delivery failed");
        }
      }
      return { processed: rows.length, sent, failed };
    } finally {
      this.running = false;
    }
  }

  private async claim(): Promise<Row<WorkflowOutboxTable>[]> {
    // Single atomic statement: FOR UPDATE SKIP LOCKED lets multiple worker
    // processes claim disjoint batches without a held transaction, so it stays
    // safe on PGlite's single connection as well.
    const result = await sql`with candidates as (
        select id from workflow_outbox
        where status in ('pending', 'failed')
          and attempts < ${CLAIM_ATTEMPT_LIMIT}
          and available_at <= now()
        order by created_at
        limit ${this.batch}
        for update skip locked
      )
      update workflow_outbox outbox
      set status = 'processing', locked_by = ${process.pid.toString()}, locked_at = now()
      from candidates
      where outbox.id = candidates.id
      returning outbox.*`.execute(this.database.db);
    return (result.rows ?? []) as unknown as Row<WorkflowOutboxTable>[];
  }

  private async deliver(
    row: Row<WorkflowOutboxTable>,
  ): Promise<{ ok: boolean; error?: string }> {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    if (row.event_type === "integration.dispatch" && payload.integration) {
      return this.deliverIntegration(row, payload.integration as Record<string, unknown>);
    }
    if (row.event_type === "notification.dispatch" && payload.notification) {
      return this.deliverNotification(row, payload.notification as Record<string, unknown>);
    }
    if (!this.webhookUrl) return { ok: true };
    const envelope = {
      id: row.id,
      tenantId: row.tenant_id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      payload: row.payload,
      occurredAt: row.created_at,
    };
    try {
      const bodyText = JSON.stringify(envelope);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-workflow-event": row.event_type,
        "x-workflow-delivery": row.id,
      };
      const webhookSecret = process.env.OUTBOX_WEBHOOK_SECRET;
      if (webhookSecret) {
        const timestamp = Math.floor(Date.now() / 1000).toString();
        headers["x-workflow-timestamp"] = timestamp;
        headers["x-workflow-signature"] = signPayload(webhookSecret, timestamp, bodyText);
        headers["x-workflow-envelope-version"] = "1";
      }
      const response = await fetch(this.webhookUrl, {
        method: "POST",
        headers,
        body: bodyText,
        signal: AbortSignal.timeout(Number(process.env.OUTBOX_TIMEOUT_MS ?? 5000)),
      });
      if (!response.ok) {
        const error = `webhook responded ${response.status}`;
        this.logger.warn(`outbox ${row.id}: ${error}`);
        return { ok: false, error };
      }
      return { ok: true };
    } catch (error) {
      const message = (error as Error).message;
      this.logger.warn(`outbox ${row.id}: ${message}`);
      return { ok: false, error: message };
    }
  }

  private async deliverNotification(
    row: Row<WorkflowOutboxTable>,
    notification: Record<string, unknown>,
  ): Promise<{ ok: boolean; error?: string }> {
    const endpoint = String(notification.endpoint ?? "");
    if (!endpoint) return { ok: false, error: "notification endpoint is missing" };
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return { ok: false, error: "notification endpoint must use http(s)" };
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const [key, value] of Object.entries(
        (notification.headers ?? {}) as Record<string, unknown>,
      )) {
        if (typeof value === "string") headers[key] = value;
      }
      const base = (notification.body ?? {}) as Record<string, unknown>;
      const type = String(notification.channelType ?? "webhook");
      const text = String(notification.text ?? base.summary ?? base.event ?? "workflow notification");
      let payload: Record<string, unknown>;
      if (type === "feishu") {
        payload = { msg_type: "text", content: { text } };
      } else if (type === "wecom") {
        payload = { msgtype: "text", text: { content: text } };
      } else if (type === "dingtalk") {
        payload = { msgtype: "text", text: { content: text } };
      } else if (type === "email") {
        payload = {
          to: notification.to ?? null,
          subject: notification.subject ?? `Workflow · ${String(base.event ?? "")}`,
          text,
          ...base,
        };
      } else {
        payload = { ...base, text };
      }
      const bodyText = JSON.stringify(payload);
      const secret = typeof notification.secret === "string" ? notification.secret : "";
      if (secret) {
        const timestamp = Math.floor(Date.now() / 1000).toString();
        headers["x-workflow-timestamp"] = timestamp;
        headers["x-workflow-signature"] = signPayload(secret, timestamp, bodyText);
      }
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: bodyText,
        signal: AbortSignal.timeout(Number(process.env.OUTBOX_TIMEOUT_MS ?? 5000)),
      });
      if (!response.ok) {
        const error = `notification responded ${response.status}`;
        this.logger.warn(`outbox ${row.id}: ${error}`);
        return { ok: false, error };
      }
      return { ok: true };
    } catch (error) {
      const message = (error as Error).message;
      this.logger.warn(`outbox ${row.id}: ${message}`);
      return { ok: false, error: message };
    }
  }

  private async deliverIntegration(
    row: Row<WorkflowOutboxTable>,
    integration: Record<string, unknown>,
  ): Promise<{ ok: boolean; error?: string }> {
    const channel = String(integration.channel ?? "http");
    if (channel === "event") return { ok: true };
    const endpoint = String(integration.endpoint ?? "");
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return { ok: false, error: "integration endpoint must use http(s)" };
      }
      if (process.env.NODE_ENV === "production" && process.env.INTEGRATION_ALLOW_PRIVATE !== "true") {
        const host = url.hostname.toLowerCase();
        if (
          host === "localhost" ||
          host === "::1" ||
          host.endsWith(".local") ||
          host.startsWith("127.") ||
          host.startsWith("10.") ||
          host.startsWith("192.168.") ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host)
        ) {
          return { ok: false, error: "private integration endpoints are blocked" };
        }
      }
      const method = String(integration.method ?? "POST").toUpperCase();
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        (integration.headers ?? {}) as Record<string, unknown>,
      )) {
        if (typeof value === "string") headers[key] = value;
      }
      const body = integration.body;
      if (method !== "GET" && body !== undefined && !headers["content-type"]) {
        headers["content-type"] = "application/json";
      }
      const timeoutMs = Number(integration.timeoutMs ?? 10000);
      const response = await fetch(endpoint, {
        method,
        headers,
        ...(method === "GET" || body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(Math.min(Math.max(timeoutMs, 100), 120_000)),
      });
      if (!response.ok) {
        const error = `integration responded ${response.status}`;
        this.logger.warn(`outbox ${row.id}: ${error}`);
        return { ok: false, error };
      }
      // 捕获响应体供 responseMapping 回写（截断防超载）。
      try {
        const text = await response.text();
        const captured = text.length > 0 && text.length <= 262_144 ? JSON.parse(text) : null;
        await this.database.db
          .updateTable("workflow_outbox")
          .set({ payload: { ...(row.payload ?? {}), __response: captured } })
          .where("id", "=", row.id)
          .execute();
        row.payload = { ...(row.payload ?? {}), __response: captured };
      } catch {
        // 非 JSON 响应：忽略回写
      }
      return { ok: true };
    } catch (error) {
      const message = (error as Error).message;
      this.logger.warn(`outbox ${row.id}: ${message}`);
      return { ok: false, error: message };
    }
  }

  private async markSent(row: Row<WorkflowOutboxTable>): Promise<void> {
    await this.database.db
      .updateTable("workflow_outbox")
      .set({
        status: "sent",
        sent_at: new Date(),
        locked_by: null,
        locked_at: null,
        last_error: null,
      })
      .where("id", "=", row.id)
      .execute();
    if (row.event_type === "integration.dispatch") {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const integration = payload.integration as Record<string, unknown> | undefined;
      const response = payload.__response;
      if (integration && response !== undefined) {
        await this.writeIntegrationResponse(row, integration, response);
      }
    }
    if (row.event_type === "integration.dispatch") {
      const integration = ((row.payload ?? {}) as Record<string, unknown>).integration as
        | Record<string, unknown>
        | undefined;
      if (integration?.waitForDelivery === true) {
        await this.resumeIntegration(row, integration);
      }
    }
  }

  private async markFailed(
    row: Row<WorkflowOutboxTable>,
    error: string,
  ): Promise<void> {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const integration = payload.integration as Record<string, unknown> | undefined;
    const attempts = row.attempts + 1;
    const maxAttempts = integration
      ? Number((integration.retry as Record<string, unknown> | undefined)?.maxAttempts ?? 3)
      : MAX_ATTEMPTS;
    if (attempts >= maxAttempts) {
      if (integration?.onError === "fail") {
        await this.failInstance(row, error);
      }
      // 重试耗尽 → dead 终态；不再被 claim 捞起，由运维介入处理。
      await this.database.db
        .updateTable("workflow_outbox")
        .set({
          status: "dead",
          attempts: CLAIM_ATTEMPT_LIMIT,
          locked_by: null,
          locked_at: null,
          last_error: error,
        })
        .where("id", "=", row.id)
        .execute();
      if (integration?.onError === "skip") {
        await this.resumeIntegration(row, integration);
      }
      return;
    }
    const configuredBackoff = integration
      ? Number((integration.retry as Record<string, unknown> | undefined)?.backoffMs ?? 1000)
      : 1000;
    const backoffMs = Math.max(configuredBackoff, Math.min(60_000, 2 ** attempts * 1000));
    await this.database.db
      .updateTable("workflow_outbox")
      .set({
        status: "failed",
        attempts,
        available_at: new Date(Date.now() + backoffMs),
        locked_by: null,
        locked_at: null,
        last_error: error,
      })
      .where("id", "=", row.id)
      .execute();
  }

  private async resumeIntegration(
    row: Row<WorkflowOutboxTable>,
    integration: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.database.transaction(async (trx) => {
        const instance = await trx
          .selectFrom("workflow_instances")
          .selectAll()
          .where("tenant_id", "=", row.tenant_id)
          .where("id", "=", row.aggregate_id)
          .forUpdate()
          .executeTakeFirst();
        if (!instance || instance.status !== "running") return;
        const nodeId = String(integration.nodeId ?? "");
        const branchId = integration.branchId ? String(integration.branchId) : null;
        if (!nodeId) return;
        if (branchId) {
          const branch = await trx
            .selectFrom("workflow_instance_branches")
            .select(["status", "current_node_id"])
            .where("tenant_id", "=", row.tenant_id)
            .where("id", "=", branchId)
            .executeTakeFirst();
          if (!branch || branch.status !== "active" || branch.current_node_id !== nodeId) return;
        } else if (instance.current_node_id !== nodeId) {
          return;
        }
        const document = await this.documents.loadByVersionId(
          row.tenant_id,
          instance.definition_version_id,
          trx,
        );
        await this.engine.advanceAfter(
          trx,
          instance,
          nodeId,
          document,
          { id: null, type: "system" },
          null,
          branchId,
        );
      });
    } catch (error) {
      this.logger.error(`outbox ${row.id}: resume failed: ${(error as Error).message}`);
    }
  }

  private async failInstance(row: Row<WorkflowOutboxTable>, error: string): Promise<void> {
    await this.database.transaction(async (trx) => {
      const instance = await trx
        .selectFrom("workflow_instances")
        .selectAll()
        .where("tenant_id", "=", row.tenant_id)
        .where("id", "=", row.aggregate_id)
        .executeTakeFirst();
      if (!instance || instance.status !== "running") return;
      const now = new Date();
      await trx
        .updateTable("workflow_instances")
        .set({
          status: "failed",
          finished_at: now,
          updated_at: now,
          revision: instance.revision + 1,
        })
        .where("tenant_id", "=", row.tenant_id)
        .where("id", "=", instance.id)
        .execute();
      instance.status = "failed";
      // J4-3：终态事件出进程——集成失败重试耗尽 → instance.failed（reason 进 payload 可辨因）
      await this.engine.enqueue(trx, instance.tenant_id, instance.id, "instance.failed", {
        reason: error,
        definitionVersionId: instance.definition_version_id,
      });
      await this.engine.onChildTerminal(trx, instance, "failed");
      await trx
        .updateTable("workflow_tasks")
        .set({ status: "cancelled", updated_at: now })
        .where("tenant_id", "=", row.tenant_id)
        .where("instance_id", "=", instance.id)
        .where("status", "=", "pending")
        .execute();
      await trx
        .updateTable("workflow_instance_branches")
        .set({ status: "cancelled", updated_at: now })
        .where("tenant_id", "=", row.tenant_id)
        .where("instance_id", "=", instance.id)
        .where("status", "in", ["active", "arrived"])
        .execute();
      const sequenceRow = await trx
        .selectFrom("workflow_instance_events")
        .select((eb) => eb.fn.max("sequence").as("sequence"))
        .where("tenant_id", "=", row.tenant_id)
        .where("instance_id", "=", instance.id)
        .executeTakeFirst();
      await trx
        .insertInto("workflow_instance_events")
        .values({
          id: uuidv7(),
          tenant_id: row.tenant_id,
          instance_id: instance.id,
          sequence: Number(sequenceRow?.sequence ?? 0) + 1,
          type: "integration-failed",
          node_id: null,
          task_id: null,
          actor_id: null,
          actor_type: "system",
          payload: {
            summary: "Integration delivery failed",
            detail: { error, outboxId: row.id },
          },
          created_at: now,
        })
        .execute();
    });
  }

  /** responseMapping：把集成响应写入实例数据字段。 */
  private async writeIntegrationResponse(
    row: Row<WorkflowOutboxTable>,
    integration: Record<string, unknown>,
    response: unknown,
  ): Promise<void> {
    const mapping = integration.responseMapping as { field?: string; pointer?: string } | undefined;
    const field = mapping?.field;
    if (!field) return;
    let value: unknown = response;
    if (mapping.pointer) {
      let current: unknown = response;
      for (const segment of mapping.pointer.replace(/^\//, "").split("/")) {
        if (current === null || typeof current !== "object") {
          current = undefined;
          break;
        }
        current = (current as Record<string, unknown>)[segment];
      }
      value = current;
    }
    try {
      await this.database.transaction(async (trx) => {
        const instance = await trx
          .selectFrom("workflow_instances")
          .selectAll()
          .where("tenant_id", "=", row.tenant_id)
          .where("id", "=", row.aggregate_id)
          .forUpdate()
          .executeTakeFirst();
        if (!instance) return;
        const data = { ...(instance.data ?? {}), [field]: value };
        await trx
          .updateTable("workflow_instances")
          .set({ data, updated_at: new Date(), revision: instance.revision + 1 })
          .where("tenant_id", "=", row.tenant_id)
          .where("id", "=", instance.id)
          .execute();
      });
    } catch (error) {
      this.logger.warn(`outbox ${row.id}: response write-back failed: ${(error as Error).message}`);
    }
  }
}
