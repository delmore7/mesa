/**
 * 权限档位解析（docs/requirements/auth-tiers.md §2/§3）。
 *
 * 单一事实源：`effectiveAuthTier()` 是**唯一**允许消费 `AppManifest.auth` 的运行时入口。
 * 三条铁律级约束（AGENTS.md 2.3 v2.5 口径）：
 *  1. 档位只作用于 workbench 运行端 —— studio 端一律折叠为 `org`，
 *     studio 准入（super_admin / modu.studio.access）不受项目档位影响；
 *  2. 短路只发生在 iamStore 的三个 accessor（useAuthenticated / can / scopeFilterOf），
 *     casbin + data_scope 判定链一条不改；
 *  3. 缺省 / 非法值 ≡ `org`（parseManifest 已归一，这里再兜一层防直构 manifest）。
 *
 * surface 作参数（默认 currentSurface()）：Node 侧 verify 断言可以注入双端做矩阵测试，
 * 浏览器侧不传参，构建期常量被 Rollup 折叠。
 */
import { getApp } from "../apps/store.ts";
import type { AuthTier } from "../apps/types.ts";
import { currentSurface, type BuildSurface } from "../surface/index.ts";

const VALID_TIERS: readonly AuthTier[] = ["none", "password", "org"];

/**
 * 测试注入口：Node 侧 verify 断言用（verify:iam G 节模拟 studio 端）。
 * 生产代码绝不调用 —— 端由构建期常量决定（vite define，见 surface/index.ts）。
 */
let surfaceOverride: BuildSurface | undefined;

export function __setAuthSurfaceForTest(surface: BuildSurface | undefined): void {
  surfaceOverride = surface;
}

export function effectiveAuthTier(surface: BuildSurface = surfaceOverride ?? currentSurface()): AuthTier {
  // studio 端不看项目档位：纲领 2.3 硬规则 4（studio 准入只看授予关系）
  if (surface === "studio") return "org";
  const declared = getApp().auth;
  return VALID_TIERS.includes(declared as AuthTier) ? (declared as AuthTier) : "org";
}
