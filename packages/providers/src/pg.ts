import type { Kysely } from "kysely";
import type { Database, Row, WorkflowUserTable } from "@modu/persistence";
import { buildOrgTree } from "./org-tree.ts";
import type {
  DirectoryOrgUnit,
  DirectoryOrgUnitNode,
  DirectoryProvider,
  DirectoryRole,
  DirectoryUser,
} from "./types.ts";

export class PgDirectoryProvider implements DirectoryProvider {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async getUser(tenantId: string, userId: string): Promise<DirectoryUser | null> {
    const row = await this.db
      .selectFrom("workflow_users")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", userId)
      .executeTakeFirst();
    if (!row) return null;
    const [user] = await this.decorate(tenantId, [row]);
    return user ?? null;
  }

  async listUsersByIds(tenantId: string, userIds: string[]): Promise<DirectoryUser[]> {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return [];
    const rows = await this.db
      .selectFrom("workflow_users")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "in", unique)
      .where("status", "=", "active")
      .execute();
    return this.decorate(tenantId, rows);
  }

  async searchUsers(
    tenantId: string,
    query: string | undefined,
    limit: number,
    offset: number,
  ): Promise<DirectoryUser[]> {
    let builder = this.db
      .selectFrom("workflow_users")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("status", "=", "active");
    if (query) {
      const pattern = `%${query}%`;
      builder = builder.where((eb) =>
        eb.or([
          eb("name", "ilike", pattern),
          eb("email", "ilike", pattern),
          eb("username", "ilike", pattern),
        ]),
      );
    }
    const rows = await builder
      .orderBy("name")
      .offset(offset)
      .limit(limit)
      .execute();
    return this.decorate(tenantId, rows);
  }

  async listUsersByRole(tenantId: string, roleCode: string): Promise<DirectoryUser[]> {
    const rows = await this.db
      .selectFrom("workflow_users")
      .innerJoin("workflow_user_roles", "workflow_user_roles.user_id", "workflow_users.id")
      .innerJoin("workflow_roles", "workflow_roles.id", "workflow_user_roles.role_id")
      .selectAll("workflow_users")
      .where("workflow_users.tenant_id", "=", tenantId)
      .where("workflow_roles.tenant_id", "=", tenantId)
      .where("workflow_roles.code", "=", roleCode)
      .where("workflow_users.status", "=", "active")
      .where((eb) =>
        eb.or([
          eb("workflow_user_roles.valid_from", "is", null),
          eb("workflow_user_roles.valid_from", "<=", new Date()),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb("workflow_user_roles.valid_to", "is", null),
          eb("workflow_user_roles.valid_to", ">=", new Date()),
        ]),
      )
      .execute();
    return this.decorate(tenantId, rows);
  }

  async listUsersByOrgUnit(
    tenantId: string,
    orgUnitId: string,
    includeChildren: boolean,
  ): Promise<DirectoryUser[]> {
    const unit = await this.db
      .selectFrom("workflow_org_units")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", orgUnitId)
      .executeTakeFirst();
    if (!unit) return [];

    let unitIds = [unit.id];
    if (includeChildren && unit.path) {
      const children = await this.db
        .selectFrom("workflow_org_units")
        .select("id")
        .where("tenant_id", "=", tenantId)
        .where("path", "like", `${unit.path}/%`)
        .execute();
      unitIds = [unit.id, ...children.map((child) => child.id)];
    }

    const rows = await this.db
      .selectFrom("workflow_users")
      .innerJoin("workflow_user_org_units", "workflow_user_org_units.user_id", "workflow_users.id")
      .selectAll("workflow_users")
      .where("workflow_users.tenant_id", "=", tenantId)
      .where("workflow_user_org_units.org_unit_id", "in", unitIds)
      .where("workflow_users.status", "=", "active")
      .execute();
    return this.decorate(tenantId, rows);
  }

  async listRoles(tenantId: string): Promise<DirectoryRole[]> {
    const rows = await this.db
      .selectFrom("workflow_roles")
      .select(["id", "code", "name", "kind"])
      .where("tenant_id", "=", tenantId)
      .orderBy("code")
      .execute();
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      kind: row.kind as "system" | "business",
    }));
  }

  async listOrgUnits(tenantId: string): Promise<DirectoryOrgUnit[]> {
    const rows = await this.db
      .selectFrom("workflow_org_units")
      .select(["id", "name", "parent_id", "path"])
      .where("tenant_id", "=", tenantId)
      .orderBy("depth")
      .orderBy("sort")
      .execute();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      parentId: row.parent_id,
      path: row.path,
    }));
  }

  async listOrgUnitTree(tenantId: string): Promise<DirectoryOrgUnitNode[]> {
    return buildOrgTree(await this.listOrgUnits(tenantId));
  }

  private async decorate(
    tenantId: string,
    rows: Row<WorkflowUserTable>[],
  ): Promise<DirectoryUser[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const userRoles = await this.db
      .selectFrom("workflow_user_roles")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("user_id", "in", ids)
      .execute();
    const roleIds = [...new Set(userRoles.map((row) => row.role_id))];
    const roleRows =
      roleIds.length === 0
        ? []
        : await this.db
            .selectFrom("workflow_roles")
            .selectAll()
            .where("tenant_id", "=", tenantId)
            .where("id", "in", roleIds)
            .execute();
    const rolesById = new Map(
      roleRows.map((row) => [
        row.id,
        {
          id: row.id,
          code: row.code,
          name: row.name,
          kind: row.kind as "system" | "business",
        },
      ]),
    );

    const userOrgUnits = await this.db
      .selectFrom("workflow_user_org_units")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("user_id", "in", ids)
      .execute();
    const orgIds = [...new Set(userOrgUnits.map((row) => row.org_unit_id))];
    const orgRows =
      orgIds.length === 0
        ? []
        : await this.db
            .selectFrom("workflow_org_units")
            .selectAll()
            .where("tenant_id", "=", tenantId)
            .where("id", "in", orgIds)
            .execute();
    const orgsById = new Map(
      orgRows.map((row) => [
        row.id,
        { id: row.id, name: row.name, parentId: row.parent_id, path: row.path },
      ]),
    );

    return rows.map((row) => {
      const userRoleRows = userRoles.filter((item) => item.user_id === row.id);
      const userRolesResolved = userRoleRows
        .map((item) => rolesById.get(item.role_id))
        .filter((item): item is DirectoryRole => Boolean(item));
      const userOrgRows = userOrgUnits.filter((item) => item.user_id === row.id);
      const orgUnits = userOrgRows
        .map((item) => orgsById.get(item.org_unit_id))
        .filter((item): item is DirectoryOrgUnit => Boolean(item));
      return {
        id: row.id,
        username: row.username,
        name: row.name,
        email: row.email,
        mobile: row.mobile,
        avatarUrl: row.avatar_url,
        status: row.status as "active" | "disabled",
        roleCodes: userRolesResolved.map((role) => role.code),
        roles: userRolesResolved,
        orgUnits,
        attributes: row.attributes,
      };
    });
  }
}
