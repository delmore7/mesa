/**
 * core 模块解析：开发态跑 `.ts` 源码，发布态跑预编译 `.js`。
 *
 * 背景（别绕开这段直接改回 `import(path.join(...))`）：
 * Node **拒绝对 `node_modules` 里的 `.ts` 做类型剥离**
 * （`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，与 Node 版本无关），
 * 所以 `npm i modu` 之后包内只有 `.js`。仓库里两套文件会同时存在（`build:core` 并列写回），
 * 谁优先必须由一处决定，不能散在 25 个调用点各自拼路径 —— 那正是 P0 改造前的老问题。
 *
 * 顺序：`MODU_CORE_JS=1` 强制 `.js` → 源码态 `.ts`/`.tsx` → 产物态 `.js`。
 * 开发态优先 `.ts` 是有意的：`.js` 是构建产物，改源码没重编时接着跑 `.js`，
 * 现象是「改了不生效」——比直接报错难查得多。
 *
 * `MODU_CORE_JS=1` 用于**在仓库内强制走 `.js` 产物分支**（调试 build:core 产物用；
 * npm 发布载体已是纯二进制（npm/cli，core 随 bundle 内嵌），`.js` 产物不再随包发布）。
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** core 源码/产物根（两者同目录：产物与 .ts 并列） */
export const CORE_SRC_DIR = path.join(root, "packages", "core", "src");

/**
 * 把 core 内的相对路径（如 `spec/catalog.ts`）解析成可 import 的 URL。
 *
 * 入参可以带 `.ts` / `.tsx` 后缀，也可以不带；返回值一定是 file URL
 * （裸路径在 Windows 上 `import()` 会失败，这里一并收掉这个隐患）。
 */
export function coreModuleUrl(relPath) {
  const base = relPath.replace(/\.(ts|tsx|js)$/, "");
  const candidates = {
    ts: path.join(CORE_SRC_DIR, `${base}.ts`),
    tsx: path.join(CORE_SRC_DIR, `${base}.tsx`),
    js: path.join(CORE_SRC_DIR, `${base}.js`),
  };
  const forced = process.env.MODU_CORE_JS === "1";
  const order = forced ? ["js"] : ["ts", "tsx", "js"];
  const hit = order.map((kind) => candidates[kind]).find((candidate) => existsSync(candidate));

  if (!hit) {
    const wanted = forced ? candidates.js : `${candidates.ts} / ${candidates.js}`;
    throw new Error(
      `core 模块不可得：${relPath}\n` +
        `  找过：${wanted}\n` +
        (forced
          ? "  已设置 MODU_CORE_JS=1（强制走产物态），先跑 `npm run build:core`"
          : "  仓库态缺源码说明工作区不完整；产物态缺 .js 说明没跑过 `npm run build:core`"),
    );
  }
  return pathToFileURL(hit).href;
}

/** `await loadCore("spec/catalog.ts")` —— 返回模块命名空间，与 `await import()` 同形 */
export function loadCore(relPath) {
  return import(coreModuleUrl(relPath));
}
