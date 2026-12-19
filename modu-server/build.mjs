/**
 * modu 产物构建（部署形态「基线层」：bundle + minify + 无 sourcemap，
 * 见 docs/requirements/deployment.md；verify:server 守护产物纪律）。
 *
 *   node build.mjs   →  dist/modu.mjs + 随产物分发的 wasm 资产
 *
 * 入口是 src/cli.ts（子命令：serve 缺省 / hub）——server 与 hub 合一（deployment.md 路线 ②）。
 *
 * 产物要求：
 *   - 独立于 node_modules 运行（fastify/pglite/@modu/core 子集全部内联）；
 *   - PGlite 的 pglite.wasm / initdb.wasm **显式复制**到 dist 根：它在压缩后的 chunk 里用
 *     new URL('./pglite.wasm', import.meta.url) 运行时定位（AGENTS.md §2.2 记录过的同一坑），
 *     esbuild 不会改写这种动态引用 → 打包后相对解析落在 dist/，同名复制才成立；
 *   - MBEL vendor wasm 复制到 dist/mbel-vendor/，logicService 产物态按
 *     import.meta.url 相邻目录定位（§12.3：不得用 new URL(*.wasm) 字面量）。
 *     （core mbel 的 ?url seam 会被 esbuild 另发一份 hash 名资产，属冗余产物，无害。）
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
// 版次（docs/requirements/editions.md）：MODU_EDITION=community 构建社区版——
// 企业实现经 enterpriseSurface seam 被构建期替换成 stub（物理不在产物里），
// 产物落 dist-community/（不 clobber 标准 dist）。缺省 enterprise = 历史产物完全一致。
export const MODU_EDITION = process.env.MODU_EDITION === "community" ? "community" : "enterprise";
const distDir = path.join(root, MODU_EDITION === "community" ? "dist-community" : "dist");
const mbelWasm = path.join(root, "..", "packages", "core", "src", "mbel", "vendor", "mbel-0.5.0.wasm");

if (!existsSync(mbelWasm)) {
  console.error(`[build] 找不到 MBEL vendor wasm：${mbelWasm}`);
  process.exit(1);
}

// 社区版 seam 替换：enterpriseSurface.ts（真实现）→ enterpriseSurface.stub.ts（同签名 no-op）。
// 必须在构建期做模块替换，不能指望「动态 import 包在 if(false) 里」的 DCE——单文件 bundle
// 会把动态导入内联（editions.md §4）。filter 按**任意相对深度**匹配（`./` 与 `../` 都命中）：
// 当前消费方全在 src/ 顶层用 `./enterpriseSurface.ts`，但将来子目录消费若写成
// `../enterpriseSurface.ts`，严格匹配会静默绕过替换、把企业码漏进社区 bundle——
// 版次门禁已冻结转按需，这类回归不一定当场被发现。stub 自身（.stub.ts 结尾）不命中。
function editionSeamPlugin() {
  const stub = path.join(root, "src", "enterpriseSurface.stub.ts");
  return {
    name: "edition-seam",
    setup(build) {
      build.onResolve({ filter: /\/enterpriseSurface\.ts$/ }, () => ({ path: stub }));
    },
  };
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(path.join(distDir, "mbel-vendor"), { recursive: true });
cpSync(mbelWasm, path.join(distDir, "mbel-vendor", "mbel-0.5.0.wasm"));

/** 发行主钥（可选）：base64 形状校验，宁可不锁也不锁错。 */
const ISSUER_PUBLIC_KEY = (process.env.MESA_ISSUER_PUBLIC_KEY ?? "").trim();
if (ISSUER_PUBLIC_KEY && !/^[A-Za-z0-9+/]+={0,2}$/.test(ISSUER_PUBLIC_KEY)) {
  console.error("[build] MESA_ISSUER_PUBLIC_KEY 不是合法 base64，拒绝注入");
  process.exit(1);
}
/** 内置桌面试用钥（可选）：只允许验 trial license（payload.trial === true），私钥可随试用包分发。 */
const TRIAL_PUBLIC_KEY = (process.env.MESA_TRIAL_PUBLIC_KEY ?? "").trim();
if (TRIAL_PUBLIC_KEY && !/^[A-Za-z0-9+/]+={0,2}$/.test(TRIAL_PUBLIC_KEY)) {
  console.error("[build] MESA_TRIAL_PUBLIC_KEY 不是合法 base64，拒绝注入");
  process.exit(1);
}

