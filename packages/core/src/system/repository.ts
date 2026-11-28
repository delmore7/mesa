/**
 * 系统管理骨架 · 仓储层（纯 SQL，不含业务规则）。
 *
 * 分工：
 *  - 本文件：**怎么存**（表结构映射、SQL、行 → 领域对象）
 *  - `service.ts`：**能不能存**（唯一性、防事故、审计、事务边界）
 *
 * 这层的 SQL 刻意保持「标准 PostgreSQL」：服务端阶段把 PGlite 换成 PG 连接，
 * 本文件不需要改一行（这是选 PGlite 而不是 IndexedDB KV 的主要理由）。
 */
import type { SystemDatabase } from "./database.ts";
import {
  SYSTEM_DATA_SCOPES,
  type SystemDataScope,
  type SystemDict,
  type SystemDictItem,
  type SystemRole,
  type SystemStatus,
  type SystemUser,
} from "./types.ts";

/**
 * 骨架库执行器接口已移到 `database.ts`（纯类型模块）。
 * 这里 re-export 是为了不改动既有调用方的 import 路径。
 */
export type { SystemDatabase };

// ---------------------------------------------------------------- 行类型

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  nickname: string;
  email: string | null;
  mobile: string | null;
  org_code: string | null;
  remark: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface RoleRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  data_scope: string;
  is_builtin: boolean;
  is_protected: boolean;
  sort: number;
  status: string;
}

interface DictRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  status: string;
}

interface DictItemRow {
  id: string;
  dict_code: string;
  value: string;
  label: string;
  color: string | null;
  sort: number;
  status: string;
}

// ---------------------------------------------------------------- 映射

function asStatus(value: string): SystemStatus {
  return value === "disabled" ? "disabled" : "active";
}

function asScope(value: string): SystemDataScope {
  return (SYSTEM_DATA_SCOPES as readonly string[]).includes(value)
    ? (value as SystemDataScope)
    : "own_org";
}

function toUser(row: UserRow, roleCodes: string[]): SystemUser {
  return {
    id: row.id,
    username: row.username,
    nickname: row.nickname,
    email: row.email ?? undefined,
    mobile: row.mobile ?? undefined,
    orgCode: row.org_code ?? undefined,
    remark: row.remark ?? undefined,
    status: asStatus(row.status),
    roleCodes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRole(row: RoleRow): SystemRole {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description ?? undefined,
    dataScope: asScope(row.data_scope),
    isBuiltin: row.is_builtin,
    isProtected: row.is_protected,
    sort: row.sort,
    status: asStatus(row.status),
  };
}

function toDictItem(row: DictItemRow): SystemDictItem {
  return {
    id: row.id,
    value: row.value,
    label: row.label,
    color: row.color ?? undefined,
    sort: row.sort,
    status: asStatus(row.status),
  };
}

/** 时间戳统一成 ISO 字符串（PGlite 返回 Date 或 string，两种都见过） */
function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return new Date().toISOString();
}

// ---------------------------------------------------------------- 事务类型

/** 仓储接受的执行器：主库或事务（service 在写操作里传 tx，保证原子性） */
export type Executor = Pick<SystemDatabase, "query">;

// ---------------------------------------------------------------- 用户

export class UserRepository {
  private readonly db: Executor;

  constructor(db: Executor) {
    this.db = db;
  }

  async list(): Promise<SystemUser[]> {
    const [users, links] = await Promise.all([
      this.db.query<UserRow>("select * from modu_sys_user order by created_at, username"),
      this.db.query<{ user_id: string; code: string }>(
        `select ur.user_id, r.code from modu_sys_user_role ur
         join modu_sys_role r on r.id = ur.role_id
         order by r.sort, r.code`,
      ),
    ]);
    const rolesByUser = new Map<string, string[]>();
    for (const link of links.rows) {
      const list = rolesByUser.get(link.user_id) ?? [];
      list.push(link.code);
      rolesByUser.set(link.user_id, list);
    }
    return users.rows.map((row) => toUser(row, rolesByUser.get(row.id) ?? []));
  }

  async byId(id: string): Promise<SystemUser | undefined> {
    const result = await this.db.query<UserRow>("select * from modu_sys_user where id = $1", [id]);
    const row = result.rows[0];
    if (!row) return undefined;
    const links = await this.db.query<{ code: string }>(
      `select r.code from modu_sys_user_role ur
       join modu_sys_role r on r.id = ur.role_id
       where ur.user_id = $1 order by r.sort`,
      [id],
    );
    return toUser(row, links.rows.map((item) => item.code));
  }

