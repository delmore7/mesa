import { Injectable } from "@nestjs/common";
import { uuidv7 } from "@workflow/persistence";
import type { Database } from "@workflow/persistence";
import { AccessService, type Caller } from "./access.service";
import { ApiError } from "./common/errors";
import { asRecord } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { recordAudit } from "./audit";

interface UserInput {
  name: string;
  username?: string;
  email?: string;
  mobile?: string;
  status?: "active" | "disabled";
  orgUnitIds?: string[];
  roleCodes?: string[];
}

interface RoleInput {
  code: string;
  name: string;
  description?: string;
}

@Injectable()
export class AdminDirectoryService {
  constructor(
    private readonly db: DatabaseService,
    private readonly access: AccessService,
  ) {}

  /** 列出用户（含角色、组织） */
  async listUsers(tenantId: string): Promise<unknown> {
    const users = await this.db.db
      .selectFrom("workflow_users")
      .select(["id", "username", "name", "email", "mobile", "status", "created_at", "updated_at"])
      .where("tenant_id", "=", tenantId)
      .orderBy("name")
      .execute();

    const userIds = users.map((u) => u.id);
    const roles = userIds.length
      ? await this.db.db
          .selectFrom("workflow_user_roles")
          .innerJoin("workflow_roles", "workflow_roles.id", "workflow_user_roles.role_id")
          .select(["workflow_user_roles.user_id", "workflow_roles.code", "workflow_roles.name", "workflow_roles.kind"])
          .where("workflow_user_roles.tenant_id", "=", tenantId)
          .where("workflow_user_roles.user_id", "in", userIds)
          .execute()
      : [];
    const orgUnits = userIds.length
      ? await this.db.db
          .selectFrom("workflow_user_org_units")
          .innerJoin("workflow_org_units", "workflow_org_units.id", "workflow_user_org_units.org_unit_id")
          .select(["workflow_user_org_units.user_id", "workflow_user_org_units.org_unit_id", "workflow_user_org_units.is_primary", "workflow_org_units.name as org_unit_name"])
          .where("workflow_user_org_units.tenant_id", "=", tenantId)
          .where("workflow_user_org_units.user_id", "in", userIds)
          .execute()
      : [];

    return users.map((u) => ({
      ...u,
      roles: roles.filter((r) => r.user_id === u.id).map((r) => ({ code: r.code, name: r.name, kind: r.kind })),
      orgUnits: orgUnits.filter((o) => o.user_id === u.id).map((o) => ({ id: o.org_unit_id, name: o.org_unit_name, isPrimary: o.is_primary })),
    }));
  }

