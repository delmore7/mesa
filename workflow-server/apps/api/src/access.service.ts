import { Injectable } from "@nestjs/common";
import type { Row, WorkflowInstanceTable } from "@workflow/persistence";
import type { DirectoryUser } from "@workflow/providers";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";

export type ContractScope = "self" | "department" | "departmentAndChildren" | "all";

export interface Caller {
  subject: string;
  tenantId: string;
  user: DirectoryUser;
  permissions: Set<string>;
  scopes: Map<string, ContractScope>;
}

const SCOPE_RANK: Record<string, number> = {
  self: 1,
  own_org: 2,
  own_org_subtree: 3,
  tenant: 4,
  custom: 1,
};

const CONTRACT_SCOPE: Record<string, ContractScope> = {
  self: "self",
  own_org: "department",
  own_org_subtree: "departmentAndChildren",
  tenant: "all",
  custom: "self",
};

export interface LoadedPermissions {
  permissions: Set<string>;
  scopes: Map<string, ContractScope>;
}

@Injectable()
export class AccessService {
  constructor(private readonly database: DatabaseService) {}

  async loadPermissions(tenantId: string, userId: string): Promise<LoadedPermissions> {
    const rows = await this.database.db
      .selectFrom("workflow_user_roles")
      .innerJoin("workflow_role_permissions", (join) =>
        join
          .onRef("workflow_role_permissions.role_id", "=", "workflow_user_roles.role_id")
          .onRef("workflow_role_permissions.tenant_id", "=", "workflow_user_roles.tenant_id"),
      )
      .innerJoin(
        "workflow_permissions",
        "workflow_permissions.code",
        "workflow_role_permissions.permission_code",
      )
      .select([
        "workflow_role_permissions.permission_code as code",
        "workflow_role_permissions.data_scope as data_scope",
        "workflow_permissions.resource as resource",
      ])
      .where("workflow_user_roles.tenant_id", "=", tenantId)
      .where("workflow_user_roles.user_id", "=", userId)
      .execute();

    return this.aggregatePermissions(rows);
  }

  async loadPermissionsForRoleCodes(
    tenantId: string,
    roleCodes: string[],
  ): Promise<LoadedPermissions> {
    if (roleCodes.length === 0) {
      return { permissions: new Set(), scopes: new Map() };
    }
    const rows = await this.database.db
      .selectFrom("workflow_roles")
      .innerJoin("workflow_role_permissions", (join) =>
        join
          .onRef("workflow_role_permissions.role_id", "=", "workflow_roles.id")
          .onRef("workflow_role_permissions.tenant_id", "=", "workflow_roles.tenant_id"),
      )
      .innerJoin(
        "workflow_permissions",
        "workflow_permissions.code",
        "workflow_role_permissions.permission_code",
      )
      .select([
        "workflow_role_permissions.permission_code as code",
        "workflow_role_permissions.data_scope as data_scope",
        "workflow_permissions.resource as resource",
      ])
      .where("workflow_roles.tenant_id", "=", tenantId)
      .where("workflow_roles.code", "in", roleCodes)
      .execute();
    return this.aggregatePermissions(rows);
  }

  mergePermissions(
    base: LoadedPermissions,
    extra: LoadedPermissions,
  ): LoadedPermissions {
    const permissions = new Set([...base.permissions, ...extra.permissions]);
    const scopes = new Map(base.scopes);
    const rank: Record<ContractScope, number> = {
      self: 1,
      department: 2,
      departmentAndChildren: 3,
      all: 4,
    };
    for (const [resource, scope] of extra.scopes) {
      const current = scopes.get(resource);
      if (!current || rank[scope] > rank[current]) scopes.set(resource, scope);
    }
    return { permissions, scopes };
  }

  private aggregatePermissions(
    rows: Array<{ code: string; data_scope: string; resource: string }>,
  ): LoadedPermissions {
    const permissions = new Set<string>();
    const scopes = new Map<string, ContractScope>();
    const rawRanks = new Map<string, number>();
    for (const row of rows) {
      permissions.add(row.code);
      const rank = SCOPE_RANK[row.data_scope] ?? 1;
      const previous = rawRanks.get(row.resource) ?? 0;
      if (rank > previous) {
        rawRanks.set(row.resource, rank);
        scopes.set(row.resource, CONTRACT_SCOPE[row.data_scope] ?? "self");
      }
    }
    return { permissions, scopes };
  }

  require(caller: Caller, permission: string): void {
    if (!caller.permissions.has(permission)) {
      throw ApiError.forbidden(`Missing permission '${permission}'`);
    }
  }

  hasTenantScope(caller: Caller, resource: string): boolean {
    return caller.scopes.get(resource) === "all";
  }

  requireTenantScope(caller: Caller, resource: string, permission: string): void {
    this.require(caller, permission);
    if (!this.hasTenantScope(caller, resource)) {
      throw ApiError.forbidden(`Permission '${permission}' requires tenant scope`);
    }
  }

  async assertInstanceVisible(
    caller: Caller,
    instance: Row<WorkflowInstanceTable>,
  ): Promise<void> {
    this.require(caller, "workflow.instance.read");
    if (instance.tenant_id !== caller.tenantId) throw ApiError.notFound();
    if (this.hasTenantScope(caller, "workflow.instance")) return;
    if (instance.initiator_id === caller.subject) return;

    const task = await this.database.db
      .selectFrom("workflow_tasks")
      .select("id")
      .where("tenant_id", "=", caller.tenantId)
      .where("instance_id", "=", instance.id)
      .where("assignee_id", "=", caller.subject)
      .executeTakeFirst();
    if (task) return;

    const cc = await this.database.db
      .selectFrom("workflow_cc_recipients")
      .select("id")
      .where("tenant_id", "=", caller.tenantId)
      .where("instance_id", "=", instance.id)
      .where("user_id", "=", caller.subject)
      .executeTakeFirst();
    if (cc) return;

    throw ApiError.notFound();
  }
}
