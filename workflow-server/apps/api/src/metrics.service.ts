import { Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "./common/errors";
import { AccessService, type Caller } from "./access.service";
import { DatabaseService } from "./database.service";
import type { ServiceResult } from "./instances.service";

@Injectable()
export class MetricsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
  ) {}

  /**
   * 节点级运行指标：按定义聚合任务的 pending/overdue 数与已完成任务的平均/
   * 最大停留时长（秒），支撑「哪个环节最堵 / SLA 违约」类问题。
   */
  async nodeMetrics(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.provider.read");
    const definitionKey = typeof query.definitionKey === "string" && query.definitionKey
      ? query.definitionKey
      : undefined;
    const from = typeof query.from === "string" && query.from ? new Date(query.from) : null;
    const to = typeof query.to === "string" && query.to ? new Date(query.to) : null;
    if (from && Number.isNaN(from.getTime())) throw ApiError.badRequest("from must be an ISO date-time");
    if (to && Number.isNaN(to.getTime())) throw ApiError.badRequest("to must be an ISO date-time");

    const conditions = [sql`t.tenant_id = ${caller.tenantId}`];
    if (definitionKey) conditions.push(sql`i.definition_key = ${definitionKey}`);
    if (from) conditions.push(sql`t.created_at >= ${from.toISOString()}`);
    if (to) conditions.push(sql`t.created_at < ${to.toISOString()}`);
    const where = sql.join(conditions, sql` and `);

    const rows = await sql`
      select
        t.node_id,
        count(*) filter (where t.status = 'pending') as pending,
        count(*) filter (where t.status = 'pending' and t.due_at is not null and t.due_at < now()) as overdue,
        count(*) filter (where t.status in ('approved','rejected')) as acted,
        coalesce(avg(extract(epoch from (t.completed_at - t.created_at)))
          filter (where t.status in ('approved','rejected') and t.completed_at is not null), 0) as avg_seconds,
        coalesce(max(extract(epoch from (t.completed_at - t.created_at)))
          filter (where t.status in ('approved','rejected') and t.completed_at is not null), 0) as max_seconds
      from workflow_tasks t
      join workflow_instances i on i.id = t.instance_id and i.tenant_id = t.tenant_id
      where ${where}
      group by t.node_id
      order by pending desc, t.node_id`.execute(this.database.db);

    const items = (rows.rows ?? []).map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        nodeId: String(row.node_id ?? ""),
        nodeName: String(row.node_id ?? ""),
        pending: Number(row.pending ?? 0),
        overdue: Number(row.overdue ?? 0),
        acted: Number(row.acted ?? 0),
        avgSeconds: Math.round(Number(row.avg_seconds ?? 0)),
        maxSeconds: Math.round(Number(row.max_seconds ?? 0)),
      };
    });
    return { status: 200, body: { items } };
  }

  async overview(caller: Caller): Promise<ServiceResult> {
    this.access.require(caller, "workflow.provider.read");
    const now = new Date();
    const cutoff = new Date(now);
    cutoff.setUTCHours(0, 0, 0, 0);
    cutoff.setUTCDate(cutoff.getUTCDate() - 13);

    const instances = await this.database.db
      .selectFrom("workflow_instances")
      .select(["status", "started_at", "finished_at"])
      .where("tenant_id", "=", caller.tenantId)
      .execute();
    const byStatus: Record<string, number> = {};
    const series = new Map<string, { started: number; completed: number }>();
    for (let index = 0; index < 14; index += 1) {
      const day = new Date(cutoff.getTime() + index * 24 * 60 * 60 * 1000);
      series.set(dayKey(day), { started: 0, completed: 0 });
    }
    for (const instance of instances) {
      byStatus[instance.status] = (byStatus[instance.status] ?? 0) + 1;
      if (instance.started_at) {
        const key = dayKey(new Date(instance.started_at));
        const bucket = series.get(key);
        if (bucket) bucket.started += 1;
      }
      if (instance.finished_at) {
        const key = dayKey(new Date(instance.finished_at));
        const bucket = series.get(key);
        if (bucket) bucket.completed += 1;
      }
    }

    const taskCount = await this.database.db
      .selectFrom("workflow_tasks")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    const definitions = await this.database.db
      .selectFrom("workflow_definitions")
      .select(["status"])
      .where("tenant_id", "=", caller.tenantId)
      .execute();
    const forms = await this.database.db
      .selectFrom("workflow_forms")
      .select(["status"])
      .where("tenant_id", "=", caller.tenantId)
      .execute();
    const channels = await this.database.db
      .selectFrom("workflow_notification_channels")
      .select(["enabled"])
      .where("tenant_id", "=", caller.tenantId)
      .execute();
    const outboxRows = await this.database.db
      .selectFrom("workflow_outbox")
      .select(["status"])
      .where("tenant_id", "=", caller.tenantId)
      .execute();
    const timerRows = await this.database.db
      .selectFrom("workflow_timers")
      .select(["status"])
      .where("tenant_id", "=", caller.tenantId)
      .execute();

    return {
      status: 200,
      body: {
        generatedAt: now.toISOString(),
        instances: {
          total: instances.length,
          byStatus,
          running: byStatus.running ?? 0,
          completed: byStatus.completed ?? 0,
          rejected: byStatus.rejected ?? 0,
        },
        tasks: { pending: Number(taskCount?.count ?? 0) },
        definitions: {
          total: definitions.length,
          published: definitions.filter((item) => item.status === "published").length,
        },
        forms: {
          total: forms.length,
          published: forms.filter((item) => item.status === "published").length,
        },
        channels: {
          total: channels.length,
          enabled: channels.filter((item) => item.enabled).length,
        },
        outbox: countByStatus(outboxRows),
        timers: countByStatus(timerRows),
        series: [...series.entries()].map(([date, value]) => ({
          date,
          started: value.started,
          completed: value.completed,
        })),
      },
    };
  }
}

function countByStatus(rows: Array<{ status: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}
