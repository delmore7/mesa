/**
 * 外壳 · 面包屑（纯函数，可单测）。
 *
 * 为什么需要它：顶栏清空后只剩面包屑，它是用户「我在哪」的唯一线索。
 * 旧版顶栏塞的是运维信息（schema 数 / 端 / 只读 / 地址），没有位置感。
 *
 * 规则：
 *  1. 第一级永远是**应用名**（多应用同源承载时，它回答「这是哪个系统」）。
 *  2. 中间层按路径段给人类可读标题（资源页 / 骨架页 / 编排页有各自的取名方式）。
 *  3. 最后一级是不可点（当前位置），祖先可点回上一级。
 */
import type { MenuItem } from "../../lowcode/menuStore.ts";
import type { ResourceConfig } from "../../lowcode/resourceStore.ts";
import { normalizeRoute } from "../../lowcode/resourceStore.ts";
import type { PageSpecV2 } from "../../spec/types.ts";
import { SYSTEM_SECTION_LABEL, type SystemSection } from "../../system/types.ts";
import type { SystemSpec } from "../../system/spec.ts";
import { BUILD_SURFACE } from "../../surface/index.ts";

export interface BreadcrumbEntry {
  title: string;
  /** 可点回的地址（`#/xxx`）；最后一级不填 */
  href?: string;
}

export interface CrumbInput {
  appTitle: string;
  segments: string[];
  configs: ResourceConfig[];
  menus: MenuItem[];
  specs: PageSpecV2[];
  systemSpec: SystemSpec;
  /** 顶栏首页地址（应用的 defaultRoute） */
  homeRoute: string;
}

/**
 * 路径段 → 标题的兜底表。**必须按端静态拆分**：
 *
 * 写成单个对象字面量（两端合并）时，Rollup 会把 studio 的标题串（「低码工作台」
 * 「可玩手册」「用户与组织」）原样打进 workbench 产物 —— `verify:surfaces` 立刻报
 * 「workbench 含 studio 页面代码」。这正是那条断言的用处：它逼着新增文案也走端拆分。
 *
 * 用 `BUILD_SURFACE === "studio" ? A : B` 的三元式而不是运行时 if：
 * Vite 在构建期把 `BUILD_SURFACE` 替换成字面量 "studio"/"workbench"，
 * 未选中的那个分支连同它的字符串一起被消除。
 */
// headless 收敛后只剩编排相关入口；管理页（iam/permissions/appearance/datasources…）已删除，
// 不再往这张表里加回已下线路由（verify:shell 有反向断言）。
const STUDIO_TITLES: Record<string, string> = {
  pages: "页面编排",
  builder: "低码工作台",
};

const WORKBENCH_TITLES: Record<string, string> = {
  pages: "页面",
  org: "组织架构",
};

const TITLES: Record<string, string> =
  BUILD_SURFACE === "studio" ? STUDIO_TITLES : WORKBENCH_TITLES;

/** 路径段 → 标题（不认识就原样显示，避免出现空白面包屑） */
function titleOfSegment(segment: string, input: CrumbInput, isFirst: boolean): string {
  const titles = TITLES;
  // 资源页：schema.table 或 ds:schema.table
  if (segment.includes(".") || segment.includes(":")) {
    const config = input.configs.find((item) => item.id === segment);
    return config?.label ?? segment;
  }
  const menu = input.menus.find(
    (item) => item.path && normalizeRoute(item.path) === normalizeRoute(segment),
  );
  if (menu) return menu.label;
  if (isFirst && titles[segment]) return titles[segment];
  return titles[segment] ?? segment;
}

/**
 * 按路由找菜单叶子，并上溯它的祖先分组（从根到父）。
 *
 * `menus` 是扁平数组（靠 parentId 连边），这里不读 store，保持纯函数可单测。
 * 面包屑的「页面」一级不应来自 URL 里的 `pages` 段，而应来自页面在**菜单里的层级**。
 */
