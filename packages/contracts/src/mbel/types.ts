/**
 * MBEL functions file v1 的单条定义（纯类型）。
 *
 * 从 `packages/core/src/mbel/functions.ts` 抽出（P1，2026-11-28）：`logic/types.ts` 的
 * `LogicBundle.functions` 需要这个类型，但 `functions.ts` 链到 wasm/kernel；把类型放进
 * contracts 后，逻辑 DSL 契约不再拉入运行时内核。
 */
export interface MbelFunctionDef {
  name: string;
  /** 省略 = 从 body 的自由标识符按首次出现顺序自动抽取 */
  params?: string[];
  body: string;
  description?: string;
}
