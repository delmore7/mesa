/**
 * 系统管理骨架 · 业务规则层。
 *
 * 分工：
 *  - `repository.ts`：怎么存（SQL）
 *  - 本文件：**能不能存**（唯一性、防事故、审计、事务边界）
 *
 * 三条防事故规则（与平台 IAM 同精神，但作用对象是本项目的业务账号）：
 *  1. **最后一个系统管理员不可删除、不可停用、不可摘掉管理员角色**（LAST_ADMIN）
 *  2. **不能删除/停用自己**（避免把自己锁在外面）
 *  3. **受保护角色（is_protected）不可删除，也不可停用**（PROTECTED）
 *
 * 所有写操作都在事务内完成「改 + 审计」：审计失败则业务回滚（不会出现"改了但没记"）。
 */
import type { SystemDatabase } from "./database.ts";
import {
  DictRepository,
  RoleRepository,
  UserRepository,
  repositories,
  type Executor,
} from "./repository.ts";
import {
  AUDIT_ACTIONS,
  newSystemId,
  normalizeUsername,
  systemFail,
  systemOk,
  type SystemDict,
  type SystemDictItemInput,
  type SystemResult,
  type SystemRole,
  type SystemRoleInput,
  type SystemUser,
  type SystemUserInput,
} from "./types.ts";
import { validatePassword, hashPassword, verifyPassword } from "../security/password.ts";

/** 系统管理员角色 code（防事故规则的判定基准；由 spec.seed.roles 的第一个 isProtected 角色决定） */
export const DEFAULT_ADMIN_ROLE_CODE = "sys_admin";

export interface SystemServiceOptions {
  /** 操作者标识（写进审计）；前端传当前登录用户名 */
  actor: string;
  /** 当前登录用户 id（用于「不能删除自己」） */
  currentUserId?: string;
  /** 管理员角色 code（缺省 sys_admin） */
  adminRoleCode?: string;
}

async function withTransaction<T>(
  db: SystemDatabase,
  fn: (repos: ReturnType<typeof repositories>) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => fn(repositories(tx as unknown as Executor)));
}

/** 管理员角色 code 解析：优先取「受保护的内置角色」，否则退回默认值 */
async function resolveAdminRoleCode(repos: { roles: RoleRepository }, preferred?: string): Promise<string> {
  if (preferred) return preferred;
  const roles = await repos.roles.list();
  const protectedRole = roles.find((role) => role.isProtected);
  return protectedRole?.code ?? DEFAULT_ADMIN_ROLE_CODE;
}

async function isAdmin(repos: { roles: RoleRepository }, user: SystemUser, adminCode: string): Promise<boolean> {
  if (user.roleCodes.includes(adminCode)) return true;
  // 也认「受保护角色」：spec 换了 code 但标记没变时，防事故判定不能失效
  const protectedRoles = (await repos.roles.list()).filter((role) => role.isProtected).map((r) => r.code);
  return user.roleCodes.some((code) => protectedRoles.includes(code));
}

async function activeAdminCount(
  repos: { users: UserRepository; roles: RoleRepository },
  adminCode: string,
): Promise<number> {
  const users = await repos.users.list();
  const roles = await repos.roles.list();
  const protectedCodes = new Set(roles.filter((role) => role.isProtected).map((role) => role.code));
  protectedCodes.add(adminCode);
  return users.filter(
    (user) => user.status === "active" && user.roleCodes.some((code) => protectedCodes.has(code)),
  ).length;
}

// ---------------------------------------------------------------- 用户

export async function listUsers(db: SystemDatabase): Promise<SystemUser[]> {
  return new UserRepository(db).list();
}

