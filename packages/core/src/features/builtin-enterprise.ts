/**
 * 企业版 feature 声明（2026-11-18 从 builtin.ts 拆出，L145，docs/requirements/editions.md §3.1）。
 *
 * 为什么要拆：社区版构建必须**物理不含**这 11 条声明——声明里带着菜单路径与
 * `modu.system.*` 权限码，只要 builtin.ts 静态 import 本文件，社区产物就会把它们拉回去。
 * 注册通道是 `ensureEditionFeatures()`（BUILD_EDITION 守卫的动态 import）：
 *   - enterprise 构建：守卫恒真，bootstrapConfig / preview 启动时注册（时序在 manifest
 *     校验与菜单装配之前）；
 *   - community 构建：守卫在构建期折叠成死分支，Rollup 丢弃动态 import，本文件不在产物里。
 *
 * 纪律与 builtin.ts 相同：只写**声明**（id / 标题 / 贡献点），不搬任何实现。
 */
import { defineFeature, registerFeature } from "./registry.ts";

const BUILTIN_ENTERPRISE = [
  defineFeature({ id: "org", title: "组织", contributions: { routes: [{ path: "/org" }] } }),
  defineFeature({
    id: "system",
    title: "系统管理",
    contributions: { routes: [{ path: "/system" }], permissions: ["modu.system.user.read", "modu.system.role.read"] },
  }),
  defineFeature({ id: "iam", title: "权限", contributions: { menus: [{ path: "/iam", title: "权限" }] } }),
  defineFeature({ id: "ai", title: "AI", contributions: { menus: [{ path: "/ai", title: "AI" }] } }),
  defineFeature({ id: "workspace", title: "工作区", contributions: { menus: [{ path: "/workspace", title: "工作区" }] } }),
  defineFeature({ id: "explorer", title: "结构浏览器", contributions: { menus: [{ path: "/explorer", title: "结构" }] } }),
  defineFeature({ id: "builder", title: "页面编排", contributions: { menus: [{ path: "/builder", title: "编排" }] } }),
  defineFeature({ id: "menu", title: "菜单管理", contributions: { menus: [{ path: "/menu", title: "菜单" }] } }),
  defineFeature({ id: "permissions", title: "权限矩阵", contributions: { menus: [{ path: "/permissions", title: "权限矩阵" }] } }),
  defineFeature({ id: "playground", title: "演练场", contributions: { menus: [{ path: "/playground", title: "演练场" }] } }),
  defineFeature({ id: "handbook", title: "手册", contributions: { menus: [{ path: "/handbook", title: "手册" }] } }),
];

for (const feature of BUILTIN_ENTERPRISE) registerFeature(feature);
