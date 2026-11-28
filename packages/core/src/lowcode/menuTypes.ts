/**
 * 过渡 re-export：菜单类型已迁至 `packages/contracts/src/menu/`（P1，2026-11-28）。
 * 保留本文件，避免 core 内部与 `@modu/core/lowcode/menuTypes.ts` 的既有 import 断裂；
 * P2 端口完成后可删除。
 */
export * from "../../../contracts/src/menu/menuTypes.ts";
