/**
 * core 预编译：`packages/core/src/**\/*.ts(x)` → 同目录 `.js`（并列，不镜像到 dist）。
 *
 * 为什么要有这个命令：npm 安装形态下 Node **拒绝对 `node_modules` 里的 `.ts` 做类型剥离**
 * （`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`，与 Node 版本无关），所以发布包只能带 `.js`。
 * 设计取舍与实测数据见 docs/requirements/cli-surface.md §4.2 / §11.2。
 *
 * 三条纪律（改这个脚本前先读）：
 *
 * 1. **只删 `.js`，绝不碰 `.ts` / `.tsx` / 资产**。产物与源码同目录，误删就是源码丢失。
 * 2. **先清后编**：tsc 不清理已删除源文件留下的孤儿 `.js`，残骸会被 `modu` 当真加载。
 * 3. **编完自检产物里的说明符**：`rewriteRelativeImportExtensions` 只改写相对路径，
 *    别名导入（`@modu/core/x.ts`）会原样留下 —— 那种产物的 import 指向发布包里不存在的文件，
 *    装到别人机器上才炸。这里直接判红，让问题在构建期暴露。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const coreDir = path.join(root, "packages", "core");
const srcDir = path.join(coreDir, "src");
const tsconfig = path.join(coreDir, "tsconfig.build.json");

if (!existsSync(tsconfig)) {
  console.error(`[build:core] 找不到 ${path.relative(root, tsconfig)}`);
  process.exit(1);
}

/** 递归收集 src 下的产物与源文件（不跟随符号链接） */
function walk(dir, acc = { js: [], ts: [] }) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.name.endsWith(".js")) acc.js.push(full);
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) acc.ts.push(full);
  }
  return acc;
}

// 1) 清旧产物。**只删 .js**：源文件与 wasm 资产在同一棵树里，通配符绝不能放宽。
const stale = walk(srcDir).js;
for (const file of stale) rmSync(file, { force: true });
if (stale.length > 0) console.log(`[build:core] 清理旧产物 ${stale.length} 个`);

// 2) 编译。直接调本地 typescript，不经 npx / PATH，避免装错版本。
const require = createRequire(path.join(root, "package.json"));
let tscBin;
try {
  tscBin = require.resolve("typescript/bin/tsc");
} catch {
  console.error("[build:core] 找不到 typescript —— 先 npm install");
  process.exit(1);
}
const run = spawnSync(process.execPath, [tscBin, "-p", tsconfig], { stdio: "inherit", cwd: root });
if (run.status !== 0) {
  console.error("[build:core] 编译失败（tsconfig.build.json 开了 noEmitOnError，失败即无产物）");
  process.exit(run.status ?? 1);
}

// 3) 自检产物：不允许残留指向 `.ts` 的 module 说明符
//
// 先剥块注释再扫：源码里的 JSDoc 会引用 `from "../iam/model.ts"` 这类片段（说明"为什么不用它"），
// 那是文档不是说明符，误报会逼人把注释改丑。行注释不必剥——下面只认 `from "…"` / `import("…")`，
// 行注释里的路径通常不带这两个前缀。
const scan = walk(srcDir);
const leaked = [];
for (const file of scan.js) {
  const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const specs = [...text.matchAll(/(?:from\s+|import\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);
  for (const spec of specs) if (/\.(ts|tsx)$/.test(spec)) leaked.push(`${path.relative(root, file)} → ${spec}`);
}
if (leaked.length > 0) {
  console.error(`[build:core] 产物里有 ${leaked.length} 处指向 .ts 的说明符（发布包里不存在）：`);
  for (const item of leaked.slice(0, 10)) console.error(`  - ${item}`);
  console.error("  修法：core 内不要用带 .ts 后缀的别名导入，改相对路径（会被 rewriteRelativeImportExtensions 改写）");
  process.exit(1);
}

const bytes = scan.js.reduce((sum, file) => sum + statSync(file).size, 0);
console.log(
  `[build:core] 完成：${scan.js.length} 个 .js（${(bytes / 1024).toFixed(0)} KB），源文件 ${scan.ts.length} 个未动`,
);
