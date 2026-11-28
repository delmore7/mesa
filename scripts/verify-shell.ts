/**
 * 外壳契约（ant-design-pro 形态）：零浏览器断言。
 *
 *   node --no-warnings scripts/verify-shell.ts
 *
 * 为什么要有这层：外壳是「所有页面共用」的，改坏了每个页面都受影响，
 * 但它本身没有业务逻辑可测 —— 因此这里断言的是**结构不变量**：
 * 菜单组装规则、面包屑取名规则、以及「哪些入口不该出现」。
 *
 * 覆盖：
 *  A. 侧栏：workbench 只留总览；mock 示例资源不进侧栏
 *  B. 面包屑：应用名 + 层级 + 动作段折叠
 *  C. 端隔离：studio 文案不进 workbench 分支（静态拆分）
 *  D. 权限档位：none 档侧栏可见性（系统管理绝不匿名可达）
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { buildMenuItems, collectGroupKeys, isMockResource, isNavigable } from "../packages/core/src/app/shell/menu.ts";
import { isSystemFeatureEnabled } from "../packages/core/src/system/types.ts";
import * as datasourceStoreModule from "../packages/core/src/datasources/store.ts";
import { buildBreadcrumb } from "../packages/core/src/app/shell/breadcrumb.ts";
import { embedBridgePolicy, isTrustedHost, resetEmbedBridgeWarning } from "../packages/core/src/micro/embedBridge.ts";
import { resolveBrand } from "../packages/core/src/app/shell/brand.ts";
import { defaultSystemSpec } from "../packages/core/src/system/spec.ts";
import type { AppManifest } from "../packages/core/src/apps/types.ts";

/** 数据源 store 是同步模块单例；Node 下未水合，测试按需登记描述符 */
function await_datasource_store(): {
  dataSourceStore: typeof import("../packages/core/src/datasources/store.ts")["dataSourceStore"];
  DEFAULT_DATA_SOURCE_ID: string;
} {
  return datasourceStoreModule;
}

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name} -> ${error instanceof Error ? error.message : String(error)}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

const APP: AppManifest = {
  version: 1,
  id: "demo-shop",
  title: "演示商城",
  logo: "🧩",
  defaultRoute: "/",
  features: ["dashboard", "org", "pages", "system"],
  schemas: [],
  resources: { include: ["^.*$"] },
};

const SPEC = defaultSystemSpec();

/** 仓库根（本文件在 <root>/scripts/ 下） */
const root = path.resolve(import.meta.dirname, "..");

/** 基础输入：没有业务菜单、没有低码资源、权限全开 */
function baseInput(overrides: Partial<Parameters<typeof buildMenuItems>[0]> = {}) {
  return {
    app: APP,
    surface: "workbench" as const,
    projectMode: false,
    configs: [],
    menuTree: [],
    specs: [],
    can: () => true,
    isSuperAdmin: true,
    canCode: () => true,
    system: { enabled: true, spec: SPEC, pages: SPEC.pages, overrides: [] },
    ...overrides,
  };
}

// ---------------------------------------------------------------- A. 侧栏

section("A. 侧栏组装");

check("workbench 只留「总览」，不再有组织架构 / 页面编排", () => {
  const items = buildMenuItems(baseInput());
  const labels = items.map((item) => ("label" in item ? String(item.label) : ""));
  assert.ok(labels.includes("总览"), `实际：${labels.join(",")}`);
  assert.ok(!labels.includes("组织架构"), "组织架构是示例业务页，不该常驻业务台侧栏");
  assert.ok(!labels.includes("页面编排"), "页面编排是 studio 的措辞");
});

