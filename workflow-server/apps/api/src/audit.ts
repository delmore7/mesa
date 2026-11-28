import { uuidv7, type Database } from "@workflow/persistence";
import type { Transaction } from "kysely";

export interface AuditInput {
  tenantId: string;
  actorId: string | null;
  actorType?: "user" | "system" | "provider";
  action: string;
  resourceType: string;
  resourceId: string;
  outcome?: "success" | "failure";
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export async function recordAudit(
  trx: Transaction<Database>,
  input: AuditInput,
): Promise<void> {
  await trx
    .insertInto("workflow_audit_events")
    .values({
      id: uuidv7(),
      tenant_id: input.tenantId,
      actor_id: input.actorId,
      actor_type: input.actorType ?? "user",
      impersonator_id: null,
      action: input.action,
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      outcome: input.outcome ?? "success",
      before: input.before ?? null,
      after: input.after ?? null,
      ip: input.ip ?? null,
      user_agent: input.userAgent ?? null,
      request_id: input.requestId ?? null,
    })
    .execute();
}
