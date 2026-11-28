/**
 * IAM 初始种子：首次启动时创建「集团 → 中心区域 → 项目公司 → 项目」四层组织、
 * 三个内置角色、一个超管账号。
 *
 * MVP 原则：种子只保证「能登录、能看到自己的组织、能配权限」三条链路畅通，
 * 不做复杂的初始化向导。
 */
import {
  ORG_TYPES,
  SUPER_ADMIN_CODE,
  orgPath,
  resourcePermission,
  STUDIO_PERMISSION,
  type IamOrg,
  type IamPermissionDef,
  type IamRole,
  type IamRolePermission,
  type IamState,
  type IamUser,
  type OrgType,
} from "./model.ts";
import { DEMO_PASSWORD, hashPassword, verifyPassword } from "../security/password.ts";

/** 演示账号的初始密码（首次登录后应修改；服务端落地后改为强制改密） */
export const SEED_PASSWORD = DEMO_PASSWORD;

/**
 * 口令摘要：实现已上提到 `security/password.ts`（项目骨架 `system/` 也要用同一份），
 * 2026-11 起为 argon2id + 旧 fnv1a 渐进升级。这里保留导出名，避免改动既有调用方与契约测试。
 */
export { hashPassword, verifyPassword };

function orgId(seq: number): string {
  return `org_${String(seq).padStart(3, "0")}`;
}

/** 种子组织：一个集团 → 一个区域 → 两个公司 → 各一个项目 */
function seedOrgs(): IamOrg[] {
  const specs: Array<{
    id: string;
    parentId: string | null;
    code: string;
    name: string;
    orgType: OrgType;
    sort: number;
  }> = [
    { id: orgId(1), parentId: null, code: "HQ", name: "示例集团", orgType: ORG_TYPES[0], sort: 1 },
    { id: orgId(2), parentId: orgId(1), code: "EAST", name: "华东区域", orgType: ORG_TYPES[1], sort: 1 },
    { id: orgId(3), parentId: orgId(2), code: "SHA", name: "上海项目公司", orgType: ORG_TYPES[2], sort: 1 },
    { id: orgId(4), parentId: orgId(3), code: "SHA-01", name: "上海一号厂", orgType: ORG_TYPES[3], sort: 1 },
    { id: orgId(5), parentId: orgId(2), code: "HZ", name: "杭州项目公司", orgType: ORG_TYPES[2], sort: 2 },
    { id: orgId(6), parentId: orgId(5), code: "HZ-01", name: "杭州一号厂", orgType: ORG_TYPES[3], sort: 1 },
  ];

  // 按层级顺序生成 path（父一定在子前面）
  const pathById = new Map<string, string>();
  return specs.map((spec) => {
    const parentPath = spec.parentId ? (pathById.get(spec.parentId) ?? null) : null;
    const path = orgPath(parentPath, spec.id);
    pathById.set(spec.id, path);
    return {
      id: spec.id,
      parentId: spec.parentId,
      code: spec.code,
      name: spec.name,
      orgType: spec.orgType,
      path,
      sort: spec.sort,
      status: "active" as const,
    } satisfies IamOrg;
  });
}

function seedRoles(): IamRole[] {
  return [
    {
      id: "role_super",
      code: SUPER_ADMIN_CODE,
      name: "超级管理员",
      description: "全平台权限；studio 的唯一准入条件。可以是实施人员，也可以是客户管理员。",
      isBuiltin: true,
      isProtected: true,
      sort: 1,
    },
    {
      id: "role_admin",
      code: "org_admin",
      name: "组织管理员",
      description: "管理本组织及下级组织的成员与数据，不能进入 studio。",
      isBuiltin: true,
      isProtected: false,
      sort: 2,
    },
    {
      id: "role_member",
      code: "member",
      name: "普通成员",
      description: "只读自己参与的业务数据。",
      isBuiltin: true,
      isProtected: false,
      sort: 3,
    },
  ];
}

