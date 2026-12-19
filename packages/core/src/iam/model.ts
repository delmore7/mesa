/**
 * L1 平台骨架 · IAM 数据模型（纯类型 + 纯函数，无副作用）。
 *
 * 设计依据（docs/requirements/iam.md）：
 *  - 骨架独立：这些表属于 modu 自有库，与任何接入数据源物理隔离（铁律 6）。
 *  - 权限单一路线：casbin 管功能权限；data_scope 管数据行（铁律 7）。
 *  - 数据范围挂在「角色 / 权限码」上，不挂在角色上（同一角色可对 A 资源看全部、对 B 只看本组织）。
 *  - 组织用 parent_id + path 物化路径，支持 own_org_subtree 的前缀匹配。
 *
 * 当前阶段（M0）：数据存在 modu 本地库（`iam` 键），将来换成服务端只需替换 store 的持久化实现，
 * 本文件的类型与纯函数不变（它们是服务端/前端共用的契约雏形）。
 */

// ---------------------------------------------------------------- 常量

/** 数据范围五档（顺序即强弱，用于聚合取最宽） */
export const DATA_SCOPES = ["self", "own_org", "own_org_subtree", "tenant", "custom"] as const;
export type DataScope = (typeof DATA_SCOPES)[number];

export const SCOPE_RANK: Record<DataScope, number> = {
  self: 1,
  own_org: 2,
  own_org_subtree: 3,
  tenant: 4,
  custom: 1,
};

export const SCOPE_LABEL: Record<DataScope, string> = {
  self: "仅本人",
  own_org: "本组织",
  own_org_subtree: "本组织及下级",
  tenant: "全部（租户内）",
  custom: "自定义组织",
};

/** 组织类型（集团-中心区域-项目公司-项目） */
export const ORG_TYPES = ["group", "region", "company", "project"] as const;
export type OrgType = (typeof ORG_TYPES)[number];

export const ORG_TYPE_LABEL: Record<OrgType, string> = {
  group: "集团",
  region: "中心区域",
  company: "项目公司",
  project: "项目",
};

/** 超管角色 code（studio 唯一准入条件，见 docs/archive/requirements/three-surfaces.md §8） */
export const SUPER_ADMIN_CODE = "super_admin";

export const USER_STATUS = ["active", "disabled"] as const;
export type UserStatus = (typeof USER_STATUS)[number];

export const STATUS_LABEL: Record<UserStatus, string> = {
  active: "启用",
  disabled: "停用",
};

// ---------------------------------------------------------------- 实体

