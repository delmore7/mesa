import { Injectable } from "@nestjs/common";
import { uuidv7 } from "@workflow/persistence";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import { asRecord, requiredIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import type { ServiceResult } from "./instances.service";

/**
 * 实例草稿：发起人未提交的表单数据按 (tenant, user, definitionKey) 唯一暂存。
 * 发起成功后由 start 流程删除对应草稿。
 */
@Injectable()
export class InstanceDraftsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
  ) {}

  async list(caller: Caller): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.start");
    const rows = await this.database.db
      .selectFrom("workflow_instance_drafts")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("user_id", "=", caller.subject)
      .orderBy("updated_at", "desc")
      .limit(100)
      .execute();
    return {
      status: 200,
      body: {
        items: rows.map((row) => this.view(row)),
        nextCursor: null,
      },
    };
  }

  async save(caller: Caller, definitionKey: string, body: unknown): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.start");
    const input = asRecord(body);
    const data = asRecord(input.data);
    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 200) : null;
    const now = new Date();
    const row = await this.database.db
      .insertInto("workflow_instance_drafts")
      .values({
        id: uuidv7(),
        tenant_id: caller.tenantId,
        user_id: caller.subject,
        definition_key: definitionKey,
        title,
        data: data as unknown as Record<string, unknown>,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(["tenant_id", "user_id", "definition_key"]).doUpdateSet({
          title,
          data: data as unknown as Record<string, unknown>,
          updated_at: now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    return { status: 200, body: this.view(row) };
  }

  async remove(caller: Caller, definitionKey: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.instance.start");
    const result = await this.database.db
      .deleteFrom("workflow_instance_drafts")
      .where("tenant_id", "=", caller.tenantId)
      .where("user_id", "=", caller.subject)
      .where("definition_key", "=", definitionKey)
      .executeTakeFirst();
    if (Number(result.numDeletedRows ?? 0) === 0) {
      throw ApiError.notFound("Draft not found");
    }
    return { status: 204, body: null };
  }

  /** 发起成功后清掉对应草稿（幂等：不存在则忽略）。 */
  async consume(caller: Caller, definitionKey: string): Promise<void> {
    await this.database.db
      .deleteFrom("workflow_instance_drafts")
      .where("tenant_id", "=", caller.tenantId)
      .where("user_id", "=", caller.subject)
      .where("definition_key", "=", definitionKey)
      .execute();
  }

  async count(tenantId: string, userId: string): Promise<number> {
    const row = await this.database.db
      .selectFrom("workflow_instance_drafts")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", tenantId)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  private view(row: {
    id: string;
    definition_key: string;
    title: string | null;
    data: unknown;
    updated_at: Date;
  }) {
    return {
      id: row.id,
      definitionKey: row.definition_key,
      title: row.title,
      data: row.data,
      updatedAt: requiredIso(row.updated_at),
    };
  }
}