  async byUsername(username: string): Promise<SystemUser | undefined> {
    const result = await this.db.query<UserRow>("select * from modu_sys_user where username = $1", [
      username,
    ]);
    const row = result.rows[0];
    if (!row) return undefined;
    return this.byId(row.id);
  }

  async passwordHashOf(id: string): Promise<string | undefined> {
    const result = await this.db.query<{ password_hash: string }>(
      "select password_hash from modu_sys_user where id = $1",
      [id],
    );
    return result.rows[0]?.password_hash;
  }

  async insert(input: {
    id: string;
    username: string;
    passwordHash: string;
    nickname: string;
    email?: string;
    mobile?: string;
    orgCode?: string;
    remark?: string;
    status: SystemStatus;
  }): Promise<void> {
    await this.db.query(
      `insert into modu_sys_user
         (id, username, password_hash, nickname, email, mobile, org_code, remark, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        input.id,
        input.username,
        input.passwordHash,
        input.nickname,
        input.email ?? null,
        input.mobile ?? null,
        input.orgCode ?? null,
        input.remark ?? null,
        input.status,
      ],
    );
  }

  async update(
    id: string,
    changes: Partial<{
      nickname: string;
      email: string | null;
      mobile: string | null;
      orgCode: string | null;
      remark: string | null;
      status: SystemStatus;
      passwordHash: string;
    }>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (changes.nickname !== undefined) push("nickname", changes.nickname);
    if (changes.email !== undefined) push("email", changes.email);
    if (changes.mobile !== undefined) push("mobile", changes.mobile);
    if (changes.orgCode !== undefined) push("org_code", changes.orgCode);
    if (changes.remark !== undefined) push("remark", changes.remark);
    if (changes.status !== undefined) push("status", changes.status);
    if (changes.passwordHash !== undefined) push("password_hash", changes.passwordHash);
    if (sets.length === 0) return;
    params.push(id);
    await this.db.query(
      `update modu_sys_user set ${sets.join(", ")}, updated_at = now() where id = $${params.length}`,
      params,
    );
  }

  /** 改名也走这里（username 唯一性由 service 先查，DB 仍有 unique 兜底） */
  async rename(id: string, username: string): Promise<void> {
    await this.db.query("update modu_sys_user set username = $1, updated_at = now() where id = $2", [
      username,
      id,
    ]);
  }

  async delete(id: string): Promise<void> {
    await this.db.query("delete from modu_sys_user where id = $1", [id]);
  }

  async setRoles(userId: string, roleIds: string[]): Promise<void> {
    await this.db.query("delete from modu_sys_user_role where user_id = $1", [userId]);
    for (const roleId of roleIds) {
      await this.db.query(
        "insert into modu_sys_user_role (user_id, role_id) values ($1,$2) on conflict do nothing",
        [userId, roleId],
      );
    }
  }

  /** 某角色的成员数（删角色前的 IN_USE 判定） */
  async countByRole(roleId: string): Promise<number> {
    const result = await this.db.query<{ n: number }>(
      "select count(*)::int as n from modu_sys_user_role where role_id = $1",
      [roleId],
    );
    return result.rows[0]?.n ?? 0;
  }
}

// ---------------------------------------------------------------- 角色

export class RoleRepository {
  private readonly db: Executor;

  constructor(db: Executor) {
    this.db = db;
  }

  async list(): Promise<SystemRole[]> {
    const result = await this.db.query<RoleRow>("select * from modu_sys_role order by sort, code");
    return result.rows.map(toRole);
  }

  async byId(id: string): Promise<SystemRole | undefined> {
    const result = await this.db.query<RoleRow>("select * from modu_sys_role where id = $1", [id]);
    return result.rows[0] ? toRole(result.rows[0]) : undefined;
  }

  async byCode(code: string): Promise<SystemRole | undefined> {
    const result = await this.db.query<RoleRow>("select * from modu_sys_role where code = $1", [code]);
    return result.rows[0] ? toRole(result.rows[0]) : undefined;
  }

  async idsByCodes(codes: string[]): Promise<string[]> {
    if (codes.length === 0) return [];
    const result = await this.db.query<{ id: string }>(
      "select id from modu_sys_role where code = any($1::text[])",
      [codes],
    );
    return result.rows.map((row) => row.id);
  }

  async insert(input: {
    id: string;
    code: string;
    name: string;
    description?: string;
    dataScope: SystemDataScope;
    isBuiltin: boolean;
    isProtected: boolean;
    sort: number;
    status: SystemStatus;
  }): Promise<void> {
    await this.db.query(
      `insert into modu_sys_role
         (id, code, name, description, data_scope, is_builtin, is_protected, sort, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        input.id,
        input.code,
        input.name,
        input.description ?? null,
        input.dataScope,
        input.isBuiltin,
        input.isProtected,
        input.sort,
        input.status,
      ],
    );
  }

