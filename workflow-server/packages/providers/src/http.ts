import { buildOrgTree } from "./org-tree";
import type {
  DirectoryDictionaryItem,
  DirectoryOrgUnit,
  DirectoryOrgUnitNode,
  DirectoryProvider,
  DirectoryRole,
  DirectoryUser,
} from "./types";

export interface HttpProviderConfig {
  baseUrl: string;
  headers?: Record<string, string>;
  auth?:
    | { type: "none" }
    | { type: "bearer"; token: string }
    | { type: "apiKey"; headerName: string; token: string }
    | { type: "basic"; username: string; password: string };
  endpoints: {
    users: string;
    user?: string;
    roles: string;
    orgUnits: string;
    orgUnitTree?: string;
    dictionaryItems?: string;
  };
  query?: {
    q?: string;
    ids?: string;
    role?: string;
    orgUnit?: string;
    includeChildren?: string;
    limit?: string;
    offset?: string;
  };
  mapping: {
    itemsPath?: string;
    user: {
      id: string;
      name: string;
      username?: string;
      email?: string;
      mobile?: string;
      avatarUrl?: string;
      status?: string;
      roles?: string;
      orgUnits?: string;
      attributes?: string;
    };
    role: {
      id: string;
      code: string;
      name: string;
      kind?: string;
    };
    orgUnit: {
      id: string;
      name: string;
      parentId?: string;
      path?: string;
    };
    dictionaryItem?: {
      key?: string;
      label?: string;
      value?: string;
      parentKey?: string;
      sort?: string;
      enabled?: string;
    };
  };
  cacheTtlMs?: number;
  timeoutMs?: number;
  retry?: number;
  circuitBreaker?: {
    failureThreshold: number;
    resetMs: number;
  };
}

