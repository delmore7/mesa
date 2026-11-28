/**
 * 账号收敛：骨架账号 → IAM 授权文件（N 卡 A1，纯函数）。
 *
 * 背景：`modu_sys_user/role` 这套「项目自带账号」曾经是登录事实源，但服务端登录
 * （`logicService.login`）从一开始查的就是 `iamState.users` + `modu_auth_credential`。
 * 两套账号并存的实际后果是「页面上停用了，实际还能登」——所以账号归 IAM，
 * 旧表降为**迁移输入**，只读保留。
 *
 * 这段代码不碰文件系统、不碰数据库，只做一件事：给「旧账号清单 + 当前 IAM」
 * 算出一份**新 IAM 候选 + 冲突清单**。这样它可以被三处复用而不会分叉：
 *   - CLI：`modu admin iam migrate --from <dump.json|spec>`（现行唯一入口；候选计算在此文件，
 *     落地走 applyIamSet——与 `modu admin iam set` 同一校验/备份/审计）
 *   - 门禁：`verify:iam-migrate` 直接喂夹具
 *
 * 四条纪律：
 *   1. **不自动覆盖冲突**：同名不同 id、角色名改过、引用缺失，一律进冲突清单。
 *      账号数据错了没人能一眼看出来，所以宁可让人读一份清单。
 *   2. **口令不迁移**：IAM 文件永不含 `passwordHash`；迁移后由管理员用
 *      `modu admin credential set` 逐个设置（首个口令的解法，端点没有——见 credentialCli.ts 头注释）。
 *      旧摘要即使存在也不带走。
 *   3. **超管兜底**：候选里必须有 super_admin，否则整份候选不可用（`applyIamSet` 也会拒）。
 *   4. **幂等**：同一份输入跑两次得到同一份字节（角色 id 由 code 派生、用户 id 保留原 id）。
 */
import type { IamAuthFile, IamAuthUser } from "../iam/projectFile.ts";
import type { SystemRoleSeed, SystemSpec, SystemUserSeed } from "./spec.ts";

export interface SkeletonRole {
  id?: string;
  code: string;
  name: string;
  description?: string;
  /** 旧骨架的 dataScope：IAM 挂在权限码上，迁移不带走（见 conflicts 的 DATA_SCOPE_DROPPED） */
  dataScope?: string;
  isBuiltin?: boolean;
  isProtected?: boolean;
  sort?: number;
  status?: string;
}

export interface SkeletonUser {
  id?: string;
  username: string;
  nickname?: string;
  email?: string;
  mobile?: string;
  orgCode?: string;
  remark?: string;
  status?: string;
  roleCodes?: string[];
}

export interface MigrationInput {
  users: SkeletonUser[];
  roles: SkeletonRole[];
  /** 当前授权（新项目为 undefined：纯引导） */
  iam?: IamAuthFile;
}

export type ConflictKind =
  | "USER_ID_CONFLICT"
  | "USER_MERGED"
  | "ROLE_DIVERGED"
  | "ROLE_ID_CONFLICT"
  | "DANGLING_ROLE"
  | "SUPER_ADMIN_ROLE_CREATED"
  | "SUPER_ADMIN_INFERRED"
  | "NO_SUPER_ADMIN"
  | "DATA_SCOPE_DROPPED"
  | "PASSWORD_DROPPED";

export interface MigrationConflict {
  kind: ConflictKind;
  severity: "blocking" | "warning";
  subject: string;
  detail: string;
  /** 迁移采用了什么处理（人读的一句话；blocking 时是「必须先决定」） */
  resolution: string;
}

export interface MigrationStats {
  rolesAdded: number;
  rolesKept: number;
  usersAdded: number;
  usersMerged: number;
  linksAdded: number;
  superAdmins: number;
}

export interface MigrationPlan {
  /** 没有 blocking 冲突时才为 true（candidate 一定存在） */
  ok: boolean;
  candidate: IamAuthFile;
  conflicts: MigrationConflict[];
  stats: MigrationStats;
}

const SUPER_ADMIN_CODE = "super_admin";
const SUPER_ADMIN_ROLE_ID = "role_super";

