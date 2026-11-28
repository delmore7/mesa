/**
 * 系统管理骨架的**声明**（spec.json）—— 铁律 4 的落点。
 *
 * 骨架"长什么样"（有哪些页面、叫什么、什么图标、什么顺序、要求什么权限码、
 * 内置哪些字典、初始角色/账号）是**配置**，不是散落在 JSX 里的常量：
 *  - 可序列化、可 diff、可版本化 → 落 `.modu/system.json`（项目模式）或配置键 `system`
 *  - 可校验 → `validateSystemSpec()` 是纯函数，`verify:system` 在 Node 里跑
 *  - 缺失即内置默认 → 项目不写这个文件也能开箱可用（不写也能跑，写了才定制）
 *
 * **不含口令**：种子账号的初始口令来自 `SEED_PASSWORD` 常量（与平台 IAM 同源），
 * 绝不写进 spec、绝不进项目目录（studio-scope.md §1b 的硬约束同理适用）。
 *
 * 注意：spec 只声明**配置面**。页面实现是强类型 React（`pages/system/`），
 * 不由 spec 动态渲染 —— 骨架需要事务、约束、联动，PageSpec 的物料层表达不了。
 * 分工见 docs/requirements/system-skeleton.md §3。
 */
import type { SystemDataScope, SystemSection } from "./types.ts";

export interface SystemPageSpec {
  /** 必须是内置分区之一（users / roles / menus / dicts），页面组件按它绑定 */
  id: SystemSection;
  title: string;
  /** hash 路由路径，如 `/system/roles` */
  path: string;
  icon?: string;
  sort: number;
  /** 读取该页所需的权限码；缺省取 `SYSTEM_PERMISSIONS[id]` */
  permission?: string;
  /** 是否在骨架导航里显示 */
  visible?: boolean;
}

export interface SystemDictItemSpec {
  value: string;
  label: string;
  color?: string;
  sort?: number;
  status?: "active" | "disabled";
}

export interface SystemDictSpec {
  code: string;
  name: string;
  description?: string;
  status?: "active" | "disabled";
  items: SystemDictItemSpec[];
}

export interface SystemRoleSeed {
  code: string;
  name: string;
  description?: string;
  dataScope: SystemDataScope;
  isBuiltin?: boolean;
  isProtected?: boolean;
  sort?: number;
}

export interface SystemUserSeed {
  username: string;
  nickname: string;
  email?: string;
  mobile?: string;
  orgCode?: string;
  roleCodes: string[];
}

export interface SystemSpec {
  version: 1;
  /** 骨架名（侧栏分组标题） */
  title: string;
  pages: SystemPageSpec[];
  dictionaries: SystemDictSpec[];
  seed: {
    roles: SystemRoleSeed[];
    users: SystemUserSeed[];
    /** 种子账号的初始口令（**仅供测试断言，运行时从常量取**；写进文件视为泄露） */
    seedPassword?: never;
  };
}

