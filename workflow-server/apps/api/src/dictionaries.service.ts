import { Injectable } from "@nestjs/common";
import type { Database } from "@workflow/persistence";
import { uuidv7 } from "@workflow/persistence";
import type { JsonValue } from "@workflow/engine";
import type { SqlBool, Transaction } from "kysely";
import { sql } from "kysely";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import { decodeCursor, nextCursor, readLimit } from "./common/pagination";
import { asRecord, requestHash, requiredIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { beginIdempotency } from "./idempotency";
import type { RequestMeta, ServiceResult } from "./instances.service";
import { ProviderConfigService, type ProviderKind } from "./provider-config.service";

interface DictionaryItemInput {
  key: string;
  label: string;
  value: unknown;
  parentKey: string | null;
  sort: number;
  enabled: boolean;
  extra: Record<string, unknown>;
}

const DICTIONARY_CODE_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

@Injectable()
export class DictionariesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
    private readonly providers: ProviderConfigService,
  ) {}

  async create(caller: Caller, body: unknown, meta: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.write");
    const input = asRecord(body);
    const code = requireDictionaryCode(input.code);
    const name = requireDictionaryName(input.name);
    const description = optionalDescription(input.description);
    const kind = input.kind;
    if (kind !== "local" && kind !== "http") {
      throw ApiError.badRequest("kind must be local or http");
    }
    const providerCode = optionalProviderCode(input.providerCode);
    const items = optionalItems(input.items);

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: "/v1/admin/dictionaries",
        requestHash: requestHash("POST", "/v1/admin/dictionaries", body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;

      const existing = await trx
        .selectFrom("workflow_dictionaries")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("code", "=", code)
        .executeTakeFirst();
      if (existing) {
        throw ApiError.conflict("DICTIONARY_EXISTS", `Dictionary '${code}' already exists`);
      }
      const now = new Date();
      const row = await trx
        .insertInto("workflow_dictionaries")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          code,
          name,
          description,
          kind,
          provider_code: providerCode,
          enabled: true,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (items.length > 0) {
        await trx
          .insertInto("workflow_dictionary_items")
          .values(
            items.map((item) => ({
              id: uuidv7(),
              tenant_id: caller.tenantId,
              dictionary_id: row.id,
              key: item.key,
              label: item.label,
              value: item.value as JsonValue,
              parent_key: item.parentKey,
              sort: item.sort,
              enabled: item.enabled,
              extra: item.extra as Record<string, unknown>,
            })),
          )
          .execute();
      }
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "dictionary.create",
        resourceType: "workflow_dictionary",
        resourceId: row.id,
        after: { code, kind, itemCount: items.length },
      });
      const responseBody = this.toSummary(row, items.filter((item) => item.enabled).length);
      await idempotency.complete(201, responseBody, row.id);
      return { status: 201, body: responseBody };
    });
  }

  async update(caller: Caller, code: string, body: unknown, meta: RequestMeta): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.write");
    const input = asRecord(body);
    const name = input.name === undefined ? undefined : requireDictionaryName(input.name);
    const description =
      input.description === undefined ? undefined : optionalDescription(input.description);
    const providerCode =
      input.providerCode === undefined ? undefined : optionalProviderCode(input.providerCode);
    if (name === undefined && description === undefined && providerCode === undefined) {
      throw ApiError.badRequest("At least one of name, description or providerCode is required");
    }

    return this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "PUT",
        path: `/v1/admin/dictionaries/${code}`,
        requestHash: requestHash("PUT", `/v1/admin/dictionaries/${code}`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;

      const existing = await trx
        .selectFrom("workflow_dictionaries")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("code", "=", code)
        .executeTakeFirst();
      if (!existing) throw ApiError.notFound(`Dictionary '${code}' not found`);
      const row = await trx
        .updateTable("workflow_dictionaries")
        .set({
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
          ...(providerCode === undefined ? {} : { provider_code: providerCode }),
          updated_at: new Date(),
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "dictionary.update",
        resourceType: "workflow_dictionary",
        resourceId: row.id,
        before: {
          name: existing.name,
          description: existing.description,
          providerCode: existing.provider_code,
        },
        after: { name, description, providerCode },
      });
      const count = await this.countItems(trx, row.id);
      const responseBody = this.toSummary(row, count);
      await idempotency.complete(200, responseBody, row.id);
      return { status: 200, body: responseBody };
    });
  }

  async remove(caller: Caller, code: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.write");
    return this.database.transaction(async (trx) => {
      const existing = await trx
        .selectFrom("workflow_dictionaries")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("code", "=", code)
        .executeTakeFirst();
      if (!existing) throw ApiError.notFound(`Dictionary '${code}' not found`);
      const referencing = await trx
        .selectFrom("workflow_form_versions as fv")
        .select((eb) => eb.fn.count("fv.id").as("count"))
        .where("fv.tenant_id", "=", caller.tenantId)
        .where("fv.status", "=", "published")
        .where(
          sql<SqlBool>`${sql.ref("fv.form")}::text like ${`%"dictCode":"${code}"%`}`,
        )
        .executeTakeFirst();
      if (Number(referencing?.count ?? 0) > 0) {
        throw ApiError.conflict(
          "DICTIONARY_IN_USE",
          `Dictionary '${code}' is referenced by published forms`,
        );
      }
      await trx
        .deleteFrom("workflow_dictionaries")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", existing.id)
        .execute();
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "dictionary.delete",
        resourceType: "workflow_dictionary",
        resourceId: existing.id,
        before: { code: existing.code, name: existing.name },
      });
      return { status: 204, body: null };
    });
  }

  async createItem(
    caller: Caller,
    code: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.write");
    const input = asRecord(body);
    const key = requireItemKey(input.key);
    const label = requireItemLabel(input.label);
    if (input.value === undefined) throw ApiError.badRequest("value is required");
    const value = input.value;
    const parentKey = optionalParentKey(input.parentKey);
    const sort = optionalSort(input.sort);
    const enabled = input.enabled !== false;
    const extra = optionalExtra(input.extra);

    return this.database.transaction(async (trx) => {
      const dictionary = await this.lockDictionary(trx, caller.tenantId, code);
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "POST",
        path: `/v1/admin/dictionaries/${code}/items`,
        requestHash: requestHash("POST", `/v1/admin/dictionaries/${code}/items`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;

      const duplicate = await trx
        .selectFrom("workflow_dictionary_items")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("dictionary_id", "=", dictionary.id)
        .where("key", "=", key)
        .executeTakeFirst();
      if (duplicate) {
        throw ApiError.conflict(
          "DICTIONARY_ITEM_EXISTS",
          `Dictionary item '${key}' already exists in '${code}'`,
        );
      }
      const now = new Date();
      const row = await trx
        .insertInto("workflow_dictionary_items")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          dictionary_id: dictionary.id,
          key,
          label,
          value: value as JsonValue,
          parent_key: parentKey,
          sort,
          enabled,
          extra,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "dictionary.item.create",
        resourceType: "workflow_dictionary_item",
        resourceId: row.id,
        after: { dictionary: code, key },
      });
      await this.touchDictionary(trx, dictionary.id);
      const responseBody = this.toItem(row);
      await idempotency.complete(201, responseBody, row.id);
      return { status: 201, body: responseBody };
    });
  }

  async updateItem(
    caller: Caller,
    code: string,
    itemKey: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.write");
    const input = asRecord(body);
    const label = input.label === undefined ? undefined : requireItemLabel(input.label);
    const value = input.value === undefined ? undefined : input.value;
    const parentKey =
      input.parentKey === undefined ? undefined : optionalParentKey(input.parentKey);
    const sort = input.sort === undefined ? undefined : optionalSort(input.sort);
    const enabled = input.enabled === undefined ? undefined : input.enabled !== false;
    const extra = input.extra === undefined ? undefined : optionalExtra(input.extra);
    if (
      label === undefined &&
      value === undefined &&
      parentKey === undefined &&
      sort === undefined &&
      enabled === undefined &&
      extra === undefined
    ) {
      throw ApiError.badRequest("At least one item field is required");
    }

    return this.database.transaction(async (trx) => {
      const dictionary = await this.lockDictionary(trx, caller.tenantId, code);
      const idempotency = await beginIdempotency(trx, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        method: "PUT",
        path: `/v1/admin/dictionaries/${code}/items/${itemKey}`,
        requestHash: requestHash("PUT", `/v1/admin/dictionaries/${code}/items/${itemKey}`, body),
      });
      if (idempotency.replay) return idempotency.replay as ServiceResult;

      const existing = await trx
        .selectFrom("workflow_dictionary_items")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("dictionary_id", "=", dictionary.id)
        .where("key", "=", itemKey)
        .executeTakeFirst();
      if (!existing) {
        throw ApiError.notFound(`Dictionary item '${itemKey}' not found in '${code}'`);
      }
      const row = await trx
        .updateTable("workflow_dictionary_items")
        .set({
          ...(label === undefined ? {} : { label }),
          ...(value === undefined ? {} : { value: value as JsonValue }),
          ...(parentKey === undefined ? {} : { parent_key: parentKey }),
          ...(sort === undefined ? {} : { sort }),
          ...(enabled === undefined ? {} : { enabled }),
          ...(extra === undefined ? {} : { extra: extra as Record<string, unknown> }),
          updated_at: new Date(),
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "dictionary.item.update",
        resourceType: "workflow_dictionary_item",
        resourceId: row.id,
        before: {
          label: existing.label,
          enabled: existing.enabled,
          sort: existing.sort,
        },
        after: { label, enabled, sort },
      });
      await this.touchDictionary(trx, dictionary.id);
      const responseBody = this.toItem(row);
      await idempotency.complete(200, responseBody, row.id);
      return { status: 200, body: responseBody };
    });
  }

  async removeItem(caller: Caller, code: string, itemKey: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.write");
    return this.database.transaction(async (trx) => {
      const dictionary = await this.lockDictionary(trx, caller.tenantId, code);
      const existing = await trx
        .selectFrom("workflow_dictionary_items")
        .selectAll()
        .where("tenant_id", "=", caller.tenantId)
        .where("dictionary_id", "=", dictionary.id)
        .where("key", "=", itemKey)
        .executeTakeFirst();
      if (!existing) {
        throw ApiError.notFound(`Dictionary item '${itemKey}' not found in '${code}'`);
      }
      await trx
        .deleteFrom("workflow_dictionary_items")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", existing.id)
        .execute();
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "dictionary.item.delete",
        resourceType: "workflow_dictionary_item",
        resourceId: existing.id,
        before: { dictionary: code, key: existing.key },
      });
      await this.touchDictionary(trx, dictionary.id);
      return { status: 204, body: null };
    });
  }

  private async lockDictionary(
    trx: Transaction<Database>,
    tenantId: string,
    code: string,
  ) {
    const dictionary = await trx
      .selectFrom("workflow_dictionaries")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("code", "=", code)
      .executeTakeFirst();
    if (!dictionary) throw ApiError.notFound(`Dictionary '${code}' not found`);
    return dictionary;
  }

  private async countItems(trx: Transaction<Database>, dictionaryId: string): Promise<number> {
    const count = await trx
      .selectFrom("workflow_dictionary_items")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("dictionary_id", "=", dictionaryId)
      .where("enabled", "=", true)
      .executeTakeFirst();
    return Number(count?.count ?? 0);
  }

  private async touchDictionary(trx: Transaction<Database>, dictionaryId: string): Promise<void> {
    await trx
      .updateTable("workflow_dictionaries")
      .set({ updated_at: new Date() })
      .where("id", "=", dictionaryId)
      .execute();
  }

  private toItem(row: {
    key: string;
    label: string;
    value: unknown;
    parent_key: string | null;
    sort: number;
    enabled: boolean;
    extra: Record<string, unknown>;
  }) {
    return {
      key: row.key,
      label: row.label,
      value: row.value,
      parentKey: row.parent_key,
      sort: row.sort,
      enabled: row.enabled,
      extra: row.extra,
    };
  }


  async list(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.read");
    const search = typeof query.q === "string" && query.q.length > 0 ? query.q : undefined;
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    let builder = this.database.db
      .selectFrom("workflow_dictionaries")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("enabled", "=", true);
    if (search) builder = builder.where("name", "ilike", `%${search}%`);
    const rows = await builder
      .orderBy("code")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    const counts = await this.database.db
      .selectFrom("workflow_dictionary_items")
      .select((eb) => [
        "dictionary_id",
        eb.fn.count("id").as("count"),
      ])
      .where("tenant_id", "=", caller.tenantId)
      .where("enabled", "=", true)
      .where(
        "dictionary_id",
        "in",
        pageRows.map((row) => row.id),
      )
      .groupBy("dictionary_id")
      .execute();
    const countMap = new Map(counts.map((row) => [row.dictionary_id, Number(row.count)]));
    return {
      status: 200,
      body: {
        items: pageRows.map((row) => this.toSummary(row, countMap.get(row.id) ?? 0)),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async get(caller: Caller, code: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.read");
    const row = await this.database.db
      .selectFrom("workflow_dictionaries")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("code", "=", code)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Dictionary '${code}' not found`);
    const count = await this.database.db
      .selectFrom("workflow_dictionary_items")
      .select((eb) => eb.fn.count("id").as("count"))
      .where("tenant_id", "=", caller.tenantId)
      .where("dictionary_id", "=", row.id)
      .where("enabled", "=", true)
      .executeTakeFirst();
    return {
      status: 200,
      body: this.toSummary(row, Number(count?.count ?? 0)),
    };
  }

  async items(
    caller: Caller,
    code: string,
    query: Record<string, unknown>,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.dictionary.read");
    const dictionary = await this.database.db
      .selectFrom("workflow_dictionaries")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("code", "=", code)
      .executeTakeFirst();
    if (!dictionary) throw ApiError.notFound(`Dictionary '${code}' not found`);
    const parentKey =
      typeof query.parentKey === "string" && query.parentKey.length > 0
        ? query.parentKey
        : undefined;
    const search = typeof query.q === "string" && query.q.length > 0 ? query.q : undefined;
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    if (dictionary.kind === "http") {
      const remote = await this.listHttpItems(caller.tenantId, dictionary, {
        code,
        q: search,
        parentKey: parentKey ?? undefined,
        limit,
        offset,
      });
      if (remote !== null) {
        return {
          status: 200,
          body: {
            items: remote.items,
            nextCursor: nextCursor(
              offset,
              limit,
              remote.hasMore ? remote.items.length + 1 : remote.items.length,
            ),
          },
        };
      }
    }
    let builder = this.database.db
      .selectFrom("workflow_dictionary_items")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("dictionary_id", "=", dictionary.id)
      .where("enabled", "=", true);
    if (parentKey) builder = builder.where("parent_key", "=", parentKey);
    if (search) builder = builder.where("label", "ilike", `%${search}%`);
    const rows = await builder
      .orderBy("sort")
      .orderBy("key")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    return {
      status: 200,
      body: {
        items: pageRows.map((row) => ({
          key: row.key,
          label: row.label,
          value: row.value,
          parentKey: row.parent_key,
          sort: row.sort,
          enabled: row.enabled,
          extra: row.extra,
        })),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  /**
   * Fetch items of an http-kind dictionary through its named identity provider
   * (`provider_code`). Returns null when the provider is not configured for
   * HTTP mode, so callers fall back to locally stored rows (hybrid semantics).
   */
  private async listHttpItems(
    tenantId: string,
    dictionary: { code: string; provider_code: string | null },
    options: {
      code: string;
      q?: string;
      parentKey?: string;
      limit: number;
      offset: number;
    },
  ): Promise<{ items: Array<Record<string, unknown>>; hasMore: boolean } | null> {
    const providerCode = dictionary.provider_code;
    if (!providerCode) return null;
    const view = await this.providers.getNamed(tenantId, providerCode);
    if (view.mode === "local") return null;
    const http = this.providers.build(providerCode as ProviderKind, view);
    if (!http) return null;
    try {
      const items = await http.listDictionaryItems(tenantId, dictionary.code, {
        q: options.q,
        parentKey: options.parentKey,
        limit: options.limit + 1,
        offset: options.offset,
      });
      const hasMore = items.length > options.limit;
      return {
        items: items
          .slice(0, options.limit)
          .filter((item) => item.enabled)
          .map((item) => ({
            key: item.key,
            label: item.label,
            value: item.value,
            parentKey: item.parentKey,
            sort: item.sort,
            enabled: item.enabled,
            extra: {},
          })),
        hasMore,
      };
    } catch {
      if (view.failOpen) return null;
      throw ApiError.unprocessable(
        "DICTIONARY_PROVIDER_UNAVAILABLE",
        `Dictionary provider '${providerCode}' is unavailable`,
      );
    }
  }

  private toSummary(
    row: {
      code: string;
      name: string;
      description: string | null;
      kind: string;
      provider_code: string | null;
      item_count?: number;
      updated_at: Date;
    },
    itemCount: number,
  ) {
    return {
      code: row.code,
      name: row.name,
      description: row.description,
      kind: row.kind,
      providerCode: row.provider_code,
      itemCount,
      updatedAt: requiredIso(row.updated_at),
    };
  }
}

function requireDictionaryCode(value: unknown): string {
  if (typeof value !== "string" || !DICTIONARY_CODE_PATTERN.test(value)) {
    throw ApiError.badRequest("code must match ^[a-z][a-z0-9-]{1,63}$");
  }
  return value;
}

function requireDictionaryName(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw ApiError.badRequest("name is required");
  }
  if (value.length > 120) throw ApiError.badRequest("name must be at most 120 characters");
  return value.trim();
}

function optionalDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw ApiError.badRequest("description must be a string");
  if (value.length > 2000) {
    throw ApiError.badRequest("description must be at most 2000 characters");
  }
  return value.length === 0 ? null : value;
}

function optionalProviderCode(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw ApiError.badRequest("providerCode must be a non-empty string");
  }
  return value.trim();
}

function optionalItems(value: unknown): DictionaryItemInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw ApiError.badRequest("items must be an array");
  if (value.length > 1000) throw ApiError.badRequest("items must have at most 1000 entries");
  return value.map((raw) => {
    const input = asRecord(raw);
    return {
      key: requireItemKey(input.key),
      label: requireItemLabel(input.label),
      value: input.value === undefined ? null : input.value,
      parentKey: optionalParentKey(input.parentKey),
      sort: optionalSort(input.sort),
      enabled: input.enabled !== false,
      extra: optionalExtra(input.extra),
    };
  });
}

function requireItemKey(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw ApiError.badRequest("key is required");
  }
  if (value.length > 128) throw ApiError.badRequest("key must be at most 128 characters");
  return value;
}

function requireItemLabel(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw ApiError.badRequest("label is required");
  }
  if (value.length > 200) throw ApiError.badRequest("label must be at most 200 characters");
  return value.trim();
}

function optionalParentKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw ApiError.badRequest("parentKey must be a non-empty string");
  }
  return value;
}

function optionalSort(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (!Number.isInteger(value)) throw ApiError.badRequest("sort must be an integer");
  return value as number;
}

function optionalExtra(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw ApiError.badRequest("extra must be an object");
  }
  return asRecord(value);
}
