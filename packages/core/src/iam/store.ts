/**
 * IAM store：用户 / 角色 / 组织 / 权限 / 会话的唯一读写入口。
 *
 * 铁律 1：只写 modu 自有存储（本地库 `iam` 键），绝不写任何数据源。
 * 铁律 6：骨架独立，不与接入数据源混合。
 *
 * 会话是**内存 + 持久化**：刷新页面保持登录；登出即清。
 * 当前实现是前端态（MVP），服务端落地后把 persistence 换成 API 调用，其余不变。
 */
import { useSyncExternalStore } from "react";
import { getToken, isServerAuthDisabled, isServerMode } from "../server/config.ts";

import { getConfigSource } from "../config/configSource.ts";
import {
  buildOrgTree,
  effectivePermissionFor,
  permissionCodesOf,
  emptyIamState,
  hasPermission,
  isSuperAdmin,
  orgInScope,
  permissionCode,
  rebuildPaths,
  rolesOf,
  scopeFilter,
  SCOPE_RANK,
  subtreeIds,
  superAdminCount,
  SUPER_ADMIN_CODE,
  type PermissionObject,
  type DataScope,
  type IamOrg,
  type IamRole,
  type IamPermissionDef,
  type IamRolePermission,
  type IamState,
  type IamUser,
  type OrgType,
  type OrgNode,
  type ScopeContext,
  type ScopeFilter,
  type UserStatus,
} from "./model.ts";
import { SEED_PASSWORD, seedIamState, verifyPassword, hashPassword, builtinPermissionDefs } from "./seed.ts";
import { effectiveAuthTier } from "./tier.ts";

// ---------------------------------------------------------------- 结果类型

export type IamError =
  | "NOT_FOUND"
  | "INVALID_CREDENTIALS"
  | "USER_DISABLED"
  | "USERNAME_TAKEN"
  | "ROLE_IN_USE"
  | "ROLE_PROTECTED"
  | "LAST_SUPER_ADMIN"
  | "SELF_DEMOTION"
  | "ORG_HAS_CHILDREN"
  | "ORG_HAS_USERS"
  | "ORG_CYCLE"
  | "INVALID_INPUT";

export interface IamResult<T = void> {
  ok: boolean;
  error?: IamError;
  message?: string;
  value?: T;
}

function fail<T = void>(error: IamError, message: string): IamResult<T> {
  return { ok: false, error, message };
}

function done<T>(value?: T): IamResult<T> {
  return { ok: true, value };
}

// ---------------------------------------------------------------- store

class IamStore {
  private state: IamState = emptyIamState();
  private listeners = new Set<() => void>();

  /**
   * 动态注册的可授权对象（生成即登记）。
   *
   * 为什么**不持久化**到 iam 状态里：资源页/低码页面已经是 `resourceStore` / `specStore`
   * 的持久化产物，权限对象是它们的**派生视图**。存两份会出现「资源删了、权限码还在」的漂移。
   * 因此内存持有，由 shell 在启动与资源变更时重新注册（幂等）。
   */
  private registeredObjects = new Map<string, PermissionObject>();

  // -------------------------------------------------- 基础设施

  private read(): IamState {
    const parsed = getConfigSource().read<unknown>("iam");
    if (!parsed || typeof parsed !== "object") return seedIamState();
    const candidate = parsed as Partial<IamState>;
    if (candidate.version !== 1 || !Array.isArray(candidate.users)) return seedIamState();
    return {
      version: 1,
      users: candidate.users ?? [],
      roles: candidate.roles ?? [],
      userRoles: candidate.userRoles ?? [],
      orgs: candidate.orgs ?? [],
      rolePermissions: candidate.rolePermissions ?? [],
      session: candidate.session,
    };
  }

  /** 启动水合：本地库就绪后调用（React 渲染前） */
  hydrate(): void {
    const existing = getConfigSource().read<unknown>("iam");
    if (existing === undefined) {
      // 首次启动：播种
      this.state = seedIamState();
      this.persist();
      this.emit();
      return;
    }
    this.state = this.read();
    this.emit();
  }

  private persist(): void {
    getConfigSource().write("iam", this.state);
  }

  private commit(next: IamState): void {
    this.state = next;
    this.persist();
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): IamState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // -------------------------------------------------- 会话