function cloneIam(iam: IamAuthFile | undefined): IamAuthFile {
  if (!iam) return { version: 1, users: [], roles: [], userRoles: [], orgs: [], rolePermissions: [] };
  return {
    version: 1,
    users: iam.users.map((user) => ({ ...user })),
    roles: iam.roles.map((role) => ({ ...role })),
    userRoles: iam.userRoles.map((link) => ({ ...link })),
    orgs: iam.orgs.map((org) => ({ ...org })),
    rolePermissions: iam.rolePermissions.map((grant) => ({ ...grant })),
  };
}

/** 角色 id：优先沿用旧骨架 id（可追溯），其次按 code 派生（幂等） */
function roleIdOf(role: SkeletonRole, taken: Set<string>): { id: string; conflict: boolean } {
  const preferred = role.id && !taken.has(role.id) ? role.id : `role_${role.code}`;
  if (!taken.has(preferred)) return { id: preferred, conflict: false };
  let suffix = 2;
  while (taken.has(`role_${role.code}_${suffix}`)) suffix += 1;
  return { id: `role_${role.code}_${suffix}`, conflict: true };
}

/** 用户 id：优先沿用旧骨架 id，其次按用户名派生 */
function userIdOf(user: SkeletonUser, taken: Set<string>): { id: string; conflict: boolean } {
  const preferred = user.id && !taken.has(user.id) ? user.id : `usr_${String(user.username).toLowerCase()}`;
  if (!taken.has(preferred)) return { id: preferred, conflict: false };
  let suffix = 2;
  while (taken.has(`usr_${String(user.username).toLowerCase()}_${suffix}`)) suffix += 1;
  return { id: `usr_${String(user.username).toLowerCase()}_${suffix}`, conflict: true };
}

/**
 * 算一份迁移候选。
 *
 * 顺序讲究：先角色（用户要引用角色 id）、再用户、最后超管兜底。
 * 反过来会在「角色刚加进去还没 id」时判用户角色缺失。
 */