export async function saveUser(
  db: SystemDatabase,
  input: SystemUserInput,
  options: SystemServiceOptions & { id?: string },
): Promise<SystemResult<SystemUser>> {
  const username = normalizeUsername(input.username);
  const nickname = String(input.nickname ?? "").trim();
  if (!username) return systemFail("INVALID_INPUT", "用户名不能为空");
  if (!nickname) return systemFail("INVALID_INPUT", "姓名不能为空");
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
    return systemFail("INVALID_INPUT", "用户名需 3–32 位，小写字母/数字开头，可含 . _ -");
  }

  const roles = new RoleRepository(db);
  const roleCodes = input.roleCodes ?? [];
  const roleIds = await roles.idsByCodes(roleCodes);
  if (roleIds.length !== new Set(roleCodes).size) {
    return systemFail("INVALID_INPUT", "包含不存在的角色");
  }

  const isCreate = !options.id;
  if (isCreate) {
    const problem = input.password ? validatePassword(input.password) : "新建用户必须设置初始口令";
    if (problem) return systemFail("INVALID_INPUT", problem);
  } else if (input.password) {
    const problem = validatePassword(input.password);
    if (problem) return systemFail("INVALID_INPUT", problem);
  }

  const existing = await new UserRepository(db).byUsername(username);
  if (existing && existing.id !== options.id) {
    return systemFail("DUPLICATE", `用户名 ${username} 已被占用`);
  }

  const adminCode = await resolveAdminRoleCode({ roles }, options.adminRoleCode);

  try {
    const saved = await withTransaction(db, async (repos) => {
      let id = options.id;
      if (!id) {
        id = newSystemId("usr");
        await repos.users.insert({
          id,
          username,
          passwordHash: hashPassword(input.password!),
          nickname,
          email: input.email?.trim() || undefined,
          mobile: input.mobile?.trim() || undefined,
          orgCode: input.orgCode?.trim() || undefined,
          remark: input.remark?.trim() || undefined,
          status: input.status ?? "active",
        });
      } else {
        const before = await repos.users.byId(id);
        if (!before) throw new ServiceError("NOT_FOUND", "用户不存在");
        // 防事故：把自己停用 = 把自己锁在外面
        if (id === options.currentUserId && input.status === "disabled") {
          throw new ServiceError("SELF_DEMOTION", "不能停用当前登录的账号");
        }
        if (before.status === "active" && input.status === "disabled" && (await isAdmin(repos, before, adminCode))) {
          if ((await activeAdminCount(repos, adminCode)) <= 1) {
            throw new ServiceError("LAST_ADMIN", "这是最后一个可用的系统管理员，不能停用");
          }
        }
        await repos.users.update(id, {
          nickname,
          email: input.email?.trim() || null,
          mobile: input.mobile?.trim() || null,
          orgCode: input.orgCode?.trim() || null,
          remark: input.remark?.trim() || null,
          status: input.status,
          ...(input.password ? { passwordHash: hashPassword(input.password) } : {}),
        });
        if (username !== before.username) await repos.users.rename(id, username);
      }

      // 角色：防事故 —— 摘掉最后一个管理员的全部管理员角色
      if (options.id) {
        const before = await repos.users.byId(options.id);
        const rolesBefore = before?.roleCodes ?? [];
        const stillAdmin = roleCodes.some((code) => code === adminCode) ||
          (await repos.roles.list()).some(
            (role) => role.isProtected && roleCodes.includes(role.code),
          );
        const wasAdmin = rolesBefore.some((code) => code === adminCode) ||
          (await repos.roles.list()).some(
            (role) => role.isProtected && rolesBefore.includes(role.code),
          );
        if (wasAdmin && !stillAdmin && before) {
          if (options.id === options.currentUserId) {
            throw new ServiceError("SELF_DEMOTION", "不能摘掉自己的管理员角色");
          }
          if ((await activeAdminCount(repos, adminCode)) <= 1) {
            throw new ServiceError("LAST_ADMIN", "这是最后一个可用的系统管理员，不能降权");
          }
        }
      }
      await repos.users.setRoles(id!, roleIds);

      await repos.audit.append({
        actor: options.actor,
        action: isCreate ? AUDIT_ACTIONS.userCreate : AUDIT_ACTIONS.userUpdate,
        entity: "user",
        entityId: id,
        detail: { username, roleCodes, status: input.status },
      });

      const after = await repos.users.byId(id!);
      if (!after) throw new ServiceError("NOT_FOUND", "用户保存后读取失败");
      return after;
    });
    return systemOk(saved);
  } catch (error) {
    return toResult(error);
  }
}