function menuChainByPath(
  menus: MenuItem[],
  routePath: string,
): { leaf: MenuItem; ancestors: MenuItem[] } | undefined {
  const target = normalizeRoute(routePath);
  const leaf = menus.find(
    (item) => item.kind !== "group" && !!item.path && normalizeRoute(item.path) === target,
  );
  if (!leaf) return undefined;

  const byId = new Map(menus.map((item) => [item.id, item] as const));
  const ancestors: MenuItem[] = [];
  const seen = new Set<string>([leaf.id]);
  let parentId = leaf.parentId;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    ancestors.unshift(parent); // 根在前，直接父在后
    parentId = parent.parentId;
  }
  return { leaf, ancestors };
}

/** 祖先分组若与应用名重复（互为前缀），不再单列一级（如「化验合规台账」对「化验合规台账（案例）」） */
function redundantWithApp(label: string, appTitle: string): boolean {
  const a = label.trim();
  const b = appTitle.trim();
  return !!a && !!b && (b.startsWith(a) || a.startsWith(b));
}

/**
 * 生成面包屑。
 *
 * 资源详情/编辑的路径是 `/<resource>/show/<id>`，中间那层 `show` 不该出现在面包屑里，
 * 因此对已知动作段（create/show/edit/clone）折叠成「新建 / 详情 / 编辑」并接在资源页之后。
 */
export function buildBreadcrumb(input: CrumbInput): BreadcrumbEntry[] {
  const { segments, systemSpec } = input;
  const crumbs: BreadcrumbEntry[] = [
    { title: input.appTitle, href: `#${input.homeRoute}` },
  ];
  if (segments.length === 0) {
    // 首页自身：只有应用名，不重复
    crumbs[0] = { title: input.appTitle };
    return crumbs;
  }

  const [first, second, third] = segments;

  // 系统管理骨架：`/system` 或 `/system/<section>`；标题取 spec 声明（项目可改名）
  if (first === "system") {
    crumbs.push({ title: systemSpec.title, href: "#/system" });
    if (second) {
      const page = systemSpec.pages.find((item) => item.id === second);
      const label =
        page?.title ??
        (SYSTEM_SECTION_LABEL[second as SystemSection] ?? titleOfSegment(second, input, false));
      crumbs.push({ title: label });
    }
    return crumbs;
  }

  // 页面编排产物：`/pages/<id>`
  // 面包屑按**菜单层级**组织：URL 里的 `pages` 段是路由实现细节，不该出现在面包屑中。
  // 页面挂了菜单就沿 parentId 上溯分组（跳过与应用名重复的根分组），否则退回只显示页面标题。
  if (first === "pages" && second) {
    const spec = input.specs.find((item) => item.id === second);
    const chain = menuChainByPath(input.menus, `/pages/${second}`);
    if (chain) {
      for (const parent of chain.ancestors) {
        if (redundantWithApp(parent.label, input.appTitle)) continue;
        const href =
          parent.path && !/^https?:\/\//i.test(parent.path) ? `#${parent.path}` : undefined;
        crumbs.push({ title: parent.label, href });
      }
      crumbs.push({ title: chain.leaf.label || spec?.title || second });
      return crumbs;
    }
    // 未挂菜单：配置台保留「页面编排」锚点，业务台直接显示页面标题（不再带多余的「页面」）。
    if (BUILD_SURFACE === "studio") {
      crumbs.push({ title: STUDIO_TITLES.pages, href: "#/pages" });
    }
    crumbs.push({ title: spec?.title ?? second });
    return crumbs;
  }

  crumbs.push({
    title: titleOfSegment(first, input, true),
    href: second ? `#/${first}` : undefined,
  });

  if (!second) return crumbs;

  const actionLabel: Record<string, string> = {
    create: "新建",
    show: "详情",
    edit: "编辑",
    clone: "复制新建",
  };
  if (actionLabel[second]) {
    // `/<resource>/<action>` 或 `/<resource>/<action>/<id>`
    crumbs.push({ title: actionLabel[second] });
    if (third) crumbs.push({ title: third });
    return crumbs;
  }

  crumbs.push({ title: titleOfSegment(second, input, false) });
  if (third) crumbs.push({ title: third });
  return crumbs;
}