  currentUserId(): string | undefined {
    const local = this.state.session?.userId;
    if (local) return local;
    /*
     * 服务端模式：会话在 JWT 里（`sub` = 用户 id），本地 session 是空的。
     * 只读本地 session 会让**所有**权限判定为 false：系统管理页的分区 tab 被 canRead 全部过滤，
     * 页面只剩总览、也不报错（「用户/角色页打不开」的真正原因）。所以这里补一次 JWT 身份。
     * 只解载荷取 sub/username（不验签）：验签在服务端，前端只用于决定显示什么。
     */
    return serverSessionUserId();
  }

  currentUser(): IamUser | undefined {
    const id = this.currentUserId();
    return id ? this.state.users.find((item) => item.id === id) : undefined;
  }

  /** 当前用户是否超管（studio 准入条件） */
  currentIsSuperAdmin(): boolean {
    return isSuperAdmin(this.state, this.currentUserId());
  }

  /** 当前用户能否进入 studio */
  canAccessStudio(): boolean {
    const userId = this.currentUserId();
    if (!userId) return false;
    return this.currentIsSuperAdmin() || hasPermission(this.state, userId, "modu.studio.access");
  }

  /** 登录：用户名 + 密码 → 建立会话 */
  login(username: string, password: string): IamResult<IamUser> {
    const name = username.trim();
    if (!name || !password) return fail("INVALID_INPUT", "请输入用户名和密码");

    const user = this.state.users.find((item) => item.username === name);
    // 不区分「用户不存在」与「密码错误」，避免用户名枚举
    if (!user) return fail("INVALID_CREDENTIALS", "用户名或密码错误");
    const outcome = verifyPassword(password, user.passwordHash, (newHash) => {
      // 旧 fnv1a 摘要渐进升级：验证通过即改写为 argon2id（写点经回调注入，之后建会话）
      const users = this.state.users.map((item) =>
        item.id === user.id ? { ...item, passwordHash: newHash, updatedAt: Date.now() } : item,
      );
      this.commit({ ...this.state, users });
    });
    if (!outcome.ok) {
      return fail("INVALID_CREDENTIALS", "用户名或密码错误");
    }
    if (user.status !== "active") return fail("USER_DISABLED", "该账号已停用，请联系管理员");

    // 升级回调可能已 commit 过（users 换了对象），这里以最新态建会话并返回
    const current = this.state.users.find((item) => item.id === user.id) ?? user;
    this.commit({ ...this.state, session: { userId: current.id, loginAt: Date.now() } });
    return done(current);
  }

  logout(): void {
    this.commit({ ...this.state, session: undefined });
  }

  /**
   * 项目模式测试直登：本地项目（workspace/hub 配置源）且该用户**在本机没有口令记录**时，
   * 允许点选账号直接建立会话（studio-scope.md §1b 凭据模型）。
   *
   * 为什么需要它：项目目录跨机器拷贝后口令不随行（凭据只存浏览器本地键），
   * 登录页必须给出可用入口；但独立 workbench / studio 自身登录（indexeddb 源）
   * 绝不允许绕过密码 —— 这里按配置源 kind 守死。
   */
  loginWithoutPassword(userId: string): IamResult<IamUser> {
    const kind = getConfigSource().kind;
    if (kind !== "workspace" && kind !== "hub") {
      return fail("INVALID_INPUT", "测试直登仅限本地项目模式（workspace/hub）");
    }
    const user = this.state.users.find((item) => item.id === userId);
    if (!user) return fail("NOT_FOUND", "用户不存在");
    if (user.status !== "active") return fail("USER_DISABLED", "该账号已停用，请联系管理员");
    if (user.passwordHash) {
      return fail("INVALID_INPUT", "该账号在本机已有口令记录，请用密码登录");
    }
    this.commit({ ...this.state, session: { userId: user.id, loginAt: Date.now() } });
    return done(user);
  }

  // -------------------------------------------------- 权限查询