export async function deleteUser(
  db: SystemDatabase,
  id: string,
  options: SystemServiceOptions,
): Promise<SystemResult> {
  const roles = new RoleRepository(db);
  const adminCode = await resolveAdminRoleCode({ roles }, options.adminRoleCode);
  try {
    await withTransaction(db, async (repos) => {
      const user = await repos.users.byId(id);
      if (!user) throw new ServiceError("NOT_FOUND", "用户不存在");
      if (id === options.currentUserId) {
        throw new ServiceError("SELF_DEMOTION", "不能删除当前登录的账号");
      }
      if ((await isAdmin(repos, user, adminCode)) && (await activeAdminCount(repos, adminCode)) <= 1) {
        throw new ServiceError("LAST_ADMIN", "这是最后一个可用的系统管理员，不能删除");
      }
      await repos.users.delete(id);
      await repos.audit.append({
        actor: options.actor,
        action: AUDIT_ACTIONS.userDelete,
        entity: "user",
        entityId: id,
        detail: { username: user.username },
      });
    });
    return systemOk();
  } catch (error) {
    return toResult(error);
  }
}

/**
 * 校验用户名口令（供「我的账号」改密等场景复用；不建会话）。
 *
 * 旧 `fnv1a$` 摘要在这里渐进升级：验证成功即改写为 argon2id（写点经回调注入——
 * service 只注入自己的 repository 写法，验证/升级逻辑本体在 security/password.ts，
 * 服务端化后换一个回调即可复用）。旧口令错误按失败处理，绝不升级。
 */
export async function verifyUserPassword(
  db: SystemDatabase,
  username: string,
  password: string,
): Promise<SystemResult<SystemUser>> {
  const users = new UserRepository(db);
  const user = await users.byUsername(normalizeUsername(username));
  if (!user) return systemFail("INVALID_INPUT", "用户名或口令错误");
  const hash = await users.passwordHashOf(user.id);
  if (!hash) return systemFail("INVALID_INPUT", "用户名或口令错误");
  let upgradeWrite: Promise<void> | undefined;
  const outcome = verifyPassword(password, hash, (newHash) => {
    upgradeWrite = users.update(user.id, { passwordHash: newHash });
  });
  if (upgradeWrite) await upgradeWrite;
  if (!outcome.ok) return systemFail("INVALID_INPUT", "用户名或口令错误");
  if (user.status !== "active") return systemFail("INVALID_INPUT", "该账号已停用");
  return systemOk(user);
}

// ---------------------------------------------------------------- 角色

export async function listRoles(db: SystemDatabase): Promise<SystemRole[]> {
  return new RoleRepository(db).list();
}

export async function saveRole(
  db: SystemDatabase,
  input: SystemRoleInput,
  options: SystemServiceOptions & { id?: string },
): Promise<SystemResult<SystemRole>> {
  const code = String(input.code ?? "").trim();
  const name = String(input.name ?? "").trim();
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(code)) {
    return systemFail("INVALID_INPUT", "角色标识需 3–32 位，小写字母开头，可含数字与下划线");
  }
  if (!name) return systemFail("INVALID_INPUT", "角色名称不能为空");

  const roles = new RoleRepository(db);
  const existingByCode = await roles.byCode(code);
  if (existingByCode && existingByCode.id !== options.id) {
    return systemFail("DUPLICATE", `角色标识 ${code} 已存在`);
  }

  try {
    const saved = await withTransaction(db, async (repos) => {
      if (!options.id) {
        const id = newSystemId("rol");
        await repos.roles.insert({
          id,
          code,
          name,
          description: input.description?.trim() || undefined,
          // 骨架角色表只读保留（N 卡 A1）；这里仍按旧契约写一个合法值，避免 NOT NULL 违约
          dataScope: input.dataScope ?? "own_org",
          // 界面新建的角色一律非内置、非受保护（内置只能来自 spec 种子）
          isBuiltin: false,
          isProtected: false,
          sort: input.sort ?? (await repos.roles.total()) + 1,
          status: input.status ?? "active",
        });
        await repos.audit.append({
          actor: options.actor,
          action: AUDIT_ACTIONS.roleCreate,
          entity: "role",
          entityId: id,
          detail: { code, dataScope: input.dataScope },
        });
        const created = await repos.roles.byId(id);
        if (!created) throw new ServiceError("NOT_FOUND", "角色保存后读取失败");
        return created;
      }

      const before = await repos.roles.byId(options.id);
      if (!before) throw new ServiceError("NOT_FOUND", "角色不存在");
      if (before.code !== code) {
        throw new ServiceError("INVALID_INPUT", "角色标识创建后不可修改（权限与授权关系按它引用）");
      }
      if (before.isProtected && input.status === "disabled") {
        throw new ServiceError("PROTECTED", "受保护角色不能停用");
      }
      await repos.roles.update(options.id, {
        name,
        description: input.description?.trim() || null,
        dataScope: input.dataScope,
        sort: input.sort,
        status: input.status,
      });
      await repos.audit.append({
        actor: options.actor,
        action: AUDIT_ACTIONS.roleUpdate,
        entity: "role",
        entityId: options.id,
        detail: { code, dataScope: input.dataScope, status: input.status },
      });
      const after = await repos.roles.byId(options.id);
      if (!after) throw new ServiceError("NOT_FOUND", "角色保存后读取失败");
      return after;
    });
    return systemOk(saved);
  } catch (error) {
    return toResult(error);
  }
}