/** 出厂默认 spec：四个页面 + 四个内置字典 + 一个管理员角色与账号 */
export function defaultSystemSpec(): SystemSpec {
  return {
    version: 1,
    title: "系统管理",
    pages: [
      {
        id: "users",
        title: "用户管理",
        path: "/system/users",
        icon: "TeamOutlined",
        sort: 10,
        permission: "modu.system.user.read",
      },
      {
        id: "roles",
        title: "角色管理",
        path: "/system/roles",
        icon: "SafetyCertificateOutlined",
        sort: 20,
        permission: "modu.system.role.read",
      },
      {
        id: "menus",
        title: "菜单管理",
        path: "/system/menus",
        icon: "MenuOutlined",
        sort: 30,
        permission: "modu.system.menu.read",
      },
      {
        id: "dicts",
        title: "数据字典",
        path: "/system/dicts",
        icon: "BookOutlined",
        sort: 40,
        permission: "modu.system.dict.read",
      },
      {
        id: "audit",
        title: "配置审计",
        path: "/system/audit",
        icon: "AuditOutlined",
        sort: 50,
        permission: "modu.system.audit.read",
        // 只读面：没有写动作，因此没有对应的写权限码（见 SYSTEM_WRITE_PERMISSIONS 的注释）
        visible: true,
      },
    ],
    dictionaries: [
      {
        code: "sys_user_status",
        name: "用户状态",
        description: "账号启停状态",
        items: [
          { value: "active", label: "启用", color: "green", sort: 1 },
          { value: "disabled", label: "停用", color: "red", sort: 2 },
        ],
      },
      {
        code: "sys_yes_no",
        name: "是否",
        description: "通用布尔枚举（业务字典可复用）",
        items: [
          { value: "Y", label: "是", color: "blue", sort: 1 },
          { value: "N", label: "否", color: "default", sort: 2 },
        ],
      },
      {
        code: "sys_data_scope",
        name: "数据范围",
        description: "与权限矩阵同语义的五档",
        items: [
          { value: "self", label: "仅本人", sort: 1 },
          { value: "own_org", label: "本组织", sort: 2 },
          { value: "own_org_subtree", label: "本组织及下级", sort: 3 },
          { value: "tenant", label: "全部（租户内）", sort: 4 },
          { value: "custom", label: "自定义", sort: 5 },
        ],
      },
      {
        code: "sys_priority",
        name: "优先级",
        description: "通用三档优先级，供业务枚举起步用",
        items: [
          { value: "high", label: "高", color: "red", sort: 1 },
          { value: "normal", label: "中", color: "orange", sort: 2 },
          { value: "low", label: "低", color: "default", sort: 3 },
        ],
      },
    ],
    seed: {
      roles: [
        {
          code: "sys_admin",
          name: "系统管理员",
          description: "项目系统管理员：管理本项目的用户、角色、菜单与字典。",
          dataScope: "tenant",
          isBuiltin: true,
          isProtected: true,
          sort: 1,
        },
        {
          code: "sys_operator",
          name: "业务操作员",
          description: "日常业务操作，只读系统配置。",
          dataScope: "own_org",
          isBuiltin: true,
          isProtected: false,
          sort: 2,
        },
      ],
      users: [
        { username: "admin", nickname: "系统管理员", roleCodes: ["sys_admin"] },
      ],
    },
  };
}

/** 校验结果（与 PageSpec 的 validate 同风格：errors 阻断，warnings 提示） */
export interface SystemSpecVerdict {
  errors: string[];
  warnings: string[];
}

export function isSystemSpec(value: unknown): value is SystemSpec {
  return validateSystemSpec(value).errors.length === 0;
}

const SECTION_IDS: SystemSection[] = ["users", "roles", "menus", "dicts", "audit"];

/**
 * 校验 spec（纯函数，零副作用，可在 Node 跑）。
 *
 * 为什么要校验而不是「读进来就用」：项目文件会进 git、会被手改、会被外部 agent 生成。
 * 坏字段静默降级 = 用户看到「页面没了」却不知道为什么（工作区 specs 的踩坑同款）。
 */
