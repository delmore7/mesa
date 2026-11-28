/**
 * 系统管理骨架 · 导航注册表（spec 页面 ↔ modu_sys_menu 行 ↔ 侧栏菜单）。
 *
 * 为什么需要这一层：侧栏不能硬编码「系统管理 → 用户/角色/菜单/字典」。
 * 一旦硬编码，项目就改不了标题、图标、顺序，也藏不掉不想给业务用户看的页面
 * （AGENTS.md 2.3 硬规则 1：「能被权限表达的，不要用端划分表达」）。
 *
 * 数据链路：
 *   spec.pages（配置源，可 git） → modu_sys_menu（运行时投影，可被菜单页微调） → 侧栏
 *
 * 投影是**幂等覆盖**：spec 改了标题，下次同步即生效；菜单表里只保留 spec 声明过的分区，
 * 避免陈旧条目一直挂在侧栏上。
 */
import type { SystemSpec } from "./spec.ts";
import type { SystemMenuRow } from "./repository.ts";
import { SYSTEM_PERMISSIONS, type SystemSection } from "./types.ts";

/** 系统菜单的稳定 id 前缀（与业务菜单 menuStore 的 `menu_` 不冲突） */
const MENU_ID_PREFIX = "system:";

export function systemMenuId(section: SystemSection): string {
  return `${MENU_ID_PREFIX}${section}`;
}

export function isSystemMenuId(id: string): boolean {
  return id.startsWith(MENU_ID_PREFIX);
}

/** 侧栏分组 id（AppLayout 用它把骨架页归到「系统管理」下） */
export const SYSTEM_MENU_GROUP_KEY = "group:system-skeleton";

/**
 * spec → 菜单行（纯函数，便于断言）。
 *
 * 结构：一个 group（骨架名，取自 spec.title）+ N 个 page 子项。
 * 为什么用分组而不是平铺一级菜单：业务台的一级导航属于**业务**
 * （总览/业务页面），系统管理是配套能力，挂在一级会喧宾夺主。
 */
export function systemMenuRows(spec: SystemSpec): SystemMenuRow[] {
  const groupId = `${MENU_ID_PREFIX}root`;
  const rows: SystemMenuRow[] = [
    {
      id: groupId,
      parentId: null,
      code: "system",
      title: spec.title,
      kind: "group",
      icon: "SettingOutlined",
      sort: 90,
      visible: true,
    },
  ];

  for (const page of spec.pages) {
    rows.push({
      id: systemMenuId(page.id),
      parentId: groupId,
      code: page.id,
      title: page.title,
      kind: "page",
      path: page.path,
      icon: page.icon,
      permissionCode: page.permission ?? SYSTEM_PERMISSIONS[page.id],
      sort: page.sort,
      visible: page.visible !== false,
    });
  }
  return rows;
}

/** 某分区的路由路径（从 spec 取，保证 spec 与路由一致） */
export function systemPathOf(spec: SystemSpec, section: SystemSection): string {
  return spec.pages.find((page) => page.id === section)?.path ?? `/system/${section === "dicts" ? "dicts" : section}`;
}

/**
 * 从 hash 路由段解析当前分区。
 *
 * `#/system`（无第二段）落到 spec 里排序最前的分区 —— 这样一个项目把"字典"排到第一，
 * 打开 `#/system` 就先看到字典，不需要改代码。
 */
export function resolveSection(
  segments: string[],
  spec: SystemSpec,
): SystemSection | undefined {
  if (segments[0] !== "system") return undefined;
  const wanted = segments[1];
  if (wanted) {
    const direct = spec.pages.find((page) => page.id === wanted || page.path.endsWith(`/${wanted}`));
    if (direct) return direct.id;
    return undefined;
  }
  const first = [...spec.pages].sort((a, b) => a.sort - b.sort)[0];
  return first?.id;
}
