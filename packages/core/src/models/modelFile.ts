/**
 * 过渡 re-export：models.json 形态解析已迁至 `packages/contracts/src/model/`（P1，2026-11-28）。
 * 唯一实现仍在 contracts；core 不复制解析逻辑。
 */
export * from "../../../contracts/src/model/modelFile.ts";
