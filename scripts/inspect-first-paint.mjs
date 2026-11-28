#!/usr/bin/env node
/**
 * 首屏负载查看器（`verify:perf` 的 F 节读它，这里用 `npm run first-paint` 看明细）。
 *
 * 「首屏」按**实际加载集合**算，不是按入口文件名猜：index.html 里 `<script type=module src>`
 * 是同步入口，`<link rel=modulepreload>` 是浏览器立刻并发取的分块——两者都会挡住首次可用。
 * 只统计 `index.html`（业务台外壳），`preview.html`（驾驶舱预览入口）另有自己的负载。
 *
 *   node scripts/inspect-first-paint.mjs [--json]
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "modu-workbench", "dist");

function firstPaint() {
  const htmlPath = path.join(outDir, "index.html");
  if (!existsSync(htmlPath)) {
    throw new Error(`${path.relative(root, htmlPath)} 不存在：先跑 npm run build:workbench`);
  }
  const html = readFileSync(htmlPath, "utf8");
  const refs = [...new Set([...html.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)].map((m) => m[1]))];
  const files = refs.filter((name) => name.endsWith(".js"));
  const missing = files.filter((name) => !existsSync(path.join(outDir, "assets", name)));
  if (missing.length) throw new Error(`index.html 引用了不存在的 chunk：${missing.join("、")}`);
  const raw = files.reduce((sum, name) => sum + readFileSync(path.join(outDir, "assets", name)).length, 0);
  const gzip = files.reduce(
    (sum, name) => sum + zlib.gzipSync(readFileSync(path.join(outDir, "assets", name))).length,
    0,
  );
  return { files: files.length, rawBytes: raw, gzipBytes: gzip };
}

const paint = firstPaint();
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(paint));
} else {
  console.log(
    `workbench 首屏 ${paint.rawBytes.toLocaleString()} B（gzip ${paint.gzipBytes.toLocaleString()} B）来自 ${paint.files} 个 chunk`,
  );
}