check("「系统管理」骨架组出现在 workbench，分区与默认 spec 的页面声明一致", () => {
  const items = buildMenuItems(baseInput());
  const group = items.find((item) => "key" in item && item.key === "system-skeleton");
  assert.ok(group, "缺少系统管理组");
  const children = (group as { children?: Array<{ label: string }> }).children ?? [];
  /*
   * 这里**不写死数字**：分区数由 `defaultSystemSpec().pages` 决定，A4 加了「配置审计」
   * 就从 4 变成 5。写死 4 的后果是「加了一页」与「漏了一页」长得一模一样地红，
   * 后来者只会去改数字，而不是问「这页该不该在侧栏里」。
   */
  const expected = [...SPEC.pages].sort((a, b) => a.sort - b.sort).map((page) => page.title);
  assert.equal(children.length, expected.length, `实际 ${children.length} 个子项`);
  assert.deepEqual(children.map((child) => child.label), expected);
});

check("骨架组标题与页面标题来自 spec（项目可改名）", () => {
  const renamed = {
    ...SPEC,
    title: "运营后台",
    pages: SPEC.pages.map((page) =>
      page.id === "users" ? { ...page, title: "账号管理", sort: 1 } : page,
    ),
  };
  const items = buildMenuItems(
    baseInput({ system: { enabled: true, spec: renamed, pages: renamed.pages, overrides: [] } }),
  );
  const group = items.find((item) => "key" in item && item.key === "system-skeleton");
  assert.equal((group as { label: string }).label, "运营后台");
  const children = (group as { children?: Array<{ label: string }> }).children ?? [];
  assert.ok(
    children.some((child) => child.label === "账号管理"),
    `实际：${children.map((c) => c.label).join(",")}`,
  );
});

check("骨架菜单的运行时覆盖生效（隐藏 / 改名）", () => {
  const items = buildMenuItems(
    baseInput({
      system: {
        enabled: true,
        spec: SPEC,
        pages: SPEC.pages,
        overrides: [
          { code: "users", parentId: "x", title: "账号（改）", visible: true },
          { code: "roles", parentId: "x", title: "角色", visible: false },
        ],
      },
    }),
  );
  const group = items.find((item) => "key" in item && item.key === "system-skeleton");
  const children = (group as { children?: Array<{ label: string }> }).children ?? [];
  assert.ok(children.some((child) => child.label === "账号（改）"), "改名未生效");
  assert.ok(!children.some((child) => child.label === "角色管理"), "隐藏未生效");
});

check("feature 关闭时不出现骨架组", () => {
  const items = buildMenuItems(baseInput({ app: { ...APP, features: ["dashboard"] } }));
  assert.ok(!items.some((item) => "key" in item && item.key === "system-skeleton"));
});

check("无权限时骨架子项被过滤（只剩有权限的）", () => {
  const items = buildMenuItems(
    baseInput({
      isSuperAdmin: false,
      canCode: (code) => code === "modu.system.user.read",
    }),
  );
  const group = items.find((item) => "key" in item && item.key === "system-skeleton");
  const children = (group as { children?: Array<{ label: string }> }).children ?? [];
  assert.equal(children.length, 1, `实际 ${children.length} 项`);
  assert.equal(children[0]!.label, "用户管理");
});

check("studio 侧栏收敛为管理台（数据源 + 系统组），不再有编排/工作区入口", () => {
  // studio 的入口受 app.features 约束（与运行时一致）：测试里要显式开放这些 feature，
  // 否则它们会被 featureOn() 过滤掉，断言就变成「测默认值」而不是「测结构」。
  // headless 收敛（headless-studio.md）：工作区 / AI / DSL 测试 / 手册 / 菜单 / server 运维已下线。
  // headless 收敛（headless-studio.md 第三刀）：管理四页（数据源/IAM/权限/外观）也已下线，
  // 侧栏只剩编排入口；管理能力走 `modu admin iam` 与 MCP（datasource_upsert / menu_replace）。
  const studioApp: AppManifest = {
    ...APP,
    features: ["pages"],
  };
  const items = buildMenuItems(baseInput({ surface: "studio", app: studioApp }));
  const labels = items.map((item) => ("label" in item ? String(item.label) : ""));
  assert.ok(labels.includes("页面编排"), `实际：${labels.join(",")}`);
  for (const gone of ["数据源", "工作区", "AI", "DSL 测试", "server 运维", "系统"]) {
    assert.ok(!labels.includes(gone), `已下线的入口又出现了：${gone}`);
  }
});

