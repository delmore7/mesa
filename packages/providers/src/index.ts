/**
 * @modu/providers —— 目录/身份 Provider（local/pg/http 混合目录树）。
 *
 * 收编自 workflow-server `packages/providers`（Apache-2.0，2026-10-30）：
 * 包名去 workflow 化、相对 import 加 .ts（ESM 直跑）、参数属性改写为显式字段
 * （Node 直跑 TS 只接受可擦除语法）。与上游的回灌以 diff 为准；
 * 收编决策见 docs/requirements/deployment.md §坑 2。
 */
export * from "./types.ts";
export * from "./pg.ts";
export * from "./http.ts";
export * from "./org-tree.ts";