export function planAccountMigration(input: MigrationInput): MigrationPlan {
  const candidate = cloneIam(input.iam);
  const conflicts: MigrationConflict[] = [];
  const stats: MigrationStats = {
    rolesAdded: 0,
    rolesKept: 0,
    usersAdded: 0,
    usersMerged: 0,
    linksAdded: 0,
    superAdmins: 0,
  };

  // ---------------- 角色 ----------------
  const roleIdByCode = new Map(candidate.roles.map((role) => [String(role.code), String(role.id)]));
  const takenRoleIds = new Set(candidate.roles.map((role) => String(role.id)));
  const droppedScopes: string[] = [];

  for (const role of input.roles) {
    if (!role.code) continue;
    if (role.dataScope) droppedScopes.push(role.code);
    const existingId = roleIdByCode.get(role.code);
    if (existingId) {
      const existing = candidate.roles.find((item) => String(item.id) === existingId)!;
      stats.rolesKept += 1;
      if (String(existing.name ?? "") !== role.name) {
        conflicts.push({
          kind: "ROLE_DIVERGED",
          severity: "warning",
          subject: role.code,
          detail: `旧骨架名称「${role.name}」，IAM 里是「${String(existing.name ?? "")}」`,
          resolution: "保留 IAM 的名称（IAM 是授权事实源，页面上的改名以它为准）",
        });
      }
      continue;
    }
    const resolved = roleIdOf(role, takenRoleIds);
    // 只要「旧 id 没被沿用」就要留记录：旧 id 可能还挂在审计、提案或对端引用上
    if (resolved.conflict || (role.id && role.id !== resolved.id)) {
      conflicts.push({
        kind: "ROLE_ID_CONFLICT",
        severity: "warning",
        subject: role.code,
        detail: `旧 id ${role.id ?? "(无)"} 未被沿用，改用 ${resolved.id}`,
        resolution: "按新 id 新建；旧 id 上的任何引用都不会被自动改写",
      });
    }
    takenRoleIds.add(resolved.id);
    roleIdByCode.set(role.code, resolved.id);
    candidate.roles.push({
      id: resolved.id,
      code: role.code,
      name: role.name,
      description: role.description,
      isBuiltin: role.isBuiltin === true,
      isProtected: role.isProtected === true,
      sort: Number.isFinite(Number(role.sort)) ? Number(role.sort) : candidate.roles.length + 1,
    } as IamAuthFile["roles"][number]);
    stats.rolesAdded += 1;
  }

  if (droppedScopes.length > 0) {
    conflicts.push({
      kind: "DATA_SCOPE_DROPPED",
      severity: "warning",
      subject: droppedScopes.join("、"),
      detail: "旧骨架的数据范围挂在角色上；IAM 的数据范围挂在「角色 × 权限码」上，没有整体迁移的对象",
      resolution: "迁移后在权限矩阵里按权限码逐条设范围（cockpit R3）；此处不写第二个存储",
    });
  }

  // ---------------- 用户 ----------------
  const userIdByName = new Map(candidate.users.map((user) => [String(user.username), String(user.id)]));
  const takenUserIds = new Set(candidate.users.map((user) => String(user.id)));
  const existingLinks = new Set(candidate.userRoles.map((link) => `${String(link.userId)}::${String(link.roleId)}`));
  let passwordDropped = 0;

  for (const user of input.users) {
    const username = String(user.username ?? "").trim().toLowerCase();
    if (!username) continue;
    if (user.status === "disabled" || user.status === "active") {
      // 旧骨架有摘要；迁移不带走（iam.json 永不含 passwordHash）
      passwordDropped += 1;
    }

    let userId = userIdByName.get(username);
    if (userId) {
      stats.usersMerged += 1;
      const existing = candidate.users.find((item) => String(item.id) === userId)!;
      if (user.id && String(user.id) !== userId) {
        conflicts.push({
          kind: "USER_MERGED",
          severity: "warning",
          subject: username,
          detail: `旧骨架 id ${user.id} 与 IAM 里的 ${userId} 不是同一个（同名）`,
          resolution: "按用户名合并到 IAM 的用户，旧 id 仅作历史记录",
        });
      }
      // 合并：补空缺的联系方式，不覆盖 IAM 已有值
      if (existing.nickname === undefined && user.nickname) existing.nickname = user.nickname;
      if (existing.email === undefined && user.email) existing.email = user.email;
      if (existing.mobile === undefined && user.mobile) existing.mobile = user.mobile;
    } else {
      const resolved = userIdOf(user, takenUserIds);
      if (resolved.conflict || (user.id && user.id !== resolved.id)) {
        conflicts.push({
          kind: "USER_ID_CONFLICT",
          severity: "warning",
          subject: username,
          detail: `旧 id ${user.id ?? "(无)"} 未被沿用，改用 ${resolved.id}`,
          resolution: "按新 id 新建；旧 id 上的引用（审计、会话）不会被改写",
        });
      }
      takenUserIds.add(resolved.id);
      userIdByName.set(username, resolved.id);
      userId = resolved.id;
      const now = Date.now();
      const created: IamAuthUser & { remark?: string; orgCode?: string } = {
        id: resolved.id,
        username,
        nickname: user.nickname?.trim() || username,
        email: user.email?.trim() || undefined,
        mobile: user.mobile?.trim() || undefined,
        // 项目侧扩展字段：IAM 校验器不拒绝未知字段，页面靠它们显示"组织编码/备注"
        orgCode: user.orgCode?.trim() || undefined,
        remark: user.remark?.trim() || undefined,
        status: user.status === "disabled" ? "disabled" : "active",
        createdAt: now,
        updatedAt: now,
      } as IamAuthUser & { remark?: string; orgCode?: string };
      candidate.users.push(created);
      stats.usersAdded += 1;
    }

    for (const code of user.roleCodes ?? []) {
      const roleId = roleIdByCode.get(code);
      if (!roleId) {
        conflicts.push({
          kind: "DANGLING_ROLE",
          severity: "warning",
          subject: `${username} → ${code}`,
          detail: "旧骨架里引用了这个角色，但角色清单与 IAM 里都没有它",
          resolution: "跳过这条绑定；需要的话先补角色再重跑",
        });
        continue;
      }
      const key = `${userId}::${roleId}`;
      if (existingLinks.has(key)) continue;
      existingLinks.add(key);
      candidate.userRoles.push({ userId: userId!, roleId });
      stats.linksAdded += 1;
    }
  }

  if (passwordDropped > 0) {
    conflicts.push({
      kind: "PASSWORD_DROPPED",
      severity: "warning",
      subject: `${passwordDropped} 个账号`,
      detail: "旧骨架的口令摘要不迁移（iam.json 永不含 passwordHash）",
      resolution: "迁移后用 `modu admin credential set` 逐个设置；登录走服务端 scrypt 凭据表",
    });
  }

  // ---------------- 超管兜底 ----------------
  let superRoleId = candidate.roles.find((role) => String(role.code) === SUPER_ADMIN_CODE)?.id;
  if (!superRoleId) {
    const id = takenRoleIds.has(SUPER_ADMIN_ROLE_ID) ? `role_super_${candidate.roles.length + 1}` : SUPER_ADMIN_ROLE_ID;
    candidate.roles.push({
      id,
      code: SUPER_ADMIN_CODE,
      name: "超级管理员",
      description: "全平台权限；由账号迁移创建。",
      isBuiltin: true,
      isProtected: true,
      sort: 0,
    } as IamAuthFile["roles"][number]);
    superRoleId = id;
    conflicts.push({
      kind: "SUPER_ADMIN_ROLE_CREATED",
      severity: "warning",
      subject: SUPER_ADMIN_CODE,
      detail: "IAM 里没有 super_admin 角色",
      resolution: "新建该角色（不新建的话端点与 CLI 都无法判断「谁能改授权」）",
    });
  }

  const hasSuper = candidate.userRoles.some((link) => String(link.roleId) === String(superRoleId));
  if (!hasSuper) {
    // 谁当超管？旧骨架里「受保护角色 / 管理员角色」的成员优先，其次第一个启用的账号
    const adminCodes = new Set(
      input.roles
        .filter((role) => role.isProtected === true || role.code === "sys_admin")
        .map((role) => role.code),
    );
    const candidates = input.users
      .filter((user) => user.status !== "disabled")
      .map((user) => ({
        username: String(user.username ?? "").trim().toLowerCase(),
        admin: (user.roleCodes ?? []).some((code) => adminCodes.has(code)),
      }))
      .filter((item) => item.username);
    const picked = candidates.find((item) => item.admin) ?? candidates[0];
    if (!picked) {
      conflicts.push({
        kind: "NO_SUPER_ADMIN",
        severity: "blocking",
        subject: SUPER_ADMIN_CODE,
        detail: "既有的 IAM 与待迁移账号里都没有可用的启用账号",
        resolution: "用 `modu admin iam set --file` 手工写一份含 super_admin 的授权再迁移",
      });
    } else {
      const userId = userIdByName.get(picked.username)!;
      candidate.userRoles.push({ userId, roleId: String(superRoleId) });
      conflicts.push({
        kind: "SUPER_ADMIN_INFERRED",
        severity: "warning",
        subject: picked.username,
        detail: picked.admin ? "该账号在旧骨架里是管理员角色成员" : "没有任何管理员角色成员，取第一个启用的账号",
        resolution: "授予 super_admin；请人工确认这个人是否该有最高权限",
      });
      stats.linksAdded += 1;
    }
  }

  stats.superAdmins = candidate.userRoles.filter((link) => String(link.roleId) === String(superRoleId)).length;
  const ok = !conflicts.some((item) => item.severity === "blocking") && stats.superAdmins > 0;

  return { ok, candidate, conflicts, stats };
}

/** 从 `system.json` 的 seed 段造迁移输入（新项目引导用） */
export function skeletonFromSpecSeed(spec: SystemSpec): { users: SkeletonUser[]; roles: SkeletonRole[] } {
  const roles: SkeletonRole[] = (spec.seed?.roles ?? []).map((role: SystemRoleSeed) => ({
    code: role.code,
    name: role.name,
    description: role.description,
    dataScope: role.dataScope,
    isBuiltin: role.isBuiltin ?? true,
    isProtected: role.isProtected ?? false,
    sort: role.sort,
  }));
  const users: SkeletonUser[] = (spec.seed?.users ?? []).map((user: SystemUserSeed) => ({
    username: user.username,
    nickname: user.nickname,
    email: user.email,
    mobile: user.mobile,
    orgCode: user.orgCode,
    roleCodes: user.roleCodes ?? [],
    status: "active",
  }));
  return { users, roles };
}

/** 人读的冲突清单（CLI 与页面共用一份措辞） */
export function formatConflicts(conflicts: MigrationConflict[]): string[] {
  return conflicts.map((item) => `${item.severity === "blocking" ? "✗" : "!"} [${item.kind}] ${item.subject}：${item.detail} → ${item.resolution}`);
}