export function validateSystemSpec(raw: unknown): SystemSpecVerdict {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!raw || typeof raw !== "object") {
    return { errors: ["spec 必须是对象"], warnings };
  }
  const spec = raw as Partial<SystemSpec>;
  if (spec.version !== 1) errors.push(`version 必须为 1，实际 ${String(spec.version)}`);
  if (typeof spec.title !== "string" || !spec.title.trim()) errors.push("title 不能为空");

  // pages
  if (!Array.isArray(spec.pages) || spec.pages.length === 0) {
    errors.push("pages 不能为空（至少要有一个骨架分区）");
  } else {
    const seen = new Set<string>();
    for (const [index, page] of spec.pages.entries()) {
      const where = `pages[${index}]`;
      if (!page || typeof page !== "object") {
        errors.push(`${where} 必须是对象`);
        continue;
      }
      if (!SECTION_IDS.includes(page.id)) {
        errors.push(`${where}.id 必须是 ${SECTION_IDS.join(" / ")} 之一，实际 ${String(page.id)}`);
        continue;
      }
      if (seen.has(page.id)) errors.push(`${where}.id 重复：${page.id}`);
      seen.add(page.id);
      if (typeof page.title !== "string" || !page.title.trim()) errors.push(`${where}.title 不能为空`);
      if (typeof page.path !== "string" || !page.path.startsWith("/system")) {
        errors.push(`${where}.path 必须以 /system 开头，实际 ${String(page.path)}`);
      }
      if (!Number.isFinite(page.sort)) warnings.push(`${where}.sort 缺失，按 0 处理`);
    }
    for (const id of SECTION_IDS) {
      if (!seen.has(id)) warnings.push(`pages 缺少内置分区 ${id}（该页将不可达）`);
    }
  }

  // dictionaries
  if (!Array.isArray(spec.dictionaries)) {
    errors.push("dictionaries 必须是数组（可以为空）");
  } else {
    const codes = new Set<string>();
    for (const [index, dict] of spec.dictionaries.entries()) {
      const where = `dictionaries[${index}]`;
      if (!dict || typeof dict !== "object") {
        errors.push(`${where} 必须是对象`);
        continue;
      }
      if (typeof dict.code !== "string" || !/^[a-z][a-z0-9_]*$/.test(dict.code)) {
        errors.push(`${where}.code 必须是小写字母开头的下划线标识，实际 ${String(dict.code)}`);
      } else if (codes.has(dict.code)) {
        errors.push(`${where}.code 重复：${dict.code}`);
      }
      if (typeof dict.code === "string") codes.add(dict.code);
      if (typeof dict.name !== "string" || !dict.name.trim()) errors.push(`${where}.name 不能为空`);
      if (!Array.isArray(dict.items)) {
        errors.push(`${where}.items 必须是数组`);
        continue;
      }
      const values = new Set<string>();
      for (const [itemIndex, item] of dict.items.entries()) {
        const itemWhere = `${where}.items[${itemIndex}]`;
        if (!item || typeof item.value !== "string" || !item.value.trim()) {
          errors.push(`${itemWhere}.value 不能为空`);
        } else if (values.has(item.value)) {
          errors.push(`${itemWhere}.value 在同一字典内重复：${item.value}`);
        } else {
          values.add(item.value);
        }
        if (typeof item.label !== "string" || !item.label.trim()) {
          errors.push(`${itemWhere}.label 不能为空`);
        }
      }
    }
  }

  // seed
  if (!spec.seed || typeof spec.seed !== "object") {
    errors.push("seed 必须是对象（roles / users）");
  } else {
    if (!Array.isArray(spec.seed.roles) || spec.seed.roles.length === 0) {
      errors.push("seed.roles 不能为空（至少要有一个管理员角色）");
    } else {
      const roleCodes = new Set<string>();
      for (const [index, role] of spec.seed.roles.entries()) {
        const where = `seed.roles[${index}]`;
        if (!role || typeof role.code !== "string" || !role.code.trim()) {
          errors.push(`${where}.code 不能为空`);
          continue;
        }
        if (roleCodes.has(role.code)) errors.push(`${where}.code 重复：${role.code}`);
        roleCodes.add(role.code);
        if (typeof role.name !== "string" || !role.name.trim()) errors.push(`${where}.name 不能为空`);
        if (
          typeof role.dataScope !== "string" ||
          !["self", "own_org", "own_org_subtree", "tenant", "custom"].includes(role.dataScope)
        ) {
          errors.push(`${where}.dataScope 非法：${String(role.dataScope)}`);
        }
      }
      if (Array.isArray(spec.seed.users)) {
        const usernames = new Set<string>();
        for (const [index, user] of spec.seed.users.entries()) {
          const where = `seed.users[${index}]`;
          if (!user || typeof user.username !== "string" || !user.username.trim()) {
            errors.push(`${where}.username 不能为空`);
            continue;
          }
          const name = user.username.trim().toLowerCase();
          if (usernames.has(name)) errors.push(`${where}.username 重复：${name}`);
          usernames.add(name);
          for (const code of user.roleCodes ?? []) {
            if (!roleCodes.has(code)) {
              errors.push(`${where}.roleCodes 引用了未声明的角色：${code}`);
            }
          }
        }
      } else {
        errors.push("seed.users 必须是数组");
      }
    }
  }

  return { errors, warnings };
}

