import { createHmac, timingSafeEqual } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import type { Database, Row, WorkflowInstanceTable, WorkflowNotificationChannelTable } from "@workflow/persistence";
import { uuidv7 } from "@workflow/persistence";
import type { Transaction } from "kysely";
import { ApiError } from "./common/errors";
import { requiredIso } from "./common/serialization";
import { DatabaseService } from "./database.service";

type ChannelType = "webhook" | "feishu" | "wecom" | "dingtalk" | "email";

interface ChannelConfig {
  endpoint: string;
  headers: Record<string, string>;
  events: string[];
  template: string | null;
  to?: string | null;
  subject?: string | null;
  secret?: string | null;
  lastCheckedAt?: string | null;
  lastError?: string | null;
}

/**
 * HMAC-SHA256 请求签名：`x-workflow-signature: sha256=<hex>`，
 * 其中 hex = HMAC(secret, `${timestamp}.${body}`)。接收方在容忍时间窗口内
 * 重算比对即可验真（详见 docs/deploy.md 的回调验签示例）。
 */
export function signPayload(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export function verifyPayload(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
): boolean {
  const expected = Buffer.from(signPayload(secret, timestamp, body));
  const received = Buffer.from(signature ?? "");
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

interface ChannelInput {
  type: ChannelType;
  name: string;
  enabled: boolean;
  config: ChannelConfig;
}

@Injectable()
export class NotificationChannelService {
  private readonly logger = new Logger(NotificationChannelService.name);

  constructor(private readonly database: DatabaseService) {}

  async list(tenantId: string) {
    const rows = await this.database.db
      .selectFrom("workflow_notification_channels")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .orderBy("created_at")
      .execute();
    return rows.map((row) => this.view(row));
  }

  async create(tenantId: string, body: unknown) {
    const input = parseChannel(body);
    const now = new Date();
    const row = await this.database.db
      .insertInto("workflow_notification_channels")
      .values({
        id: uuidv7(),
        tenant_id: tenantId,
        type: input.type,
        name: input.name,
        config: input.config as unknown as Record<string, unknown>,
        enabled: input.enabled,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return this.view(row);
  }

  async update(tenantId: string, id: string, body: unknown) {
    const input = parseChannel(body);
    const existing = await this.database.db
      .selectFrom("workflow_notification_channels")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (!existing) throw ApiError.notFound("Notification channel not found");
    const config = { ...asConfig(existing.config), ...input.config };
    const row = await this.database.db
      .updateTable("workflow_notification_channels")
      .set({
        type: input.type,
        name: input.name,
        config: config as unknown as Record<string, unknown>,
        enabled: input.enabled,
        updated_at: new Date(),
      })
      .where("tenant_id", "=", tenantId)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw ApiError.notFound("Notification channel not found");
    return this.view(row);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    const result = await this.database.db
      .deleteFrom("workflow_notification_channels")
      .where("tenant_id", "=", tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (Number(result.numDeletedRows ?? 0) === 0) {
      throw ApiError.notFound("Notification channel not found");
    }
  }

  async test(tenantId: string, id: string) {
    const row = await this.database.db
      .selectFrom("workflow_notification_channels")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound("Notification channel not found");
    const config = asConfig(row.config);
    const startedAt = Date.now();
    try {
      const response = await fetch(config.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...config.headers },
        body: JSON.stringify(
          channelPayload(row.type, config, {
            event: "notification.test",
            summary: "workflow notification channel test",
            instance: { id: "00000000-0000-0000-0000-000000000000", title: "测试", definitionKey: "test" },
            nodeId: null,
            taskId: null,
            actorId: null,
            detail: {},
            at: new Date().toISOString(),
          }),
        ),
        signal: AbortSignal.timeout(5000),
      });
      const latencyMs = Date.now() - startedAt;
      const ok = response.ok;
      await this.patchConfig(row, {
        lastCheckedAt: new Date().toISOString(),
        lastError: ok ? null : `HTTP ${response.status}`,
      });
      return { ok, latencyMs, status: response.status, issues: ok ? [] : [`HTTP ${response.status}`] };
    } catch (error) {
      const message = (error as Error).message;
      await this.patchConfig(row, { lastCheckedAt: new Date().toISOString(), lastError: message });
      return { ok: false, latencyMs: Date.now() - startedAt, status: 0, issues: [message] };
    }
  }

  async dispatch(
    trx: Transaction<Database>,
    instance: Pick<Row<WorkflowInstanceTable>, "id" | "tenant_id"> & {
      title?: string | null;
      definition_key?: string | null;
    },
    eventType: string,
    input: {
      summary: string;
      nodeId?: string | null;
      taskId?: string | null;
      actorId?: string | null;
      detail?: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      const channels = await trx
        .selectFrom("workflow_notification_channels")
        .selectAll()
        .where("tenant_id", "=", instance.tenant_id)
        .where("enabled", "=", true)
        .execute();
      for (const channel of channels) {
        const config = asConfig(channel.config);
        if (!matches(config.events, eventType)) continue;
        const body = {
          event: eventType,
          summary: input.summary,
          instance: {
            id: instance.id,
            title: instance.title ?? null,
            definitionKey: instance.definition_key ?? null,
          },
          nodeId: input.nodeId ?? null,
          taskId: input.taskId ?? null,
          actorId: input.actorId ?? null,
          detail: input.detail ?? {},
          at: new Date().toISOString(),
        };
        await trx
          .insertInto("workflow_outbox")
          .values({
            id: uuidv7(),
            tenant_id: instance.tenant_id,
            aggregate_type: "workflow_instance",
            aggregate_id: instance.id,
            event_type: "notification.dispatch",
            payload: {
              notification: {
                channelId: channel.id,
                channelType: channel.type,
                name: channel.name,
                endpoint: config.endpoint,
                headers: config.headers,
                template: config.template,
                to: config.to ?? null,
                subject: config.subject ?? null,
                secret: config.secret ?? null,
                body,
                text: renderTemplate(config.template, body),
              },
            },
            status: "pending",
            attempts: 0,
            available_at: new Date(),
          })
          .execute();
      }
    } catch (error) {
      this.logger.warn(`notification dispatch failed: ${(error as Error).message}`);
    }
  }

  private async patchConfig(
    row: Row<WorkflowNotificationChannelTable>,
    patch: Partial<ChannelConfig>,
  ): Promise<void> {
    const config = { ...asConfig(row.config), ...patch };
    await this.database.db
      .updateTable("workflow_notification_channels")
      .set({ config: config as unknown as Record<string, unknown>, updated_at: new Date() })
      .where("id", "=", row.id)
      .execute();
  }

  private view(row: Row<WorkflowNotificationChannelTable>) {
    const config = asConfig(row.config);
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      endpoint: config.endpoint,
      headers: config.headers,
      events: config.events,
      enabled: row.enabled,
      template: config.template,
      to: config.to ?? null,
      subject: config.subject ?? null,
      hasSecret: Boolean(config.secret),
      lastCheckedAt: config.lastCheckedAt ?? null,
      lastError: config.lastError ?? null,
      createdAt: requiredIso(row.created_at),
      updatedAt: requiredIso(row.updated_at),
    };
  }
}

function parseChannel(body: unknown): ChannelInput {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const endpoint = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  const type = typeof input.type === "string" ? input.type : "webhook";
  if (!["webhook", "feishu", "wecom", "dingtalk", "email"].includes(type)) {
    throw ApiError.badRequest("type must be webhook, feishu, wecom, dingtalk or email");
  }
  if (!name) throw ApiError.badRequest("name is required");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw ApiError.badRequest("endpoint must be an absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw ApiError.badRequest("endpoint must use http(s)");
  }
  if (process.env.NODE_ENV === "production" && process.env.NOTIFICATION_ALLOW_PRIVATE !== "true") {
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
      throw ApiError.badRequest("private notification endpoints are blocked in production");
    }
  }
  const headers = input.headers && typeof input.headers === "object" ? input.headers : {};
  const normalizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === "string") normalizedHeaders[key] = value;
  }
  const events = Array.isArray(input.events)
    ? input.events.filter((item): item is string => typeof item === "string" && item.length > 0)
    : ["*"];
  const template = typeof input.template === "string" && input.template.trim()
    ? input.template.slice(0, 4000)
    : null;
  const to = typeof input.to === "string" && input.to.trim() ? input.to.trim() : null;
  const secret = typeof input.secret === "string" && input.secret.trim() ? input.secret.trim() : null;
  if (type === "email" && !to) {
    throw ApiError.badRequest("email channels require to");
  }
  const subject = typeof input.subject === "string" && input.subject.trim()
    ? input.subject.slice(0, 200)
    : null;
  return {
    type: type as ChannelType,
    name,
    enabled: input.enabled !== false,
    config: {
      endpoint,
      headers: normalizedHeaders,
      events: events.length > 0 ? events : ["*"],
      template,
      to,
      subject,
      secret,
    },
  };
}

