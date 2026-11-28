/**
 * 共享静态文件解析：MIME 表 + dist 内路径解析（防穿越）。
 *
 * 消费方（hub / serve 托管形态 A）各持自己的 SPA 回退与缓存头策略，
 * 这里只提供两件没有争议的事：
 *  - 扩展名 → content-type（以 hub 版为基线，含 .wasm / .mjs）；
 *  - 「dist 内相对路径 → 绝对路径」的安全解析（拒绝 `..` 穿越与目录）。
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  // PGlite 的 wasm：**必须**是 application/wasm，否则浏览器拒绝 WebAssembly.compile
  // （报 "Incorrect response MIME type. Expected 'application/wasm'"），
  // 系统管理骨架整个打不开 —— 这就是「页面在、数据永远空」的根因。
  ".wasm": "application/wasm",
  // 注意：`.map` 刻意**不在**表里——sourcemap 是完整源码（含原始 TS/注释），属交付物泄露
  // （deploy.md §1「不含 sourcemap」）。isStaticBlocked 在解析层直接拒绝。
};

/** 扩展名查表；未知扩展一律 application/octet-stream */
export function contentTypeOf(file: string): string {
  return MIME[path.extname(file)] ?? "application/octet-stream";
}

/**
 * 静态托管拒绝清单（纵深防御）：sourcemap 永不出网。
 *
 * 构建侧已关掉生产 sourcemap（workbench/cockpit vite `build.sourcemap:false`）；
 * 这一层防的是**手滑**——比如有人本地开了 `--sourcemap` 构建后把整个 dist 拷去部署。
 * 拒绝发生在 resolveFile 之后（按解析出的真实文件名判定，请求路径的 `?.map` 变体躲不过），
 * hub（resolveStatic）与 serve 形态 A（setNotFoundHandler）共用同一条判定。
 */
export function isStaticBlocked(file: string): boolean {
  return file.endsWith(".map");
}

/**
 * dist 内解析请求路径：`/` → index.html，其余剥开头斜杠；
 * `startsWith(distDir)` 防穿越（`..`/绝对路径都不行）；只认存在的普通文件。
 * 不命中返回 undefined —— SPA 回退与否由消费方决定（策略各不相同）。
 */
export function resolveFile(distDir: string, pathname: string): string | undefined {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const full = path.resolve(distDir, rel);
  if (!full.startsWith(distDir)) return undefined; // 路径穿越
  if (!existsSync(full) || !statSync(full).isFile()) return undefined;
  return full;
}
