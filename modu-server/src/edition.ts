/**
 * 版次常量与 feature 上限（docs/requirements/editions.md §4）。
 *
 * 本文件**不属企业码**——它在两个版次里都必须在场：社区版「知道自己是社区版」就靠这里。
 * 企业实现的裁剪走 enterpriseSurface seam（构建期模块替换），这里只承担两件事：
 *
 *   1. `buildEdition()`：读构建期 define 注入的版次（源码态/测试态缺省 enterprise，
 *      与历史行为完全一致；先例是 version.ts 的 `__MODU_BUILD_VERSION__`）。
 *   2. `applyEditionFeatureCeiling()`：运行时兜底。构建期裁剪是第一层，但社区二进制里
 *      `MODU_FEATURES=system` 这类旁路必须被堵住——feature 白名单与 community 集合求交，
 *      越界 feature 走 registry 既有 `FEATURE_DISABLED` 语义（显式失败，不静默）。
 *
 * 调用纪律：cli.ts 在**命令分发之前**调用 ceiling（registry 的 allowlist 是模块加载期
 * IIFE 求值的，晚于本次调用加载的 main.ts/check.ts/admin.ts 才会看到修正后的 env）。
 */

declare const __MODU_BUILD_EDITION__: string | undefined;

export type ServerEdition = "community" | "enterprise";

export function buildEdition(): ServerEdition {
  return typeof __MODU_BUILD_EDITION__ === "undefined" || __MODU_BUILD_EDITION__ !== "community"
    ? "enterprise"
    : "community";
}

/** community 版次的 feature 集合（editions.json 的镜像；版本清单归 verify:editions 守） */
const COMMUNITY_FEATURES = ["dashboard", "pages", "datasources"];

export function applyEditionFeatureCeiling(): void {
  if (buildEdition() !== "community") return;
  const allowed = new Set(COMMUNITY_FEATURES);
  const raw = process.env.MODU_FEATURES;
  const requested = raw === undefined ? [...COMMUNITY_FEATURES] : raw.split(",").map((item) => item.trim()).filter(Boolean);
  const effective = requested.filter((item) => allowed.has(item));
  if (requested.length !== effective.length) {
    const dropped = requested.filter((item) => !allowed.has(item));
    console.warn(`[modu] 社区版不含企业 feature，已忽略：${dropped.join("、")}`);
  }
  // 交不出任何可用 feature（用户只点名了企业 feature）时不脆断：
  // 回落 community 全集，服务能起、语义仍然 fail-closed（企业 feature 不可能复活）。
  if (effective.length === 0) {
    console.warn("[modu] MODU_FEATURES 在社区版下没有可用项，回落社区版全集");
    process.env.MODU_FEATURES = COMMUNITY_FEATURES.join(",");
    return;
  }
  process.env.MODU_FEATURES = effective.join(",");
}
