import { Injectable } from "@nestjs/common";
import { HttpDirectoryProvider, ProviderError } from "@workflow/providers";
import type { Database, Row, WorkflowIdentityProviderTable } from "@workflow/persistence";
import type { Kysely } from "kysely";
import { ApiError } from "./common/errors";
import { recordAudit } from "./audit";
import { requestHash } from "./common/serialization";
import { requiredIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { beginIdempotency } from "./idempotency";
import type { RequestMeta } from "./instances.service";

export type ProviderKind = "user" | "role" | "orgUnit" | "dict";
const KINDS: ProviderKind[] = ["user", "role", "orgUnit", "dict"];

interface HttpSettings {
  url: string;
  headers?: Record<string, string>;
  auth?: {
    type: "none" | "bearer" | "basic" | "apiKey";
    secretRef?: string | null;
    headerName?: string | null;
    username?: string | null;
  };
  query?: Record<string, string>;
  mapping?: Record<string, string>;
  retry?: { maxAttempts?: number; backoffMs?: number };
  circuitBreaker?: { failureThreshold?: number; resetMs?: number };
  endpoints?: {
    users?: string;
    user?: string;
    roles?: string;
    orgUnits?: string;
    dictionaryItems?: string;
  };
}

interface StoredConfig {
  mode: "local" | "http" | "hybrid";
  http?: HttpSettings;
  cache?: { ttlSeconds?: number };
  timeoutMs?: number;
  failOpen?: boolean;
}

export interface ProviderView {
  kind: ProviderKind;
  mode: "local" | "http" | "hybrid";
  http?: HttpSettings;
  cache: { ttlSeconds: number };
  timeoutMs: number;
  failOpen: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

interface CachedProvider {
  provider: HttpDirectoryProvider;
  failOpen: boolean;
  expiresAt: number;
}

@Injectable()
export class ProviderConfigService {
  private readonly cache = new Map<string, CachedProvider>();

  constructor(private readonly database: DatabaseService) {}

  async list(tenantId: string): Promise<ProviderView[]> {
    const rows = await this.rows(tenantId);
    return KINDS.map((kind) => this.view(kind, rows.find((row) => row.name === kind)));
  }

  async get(tenantId: string, kind: ProviderKind): Promise<ProviderView> {
    return this.getFrom(this.database.db, tenantId, kind);
  }

  async getFrom(
    db: Kysely<Database>,
    tenantId: string,
    kind: ProviderKind,
  ): Promise<ProviderView> {
    const row = await db
      .selectFrom("workflow_identity_providers")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("name", "=", kind)
      .executeTakeFirst();
    return this.view(kind, row);
  }

  /**
   * Named provider lookup for external assignee resolution: any row keyed by an
   * arbitrary code (contract `assignee.provider`), not limited to the four
   * directory kinds shown by the admin API.
   */
  async getNamed(tenantId: string, name: string): Promise<ProviderView> {
    const row = await this.database.db
      .selectFrom("workflow_identity_providers")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("name", "=", name)
      .executeTakeFirst();
    return this.view(name as ProviderKind, row);
  }

  async upsert(
    tenantId: string,
    kind: ProviderKind,
    body: unknown,
    actorId: string | null = null,
    meta?: RequestMeta,
  ): Promise<ProviderView> {
    const input = parseConfig(kind, body);
    const now = new Date();
    const config = {
      mode: input.mode,
      ...(input.http ? { http: input.http } : {}),
      cache: input.cache,
      timeoutMs: input.timeoutMs,
      failOpen: input.failOpen,
    };
    const result = await this.database.transaction(async (trx) => {
      const idempotency = await beginIdempotency(trx, {
        tenantId,
        key: meta?.idempotencyKey,
        method: "PUT",
        path: `/v1/admin/providers/${encodeURIComponent(kind)}`,
        requestHash: requestHash("PUT", `/v1/admin/providers/${encodeURIComponent(kind)}`, body),
      });
      if (idempotency.replay) return idempotency.replay as unknown as ProviderView;

      const existing = await this.row(tenantId, kind);
      let row: Row<WorkflowIdentityProviderTable>;
      if (existing) {
        row = (await trx
          .updateTable("workflow_identity_providers")
          .set({ type: input.mode, config, updated_at: now, status: "active" })
          .where("tenant_id", "=", tenantId)
          .where("id", "=", existing.id)
          .returningAll()
          .executeTakeFirstOrThrow());
      } else {
        row = (await trx
          .insertInto("workflow_identity_providers")
          .values({
            id: crypto.randomUUID(),
            tenant_id: tenantId,
            name: kind,
            type: input.mode,
            config,
            status: "active",
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow());
      }
      await recordAudit(trx, {
        tenantId,
        actorId,
        action: "provider.update",
        resourceType: "workflow_provider",
        resourceId: kind,
        after: { mode: input.mode },
      });
      const view = this.view(kind, row);
      await idempotency.complete(200, view, kind);
      return view;
    });
    this.invalidate(kind);
    return result;
  }

  async test(
    tenantId: string,
    kind: ProviderKind,
    actorId: string | null = null,
  ): Promise<{
    ok: boolean;
    latencyMs: number;
    checkedAt: string;
    issues: string[];
    sample?: Record<string, unknown>;
  }> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const view = await this.get(tenantId, kind);
    const provider = await this.provider(tenantId, kind);
    if (!provider) {
      return {
        ok: true,
        latencyMs: 0,
        checkedAt,
        issues: [],
        sample: { mode: "local" },
      };
    }
    try {
      // dict providers are probed against their dictionary endpoint when one is
      // configured; the directory kinds (and legacy dict configs) probe roles.
      const dictionaryEndpoint =
        kind === "dict" ? view.http?.endpoints?.dictionaryItems : undefined;
      const sample = dictionaryEndpoint
        ? await (async () => {
            const items = await provider.listDictionaryItems(tenantId, "probe", { limit: 1 });
            return { dictionaryItemCount: items.length } as Record<string, unknown>;
          })()
        : await (async () => {
            const roles = await provider.listRoles(tenantId);
            return { roleCount: roles.length, roles: roles.slice(0, 3) } as Record<string, unknown>;
          })();
      const latencyMs = Date.now() - startedAt;
      await this.markChecked(tenantId, kind, null);
      await this.database.transaction(async (trx) => {
        await recordAudit(trx, {
          tenantId,
          actorId,
          action: "provider.test",
          resourceType: "workflow_provider",
          resourceId: kind,
          outcome: "success",
        });
      });
      return {
        ok: true,
        latencyMs,
        checkedAt,
        issues: [],
        sample,
      };
    } catch (error) {
      const message =
        error instanceof ProviderError ? error.message : (error as Error).message;
      const latencyMs = Date.now() - startedAt;
      await this.markChecked(tenantId, kind, message);
      await this.database.transaction(async (trx) => {
        await recordAudit(trx, {
          tenantId,
          actorId,
          action: "provider.test",
          resourceType: "workflow_provider",
          resourceId: kind,
          outcome: "failure",
        });
      });
      return { ok: false, latencyMs, checkedAt, issues: [message] };
    }
  }

  async provider(
    tenantId: string,
    kind: ProviderKind,
  ): Promise<HttpDirectoryProvider | null> {
    const view = await this.get(tenantId, kind);
    return this.build(kind, view);
  }

  build(
    kind: ProviderKind,
    view: ProviderView,
  ): HttpDirectoryProvider | null {
    if (view.mode === "local" || !view.http?.url) return null;
    const key = `${kind}:${view.updatedAt}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.provider;
    const provider = new HttpDirectoryProvider({
      baseUrl: view.http.url,
      headers: view.http.headers,
      auth: this.auth(view.http),
      endpoints: {
        users: view.http.endpoints?.users ?? "/users",
        user: view.http.endpoints?.user ?? "/users/{id}",
        roles: view.http.endpoints?.roles ?? "/roles",
        orgUnits: view.http.endpoints?.orgUnits ?? "/org-units",
        ...(view.http.endpoints?.dictionaryItems
          ? { dictionaryItems: view.http.endpoints.dictionaryItems }
          : {}),
      },
      query: view.http.query,
      mapping: {
        user: {
          id: view.http.mapping?.id ?? "id",
          name: view.http.mapping?.name ?? "name",
          username: view.http.mapping?.username ?? "username",
          email: view.http.mapping?.email ?? "email",
          mobile: view.http.mapping?.mobile ?? "mobile",
          avatarUrl: view.http.mapping?.avatarUrl ?? "avatarUrl",
          status: view.http.mapping?.status ?? "status",
          roles: view.http.mapping?.roles ?? "roles",
          orgUnits: view.http.mapping?.orgUnits ?? "orgUnits",
          attributes: view.http.mapping?.attributes ?? "attributes",
        },
        role: { id: "id", code: "code", name: "name", kind: "kind" },
        orgUnit: { id: "id", name: "name", parentId: "parentId", path: "path" },
      },
      cacheTtlMs: view.cache.ttlSeconds * 1000,
      timeoutMs: view.timeoutMs,
      retry: Math.max(0, (view.http.retry?.maxAttempts ?? 1) - 1),
      ...(view.http.circuitBreaker
        ? {
            circuitBreaker: {
              failureThreshold: Math.min(
                Math.max(view.http.circuitBreaker.failureThreshold ?? 5, 1),
                100,
              ),
              resetMs: Math.min(
                Math.max(view.http.circuitBreaker.resetMs ?? 30_000, 1000),
                600_000,
              ),
            },
          }
        : {}),
    });
    this.cache.set(key, {
      provider,
      failOpen: view.failOpen,
      expiresAt: Date.now() + 30_000,
    });
    return provider;
  }

  failOpen(tenantId: string, kind: ProviderKind, row: Row<WorkflowIdentityProviderTable> | undefined): boolean {
    return this.view(kind, row).failOpen;
  }

  private invalidate(kind: ProviderKind): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${kind}:`)) this.cache.delete(key);
    }
  }

  private auth(http: HttpSettings) {
    const auth = http.auth;
    if (!auth || auth.type === "none") return { type: "none" as const };
    const secret = resolveSecret(auth.secretRef);
    if (auth.type === "bearer") {
      if (!secret) throw ApiError.unprocessable("PROVIDER_SECRET_MISSING", "Bearer token secret is missing");
      return { type: "bearer" as const, token: secret };
    }
    if (auth.type === "apiKey") {
      if (!secret) throw ApiError.unprocessable("PROVIDER_SECRET_MISSING", "API key secret is missing");
      return {
        type: "apiKey" as const,
        headerName: auth.headerName ?? "x-api-key",
        token: secret,
      };
    }
    if (!auth.username || !secret) {
      throw ApiError.unprocessable("PROVIDER_SECRET_MISSING", "Basic auth username/secret is missing");
    }
    return { type: "basic" as const, username: auth.username, password: secret };
  }

  private view(
    kind: ProviderKind,
    row: Row<WorkflowIdentityProviderTable> | undefined,
  ): ProviderView {
    const config = (row?.config ?? {}) as unknown as StoredConfig;
    return {
      kind,
      mode: (row?.type as ProviderView["mode"]) ?? config.mode ?? "local",
      ...(config.http ? { http: config.http } : {}),
      cache: { ttlSeconds: config.cache?.ttlSeconds ?? 30 },
      timeoutMs: config.timeoutMs ?? 3000,
      failOpen: config.failOpen ?? true,
      lastCheckedAt: row?.last_checked_at ? requiredIso(row.last_checked_at) : null,
      lastError: row?.last_error ?? null,
      updatedAt: requiredIso(row?.updated_at ?? new Date(0)),
    };
  }

  private async rows(tenantId: string): Promise<Row<WorkflowIdentityProviderTable>[]> {
    return this.database.db
      .selectFrom("workflow_identity_providers")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("name", "in", KINDS)
      .execute();
  }

  private async row(
    tenantId: string,
    kind: ProviderKind,
  ): Promise<Row<WorkflowIdentityProviderTable> | undefined> {
    return this.database.db
      .selectFrom("workflow_identity_providers")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("name", "=", kind)
      .executeTakeFirst();
  }

  private async markChecked(
    tenantId: string,
    kind: ProviderKind,
    error: string | null,
  ): Promise<void> {
    await this.database.db
      .updateTable("workflow_identity_providers")
      .set({ last_checked_at: new Date(), last_error: error })
      .where("tenant_id", "=", tenantId)
      .where("name", "=", kind)
      .execute();
  }
}

