import { Injectable, Logger } from "@nestjs/common";
import { uuidv7 } from "@workflow/persistence";
import type { Row, WorkflowTriggerTable } from "@workflow/persistence";
import { AccessService, type Caller } from "./access.service";
import { verifyPayload } from "./notification-channel.service";
import { CallerResolver } from "./caller-resolver.service";
import { ApiError } from "./common/errors";
import { requiredIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { InstancesService } from "./instances.service";

type TriggerKind = "schedule" | "webhook";

interface TriggerInput {
  kind: TriggerKind;
  name: string;
  code: string | null;
  definitionKey: string;
  formData: Record<string, unknown>;
  initiatorUserId: string;
  intervalSeconds: number | null;
  secret: string | null;
  enabled: boolean;
}

/**
 * 触发器：定时 / Webhook 入站两种方式自动发起实例。
 * - schedule：worker 按 interval_seconds 轮询触发（last_fired_at + interval <= now）。
 * - webhook：POST /v1/triggers/webhook/{code}，HMAC-SHA256 验签（x-workflow-signature）。
 */
@Injectable()
export class TriggersService {
  private readonly logger = new Logger(TriggersService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
    private readonly instances: InstancesService,
    private readonly callers: CallerResolver,
  ) {}

  async list(caller: Caller): Promise<ServiceResult0> {
    this.access.require(caller, "workflow.trigger.read");
    const rows = await this.database.db
      .selectFrom("workflow_triggers")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .orderBy("created_at")
      .execute();
    return { status: 200, body: { items: rows.map((row) => this.view(row)), nextCursor: null } };
  }

  async create(caller: Caller, body: unknown): Promise<ServiceResult0> {
    this.access.require(caller, "workflow.trigger.write");
    const input = parseTrigger(body) as Required<Pick<
      TriggerInput,
      "kind" | "name" | "definitionKey" | "initiatorUserId" | "formData" | "intervalSeconds" | "secret" | "enabled"
    >> & { code: string | null };
    const now = new Date();
    const row = await this.database.db
      .insertInto("workflow_triggers")
      .values({
        id: uuidv7(),
        tenant_id: caller.tenantId,
        kind: input.kind,
        name: input.name,
        code: input.code,
        definition_key: input.definitionKey,
        form_data: input.formData as unknown as Record<string, unknown>,
        initiator_user_id: input.initiatorUserId,
        cron: null,
        interval_seconds: input.intervalSeconds,
        secret: input.secret,
        enabled: input.enabled,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { status: 201, body: this.view(row) };
  }

  async update(caller: Caller, id: string, body: unknown): Promise<ServiceResult0> {
    this.access.require(caller, "workflow.trigger.write");
    const input = parseTrigger(body, true);
    const existing = await this.row(caller.tenantId, id);
    const row = await this.database.db
      .updateTable("workflow_triggers")
      .set({
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.definitionKey ? { definition_key: input.definitionKey } : {}),
        ...(input.formData ? { form_data: input.formData as unknown as Record<string, unknown> } : {}),
        ...(input.initiatorUserId ? { initiator_user_id: input.initiatorUserId } : {}),
        ...(input.intervalSeconds !== undefined ? { interval_seconds: input.intervalSeconds } : {}),
        ...(input.secret !== undefined ? { secret: input.secret } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        updated_at: new Date(),
      })
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { status: 200, body: this.view(row) };
  }

  async remove(caller: Caller, id: string): Promise<ServiceResult0> {
    this.access.require(caller, "workflow.trigger.write");
    const result = await this.database.db
      .deleteFrom("workflow_triggers")
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (Number(result.numDeletedRows ?? 0) === 0) {
      throw ApiError.notFound("Trigger not found");
    }
    return { status: 204, body: null };
  }

  /** worker 轮询：把到期的 schedule 触发器各发起一个实例。 */
  async fireDueSchedules(): Promise<{ fired: number; failed: number }> {
    const rows = await this.database.db
      .selectFrom("workflow_triggers")
      .selectAll()
      .where("kind", "=", "schedule")
      .where("enabled", "=", true)
      .execute();
    let fired = 0;
    let failed = 0;
    for (const row of rows) {
      const interval = Number(row.interval_seconds ?? 0);
      if (interval <= 0) continue;
      const dueAt = row.last_fired_at
        ? new Date(new Date(row.last_fired_at).getTime() + interval * 1000)
        : new Date(0);
      if (dueAt > new Date()) continue;
      // 先占位再发，避免多 worker 并发重复触发。
      const claimed = await this.database.db
        .updateTable("workflow_triggers")
        .set({ last_fired_at: new Date() })
        .where("id", "=", row.id)
        .where((eb) =>
          eb.or([
            eb("last_fired_at", "is", null),
            eb("last_fired_at", "<", dueAt),
          ]),
        )
        .returning("id")
        .executeTakeFirst();
      if (!claimed) continue;
      try {
        await this.startForTrigger(row, row.form_data as Record<string, unknown>);
        fired += 1;
      } catch (error) {
        failed += 1;
        const message = (error as Error).message;
        this.logger.warn(`trigger ${row.id}: ${message}`);
        await this.database.db
          .updateTable("workflow_triggers")
          .set({ last_error: message.slice(0, 500) })
          .where("id", "=", row.id)
          .execute();
      }
    }
    return { fired, failed };
  }

  /** Webhook 入站：按 code 找启用触发器，验签后用 body.data 覆盖模板发起。 */
  async fireWebhook(code: string, rawBody: string, headers: Record<string, string>): Promise<{ instanceId: string }> {
    // 公网入口无租户上下文：code 全局匹配（唯一约束在 tenant 内，实际部署
    // 建议为 webhook code 采用全局可读前缀）。
    const row = await this.database.db
      .selectFrom("workflow_triggers")
      .selectAll()
      .where("kind", "=", "webhook")
      .where("code", "=", code)
      .where("enabled", "=", true)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound("Trigger not found");
    if (row.secret) {
      const timestamp = headers["x-workflow-timestamp"] ?? "";
      const signature = headers["x-workflow-signature"] ?? "";
      if (!timestamp || !signature || !verifyPayload(row.secret, timestamp, rawBody, signature)) {
        throw new ApiError(401, "INVALID_SIGNATURE", "Webhook signature verification failed");
      }
    }
    let overrides: Record<string, unknown> = {};
    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody) as { data?: Record<string, unknown> };
        if (parsed.data && typeof parsed.data === "object") overrides = parsed.data;
      } catch {
        // 非 JSON body 视为空覆盖
      }
    }
    const merged = { ...(row.form_data as Record<string, unknown>), ...overrides };
    const instance = await this.startForTrigger(row, merged);
    return { instanceId: instance.instanceId };
  }

  private async startForTrigger(
    row: Row<WorkflowTriggerTable>,
    formData: Record<string, unknown>,
  ): Promise<{ instanceId: string }> {
    const caller = await this.callers.resolve(row.tenant_id, row.initiator_user_id);
    const result = await this.instances.start(
      caller,
      {
        definitionKey: row.definition_key,
        formData,
        title: row.name,
        businessKey: `trigger-${row.id}-${new Date().toISOString().slice(0, 19)}`,
      },
      { requestId: null, idempotencyKey: null },
    );
    const body = result.body as { id?: string };
    return { instanceId: body.id ?? "" };
  }

  private async row(tenantId: string, id: string): Promise<Row<WorkflowTriggerTable>> {
    const row = await this.database.db
      .selectFrom("workflow_triggers")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound("Trigger not found");
    return row;
  }

  private view(row: Row<WorkflowTriggerTable>) {
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      code: row.code,
      definitionKey: row.definition_key,
      formData: row.form_data,
      initiatorUserId: row.initiator_user_id,
      intervalSeconds: row.interval_seconds,
      hasSecret: Boolean(row.secret),
      enabled: row.enabled,
      lastFiredAt: row.last_fired_at ? requiredIso(row.last_fired_at) : null,
      lastError: row.last_error,
      createdAt: requiredIso(row.created_at),
      updatedAt: requiredIso(row.updated_at),
    };
  }
}