// ---------------------------------------------------------------- A1. 应用切换器只在 studio

section("A1. 应用切换器按端拆分");

/**
 * 断言方式：直接读**源码**而不是渲染 —— 这里要守的是「workbench 的顶栏不许出现切换器」
 * 这条结构性约束。用源码断言能在零浏览器下跑，而且失败信息精确到文件。
 * （渲染层由 verify:surfaces 的产物特征串 + verify:system:browser 兜底。）
 */
const headerSource = readFileSync(
  path.join(root, "packages/core/src/app/shell/ShellHeader.tsx"),
  "utf8",
);

check("顶栏的应用切换器是 `BUILD_SURFACE === \"studio\" && canSwitchApp()` 守卫", () => {
  assert.match(
    headerSource,
    /BUILD_SURFACE === "studio" && canSwitchApp\(\)/,
    "切换器必须按端静态拆分：workbench 是单项目部署，业务用户没有「切换系统」的场景",
  );
});

check("workbench 业务台：一个部署 = 一个项目，不提供切应用入口", () => {
  // canSwitchApp() 在多应用内置清单下恒为 true，所以**不能**只靠它做端隔离 ——
  // 必须有 BUILD_SURFACE 静态分支，否则 workbench 顶栏会冒出切换下拉（本次实测）。
  //
  // 只统计**代码里的调用**（行首去注释后再匹配）：注释里提到 canSwitchApp() 不该算。
  // 先把块注释与行注释整体剥掉，避免把注释里提到的 `canSwitchApp()` 当成调用
  const codeOnly = headerSource
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const calls = codeOnly
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("canSwitchApp()"));
  assert.ok(calls.length > 0, "切换器守卫不见了？");
  for (const line of calls) {
    assert.ok(
      line.includes('BUILD_SURFACE === "studio" && canSwitchApp()'),
      `这一行没有端守卫，workbench 会冒出切应用下拉：${line}`,
    );
  }
});

// ---------------------------------------------------------------- A1b. 基础工程不播种示例数据

section("A1b. 基础工程（新项目）不播种 mock 示例资源");

/**
 * 为什么这条要守：`demo.orders/customers/tickets` 是离线样例数据，不是客户的业务表。
 * 它们曾被「首次接入自动播种」写成资源页，导致新工程一打开就多出 demo 分组 + 三个菜单
 * （2026-10-29 按要求移除）。播种是**一次性且不可回滚**的动作，回归代价很高。
 *
 * 断言手段：读 App.tsx 源码，确认播种前有排除 mock 的过滤，且**不经过跨模块函数调用**
 * —— 实测在 dev 下 `import` 的函数会拿到另一个模块实例（逐表判定 true、filter 仍返回 3 条），
 * 所以这里要求判定条件是内联的，只依赖 table 自身字段。
 */
const appSource = readFileSync(path.join(root, "packages/core/src/app/App.tsx"), "utf8");