  /**
   * 当前用户是否拥有某权限码。
   *
   * `auth: "none"` 档（仅 workbench）全放行 —— 「没有权限体系」是权限体系的特例，
   * 短路只允许出现在这里 / `scopeFilterOf` / `useAuthenticated` 三处（auth-tiers.md §2），
   * `hasPermission` 判定链本身一条不改。
   */
  can(code: string): boolean {
    if (effectiveAuthTier() === "none") return true;
    const userId = this.currentUserId();
    if (!userId) return false;
    return hasPermission(this.state, userId, code);
  }

  /** 当前用户生效的权限码快照（含通配授权原文；供 PageSpec 前置权限判定与排查） */
  permissions(): string[] {
    const userId = this.currentUserId();
    if (!userId) return [];
    return permissionCodesOf(this.state, userId);
  }

  /** 当前用户对某权限码的数据范围 */
  scopeOf(code: string): DataScope | undefined {
    const userId = this.currentUserId();
    if (!userId) return undefined;
    return effectivePermissionFor(this.state, userId, code)?.scope;
  }

  /**
   * 当前用户在某权限码下的结构化数据范围（组织白名单 + 是否仅本人）。
   *
   * 未授予该权限码时返回最保守的 `{ orgIds: [], ownerOnly: true }`（与档位无关）。
   * 档位短路（auth-tiers.md §1）：`none` 档全量；`password` 档对**已授予**的权限码强制全量
   * （该档无组织语义，五档 data_scope 不参与）。
   */
  scopeFilterOf(code: string): ScopeFilter {
    const tier = effectiveAuthTier();
    if (tier === "none") return { orgIds: null, ownerOnly: false };
    const userId = this.currentUserId();
    if (!userId) return { orgIds: [], ownerOnly: true };
    const granted = effectivePermissionFor(this.state, userId, code);
    if (!granted) return { orgIds: [], ownerOnly: true };
    if (tier === "password") return { orgIds: null, ownerOnly: false };
    const user = this.state.users.find((item) => item.id === userId);
    const org = user?.orgId ? this.state.orgs.find((item) => item.id === user.orgId) : undefined;
    const context: ScopeContext = { userId, orgId: org?.id, orgPath: org?.path };
    return scopeFilter(granted.scope, context, this.state.orgs, granted.orgIds);
  }

  /**
   * 当前用户在某权限码下可访问的组织 id 白名单。
   * 返回 null = 组织不设限（**注意：不代表能看全部行，`self` 也会返回 null**）。
   * 需要完整语义时用 `scopeFilterOf()`。
   */
  allowedOrgIds(code: string): string[] | null {
    return this.scopeFilterOf(code).orgIds;
  }

  /** 当前用户在某权限码下是否「仅本人」（`self` 范围） */
  isOwnerOnly(code: string): boolean {
    if (this.currentIsSuperAdmin()) return false;
    return this.scopeFilterOf(code).ownerOnly;
  }

  /** 便捷：某组织在指定权限下是否可见 */
  canSeeOrg(code: string, orgId: string | undefined): boolean {
    if (this.currentIsSuperAdmin()) return true;
    return orgInScope(orgId, this.allowedOrgIds(code));
  }

  // -------------------------------------------------- 组织

  orgs(): IamOrg[] {
    return this.state.orgs;
  }

  /**
   * 组织树。
   *
   * 不传 `code` 时返回全量树（供内部/诊断使用）；
   * 传 `code` 时按该权限码的数据范围裁剪 —— 界面一律传。
   *
   * 为什么把裁剪放进 store 而不是让界面自己组树：
   * 界面自己组树时很容易忘（历史上组织页就漏了），
   * 把入口做成「默认安全」比靠review 更可靠。
   */
  orgTree(code?: string): OrgNode[] {
    const orgs = code ? this.visibleOrgs(code) : this.state.orgs;
    return buildOrgTree(orgs);
  }

  /**
   * 组织下拉选项（按数据范围裁剪）。
   *
   * 必须走 `visibleOrgs()`：这是「把用户挂到某个组织」「调整组织上级」的输入端，
   * 若列出范围外的组织，等于让管理员可以把人配到自己看不见的地方。
   */
  orgOptions(code = "modu.iam.org.read"): Array<{ label: string; value: string; depth: number }> {
    const visible = new Set(this.visibleOrgs(code).map((item) => item.id));
    const out: Array<{ label: string; value: string; depth: number }> = [];
    const walk = (nodes: OrgNode[], depth: number): void => {
      for (const node of nodes) {
        // 父节点在范围内才继续往下（子树已被 visibleOrgs 裁过，这里只是保持 depth 正确）
        if (visible.has(node.id)) out.push({ label: node.name, value: node.id, depth });
        walk(node.children, visible.has(node.id) ? depth + 1 : depth);
      }
    };
    walk(buildOrgTree(this.visibleOrgs(code)), 0);
    return out;
  }

