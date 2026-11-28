import { Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";
import type { ServiceResult } from "./instances.service";

const TERMINAL_STATUSES = ["completed", "rejected", "withdrawn", "cancelled", "failed"];

/**
 * 实例归档：把超过保留期的终态实例连同其任务/事件/抄送/分支/定时器
 * 原子迁移到 *_archive 镜像表，主表只保留在途与近期终态数据。
 */
@Injectable()
export class InstanceArchiveService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
  ) {}

  async archive(caller: Caller, body: unknown): Promise<ServiceResult> {
    this.access.require(caller, "workflow.audit.archive");
    const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const beforeDays = Number(input.beforeDays ?? 365);
    if (!Number.isInteger(beforeDays) || beforeDays < 30 || beforeDays > 3650) {
      throw ApiError.badRequest("beforeDays must be between 30 and 3650");
    }
    const cutoff = new Date(Date.now() - beforeDays * 24 * 60 * 60 * 1000);

    return this.database.transaction(async (trx) => {
      const candidates = await trx
        .selectFrom("workflow_instances")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("status", "in", TERMINAL_STATUSES)
        .where("updated_at", "<", cutoff)
        .limit(1000)
        .execute();
      let archived = 0;
      if (candidates.length > 0) {
        const ids = candidates.map((row) => row.id);
        const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
        await sql`insert into workflow_tasks_archive select * from workflow_tasks where instance_id in (${idList})`.execute(trx);
        await sql`insert into workflow_instance_events_archive select * from workflow_instance_events where instance_id in (${idList})`.execute(trx);
        await sql`insert into workflow_cc_recipients_archive select * from workflow_cc_recipients where instance_id in (${idList})`.execute(trx);
        await sql`insert into workflow_instance_branches_archive select * from workflow_instance_branches where instance_id in (${idList})`.execute(trx);
        await sql`insert into workflow_timers_archive select * from workflow_timers where instance_id in (${idList})`.execute(trx);
        await sql`insert into workflow_instances_archive select * from workflow_instances where id in (${idList})`.execute(trx);
        // 子表先删，实例最后删（外键 on delete cascade 兜底顺序）。
        await sql`delete from workflow_tasks where instance_id in (${idList})`.execute(trx);
        await sql`delete from workflow_instance_events where instance_id in (${idList})`.execute(trx);
        await sql`delete from workflow_cc_recipients where instance_id in (${idList})`.execute(trx);
        await sql`delete from workflow_instance_branches where instance_id in (${idList})`.execute(trx);
        await sql`delete from workflow_timers where instance_id in (${idList})`.execute(trx);
        await sql`delete from workflow_outbox where aggregate_type = 'workflow_instance' and aggregate_id in (${idList})`.execute(trx);
        await sql`delete from workflow_instances where id in (${idList})`.execute(trx);
        archived = ids.length;
      }
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "instance.archive",
        resourceType: "workflow_instances",
        resourceId: caller.tenantId,
        after: { archived, cutoff: cutoff.toISOString(), beforeDays },
      });
      return {
        status: 200,
        body: { archived, archivedBefore: cutoff.toISOString() },
      };
    });
  }
}
