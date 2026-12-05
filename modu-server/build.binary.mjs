/**
 * modu-server 单文件二进制构建（deployment.md P2：bun compile 起步，Node SEA 兜底）。
 *
 *   bun build.binary.mjs                # 原生目标（本机闭环，零外网依赖）
 *   bun build.binary.mjs all            # 三平台（linux/windows 运行时需从 bun CDN 下载——
 *                                       #   受限网络环境会失败，须在具备外网的打包机执行）
 *   bun build.binary.mjs linux windows  # 按目标 id 显式构建
 *   bun build.binary.mjs --edition community  # 社区版：包装 dist-community/modu.mjs +
 *                                       #   modu-workbench/dist-community（产物落 dist-community/bin）
 *
 * 前置：dist/modu.mjs（serve/hub 子命令合一）+ wasm 资产已由 node build.mjs 产出。
 *       MCP 已迁 MESA Pro，不再产出 modu-mcp 二进制。
 *       社区版（--edition community）前置是 MODU_EDITION=community 的 build.mjs 产物 + 同版次 workbench 壳；

 *
 * 资产内嵌机制（bun 1.3.14 实测）：CLI --asset 与 Bun.build compile.assets **静默不嵌入**；
 * 可靠通道是 import attribute `with { type: "file" }` + `--asset-naming "[name].[ext]"`：
 *   - 内嵌文件按原名落在虚拟根 /$bunfs/root/，readFileSync/existsSync 可直达；
 *   - 运行时 new URL('./pglite.wasm', import.meta.url) 的相对解析正好命中（探针已证），
 *     同时满足 PGlite（压缩 chunk 内动态定位）与 MBEL（logicService 根目录候选）。
 * 注意不能用「附加条目」方式（`bun build entry extra.wasm`）：按 --asset-naming 改名会
 * 破坏相对定位，且多入口互相冲突。
 *
 * 原生绑定（@modu/native）：**按目标平台**内嵌 `dist/<target.platform>-<target.arch>/index.node`；
 * 该平台没有产物就不内嵌（运行期 `nativeKernel.ts` 回退 TS 语义源）——绝不内嵌构建机的 .node
 * （L164：win32 exe 里塞进 darwin Mach-O/ELF，加载必然失败）。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
// 版次：--edition community（或 env MODU_EDITION=community，npm 脚本链传 env 即可）打包社区版
// （serve bundle 与 workbench 壳都来自 *-community 产物；见 docs/requirements/editions.md §5）。
// 缺省 enterprise，行为与历史完全一致。
const rawArgs = process.argv.slice(2);
const editionArg = rawArgs[rawArgs.indexOf("--edition") + 1];
const edition = editionArg === "community" || process.env.MODU_EDITION === "community" ? "community" : "enterprise";
const distDir = path.join(root, edition === "community" ? "dist-community" : "dist");
const bundle = path.join(distDir, "modu.mjs");

/** 目标三元组：bun 官方交叉编译目标（--target=bun-<triple>） */
const TARGETS = [
  { id: "darwin", triple: "bun-darwin-arm64", outfile: "modu-darwin-arm64", platform: "darwin", arch: "arm64" },
  { id: "linux", triple: "bun-linux-x64", outfile: "modu-linux-x64", platform: "linux", arch: "x64" },
  { id: "windows", triple: "bun-windows-x64", outfile: "modu-windows-x64.exe", platform: "win32", arch: "x64" },
];
const nativeTarget = TARGETS.find((t) => t.platform === process.platform && t.arch === process.arch);
if (!nativeTarget) {
  console.error(`[build:binary] 本机 ${process.platform}/${process.arch} 不在目标清单内，请扩展 TARGETS`);
  process.exit(1);
}
/**
 * 原生绑定按**目标平台**落位（不是构建机平台）：把构建机的 .node 塞进别的目标产物里，
 * 运行期 require 必然失败（L164：win32 exe 里内嵌 darwin Mach-O/ELF）——所以要内嵌就内嵌
 * 对应平台的，没有就不内嵌，由 nativeKernel.ts 走 TS 兜底。
 */
const bindingOf = (target) => `${target.platform}-${target.arch}/index.node`;

if (!existsSync(bundle)) {
  console.error(`[build:binary] 缺少 ${bundle}——先跑 node build.mjs`);
  process.exit(1);
}