check("播种前过滤掉 mock 示例表", () => {
  assert.match(
    appSource,
    /ensureScopeDefaults\(\s*seedableTables/,
    "ensureScopeDefaults 必须接收过滤后的表清单，不能直接传 allTables()",
  );
  assert.ok(
    !/ensureScopeDefaults\(\s*tables\b/.test(appSource),
    "不得把未过滤的 tables 直接交给 ensureScopeDefaults",
  );
});

check("排除条件是内联判定（不依赖跨模块函数调用）", () => {
  assert.match(
    appSource,
    /table\.schema === "demo" \|\| table\.dataSource === MOCK_DATA_SOURCE_ID/,
    "排除条件必须就地可读，且同时认 schema 与 dataSource 两种标记",
  );
});

// ---------------------------------------------------------------- A1c. 品牌位

section("A1c. 侧栏品牌位是产品名，不是项目名");

/**
 * 为什么分开：`app.title` 是项目名（「组织管理平台」「演示商城」），
 * 侧栏那行是**产品名**（ant-design-pro 的 "Ant Design Pro" 位置）。
 * 侧栏只 223px，塞项目全名会被省略号截断；且业务用户不需要在侧栏反复确认项目名
 * —— 那是浏览器标签页与面包屑首级的职责。
 */
const siderSource = readFileSync(
  path.join(root, "packages/core/src/app/shell/ShellSider.tsx"),
  "utf8",
);

check("项目模式：spec 不自动进侧栏（避免与 menus.json 重复）", () => {
  const menuSource = readFileSync(path.join(root, "packages/core/src/app/shell/menu.ts"), "utf8");
  // 实测问题：侧栏同时出现「订单管理」（菜单）与「业务页面 → 订单管理」（spec 自动分组）。
  // 项目菜单由 menus.json 全权决定；页面没挂菜单就是没入口。
  assert.match(
    menuSource,
    /for \(const spec of projectMode \? \[\] : specs\)/,
    "spec 自动分组必须受 projectMode 约束",
  );
});

check("侧栏品牌：项目模式显示项目名，否则显示产品名（经 currentBrand 统一取值）", () => {
  // 2026-10-29 语义调整（用户要求「显示 my-shop 应用名称到 ShellSider」）：
  //  - 项目模式（配置来自 .modu/）：侧栏显示 app.title —— 一个项目就是一套业务系统
  //  - 非项目模式（studio 配置台）：显示产品名，不能被某个项目的名字盖掉
  // 两条都经 currentBrand 统一解析，并带 title 提示防长名截断。
  assert.match(siderSource, /currentBrand\(/, "侧栏品牌应经 currentBrand 解析");
  assert.match(
    siderSource,
    /projectMode \? app\.title : undefined/,
    "项目模式应传 app.title，非项目模式应为 undefined",
  );
  assert.match(siderSource, /title=\{brandName\}/, "品牌文本应带 title（长名截断时 hover 可见全名）");
});

check("品牌名可被覆盖：运行时注入优先，其次构建期，最后缺省 Modu", () => {
  assert.equal(resolveBrand({}), "Modu");
  assert.equal(resolveBrand({ build: "Acme Suite" }), "Acme Suite");
  assert.equal(resolveBrand({ runtime: "客户品牌", build: "Acme Suite" }), "客户品牌");
  assert.equal(resolveBrand({ runtime: "   " }), "Modu", "空白视为未设置");
});

// ---------------------------------------------------------------- mock 排除

section("A2. 示例 mock 资源不进业务侧栏");

check("isMockResource：带前缀形态（需先登记一个 mock 数据源）", () => {
  // Node 里 dataSourceStore 是空进程态（没有窗口、没有水合），
  // 因此显式登记一条 mock 描述符 —— 这同时验证了「按 kind 判、不按 id 前缀猜」。
  const { dataSourceStore, DEFAULT_DATA_SOURCE_ID } = await_datasource_store();
  if (!dataSourceStore.get("demo")) {
    dataSourceStore.upsert({
      id: "demo",
      kind: "mock",
      label: "示例 Mock",
      baseUrl: "",
      schemas: [],
      readOnly: true,
      enabled: true,
      useAppProxy: false,
    });
  }
  // 默认源 = 项目自有库（铁律 2 v2.5：kind=pglite，modu 自有存储、浏览器内执行不出网）；
  // demo 示例源仍是 mock（「示例资源不进业务侧栏」的判定不受影响）
  assert.equal(dataSourceStore.get(DEFAULT_DATA_SOURCE_ID)?.kind, "pglite");
  assert.equal(isMockResource("demo:demo.orders"), true);
});

check("isMockResource：pg 资源为 false（外部 PostgREST 非内建）", () => {
  assert.equal(isMockResource("pg:public.app_user"), false);
});

check("isMockResource：未知表不误判为 mock", () => {
  assert.equal(isMockResource("public.not_in_catalog"), false);
});

check("分组 key 收集包含骨架组（否则子菜单默认折叠看不出有内容）", () => {
  const items = buildMenuItems(baseInput());
  const keys = collectGroupKeys(items);
  assert.ok(keys.includes("system-skeleton"), `实际：${keys.join(",")}`);
});

check("分组 key 不可导航（点了不跳转）", () => {
  assert.equal(isNavigable("system-skeleton"), false);
  assert.equal(isNavigable("group:auto:demo"), false);
  assert.equal(isNavigable("system"), false);
  assert.equal(isNavigable("/system/users"), true);
  assert.equal(isNavigable("/pages/home"), true);
});

// ---------------------------------------------------------------- B. 面包屑

section("B. 面包屑");

const crumbInput = {
  appTitle: "演示商城",
  configs: [{ id: "demo.orders", label: "订单" } as never],
  menus: [{ id: "m1", label: "报表", path: "/report", kind: "link" } as never],
  specs: [{ id: "home", title: "首页看板" } as never],
  systemSpec: SPEC,
  homeRoute: "/",
};

check("根路径只显示应用名（不重复）", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: [] });
  assert.equal(crumbs.length, 1);
  assert.equal(crumbs[0]!.title, "演示商城");
  assert.equal(crumbs[0]!.href, undefined, "当前位置不可点");
});

