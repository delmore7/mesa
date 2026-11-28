/**
 * 系统管理骨架 · store（React 侧唯一入口，**全部走服务端端点**）。
 *
 * 这一版是 N 卡 R2-A 的收口：数据不再存在浏览器里。
 *
 * 之前的形态（已删除）：启动时用 PGlite 打开 `idb://modu-system-<appId>`，读全量进内存快照，
 * 写操作在浏览器事务里改库。三条硬伤——同一浏览器两个标签页 = 两个写者（没有
 * `BroadcastChannel` / `navigator.locks` 互斥）、换浏览器就是空库、口令摘要落进 IndexedDB。
 *
 * 现在：
 *   - **账号与授权**读 `.modu/iam.json`（经 `GET /api/system/iam`），写走 `PUT`（整份替换，
 *     语义与 `modu admin iam set` 完全一致：校验 → 备份 → 原子写 → 审计）；
 *   - **菜单与字典**读 `modu_sys_*` 表（经 `/api/system/skeleton`），写走专用端点，
 *     不变式在服务端 `systemSkeleton.ts`（字典删级联、内置拦截、排序）；
 *   - **审计**是三个来源的合并视图（骨架写 / 业务命令 / 授权变更），不在这里拼，只展示。
 *
 * 为什么账号归 IAM 而不是继续用 `modu_sys_user`：登录（`logicService.login`）本来就查
 * `iamState.users` + `modu_auth_credential`，骨架表其实早就不是账号事实源了。两套账号
 * 并存只会出现「页面上停用了，实际还能登录」。旧表降为迁移输入，只读保留。
 *
 * 视图模型的映射损失（写在这里，免得下一个人以为漏了）：
 *   - `SystemRole.dataScope` 是**派生**的（该角色已有授权的最宽一档），IAM 的数据范围挂在
 *     权限码上，不挂在角色上；界面写它等于造第二个存储。
 *   - `SystemRole.status` IAM 没有这个概念（受保护/内置由删除守卫表达），恒显示「启用」。
 *   - `SystemUser.orgCode` / `remark` 是项目侧扩展字段（IAM 校验器不拒绝未知字段），
 *     `orgId` 才是平台组织树的引用。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import { SCOPE_RANK, type DataScope } from "../iam/model.ts";
import type { IamAuthFile, IamAuthUser } from "../iam/projectFile.ts";
import { mergeSystemSpec, validateSystemSpec, type SystemSpec } from "./spec.ts";
import { resolveSection, systemMenuRows } from "./menu.ts";
import {
  MIN_PASSWORD_LENGTH,
  normalizeUsername,
  validatePassword,
  type SystemAuditView,
  type SystemDict,
  type SystemDictItemInput,
  type SystemResult,
  type SystemRole,
  type SystemRoleInput,
  type SystemSection,
  type SystemUser,
  type SystemUserInput,
} from "./types.ts";
import { DEMO_PASSWORD } from "../security/password.ts";
import { isSystemFeatureEnabled } from "./types.ts";
import { getServerBinding, isServerMode, serverFetch } from "../server/config.ts";
import { systemEndpoint } from "./endpoints.ts";

export type SystemStatus = "idle" | "loading" | "ready" | "error" | "disabled";

export interface SystemMenuView {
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

export interface SystemSnapshot {
  status: SystemStatus;
  /** 数据来源标识（诊断用；不再是本地库路径） */
  dataDir?: string;
  spec: SystemSpec;
  users: SystemUser[];
  roles: SystemRole[];
  dicts: SystemDict[];
  /** 骨架菜单（运行时投影，含用户手改过的标题/可见性） */
  menus: SystemMenuView[];
  error?: string;
  /** spec 校验错误（有错时仍可用内置默认，但界面要提示） */
  specErrors: string[];
  /** 当前操作者（写审计用；由登录态同步） */
  actor: string;
  /** 服务端返回的授权文件问题（引用断裂、混入凭据等）——有值就禁止写 */
  iamProblems: string[];
  /** 当前身份能否写授权（服务端判定：是否 super_admin） */
  canWriteIam: boolean;
}

