import type { Database } from "@workflow/persistence";
import { uuidv7 } from "@workflow/persistence";
import type { Kysely, Transaction } from "kysely";
import { ApiError } from "./common/errors";

export interface IdempotencyInput {
  tenantId: string;
  key: string | null | undefined;
  method: string;
  path: string;
  requestHash: string;
}

export interface IdempotencyReplay {
  status: number;
  body: unknown;
}

export interface IdempotencySession {
  replay: IdempotencyReplay | null;
  complete: (status: number, body: unknown, resourceId?: string | null) => Promise<void>;
}

const NOOP_SESSION: IdempotencySession = {
  replay: null,
  async complete() {
    return;
  },
};

export async function beginIdempotency(
  trx: Transaction<Database>,
  input: IdempotencyInput,
): Promise<IdempotencySession> {
  const key = input.key?.trim();
  if (!key) return NOOP_SESSION;
  if (key.length < 8 || key.length > 128) {
    throw ApiError.badRequest("Idempotency-Key must be between 8 and 128 characters");
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const inserted = await trx
    .insertInto("workflow_idempotency_keys")
    .values({
      id: uuidv7(),
      tenant_id: input.tenantId,
      key,
      method: input.method.toUpperCase(),
      path: input.path,
      request_hash: input.requestHash,
      status_code: 0,
      response_body: null,
      resource_id: null,
      created_at: now,
      expires_at: expiresAt,
    })
    .onConflict((oc) => oc.columns(["tenant_id", "key"]).doNothing())
    .returning("id")
    .executeTakeFirst();

  if (!inserted) {
    const existing = await trx
      .selectFrom("workflow_idempotency_keys")
      .selectAll()
      .where("tenant_id", "=", input.tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!existing) {
      throw ApiError.conflict("IDEMPOTENCY_CONFLICT", "Idempotency key could not be reserved");
    }
    if (existing.request_hash !== input.requestHash) {
      throw ApiError.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "The Idempotency-Key was already used with a different request",
      );
    }
    if (existing.completed_at === null) {
      // 遗留占位（进程崩溃等）超过 60 秒后允许重新占用，避免永久烧掉这个 key。
      const ageMs = now.getTime() - new Date(existing.created_at).getTime();
      if (ageMs <= 60_000) {
        throw ApiError.conflict(
          "IDEMPOTENCY_IN_PROGRESS",
          "A request with this Idempotency-Key is still in progress",
        );
      }
      await trx
        .updateTable("workflow_idempotency_keys")
        .set({
          method: input.method.toUpperCase(),
          path: input.path,
          request_hash: input.requestHash,
          status_code: 0,
          response_body: null,
          resource_id: null,
          completed_at: null,
          created_at: now,
          expires_at: expiresAt,
        })
        .where("tenant_id", "=", input.tenantId)
        .where("key", "=", key)
        .execute();
      return {
        replay: null,
        async complete(status, body, resourceId = null) {
          await completeIdempotency(trx, {
            tenantId: input.tenantId,
            key,
            status,
            body,
            resourceId,
          });
        },
      };
    }
    return {
      replay: {
        status: existing.status_code,
        body: existing.response_body,
      },
      async complete() {
        return;
      },
    };
  }

  return {
    replay: null,
    async complete(status, body, resourceId = null) {
      await completeIdempotency(trx, {
        tenantId: input.tenantId,
        key,
        status,
        body,
        resourceId,
      });
    },
  };
}

/**
 * Post-commit completion for flows whose response body is read back after the
 * main transaction has committed (authoring views, timeline projections).
 */
export async function completeIdempotency(
  db: Kysely<Database>,
  input: {
    tenantId: string;
    key: string;
    status: number;
    body: unknown;
    resourceId?: string | null;
  },
): Promise<void> {
  if (!input.key) return;
  await db
    .updateTable("workflow_idempotency_keys")
    .set({
      status_code: input.status,
      response_body: (input.body ?? null) as Record<string, unknown> | null,
      resource_id: input.resourceId ?? null,
      completed_at: new Date(),
    })
    .where("tenant_id", "=", input.tenantId)
    .where("key", "=", input.key)
    .execute();
}