check("系统管理：应用 / 骨架名 / 分区名（取 spec 标题）", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["system", "dicts"] });
  assert.deepEqual(
    crumbs.map((entry) => entry.title),
    ["演示商城", "系统管理", "数据字典"],
  );
  assert.equal(crumbs[0]!.href, "#/");
  assert.equal(crumbs[1]!.href, "#/system");
  assert.equal(crumbs[2]!.href, undefined, "最后一级是当前位置");
});

check("页面产物：#/pages/<id> 不再显示多余的「页面」级", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["pages", "home"] });
  assert.deepEqual(crumbs.map((e) => e.title), ["演示商城", "首页看板"]);
});

check("页面面包屑按菜单层级：跳过与应用名重复的根分组", () => {
  const crumbs = buildBreadcrumb({
    ...crumbInput,
    appTitle: "化验合规台账（案例）",
    menus: [
      { id: "g", parentId: null, label: "化验合规台账", kind: "group", order: 1, enabled: true, createdAt: 0, updatedAt: 0 } as never,
      { id: "p", parentId: "g", label: "合规总览", kind: "link", path: "/pages/overview", order: 2, enabled: true, createdAt: 0, updatedAt: 0 } as never,
    ],
    specs: [{ id: "overview", title: "合规总览" } as never],
    segments: ["pages", "overview"],
  });
  assert.deepEqual(crumbs.map((e) => e.title), ["化验合规台账（案例）", "合规总览"]);
});

check("页面面包屑保留不重复的上级分组", () => {
  const crumbs = buildBreadcrumb({
    ...crumbInput,
    appTitle: "化验合规台账（案例）",
    menus: [
      { id: "g", parentId: null, label: "基础配置", kind: "group", order: 1, enabled: true, createdAt: 0, updatedAt: 0 } as never,
      { id: "p", parentId: "g", label: "编号规则", kind: "link", path: "/pages/seq-rule-list", order: 2, enabled: true, createdAt: 0, updatedAt: 0 } as never,
    ],
    specs: [{ id: "seq-rule-list", title: "编号规则" } as never],
    segments: ["pages", "seq-rule-list"],
  });
  assert.deepEqual(crumbs.map((e) => e.title), ["化验合规台账（案例）", "基础配置", "编号规则"]);
});

check("资源页：取资源配置的 label，不是裸 id", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["demo.orders"] });
  assert.deepEqual(crumbs.map((e) => e.title), ["演示商城", "订单"]);
});

