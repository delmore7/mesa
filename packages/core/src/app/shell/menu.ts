/**
 * 侧栏导航的构建（纯逻辑，不渲染）——从 AppLayout 抽出。
 *
 * 为什么抽出来：ant-design-pro 的外壳由「ProLayout 式 Sidebar / Header / Breadcrumb」
 * 三个渲染件组成，菜单数据本身与它们无关。把它留在 AppLayout 里会让外壳文件
 * 重新长回 500 行（AGENTS.md 6.1「单文件多面板」的同类问题：一个文件塞多种关注点）。
 *
 * 输入是各 store 的快照，输出是 antd Menu 的 items —— 因此这里是**可单测的纯函数**。
 *
 * 端归属：`BUILD_SURFACE === "studio"` 的静态分支保留在这里。
 * 构建 workbench 时 studio 段是死代码，Rollup 会连同文案一起消除
 * （「workbench 产物不含 studio 页面代码」这条断言依赖它）。
 */

import type { AppManifest, BuiltinFeature } from "../../apps/types.ts";
import { isFeatureEnabled, isResourceInScope } from "../../apps/store.ts";
import { catalogStore } from "../../catalog/catalogStore.ts";
import { dataSourceStore } from "../../datasources/store.ts";
import {
  filterMenuTree,
  type MenuNode,
} from "../../lowcode/menuStore.ts";
import type { MenuItem } from "../../lowcode/menuStore.ts";
import type { ResourceConfig } from "../../lowcode/resourceStore.ts";
import { normalizeRoute } from "../../lowcode/resourceStore.ts";
import type { PageSpecV2 } from "../../spec/types.ts";
import { isSurfaceAllowed } from "../../surface/index.ts";
import { isSystemFeatureEnabled, SYSTEM_PERMISSIONS, type SystemSection } from "../../system/types.ts";
import type { SystemSpec } from "../../system/spec.ts";

/**
 * 一个菜单节点（**纯数据**，图标只存名字）。
 *
 * 为什么不直接用 antd 的 `MenuProps["items"]`：那要求 `icon` 是 ReactNode，
 * 于是本模块必须 import `.tsx`，Node 侧契约测试就 import 不动了
 * （`ERR_UNKNOWN_FILE_EXTENSION`）。这里只产出「图标名」，
 * 由外壳（`ShellSider`）映射成组件 —— 纯逻辑与渲染的边界因此是干净的。
 */
export interface MenuNodeItem {
  key: string;
  label: string;
  /** antd 图标名（如 `TableOutlined`）；缺省由外壳给默认图标 */
  icon?: string;
  children?: MenuNodeItem[];
  /** 仅用于「组」——antd 的 `type: "group"` */
  type?: "group";
  /** 仅提示、不可点击（如「当前角色无可访问页面」） */
  disabled?: boolean;
}

export type MenuItems = MenuNodeItem[];

/**
 * 平台内置页 -> feature 标识（用于应用级开关）。
 *
 * 只列**真的还有页面**的内置页。`/explorer`、`/builder`、`/playground` 三条已于 2026-11-11 删除：
 * 那些页面随配置台在 2026-11-01 一起消失，而 `builtinAll` 从来只会产出 `/` 与 studio 的 `/pages`，
 * 于是这三条永远查不到、也永远拦不住任何东西 —— 留着只会让 `visible()` 看起来还守着什么。
 */
export const BUILTIN_FEATURE: Record<string, BuiltinFeature> = {
  "/": "dashboard",
  "/org": "org",
  "/pages": "pages",
  "/system": "system",
};