  createOrg(input: {
    parentId: string | null;
    code: string;
    name: string;
    orgType: OrgType;
    leader?: string;
  }): IamResult<IamOrg> {
    const name = input.name.trim();
    const code = input.code.trim();
    if (!name || !code) return fail("INVALID_INPUT", "组织名称与编码不能为空");

    const parent = input.parentId
      ? this.state.orgs.find((item) => item.id === input.parentId)
      : undefined;
    if (input.parentId && !parent) return fail("NOT_FOUND", "上级组织不存在");
    if (this.state.orgs.some((item) => item.code === code)) {
      return fail("INVALID_INPUT", `组织编码 ${code} 已存在`);
    }

    const id = `org_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const org: IamOrg = {
      id,
      parentId: input.parentId,
      code,
      name,
      orgType: input.orgType,
      path: "",
      leader: input.leader?.trim() || undefined,
      sort: this.state.orgs.filter((item) => item.parentId === input.parentId).length + 1,
      status: "active",
    };
    const orgs = rebuildPaths([...this.state.orgs, org]);
    this.commit({ ...this.state, orgs });
    return done(orgs.find((item) => item.id === id)!);
  }

  updateOrg(
    id: string,
    changes: Partial<Pick<IamOrg, "name" | "code" | "orgType" | "leader" | "phone" | "status" | "sort">>,
  ): IamResult {
    const existing = this.state.orgs.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "组织不存在");
    const code = changes.code?.trim() ?? existing.code;
    if (
      code !== existing.code &&
      this.state.orgs.some((item) => item.id !== id && item.code === code)
    ) {
      return fail("INVALID_INPUT", `组织编码 ${code} 已存在`);
    }
    const orgs = this.state.orgs.map((item) =>
      item.id === id ? { ...item, ...changes, code, name: changes.name?.trim() || item.name } : item,
    );
    this.commit({ ...this.state, orgs: rebuildPaths(orgs) });
    return done();
  }

  /** 移动组织：改上级并重建 path（禁止移到自己或自己的后代下面） */
  moveOrg(id: string, parentId: string | null): IamResult {
    const existing = this.state.orgs.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "组织不存在");
    if (parentId) {
      const parent = this.state.orgs.find((item) => item.id === parentId);
      if (!parent) return fail("NOT_FOUND", "目标上级不存在");
      // 成环校验：目标上级不能是自己或自己的后代
      if (parent.path.startsWith(existing.path)) {
        return fail("ORG_CYCLE", "不能把组织移动到它自己或其下级");
      }
    }
    const orgs = rebuildPaths(
      this.state.orgs.map((item) => (item.id === id ? { ...item, parentId } : item)),
    );
    this.commit({ ...this.state, orgs });
    return done();
  }

  deleteOrg(id: string): IamResult {
    const existing = this.state.orgs.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "组织不存在");
    if (this.state.orgs.some((item) => item.parentId === id)) {
      return fail("ORG_HAS_CHILDREN", "请先删除或移走下级组织");
    }
    if (this.state.users.some((item) => item.orgId === id)) {
      return fail("ORG_HAS_USERS", "该组织下还有成员，请先调整成员归属");
    }
    this.commit({ ...this.state, orgs: this.state.orgs.filter((item) => item.id !== id) });
    return done();
  }

  /** 一个组织及其下级的 id（供 UI 展示「本级及下级」） */
  subtree(id: string): string[] {
    return subtreeIds(this.state.orgs, id);
  }

  // -------------------------------------------------- 用户

  users(): IamUser[] {
    return this.state.users;
  }

  /**
   * 当前用户可见的用户（按 `modu.iam.user.read` 的数据范围裁剪）。
   *
   * 两道条件都与 `scopeFilter` 对齐：组织白名单 + `ownerOnly`（self 只看到自己）。
   */
  visibleUsers(): IamUser[] {
    if (this.currentIsSuperAdmin()) return this.state.users;
    const userId = this.currentUserId();
    const filter = this.scopeFilterOf("modu.iam.user.read");
    if (filter.ownerOnly) {
      return this.state.users.filter((item) => item.id === userId);
    }
    if (filter.orgIds === null) return this.state.users;
    return this.state.users.filter((item) => orgInScope(item.orgId, filter.orgIds));
  }

  /**
   * 当前用户可见的组织（按 `modu.iam.org.read` 的数据范围裁剪）。
   *
   * 组织树与组织下拉都必须用它 —— 直接用 `orgs()` 会把范围外的组织暴露出来
   * （`own_org_subtree` 的语义是「只看本组织及下级」）。
   */
  visibleOrgs(code = "modu.iam.org.read"): IamOrg[] {
    if (this.currentIsSuperAdmin()) return this.state.orgs;
    const filter = this.scopeFilterOf(code);
    if (filter.orgIds === null) return this.state.orgs;
    const allowed = new Set(filter.orgIds);
    return this.state.orgs.filter((item) => allowed.has(item.id));
  }

  /**
   * 某组织的成员列表（经数据范围裁剪）。
   *
   * 界面上「组织成员」必须走这里，不能自己 `state.users.filter(...)`：
   * 否则只要能拿到 orgId，就能读到范围外组织的成员。
   */
  orgMembers(orgId: string): IamUser[] {
    const orgVisible = this.visibleOrgs().some((item) => item.id === orgId);
    if (!orgVisible) return [];
    const visible = new Set(this.visibleUsers().map((item) => item.id));
    return this.state.users.filter((item) => item.orgId === orgId && visible.has(item.id));
  }

  userById(id: string): IamUser | undefined {
    return this.state.users.find((item) => item.id === id);
  }

  createUser(input: {
    username: string;
    password: string;
    nickname: string;
    email?: string;
    mobile?: string;
    orgId?: string;
    roleIds?: string[];
  }): IamResult<IamUser> {
    const username = input.username.trim();
    const nickname = input.nickname.trim();
    if (!username || !nickname) return fail("INVALID_INPUT", "用户名与姓名不能为空");
    if (input.password.length < 6) return fail("INVALID_INPUT", "密码至少 6 位");
    if (this.state.users.some((item) => item.username === username)) {
      return fail("USERNAME_TAKEN", `用户名 ${username} 已存在`);
    }
    if (input.orgId && !this.state.orgs.some((item) => item.id === input.orgId)) {
      return fail("NOT_FOUND", "所选组织不存在");
    }

    const now = Date.now();
    const user: IamUser = {
      id: `user_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      username,
      passwordHash: hashPassword(input.password),
      nickname,
      email: input.email?.trim() || undefined,
      mobile: input.mobile?.trim() || undefined,
      status: "active",
      orgId: input.orgId,
      createdAt: now,
      updatedAt: now,
    };
    const userRoles = [
      ...this.state.userRoles,
      ...(input.roleIds ?? []).map((roleId) => ({ userId: user.id, roleId })),
    ];
    this.commit({ ...this.state, users: [...this.state.users, user], userRoles });
    return done(user);
  }

  updateUser(
    id: string,
    changes: Partial<Pick<IamUser, "nickname" | "email" | "mobile" | "orgId">>,
  ): IamResult {
    const existing = this.state.users.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "用户不存在");
    this.commit({
      ...this.state,
      users: this.state.users.map((item) =>
        item.id === id
          ? {
              ...item,
              ...changes,
              nickname: changes.nickname?.trim() || item.nickname,
              updatedAt: Date.now(),
            }
          : item,
      ),
    });
    return done();
  }

  setUserStatus(id: string, status: UserStatus): IamResult {
    const existing = this.state.users.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "用户不存在");
    // 停用超管也要守住「最后一个超管」
    if (status !== "active" && isSuperAdmin(this.state, id) && superAdminCount(this.state) <= 1) {
      return fail("LAST_SUPER_ADMIN", "这是最后一个超级管理员，不能停用");
    }
    this.commit({
      ...this.state,
      users: this.state.users.map((item) =>
        item.id === id ? { ...item, status, updatedAt: Date.now() } : item,
      ),
      // 停用当前登录者自己 → 强制登出
      session:
        this.state.session?.userId === id && status !== "active" ? undefined : this.state.session,
    });
    return done();
  }

  resetPassword(id: string, password: string): IamResult {
    if (password.length < 6) return fail("INVALID_INPUT", "密码至少 6 位");
    const existing = this.state.users.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "用户不存在");
    this.commit({
      ...this.state,
      users: this.state.users.map((item) =>
        item.id === id ? { ...item, passwordHash: hashPassword(password), updatedAt: Date.now() } : item,
      ),
    });
    return done();
  }

  changeOwnPassword(oldPassword: string, newPassword: string): IamResult {
    const user = this.currentUser();
    if (!user) return fail("NOT_FOUND", "未登录");
    // 旧摘要若是 fnv1a：验证通过即可，随后写入的新 argon2id 摘要本身就是升级，无需单独回调
    if (!verifyPassword(oldPassword, user.passwordHash).ok) {
      return fail("INVALID_CREDENTIALS", "原密码不正确");
    }
    if (newPassword.length < 6) return fail("INVALID_INPUT", "密码至少 6 位");
    this.commit({
      ...this.state,
      users: this.state.users.map((item) =>
        item.id === user.id
          ? { ...item, passwordHash: hashPassword(newPassword), updatedAt: Date.now() }
          : item,
      ),
    });
    return done();
  }

  deleteUser(id: string): IamResult {
    const existing = this.state.users.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "用户不存在");
    if (id === this.currentUserId()) return fail("INVALID_INPUT", "不能删除当前登录的账号");
    if (isSuperAdmin(this.state, id) && superAdminCount(this.state) <= 1) {
      return fail("LAST_SUPER_ADMIN", "这是最后一个超级管理员，不能删除");
    }
    this.commit({
      ...this.state,
      users: this.state.users.filter((item) => item.id !== id),
      userRoles: this.state.userRoles.filter((item) => item.userId !== id),
    });
    return done();
  }

  // -------------------------------------------------- 角色与授权

  roles(): IamRole[] {
    return this.state.roles;
  }

  roleById(id: string): IamRole | undefined {
    return this.state.roles.find((item) => item.id === id);
  }

  rolesOfUser(userId: string): IamRole[] {
    const ids = new Set(rolesOf(this.state, userId));
    return this.state.roles.filter((role) => ids.has(role.id));
  }

  /** 设置用户的角色（整体替换）。守住「最后一个超管」和「不能自我降权」。 */
  setUserRoles(userId: string, roleIds: string[]): IamResult {
    const user = this.state.users.find((item) => item.id === userId);
    if (!user) return fail("NOT_FOUND", "用户不存在");

    const wasSuper = isSuperAdmin(this.state, userId);
    const willBeSuper = roleIds.some(
      (roleId) => this.state.roles.find((role) => role.id === roleId)?.code === SUPER_ADMIN_CODE,
    );

    if (wasSuper && !willBeSuper) {
      if (userId === this.currentUserId()) {
        return fail("SELF_DEMOTION", "不能移除自己的超级管理员角色，请由另一位超管操作");
      }
      if (superAdminCount(this.state) <= 1) {
        return fail("LAST_SUPER_ADMIN", "这是最后一个超级管理员，不能移除其角色");
      }
    }

    const others = this.state.userRoles.filter((item) => item.userId !== userId);
    const next = [...others, ...roleIds.map((roleId) => ({ userId, roleId }))];
    this.commit({ ...this.state, userRoles: next });
    return done();
  }

  rolePermissions(roleId: string): IamRolePermission[] {
    return this.state.rolePermissions.filter((item) => item.roleId === roleId);
  }

  /**
   * 权限码目录 = 内置码 + 动态注册码。
   *
   * 内置码永远在前（studio 准入、iam 读写等骨架能力），
   * 动态码按注册顺序追加（生成即登记的资源页与页面）。
   */
  permissionDefs(): IamPermissionDef[] {
    const builtin = builtinPermissionDefs();
    const extra: IamPermissionDef[] = [...this.registeredObjects.values()].map((item) => ({
      code: item.code,
      resource: item.resource,
      action: item.action,
      description: item.description,
      isBuiltin: false,
    }));
    return [...builtin, ...extra];
  }

  /**
   * 注册可授权对象（生成即登记，幂等）。
   *
   * 由 shell 在「启动时」与「资源/页面变更后」调用：
   *   `iamStore.registerPermissionObjects(buildPermissionObjects({ resources, pages }))`
   *
   * 不在这里读 resourceStore/specStore 的原因：iam 是 L1 骨架，
   * 反向依赖 L2 配置层会让骨架无法独立演进（AGENTS.md 第二节的三层划分）。
   */
  registerPermissionObjects(objects: PermissionObject[]): void {
    for (const object of objects) {
      // 内置码优先：不允许注册项覆盖骨架权限码
      if (builtinPermissionDefs().some((item) => item.code === object.code)) continue;
      this.registeredObjects.set(object.code, object);
    }
    this.emit();
  }

  /**
   * 注销可授权对象（资源/页面被删除时调用）。
   *
   * 只删「注册表里的」条目：内置码拒绝注销（防止误删 studio 准入把自己锁在外面）。
   * 已授予记录（rolePermissions）**保留** —— 删掉目录项不等于回收授权，
   * 未来若同名码再注册回来，授权关系不会被静默改变。
   */
  unregisterPermissionObjects(codes: string[]): void {
    const builtin = new Set(builtinPermissionDefs().map((item) => item.code));
    for (const code of codes) {
      if (builtin.has(code)) continue;
      this.registeredObjects.delete(code);
    }
    this.emit();
  }

  /** 当前注册的动态对象数（诊断用） */
  registeredObjectCount(): number {
    return this.registeredObjects.size;
  }

  /** 授予/更新一条「角色 × 权限码 → 数据范围」 */
  grant(roleId: string, code: string, dataScope: DataScope, scopeOrgIds?: string[]): IamResult {
    const role = this.state.roles.find((item) => item.id === roleId);
    if (!role) return fail("NOT_FOUND", "角色不存在");
    // 超管必须保有全部权限（数据范围=tenant），与 revoke() 的守口一致：
    // 否则会出现「能 grant 成 self、却不能 revoke」的不对称，
    // 把超管自己锁在数据之外（且 UI 只是隐藏了控件，契约层不能靠 UI 守）。
    if (role.code === SUPER_ADMIN_CODE) {
      return fail("ROLE_PROTECTED", "超级管理员的数据范围不可修改");
    }
    // 其它受保护角色（若有）同样不可收缩
    if (role.isProtected && !role.isBuiltin) {
      return fail("ROLE_PROTECTED", "受保护角色的权限不可修改");
    }
    const others = this.state.rolePermissions.filter(
      (item) => !(item.roleId === roleId && item.permissionCode === code),
    );
    const next: IamState = {
      ...this.state,
      rolePermissions: [
        ...others,
        { roleId, permissionCode: code, dataScope, scopeOrgIds: scopeOrgIds ?? undefined },
      ],
    };
    this.commit(next);
    return done();
  }

  revoke(roleId: string, code: string): IamResult {
    const role = this.state.roles.find((item) => item.id === roleId);
    if (!role) return fail("NOT_FOUND", "角色不存在");
    if (role.code === SUPER_ADMIN_CODE) {
      return fail("ROLE_PROTECTED", "超级管理员必须保有全部权限");
    }
    this.commit({
      ...this.state,
      rolePermissions: this.state.rolePermissions.filter(
        (item) => !(item.roleId === roleId && item.permissionCode === code),
      ),
    });
    return done();
  }

  /** 新建自定义角色 */
  createRole(input: { code: string; name: string; description?: string }): IamResult<IamRole> {
    const code = input.code.trim();
    const name = input.name.trim();
    if (!code || !name) return fail("INVALID_INPUT", "角色编码与名称不能为空");
    if (!/^[a-z][a-z0-9_]*$/.test(code)) {
      return fail("INVALID_INPUT", "角色编码只能用小写字母、数字和下划线，且以字母开头");
    }
    if (this.state.roles.some((item) => item.code === code)) {
      return fail("INVALID_INPUT", `角色编码 ${code} 已存在`);
    }
    const role: IamRole = {
      id: `role_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      code,
      name,
      description: input.description?.trim() || undefined,
      isBuiltin: false,
      isProtected: false,
      sort: this.state.roles.length + 1,
    };
    this.commit({ ...this.state, roles: [...this.state.roles, role] });
    return done(role);
  }

  updateRole(id: string, changes: Partial<Pick<IamRole, "name" | "description">>): IamResult {
    const existing = this.state.roles.find((item) => item.id === id);
    if (!existing) return fail("NOT_FOUND", "角色不存在");
    this.commit({
      ...this.state,
      roles: this.state.roles.map((item) =>
        item.id === id ? { ...item, ...changes, name: changes.name?.trim() || item.name } : item,
      ),
    });
    return done();
  }

  deleteRole(id: string): IamResult {
    const role = this.state.roles.find((item) => item.id === id);
    if (!role) return fail("NOT_FOUND", "角色不存在");
    if (role.isBuiltin) return fail("ROLE_PROTECTED", "内置角色不可删除");
    if (this.state.userRoles.some((item) => item.roleId === id)) {
      return fail("ROLE_IN_USE", "该角色下还有用户，请先解除分配");
    }
    this.commit({
      ...this.state,
      roles: this.state.roles.filter((item) => item.id !== id),
      rolePermissions: this.state.rolePermissions.filter((item) => item.roleId !== id),
    });
    return done();
  }

  // -------------------------------------------------- 诊断

  /** 权限矩阵预览：某角色对某权限码的范围（供 UI 表格） */
  scopeRankOf(roleId: string, code: string): number {
    const grant = this.state.rolePermissions.find(
      (item) => item.roleId === roleId && item.permissionCode === code,
    );
    return grant ? SCOPE_RANK[grant.dataScope] : 0;
  }

  /** 权限码构造（页面生成时登记资源权限用） */
  static readonly permissionCode = permissionCode;
}

export const iamStore = new IamStore();

export function useIam(): IamState {
  return useSyncExternalStore(iamStore.subscribe, iamStore.getSnapshot, iamStore.getSnapshot);
}

/** 当前登录用户（未登录为 undefined） */
export function useCurrentUser(): IamUser | undefined {
  const state = useIam();
  const id = state.session?.userId;
  return id ? state.users.find((item) => item.id === id) : undefined;
}

/**
 * 是否已登录。
 *
 * `auth: "none"` 档（仅 workbench，auth-tiers.md §1）视为恒登录 —— AuthGate 由此单入口
 * 放行匿名访问，不引入第二套门禁。
 */
export function useAuthenticated(): boolean {
  if (effectiveAuthTier() === "none") return true;
  /*
   * 服务端模式：登录态是 JWT（`POST /api/auth/login` 之后存 sessionStorage），不是本地会话。
   * 只判 `useIam().session` 会让「服务端登录成功」的用户继续停在登录页——表单填着、也没有报错，
   * 是最难查的那种。两条判据分别对应两种会话：服务端看 token，本地看 session。
   * 服务端自己声明 authDisabled（开发态逃生口）时不设登录门，与 routes 的判定一致。
   */
  if (isServerMode() && (getToken() || isServerAuthDisabled())) return true;
  return Boolean(useIam().session?.userId);
}

/** 演示账号提示（登录页展示，方便首次使用） */
export const DEMO_ACCOUNTS = [
  { username: "admin", role: "超级管理员", note: "可进入 studio" },
  { username: "sha_admin", role: "组织管理员", note: "只能看上海公司及下级" },
  { username: "hz_admin", role: "组织管理员", note: "只能看杭州公司及下级" },
] as const;

export { SEED_PASSWORD };

/**
 * 从服务端 JWT 的载荷里取用户 id（`sub`）。
 *
 * 前端不做验签：令牌由 serve 签发与校验，这里只用来决定「当前是谁、显示哪些入口」。
 * 拿不到就返回 undefined（等于未登录，权限判定保持 false —— 失败方向安全）。
 */
function serverSessionUserId(): string | undefined {
  const token = getToken();
  if (!token) return undefined;
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { sub?: unknown };
    return typeof json.sub === "string" && json.sub ? json.sub : undefined;
  } catch {
    return undefined;
  }
}