check("资源详情：动作段折叠为「详情」+ id", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["demo.orders", "show", "42"] });
  assert.deepEqual(crumbs.map((e) => e.title), ["演示商城", "订单", "详情", "42"]);
});

check("资源新建：动作段折叠为「新建」", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["demo.orders", "create"] });
  assert.deepEqual(crumbs.map((e) => e.title), ["演示商城", "订单", "新建"]);
});

check("业务菜单路径取菜单 label", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["report"] });
  assert.deepEqual(crumbs.map((e) => e.title), ["演示商城", "报表"]);
});

check("未知段原样显示（不留空面包屑）", () => {
  const crumbs = buildBreadcrumb({ ...crumbInput, segments: ["whatever"] });
  assert.equal(crumbs[1]!.title, "whatever");
});

check("面包屑永远以应用名开头", () => {
  for (const segments of [[], ["system"], ["pages", "home"], ["demo.orders", "edit", "1"]]) {
    const crumbs = buildBreadcrumb({ ...crumbInput, segments });
    assert.equal(crumbs[0]!.title, "演示商城", `segments=${segments.join("/")}`);
  }
});

// ---------------------------------------------------------------- D. 权限档位（auth-tiers.md）

section("D. 权限档位：none 档侧栏可见性");

/**
 * AGENTS.md §七断言 13 的 shell 层形态：`auth: "none"`（validateManifest 强制 features 无 system）
 * + iamStore 对匿名全放行（verify:iam G 节锁定）⇒ 匿名看到业务菜单、看不到系统管理组。
 * 外壳本身不消费 auth 字段 —— 系统组只由 feature 决定，页面级权限码由 canCode 决定。
 */
const NONE_TIER_APP: AppManifest = {
  ...APP,
  features: ["dashboard", "pages", "datasources"],
  auth: "none",
};

check("none 档：匿名（canCode 恒真）可见「总览」，无系统管理组（feature 缺席）", () => {
  const items = buildMenuItems(
    baseInput({ app: NONE_TIER_APP, projectMode: true, canCode: () => true, isSuperAdmin: false }),
  );
  const labels = items.map((item) => ("label" in item ? String(item.label) : ""));
  assert.ok(labels.includes("总览"), `实际：${labels.join(",")}`);
  assert.ok(!labels.some((label) => label.includes("系统管理")), "系统管理绝不允许匿名可达");
});

check("org 档对照：features 含 system 时系统管理组出现（页面级 code 由 canCode 放行）", () => {
  const items = buildMenuItems(
    baseInput({ app: { ...APP, auth: "org" }, projectMode: true, canCode: () => true, isSuperAdmin: false }),
  );
  const labels = JSON.stringify(items);
  assert.ok(labels.includes("系统管理"), `实际：${labels.slice(0, 200)}`);
});

check("none 档：档位随 manifest 声明走（同一份菜单代码，不靠构建开关）", () => {
  // 同一组 fixtures，唯一差别是 manifest 的 auth/features —— 产物不变、行为变
  assert.equal(NONE_TIER_APP.auth, "none");
  assert.ok(!isSystemFeatureEnabled(NONE_TIER_APP.features));
  assert.ok(isSystemFeatureEnabled(APP.features));
});

// ---------------------------------------------------------------- E. 外观 token 化

section("E. 外观：token 化（theming.md P0 断言 1）");

/**
 * 外壳/登录页/全局样式里不允许再有十六进制色值字面量。
 * 色值的唯一事实源是 packages/core/src/theme/（tokens.ts 常量 + CSS 变量）。
 * 白名单：theme/ 目录自身；antd 的**语义色名**（color="geekblue"）不算色值字面量。
 */
const HEX_LITERAL = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/;
const SCANNED_SHELL_FILES = [
  "app/AppLayout.tsx",
  "app/App.tsx",
  "app/shell/ShellSider.tsx",
  "app/shell/ShellHeader.tsx",
  "pages/iam/Login.tsx",
  "styles.css",
  "spec/renderer.tsx",
];