export class ProviderError extends Error {
  constructor(
    readonly code: "PROVIDER_UNAVAILABLE" | "PROVIDER_BAD_RESPONSE",
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

interface Cached {
  expiresAt: number;
  value: unknown;
}

export class HttpDirectoryProvider implements DirectoryProvider {
  private readonly cache = new Map<string, Cached>();
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retry: number;
  private readonly cacheTtlMs: number;
  private failures = 0;
  private openedAt = 0;

  constructor(private readonly config: HttpProviderConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 3000;
    this.retry = config.retry ?? 1;
    this.cacheTtlMs = config.cacheTtlMs ?? 30_000;
  }

  async getUser(tenantId: string, userId: string): Promise<DirectoryUser | null> {
    if (this.config.endpoints.user) {
      const payload = await this.request(
        this.config.endpoints.user.replace("{id}", encodeURIComponent(userId)),
      );
      const item = this.unwrapItem(payload);
      return item ? this.mapUser(item) : null;
    }
    const users = await this.listUsersByIds(tenantId, [userId]);
    return users[0] ?? null;
  }

  async listUsersByIds(tenantId: string, userIds: string[]): Promise<DirectoryUser[]> {
    if (userIds.length === 0) return [];
    const query = new URLSearchParams();
    query.set(this.config.query?.ids ?? "ids", userIds.join(","));
    return this.listUsers(query);
  }

  async listUsersByRole(tenantId: string, roleCode: string): Promise<DirectoryUser[]> {
    const query = new URLSearchParams();
    query.set(this.config.query?.role ?? "role", roleCode);
    return this.listUsers(query);
  }

  async listUsersByOrgUnit(
    tenantId: string,
    orgUnitId: string,
    includeChildren: boolean,
  ): Promise<DirectoryUser[]> {
    const query = new URLSearchParams();
    query.set(this.config.query?.orgUnit ?? "orgUnit", orgUnitId);
    query.set(this.config.query?.includeChildren ?? "includeChildren", String(includeChildren));
    return this.listUsers(query);
  }

  async searchUsers(
    tenantId: string,
    query: string,
    limit: number,
    offset: number,
  ): Promise<DirectoryUser[]> {
    const params = new URLSearchParams();
    if (query) params.set(this.config.query?.q ?? "q", query);
    params.set(this.config.query?.limit ?? "limit", String(limit));
    params.set(this.config.query?.offset ?? "offset", String(offset));
    return this.listUsers(params);
  }

  /** Call the users endpoint with caller-provided query parameters (external assignee resolution). */
  async listUsersByParams(
    tenantId: string,
    params: Record<string, string>,
  ): Promise<DirectoryUser[]> {
    return this.listUsers(new URLSearchParams(params));
  }

  async listRoles(tenantId: string): Promise<DirectoryRole[]> {
    const payload = await this.request(this.config.endpoints.roles);
    return this.unwrapItems(payload).map((item) => {
      const mapping = this.config.mapping.role;
      return {
        id: String(readPath(item, mapping.id) ?? ""),
        code: String(readPath(item, mapping.code) ?? ""),
        name: String(readPath(item, mapping.name) ?? ""),
        kind: String(readPath(item, mapping.kind ?? "kind") ?? "business") === "system"
          ? "system"
          : "business",
      };
    });
  }

  async listOrgUnits(tenantId: string): Promise<DirectoryOrgUnit[]> {
    const payload = await this.request(this.config.endpoints.orgUnits);
    return this.unwrapItems(payload).map((item) => {
      const mapping = this.config.mapping.orgUnit;
      return {
        id: String(readPath(item, mapping.id) ?? ""),
        name: String(readPath(item, mapping.name) ?? ""),
        parentId: mapping.parentId
          ? (readPath(item, mapping.parentId) as string | null | undefined) ?? null
          : null,
        path: mapping.path ? (readPath(item, mapping.path) as string | null | undefined) ?? null : null,
      };
    });
  }

  async listOrgUnitTree(tenantId: string): Promise<DirectoryOrgUnitNode[]> {
    if (!this.config.endpoints.orgUnitTree) {
      return buildOrgTree(await this.listOrgUnits(tenantId));
    }
    const payload = await this.request(this.config.endpoints.orgUnitTree);
    const mapping = this.config.mapping.orgUnit;
    const mapNodes = (items: unknown[]): DirectoryOrgUnitNode[] =>
      items.map((item) => {
        const record = item as Record<string, unknown>;
        const children = readPath(record, "children");
        return {
          id: String(readPath(record, mapping.id) ?? ""),
          name: String(readPath(record, mapping.name) ?? ""),
          parentId: mapping.parentId
            ? (readPath(record, mapping.parentId) as string | null | undefined) ?? null
            : null,
          path: mapping.path
            ? (readPath(record, mapping.path) as string | null | undefined) ?? null
            : null,
          children: Array.isArray(children) ? mapNodes(children) : [],
        };
      });
    return mapNodes(this.unwrapItems(payload));
  }

  /** Fetch dictionary items from an external dictionary source (kind=dict providers). */
  async listDictionaryItems(
    tenantId: string,
    code: string,
    options: { q?: string; parentKey?: string; limit?: number; offset?: number } = {},
  ): Promise<DirectoryDictionaryItem[]> {
    const endpoint = this.config.endpoints.dictionaryItems;
    if (!endpoint) {
      throw new ProviderError(
        "PROVIDER_BAD_RESPONSE",
        "Provider does not configure a dictionaryItems endpoint",
      );
    }
    const params = new URLSearchParams();
    params.set("code", code);
    if (options.q) params.set("q", options.q);
    if (options.parentKey) params.set("parentKey", options.parentKey);
    params.set("limit", String(options.limit ?? 100));
    params.set("offset", String(options.offset ?? 0));
    const separator = endpoint.includes("?") ? "&" : "?";
    const payload = await this.request(`${endpoint}${separator}${params.toString()}`);
    const mapping = this.config.mapping.dictionaryItem ?? {};
    return this.unwrapItems(payload).map((item) => ({
      key: String(readPath(item, mapping.key ?? "key") ?? ""),
      label: String(readPath(item, mapping.label ?? "label") ?? ""),
      value: mapping.value ? readPath(item, mapping.value) : (item.value ?? null),
      parentKey: mapping.parentKey
        ? ((readPath(item, mapping.parentKey) as string | null | undefined) ?? null)
        : ((item.parentKey as string | null | undefined) ?? null),
      sort: Number(readPath(item, mapping.sort ?? "sort") ?? 0) || 0,
      enabled: mapping.enabled
        ? (readPath(item, mapping.enabled) ?? true) !== false
        : (item.enabled ?? true) !== false,
    }));
  }

  private async listUsers(query: URLSearchParams): Promise<DirectoryUser[]> {
    const separator = this.config.endpoints.users.includes("?") ? "&" : "?";
    const url = `${this.config.endpoints.users}${separator}${query.toString()}`;
    const payload = await this.request(url);
    return this.unwrapItems(payload).map((item) => this.mapUser(item));
  }

  private mapUser(item: Record<string, unknown>): DirectoryUser {
    const mapping = this.config.mapping.user;
    const roles = readPath(item, mapping.roles ?? "");
    const orgUnits = readPath(item, mapping.orgUnits ?? "");
    const roleItems = Array.isArray(roles) ? roles : [];
    const orgItems = Array.isArray(orgUnits) ? orgUnits : [];
    return {
      id: String(readPath(item, mapping.id) ?? ""),
      username: mapping.username ? (readPath(item, mapping.username) as string | null) ?? null : null,
      name: String(readPath(item, mapping.name) ?? ""),
      email: mapping.email ? (readPath(item, mapping.email) as string | null) ?? null : null,
      mobile: mapping.mobile ? (readPath(item, mapping.mobile) as string | null) ?? null : null,
      avatarUrl: mapping.avatarUrl
        ? (readPath(item, mapping.avatarUrl) as string | null) ?? null
        : null,
      status: String(readPath(item, mapping.status ?? "status") ?? "active") === "active"
        ? "active"
        : "disabled",
      roleCodes: roleItems
        .map((role) => (typeof role === "string" ? role : String(readPath(role, "code") ?? "")))
        .filter(Boolean),
      roles: roleItems.map((role) => {
        if (typeof role === "string") {
          return { id: role, code: role, name: role, kind: "business" as const };
        }
        return {
          id: String(readPath(role, "id") ?? ""),
          code: String(readPath(role, "code") ?? ""),
          name: String(readPath(role, "name") ?? ""),
          kind: "business" as const,
        };
      }),
      orgUnits: orgItems.map((unit) => {
        if (typeof unit === "string") {
          return { id: unit, name: unit, parentId: null, path: null };
        }
        return {
          id: String(readPath(unit, "id") ?? ""),
          name: String(readPath(unit, "name") ?? ""),
          parentId: (readPath(unit, "parentId") as string | null) ?? null,
          path: (readPath(unit, "path") as string | null) ?? null,
        };
      }),
      attributes:
        (mapping.attributes ? (readPath(item, mapping.attributes) as Record<string, unknown>) : null) ??
        {},
    };
  }

  private unwrapItems(payload: unknown): Record<string, unknown>[] {
    const path = this.config.mapping.itemsPath;
    const value = path ? readPath(payload, path) : payload;
    if (Array.isArray(value)) return value as Record<string, unknown>[];
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const key of ["items", "data", "results", "list"]) {
        if (Array.isArray(record[key])) return record[key] as Record<string, unknown>[];
      }
    }
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "Provider response does not contain an item list");
  }

  private unwrapItem(payload: unknown): Record<string, unknown> | null {
    if (payload && typeof payload === "object") {
      const record = payload as Record<string, unknown>;
      for (const key of ["data", "item", "user"]) {
        if (record[key] && typeof record[key] === "object") {
          return record[key] as Record<string, unknown>;
        }
      }
      return record;
    }
    return null;
  }

  private async request(path: string): Promise<unknown> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const cached = this.cache.get(url);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (this.circuitOpen()) {
      throw new ProviderError(
        "PROVIDER_UNAVAILABLE",
        "Provider circuit is open after repeated failures",
        503,
      );
    }
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retry; attempt += 1) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        const response = await fetch(url, {
          headers: this.headers(),
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));
        if (!response.ok) {
          throw new ProviderError(
            "PROVIDER_UNAVAILABLE",
            `Provider responded ${response.status}`,
            response.status,
          );
        }
        const payload = await response.json();
        this.cache.set(url, { expiresAt: Date.now() + this.cacheTtlMs, value: payload });
        this.failures = 0;
        this.openedAt = 0;
        return payload;
      } catch (error) {
        lastError = error;
        this.recordFailure();
        if (error instanceof ProviderError && error.status && error.status < 500) break;
      }
    }
    if (lastError instanceof ProviderError) throw lastError;
    throw new ProviderError(
      "PROVIDER_UNAVAILABLE",
      `Provider request failed: ${(lastError as Error).message}`,
    );
  }

  private circuitOpen(): boolean {
    if (!this.config.circuitBreaker) return false;
    if (this.openedAt === 0) return false;
    if (Date.now() - this.openedAt >= this.config.circuitBreaker.resetMs) {
      this.openedAt = 0;
      this.failures = 0;
      return false;
    }
    return true;
  }

  private recordFailure(): void {
    const breaker = this.config.circuitBreaker;
    if (!breaker) return;
    this.failures += 1;
    if (this.failures >= breaker.failureThreshold) {
      this.openedAt = Date.now();
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(this.config.headers ?? {}),
    };
    const auth = this.config.auth;
    if (!auth || auth.type === "none") return headers;
    if (auth.type === "bearer") headers.authorization = `Bearer ${auth.token}`;
    if (auth.type === "apiKey") headers[auth.headerName] = auth.token;
    if (auth.type === "basic") {
      headers.authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
    }
    return headers;
  }
}

export function readPath(value: unknown, path: string): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
