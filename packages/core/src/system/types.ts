/**
 * 系统管理骨架 · 领域类型（纯类型 + 纯函数，无副作用）。
 *
 * 归属（AGENTS.md 2.3 硬规则 2 的 v2.4 细化）：
 * 这里是**项目自带**的系统管理，不是平台 IAM。数据随项目走（PGlite 独立库），
 * 与平台 IAM（`packages/core/src/iam/`）不共享表、不同步。
 *
 * 设计依据：docs/requirements/system-skeleton.md
 */

export const SYSTEM_STATUS = ["active", "disabled"] as const;
export type SystemStatus = (typeof SYSTEM_STATUS)[number];

export const SYSTEM_STATUS_LABEL: Record<SystemStatus, string> = {
  active: "启用",
  disabled: "停用",
};

/** 数据范围五档（与平台 IAM 同语义，见铁律 7） */
export const SYSTEM_DATA_SCOPES = ["self", "own_org", "own_org_subtree", "tenant", "custom"] as const;
export type SystemDataScope = (typeof SYSTEM_DATA_SCOPES)[number];

export const SYSTEM_SCOPE_LABEL: Record<SystemDataScope, string> = {
  self: "仅本人",
  own_org: "本组织",
  own_org_subtree: "本组织及下级",
  tenant: "全部（租户内）",
  custom: "自定义",
};

/** 内置骨架分区（页面组件按 id 绑定，不可新增不可改名） */
export const SYSTEM_SECTIONS = ["users", "roles", "menus", "dicts", "audit"] as const;
export type SystemSection = (typeof SYSTEM_SECTIONS)[number];

export const SYSTEM_SECTION_LABEL: Record<SystemSection, string> = {
  users: "用户管理",
  roles: "角色管理",
  menus: "菜单管理",
  dicts: "数据字典",
  audit: "配置审计",
};

/**
 * 骨架是否启用：项目 `features` 含 system，或没声明（缺省视为开）。
 *
 * 放在 types.ts（纯函数、零依赖）而不是 store.ts：菜单组装（`app/shell/menu.ts`）
 * 需要它，而 store 会把 React / PGlite 一并拉进来 —— 那会让 Node 侧契约测试跑不动。
 */
export function isSystemFeatureEnabled(features: string[] | undefined): boolean {
  if (!Array.isArray(features)) return true;
  return features.includes("system");
}

/**
 * 骨架权限码（并入平台权限目录，前端判定仅是 UX —— 服务端落地后由 casbin 执行）。
 *
 * 命名 `modu.system.<资源>.<动作>`；读码用于「看不看得到这个页」，
 * 写码用于「能不能点新建/保存/删除」。
 */
export const SYSTEM_PERMISSIONS: Record<SystemSection, string> = {
  users: "modu.system.user.read",
  roles: "modu.system.role.read",
  menus: "modu.system.menu.read",
  dicts: "modu.system.dict.read",
  audit: "modu.system.audit.read",
};

export const SYSTEM_WRITE_PERMISSIONS: Record<SystemSection, string> = {
  users: "modu.system.user.write",
  roles: "modu.system.role.write",
  menus: "modu.system.menu.write",
  dicts: "modu.system.dict.write",
  // 审计只读：写码与读码同值，`canWrite("...read")` 恒等于「能读」而不是「能写」——
  // 用同一个码表达「这一面没有写动作」，比给一个永远不被检查的假写码诚实。
  audit: "modu.system.audit.read",
};

/** 全部骨架权限码（注册进平台权限目录用） */
export function systemPermissionCodes(): string[] {
  return [
    ...Object.values(SYSTEM_PERMISSIONS),
    ...Object.values(SYSTEM_WRITE_PERMISSIONS),
  ];
}

// ---------------------------------------------------------------- 实体

