/**
 * 过渡 re-export：license Ed25519 校验已迁至 `packages/contracts/src/license/`（P1，2026-11-28）。
 * 规范实现用 Node `node:crypto`；native 绑定不再是唯一校验路径。
 */
export * from "../../../contracts/src/license/verify.ts";
