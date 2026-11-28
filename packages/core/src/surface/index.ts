/**
 * 端归属（surface）：studio / workbench 的**单一事实源**。
 *
 * 依据 docs/archive/requirements/three-surfaces.md §5.3 的页面归属对照表：
 *  - studio    配置台：数据源、元数据、页面编排、规则、菜单、权限、用户/角色/组织
 *  - workbench 业务台：业务页面、工作台、个人中心、外链
 *  - both      两端都要（如 SpecPages：studio 编排、workbench 渲染）
 *
 * 为什么放在 core（src/surface）：它是**契约**，两端消费、server 拥有；
 * 路由与菜单都从这里读，避免"菜单说 studio、路由说 workbench"这类不一致。
 *
 * 铁律（AGENTS.md 2.3 硬规则 1）：**能被权限表达的，不要用端划分表达**。
 * 这里只表达"这个页面属于哪个端"，不表达"谁能用"。
 */
export type Surface = "studio" | "workbench" | "both";

/** 当前构建的端（构建期固定；两端共享一份源码，产物各自裁剪） */
export type BuildSurface = "studio" | "workbench";

/**
 * 路由前缀 → 端归属。
 *
 * 与 AppRoutes 的 ROUTE_FEATURE 同口径（都按第一段路径判断），
 * 但这里只管"属于哪端"，不管"应用是否启用该 feature"。
 */
export const ROUTE_SURFACE: Record<string, Surface> = {
  // ---- 配置台（studio）：**这些页面已经不存在了**（2026-11-01 删除 studio），
  // 映射保留的唯一用途是让直达 URL（`#/iam`、`#/explorer` …）落到 NotInThisSurface 的
  // 「这个页面已随配置台删除」提示，而不是一句「无法识别的路由」。
  // 保留它们不改变任何可达性：workbench 路由表本来就没有这些分支。
  builder: "studio",      // 低码工作台（已删）
  menu: "studio",         // 菜单管理（已删；菜单现在在 .modu/menus.json）
  permissions: "studio",  // casbin 权限策略（已删）
  iam: "studio",          // 用户/角色/组织（已删；授权走 `modu admin iam`）
  datasources: "studio",  // 数据源配置（已删；在 .modu/datasources.json）
  explorer: "studio",     // 结构浏览器（已删）
  playground: "studio",   // 查询 Playground（已删）
  ai: "studio",           // AI 对话生成页面（已删；改走 `npm run modu:prompt` + MCP 提案）
  appearance: "studio",   // 外观设置（已删；主题在 .modu/theme.json）

  // ---- 业务台（workbench）
  // 根路径（总览）、org、资源页（schema.table）、自定义路由、pages/{id} 渲染
  // system：**项目自带**的系统管理骨架（用户/角色/菜单/字典），数据存项目自有库（PGlite）。
  // 与 studio 的平台 IAM（`iam`）是两件事，见 AGENTS.md 2.3 硬规则 2 的 v2.4 细化。
  system: "workbench",
  login: "workbench",     // server JWT 登录页
  params: "workbench",    // 参数表维护（server-runtime.md §5）

  // ---- 两端都要
  pages: "both",          // studio 编排列表 / workbench 渲染产物
  account: "both",        // 「我的」（我的角色/我的组织/我的权限码）：双端共享只读页
                          // （docs/requirements/ui-borrowing.md §5-5；授权修改只在 studio）
  script: "both",         // 项目自定义页面（可编程边界「路由」）：双端可注册可渲染
                          // （project-model-and-programmability.md §3）
};

/**
 * 平铺给菜单与诊断用的完整清单（含需要"兜底判定"的路径）。
 * 资源页/自定义路由没有固定前缀，按"不属于任何 studio 前缀即业务页"处理。
 */
export function surfaceOf(pathname: string): Surface {
  const first = pathname.replace(/^\/+/, "").split("/")[0] ?? "";
  if (first === "") return "workbench"; // 根路径 = 业务总览
  // 资源路由（schema.table 或 ds:resource）→ 业务页
  if (first.includes(".") || first.includes(":")) return "workbench";
  return ROUTE_SURFACE[first] ?? "workbench";
}

/** 某端是否可访问该路径 */
export function isSurfaceAllowed(surface: BuildSurface, pathname: string): boolean {
  const target = surfaceOf(pathname);
  if (target === "both") return true;
  return target === surface;
}

/**
 * 构建期端常量。
 *
 * 必须是**字面量表达式**（Vite 在 build 时把它替换成 `"studio"` / `"workbench"`），
 * 这样 `if (BUILD_SURFACE === "studio")` 会被 Rollup 折叠成 `if (false)` 并消除死分支
 * —— 这是「workbench 产物不含 studio 页面代码」能成立的前提。
 */
export const BUILD_SURFACE: BuildSurface =
  // 守卫 `import.meta.env?.` 的原因：Node 侧契约测试（verify:shell / verify:system …）
  // 直接 import 本模块，而裸 `import.meta.env` 在 Node 下是 undefined（读属性即抛）。
  // 加可选链**不破坏 Vite 的静态替换**：构建期 `import.meta.env` 被替换成字面量对象，
  // `?.` 仍然保留为对字面量的读取，Rollup 照样能把死分支消除。
  import.meta.env?.VITE_SURFACE === "studio" ? "studio" : "workbench";

/** 版次（edition）：community=社区版（构建期物理裁掉企业码实现），enterprise=完整版（缺省） */
export type BuildEdition = "community" | "enterprise";

/**
 * 构建期版次常量。
 *
 * 与 BUILD_SURFACE 同一条字面量表达式纪律（vite define 注入 `import.meta.env.VITE_EDITION`，
 * 构建期 `import.meta.env` 整体替换成字面量对象）——这样
 * `if (BUILD_EDITION === "enterprise")` 会在社区版构建里折叠成死分支，
 * 守卫内的动态 `import()` 被 Rollup 丢弃、对应 chunk 不产出
 * （「社区产物物理不含企业码」的前半；server 侧走 enterpriseSurface seam 的构建期模块替换，
 * 见 docs/requirements/editions.md §4）。
 *
 * 缺省 enterprise：Node/测试态与未注入 env 的构建都保持历史行为（什么都不裁）。
 * 社区版必须显式 `MODU_EDITION=community` 构建，防手滑。
 */
export const BUILD_EDITION: BuildEdition =
  import.meta.env?.VITE_EDITION === "community" ? "community" : "enterprise";

/** 当前构建的端（与 BUILD_SURFACE 同值，保留函数形式便于未来支持运行期切换） */
export function currentSurface(): BuildSurface {
  return BUILD_SURFACE;
}

/** 人读标签（顶栏/诊断用） */
export const SURFACE_LABEL: Record<BuildSurface, string> = {
  studio: "配置台",
  workbench: "业务台",
};