await esbuild.build({
  // 两个入口，同一份代码图：
  //   modu.mjs      bin 入口（cli.ts，跑 runCli）——产物态/二进制态的既有契约不变；
  //   modu-api.mjs  MESA Pro 组合二进制的程序化入口（api.ts：runCli + host 注入 + 版本）。
  // 不复用一份 bundle：esbuild 不开 splitting 时多入口各自成包（+2.7MB），
  // 换来 bin 契约与 gate 零改动；Pro 只消费 api 那一份。
  entryPoints: [
    { in: path.join(root, "src", "cli.ts"), out: "modu" },
    { in: path.join(root, "src", "api.ts"), out: "modu-api" },
  ],
  outdir: distDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  minify: true,
  sourcemap: false,
  format: "esm",
  platform: "node",
  target: "node24",
  // utf8 而不是 esbuild 缺省 ascii：中文日志串（铺底/升级/错误消息）保持原样进产物，
  // strings/日志排查可直接 grep 中文（verify:edition-build 的实现标记断言也依赖这点）
  charset: "utf8",
  define: {
    __MODU_BUILD_VERSION__: JSON.stringify(JSON.parse(readFileSync(path.join(root, "..", "package.json"), "utf8")).version),
    __MODU_BUILD_EDITION__: JSON.stringify(MODU_EDITION),
    // 发行主钥编译期注入（license-verification-service.md §一）：构建机导出 MESA_ISSUER_PUBLIC_KEY
    // （base64，32 字节）即烧进 dist；不导出则保持 undefined（typeof 探测回落空串，社区形态不变）。
    // 注入必须发生在 esbuild 层：bun compile 时该标识符已被折叠，--define 迟了没用（实测）。
    // 与 __MODU_BUILD_VERSION__ 同款机制（version.ts 先例）。
    ...(ISSUER_PUBLIC_KEY ? { EMBEDDED_ISSUER_KEY_INJECTED: JSON.stringify(ISSUER_PUBLIC_KEY) } : {}),
    ...(TRIAL_PUBLIC_KEY ? { EMBEDDED_TRIAL_KEY_INJECTED: JSON.stringify(TRIAL_PUBLIC_KEY) } : {}),
  },
  // 版次 seam：community 构建把企业面模块整体替换成 stub（enterprise 版不挂 plugin，走真实现）
  plugins: MODU_EDITION === "community" ? [editionSeamPlugin()] : [],
  // 原生绑定留在 require 层（dlopen 必须走文件系统，不能当 JS 内联）：
  // *.node external + 末尾复制进 dist/<platform>-<arch>/，运行时 createRequire 相对解析。
  // casbin 走 vendor 目录（Node 分支经 createRequire 解析）；bun 二进制在 auth.ts 里
  // 走静态 import("casbin") —— alias 把它指到 CJS 主入口并内联（构建期完成 CJS 互操作，
  // 绕开 bun 运行时对 casbin ESM→await-lock 的互操作缺陷），bun compile 随包内嵌。
  alias: {
    casbin: createRequire(path.join(root, "package.json")).resolve("casbin"),
  },
  external: ["*.node"],
  loader: { ".wasm": "copy", ".data": "copy" },
  // ESM 产物里被 external 化的 node: 内建与 CJS 依赖的动态 require 没有宿主，
  // 注入 createRequire 提供同名的 require（esbuild「Dynamic require of …」标准解法）
  banner: {
    js: `import { createRequire as __moduCreateRequire } from "node:module"; const require = __moduCreateRequire(import.meta.url);`,
  },
  logLevel: "info",
});