function parseConfig(kind: ProviderKind, body: unknown): Required<Pick<StoredConfig, "mode" | "cache" | "timeoutMs" | "failOpen">> & { http?: HttpSettings } {
  const input = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const mode = input.mode;
  if (mode !== "local" && mode !== "http" && mode !== "hybrid") {
    throw ApiError.badRequest("mode must be local, http or hybrid");
  }
  if (mode !== "local") {
    const http = input.http;
    if (!http || typeof http !== "object") {
      throw ApiError.badRequest("http configuration is required");
    }
    const settings = http as HttpSettings;
    if (typeof settings.url !== "string" || !/^https?:\/\//.test(settings.url)) {
      throw ApiError.badRequest("http.url must be an http(s) URL");
    }
  }
  const cache = (input.cache ?? {}) as { ttlSeconds?: number };
  const ttl = Number(cache.ttlSeconds ?? 30);
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > 86400) {
    throw ApiError.badRequest("cache.ttlSeconds must be between 0 and 86400");
  }
  const timeoutMs = Number(input.timeoutMs ?? 3000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) {
    throw ApiError.badRequest("timeoutMs must be between 100 and 30000");
  }
  return {
    mode,
    ...(input.http ? { http: input.http as HttpSettings } : {}),
    cache: { ttlSeconds: ttl },
    timeoutMs,
    failOpen: input.failOpen !== false,
  };
}

function resolveSecret(ref: string | null | undefined): string | undefined {
  if (!ref) return undefined;
  const name = ref.startsWith("env:") ? ref.slice(4) : ref;
  return process.env[name];
}