check("外壳源码零硬编码色值（全走 --modu-* / theme token）", () => {
  const dirty: string[] = [];
  for (const file of SCANNED_SHELL_FILES) {
    const full = path.join(root, "packages/core/src", file);
    const text = readFileSync(full, "utf8");
    const hits = text.match(HEX_LITERAL);
    if (hits) dirty.push(`${file} → ${hits.slice(0, 3).join(", ")}`);
  }
  assert.deepEqual(dirty, [], `仍有硬编码色值：${dirty.join("；")}`);
});

check("外观/管理入口在两端都不出现（headless：管理走 CLI/MCP）", () => {
  const studio = JSON.stringify(buildMenuItems(baseInput({ surface: "studio", canCode: () => true, isSuperAdmin: true })));
  assert.ok(!studio.includes("/appearance"), "studio 侧栏不应再有外观入口（页面已下线）");
  assert.ok(!studio.includes("外观设置"));
  const workbench = JSON.stringify(buildMenuItems(baseInput({})));
  assert.ok(!workbench.includes("外观设置"), "workbench 侧栏不得出现配置类入口");
});

// 面包屑标题表按端静态拆分（studio 表在构建期才生效），Node 侧只断言 studio 表里有这一条
check("面包屑标题表不含已下线的管理页", () => {
  const source = readFileSync(path.join(root, "packages/core/src/app/shell/breadcrumb.ts"), "utf8");
  assert.ok(!source.includes("外观设置"), "外观页已删除，标题表不应再保留");
});

// ---------------------------------------------------------------- F. 嵌入跨窗口通信（铁律 8 / v2.11 ⑥）

section("F. 嵌入桥：未显式配置宿主即禁用（不收不发，targetOrigin 绝不回 `*`）");

/**
 * 这条断言守的是「默认配置即不安全」的老洞：此前 VITE_EMBED_PARENT_ORIGIN 为空时
 * 放行任意来源、且 targetOrigin 回退 `*`——而 `oct-modu:env` 能把任意键值合并进
 * `window.__MODU_ENV__`（凭据解析每请求读它）。现在必须显式声明单个裸 origin 桥才存在。
 */
check("未配置 → 桥禁用（enabled false，且不接受任何来源）", () => {
  delete process.env.VITE_EMBED_PARENT_ORIGIN;
  resetEmbedBridgeWarning();
  const policy = embedBridgePolicy();
  assert.equal(policy.enabled, false, "未配置时桥必须禁用");
  assert.equal(policy.disabledReason, "unset");
  assert.equal(isTrustedHost("https://evil.example"), false, "未配置时任何来源都不算可信宿主");
});

check("非法形态一律禁用（多值/含路径/通配/非 http(s)）", () => {
  resetEmbedBridgeWarning();
  for (const raw of [
    "https://a.example,https://b.example", // 逗号多值
    "https://a.example/app", // 带路径
    "*", // 通配
    "https://", // 无主机
    "ftp://a.example", // 非 http(s)
    "a.example", // 缺协议
    "https://a.example:443", // 默认端口（归一化后与字面值不等 → 视为非法形态）
  ]) {
    process.env.VITE_EMBED_PARENT_ORIGIN = raw;
    const policy = embedBridgePolicy();
    assert.equal(policy.enabled, false, `非法形态应禁用桥：${raw}`);
    assert.equal(policy.disabledReason, "invalid", `非法形态原因应为 invalid：${raw}`);
  }
});

check("合法单值 → 生效且 targetOrigin 就是该值（isTrustedHost 只认它）", () => {
  resetEmbedBridgeWarning();
  process.env.VITE_EMBED_PARENT_ORIGIN = "https://host.example";
  const policy = embedBridgePolicy();
  assert.equal(policy.enabled, true);
  assert.equal(policy.targetOrigin, "https://host.example");
  assert.notEqual(policy.targetOrigin, "*", "targetOrigin 绝不能是通配");
  assert.equal(isTrustedHost("https://host.example"), true);
  assert.equal(isTrustedHost("https://other.example"), false);
  assert.equal(isTrustedHost("null"), false);
  delete process.env.VITE_EMBED_PARENT_ORIGIN;
});