// PGlite 的资产：运行时 new URL 相对定位 → 必须与 bundle 同目录同名在场
// （pglite.wasm=引擎，pglite.data=数据目录镜像，initdb.wasm=落盘建库用）。
// （其 exports 不暴露 ./package.json，故解析主入口取所在目录。）
const pgliteDist = path.dirname(
  createRequire(path.join(root, "package.json")).resolve("@electric-sql/pglite"),
);
for (const asset of ["pglite.wasm", "pglite.data", "initdb.wasm"]) {
  const from = path.join(pgliteDist, asset);
  if (!existsSync(from)) {
    console.error(`[build] 找不到 PGlite 资产：${from}`);
    process.exit(1);
  }
  cpSync(from, path.join(distDir, asset));
}

// B4.1 记忆检索：pg_trgm contrib 用 new URL("../pg_trgm.tar.gz", import.meta.url) 定位扩展包。
// esbuild 内联后 import.meta.url = dist 里的 bundle，`../` 会指到 dist 上一级 → 复制进 dist 并把
// 产物里的引用改写为 `./pg_trgm.bin`（与 pglite.wasm 的「显式复制」纪律同源，见文件头）。
// 落名用单扩展 `.bin` 而不是 `pg_trgm.tar.gz`：bun `--asset-naming [name].[ext]` 对多点文件名
// 的拍平行为不可靠（实测二进制里 `/$bunfs/root/pg_trgm.tar.gz` ENOENT），单扩展名稳定命中。
const pgTrgmAsset = path.join(pgliteDist, "pg_trgm.tar.gz");
if (!existsSync(pgTrgmAsset)) {
  console.error(`[build] 找不到 PGlite 扩展资产：${pgTrgmAsset}——检查 @electric-sql/pglite 版本`);
  process.exit(1);
}
cpSync(pgTrgmAsset, path.join(distDir, "pg_trgm.bin"));
// B4.2 pgvector：外挂包 @electric-sql/pglite-pgvector 的资源用 new URL("./vector.tar.gz", import.meta.url)，
// 同样复制为单扩展名 vector.bin 并改写；二进制态由 pgliteExt 从 Bun.embeddedFiles 解包。
const pgVectorDist = path.dirname(
  createRequire(path.join(root, "package.json")).resolve("@electric-sql/pglite-pgvector"),
);
const vectorAsset = path.join(pgVectorDist, "vector.tar.gz");
if (!existsSync(vectorAsset)) {
  console.error(`[build] 找不到 PGlite 扩展资产：${vectorAsset}——检查 @electric-sql/pglite-pgvector 版本`);
  process.exit(1);
}
cpSync(vectorAsset, path.join(distDir, "vector.bin"));
for (const bundleName of ["modu.mjs", "modu-api.mjs"]) {
  const bundleFile = path.join(distDir, bundleName);
  const bundleCode = readFileSync(bundleFile, "utf8");
  const withTrgm = bundleCode.replace(/["'`]\.\.\/pg_trgm\.tar\.gz["'`]/g, '"./pg_trgm.bin"');
  if (withTrgm === bundleCode) {
    console.error(`[build] ${bundleName} 里找不到 ../pg_trgm.tar.gz 引用——contrib 未被内联，检查 store.ts/logicService.ts 的 import`);
    process.exit(1);
  }
  const rewritten = withTrgm.replace(/["'`]\.\/vector\.tar\.gz["'`]/g, '"./vector.bin"');
  if (rewritten === withTrgm) {
    console.error(`[build] ${bundleName} 里找不到 ./vector.tar.gz 引用——pgvector 未被内联，检查 pgliteExt.ts 的 import`);
    process.exit(1);
  }
  writeFileSync(bundleFile, rewritten);
}

// casbin（auth.ts 经 createRequire 装载）：随产物分发其 CJS lib 与唯一运行时依赖 async-lock
// —— dist 自带最小 node_modules 子集，产物仍独立于外层 node_modules。
const casbinDist = path.dirname(createRequire(path.join(root, "package.json")).resolve("casbin/package.json"));
mkdirSync(path.join(distDir, "node_modules", "casbin"), { recursive: true });
mkdirSync(path.join(distDir, "node_modules", "async-lock"), { recursive: true });
cpSync(path.join(casbinDist, "lib"), path.join(distDir, "node_modules", "casbin", "lib"), { recursive: true });
cpSync(path.join(casbinDist, "package.json"), path.join(distDir, "node_modules", "casbin", "package.json"));
const asyncLockDist = path.dirname(createRequire(path.join(root, "package.json")).resolve("await-lock/package.json"));
cpSync(asyncLockDist, path.join(distDir, "node_modules", "await-lock"), { recursive: true });
cpSync(asyncLockDist, path.join(distDir, "node_modules", "async-lock"), { recursive: true }); // casbin CJS require("async-lock") 兼容别名

// casbin 依赖树里其余被 CJS require 的包（await-lock 已上）+ csv-parse（casbin policy CSV? —— 
// 实为 casbin→@casbin/expression-eval 链外、本服务 csv-parse 依赖：browser csv-parse 由 core 引入）
const extraVendors = ["brace-expansion", "balanced-match", "concat-map", "csv-parse", "minimatch", "@casbin/expression-eval", "jsep"];
for (const dep of extraVendors) {
  try {
    // 经 require.resolve(主入口) 定位包根（部分包 exports 不暴露 ./package.json）
    const entry = createRequire(path.join(root, "package.json")).resolve(dep);
    let pkgRoot = path.dirname(entry);
    // 主入口在包内子目录（dist/、lib/…）时向上回溯到含 package.json 的目录
    let cursor = pkgRoot;
    for (let hop = 0; hop < 4; hop += 1) {
      if (existsSync(path.join(cursor, "package.json")) && JSON.parse(readFileSync(path.join(cursor, "package.json"), "utf8")).name === dep) {
        pkgRoot = cursor;
        break;
      }
      cursor = path.resolve(cursor, "..");
    }
    mkdirSync(path.join(distDir, "node_modules", dep), { recursive: true });
    cpSync(pkgRoot, path.join(distDir, "node_modules", dep), { recursive: true });
  } catch {
    /* 可选依赖缺失时跳过（hoisting 变体会直接内联） */
  }
}

// vendored 依赖（casbin 等）上游自带的 *.map 一并剥掉（L146 阶段 1c）：它们把第三方源码
// 带进产物，还会混淆「泄露的是 modu 还是依赖」的判断。verify:server/surfaces 的纪律
// 断言本就不依赖这些 map，删掉无影响。
let strippedMaps = 0;
(function stripVendorMaps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) stripVendorMaps(full);
    else if (entry.name.endsWith(".map")) { rmSync(full); strippedMaps += 1; }
  }
})(path.join(distDir, "node_modules"));

// @modu/native 的平台绑定：运行时 require("<platform>-<arch>/index.node") 相对解析
// → 复制进 dist 同名目录（缺失即报错：auth.ts 生产切换后产物必须有原生绑定）
const nativeBinding = path.join(root, "..", "packages", "native", `${process.platform}-${process.arch}`, "index.node");
if (!existsSync(nativeBinding)) {
  console.error(`[build] 缺少 @modu/native 绑定：${nativeBinding}——先跑 npm run build:native`);
  process.exit(1);
}
mkdirSync(path.join(distDir, `${process.platform}-${process.arch}`), { recursive: true });
cpSync(nativeBinding, path.join(distDir, `${process.platform}-${process.arch}`, "index.node"));

const bundleSize = statSync(path.join(distDir, "modu.mjs")).size;
console.log(
  `[build] ${path.relative(root, distDir)}/modu.mjs 完成（edition=${MODU_EDITION}，${(bundleSize / 1024 / 1024).toFixed(1)} MB，serve/hub 子命令；含 mbel vendor、pglite wasm/data、casbin vendor 与原生绑定；剥 vendor map ${strippedMaps} 个）`,
);