export interface MenuBuildInput {
  app: AppManifest;
  surface: "studio" | "workbench";
  /** 项目模式（配置来自 .modu/）：不塞自动分组、不显示「页面编排」 */
  projectMode: boolean;
  configs: ResourceConfig[];
  /** 业务菜单树（menuStore.tree()） */
  menuTree: MenuNode[];
  /** 低码资源 / 页面 */
  specs: PageSpecV2[];
  /** 权限判定（rbac，UX 级） */
  can: (obj: string, act: "read" | "create" | "update" | "delete") => boolean;
  /** 平台 IAM：超管判定（骨架页准入回退） */
  isSuperAdmin: boolean;
  /** 平台 IAM：权限码判定（骨架页准入） */
  canCode: (code: string) => boolean;
  /** 系统管理骨架：声明的页面与运行时覆盖 */
  system: {
    enabled: boolean;
    spec: SystemSpec;
    pages: SystemSpec["pages"];
    /** 运行时覆盖（来自 PGlite 菜单表），可为空 */
    overrides: Array<{ code?: string; parentId: string | null; title?: string; visible?: boolean }>;
  };
}

/**
 * 是否 mock 示例数据源的资源。
 *
 * 两种 id 形态都要认，这是踩过的坑：
 *  - `demo:demo.orders`：带数据源前缀（catalog 里的规范形态）
 *  - `demo.orders`：裸 `schema.table`（**播种出来的资源配置实际是这种**）
 *    曾经只按前缀判断，于是把裸 id 当成默认源（pg）的资源放进了侧栏。
 *
 * 裸 id 必须回查目录里该表真正的归属源，不能靠前缀猜。
 */
export function isMockResource(resourceId: string): boolean {
  const colon = resourceId.indexOf(":");
  if (colon > 0) {
    return dataSourceStore.get(resourceId.slice(0, colon))?.kind === "mock";
  }
  // 裸 id（`demo.orders`）要先回查目录找归属源；目录未就绪时查不到 —— 此时**按表名兜底**：
  // mock 示例表的 schema 固定是 `demo`（见 datasources/mock/tables.ts），
  // 靠这个前缀能覆盖「目录还没加载完」的窗口，避免首帧误把示例表当业务资源。
  const schema = resourceId.split(".")[0];
  if (schema === "demo") return true;
  const table = catalogStore.allTables().find((item) => `${item.schema}.${item.name}` === resourceId);
  if (!table) return false;
  const dataSourceId = table.dataSource ?? dataSourceStore.defaultId();
  return dataSourceStore.get(dataSourceId)?.kind === "mock";
}

export function resourceKeyOf(config: ResourceConfig): string {
  return config.route ? `/${normalizeRoute(config.route)}` : `/${config.id}`;
}

/**
 * 面别（2026-11-14，H5 外壳）。菜单项用 `surface: "pc" | "mobile"` 声明自己属于哪个面；
 * 未声明沿用父级（根为双面），所以既有菜单不需要任何改动。
 */
export type MenuFace = "pc" | "mobile" | "both";

/** 移动端底部 Tab 的一项（纯数据，图标只存名字，与 MenuNodeItem 同口径）。 */
export interface MobileTabItem {
  key: string;
  icon?: string;
  label: string;
}

function effectiveFace(node: { surface?: "pc" | "mobile" }, inherited: MenuFace): MenuFace {
  return node.surface ?? inherited;
}

/**
 * PC 侧栏树：整棵剪掉落在移动面上的节点（组/叶都剪，子树随之消失）。
 * 「一体两面」的 PC 侧——surface=mobile 的分组不再混进桌面侧栏。
 */
export function pruneForSider(nodes: MenuNode[], inherited: MenuFace = "both"): MenuNode[] {
  const out: MenuNode[] = [];
  for (const node of nodes) {
    const face = effectiveFace(node, inherited);
    if (face === "mobile") continue;
    const children = pruneForSider(node.children, face);
    if (node.kind === "group" && children.length === 0) continue;
    out.push({ ...node, children });
  }
  return out;
}