// 内嵌资产清单：dist 根的 wasm/data（PGlite 运行时定位 + esbuild ?url hash 产物）+ pg_trgm 扩展包
// （B4.1 记忆检索：build.mjs 已改写为 ./pg_trgm.tar.gz，平铺进 /$bunfs/root/ 后可命中）+ mbel vendor
const rootAssets = readdirSync(distDir).filter((name) => name.endsWith(".wasm") || name.endsWith(".data") || name.endsWith(".bin"));
const vendorAssets = ["mbel-vendor/mbel-0.5.0.wasm"];
for (const asset of [...rootAssets, ...vendorAssets]) {
  if (!existsSync(path.join(distDir, asset))) {
    console.error(`[build:binary] 缺少资产 dist/${asset}——先跑 node build.mjs`);
    process.exit(1);
  }
}
if (rootAssets.length === 0) {
  console.error("[build:binary] dist 根没有任何 wasm/data 资产——build.mjs 的复制步骤失效了");
  process.exit(1);
}

// 生成包装入口：静态 import 让 bun 把资产内嵌；entry 仍是原 bundle。
// 原生绑定只有**本机原生目标**是构建前置（verify:server / verify:binary 的行为门禁跑它）；
// 跨平台目标缺该平台 index.node 时不内嵌（运行期 TS 兜底），绝不拿构建机的顶替。
const nativeBinding = path.join(distDir, bindingOf(nativeTarget));
if (!existsSync(nativeBinding)) {
  console.error(`[build:binary] 缺少绑定资产 dist/${bindingOf(nativeTarget)}——先跑 npm run build:native && node build.mjs`);
  process.exit(1);
}

// 内嵌 workbench 壳（L51，cli-surface.md §14.1）：安装态盘上没有产物——壳随二进制走，
// 应用侧 `modu hub --project <目录>` 零仓库起站。壳里没有项目内容：页面配置仍由
// 运行时经 /__modu/config 注入。来源 = modu-workbench/dist（build:workbench 产物），
// 拷进 dist/wb-dist（剥 *.map——产物态不用调试映射）后以同款 import attribute 内嵌。
// ⚠️ bun 的 --asset-naming [name].[ext] 把资产**按 basename 拍平**到 /$bunfs/root/
// （嵌套目录不保留；探针实测 1.3.14，与 logicFiles.ts 的根目录候选同源）——hub 解析
// 请求时用「嵌套结构优先、拍平兜底」双候选（hub.ts resolveStatic）。
// 只进 modu 主二进制：MCP 二进制不服务静态，壳是纯负担。
const workbenchDist = path.join(root, "..", "modu-workbench", edition === "community" ? "dist-community" : "dist");
const wbTarget = path.join(distDir, "wb-dist");
if (!existsSync(path.join(workbenchDist, "index.html"))) {
  console.error(`[build:binary] 缺少 ${path.relative(root, workbenchDist)}/index.html——先跑 npm run build:workbench${edition === "community" ? "（MODU_EDITION=community）" : ""}`);
  process.exit(1);
}
rmSync(wbTarget, { recursive: true, force: true });
mkdirSync(wbTarget, { recursive: true });
const wbAssets = [];
(function walkWbDist(dir, rel) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      mkdirSync(path.join(wbTarget, childRel), { recursive: true });
      walkWbDist(path.join(dir, entry.name), childRel);
    } else if (!entry.name.endsWith(".map")) {
      copyFileSync(path.join(dir, entry.name), path.join(wbTarget, childRel));
      wbAssets.push(childRel);
    }
  }
})(workbenchDist, "");
if (!wbAssets.includes("index.html")) {
  console.error("[build:binary] wb-dist 拷贝后没有 index.html——modu-workbench/dist 形态异常");
  process.exit(1);
}
// 拍平布局的唯一碰撞防线：**单个二进制**内嵌资产的 basename 必须两两不同——bun 把资产按
// basename 拍平到 /$bunfs/root/，撞名后两文件只活一个，宁可构建期红。绑定按目标平台算，
// 所以碰撞检查也按目标逐个做（见 writeModuWrapper）。
console.log(`[build:binary] 内嵌 workbench 壳：${wbAssets.length} 个文件（已剥 sourcemap）`);
const wbLines = wbAssets.map((rel) => `import "./wb-dist/${rel}" with { type: "file" };`);
const assetLines = [...rootAssets, ...vendorAssets].map((asset) => `import "./${asset}" with { type: "file" };`);

