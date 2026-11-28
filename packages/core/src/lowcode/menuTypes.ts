/**
 * 菜单的数据形态（纯类型，**零 import**）。
 *
 * 为什么单独一个文件（2026-11-11）：这份类型原来长在 `menuStore.ts` 里，而 store 是浏览器侧
 * 实现（`useSyncExternalStore` + configSource + localStorage）。类型挂在那里时，任何想复用
 * `menuSchema.ts`（菜单结构校验）的服务端代码都会顺着 `import type` 把整个 store 拉进 TS 程序，
 * 于是 `modu-server` 的 tsconfig（lib: ES2023，无 DOM）在核心文件里撞出一片
 * `Cannot find name 'window'`——**类型 import 会被擦除，但不会被跳过检查**。
 *
 * 拆出来之后依赖方向变成单向：menuTypes（零依赖）← menuSchema（校验）← store（持久化）。
 */
export type MenuKind = "group" | "resource" | "link";

/** 菜单项要求的权限（对应 casbin 的 obj + act） */
export interface MenuPermission {
  /** 权限客体：平台路径（如 /iam）或资源 id（如 ia_csc.region_org） */
  obj: string;
  /** 动作：菜单一般只要 read */
  act: "read" | "create" | "update" | "delete";
}

export interface MenuItem {
  id: string;
  parentId: string | null;
  label: string;
  icon?: string;
  order: number;
  enabled: boolean;
  kind: MenuKind;
  /** kind=resource：schema.table */
  resourceId?: string;
  /** kind=link：内部路由 /xxx 或外链 https://... */
  path?: string;
  /**
   * 面别（2026-11-14，H5 外壳）：这条菜单属于哪个面。
   *
   *  - `"pc"`     只进桌面侧栏（不进移动端底部 Tab）；
   *  - `"mobile"` 只进移动端底部 Tab（桌面侧栏整棵剪掉，含子树）；
   *  - 未声明     两面都进（向后兼容：既有菜单行为逐像素不变）。
   *
   * 同一份 menus.json 声明两个面——PC 与 H5 是一体两面，不混排。
   */
  surface?: "pc" | "mobile";
  /**
   * 该菜单要求的权限（iam.md §3.4）。
   *
   * 未声明 = 不额外限制（向后兼容）；声明后，渲染菜单时会同时判
   * featureEnabled 与 `can(obj, act)` 两者。
   */
  permission?: MenuPermission;
  createdAt: number;
  updatedAt: number;
}
