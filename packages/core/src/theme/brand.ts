/**
 * 品牌名解析（theming.md §5）：核心能力，放在 core 的 theme 层。
 *
 * 为什么从 app/shell/brand.ts 下沉到这里：`pages/iam/Login.tsx` 也要品牌位，
 * 而 pages（features 层）**不得依赖 shell**（check:boundaries R3）。
 * shell 侧的 `app/shell/brand.ts` 保留同名导出做转发，既有调用方零改动。
 *
 * 取值优先级：
 *  1. theme 显式品牌名（`brand.name`，由 store 解析链给出）；
 *  2. 运行时注入 `__MODU_BRAND__`（宿主/实施方换品牌，不重新构建）；
 *  3. 构建期 `VITE_BRAND`；
 *  4. 项目名（仅品牌位；文档标题后缀不掺项目名）→ 缺省 `Modu`。
 */

/** 缺省产品名（不带版本号、不带公司名，留白给项目） */
export const DEFAULT_BRAND = "Modu";

/**
 * 解析当前品牌名（同步、无副作用，可在 Node 里断言）。
 *
 * 优先级：运行时注入（宿主可覆盖，无需重新构建）→ 构建期 env → 缺省值。
 */
export function resolveBrand(env?: {
  runtime?: string | undefined;
  build?: string | undefined;
}): string {
  const runtime = env?.runtime?.trim();
  if (runtime) return runtime;
  const build = env?.build?.trim();
  if (build) return build;
  return DEFAULT_BRAND;
}

function injectedBrand(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const env = (window as unknown as { __MODU_ENV__?: Record<string, string> }).__MODU_ENV__;
  return env?.__MODU_BRAND__;
}

function buildBrand(): string | undefined {
  return (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_BRAND;
}

/**
 * 品牌位显示名（侧栏/登录页）：theme 显式名 → 既有三级解析 → 项目名 → Modu。
 *
 * 项目模式传 projectTitle（一个项目=一套独立业务系统，显示它自己的名字）。
 */
export function currentBrand(projectTitle?: string, themeName?: string): string {
  const explicitTheme = themeName?.trim();
  if (explicitTheme) return explicitTheme;
  if (typeof window === "undefined") return DEFAULT_BRAND;
  const explicit = resolveBrand({ runtime: injectedBrand(), build: buildBrand() });
  // 显式品牌优先（宿主/实施方要贴自己的品牌时以此为准），其次项目名
  if (explicit !== DEFAULT_BRAND) return explicit;
  const title = projectTitle?.trim();
  return title || DEFAULT_BRAND;
}

/**
 * 产品品牌名（标题后缀 / OEM 场景）：运行时注入 → 构建期 → 缺省。
 *
 * 与 `currentBrand` 的差别：**不掺项目名** —— document.title 已经用应用名做前缀，
 * 后缀要的是「这套部署是什么产品」，不是「当前在哪个项目」。
 */
export function productBrand(): string {
  if (typeof window === "undefined") return DEFAULT_BRAND;
  return resolveBrand({ runtime: injectedBrand(), build: buildBrand() });
}