  /** 创建用户 */
  async createUser(caller: Caller, body: unknown): Promise<unknown> {
    const input = parseUserInput(body);
    return this.db.transaction(async (trx) => {
      const id = uuidv7();
      await trx
        .insertInto("workflow_users")
        .values({
          id,
          tenant_id: caller.tenantId,
          username: input.username ?? null,
          name: input.name,
          email: input.email ?? null,
          mobile: input.mobile ?? null,
          status: input.status ?? "active",
          attributes: {},
        })
        .execute();

      await this.applyUserRelations(trx, caller.tenantId, id, input);

      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.user.create",
        resourceType: "user",
        resourceId: id,
        outcome: "success",
      });

      return { id };
    });
  }

  /** 更新用户 */
  async updateUser(caller: Caller, userId: string, body: unknown): Promise<unknown> {
    const input = parseUserInput(body, true);
    return this.db.transaction(async (trx) => {
      const exists = await trx
        .selectFrom("workflow_users")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", userId)
        .executeTakeFirst();
      if (!exists) throw new ApiError(404, "USER_NOT_FOUND", `User ${userId} not found`);

      await trx
        .updateTable("workflow_users")
        .set({
          ...(input.username !== undefined ? { username: input.username } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.mobile !== undefined ? { mobile: input.mobile } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          updated_at: new Date(),
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", userId)
        .execute();

      if (input.orgUnitIds !== undefined || input.roleCodes !== undefined) {
        await this.applyUserRelations(trx, caller.tenantId, userId, input);
      }

      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.user.update",
        resourceType: "user",
        resourceId: userId,
        outcome: "success",
      });

      return { id: userId };
    });
  }

  /** 删除用户 */
  async deleteUser(caller: Caller, userId: string): Promise<void> {
    return this.db.transaction(async (trx) => {
      const result = await trx
        .deleteFrom("workflow_users")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", userId)
        .executeTakeFirst();
      if (Number(result.numDeletedRows ?? 0) === 0) {
        throw ApiError.notFound(`User ${userId} not found`);
      }
      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.user.delete",
        resourceType: "user",
        resourceId: userId,
        outcome: "success",
      });
    });
  }

  /** 列出角色 */
  async listRoles(tenantId: string): Promise<unknown> {
    return this.db.db
      .selectFrom("workflow_roles")
      .select(["id", "code", "name", "kind", "description", "is_builtin", "created_at", "updated_at"])
      .where("tenant_id", "=", tenantId)
      .orderBy("name")
      .execute();
  }

  /** 创建角色 */
  async createRole(caller: Caller, body: unknown): Promise<unknown> {
    const input = parseRoleInput(body);
    return this.db.transaction(async (trx) => {
      const id = uuidv7();
      await trx
        .insertInto("workflow_roles")
        .values({
          id,
          tenant_id: caller.tenantId,
          code: input.code,
          name: input.name,
          kind: "business",
          description: input.description ?? null,
          is_builtin: false,
        })
        .execute();

      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.role.create",
        resourceType: "role",
        resourceId: id,
        outcome: "success",
      });
      return { id, code: input.code };
    });
  }

  /** 更新角色 */
  async updateRole(caller: Caller, roleId: string, body: unknown): Promise<unknown> {
    const input = parseRoleInput(body, true);
    return this.db.transaction(async (trx) => {
      const role = await trx
        .selectFrom("workflow_roles")
        .select(["id", "is_builtin"])
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", roleId)
        .executeTakeFirst();
      if (!role) throw ApiError.notFound(`Role ${roleId} not found`);
      if (role.is_builtin) {
        throw ApiError.forbidden("Built-in roles cannot be modified");
      }
      await trx
        .updateTable("workflow_roles")
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          updated_at: new Date(),
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", roleId)
        .execute();

      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.role.update",
        resourceType: "role",
        resourceId: roleId,
        outcome: "success",
      });
      return { id: roleId };
    });
  }

  /** 删除角色 */
  async deleteRole(caller: Caller, roleId: string): Promise<void> {
    return this.db.transaction(async (trx) => {
      const role = await trx
        .selectFrom("workflow_roles")
        .select(["id", "is_builtin"])
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", roleId)
        .executeTakeFirst();
      if (!role) throw ApiError.notFound(`Role ${roleId} not found`);
      if (role.is_builtin) {
        throw ApiError.forbidden("Built-in roles cannot be deleted");
      }
      await trx
        .deleteFrom("workflow_roles")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", roleId)
        .execute();

      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.role.delete",
        resourceType: "role",
        resourceId: roleId,
        outcome: "success",
      });
    });
  }

  /** 给用户分配/替换角色 */
  async assignUserRoles(caller: Caller, userId: string, body: unknown): Promise<unknown> {
    const input = asRecord(body);
    const roleCodes = (input.roleCodes as unknown[]) ?? [];
    if (!Array.isArray(roleCodes)) {
      throw ApiError.badRequest("roleCodes must be an array");
    }
    return this.db.transaction(async (trx) => {
      const user = await trx
        .selectFrom("workflow_users")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", userId)
        .executeTakeFirst();
      if (!user) throw ApiError.notFound(`User ${userId} not found`);

      const roles = roleCodes.length
        ? await trx
            .selectFrom("workflow_roles")
            .select(["id", "code"])
            .where("tenant_id", "=", caller.tenantId)
            .where("code", "in", roleCodes as string[])
            .execute()
        : [];

      // 全量替换：先删后插
      await trx
        .deleteFrom("workflow_user_roles")
        .where("tenant_id", "=", caller.tenantId)
        .where("user_id", "=", userId)
        .execute();

      for (const role of roles) {
        await trx
          .insertInto("workflow_user_roles")
          .values({
            tenant_id: caller.tenantId,
            user_id: userId,
            role_id: role.id,
            source: "manual",
          })
          .onConflict((oc) => oc.columns(["tenant_id", "user_id", "role_id"]).doNothing())
          .execute();
      }

      await recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        actorType: "user",
        action: "directory.user.assign_roles",
        resourceType: "user",
        resourceId: userId,
        outcome: "success",
      });
      return { userId, roleCodes: roles.map((r) => r.code) };
    });
  }

  /** 应用用户的组织单位和角色关系 */
  private async applyUserRelations(
    trx: Parameters<Parameters<DatabaseService["transaction"]>[0]>[0],
    tenantId: string,
    userId: string,
    input: UserInput,
  ): Promise<void> {
    if (input.orgUnitIds !== undefined) {
      await trx
        .deleteFrom("workflow_user_org_units")
        .where("tenant_id", "=", tenantId)
        .where("user_id", "=", userId)
        .execute();
      for (let i = 0; i < input.orgUnitIds.length; i++) {
        await trx
          .insertInto("workflow_user_org_units")
          .values({
            tenant_id: tenantId,
            user_id: userId,
            org_unit_id: input.orgUnitIds[i],
            is_primary: i === 0,
          })
          .onConflict((oc) => oc.columns(["tenant_id", "user_id", "org_unit_id"]).doNothing())
          .execute();
      }
    }

    if (input.roleCodes !== undefined) {
      await trx
        .deleteFrom("workflow_user_roles")
        .where("tenant_id", "=", tenantId)
        .where("user_id", "=", userId)
        .execute();
      if (input.roleCodes.length) {
        const roles = await trx
          .selectFrom("workflow_roles")
          .select(["id", "code"])
          .where("tenant_id", "=", tenantId)
          .where("code", "in", input.roleCodes)
          .execute();
        for (const role of roles) {
          await trx
            .insertInto("workflow_user_roles")
            .values({
              tenant_id: tenantId,
              user_id: userId,
              role_id: role.id,
              source: "manual",
            })
            .onConflict((oc) => oc.columns(["tenant_id", "user_id", "role_id"]).doNothing())
            .execute();
        }
      }
    }
  }
}

