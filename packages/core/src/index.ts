/**
 * @modu/core 包入口。
 *
 * 只做「契约与内核能力」的聚合导出；具体模块仍按子路径引用
 * （如 `@modu/core/iam/store.ts`），避免引入不需要的重模块。
 *
 * 端归属契约（surface）与 IAM 骨架是两端共用的基础，这里显式导出。
 */
export * from "./surface/index.ts";
export * as iamModel from "./iam/model.ts";
export { iamStore, useIam, useCurrentUser, useAuthenticated, DEMO_ACCOUNTS, SEED_PASSWORD } from "./iam/store.ts";
