import { Injectable } from "@nestjs/common";
import {
  addIsoDuration,
  addIsoDurationWorkdays,
  defaultIsWorkday,
} from "@workflow/engine";
import type { Database, Row, WorkflowCalendarDayTable } from "@workflow/persistence";
import { DatabaseService } from "./database.service";
import type { Transaction } from "kysely";

/**
 * 业务日历（轻量版）：按天覆盖表（workday/holiday），缺省 Mon-Fri 为工作日。
 * 定义开启 settings.businessCalendar 后，审批/消息超时的 dueAt 按本日历计算；
 * 小时级精度不处理（时长折算成工作日整天推进），纯 UTC 语义。
 */
@Injectable()
export class CalendarService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * 计算超时到期时间：businessCalendar 关闭（或缺省）时保持纯 UTC 时长语义；
   * 开启时按工作日推进并叠加租户覆盖表。
   */
  async resolveDueAt(
    trx: Transaction<Database>,
    tenantId: string,
    from: Date,
    duration: string,
    calendarEnabled: boolean,
  ): Promise<Date | null> {
    if (!calendarEnabled) return addIsoDuration(from, duration);
    const overrides = await this.loadOverrides(trx, tenantId, from, duration);
    return addIsoDurationWorkdays(from, duration, (day) => {
      const override = overrides.get(day);
      if (override === "workday") return true;
      if (override === "holiday") return false;
      return defaultIsWorkday(new Date(`${day}T00:00:00Z`));
    });
  }

  private async loadOverrides(
    trx: Transaction<Database>,
    tenantId: string,
    from: Date,
    duration: string,
  ): Promise<Map<string, Row<WorkflowCalendarDayTable>["kind"]>> {
    const ms = addIsoDuration(from, duration)?.getTime() ?? from.getTime() + 86_400_000;
    const bufferEnd = new Date(Math.max(ms, from.getTime()) + 120 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const start = from.toISOString().slice(0, 10);
    const rows = await trx
      .selectFrom("workflow_calendar_days")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("day", ">=", start)
      .where("day", "<=", bufferEnd)
      .execute();
    const map = new Map<string, Row<WorkflowCalendarDayTable>["kind"]>();
    for (const row of rows) map.set(row.day, row.kind);
    return map;
  }

  /** 管理端：按年份读取覆盖表。 */
  async listYear(
    tenantId: string,
    year: number,
  ): Promise<Array<{ day: string; kind: string }>> {
    const rows = await this.database.db
      .selectFrom("workflow_calendar_days")
      .select(["day", "kind"])
      .where("tenant_id", "=", tenantId)
      .where("day", ">=", `${year}-01-01`)
      .where("day", "<=", `${year}-12-31`)
      .orderBy("day")
      .execute();
    return rows;
  }

  /** 管理端：批量 upsert（kind=null 删除覆盖，回到缺省周末规则）。 */
  async upsert(
    tenantId: string,
    days: Array<{ day: string; kind: string | null }>,
  ): Promise<{ updated: number }> {
    return this.database.transaction(async (trx) => {
      let updated = 0;
      for (const entry of days) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.day)) {
          continue;
        }
        if (entry.kind === null) {
          await trx
            .deleteFrom("workflow_calendar_days")
            .where("tenant_id", "=", tenantId)
            .where("day", "=", entry.day)
            .execute();
          updated += 1;
          continue;
        }
        const kind = entry.kind;
        if (kind !== "workday" && kind !== "holiday") {
          continue;
        }
        await trx
          .insertInto("workflow_calendar_days")
          .values({ tenant_id: tenantId, day: entry.day, kind })
          .onConflict((oc) => oc.columns(["tenant_id", "day"]).doUpdateSet({ kind }))
          .execute();
        updated += 1;
      }
      return { updated };
    });
  }
}
