/**
 * 构建 npm 发布产物（纯二进制形态，AGENTS.md「npm 发布章程」）：
 *
 *   node scripts/build-npm.mjs                  # 三平台全量；缺省策略：平台不全 = 失败退出
 *   node scripts/build-npm.mjs --allow-partial  # 显式降级：交叉编译失败的平台缺席时仍出主包
 *                                              # （主包 optionalDependencies 只列已构建平台，发布须 dist-tag next）
 *
 * 步骤：
 *   1. 总是重建 server + MCP bundle（esbuild 秒级——保证 bun compile 内嵌的是当前代码，不是陈旧 dist）
 *   2. 逐目标 `bun build.binary.mjs <id>`（native 失败 = 硬失败；交叉编译失败 = 记录缺席，
 *      失败原因常见为 bun CDN 不可达，见 build.binary.mjs 文件头）
 *   3. 拷贝 modu-server/dist/bin/ 双产物到 npm/<dir>/，chmod 0o755（npm pack 保留执行位）
 *   4. 版本同步：根 package.json 的 version（单一事实源）→ 四包；
 *      主包 optionalDependencies 重写为**实际构建出的**平台包清单（精确版本，无 ^）——
 *      绝不让主包引用 registry 上不存在的版本；缺平台语义由 wrapper 报错兜底。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = path.join(root, "modu-server");
const npmDir = path.join(root, "npm");

const allowPartial = process.argv.includes("--allow-partial");

// 与 modu-server/build.binary.mjs 的 TARGETS 同源：目标 id / 发布目录 / 平台包名 / 单产物文件名
const PLATFORMS = [
  { id: "darwin", dir: "darwin-arm64", pkg: "modu-platform-darwin-arm64", files: ["modu-darwin-arm64"] },
  { id: "linux", dir: "linux-x64", pkg: "modu-platform-linux-x64", files: ["modu-linux-x64"] },
  { id: "windows", dir: "windows-x64", pkg: "modu-platform-windows-x64", files: ["modu-windows-x64.exe"] },
];

const nativeId = ({ "darwin arm64": "darwin", "linux x64": "linux", "win32 x64": "windows" })[
  `${process.platform} ${process.arch}`
];
if (!nativeId) {
  console.error(`[build:npm] 本机 ${process.platform}/${process.arch} 不在目标清单内，无法构建 native 二进制`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) {
    console.error(`[build:npm] 无法执行 ${command}：${result.error.message}`);
    process.exit(1);
  }
  return result.status ?? 1;
}

// ---------------------------------------------------------------- 1. bundle 总是重建
console.log("[build:npm] 1/5 重建 workbench 壳产物（内嵌进二进制的静态来源，L51）");
if (run("npm", ["run", "build:workbench"], { cwd: root }) !== 0) {
  console.error("[build:npm] build:workbench 失败");
  process.exit(1);
}
console.log("[build:npm] 2/5 重建 server bundle（esbuild，保证二进制内嵌当前代码）");
if (run("node", ["build.mjs"], { cwd: serverDir }) !== 0) {
  console.error("[build:npm] modu-server build.mjs 失败");
  process.exit(1);
}

// ---------------------------------------------------------------- 2. 逐目标 bun compile
console.log("[build:npm] 3/5 bun compile 三平台（native 失败 = 硬失败；交叉失败 = 记录缺席）");
const built = [];
const missing = [];
for (const platform of PLATFORMS) {
  const code = run("bun", ["build.binary.mjs", platform.id], { cwd: serverDir });
  if (code === 0) {
    built.push(platform);
  } else if (platform.id === nativeId) {
    console.error(`[build:npm] native 目标 ${platform.id} 构建失败——这是硬失败，不接受降级`);
    process.exit(1);
  } else {
    missing.push(platform);
    console.warn(`[build:npm] ${platform.id} 交叉编译失败（常见原因：bun CDN 不可达），记录缺席`);
  }
}

// ---------------------------------------------------------------- 3. 拷贝双产物
console.log("[build:npm] 4/5 拷贝二进制到 npm/<dir>/（0o755）");
for (const platform of built) {
  for (const file of platform.files) {
    const src = path.join(serverDir, "dist", "bin", file);
    if (!existsSync(src)) {
      console.error(`[build:npm] 构建声称成功但产物缺席：modu-server/dist/bin/${file}`);
      process.exit(1);
    }
    const dest = path.join(npmDir, platform.dir, file);
    copyFileSync(src, dest);
    chmodSync(dest, 0o755);
    console.log(`[build:npm]   ${path.relative(root, dest)}（${(statSync(dest).size / 1048576).toFixed(1)} MB）`);
  }
}

// ---------------------------------------------------------------- 4. 版本同步
console.log("[build:npm] 5/5 版本同步（根 package.json → 四包）与 optionalDependencies 重写");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
for (const platform of PLATFORMS) {
  const pkgPath = path.join(npmDir, platform.dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.version = version;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
}
const mainPkgPath = path.join(npmDir, "cli", "package.json");
const mainPkg = JSON.parse(readFileSync(mainPkgPath, "utf8"));
mainPkg.version = version;
mainPkg.optionalDependencies = Object.fromEntries(built.map((platform) => [platform.pkg, version]));
writeFileSync(mainPkgPath, `${JSON.stringify(mainPkg, null, 2)}\n`);

// LICENSE 同步：npm pack 自动包含包根的 LICENSE 文本——四个发布目录各放一份根 LICENSE，
// 发布包不带 license 文本会有法律空档（license 字段只是索引，不是文本）
const rootLicense = path.join(root, "LICENSE");
if (existsSync(rootLicense)) {
  for (const dir of ["cli", ...PLATFORMS.map((platform) => platform.dir)]) {
    copyFileSync(rootLicense, path.join(npmDir, dir, "LICENSE"));
  }
} else {
  console.error("[build:npm] 仓库根缺 LICENSE——发布包需要许可证文本，先补齐再发布");
  process.exit(1);
}

// ---------------------------------------------------------------- 汇总
if (missing.length > 0) {
  const names = missing.map((platform) => platform.id).join("、");
  if (!allowPartial) {
    console.error(`[build:npm] ✗ 三平台不全（缺席：${names}）——缺省策略硬失败，不出半成品发布目录。`);
    console.error("  如确认要降级发布（主包 optionalDependencies 只列已构建平台）：");
    console.error("    node scripts/build-npm.mjs --allow-partial");
    console.error("  降级版本发布必须用 dist-tag next（AGENTS.md npm 发布章程）。");
    process.exit(1);
  }
  console.warn(`[build:npm] ⚠ --allow-partial：缺席 ${names}，主包只引用已构建平台——发布必须 dist-tag next`);
}
console.log(`[build:npm] 完成：${built.length}/${PLATFORMS.length} 平台（version ${version}），主包 optionalDependencies 已按实际产物重写`);
