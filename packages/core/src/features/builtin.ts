/**
 * 平台内置 feature 的**收编**（不是重写）：把 `BuiltinFeature` 那个闭合 union 落成注册表里的声明。
 *
 * 版次分叉（2026-11-18，L145，docs/requirements/editions.md §3.1）：本文件只注册
 * **community 版次的 3 条**（dashboard/pages/datasources）；11 条企业声明住
 * `builtin-enterprise.ts`，经 `ensureEditionFeatures()`（BUILD_EDITION 守卫的动态 import）
 * 注册——本文件**绝不能**静态 import 它，否则社区产物会把企业声明拉回 bundle。
 * KNOWN_FEATURES（校验目录）保留全量：它只是「名字认不认识」的知识，不是实现。
 *
 * 纪律：本文件只写**声明**（id / 标题 / 贡献点），不搬任何实现；现有行为一律不动。
 * 注册走 import 副作用（`manifestFile.ts` import 本文件），保证「校验时社区清单已满」。
 */
import { defineFeature, registerFeature } from "./registry.ts";

/** 目录：平台规划中的所有 feature id。registry 里没有的 = 未编入本二进制 */
export const KNOWN_FEATURES: readonly string[] = [
  // —— 已收编（community 3 条在下方注册；enterprise 11 条在 builtin-enterprise.ts）——
  "ai",
  "builder",
  "dashboard",
  "datasources",
  "explorer",
  "handbook",
  "iam",
  "menu",
  "org",
  "pages",
  "permissions",
  "playground",
  "workspace",
  "system",
  // —— 已规划、尚未实现（启用即 FEATURE_NOT_BUILT，避免「写了以为生效」）——
  "notify",
  "print",
];

const BUILTIN = [
  defineFeature({ id: "dashboard", title: "总览", contributions: { routes: [{ path: "/" }] } }),
  defineFeature({ id: "pages", title: "业务页面", contributions: { routes: [{ path: "/pages" }] } }),
  defineFeature({ id: "datasources", title: "数据源", contributions: { menus: [{ path: "/datasources", title: "数据源" }] } }),
];

for (const feature of BUILTIN) registerFeature(feature);