  async update(
    id: string,
    changes: Partial<{
      name: string;
      description: string | null;
      dataScope: SystemDataScope;
      sort: number;
      status: SystemStatus;
    }>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (changes.name !== undefined) push("name", changes.name);
    if (changes.description !== undefined) push("description", changes.description);
    if (changes.dataScope !== undefined) push("data_scope", changes.dataScope);
    if (changes.sort !== undefined) push("sort", changes.sort);
    if (changes.status !== undefined) push("status", changes.status);
    if (sets.length === 0) return;
    params.push(id);
    await this.db.query(`update modu_sys_role set ${sets.join(", ")} where id = $${params.length}`, params);
  }

  async delete(id: string): Promise<void> {
    await this.db.query("delete from modu_sys_role where id = $1", [id]);
  }

  /** 有成员的角色数（诊断用） */
  async total(): Promise<number> {
    const result = await this.db.query<{ n: number }>("select count(*)::int as n from modu_sys_role");
    return result.rows[0]?.n ?? 0;
  }
}

// ---------------------------------------------------------------- 字典

export class DictRepository {
  private readonly db: Executor;

  constructor(db: Executor) {
    this.db = db;
  }

  async list(): Promise<SystemDict[]> {
    const [dicts, items] = await Promise.all([
      this.db.query<DictRow>("select * from modu_sys_dict order by code"),
      this.db.query<DictItemRow>("select * from modu_sys_dict_item order by sort, value"),
    ]);
    const byCode = new Map<string, SystemDictItem[]>();
    for (const row of items.rows) {
      const list = byCode.get(row.dict_code) ?? [];
      list.push(toDictItem(row));
      byCode.set(row.dict_code, list);
    }
    return dicts.rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      description: row.description ?? undefined,
      status: asStatus(row.status),
      items: byCode.get(row.code) ?? [],
    }));
  }

  async byCode(code: string): Promise<SystemDict | undefined> {
    const dict = await this.db.query<DictRow>("select * from modu_sys_dict where code = $1", [code]);
    const row = dict.rows[0];
    if (!row) return undefined;
    const items = await this.db.query<DictItemRow>(
      "select * from modu_sys_dict_item where dict_code = $1 order by sort, value",
      [code],
    );
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      description: row.description ?? undefined,
      status: asStatus(row.status),
      items: items.rows.map(toDictItem),
    };
  }

  async insertDict(input: {
    id: string;
    code: string;
    name: string;
    description?: string;
    status: SystemStatus;
  }): Promise<void> {
    await this.db.query(
      "insert into modu_sys_dict (id, code, name, description, status) values ($1,$2,$3,$4,$5)",
      [input.id, input.code, input.name, input.description ?? null, input.status],
    );
  }

  async updateDict(
    code: string,
    changes: Partial<{ name: string; description: string | null; status: SystemStatus }>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (changes.name !== undefined) push("name", changes.name);
    if (changes.description !== undefined) push("description", changes.description);
    if (changes.status !== undefined) push("status", changes.status);
    if (sets.length === 0) return;
    params.push(code);
    await this.db.query(`update modu_sys_dict set ${sets.join(", ")} where code = $${params.length}`, params);
  }

  async deleteDict(code: string): Promise<void> {
    await this.db.query("delete from modu_sys_dict where code = $1", [code]);
  }

  async upsertItem(
    dictCode: string,
    input: {
      id: string;
      value: string;
      label: string;
      color?: string;
      sort: number;
      status: SystemStatus;
    },
  ): Promise<void> {
    await this.db.query(
      `insert into modu_sys_dict_item (id, dict_code, value, label, color, sort, status)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (dict_code, value) do update set
         label = excluded.label, color = excluded.color,
         sort = excluded.sort, status = excluded.status`,
      [input.id, dictCode, input.value, input.label, input.color ?? null, input.sort, input.status],
    );
  }

  async deleteItem(dictCode: string, value: string): Promise<void> {
    await this.db.query("delete from modu_sys_dict_item where dict_code = $1 and value = $2", [
      dictCode,
      value,
    ]);
  }
}

// ---------------------------------------------------------------- 审计

export class AuditRepository {
  private readonly db: Executor;

  constructor(db: Executor) {
    this.db = db;
  }

