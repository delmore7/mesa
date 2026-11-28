/**
 * @modu/persistence —— 服务端持久化（Kysely schema/迁移/种子）。
 *
 * 收编自 workflow-server `packages/persistence`（Apache-2.0，2026-10-30）：
 * 包名去 workflow 化、相对 import 加 .ts（ESM 直跑）；对 @workflow/engine 的
 * type-only 依赖以 engine-types.ts 全文快照本地化，包自此自洽、不依赖仓库外代码。
 * engine 本体不随迁（AGENTS.md 铁律 8：workflow 是外部系统）。
 * 收编决策见 docs/requirements/deployment.md §坑 2。
 */
export * from "./schema.ts";
export * from "./ids.ts";
export * from "./db.ts";
export * from "./migration.ts";
export * from "./seed.ts";