export interface SystemUser {
  id: string;
  username: string;
  nickname: string;
  email?: string;
  mobile?: string;
  /** 组织编码（组织树属于平台 IAM；这里只留一个业务侧引用） */
  orgCode?: string;
  status: SystemStatus;
  remark?: string;
  /** 角色 code 列表（与 role.code 对应） */
  roleCodes: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SystemRole {
  id: string;
  code: string;
  name: string;
  description?: string;
  /**
   * 数据范围：**派生值**，不是独立存储。
   *
   * N 卡 A1 之后角色来自 `.modu/iam.json`，而 IAM 的数据范围挂在「角色 × 权限码」上
   * （同一角色可对 A 资源看全部、对 B 只看本组织）。所以这里展示的是该角色**已有的
   * 最宽一档**；没有授权时为空，界面显示「按权限矩阵」。
   * 这里刻意不写回任何地方——写回就是第二个存储，必然与 rolePermissions 不一致。
   */
  dataScope?: SystemDataScope;
  /** 内置角色：不可删除 */
  isBuiltin: boolean;
  /** 受保护角色：连超管也不能删（如系统管理员） */
  isProtected: boolean;
  sort: number;
  status: SystemStatus;
}

export interface SystemDict {
  id: string;
  code: string;
  name: string;
  description?: string;
  status: SystemStatus;
  items: SystemDictItem[];
}

export interface SystemDictItem {
  id: string;
  value: string;
  label: string;
  color?: string;
  sort: number;
  status: SystemStatus;
}

export interface SystemAuditEntry {
  id: number;
  actor: string;
  action: string;
  entity: string;
  entityId?: string;
  detail?: Record<string, unknown>;
  createdAt: string;
}

/** 审计来源：三处记录，一个页面 */
export type SystemAuditSource = "skeleton" | "command" | "config";

/**
 * 合并后的审计行（A4）。
 *
 * 为什么要合并：一次「改了字典」会在 `modu_sys_audit` 留一条，一次「跑了业务命令」
 * 会在平台命令审计里留一条，一次「改了授权」会在 `.modu/audit/admin.jsonl` 留一条。
 * 三处各有各的用途，但对「这段时间谁动了什么」这个问题，只能是一个列表。
 * `id` 因此是**跨源前缀化**的（`skeleton:12` / `command:<traceId>` / `config:<ts>`），
 * 单看某一源的数字 id 会撞车。
 */
export interface SystemAuditView {
  id: string;
  source: SystemAuditSource;
  actor: string;
  action: string;
  entity: string;
  entityId?: string;
  detail?: Record<string, unknown>;
  /** 命令审计才有：ok / rejected / failed / replay / dryrun */
  status?: string;
  createdAt: string;
}

export const SYSTEM_AUDIT_SOURCE_LABEL: Record<SystemAuditSource, string> = {
  skeleton: "配置写入",
  command: "业务命令",
  config: "授权变更",
};

// ---------------------------------------------------------------- 输入

export interface SystemUserInput {
  username: string;
  nickname: string;
  email?: string;
  mobile?: string;
  orgCode?: string;
  remark?: string;
  status?: SystemStatus;
  roleCodes?: string[];
  /** 新建必填；编辑时留空表示不改 */
  password?: string;
}

export interface SystemRoleInput {
  code: string;
  name: string;
  description?: string;
  /** 已废弃（N 卡 A1）：数据范围由权限矩阵按权限码设置，此处传了也会被忽略 */
  dataScope?: SystemDataScope;
  sort?: number;
  status?: SystemStatus;
}

export interface SystemDictItemInput {
  value: string;
  label: string;
  color?: string;
  sort?: number;
  status?: SystemStatus;
}

// ---------------------------------------------------------------- 结果

export type SystemError =
  | "NOT_FOUND"
  | "DUPLICATE"
  | "INVALID_INPUT"
  | "PROTECTED"
  | "LAST_ADMIN"
  | "SELF_DEMOTION"
  | "IN_USE"
  | "CYCLE"
  | "NO_DATABASE";

export interface SystemResult<T = void> {
  ok: boolean;
  error?: SystemError;
  message?: string;
  value?: T;
}

export function systemFail<T = void>(error: SystemError, message: string): SystemResult<T> {
  return { ok: false, error, message };
}

export function systemOk<T>(value?: T): SystemResult<T> {
  return { ok: true, value };
}

// ---------------------------------------------------------------- 纯函数

/** 用户名归一：小写去空白（唯一性按归一后的值判，避免 Admin / admin 两个账号） */
export function normalizeUsername(raw: string): string {
  return String(raw ?? "").trim().toLowerCase();
}

export function isSystemSection(value: string | undefined): value is SystemSection {
  return !!value && (SYSTEM_SECTIONS as readonly string[]).includes(value);
}

/** 口令强度下限（MVP） */
export const MIN_PASSWORD_LENGTH = 6;

export function validatePassword(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) return `口令至少 ${MIN_PASSWORD_LENGTH} 位`;
  return undefined;
}

/** 审计动作的稳定命名（英文短码，便于过滤与断言） */
export const AUDIT_ACTIONS = {
  userCreate: "user.create",
  userUpdate: "user.update",
  userDelete: "user.delete",
  userStatus: "user.status",
  userPassword: "user.password",
  roleCreate: "role.create",
  roleUpdate: "role.update",
  roleDelete: "role.delete",
  dictCreate: "dict.create",
  dictUpdate: "dict.update",
  dictDelete: "dict.delete",
  dictItemSave: "dict.item.save",
  dictItemDelete: "dict.item.delete",
  menuUpdate: "menu.update",
} as const;

/** 服务器为 PGlite：id 用「前缀 + 时间戳 + 随机」足够（单机、无分布式冲突） */
export function newSystemId(prefix: string): string {
  const stamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${stamp}${random}`;
}
