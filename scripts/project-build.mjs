#!/usr/bin/env node
/**
 * 发布打包：把「项目」+「workbench 壳」打成可分发的静态包（S2）。
 *
 *   npm run project:build -- --project ../my-shop
 *   npm run project:build -- --project ../my-shop --out ../my-shop-dist [--skip-build]
 *
 * 产物（默认 <项目>/.modu/release/）：
 *   dist/            静态站点（index.html 已内联项目配置）
 *   release.json     发布清单（项目 id/标题/壳版本/页面数/时间/校验结果）
 *
 * 与「运行」的分界：
 *   - 运行（hub）= 本地起服务，实时读 .modu/，适合实施期反复改
 *   - 发布（本脚本）= 配置内联进静态产物，适合交付/部署，**不依赖 hub 进程**
 *
 * 铁律 4：打包前对每份 spec 跑 validateSpec，有错误直接失败——
 * 不允许把非法 spec 打进发布包。
 * 铁律 1：只读项目目录 + 写发布产物目录，绝不碰任何数据源。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadCore } from "./core-loader.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 与 MCP/studio 同一套校验器（含 refine 契约），保证「打包」与「编辑器」判定一致
// 经 core-loader 解析：开发态 .ts、发布态 .js（.ts 在 node_modules 下跑不起来）
await loadCore("spec/catalog.ts");
await loadCore("spec/contracts/index.ts");
await loadCore("pages/materials/refineContracts.ts");
const catalog = await loadCore("spec/catalog.ts");
const { isPageSpecV2 } = await loadCore("spec/types.ts");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const projectDir = path.resolve(arg("project", ""));
/**
 * 发布产物要连哪个 serve 实例（req-20261101-distributed-app-binding P0-1）。
 * 缺省不注入 = 纯静态（与既有一致）；给了就内联成 window.__MODU_SERVER_URL__，
 * 前端启动时按 ?server= > 内联 > env > 同源 的顺序解析。
 */
const serverUrl = String(arg("server", process.env.MODU_SERVER_URL ?? "")).trim();
const skipBuild = process.argv.includes("--skip-build");
/**
 * `--docker`：发布完静态包后，顺手把项目打成容器镜像 + compose（应用侧自动发布）。
 *
 * 为什么不复用刚出的 dist/：静态包把配置**内联进 HTML**，是「不需要进程」的形态；
 * 容器里跑的是 hub/serve 进程，读的是项目目录，数据落卷。两条路径产物不通用，混用会得到
 * 「容器起来了但页面读的是旧内联配置」这种最难查的错。
 */
const alsoDocker = process.argv.includes("--docker");
const outDir = path.resolve(arg("out", projectDir ? path.join(projectDir, ".modu", "release") : ""));
const workbenchDir = path.join(root, "modu-workbench");
const workbenchDist = path.join(workbenchDir, "dist");

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!projectDir || !existsSync(path.join(projectDir, ".modu", "project.json"))) {
  fail("需要 --project <项目目录>（且目录里有 .modu/project.json）");
}

// ---------------------------------------------------------------- 读项目配置
const MODU = path.join(projectDir, ".modu");

function readJson(name, fallback) {
  const file = path.join(MODU, name);
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    fail(`项目文件损坏，无法发布：${name}`);
  }
}

function readSpecs() {
  const dir = path.join(MODU, "specs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => ({ file, text: readFileSync(path.join(dir, file), "utf8") }));
}

const project = readJson("project.json", {});
const specFiles = readSpecs();

// ---------------------------------------------------------------- 校验（铁律 4）
console.log(`发布前校验：${project.title ?? project.id ?? "?"}（${specFiles.length} 个页面）`);
const errors = [];
const pages = [];
for (const { file, text } of specFiles) {
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (error) {
    errors.push(`${file}：JSON 解析失败（${error.message}）`);
    continue;
  }
  if (!isPageSpecV2(spec)) {
    errors.push(`${file}：不是 PageSpec v2`);
    continue;
  }
  const verdict = catalog.validateSpec(spec);
  if (verdict.errors.length > 0) {
    errors.push(`${file}：${verdict.errors.slice(0, 3).join("；")}`);
    continue;
  }
  pages.push(spec);
}
if (errors.length > 0) {
  console.error("✗ 发布被拒绝（spec 未通过校验，铁律 4）：");
  for (const line of errors) console.error(`   - ${line}`);
  process.exit(1);
}
console.log(`  ✓ ${pages.length} 个页面全部通过 validateSpec`);

// ---------------------------------------------------------------- 构建壳
if (!skipBuild) {
  console.log("构建 workbench 壳…");
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, [path.join(root, "node_modules", "vite", "bin", "vite.js"), "build"], {
    cwd: workbenchDir,
    stdio: "inherit",
  });
  if (result.status !== 0) fail("workbench 构建失败");
}
if (!existsSync(path.join(workbenchDist, "index.html"))) {
  fail(`找不到 workbench 产物：${workbenchDist}（先 npm run build:workbench，或去掉 --skip-build）`);
}

// ---------------------------------------------------------------- 组装产物
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const distOut = path.join(outDir, "dist");
cpSync(workbenchDist, distOut, {
  recursive: true,
  // 发布包不带 sourcemap：体积从 ~11MB 降到 ~2MB，且不泄露源码
  filter: (from) => !from.endsWith(".map"),
});