  async append(input: {
    actor: string;
    action: string;
    entity: string;
    entityId?: string;
    detail?: Record<string, unknown>;
  }): Promise<void> {
    await this.db.query(
      `insert into modu_sys_audit (actor, action, entity, entity_id, detail)
       values ($1,$2,$3,$4,$5)`,
      [
        input.actor,
        input.action,
        input.entity,
        input.entityId ?? null,
        input.detail ? JSON.stringify(input.detail) : null,
      ],
    );
  }

  async recent(limit = 50): Promise<
    Array<{
      id: number;
      actor: string;
      action: string;
      entity: string;
      entityId?: string;
      detail?: Record<string, unknown>;
      createdAt: string;
    }>
  > {
    const result = await this.db.query<{
      id: string | number;
      actor: string;
      action: string;
      entity: string;
      entity_id: string | null;
      detail: Record<string, unknown> | null;
      created_at: string;
    }>("select * from modu_sys_audit order by id desc limit $1", [limit]);
    return result.rows.map((row) => ({
      id: Number(row.id),
      actor: row.actor,
      action: row.action,
      entity: row.entity,
      entityId: row.entity_id ?? undefined,
      detail: row.detail ?? undefined,
      createdAt: iso(row.created_at),
    }));
  }

  async count(): Promise<number> {
    const result = await this.db.query<{ n: number }>("select count(*)::int as n from modu_sys_audit");
    return result.rows[0]?.n ?? 0;
  }
}

// ---------------------------------------------------------------- 菜单

export interface SystemMenuRow {
  id: string;
  parentId: string | null;
  code: string;
  title: string;
  kind: "group" | "page" | "link";
  path?: string;
  icon?: string;
  permissionCode?: string;
  sort: number;
  visible: boolean;
}

export class MenuRepository {
  private readonly db: Executor;

  constructor(db: Executor) {
    this.db = db;
  }

  async list(): Promise<SystemMenuRow[]> {
    const result = await this.db.query<{
      id: string;
      parent_id: string | null;
      code: string;
      title: string;
      kind: string;
      path: string | null;
      icon: string | null;
      permission_code: string | null;
      sort: number;
      visible: boolean;
    }>("select * from modu_sys_menu order by sort, code");
    return result.rows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      code: row.code,
      title: row.title,
      kind: row.kind === "group" || row.kind === "link" ? row.kind : "page",
      path: row.path ?? undefined,
      icon: row.icon ?? undefined,
      permissionCode: row.permission_code ?? undefined,
      sort: row.sort,
      visible: row.visible,
    }));
  }

  /** 种子/同步：以 code+parent 为键 upsert（项目 spec 改了要能回灌而不重复插入） */
  async upsert(input: SystemMenuRow): Promise<void> {
    await this.db.query(
      `insert into modu_sys_menu
         (id, parent_id, code, title, kind, path, icon, permission_code, sort, visible)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (id) do update set
         parent_id = excluded.parent_id, code = excluded.code, title = excluded.title,
         kind = excluded.kind, path = excluded.path, icon = excluded.icon,
         permission_code = excluded.permission_code, sort = excluded.sort, visible = excluded.visible,
         updated_at = now()`,
      [
        input.id,
        input.parentId,
        input.code,
        input.title,
        input.kind,
        input.path ?? null,
        input.icon ?? null,
        input.permissionCode ?? null,
        input.sort,
        input.visible,
      ],
    );
  }

  async update(
    id: string,
    changes: Partial<{ title: string; sort: number; visible: boolean; icon: string; path: string }>,
  ): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (changes.title !== undefined) push("title", changes.title);
    if (changes.sort !== undefined) push("sort", changes.sort);
    if (changes.visible !== undefined) push("visible", changes.visible);
    if (changes.icon !== undefined) push("icon", changes.icon);
    if (changes.path !== undefined) push("path", changes.path);
    if (sets.length === 0) return;
    params.push(id);
    await this.db.query(
      `update modu_sys_menu set ${sets.join(", ")}, updated_at = now() where id = $${params.length}`,
      params,
    );
  }

  async delete(id: string): Promise<void> {
    await this.db.query("delete from modu_sys_menu where id = $1", [id]);
  }

  async count(): Promise<number> {
    const result = await this.db.query<{ n: number }>("select count(*)::int as n from modu_sys_menu");
    return result.rows[0]?.n ?? 0;
  }
}

/** 一次性构造全部仓储（同一执行器，事务里用 tx 构造） */
export function repositories(db: Executor): {
  users: UserRepository;
  roles: RoleRepository;
  dicts: DictRepository;
  menus: MenuRepository;
  audit: AuditRepository;
} {
  return {
    users: new UserRepository(db),
    roles: new RoleRepository(db),
    dicts: new DictRepository(db),
    menus: new MenuRepository(db),
    audit: new AuditRepository(db),
  };
}
