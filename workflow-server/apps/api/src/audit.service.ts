import { Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import { decodeCursor, nextCursor, readLimit } from "./common/pagination";
import { toIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import type { ServiceResult } from "./instances.service";

@Injectable()
export class AuditService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
  ) {}

  async archive(
    caller: Caller,
    beforeDays: number,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.audit.archive");
    if (!Number.isInteger(beforeDays) || beforeDays < 1 || beforeDays > 3650) {
      throw ApiError.badRequest("beforeDays must be between 1 and 3650");
    }
    const cutoff = new Date(Date.now() - beforeDays * 24 * 60 * 60 * 1000);
    const archived = await this.database.transaction(async (trx) => {
      const countRow = await trx
        .selectFrom("workflow_audit_events")
        .select((eb) => eb.fn.count("id").as("count"))
        .where("tenant_id", "=", caller.tenantId)
        .where("created_at", "<", cutoff)
        .executeTakeFirst();
      const count = Number(countRow?.count ?? 0);
      if (count > 0) {
        await sql`insert into workflow_audit_archive (
          id, tenant_id, actor_id, actor_type, impersonator_id, action,
          resource_type, resource_id, outcome, before, after, ip, user_agent,
          request_id, created_at, archived_at
        )
        select id, tenant_id, actor_id, actor_type, impersonator_id, action,
          resource_type, resource_id, outcome, before, after, ip, user_agent,
          request_id, created_at, now()
        from workflow_audit_events
        where tenant_id = ${caller.tenantId} and created_at < ${cutoff}`.execute(trx);
        await trx
          .deleteFrom("workflow_audit_events")
          .where("tenant_id", "=", caller.tenantId)
          .where("created_at", "<", cutoff)
          .execute();
      }
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "audit.archive",
        resourceType: "workflow_audit",
        resourceId: caller.tenantId,
        outcome: "success",
        after: { beforeDays, cutoff: cutoff.toISOString(), archived: count },
      });
      return count;
    });
    return {
      status: 200,
      body: {
        archived,
        archivedBefore: cutoff.toISOString(),
      },
    };
  }

  async list(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.audit.read");
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);

    let builder = this.database.db
      .selectFrom("workflow_audit_events as audit")
      .leftJoin("workflow_users as actor", (join) =>
        join
          .onRef("actor.id", "=", "audit.actor_id")
          .onRef("actor.tenant_id", "=", "audit.tenant_id"),
      )
      .select([
        "audit.id",
        "audit.actor_id",
        "audit.actor_type",
        "audit.action",
        "audit.resource_type",
        "audit.resource_id",
        "audit.outcome",
        "audit.before",
        "audit.after",
        "audit.ip",
        "audit.user_agent",
        "audit.created_at",
        "actor.name as actor_name",
        "actor.avatar_url as actor_avatar_url",
      ])
      .where("audit.tenant_id", "=", caller.tenantId);

    if (typeof query.actorId === "string" && query.actorId) {
      builder = builder.where("audit.actor_id", "=", query.actorId);
    }
    if (typeof query.resourceType === "string" && query.resourceType) {
      builder = builder.where("audit.resource_type", "=", query.resourceType);
    }
    if (typeof query.resourceId === "string" && query.resourceId) {
      builder = builder.where("audit.resource_id", "=", query.resourceId);
    }
    if (typeof query.action === "string" && query.action) {
      builder = builder.where("audit.action", "=", query.action);
    }
    if (typeof query.from === "string" && query.from) {
      builder = builder.where("audit.created_at", ">=", new Date(query.from));
    }
    if (typeof query.to === "string" && query.to) {
      builder = builder.where("audit.created_at", "<=", new Date(query.to));
    }

    const rows = await builder
      .orderBy("audit.created_at", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const page = rows.slice(0, limit);

    return {
      status: 200,
      body: {
        items: page.map((row) => ({
          id: row.id,
          at: toIso(row.created_at),
          actor:
            row.actor_id && row.actor_name
              ? {
                  id: row.actor_id,
                  name: row.actor_name,
                  avatarUrl: row.actor_avatar_url,
                }
              : row.actor_id
              ? { id: row.actor_id, name: row.actor_id, avatarUrl: null }
              : null,
          action: row.action,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          outcome: row.outcome,
          ip: row.ip,
          userAgent: row.user_agent,
          detail: {
            ...(row.before ? { before: row.before } : {}),
            ...(row.after ? { after: row.after } : {}),
          },
        })),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }
}