const config = {
  project,
  pages,
  menus: readJson("menus.json", []),
  datasources: readJson("datasources.json", []),
  resources: readJson("resources.json", []),
  models: readJson("models.json", []),
  // 模型种子（hub/发布模式的快照通道；workbench 启动期表空时铺底，project-model doc §2.5）
  seeds: readSeedsForRelease(),
  system: readJson("system.json", undefined),
  // 主题（theming.md）：项目外观随发布内联；发布前用同一个 validateTheme 校验
  theme: await readThemeForRelease(),
};

/** theme.json 只接受合法 ThemeSpec（与 studio/CLI 同一校验器）——非法则拒绝发布（铁律 4） */
async function readThemeForRelease() {
  const file = path.join(MODU, "theme.json");
  if (!existsSync(file)) return undefined;
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`theme.json 解析失败（${error.message}）`);
  }
  const { validateTheme } = await loadCore("theme/spec.ts");
  const verdict = validateTheme(raw);
  if (verdict.errors.length > 0) {
    console.error("✗ theme.json 未通过校验（铁律 4）：");
    for (const line of verdict.errors) console.error(`   - ${line}`);
    process.exit(1);
  }
  for (const line of verdict.warnings) console.warn(`  ⚠ ${line}`);
  return raw;
}

/** 把 .modu/seeds/*.json 聚合成 { "<table>": 行[] }（与 hub.ts readSeeds 同一形状） */
function readSeedsForRelease() {
  const dir = path.join(MODU, "seeds");
  if (!existsSync(dir)) return {};
  const out = {};
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      if (Array.isArray(parsed)) out[file.replace(/\.json$/, "")] = parsed;
    } catch {
      fail(`种子文件损坏，无法发布：seeds/${file}`);
    }
  }
  return out;
}

/** jsondir 数据文件随产物分发：数据源描述符 files 清单里的文件拷到 dist/__modu/data/（datasources.md §3.5） */
function copyJsondirFiles() {
  const descriptors = readJson("datasources.json", []);
  if (!Array.isArray(descriptors)) return 0;
  let copied = 0;
  for (const descriptor of descriptors) {
    if (!descriptor || typeof descriptor !== "object" || descriptor.kind !== "jsondir") continue;
    const list = Array.isArray(descriptor.files) ? descriptor.files : [];
    for (const rel of list) {
      if (typeof rel !== "string" || !/^[\w./-]+\.json$/.test(rel) || rel.includes("..")) continue;
      const source = path.resolve(projectDir, rel);
      if (!source.startsWith(projectDir) || !existsSync(source)) continue;
      const target = path.join(distOut, "__modu", "data", rel);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(source, target);
      copied += 1;
    }
  }
  return copied;
}

// 项目自定义脚本（可编程边界「路由」）：随产物分发到 dist/__modu/scripts/（只读静态文件）
const scriptsDir = path.join(MODU, "scripts");
if (existsSync(scriptsDir)) {
  cpSync(scriptsDir, path.join(distOut, "__modu", "scripts"), { recursive: true });
}
const jsondirCopied = copyJsondirFiles();
const inline = JSON.stringify(config).replace(/</g, "\\u003c"); // 防 </script> 截断

const indexPath = path.join(distOut, "index.html");
let html = readFileSync(indexPath, "utf8");
if (!html.includes("</head>")) fail("index.html 结构异常（找不到 </head>）");
if (serverUrl) {
  const encoded = JSON.stringify(serverUrl).replace(/</g, "\\u003c");
  html = html.replace("</head>", `  <script>window.__MODU_SERVER_URL__=${encoded};</script>\n  </head>`);
}
html = html.replace(
  "</head>",
  `  <script>window.__MODU_RELEASE__=${inline};</script>\n  </head>`,
);
// 标题带上项目名，浏览器标签页即可分辨
html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(project.title ?? project.id ?? "modu")}</title>`);
writeFileSync(indexPath, html, "utf8");

const size = directorySize(distOut);
const manifest = {
  version: 1,
  releasedAt: new Date().toISOString(),
  project: { id: project.id, title: project.title, shell: project.shell ?? undefined },
  pages: pages.map((spec) => spec.id),
  server: serverUrl || undefined,
  counts: { pages: pages.length, menus: config.menus.length, datasources: config.datasources.length, models: config.models.length, seeds: Object.keys(config.seeds).length },
  jsondirFiles: jsondirCopied,
  bytes: size,
};
writeFileSync(path.join(outDir, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(`✓ 发布完成 → ${outDir}`);
console.log(`  页面 ${pages.length} · 菜单 ${config.menus.length} · 体积 ${formatBytes(size)}`);
console.log(`  部署：把 dist/ 整个目录丢到任意静态服务器即可（配置已内联，无需 hub 进程）`);
console.log(`  ${path.join(distOut, "index.html")}`);

// ---------------------------------------------------------------- 容器发布（--docker）
if (alsoDocker) {
  const { spawnSync } = await import("node:child_process");
  console.log("\n容器发布：构建应用镜像 + 生成 compose…");
  const docker = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "modu-docker.mjs"), "build", "--project", projectDir],
    { stdio: "inherit" },
  );
  if (docker.status !== 0) fail("容器发布失败（静态包已产出，容器镜像未出）");
  const compose = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "modu-docker.mjs"), "compose", "--project", projectDir],
    { stdio: "inherit" },
  );
  if (compose.status !== 0) fail("compose 生成失败（镜像已产出）");
  console.log(`  起容器：npm run docker -- up --project ${path.relative(process.cwd(), projectDir) || "."}`);
}

// ---------------------------------------------------------------- 工具
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

function directorySize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(full) : readFileSync(full).length;
  }
  return total;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