function parseUserInput(body: unknown, partial = false): UserInput {
  const input = asRecord(body);
  if (!partial) {
    return {
      name: requireString(input.name, "name"),
      username: optionalString(input.username),
      email: optionalString(input.email),
      mobile: optionalString(input.mobile),
      status: parseStatus(input.status),
      orgUnitIds: parseStringArray(input.orgUnitIds),
      roleCodes: parseStringArray(input.roleCodes),
    };
  }
  return {
    name: input.name !== undefined ? requireString(input.name, "name") : undefined,
    username: optionalString(input.username),
    email: optionalString(input.email),
    mobile: optionalString(input.mobile),
    status: input.status !== undefined ? parseStatus(input.status) : undefined,
    orgUnitIds: input.orgUnitIds !== undefined ? parseStringArray(input.orgUnitIds) : undefined,
    roleCodes: input.roleCodes !== undefined ? parseStringArray(input.roleCodes) : undefined,
  } as UserInput;
}

function parseRoleInput(body: unknown, partial = false): RoleInput {
  const input = asRecord(body);
  if (!partial) {
    return {
      code: requireString(input.code, "code"),
      name: requireString(input.name, "name"),
      description: optionalString(input.description),
    };
  }
  return {
    code: input.code !== undefined ? requireString(input.code, "code") : undefined,
    name: input.name !== undefined ? requireString(input.name, "name") : undefined,
    description: optionalString(input.description),
  } as RoleInput;
}

function parseStatus(value: unknown): "active" | "disabled" | undefined {
  if (value === undefined) return undefined;
  if (value !== "active" && value !== "disabled") {
    throw ApiError.badRequest("status must be 'active' or 'disabled'");
  }
  return value;
}

function parseStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw ApiError.badRequest("Expected an array of strings");
  }
  return value.map((v) => String(v));
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw ApiError.badRequest(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