type ServiceResult0 = { status: number; body: unknown };

function parseTrigger(body: unknown, partial = false): Partial<TriggerInput> {
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const kind = input.kind;
  if (kind !== undefined && kind !== "schedule" && kind !== "webhook") {
    throw ApiError.badRequest("kind must be schedule or webhook");
  }
  if (!partial && kind !== "schedule" && kind !== "webhook") {
    throw ApiError.badRequest("kind is required");
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!partial && !name) throw ApiError.badRequest("name is required");
  const definitionKey = typeof input.definitionKey === "string" ? input.definitionKey.trim() : "";
  if (!partial && !definitionKey) throw ApiError.badRequest("definitionKey is required");
  const initiatorUserId = typeof input.initiatorUserId === "string" ? input.initiatorUserId.trim() : "";
  if (!partial && !initiatorUserId) throw ApiError.badRequest("initiatorUserId is required");
  const formData = input.formData && typeof input.formData === "object" && !Array.isArray(input.formData)
    ? (input.formData as Record<string, unknown>)
    : partial
      ? undefined
      : {};
  const code = typeof input.code === "string" && input.code.trim() ? input.code.trim() : partial ? undefined : null;
  let intervalSeconds: number | null | undefined = partial ? undefined : null;
  if (input.intervalSeconds !== undefined) {
    const value = Number(input.intervalSeconds);
    if (!Number.isInteger(value) || value < 60 || value > 31_536_000) {
      throw ApiError.badRequest("intervalSeconds must be an integer between 60 and 31536000");
    }
    intervalSeconds = value;
  } else if (!partial && kind === "schedule") {
    throw ApiError.badRequest("schedule triggers require intervalSeconds (>= 60)");
  }
  const secret =
    input.secret === undefined
      ? partial
        ? undefined
        : kind === "webhook"
          ? null
          : null
      : typeof input.secret === "string" && input.secret.trim()
        ? input.secret.trim()
        : null;
  if (!partial && kind === "webhook" && input.code === undefined) {
    throw ApiError.badRequest("webhook triggers require code");
  }
  return {
    kind: kind as TriggerKind | undefined,
    name: name || undefined,
    code,
    definitionKey: definitionKey || undefined,
    formData,
    initiatorUserId: initiatorUserId || undefined,
    intervalSeconds,
    secret,
    enabled: input.enabled === undefined ? undefined : input.enabled !== false,
  };
}