function asConfig(value: unknown): ChannelConfig {
  const config = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const headers: Record<string, string> = {};
  if (config.headers && typeof config.headers === "object") {
    for (const [key, item] of Object.entries(config.headers as Record<string, unknown>)) {
      if (typeof item === "string") headers[key] = item;
    }
  }
  return {
    endpoint: typeof config.endpoint === "string" ? config.endpoint : "",
    headers,
    events: Array.isArray(config.events)
      ? config.events.filter((item): item is string => typeof item === "string")
      : ["*"],
    template: typeof config.template === "string" ? config.template : null,
    to: typeof config.to === "string" ? config.to : null,
    subject: typeof config.subject === "string" ? config.subject : null,
    secret: typeof config.secret === "string" ? config.secret : null,
    lastCheckedAt: typeof config.lastCheckedAt === "string" ? config.lastCheckedAt : null,
    lastError: typeof config.lastError === "string" ? config.lastError : null,
  };
}

function channelPayload(
  type: string,
  config: ChannelConfig,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const text = renderTemplate(config.template, body as Record<string, any>) ??
    String(body.summary ?? body.event ?? "workflow notification");
  if (type === "feishu") return { msg_type: "text", content: { text } };
  if (type === "wecom") return { msgtype: "text", text: { content: text } };
  if (type === "dingtalk") return { msgtype: "text", text: { content: text } };
  if (type === "email") {
    return {
      to: config.to,
      subject: config.subject || `Workflow · ${String(body.event ?? "")}`,
      text,
      ...body,
    };
  }
  return { ...body, text };
}

function matches(events: string[], eventType: string): boolean {
  return events.includes("*") || events.includes(eventType);
}

function renderTemplate(template: string | null, body: Record<string, any>): string | null {
  if (!template) return null;
  return template
    .replace(/\{\{event\}\}/g, String(body.event ?? ""))
    .replace(/\{\{summary\}\}/g, String(body.summary ?? ""))
    .replace(/\{\{instance\.id\}\}/g, String(body.instance?.id ?? ""))
    .replace(/\{\{instance\.title\}\}/g, String(body.instance?.title ?? ""))
    .replace(/\{\{instance\.definitionKey\}\}/g, String(body.instance?.definitionKey ?? ""))
    .replace(/\{\{nodeId\}\}/g, String(body.nodeId ?? ""))
    .replace(/\{\{taskId\}\}/g, String(body.taskId ?? ""))
    .replace(/\{\{at\}\}/g, String(body.at ?? ""));
}