const EMPTY: SystemSnapshot = {
  status: "idle",
  spec: mergeSystemSpec(undefined),
  users: [],
  roles: [],
  dicts: [],
  menus: [],
  specErrors: [],
  actor: "system",
  iamProblems: [],
  canWriteIam: false,
};

/** 服务端错误码 → SystemResult 的错误码（未知码按 INVALID_INPUT，文案照搬服务端） */
function toFailure(status: number, body: unknown): SystemResult<never> {
  const payload = (body ?? {}) as { error?: string; message?: string; problems?: string[] };
  const message =
    payload.message ??
    (payload.problems && payload.problems.length > 0 ? payload.problems.join("；") : undefined) ??
    `请求失败（HTTP ${status}）`;
  const known = ["NOT_FOUND", "DUPLICATE", "INVALID_INPUT", "PROTECTED", "LAST_ADMIN", "SELF_DEMOTION", "IN_USE"] as const;
  const code = (known as readonly string[]).includes(payload.error ?? "") ? (payload.error as (typeof known)[number]) : "INVALID_INPUT";
  return { ok: false, error: code, message };
}

/** IAM 时间戳：epoch ms 或 ISO 字符串都可能（手编文件最爱写 ISO） */
function isoOf(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return new Date().toISOString();
}

/** 角色已有授权里最宽的一档数据范围（派生值，不写回） */
function widestScope(iam: IamAuthFile, roleId: string): DataScope | undefined {
  const scopes = iam.rolePermissions
    .filter((grant) => grant.roleId === roleId)
    .map((grant) => grant.dataScope)
    .filter((scope): scope is DataScope => typeof scope === "string" && scope in SCOPE_RANK);
  if (scopes.length === 0) return undefined;
  return scopes.sort((left, right) => SCOPE_RANK[right] - SCOPE_RANK[left])[0];
}

/** IAM 授权文件 → 用户视图（角色按 code 展开，与页面既有用法一致） */
function usersFromIam(iam: IamAuthFile): SystemUser[] {
  const codeOf = new Map(iam.roles.map((role) => [String(role.id), String(role.code)]));
  const orgCodeOf = new Map(iam.orgs.map((org) => [String(org.id), String(org.code)]));
  const rolesOf = new Map<string, string[]>();
  for (const link of iam.userRoles) {
    const code = codeOf.get(String(link.roleId));
    if (!code) continue;
    const list = rolesOf.get(String(link.userId)) ?? [];
    list.push(code);
    rolesOf.set(String(link.userId), list);
  }
  return iam.users.map((raw) => {
    const user = raw as IamAuthUser & { remark?: string; orgCode?: string; orgId?: string };
    return {
      id: String(user.id),
      username: String(user.username),
      nickname: String(user.nickname ?? user.username ?? ""),
      email: user.email ?? undefined,
      mobile: user.mobile ?? undefined,
      // 项目侧组织编码是扩展字段；没有就退回平台组织树里的 code
      orgCode: user.orgCode ?? (user.orgId ? orgCodeOf.get(String(user.orgId)) : undefined),
      remark: user.remark,
      status: user.status === "disabled" ? "disabled" : "active",
      roleCodes: (rolesOf.get(String(user.id)) ?? []).sort(),
      createdAt: isoOf(user.createdAt),
      updatedAt: isoOf(user.updatedAt),
    } satisfies SystemUser;
  });
}

/** IAM 授权文件 → 角色视图（dataScope 派生，status 恒启用） */
function rolesFromIam(iam: IamAuthFile): SystemRole[] {
  return iam.roles
    .map((raw) => {
      const role = raw as typeof raw & { description?: string };
      return {
        id: String(role.id),
        code: String(role.code),
        name: String(role.name ?? role.code),
        description: role.description ?? undefined,
        dataScope: widestScope(iam, String(role.id)),
        isBuiltin: role.isBuiltin === true,
        isProtected: role.isProtected === true,
        sort: Number.isFinite(Number(role.sort)) ? Number(role.sort) : 0,
        status: "active" as const,
      } satisfies SystemRole;
    })
    .sort((left, right) => left.sort - right.sort || left.code.localeCompare(right.code));
}

