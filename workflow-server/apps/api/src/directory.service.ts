import { Injectable } from "@nestjs/common";
import {
  PgDirectoryProvider,
  ProviderError,
  type DirectoryOrgUnit,
  type DirectoryOrgUnitNode,
  type DirectoryProvider,
  type DirectoryRole,
  type DirectoryUser,
} from "@workflow/providers";
import type { Database } from "@workflow/persistence";
import type { Kysely } from "kysely";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";
import { ProviderConfigService, type ProviderKind } from "./provider-config.service";

class DirectoryReader implements DirectoryProvider {
  constructor(
    private readonly local: PgDirectoryProvider,
    private readonly providers: ProviderConfigService,
    private readonly db: Kysely<Database> | null = null,
  ) {}

  getLocalUser(tenantId: string, userId: string): Promise<DirectoryUser | null> {
    return this.local.getUser(tenantId, userId);
  }

  getUser(tenantId: string, userId: string): Promise<DirectoryUser | null> {
    return this.route(
      tenantId,
      "user",
      async (http) => (await http.getUser(tenantId, userId)) ?? null,
      () => this.local.getUser(tenantId, userId),
    );
  }

  searchUsers(
    tenantId: string,
    query: string | undefined,
    limit: number,
    offset: number,
  ): Promise<DirectoryUser[]> {
    return this.route(
      tenantId,
      "user",
      (http) => http.searchUsers(tenantId, query ?? "", limit, offset),
      () => this.local.searchUsers(tenantId, query, limit, offset),
    );
  }

  listUsersByIds(tenantId: string, userIds: string[]): Promise<DirectoryUser[]> {
    return this.route(
      tenantId,
      "user",
      (http) => http.listUsersByIds(tenantId, userIds),
      () => this.local.listUsersByIds(tenantId, userIds),
    );
  }

  listUsersByRole(tenantId: string, roleCode: string): Promise<DirectoryUser[]> {
    return this.route(
      tenantId,
      "user",
      (http) => http.listUsersByRole(tenantId, roleCode),
      () => this.local.listUsersByRole(tenantId, roleCode),
    );
  }

  listUsersByOrgUnit(
    tenantId: string,
    orgUnitId: string,
    includeChildren: boolean,
  ): Promise<DirectoryUser[]> {
    return this.route(
      tenantId,
      "user",
      (http) => http.listUsersByOrgUnit(tenantId, orgUnitId, includeChildren),
      () => this.local.listUsersByOrgUnit(tenantId, orgUnitId, includeChildren),
    );
  }

  listRoles(tenantId: string): Promise<DirectoryRole[]> {
    return this.route(
      tenantId,
      "role",
      (http) => http.listRoles(tenantId),
      () => this.local.listRoles(tenantId),
    );
  }

  listOrgUnits(tenantId: string): Promise<DirectoryOrgUnit[]> {
    return this.route(
      tenantId,
      "orgUnit",
      (http) => http.listOrgUnits(tenantId),
      () => this.local.listOrgUnits(tenantId),
    );
  }

  listOrgUnitTree(tenantId: string): Promise<DirectoryOrgUnitNode[]> {
    return this.route(
      tenantId,
      "orgUnit",
      (http) => http.listOrgUnitTree(tenantId),
      () => this.local.listOrgUnitTree(tenantId),
    );
  }

  private async route<T>(
    tenantId: string,
    kind: ProviderKind,
    remote: (http: NonNullable<Awaited<ReturnType<ProviderConfigService["provider"]>>>) => Promise<T>,
    local: () => Promise<T>,
  ): Promise<T> {
    const view = this.db
      ? await this.providers.getFrom(this.db, tenantId, kind)
      : await this.providers.get(tenantId, kind);
    if (view.mode === "local") return local();
    const http = this.providers.build(kind, view);
    if (!http) return local();
    try {
      const value = await remote(http);
      if (view.mode === "hybrid" && Array.isArray(value) && value.length === 0) {
        return local();
      }
      return value;
    } catch (error) {
      if (view.failOpen) return local();
      throw new ApiError(
        503,
        "PROVIDER_UNAVAILABLE",
        error instanceof ProviderError ? error.message : (error as Error).message,
      );
    }
  }
}

@Injectable()
export class DirectoryService implements DirectoryProvider {
  private readonly providers: ProviderConfigService;
  private readonly database: DatabaseService;

  constructor(
    database: DatabaseService,
    providers: ProviderConfigService,
  ) {
    this.database = database;
    this.providers = providers;
  }

  private get root(): DirectoryReader {
    return new DirectoryReader(
      new PgDirectoryProvider(this.database.db),
      this.providers,
    );
  }

  withExecutor(db: Kysely<Database>): DirectoryReader {
    return new DirectoryReader(new PgDirectoryProvider(db), this.providers, db);
  }

  getLocalUser(tenantId: string, userId: string): Promise<DirectoryUser | null> {
    return this.root.getLocalUser(tenantId, userId);
  }

  getUser(tenantId: string, userId: string): Promise<DirectoryUser | null> {
    return this.root.getUser(tenantId, userId);
  }

  searchUsers(tenantId: string, query: string | undefined, limit: number, offset: number) {
    return this.root.searchUsers(tenantId, query, limit, offset);
  }

  listUsersByIds(tenantId: string, userIds: string[]) {
    return this.root.listUsersByIds(tenantId, userIds);
  }

  listUsersByRole(tenantId: string, roleCode: string) {
    return this.root.listUsersByRole(tenantId, roleCode);
  }

  listUsersByOrgUnit(tenantId: string, orgUnitId: string, includeChildren: boolean) {
    return this.root.listUsersByOrgUnit(tenantId, orgUnitId, includeChildren);
  }

  listRoles(tenantId: string) {
    return this.root.listRoles(tenantId);
  }

  listOrgUnits(tenantId: string) {
    return this.root.listOrgUnits(tenantId);
  }

  listOrgUnitTree(tenantId: string) {
    return this.root.listOrgUnitTree(tenantId);
  }
}
