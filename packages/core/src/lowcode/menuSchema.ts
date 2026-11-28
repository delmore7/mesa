/**
 * 过渡 re-export：菜单校验已迁至 `packages/contracts/src/menu/`（P1，2026-11-28）。
 * 唯一实现仍在 contracts；core 不复制校验逻辑。
 */
export * from "../../../contracts/src/menu/menuSchema.ts";