function cloneIam(iam: IamAuthFile): IamAuthFile {
  return {
    version: 1,
    users: iam.users.map((user) => ({ ...user })),
    roles: iam.roles.map((role) => ({ ...role })),
    userRoles: iam.userRoles.map((link) => ({ ...link })),
    orgs: iam.orgs.map((org) => ({ ...org })),
    rolePermissions: iam.rolePermissions.map((grant) => ({ ...grant })),
  };
}

let idSequence = 0;
function newId(prefix: string): string {
  idSequence += 1;
  return `${prefix}_${Date.now().toString(36)}${idSequence.toString(36)}`;
}

class SystemStore {
  private state: SystemSnapshot = EMPTY;
  private listeners = new Set<() => void>();
  private booting?: Promise<void>;
  /** 最近一次读到的授权文件（写操作基于它构造候选，避免整份 GET-PUT 往返） */
  private iam?: IamAuthFile;

  getSnapshot = (): SystemSnapshot => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private set(next: Partial<SystemSnapshot>): void {
    this.state = { ...this.state, ...next };
    this.emit();
  }

  /**
   * spec 读取：配置源（项目文件 / 本地库）→ 合并 base → 校验合并结果。
   *
   * 项目 system.json 是**差异**文件（决策 D5：scaffold 不拷贝 base 全量），
   * 因此校验对象是 `mergeSystemSpec(raw)`——直接校验 raw 会把合法的
   * 极简骨架 `{"version": 1}` 误判成缺 title/pages 的坏文件。
   */
  readSpec(): { spec: SystemSpec; errors: string[] } {
    let raw: unknown;
    try {
      raw = getConfigSource().read<unknown>("system");
    } catch {
      raw = undefined;
    }
    if (raw === undefined) return { spec: mergeSystemSpec(undefined), errors: [] };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { spec: mergeSystemSpec(undefined), errors: ["system.json 必须是对象（差异声明）"] };
    }
    const spec = mergeSystemSpec(raw);
    return { spec, errors: validateSystemSpec(spec).errors };
  }

  /** 当前应用 id（多应用部署时端点前缀用；单应用为空） */
  appId?: string;

  setActor(actor: string): void {
    if (this.state.actor === actor) return;
    this.set({ actor });
  }

  // ---------------------------------------------------------------- 端点

  /**
   * 端点前缀。
   *
   * 单应用服务端接受 `/api/system/*`；多应用必须显式 appId（否则服务端 404 并告诉你要带哪一个）。
   * `?app=` 来自 `resolveServerUrl`，与数据代理用的是同一个值——两处不一致会出现
   * 「数据读 A、账号改 B」。
   */
  private base(): string {
    return systemEndpoint(getServerBinding(), "/").replace(/\/$/, "");
  }

  private async request<T>(
    method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; body: unknown }> {
    if (!isServerMode()) {
      return { ok: false, status: 0, body: { error: "NO_SERVER", message: "未连接服务端：系统管理的数据在服务端，不再存浏览器" } };
    }
    const init: RequestInit = { method, headers: {} };
    if (body !== undefined) {
      (init.headers as Record<string, string>)["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await serverFetch(systemEndpoint(getServerBinding(), path), init);
    } catch (error) {
      return {
        ok: false,
        status: 0,
        body: { error: "NETWORK", message: error instanceof Error ? error.message : String(error) },
      };
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) return { ok: false, status: response.status, body: payload };
    return { ok: true, data: payload as T };
  }

  // ---------------------------------------------------------------- 启动

  hydrate(options: { appId: string; enabled?: boolean } = { appId: "default" }): Promise<void> {
    if (this.booting) return this.booting;
    if (options.enabled === false) {
      this.set({ status: "disabled" });
      return Promise.resolve();
    }
    // 已就绪也允许重入：切项目/换身份后要按新 appId 重读（端点前缀变了）
    const sameApp = this.appId === options.appId;
    if (this.state.status === "ready" && sameApp) return Promise.resolve();

    this.appId = options.appId;
    this.set({ status: "loading", error: undefined });
    this.booting = this.boot().finally(() => {
      this.booting = undefined;
    });
    return this.booting;
  }

  refresh(): Promise<void> {
    if (this.state.status === "ready") return this.reload();
    return this.appId ? this.hydrate({ appId: this.appId }) : Promise.resolve();
  }

  private async boot(): Promise<void> {
    const { spec, errors } = this.readSpec();
    this.set({ spec, specErrors: errors });
    if (!isServerMode()) {
      this.set({
        status: "error",
        error: "未连接服务端：请用 ?server=<地址> 指向 serve 实例（系统管理的数据已搬到服务端，不再存浏览器）",
      });
      return;
    }
    try {
      await this.reload();
      this.set({ status: "ready", dataDir: `${this.base()}/system` });
    } catch (error) {
      this.set({
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async reload(): Promise<void> {
    const [skeleton, iam] = await Promise.all([
      this.request<{
        ok: boolean;
        menus: SystemMenuView[];
        dicts: SystemDict[];
      }>("GET", "/system/skeleton"),
      this.request<{
        ok: boolean;
        iam: IamAuthFile | null;
        problems: string[];
        canWrite: boolean;
        message?: string;
      }>("GET", "/system/iam"),
    ]);

    if (!skeleton.ok) {
      const failure = toFailure(skeleton.status, skeleton.body);
      throw new Error(failure.message ?? "读取系统骨架失败");
    }
    if (!iam.ok) {
      const failure = toFailure(iam.status, iam.body);
      this.set({
        users: [],
        roles: [],
        iamProblems: [failure.message ?? "授权文件读取失败"],
        canWriteIam: false,
        menus: skeleton.data.menus ?? [],
        dicts: skeleton.data.dicts ?? [],
      });
      // 授权读不出来不是致命错误：菜单/字典照样能用，用户/角色面显示问题提示
      return;
    }

    this.iam = iam.data.iam ?? undefined;
    this.set({
      menus: skeleton.data.menus ?? [],
      dicts: skeleton.data.dicts ?? [],
      users: this.iam ? usersFromIam(this.iam) : [],
      roles: this.iam ? rolesFromIam(this.iam) : [],
      iamProblems: iam.data.problems ?? [],
      canWriteIam: iam.data.canWrite === true,
      error: undefined,
    });
  }

  // ---------------------------------------------------------------- 写授权（整份替换）

  /**
   * 提交一份候选授权。
   *
   * 为什么不乐观更新：授权是「谁能干什么」的事实，界面先变再失败会让人以为改成功了。
   * 失败时保留旧快照，只把错误抛给调用方（`useWriteFeedback` 负责提示）。
   */
  private async putIam(candidate: IamAuthFile): Promise<SystemResult<void>> {
    const response = await this.request<{ ok: boolean; summary?: string; unchanged?: boolean }>(
      "PUT",
      "/system/iam",
      candidate,
    );
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true };
  }

  private requireIam(): SystemResult<IamAuthFile> {
    if (!this.iam) {
      return {
        ok: false,
        error: "NOT_FOUND",
        message: "项目还没有 .modu/iam.json：首次授权请用 `modu admin iam migrate` 或 `modu admin iam set` 引导",
      };
    }
    if (this.state.iamProblems.length > 0) {
      return {
        ok: false,
        error: "INVALID_INPUT",
        message: `现有授权文件校验不通过，先用 CLI 修好：${this.state.iamProblems.join("；")}`,
      };
    }
    return { ok: true, value: cloneIam(this.iam) };
  }

  private currentUserId(): string | undefined {
    const actor = this.state.actor;
    return this.state.users.find((user) => user.username === actor)?.id;
  }

  // ---------------------------------------------------------------- 用户

  async saveUser(input: SystemUserInput, id?: string): Promise<SystemResult<SystemUser>> {
    const base = this.requireIam();
    if (!base.ok || !base.value) return { ok: false, error: base.error, message: base.message };
    const iam = base.value;

    const username = normalizeUsername(input.username);
    const nickname = String(input.nickname ?? "").trim();
    if (!username) return { ok: false, error: "INVALID_INPUT", message: "用户名不能为空" };
    if (!nickname) return { ok: false, error: "INVALID_INPUT", message: "姓名不能为空" };
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
      return { ok: false, error: "INVALID_INPUT", message: "用户名需 3–32 位，小写字母/数字开头，可含 . _ -" };
    }

    const roleCodes = input.roleCodes ?? [];
    const roleIds = roleCodes.map((code) => iam.roles.find((role) => String(role.code) === code)?.id);
    if (roleIds.some((roleId) => roleId === undefined)) {
      return { ok: false, error: "INVALID_INPUT", message: "包含不存在的角色" };
    }

    const isCreate = !id;
    if (isCreate && !input.password) {
      return { ok: false, error: "INVALID_INPUT", message: "新建用户必须设置初始口令" };
    }
    if (input.password) {
      const problem = validatePassword(input.password);
      if (problem) return { ok: false, error: "INVALID_INPUT", message: problem };
    }

    const clash = iam.users.find((user) => String(user.username) === username && String(user.id) !== id);
    if (clash) return { ok: false, error: "DUPLICATE", message: `用户名 ${username} 已被占用` };

    const selfId = this.currentUserId();
    if (id && id === selfId && input.status === "disabled") {
      return { ok: false, error: "SELF_DEMOTION", message: "不能停用当前登录的账号" };
    }

    const userId = id ?? newId("usr");
    const now = Date.now();
    const existing = iam.users.find((user) => String(user.id) === userId);
    if (id && !existing) return { ok: false, error: "NOT_FOUND", message: "用户不存在" };

    const next: IamAuthUser & { remark?: string; orgCode?: string } = {
      ...(existing ?? {}),
      id: userId,
      username,
      nickname,
      email: input.email?.trim() || undefined,
      mobile: input.mobile?.trim() || undefined,
      orgCode: input.orgCode?.trim() || undefined,
      remark: input.remark?.trim() || undefined,
      status: input.status ?? existing?.status ?? "active",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    } as IamAuthUser & { remark?: string; orgCode?: string };

    iam.users = [...iam.users.filter((user) => String(user.id) !== userId), next];
    iam.userRoles = [
      ...iam.userRoles.filter((link) => String(link.userId) !== userId),
      ...roleIds.map((roleId) => ({ userId, roleId: String(roleId) })),
    ];

    const saved = await this.putIam(iam);
    if (!saved.ok) return { ok: false, error: saved.error, message: saved.message };

    /*
     * 口令单独走凭据端点：iam.json **永远不含 passwordHash**（studio-scope §1b），
     * 摘要写入服务端 `modu_auth_credential`（scrypt）。顺序上先授权后口令：
     * 授权失败时不要留下一个「能登录但没角色」的账号。
     */
    if (input.password) {
      const credential = await this.request<{ ok: boolean }>(
        "PUT",
        `/system/users/${encodeURIComponent(userId)}/credential`,
        { password: input.password },
      );
      if (!credential.ok) {
        const failure = toFailure(credential.status, credential.body);
        return { ok: false, error: failure.error, message: `授权已保存，但设置口令失败：${failure.message}` };
      }
    }

    const after = this.state.users.find((user) => user.id === userId);
    return { ok: true, value: after };
  }

  async deleteUser(id: string): Promise<SystemResult> {
    const base = this.requireIam();
    if (!base.ok || !base.value) return { ok: false, error: base.error, message: base.message };
    const iam = base.value;
    if (id === this.currentUserId()) {
      return { ok: false, error: "SELF_DEMOTION", message: "不能删除当前登录的账号" };
    }
    if (!iam.users.some((user) => String(user.id) === id)) {
      return { ok: false, error: "NOT_FOUND", message: "用户不存在" };
    }
    iam.users = iam.users.filter((user) => String(user.id) !== id);
    iam.userRoles = iam.userRoles.filter((link) => String(link.userId) !== id);
    const result = await this.putIam(iam);
    return result.ok ? { ok: true } : { ok: false, error: result.error, message: result.message };
  }

  // ---------------------------------------------------------------- 角色

  async saveRole(input: SystemRoleInput, id?: string): Promise<SystemResult<SystemRole>> {
    const base = this.requireIam();
    if (!base.ok || !base.value) return { ok: false, error: base.error, message: base.message };
    const iam = base.value;

    const code = String(input.code ?? "").trim();
    const name = String(input.name ?? "").trim();
    if (!/^[a-z][a-z0-9_]{2,31}$/.test(code)) {
      return { ok: false, error: "INVALID_INPUT", message: "角色标识需 3–32 位，小写字母开头，可含数字与下划线" };
    }
    if (!name) return { ok: false, error: "INVALID_INPUT", message: "角色名称不能为空" };

    const clash = iam.roles.find((role) => String(role.code) === code && String(role.id) !== id);
    if (clash) return { ok: false, error: "DUPLICATE", message: `角色标识 ${code} 已存在` };

    const existing = id ? iam.roles.find((role) => String(role.id) === id) : undefined;
    if (id && !existing) return { ok: false, error: "NOT_FOUND", message: "角色不存在" };
    if (existing && String(existing.code) !== code) {
      return {
        ok: false,
        error: "INVALID_INPUT",
        message: "角色标识创建后不可修改（授权与用户绑定都按它引用）",
      };
    }
    // 受保护角色（如 super_admin）的名字可以改，但不能借编辑把它降级
    const roleId = id ?? newId("role");
    const next = {
      ...(existing ?? {}),
      id: roleId,
      code,
      name,
      description: input.description?.trim() || undefined,
      isBuiltin: existing?.isBuiltin === true,
      isProtected: existing?.isProtected === true,
      sort: input.sort ?? existing?.sort ?? iam.roles.length + 1,
    };
    iam.roles = [...iam.roles.filter((role) => String(role.id) !== roleId), next] as IamAuthFile["roles"];

    const saved = await this.putIam(iam);
    if (!saved.ok) return { ok: false, error: saved.error, message: saved.message };
    return { ok: true, value: this.state.roles.find((role) => role.id === roleId) };
  }

  async deleteRole(id: string): Promise<SystemResult> {
    const base = this.requireIam();
    if (!base.ok || !base.value) return { ok: false, error: base.error, message: base.message };
    const iam = base.value;
    const role = iam.roles.find((item) => String(item.id) === id);
    if (!role) return { ok: false, error: "NOT_FOUND", message: "角色不存在" };
    if (role.isProtected === true) return { ok: false, error: "PROTECTED", message: "受保护角色不可删除" };
    if (role.isBuiltin === true) return { ok: false, error: "PROTECTED", message: "内置角色不可删除（可停用）" };
    const members = iam.userRoles.filter((link) => String(link.roleId) === id).length;
    if (members > 0) {
      return { ok: false, error: "IN_USE", message: `该角色仍有 ${members} 个用户，请先解除绑定` };
    }

    iam.roles = iam.roles.filter((item) => String(item.id) !== id);
    iam.rolePermissions = iam.rolePermissions.filter((grant) => String(grant.roleId) !== id);
    const result = await this.putIam(iam);
    return result.ok ? { ok: true } : { ok: false, error: result.error, message: result.message };
  }

  // ---------------------------------------------------------------- 字典

  async saveDict(
    input: { code: string; name: string; description?: string; status?: "active" | "disabled" },
    originalCode?: string,
  ): Promise<SystemResult<SystemDict>> {
    const response = await this.request<{ ok: boolean; value?: SystemDict }>(
      originalCode ? "PUT" : "POST",
      originalCode ? `/system/dicts/${encodeURIComponent(originalCode)}` : "/system/dicts",
      input,
    );
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true, value: response.data.value };
  }

  async deleteDict(code: string): Promise<SystemResult> {
    const response = await this.request("DELETE", `/system/dicts/${encodeURIComponent(code)}`);
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true };
  }

  async saveDictItem(
    dictCode: string,
    input: SystemDictItemInput,
    originalValue?: string,
  ): Promise<SystemResult<SystemDict>> {
    const path = `/system/dicts/${encodeURIComponent(dictCode)}/items`;
    const response = await this.request<{ ok: boolean; value?: SystemDict }>(
      originalValue ? "PUT" : "POST",
      originalValue ? `${path}/${encodeURIComponent(originalValue)}` : path,
      input,
    );
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true, value: response.data.value };
  }

  async deleteDictItem(dictCode: string, value: string): Promise<SystemResult<SystemDict>> {
    const response = await this.request<{ ok: boolean; value?: SystemDict }>(
      "DELETE",
      `/system/dicts/${encodeURIComponent(dictCode)}/items/${encodeURIComponent(value)}`,
    );
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true, value: response.data.value };
  }

  // ---------------------------------------------------------------- 菜单

  async patchMenu(
    id: string,
    changes: { title?: string; sort?: number; visible?: boolean; icon?: string },
  ): Promise<SystemResult> {
    const response = await this.request("PATCH", `/system/menus/${encodeURIComponent(id)}`, changes);
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true };
  }

  /**
   * 按 spec 重新同步骨架导航（覆盖运行时手改）。
   *
   * spec 是配置源（可 git、可评审），菜单表只是它的投影；这个按钮的语义就是
   * 「放弃运行时覆盖，回到声明」。服务端做的是同一件事，不在浏览器里重算。
   */
  async resyncMenus(): Promise<SystemResult<number>> {
    const { spec } = this.readSpec();
    const response = await this.request<{ ok: boolean; value?: number }>("POST", "/system/menus/sync", {
      pages: systemMenuRows(spec).map((row) => row),
    });
    if (!response.ok) return toFailure(response.status, response.body);
    await this.reload();
    return { ok: true, value: response.data.value ?? 0 };
  }

  // ---------------------------------------------------------------- 审计

  async recentAudit(
    limit = 50,
    query: { source?: string; actor?: string; keyword?: string; since?: string; until?: string } = {},
  ): Promise<SystemAuditView[]> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (query.source) params.set("source", query.source);
    if (query.actor) params.set("actor", query.actor);
    if (query.keyword) params.set("keyword", query.keyword);
    if (query.since) params.set("since", query.since);
    if (query.until) params.set("until", query.until);
    const response = await this.request<{ ok: boolean; entries: SystemAuditView[] }>(
      "GET",
      `/system/audit?${params.toString()}`,
    );
    if (!response.ok) return [];
    return response.data.entries ?? [];
  }

  // ---------------------------------------------------------------- 纯读取

  pages(): SystemSpec["pages"] {
    return [...this.state.spec.pages].sort((a, b) => a.sort - b.sort);
  }

  sectionOf(segments: string[]): SystemSection | undefined {
    return resolveSection(segments, this.state.spec);
  }

  dictLabel(code: string, value: string): string {
    const dict = this.state.dicts.find((item) => item.code === code);
    return dict?.items.find((item) => item.value === value)?.label ?? value;
  }

  dictOptions(code: string): Array<{ label: string; value: string; color?: string }> {
    const dict = this.state.dicts.find((item) => item.code === code);
    return (dict?.items ?? [])
      .filter((item) => item.status === "active")
      .map((item) => ({ label: item.label, value: item.value, color: item.color }));
  }

  ready(): boolean {
    return this.state.status === "ready";
  }

  /** 供菜单模块计算骨架菜单的纯函数入口（不读存储） */
  menuRows(spec: SystemSpec): ReturnType<typeof systemMenuRows> {
    return systemMenuRows(spec);
  }
}

export const systemStore = new SystemStore();

export function useSystem(): SystemSnapshot {
  return useSyncExternalStore(systemStore.subscribe, systemStore.getSnapshot, systemStore.getSnapshot);
}

export { DEMO_PASSWORD, MIN_PASSWORD_LENGTH, validatePassword, isSystemFeatureEnabled };
