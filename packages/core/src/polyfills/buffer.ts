/**
 * Buffer polyfill（必须在任何 casbin 相关模块之前求值）。
 *
 * casbin 依赖链里的 `csv-parse` 在**模块顶层**就调用 `Buffer.from([...])`（BOM 常量表），
 * 而浏览器没有 `Buffer` 全局。这里把 `buffer` 的浏览器实现挂到 globalThis，
 * 使得 `import "casbin"` 能被正常求值。
 *
 * 注意：main.tsx 里本模块必须是**第一个** import，保证它先于 App（→ permission/store → casbin）求值。
 */
import { Buffer } from "buffer";

const globalRef = globalThis as typeof globalThis & { Buffer?: typeof Buffer };
if (typeof globalRef.Buffer === "undefined") {
  globalRef.Buffer = Buffer;
}