export async function deleteRole(
  db: SystemDatabase,
  id: string,
  options: SystemServiceOptions,
): Promise<SystemResult> {
  try {
    await withTransaction(db, async (repos) => {
      const role = await repos.roles.byId(id);
      if (!role) throw new ServiceError("NOT_FOUND", "角色不存在");
      if (role.isProtected) throw new ServiceError("PROTECTED", "受保护角色不可删除");
      if (role.isBuiltin) throw new ServiceError("PROTECTED", "内置角色不可删除（可停用）");
      const members = await repos.users.countByRole(id);
      if (members > 0) {
        throw new ServiceError("IN_USE", `该角色仍有 ${members} 个用户，请先解除绑定`);
      }
      await repos.roles.delete(id);
      await repos.audit.append({
        actor: options.actor,
        action: AUDIT_ACTIONS.roleDelete,
        entity: "role",
        entityId: id,
        detail: { code: role.code },
      });
    });
    return systemOk();
  } catch (error) {
    return toResult(error);
  }
}

// ---------------------------------------------------------------- 字典

export async function listDicts(db: SystemDatabase): Promise<SystemDict[]> {
  return new DictRepository(db).list();
}

export async function saveDict(
  db: SystemDatabase,
  input: { code: string; name: string; description?: string; status?: "active" | "disabled" },
  options: SystemServiceOptions & { originalCode?: string },
): Promise<SystemResult<SystemDict>> {
  const code = String(input.code ?? "").trim();
  const name = String(input.name ?? "").trim();
  if (!/^[a-z][a-z0-9_]{2,47}$/.test(code)) {
    return systemFail("INVALID_INPUT", "字典标识需 3–48 位，小写字母开头，可含数字与下划线");
  }
  if (!name) return systemFail("INVALID_INPUT", "字典名称不能为空");

  const dicts = new DictRepository(db);
  const existing = await dicts.byCode(code);
  const isCreate = !options.originalCode;
  if (existing && (isCreate || existing.code !== options.originalCode)) {
    return systemFail("DUPLICATE", `字典标识 ${code} 已存在`);
  }

  try {
    const saved = await withTransaction(db, async (repos) => {
      if (isCreate) {
        await repos.dicts.insertDict({
          id: newSystemId("dic"),
          code,
          name,
          description: input.description?.trim() || undefined,
          status: input.status ?? "active",
        });
      } else {
        const before = await repos.dicts.byCode(options.originalCode!);
        if (!before) throw new ServiceError("NOT_FOUND", "字典不存在");
        if (options.originalCode !== code) {
          throw new ServiceError("INVALID_INPUT", "字典标识创建后不可修改（字典项按它引用）");
        }
        await repos.dicts.updateDict(code, {
          name,
          description: input.description?.trim() || null,
          status: input.status,
        });
      }
      await repos.audit.append({
        actor: options.actor,
        action: isCreate ? AUDIT_ACTIONS.dictCreate : AUDIT_ACTIONS.dictUpdate,
        entity: "dict",
        entityId: code,
        detail: { code, name },
      });
      const after = await repos.dicts.byCode(code);
      if (!after) throw new ServiceError("NOT_FOUND", "字典保存后读取失败");
      return after;
    });
    return systemOk(saved);
  } catch (error) {
    return toResult(error);
  }
}

export async function deleteDict(
  db: SystemDatabase,
  code: string,
  options: SystemServiceOptions,
): Promise<SystemResult> {
  try {
    await withTransaction(db, async (repos) => {
      const dict = await repos.dicts.byCode(code);
      if (!dict) throw new ServiceError("NOT_FOUND", "字典不存在");
      await repos.dicts.deleteDict(code); // 项由外键 on delete cascade 清掉
      await repos.audit.append({
        actor: options.actor,
        action: AUDIT_ACTIONS.dictDelete,
        entity: "dict",
        entityId: code,
        detail: { code, items: dict.items.length },
      });
    });
    return systemOk();
  } catch (error) {
    return toResult(error);
  }
}

