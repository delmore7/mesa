/**
 * IAM 项目文件（`.modu/iam.json`）的拆分/合并纯函数（studio-scope.md §1b 凭据模型）。
 *
 * 为什么单独一个模块：拆分要同时被 `config/workspaceSource.ts`（studio 项目模式）与
 * `config/hubSource.ts`（workbench hub 模式）使用；而它只依赖 iam 的类型，不依赖任何
 * ConfigSource —— 保持纯函数便于 verify:workspace / verify:iam 直接断言。
 *
 * 铁的边界（§1b 硬约束）：
 *  - **授权数据**（users 无 passwordHash / roles / userRoles / orgs / rolePermissions）
 *    才允许进项目文件 —— 项目目录要进 git，弱哈希进文件 = 可离线爆破；
 *  - **口令材料**（userId → 摘要）与 **session** 是运行态/本机态，只落浏览器本地键
 *    `oct-modu:<appId>:iam-credentials:v1` / `oct-modu:<appId>:iam-session:v1`；
 *  - 即使输入里带了凭据字段（手编文件/旧数据），sanitize 也会剥掉 —— 防御性，不靠调用方自觉。
 */
import type {
  IamOrg,
  IamRole,
  IamRolePermission,
  IamSession,
  IamState,
  IamUser,
  IamUserRole,
} from "./model.ts";

/** 项目文件里的用户：授权字段，无口令摘要 */
export type IamAuthUser = Omit<IamUser, "passwordHash">;

/** `.modu/iam.json` 的形状：纯授权数据 */
export interface IamAuthFile {
  version: 1;
  users: IamAuthUser[];
  roles: IamRole[];
  userRoles: IamUserRole[];
  orgs: IamOrg[];
  rolePermissions: IamRolePermission[];
}

/** 本地凭据键的内容：userId → 口令摘要（只存浏览器本地库） */
export type IamCredentials = Record<string, string>;

/** 把完整运行态拆成「文件 / 凭据 / 会话」三份 */
export function splitIamState(state: IamState): {
  auth: IamAuthFile;
  credentials: IamCredentials;
  session: IamSession | undefined;
} {
  const credentials: IamCredentials = {};
  for (const user of state.users) {
    if (user.passwordHash) credentials[user.id] = user.passwordHash;
  }
  const { session, ...rest } = state;
  return {
    auth: { ...rest, users: state.users.map(stripPasswordHash) },
    credentials,
    session,
  };
}

/** 把「文件 / 凭据 / 会话」合成完整运行态（无凭据的用户 passwordHash 置空串，登录侧判空） */
export function mergeIamState(
  auth: IamAuthFile,
  credentials: IamCredentials | undefined,
  session: IamSession | undefined,
): IamState {
  return {
    version: 1,
    users: auth.users.map((user) => ({ ...user, passwordHash: credentials?.[user.id] ?? "" })),
    roles: auth.roles,
    userRoles: auth.userRoles,
    orgs: auth.orgs,
    rolePermissions: auth.rolePermissions,
    session,
  };
}

/**
 * 校验并防御性清洗一段待入文件的 iam 内容（loadFromProject / hub 载荷共用）。
 * 形状非法返回 `{ problem }`（调用方进 WorkspaceLoadIssue，不静默）；
 * 形状合法但混入凭据字段时剥掉并返回 `stripped` 提示（不丢弃整个文件）。
 */
export function sanitizeIamAuth(raw: unknown): {
  auth?: IamAuthFile;
  problem?: string;
  stripped?: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { problem: "内容不是对象" };
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return { problem: "缺少 version: 1" };
  if (!Array.isArray(record.users)) return { problem: "缺少 users 数组" };
  const strippedParts: string[] = [];
  const users: IamAuthUser[] = [];
  for (const entry of record.users) {
    if (!entry || typeof entry !== "object") return { problem: "users 里有非对象项" };
    const user = entry as Record<string, unknown>;
    if (typeof user.id !== "string" || !user.id || typeof user.username !== "string") {
      return { problem: "users 里有缺少 id/username 的项" };
    }
    if ("passwordHash" in user) {
      strippedParts.push(`用户 ${String(user.username)} 的 passwordHash`);
      const { passwordHash: _ignored, ...rest } = user;
      users.push(rest as IamAuthUser);
      continue;
    }
    users.push(user as IamAuthUser);
  }
  if ("session" in record) strippedParts.push("session");
  const { session: _ignoredSession, passwordHash: _ignoredHash, ...auth } = record;
  return {
    auth: {
      ...(auth as unknown as IamAuthFile),
      version: 1,
      users,
    },
    stripped: strippedParts.length > 0 ? strippedParts.join("、") : undefined,
  };
}

/** 断言一个值里没有任何凭据字段（verify:workspace / verify:hub 的机器断言用） */
export function iamAuthHasCredentials(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if ("passwordHash" in record || "session" in record) return true;
  if (Array.isArray(record.users)) {
    return record.users.some(
      (user) => user && typeof user === "object" && "passwordHash" in user,
    );
  }
  return false;
}

function stripPasswordHash(user: IamUser): IamAuthUser {
  const { passwordHash: _ignored, ...rest } = user;
  return rest;
}
