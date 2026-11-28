/**
 * @modu/native 构建脚本：cargo build --release → 平台目录/index.node。
 *
 *   node build.mjs        # 当前平台（darwin-arm64 / linux-x64 / …）
 *
 * 不依赖 @napi-rs/cli：cdylib 产物（libindex.dylib/.so）改名 index.node 即可被
 * Node/Bun 以 N-API 注册加载（crate 侧导出 napi_register_module_v1）。
 * 产物落在 <platform>-<arch>/index.node，index.js 按 process.platform/arch 解析。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const rustDir = path.join(root, "rust");

const result = spawnSync("cargo", ["build", "--release"], { cwd: rustDir, stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 1);

const libName = { darwin: "libindex.dylib", linux: "libindex.so", win32: "index.dll" }[process.platform];
if (!libName) {
  console.error(`[build:native] 不支持的平台：${process.platform}`);
  process.exit(1);
}
const built = path.join(rustDir, "target", "release", libName);
if (!existsSync(built)) {
  console.error(`[build:native] cargo 产物缺失：${built}`);
  process.exit(1);
}
const outDir = path.join(root, `${process.platform}-${process.arch}`);
mkdirSync(outDir, { recursive: true });
copyFileSync(built, path.join(outDir, "index.node"));
console.log(`[build:native] ${process.platform}-${process.arch} → packages/native/${process.platform}-${process.arch}/index.node`);