export async function saveDictItem(
  db: SystemDatabase,
  dictCode: string,
  input: SystemDictItemInput,
  options: SystemServiceOptions & { originalValue?: string },
): Promise<SystemResult<SystemDict>> {
  const value = String(input.value ?? "").trim();
  const label = String(input.label ?? "").trim();
  if (!value) return systemFail("INVALID_INPUT", "字典值不能为空");
  if (!label) return systemFail("INVALID_INPUT", "字典标签不能为空");

  const dicts = new DictRepository(db);
  const dict = await dicts.byCode(dictCode);
  if (!dict) return systemFail("NOT_FOUND", "字典不存在");

  const original = options.originalValue;
  if (original !== undefined && original !== value) {
    const clash = dict.items.find((item) => item.value === value);
    if (clash) return systemFail("DUPLICATE", `字典值 ${value} 已存在`);
    // 改值 = 删旧 + 插新（值本身参与唯一键，不能原地 update）
    try {
      await withTransaction(db, async (repos) => {
        await repos.dicts.deleteItem(dictCode, original);
        await repos.dicts.upsertItem(dictCode, {
          id: newSystemId("dit"),
          value,
          label,
          color: input.color?.trim() || undefined,
          sort: input.sort ?? dict.items.length + 1,
          status: input.status ?? "active",
        });
        await repos.audit.append({
          actor: options.actor,
          action: AUDIT_ACTIONS.dictItemSave,
          entity: "dict_item",
          entityId: `${dictCode}:${value}`,
          detail: { from: original, to: value },
        });
      });
    } catch (error) {
      return toResult(error);
    }
  } else if (original === undefined && dict.items.some((item) => item.value === value)) {
    return systemFail("DUPLICATE", `字典值 ${value} 已存在`);
  } else {
    try {
      await withTransaction(db, async (repos) => {
        await repos.dicts.upsertItem(dictCode, {
          id: newSystemId("dit"),
          value,
          label,
          color: input.color?.trim() || undefined,
          sort: input.sort ?? dict.items.length + 1,
          status: input.status ?? "active",
        });
        await repos.audit.append({
          actor: options.actor,
          action: AUDIT_ACTIONS.dictItemSave,
          entity: "dict_item",
          entityId: `${dictCode}:${value}`,
          detail: { value, label },
        });
      });
    } catch (error) {
      return toResult(error);
    }
  }

  const after = await dicts.byCode(dictCode);
  return systemOk(after ?? dict);
}

export async function deleteDictItem(
  db: SystemDatabase,
  dictCode: string,
  value: string,
  options: SystemServiceOptions,
): Promise<SystemResult<SystemDict>> {
  const dicts = new DictRepository(db);
  const dict = await dicts.byCode(dictCode);
  if (!dict) return systemFail("NOT_FOUND", "字典不存在");
  try {
    await withTransaction(db, async (repos) => {
      await repos.dicts.deleteItem(dictCode, value);
      await repos.audit.append({
        actor: options.actor,
        action: AUDIT_ACTIONS.dictItemDelete,
        entity: "dict_item",
        entityId: `${dictCode}:${value}`,
      });
    });
  } catch (error) {
    return toResult(error);
  }
  const after = await dicts.byCode(dictCode);
  return systemOk(after ?? dict);
}

// ---------------------------------------------------------------- 内部错误

/** 事务内抛出、外层转成 SystemResult（避免在事务里 return 失败结果而被误提交） */
type ServiceErrorCode =
  | "NOT_FOUND"
  | "DUPLICATE"
  | "INVALID_INPUT"
  | "PROTECTED"
  | "LAST_ADMIN"
  | "SELF_DEMOTION"
  | "IN_USE"
  | "CYCLE"
  | "NO_DATABASE";

class ServiceError extends Error {
  readonly code: ServiceErrorCode;

  constructor(code: ServiceErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function toResult<T>(error: unknown): SystemResult<T> {
  if (error instanceof ServiceError) return systemFail(error.code, error.message);
  return systemFail("INVALID_INPUT", error instanceof Error ? error.message : String(error));
}

export { ServiceError };