check("禁用时不注册 message 监听（攻击面在注册前就关掉，而非回调里 return）", () => {
  const source = readFileSync(path.join(root, "packages/core/src/micro/embed.ts"), "utf8");
  const install = source.slice(source.indexOf("export function installPostMessageBridge"));
  const guardAt = install.indexOf("embedBridgePolicy().enabled");
  const listenAt = install.indexOf('addEventListener("message"');
  assert.ok(guardAt >= 0, "installPostMessageBridge 里必须显式判桥策略");
  assert.ok(listenAt >= 0, "仍要有 message 监听（配置后的正常路径）");
  assert.ok(guardAt < listenAt, "桥策略判断必须在 addEventListener(\"message\") 之前");
  assert.ok(install.slice(guardAt, listenAt).includes("return"), "策略不通过时必须在注册前 return");
});

check("源码里不存在 targetOrigin 回退 `*`（postMessage 第二参只取策略值）", () => {
  const source = readFileSync(path.join(root, "packages/core/src/micro/embed.ts"), "utf8");
  const posts = source.match(/postMessage\([^)]*\)/g) ?? [];
  assert.ok(posts.length > 0, "至少要有一处上报调用可断言");
  for (const call of posts) {
    assert.ok(!/,\s*"\*"/.test(call), `postMessage 不得写死通配：${call}`);
  }
  assert.ok(!/return\s+"\*"/.test(source), "postTarget 不得有回退 `*` 的分支");
});

/*
 * 八类消息逐个核点位（`docs/requirements/embedding.md` 的消息表 ↔ 源码）。
 * 这条断言存在的原因是实测发现过「文档列了八类、代码只发七类」：`oct-modu:error`
 * 只在注释与文档里出现，全仓零发射点——iframe 里白屏时宿主什么也收不到。
 * 只断言**调用点位**（`type: "…"` / `case "…"`），不认常量声明，否则声明本身会让断言假绿。
 */
check("嵌入协议八类消息在源码里都有发射/接收点位（文档表不再是空头承诺）", () => {
  const source = readFileSync(path.join(root, "packages/core/src/micro/embed.ts"), "utf8");
  const childToHost = ["oct-modu:ready", "oct-modu:route-change", "oct-modu:height", "oct-modu:error"];
  const hostToChild = ["oct-modu:navigate", "oct-modu:readonly", "oct-modu:theme", "oct-modu:env"];
  const missingSend = childToHost.filter((type) => !source.includes(`type: "${type}"`));
  const missingRecv = hostToChild.filter((type) => !source.includes(`case "${type}"`));
  assert.deepEqual(missingSend, [], `子→父缺发射点：${missingSend.join("、")}`);
  assert.deepEqual(missingRecv, [], `父→子缺接收点：${missingRecv.join("、")}`);
});

check("异常上报（oct-modu:error）也在桥策略判定之后（未配置宿主即不收不发）", () => {
  const source = readFileSync(path.join(root, "packages/core/src/micro/embed.ts"), "utf8");
  const install = source.slice(source.indexOf("export function installPostMessageBridge"));
  const guardAt = install.indexOf("embedBridgePolicy().enabled");
  const errorAt = install.indexOf("installErrorReporter()");
  assert.ok(guardAt >= 0 && errorAt >= 0, "桥策略判断与异常上报安装都要在");
  assert.ok(guardAt < errorAt, "异常上报必须在桥策略判断之后安装");
  assert.ok(install.slice(guardAt, errorAt).includes("return"), "策略不通过时必须在安装前 return");
});

// ---------------------------------------------------------------- 汇总

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 外壳契约：${passed} 项全部通过`);
} else {
  console.log(`✗ 外壳契约：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