function seedUsers(now: number): IamUser[] {
  return [
    {
      id: "user_admin",
      username: "admin",
      passwordHash: hashPassword(SEED_PASSWORD),
      nickname: "系统管理员",
      status: "active",
      // 挂在集团根节点：data_scope=tenant 时不受组织限制
      orgId: orgId(1),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "user_sha",
      username: "sha_admin",
      passwordHash: hashPassword(SEED_PASSWORD),
      nickname: "上海公司管理员",
      status: "active",
      orgId: orgId(3),
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "user_hz",
      username: "hz_admin",
      passwordHash: hashPassword(SEED_PASSWORD),
      nickname: "杭州公司管理员",
      status: "active",
      orgId: orgId(5),
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function seedUserRoles(): IamState["userRoles"] {
  return [
    { userId: "user_admin", roleId: "role_super" },
    { userId: "user_sha", roleId: "role_admin" },
    { userId: "user_hz", roleId: "role_admin" },
  ];
}

/** 权限码目录（内置部分）。低码资源权限由生成器动态登记，不在这里。 */
export function builtinPermissionDefs(): IamPermissionDef[] {
  return [
    {
      code: STUDIO_PERMISSION,
      resource: "studio",
      action: "access",
      description: "进入配置台（studio）。仅超级管理员默认拥有。",
      isBuiltin: true,
    },
    {
      code: "modu.iam.user.read",
      resource: "modu_user",
      action: "read",
      description: "查看用户",
      isBuiltin: true,
    },
    {
      code: "modu.iam.user.write",
      resource: "modu_user",
      action: "write",
      description: "新增/修改/停用用户",
      isBuiltin: true,
    },
    {
      code: "modu.iam.role.read",
      resource: "modu_role",
      action: "read",
      description: "查看角色与权限",
      isBuiltin: true,
    },
    {
      code: "modu.iam.role.write",
      resource: "modu_role",
      action: "write",
      description: "修改角色与权限矩阵",
      isBuiltin: true,
    },
    {
      code: "modu.iam.org.read",
      resource: "modu_org",
      action: "read",
      description: "查看组织架构",
      isBuiltin: true,
    },
    {
      code: "modu.iam.org.write",
      resource: "modu_org",
      action: "write",
      description: "新增/修改/调整组织层级",
      isBuiltin: true,
    },
    {
      code: "modu.schema.read",
      resource: "schema",
      action: "read",
      description: "只读浏览数据源表结构（默认关闭，按客户评估授予）",
      isBuiltin: true,
    },
  ];
}

/**
 * 内置角色的授权（权限码 → 数据范围）。
 * 超管用通配符表达（casbin 侧 p, super_admin, *, *），这里显式列出关键权限码，
 * 便于前端在无 casbin 求值时也能判定；服务端落地后统一由 casbin 主导。
 */
function seedRolePermissions(): IamRolePermission[] {
  const all: IamPermissionDef[] = builtinPermissionDefs();

  const superAdmin: IamRolePermission[] = all.map((def) => ({
    roleId: "role_super",
    permissionCode: def.code,
    dataScope: "tenant" as const,
  }));

  const orgAdmin: IamRolePermission[] = [
    { roleId: "role_admin", permissionCode: "modu.iam.user.read", dataScope: "own_org_subtree" },
    { roleId: "role_admin", permissionCode: "modu.iam.user.write", dataScope: "own_org_subtree" },
    { roleId: "role_admin", permissionCode: "modu.iam.org.read", dataScope: "own_org_subtree" },
    { roleId: "role_admin", permissionCode: "modu.iam.role.read", dataScope: "own_org" },
  ];

  const member: IamRolePermission[] = [
    { roleId: "role_member", permissionCode: "modu.iam.org.read", dataScope: "own_org" },
  ];

  return [...superAdmin, ...orgAdmin, ...member];
}

export function seedIamState(now = Date.now()): IamState {
  return {
    version: 1,
    users: seedUsers(now),
    roles: seedRoles(),
    userRoles: seedUserRoles(),
    orgs: seedOrgs(),
    rolePermissions: seedRolePermissions(),
    session: undefined,
  };
}

/** 演示用：给某资源的读写权限码（供页面生成时登记） */
export function resourcePermissionGrants(
  roleId: string,
  resourceId: string,
  scope: IamState["rolePermissions"][number]["dataScope"] = "own_org_subtree",
): IamRolePermission[] {
  return ["read", "update"].map((action) => ({
    roleId,
    permissionCode: resourcePermission(resourceId, action),
    dataScope: scope,
  }));
}