/**
 * 按 id 合并：项目写了部分字段时，缺的取默认值。
 *
 * 为什么是合并而不是覆盖：默认 spec 会随版本演进（新增内置字典、调整页面顺序）。
 * 直接覆盖会让「只写了 users 页的项目」在新版本里丢掉新增的其它页。
 *
 * `base` 可注入（缺省 `defaultSystemSpec()`）：项目文件是**差异**（D5），
 * 回归测试用它模拟「平台演进后的新 base」与历史项目文件合并。
 */
export function mergeSystemSpec(raw: unknown, base: SystemSpec = defaultSystemSpec()): SystemSpec {
  if (!raw || typeof raw !== "object") return base;
  const input = raw as Partial<SystemSpec>;

  const pages = mergeByKey(
    base.pages,
    Array.isArray(input.pages) ? filterSections(input.pages) : [],
    (page) => page.id,
  );
  const dictionaries = mergeByKey(
    base.dictionaries,
    Array.isArray(input.dictionaries) ? input.dictionaries.filter(isDictLike) : [],
    (dict) => dict.code,
  );

  // seed 与 pages/dictionaries 同口径：**按 code/username 合并**，项目条目覆盖同名 base 条目，
  // 但不能整体替换——否则「system.json 只写了 sys_operator」会表达成「删掉 sys_admin」，
  // `modu check --fix` 剥离与 base 全等的条目就会改变生效配置（漂移检测的守卫会正确拒绝）。
  const seedRoles = Array.isArray(input.seed?.roles)
    ? mergeByKey(base.seed.roles, input.seed.roles.filter(isRoleLike), (role) => role.code)
    : base.seed.roles;
  const seedUsers = Array.isArray(input.seed?.users)
    ? mergeByKey(base.seed.users, input.seed.users.filter(isUserLike), (user) => user.username)
    : base.seed.users;

  return {
    version: 1,
    title: typeof input.title === "string" && input.title.trim() ? input.title.trim() : base.title,
    pages: pages.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)),
    dictionaries: dictionaries.map((dict) => ({
      ...dict,
      status: dict.status ?? "active",
      items: [...dict.items].sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)),
    })),
    seed: { roles: seedRoles, users: seedUsers },
  };
}

function mergeByKey<T extends object>(base: T[], incoming: T[], keyOf: (item: T) => string): T[] {
  const map = new Map<string, T>(base.map((item) => [keyOf(item), item]));
  for (const item of incoming) {
    const key = keyOf(item);
    const existing = map.get(key);
    map.set(key, existing ? { ...existing, ...item } : item);
  }
  return [...map.values()];
}

function filterSections(pages: SystemPageSpec[]): SystemPageSpec[] {
  return pages.filter(
    (page): page is SystemPageSpec =>
      !!page && typeof page === "object" && SECTION_IDS.includes(page.id as SystemSection),
  );
}

function isDictLike(value: unknown): value is SystemDictSpec {
  return !!value && typeof value === "object" && typeof (value as SystemDictSpec).code === "string";
}

function isRoleLike(value: unknown): value is SystemRoleSeed {
  return !!value && typeof value === "object" && typeof (value as SystemRoleSeed).code === "string";
}

function isUserLike(value: unknown): value is SystemUserSeed {
  return !!value && typeof value === "object" && typeof (value as SystemUserSeed).username === "string";
}