/**
 * 移动端底部 Tab：收集落在移动面上的启用叶子，平铺、保序。
 *
 *  - 组声明 mobile → 整组叶子全收；叶子自己声明 mobile → 单收；
 *  - 声明 pc 的节点及其子树不收；
 *  - 外链（https://）暂不进底部 Tab（iframe 外链在移动端是另一套呈现，留待真需求）。
 *
 * 底部 Tab 要的是「少而常用」；要控制数量就在 menus.json 里把 mobile 组配小一点。
 */
export function collectMobileTabs(
  nodes: MenuNode[],
  configs: ResourceConfig[],
  inherited: MenuFace = "both",
): MobileTabItem[] {
  const configById = new Map(configs.map((config) => [config.id, config] as const));
  const tabs: MobileTabItem[] = [];
  const walk = (list: MenuNode[], face: MenuFace): void => {
    for (const node of list) {
      const own = effectiveFace(node, face);
      if (own === "pc") continue;
      if (node.kind === "group") {
        walk(node.children, own);
        continue;
      }
      if (own !== "mobile") continue; // 未声明面的叶子属于双面/PC 面，不进底部 Tab
      if (node.kind === "resource") {
        const config = node.resourceId ? configById.get(node.resourceId) : undefined;
        tabs.push({
          key: config ? resourceKeyOf(config) : `/${node.resourceId ?? node.id}`,
          icon: node.icon,
          label: node.label,
        });
        continue;
      }
      const path = node.path ?? "";
      if (/^https?:\/\//i.test(path)) continue;
      tabs.push({ key: `/${normalizeRoute(path)}`, icon: node.icon, label: node.label });
    }
  };
  walk(nodes, inherited);
  return tabs;
}

/**
 * 构建侧栏菜单。
 *
 * 顺序：内置 → （studio 的系统组）→ 系统管理骨架组 → 业务菜单 → spec 页面 → 自动分组
 * 这个顺序就是侧栏从上到下，也是 `verify:surfaces` 依赖的语义。
 */
export function buildMenuItems(input: MenuBuildInput): MenuItems {
  const { app, surface, projectMode, configs, menuTree, specs, can, isSuperAdmin, canCode, system } =
    input;
  const canRead = (obj: string): boolean => can(obj, "read");

  const builtinAll: MenuItems =
    surface === "studio"
      ? [
          { key: "/pages", icon: "AppstoreOutlined", label: "页面编排" },
        ]
      : // workbench 的侧栏只留「总览」：其余入口来自项目菜单（menus.json）与系统管理骨架。
        // 曾经这里有「组织架构」与「页面编排」两项，2026-10-29 按要求移除：
        //  - 组织架构：示例业务页（ia_csc.region_org），不是每个项目都有这张表
        //  - 页面编排：那是 studio 的措辞与能力，业务台不该出现
        // 路由与页面本身保留（`#/org`、`#/pages` 仍可达），只是不再占侧栏。
        [{ key: "/", icon: "HomeOutlined", label: "总览" }];

  const featureOn = (key: string): boolean => {
    const feature = BUILTIN_FEATURE[key];
    return feature ? isFeatureEnabled(app, feature) : true;
  };

  const visible = (key: string): boolean =>
    featureOn(key) &&
    (key === "/permissions" || canRead(key)) &&
    // IAM 属于配置台能力：仅超管或持有 studio 权限者可见
    isSurfaceAllowed(surface, key);

  const builtin = builtinAll.filter((item) => item && visible(String(item.key)));

  /*
   * 「系统」折叠组（仅 studio）已在 headless 第三刀下线：IAM / 权限 / 外观页全部删除，
   * 授权改走 `modu admin iam`（校验 + 备份 + 审计），外观改走 `theme.json` + `modu check`。
   * 这里不再生成该组；将来 studio 完全删除时连同本段注释一起移除。
   */

  /**
   * 「系统管理」骨架组（workbench）：菜单来自**项目声明**（spec.pages）。
   *
   * 为什么读 spec 而不是数据库：侧栏同步渲染，而 PGlite 异步。等库就绪会让首屏缺这一组
   * （用户必须先点进 #/system 才看得到入口 —— 已实测）。数据库里的 visible/排序/标题
   * 覆盖在库就绪后叠加。
   */
  if (surface === "workbench" && isSystemFeatureEnabled(app.features) && system.enabled) {
    const overrides = new Map(
      system.overrides.map((row) => [row.code ?? "", row] as const).filter(([code]) => !!code),
    );
    const rootOverride = system.overrides.find((row) => row.parentId === null);
    const children = system.pages
      .filter((page) => {
        const override = overrides.get(page.id);
        return override ? override.visible !== false : page.visible !== false;
      })
      .filter((page) => {
        const code = page.permission ?? SYSTEM_PERMISSIONS[page.id];
        return !code || canCode(code) || isSuperAdmin;
      })
      .map((page) => {
        const override = overrides.get(page.id);
        return {
          key: page.path,
          icon: page.icon ?? "SettingOutlined",
          label: override?.title || page.title,
        };
      });
    if (children.length > 0) {
      builtin.push({
        key: "system-skeleton",
        icon: "SettingOutlined",
        label: rootOverride?.title || system.spec.title,
        children,
      });
    }
  }

  const configById = new Map(configs.map((config) => [config.id, config]));

  let permissionFilteredAny = false;
  const renderNodes = (nodes: MenuNode[]): MenuItems =>
    nodes.flatMap((node): MenuItems => {
      const icon = node.icon ?? undefined;
      if (node.kind === "group") {
        const children = renderNodes(node.children);
        if (children.length === 0) return [];
        return [{ key: `group:${node.id}`, icon, label: node.label, children }];
      }
      if (node.kind === "resource") {
        const config = node.resourceId ? configById.get(node.resourceId) : undefined;
        const obj = config?.id ?? node.resourceId ?? node.id;
        if (!isResourceInScope(app, obj)) return [];
        if (!canRead(obj)) {
          permissionFilteredAny = true;
          return [];
        }
        const key = config ? resourceKeyOf(config) : `/${obj}`;
        return [{ key, icon: icon ?? "TableOutlined", label: node.label }];
      }
      const obj = `/${normalizeRoute(node.path ?? "")}`;
      if (!canRead(obj)) {
        permissionFilteredAny = true;
        return [];
      }
      if (!isSurfaceAllowed(surface, obj)) return [];
      const external = /^https?:\/\//i.test(node.path ?? "");
      const key = external ? node.path! : `/${normalizeRoute(node.path ?? "")}`;
      return [{ key, icon: icon ?? "ApiOutlined", label: node.label }];
    });

  /*
   * PC 侧：surface=mobile 的节点整棵剪掉（与移动端底部 Tab 互不混排，见 collectMobileTabs）。
   * 菜单的 permission.obj 是 iam 权限码（modu.page.<id>.read）：过滤走 canCode（iamStore.can），
   * 不再走 rbacStore（默认关闭 → fail-open，menus.json 的权限字段形同虚设——approval G10）。
   * auth:none 档 iamStore.can 本身全放行，档位语义不受影响。
   */
  const custom = renderNodes(
    pruneForSider(filterMenuTree(menuTree, (obj) => canCode(obj))),
  );
  // 菜单被权限全部过滤掉时给可读提示而不是静默消失（便于排查角色授权）
  if (custom.length === 0 && permissionFilteredAny) {
    custom.push({ key: "__menu-empty-hint", icon: "LockOutlined", label: "当前角色无可访问页面", disabled: true });
  }

  /**
   * 页面编排（PageSpec v2）：按 spec.group 自动分组。
   *
   * **项目模式下禁用**（2026-10-29 按要求）：项目菜单由 `.modu/menus.json` 全权决定。
   * 自动列 spec 会与 menus.json 里的条目**重复**——实测侧栏出现「订单管理」（菜单）
   * 与「业务页面 → 订单管理」（spec 自动分组）两项同名。页面没挂菜单就是没入口，
   * 要显示就在 studio 的菜单管理里加一条（这才是「按菜单配置显现」）。
   */
  const specGroups = new Map<string, Array<{ id: string; title: string }>>();
  for (const spec of projectMode ? [] : specs) {
    if (spec.app && spec.app !== app.id) continue;
    if (!isSurfaceAllowed(surface, `/pages/${spec.id}`)) continue;
    const group = spec.group?.trim() || "页面编排";
    const list = specGroups.get(group) ?? [];
    list.push({ id: spec.id, title: spec.title });
    specGroups.set(group, list);
  }
  const specNodes: MenuItems = [...specGroups.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "zh-Hans-CN"))
    .map(([group, items]) => ({
      key: `specgroup:${group}`,
      type: "group" as const,
      label: group,
      children: items.map((item) => ({
        key: `/pages/${item.id}`,
        icon: "AppstoreOutlined",
        label: item.title,
      })),
    }));

  /**
   * 自动分组：未被任何菜单节点引用的已生成资源。
   *
   * **项目模式下禁用**：项目菜单只应来自 `menus.json`，否则 introspect 到的整库表名
   * 会全部涌进侧栏（实测泄露 app_* / ia_csc.* 上百个表），违反铁律 6。
   */
  const linked = new Set(
    menuTree
      .filter((node) => node.kind === "resource" && node.resourceId)
      .map((node) => node.resourceId!),
  );
  const autoConfigs = projectMode
    ? []
    : configs.filter(
        (config) =>
          config.enabled &&
          !linked.has(config.id) &&
          isResourceInScope(app, config.id) &&
          canRead(config.id) &&
          // **不把 mock 示例数据源的表塞进业务侧栏**（2026-10-29 按要求移除）。
          // 它是离线样例数据（demo.orders / demo.customers / demo.tickets），
          // 属于开发演示物，不是客户的业务菜单。数据源本身保留，
          // `#/demo:demo.orders` 这类直链与 spec 页引用都仍然可用。
          !isMockResource(config.id) &&
          isSurfaceAllowed(surface, resourceKeyOf(config)),
      );
  const groups = new Map<string, ResourceConfig[]>();
  for (const config of autoConfigs) {
    const group = config.group?.trim() || "未分组";
    const list = groups.get(group) ?? [];
    list.push(config);
    groups.set(group, list);
  }
  const autoGroups: MenuItems = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "zh-Hans-CN"))
    .map(([group, list]) => ({
      key: `group:auto:${group}`,
      type: "group" as const,
      label: group,
      children: list.map((config) => ({
        key: resourceKeyOf(config),
        icon: config.icon ?? "TableOutlined",
        label: config.label,
      })),
    }));

  return [...builtin, ...custom, ...specNodes, ...autoGroups];
}

/** 分组 key 收集（用于默认展开） */
export function collectGroupKeys(items: MenuItems): string[] {
  const keys: string[] = [];
  const walk = (list: MenuItems): void => {
    for (const item of list) {
      if (!item || !("key" in item) || item.key === undefined) continue;
      // 只有 SubMenu / MenuItemGroup 才有 children；divider 没有
      const children = "children" in item ? item.children : undefined;
      if (Array.isArray(children)) {
        // 所有有子项的节点都要展开：`group:` 前缀的自动分组 **以及**
        // 「系统管理」骨架组（key = system-skeleton）。只认 `group:` 会让骨架组默认折叠，
        // 用户看不出系统管理下面有四个页面。
        keys.push(String(item.key));
        walk(children as MenuItems);
      }
    }
  };
  walk(items);
  return keys;
}

/** 菜单 key 是否可点击（分组与骨架组只是容器） */
export function isNavigable(key: string): boolean {
  return !key.startsWith("group:") && key !== "system" && key !== "system-skeleton";
}

export { isFeatureEnabled };
export type { SystemSection, MenuItem };