function assertNoCollision(names, label) {
  const duplicated = names.filter((name, index) => names.indexOf(name) !== index);
  if (duplicated.length > 0) {
    console.error(`[build:binary] ${label} 内嵌资产 basename 撞名（拍平后互相覆盖）：${[...new Set(duplicated)].join("、")}`);
    process.exit(1);
  }
}

/**
 * modu 主二进制的包装入口，**按目标平台**生成：绑定只内嵌该平台自己的 .node。
 * 该平台没有构建产物时不内嵌——运行期 nativeKernel.ts 走 TS 兜底，而不是拿构建机的顶替。
 */
function writeModuWrapper(target) {
  const binding = bindingOf(target);
  const hasBinding = existsSync(path.join(distDir, binding));
  assertNoCollision(
    [...rootAssets, ...vendorAssets, ...(hasBinding ? [binding] : []), ...wbAssets].map((rel) => rel.split("/").pop()),
    target.triple,
  );
  if (!hasBinding) {
    console.log(
      `[build:binary] ${target.triple}：不含原生绑定（dist/${binding} 缺席）——运行期走 TS 兜底；` +
        `要原生内核需先在 ${target.platform}-${target.arch} 上构建该平台 .node`,
    );
  }
  const file = path.join(distDir, `modu-embed-${target.id}.mjs`);
  writeFileSync(
    file,
    [
      "// 本文件由 build.binary.mjs 生成（勿手改）：import attribute 是 bun 内嵌资产的可靠通道，",
      "// 让 PGlite/MBEL 的运行时 new URL 相对解析与 @modu/native 的动态 require 命中 /$bunfs/root/ 资产。",
      'import "./modu.mjs";',
      ...assetLines,
      ...(hasBinding ? [`import "./${binding}" with { type: "file" };`] : []),
      ...wbLines,
      "",
    ].join("\n"),
  );
  return path.basename(file);
}

const filter = rawArgs.filter((arg, index) => arg !== "--edition" && rawArgs[index - 1] !== "--edition");
let targets;
if (filter.length === 0 || filter.includes("native")) {
  targets = [nativeTarget]; // 默认：只出原生目标（跨平台运行时要下载，见文件头）
} else if (filter.includes("all")) {
  targets = TARGETS;
} else {
  targets = TARGETS.filter((t) => filter.includes(t.id));
}
if (targets.length === 0) {
  console.error(`[build:binary] 未知目标：${filter.join("、")}（可选 native/all/darwin/linux/windows）`);
  process.exit(1);
}

const outDir = path.join(distDir, "bin");
/**
 * 发行主钥注入不在这一层：esbuild（build.mjs）已把 EMBEDDED_ISSUER_KEY_INJECTED 烧进
 * dist/modu.mjs——bun compile 时标识符已被折叠，--define 迟了没用（实测 2026-12-05）。
 * 构建机导出 MESA_ISSUER_PUBLIC_KEY 即注入，见 build.mjs 的 define 段。
 */
for (const target of targets) {
  for (const entry of [{ wrapper: writeModuWrapper(target), label: "modu" }]) {
    const outfile = path.join(outDir, target.outfile);
    const args = [
      "build",
      entry.wrapper,
      "--compile",
      "--asset-naming=[name].[ext]",
      `--target=${target.triple}`,
      `--outfile=${outfile}`,
    ];
    const result = spawnSync("bun", args, { cwd: distDir, stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) {
      const output = `${result.stdout}${result.stderr}`;
      if (target !== nativeTarget && output.includes("error")) {
        console.error(`[build:binary] ${target.triple} ${entry.label} 失败（跨平台运行时通常需从 bun CDN 下载，受限网络下不可用）：\n${output.slice(0, 600)}`);
      } else {
        console.error(`[build:binary] ${target.triple} ${entry.label} 失败：\n${output.slice(0, 600)}`);
      }
      process.exit(1);
    }
    const size = statSync(outfile).size;
    console.log(`[build:binary] ${target.triple} ${entry.label} → ${path.relative(root, outfile)}（${(size / 1024 / 1024).toFixed(1)} MB）`);
  }
}
console.log(`[build:binary] 完成（edition=${edition}）`);