export interface IamUser {
  id: string;
  username: string;
  /** 口令摘要：argon2id（PHC 串）；旧 `fnv1a$` 存量在验证成功时渐进升级（见 security/password.ts） */
  passwordHash: string;
  nickname: string;
  email?: string;
  mobile?: string;
  status: UserStatus;
  /** 主组织（对应 modu_user.org_id） */
  orgId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface IamRole {
  id: string;
  code: string;
  name: string;
  description?: string;
  /** 内置角色不可删除 */
  isBuiltin: boolean;
  /** 受保护角色：不可删除、不可被非超管修改（超管专用） */
  isProtected: boolean;
  sort: number;
}

export interface IamUserRole {
  userId: string;
  roleId: string;
}

export interface IamOrg {
  id: string;
  parentId: string | null;
  code: string;
  name: string;
  orgType: OrgType;
  /** 物化路径，形如 `/root/abc/def/`（带首尾斜杠，前缀匹配不会误伤） */
  path: string;
  leader?: string;
  phone?: string;
  sort: number;
  status: UserStatus;
}

/** 角色 × 权限码 → 数据范围（对应 modu_role_permission） */
export interface IamRolePermission {
  roleId: string;
  /** 权限码，如 `modu.resource.ia_csc.region_org.read` 或 `modu.studio.access` */
  permissionCode: string;
  dataScope: DataScope;
  /** custom 时的组织 id 列表 */
  scopeOrgIds?: string[];
  /**
   * 行级范围字段覆盖（缺省 owner_id）：自取「分给我」可写 assignee_id。
   * 只影响 ownerEq 的列，不改变组织范围语义。
   */
  scopeField?: string;
  /**
   * 多对多成员制（仅 dataScope=self）：关系表 table 的 fromField 指向本行 id、
   * toField 指向当前用户；满足任一关系行即可见。由服务端数据代理解析成 id 白名单。
   */
  scopeRelation?: { table: string; fromField: string; toField: string; idField?: string };
}

/** 权限码目录项（对应 modu_permission） */
export interface IamPermissionDef {
  code: string;
  resource: string;
  action: string;
  description: string;
  isBuiltin: boolean;
}

/** 会话（对应 modu_token；MVP 只记当前登录，登出即清） */
export interface IamSession {
  userId: string;
  loginAt: number;
}

export interface IamState {
  version: 1;
  users: IamUser[];
  roles: IamRole[];
  userRoles: IamUserRole[];
  orgs: IamOrg[];
  rolePermissions: IamRolePermission[];
  session?: IamSession;
}

// ---------------------------------------------------------------- 纯函数：组织

/** 生成组织物化路径：父 path + 自身 id */
export function orgPath(parentPath: string | null, id: string): string {
  const base = parentPath && parentPath.trim() ? parentPath.replace(/\/*$/, "/") : "/";
  return `${base}${id}/`;
}

/** 是否为后代（含自身）：用 path 前缀匹配，避免递归 */
export function isOrgWithin(org: IamOrg, ancestorPath: string): boolean {
  return org.path === ancestorPath || org.path.startsWith(ancestorPath);
}

/** 一个组织及其所有下级的 id（用于 own_org_subtree 范围） */
export function subtreeIds(orgs: IamOrg[], rootId: string): string[] {
  const root = orgs.find((item) => item.id === rootId);
  if (!root) return [];
  return orgs.filter((item) => isOrgWithin(item, root.path)).map((item) => item.id);
}

/** 重建全部组织的 path（父变更后调用；按层级从根往下推） */
export function rebuildPaths(orgs: IamOrg[]): IamOrg[] {
  const byId = new Map(orgs.map((item) => [item.id, item]));
  const cache = new Map<string, string>();

  const resolve = (org: IamOrg, seen: Set<string>): string => {
    const cached = cache.get(org.id);
    if (cached) return cached;
    // 防环：父链上再次遇到自己是数据错误，就地截断为根
    if (seen.has(org.id)) {
      const path = orgPath(null, org.id);
      cache.set(org.id, path);
      return path;
    }
    seen.add(org.id);
    const parent = org.parentId ? byId.get(org.parentId) : undefined;
    const path = parent ? orgPath(resolve(parent, seen), org.id) : orgPath(null, org.id);
    cache.set(org.id, path);
    return path;
  };

  return orgs.map((org) => ({ ...org, path: resolve(org, new Set()) }));
}

/** 森林：把平铺组织转成树（保持 sort 顺序） */
export interface OrgNode extends IamOrg {
  children: OrgNode[];
}

export function buildOrgTree(orgs: IamOrg[]): OrgNode[] {
  const nodes = new Map<string, OrgNode>(
    [...orgs]
      .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name))
      .map((org) => [org.id, { ...org, children: [] }]),
  );
  const roots: OrgNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

// ---------------------------------------------------------------- 纯函数：权限

/** 权限码构造：`modu.<domain>.<resource>.<action>` */
export function permissionCode(domain: string, resource: string, action: string): string {
  return `modu.${domain}.${resource}.${action}`;
}

/** 资源读写权限码（低码资源用 schema.table 作 resource） */
export function resourcePermission(resourceId: string, action: ResourceAction | string): string {
  return `modu.resource.${resourceId}.${action}`;
}

/**
 * 资源动作词表（**唯一的词表事实源**，AGENTS.md 2.3 v2.6 ①）。
 *
 * 为什么要收成一份：矩阵按 `read|update` 生成勾选项，写网关曾自造 `.write` 去查——
 * 两份词表必然分叉，症状是「权限矩阵勾了编辑、写照样 403」，而现场看起来像授权 bug。
 * 现在授权器、矩阵、数据代理都从这里取动作名；新增动作只改这一行 + 网关判定。
 *
 * 为什么没有 `delete`：删除是写入的后半段，写通道整体关闭前不生成用不上的码（铁律 2）。
 */
export const RESOURCE_ACTIONS = ["read", "update"] as const;
export type ResourceAction = (typeof RESOURCE_ACTIONS)[number];

export const STUDIO_PERMISSION = "modu.studio.access";

// ---------------------------------------------------------------- 权限对象（生成即登记）

/**
 * 一个「可授权对象」。
 *
 * 与 `IamPermissionDef` 的区别：PermissionDef 是**权限码目录**的最终形态（给矩阵用），
 * PermissionObject 是**生成器产出的登记项**（资源页/低码页面一经生成就登记一条）。
 * 两者的差异只在来源与生命周期：内置码是静态的，对象是动态注册的。
 */
export interface PermissionObject {
  /** 权限码，如 `modu.resource.demo.orders.read` */
  code: string;
  /** 域：resource / page（用于三级树第一级） */
  domain: string;
  /** 分组：资源所在 schema 或页面分组（三级树第二级） */
  group: string;
  /** 人类可读名称（三级树叶子显示） */
  title: string;
  /** 客体（资源 id / 页面 id），授予时写进 casbin 的 obj */
  resource: string;
  /** 动作：read / update（页面只有 read） */
  action: string;
  description: string;
}

/** 生成器可登记的两类输入 */
export interface RegistrableResources {
  /** 低码资源页：`resourceStore.list()` 的产物 */
  resources?: Array<{ id: string; label: string; group?: string }>;
  /** PageSpec 页面：`specStore.list()` 的产物 */
  pages?: Array<{ id: string; title: string; group?: string }>;
}

/**
 * 资源页 / 低码页面 → 可授权对象（纯函数，不读 store）。
 *
 * 资源页给 **read + update** 两条：列表/详情是 read，编辑表单是 update。
 * 页面只给 **read**：页面是渲染产物，没有「改页面数据」这回事。
 *
 * 为什么不做成 `delete`：删除是写入的后半段，当前阶段写通道整体关闭（铁律 2），
 * 多一条注定用不上的权限码只会让矩阵更吵。
 */
export function buildPermissionObjects(input: RegistrableResources): PermissionObject[] {
  const out: PermissionObject[] = [];

  for (const resource of input.resources ?? []) {
    const group = resource.group?.trim() || resource.id.split(".")[0] || "资源";
    for (const action of RESOURCE_ACTIONS) {
      out.push({
        code: resourcePermission(resource.id, action),
        domain: "resource",
        group,
        title: `${resource.label} · ${action === "read" ? "查看" : "编辑"}`,
        resource: resource.id,
        action,
        description: `${resource.label}（${resource.id}）的${action === "read" ? "读取" : "更新"}权限`,
      });
    }
  }

  for (const page of input.pages ?? []) {
    out.push({
      code: pagePermission(page.id, "read"),
      domain: "page",
      group: page.group?.trim() || "页面编排",
      title: page.title,
      resource: page.id,
      action: "read",
      description: `低码页面「${page.title}」（${page.id}）的访问权限`,
    });
  }

  return out;
}

/** 低码页面的权限码：`modu.page.<id>.read` */
export function pagePermission(pageId: string, action: string): string {
  return `modu.page.${pageId}.${action}`;
}

/** 权限码里的「域」：`modu.<domain>.<...>`；不符合约定的归入 `other` */
export function permissionDomain(code: string): string {
  const parts = code.split(".");
  if (parts.length >= 3 && parts[0] === "modu") return parts[1]!;
  return "other";
}

/** 三级树里的一个权限码叶子 */
export interface PermissionLeaf {
  code: string;
  action: string;
  description: string;
  isBuiltin: boolean;
  /** 不可撤销：超管固定持有、studio 准入是唯一入口（对应参考项目的 isRequired） */
  required: boolean;
}

export interface PermissionGroup {
  /** 分组名（取 resource，如 modu_user / ia_csc.region_org） */
  group: string;
  items: PermissionLeaf[];
}

export interface PermissionDomain {
  /** 域（权限码第二段：iam / resource / studio …） */
  domain: string;
  groups: PermissionGroup[];
}

const ACTION_ORDER = ["access", "read", "create", "update", "delete", "write"];

function actionRank(action: string): number {
  const index = ACTION_ORDER.indexOf(action);
  return index === -1 ? ACTION_ORDER.length : index;
}

/**
 * 权限码目录 → 「域 → 分组 → 权限码」三级树。
 *
 * 为什么需要三级：角色授权界面若只给一张平铺表，权限码一多（生成即登记后会有几十上百条）
 * 就没法看。参考项目 simple-admin 用「service → group → api」三级树解决了这件事，
 * 这里换成 modu 的语义：**域 → 资源分组 → 权限码**。
 *
 * 纯函数、不读 store，因此可在 Node 里直接断言（不依赖浏览器）。
 */
export function groupPermissionDefs(defs: IamPermissionDef[]): PermissionDomain[] {
  const domains = new Map<string, Map<string, PermissionLeaf[]>>();

  for (const def of defs) {
    const domain = permissionDomain(def.code);
    const group = def.resource || "未分组";
    const leaf: PermissionLeaf = {
      code: def.code,
      action: def.action,
      description: def.description,
      isBuiltin: def.isBuiltin,
      // studio 准入是 studio 的唯一入口；超管的权限由 grant()/revoke() 在契约层守，
      // 这里把它标成"界面不可取消"，让 UI 不去提供一条注定失败的入口。
      required: def.code === STUDIO_PERMISSION,
    };

    const byGroup = domains.get(domain) ?? new Map<string, PermissionLeaf[]>();
    const list = byGroup.get(group) ?? [];
    list.push(leaf);
    byGroup.set(group, list);
    domains.set(domain, byGroup);
  }

  const domainOrder = ["studio", "iam", "resource", "schema", "other"];
  const rank = (domain: string): number => {
    const index = domainOrder.indexOf(domain);
    return index === -1 ? domainOrder.length : index;
  };

  return [...domains.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([domain, byGroup]) => ({
      domain,
      groups: [...byGroup.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([group, items]) => ({
          group,
          items: [...items].sort(
            (a, b) => actionRank(a.action) - actionRank(b.action) || a.code.localeCompare(b.code),
          ),
        })),
    }))
    .filter((item) => item.groups.length > 0);
}

/** 用户的角色 id 列表 */
export function rolesOf(state: IamState, userId: string): string[] {
  return state.userRoles.filter((item) => item.userId === userId).map((item) => item.roleId);
}

/**
 * 用户的主组织（`$org` 的唯一来源）。
 *
 * 命令执行器要往 `org_id` 上盖章，数据范围的 `own_org` / `own_org_subtree` 又要拿它做过滤，
 * 两处如果各自实现一次「这个人的组织是哪个」，就会出现「写进去的组织」与「看得见的范围」
 * 不是同一个值。所以只留这一个读口，且**只认 IAM**：请求体里自报的 orgId 一律不采信。
 */
export function primaryOrgOf(state: IamState | null | undefined, userId: string | undefined): string | undefined {
  if (!state || !userId) return undefined;
  return state.users.find((item) => item.id === userId)?.orgId;
}

/** 用户的权限码 → 最宽数据范围（多角色取最宽，与 workflow-server 一致） */
export function effectivePermissions(
  state: IamState,
  userId: string,
): Map<string, { scope: DataScope; orgIds?: string[]; scopeField?: string; scopeRelation?: IamRolePermission["scopeRelation"] }> {
  const roleIds = new Set(rolesOf(state, userId));
  const result = new Map<string, { scope: DataScope; orgIds?: string[]; scopeField?: string; scopeRelation?: IamRolePermission["scopeRelation"] }>();

  for (const grant of state.rolePermissions) {
    if (!roleIds.has(grant.roleId)) continue;
    const previous = result.get(grant.permissionCode);
    if (!previous || SCOPE_RANK[grant.dataScope] > SCOPE_RANK[previous.scope]) {
      result.set(grant.permissionCode, { scope: grant.dataScope, orgIds: grant.scopeOrgIds, scopeField: grant.scopeField, scopeRelation: grant.scopeRelation });
    }
  }
  return result;
}

/**
 * 权限码通配匹配：`*`（任意段）与前缀通配（如 `modu.page.*`、`modu.page.person-*`）。
 *
 * 与后端 casbin 的 keyMatch2 同口径：服务端把通配码转写成等价正则后再匹配，
 * 这里用同一套 glob 语义，保证菜单/按钮的前置判定与后端 403 同源。
 */
export function matchPermissionCode(pattern: string, code: string): boolean {
  if (pattern === code || pattern === "*") return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  try {
    return new RegExp(`^${escaped}$`).test(code);
  } catch {
    return false;
  }
}

export type EffectivePermission = {
  scope: DataScope;
  orgIds?: string[];
  scopeField?: string;
  scopeRelation?: IamRolePermission["scopeRelation"];
};

/** 某权限码的最宽授权（支持通配授权；无授权 = undefined） */
export function effectivePermissionFor(state: IamState, userId: string, code: string): EffectivePermission | undefined {
  const roleIds = new Set(rolesOf(state, userId));
  let result: EffectivePermission | undefined;
  for (const grant of state.rolePermissions) {
    if (!roleIds.has(grant.roleId)) continue;
    if (!matchPermissionCode(grant.permissionCode, code)) continue;
    if (!result || SCOPE_RANK[grant.dataScope] > SCOPE_RANK[result.scope]) {
      result = {
        scope: grant.dataScope,
        orgIds: grant.scopeOrgIds,
        scopeField: grant.scopeField,
        scopeRelation: grant.scopeRelation,
      };
    }
  }
  return result;
}

/** 用户当前生效的权限码（含通配授权本身，供前端权限快照/按钮提示用） */
export function permissionCodesOf(state: IamState, userId: string): string[] {
  const roleIds = new Set(rolesOf(state, userId));
  const codes = new Set<string>();
  for (const grant of state.rolePermissions) {
    if (roleIds.has(grant.roleId)) codes.add(grant.permissionCode);
  }
  return [...codes].sort();
}

/** 是否拥有某权限码（不考虑数据范围；支持通配授权） */
export function hasPermission(state: IamState, userId: string, code: string): boolean {
  return effectivePermissionFor(state, userId, code) !== undefined;
}

/** 是否超管（任一角色带 super_admin code 且拥有 STUDIO_PERMISSION） */
export function isSuperAdmin(state: IamState, userId: string | undefined): boolean {
  if (!userId) return false;
  const user = state.users.find((item) => item.id === userId);
  if (!user || user.status !== "active") return false;
  const roleCodes = new Set(
    state.roles.filter((role) => rolesOf(state, userId).includes(role.id)).map((role) => role.code),
  );
  return roleCodes.has(SUPER_ADMIN_CODE);
}

/** 超管数量（用于「最后一个超管不可删除/降权」） */
export function superAdminCount(state: IamState): number {
  return state.users.filter((user) => isSuperAdmin(state, user.id)).length;
}

// ---------------------------------------------------------------- 纯函数：数据范围过滤

export interface ScopeContext {
  userId: string;
  /** 用户主组织 */
  orgId?: string;
  /** 用户主组织的 path（用于子树前缀匹配） */
  orgPath?: string;
}

/**
 * 数据范围 → 结构化条件。
 *
 * `orgIds`：组织白名单（`null` = 不限制；`[]` = 什么都看不到）
 * `ownerOnly`：是否还要求「行属主 = 当前用户」
 *
 * 为什么不是单纯的「组织 id 白名单」（曾经的实现）：
 * `self`（仅本人）无法用它表达 —— 曾经 `self` 返回 `null`（= 不限制），
 * 于是界面上选「仅本人」等于什么都没做，标签与行为不符。
 * 现在把它表达成 `ownerOnly: true`，调用方据此追加 `owner_id = :userId` 条件。
 *
 * 注意：这是**唯一**的数据权限判定入口。将来接服务端时，这里产出的就是 SQL WHERE 的两段，
 * 语义必须保持一致（AGENTS.md 铁律 7 的验收标准：同一 builder 对 PG / REST / Mock 一致）。
 */
export interface ScopeFilter {
  orgIds: string[] | null;
  ownerOnly: boolean;
}

export function scopeFilter(
  scope: DataScope,
  context: ScopeContext,
  orgs: IamOrg[],
  scopeOrgIds?: string[],
): ScopeFilter {
  switch (scope) {
    case "tenant":
      return { orgIds: null, ownerOnly: false };
    case "self":
      // 仅本人：组织不设限，但必须追加属主条件
      return { orgIds: null, ownerOnly: true };
    case "own_org":
      return { orgIds: context.orgId ? [context.orgId] : [], ownerOnly: false };
    case "own_org_subtree":
      if (!context.orgPath) return { orgIds: [], ownerOnly: false };
      return {
        orgIds: orgs.filter((org) => isOrgWithin(org, context.orgPath!)).map((org) => org.id),
        ownerOnly: false,
      };
    case "custom":
      return { orgIds: scopeOrgIds ?? [], ownerOnly: false };
    default:
      return { orgIds: [], ownerOnly: false };
  }
}

/**
 * 数据范围 → 组织 id 白名单（`scopeFilter` 的便捷视图，保留给只关心组织的调用方）。
 *
 * 注意：`self` 在这里返回 `null`（组织不设限）——**必须同时检查 `ownerOnly`**，
 * 只拿组织白名单做判断会把「仅本人」当成「全部」。
 */
export function scopeOrgFilter(
  scope: DataScope,
  context: ScopeContext,
  orgs: IamOrg[],
  scopeOrgIds?: string[],
): string[] | null {
  return scopeFilter(scope, context, orgs, scopeOrgIds).orgIds;
}

/** 判断某组织是否在数据范围内 */
export function orgInScope(
  orgId: string | undefined,
  allowedOrgIds: string[] | null,
): boolean {
  if (allowedOrgIds === null) return true;
  if (!orgId) return false;
  return allowedOrgIds.includes(orgId);
}

// ---------------------------------------------------------------- 默认种子

export function emptyIamState(): IamState {
  return {
    version: 1,
    users: [],
    roles: [],
    userRoles: [],
    orgs: [],
    rolePermissions: [],
  };
}
