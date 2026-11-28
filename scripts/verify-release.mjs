#!/usr/bin/env node
/**
 * 发布打包契约测试（S2，零外网：只碰本机文件系统）。
 *
 *   node scripts/verify-release.mjs
 *
 * 断言：
 *  1. 合格项目能打包：产出 dist/ + release.json，清单字段完整
 *  2. **配置内联**：index.html 里含 window.__MODU_RELEASE__ 且带项目 id
 *  3. **非法 spec 拒绝发布**（铁律 4）：坏 spec 必须让打包失败（退出码非 0）
 *  4. 发布包不含 sourcemap（体积/源码泄露）
 *  5. 只读项目目录：打包不改项目里的任何文件
 *  6. 首屏负载预算：index.html 实际加载的 chunk 合计 ≤ 2 MB（页面按路由 `lazy()` 切分）
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = path.join(root, ".modu", "verify-release");
const projectDir = path.join(work, "project");

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 220)}`}`);
  }
}

function build(project, extra = []) {
  return spawnSync(
    process.execPath,
    [path.join(root, "scripts", "project-build.mjs"), "--project", project, "--out", path.join(work, "out"), "--skip-build", ...extra],
    { encoding: "utf8" },
  );
}

const spec = {
  version: 2,
  id: "home",
  title: "首页",
  app: "rel-test",
  root: "root",
  elements: { root: { type: "Stack", props: { gap: 8 } } },
};

function writeProject(specs) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(path.join(projectDir, ".modu", "specs"), { recursive: true });
  writeFileSync(
    path.join(projectDir, ".modu", "project.json"),
    JSON.stringify({ version: 1, id: "rel-test", title: "发布测试项目", features: ["pages"] }, null, 2),
  );
  writeFileSync(path.join(projectDir, ".modu", "menus.json"), "[]\n");
  writeFileSync(
    path.join(projectDir, ".modu", "models.json"),
    JSON.stringify([{ version: 1, id: "order", table: "orders", title: "订单", columns: [{ name: "code", type: "string" }] }], null, 2),
  );
  // 种子（project-model doc §2.5）：随发布快照内联（workbench 启动期表空时铺底）
  mkdirSync(path.join(projectDir, ".modu", "seeds"), { recursive: true });
  writeFileSync(
    path.join(projectDir, ".modu", "seeds", "orders.json"),
    JSON.stringify([{ code: "REL-1" }], null, 2),
  );
  // jsondir（datasources.md §3.5）：声明文件随产物拷贝到 dist/__modu/data/
  mkdirSync(path.join(projectDir, "reports"), { recursive: true });
  writeFileSync(
    path.join(projectDir, "reports", "dashboard_trend.json"),
    JSON.stringify([{ id: "t1", month: "2026-01", value: 1 }], null, 2),
  );
  writeFileSync(
    path.join(projectDir, ".modu", "datasources.json"),
    JSON.stringify([{ id: "trend", kind: "jsondir", label: "趋势", readOnly: true, files: ["reports/dashboard_trend.json"] }], null, 2),
  );
  // 主题（theming.md §8）：发布前校验 + 随产物内联
  writeFileSync(
    path.join(projectDir, ".modu", "theme.json"),
    JSON.stringify(
      { version: 1, preset: "cyan", radius: 10, brand: { name: "发布主题", logo: "🚀" } },
      null,
      2,
    ),
  );
  mkdirSync(path.join(projectDir, ".modu", "scripts"), { recursive: true });
  writeFileSync(
    path.join(projectDir, ".modu", "scripts", "hello.js"),
    "export default function Hello() { return null; }\n",
  );
  for (const [id, content] of Object.entries(specs)) {
    writeFileSync(path.join(projectDir, ".modu", "specs", `${id}.json`), content);
  }
  return projectDir;
}

console.log("发布打包契约（S2）");

// ---- 1. 合格项目 ----
writeProject({ home: JSON.stringify(spec, null, 2) });
const snapshotBefore = readdirSync(path.join(projectDir, ".modu", "specs")).join(",");
const ok = build(projectDir);
check("合格项目：打包成功", ok.status === 0, ok.stderr?.slice(0, 200));

const outDir = path.join(work, "out");
check("产出 release.json", (() => { try { statSync(path.join(outDir, "release.json")); return true; } catch { return false; } })());
if (ok.status === 0) {
  const manifest = JSON.parse(readFileSync(path.join(outDir, "release.json"), "utf8"));
  check("清单含项目/页面/shell", manifest.project?.id === "rel-test" && manifest.pages.includes("home"), manifest.project);
  check("清单含体积与时间", typeof manifest.bytes === "number" && typeof manifest.releasedAt === "string");

  const html = readFileSync(path.join(outDir, "dist", "index.html"), "utf8");
  check("配置内联进 index.html", html.includes("__MODU_RELEASE__") && html.includes('"rel-test"'));
  check("标题带项目名", /<title>[^<]*发布测试项目[^<]*<\/title>/.test(html), html.match(/<title>[^<]*<\/title>/)?.[0]);

  const files = readdirSync(path.join(outDir, "dist", "assets"));
  check("发布包不含 sourcemap", files.every((file) => !file.endsWith(".map")), files);

  /*
   * 首屏负载预算（P1「无路由级代码分割」的机械保证）。
   *
   * 「首屏」按**实际加载集合**算：index.html 里的 `<script type=module src>` 是同步入口，
   * `<link rel=modulepreload href>` 是浏览器立刻并发取的分块——两者都挡住首次可用。
   * 只按入口文件名猜（`index-*`/`main-*`）会漏：共享 vendor chunk 常叫别的名字，
   * 而页面 chunk 反而不在首屏里。
   *
   * 阈值来历：路由级 `lazy()` 之前实测 2,535,770 B（gzip 778,575 B）；切分后
   * 1,856,508 B（gzip 580,757 B）。预算取 2.0 MB——比现值宽 8%，但谁把页面 import
   * 改回静态（回到 2.5 MB）就红。明细：`npm run first-paint`。
   */
  const eagerRefs = [
    ...new Set([...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((match) => match[1])),
  ];
  const eagerBytes = eagerRefs.reduce(
    (sum, name) => sum + readFileSync(path.join(outDir, "dist", "assets", name)).length,
    0,
  );
  const eagerGzip = eagerRefs.reduce(
    (sum, name) => sum + gzipSync(readFileSync(path.join(outDir, "dist", "assets", name))).length,
    0,
  );
  check(
    `首屏负载 ${(eagerBytes / 1024).toFixed(0)}kB ≤ 2000kB（gzip ${(eagerGzip / 1024).toFixed(0)}kB）`,
    eagerBytes <= 2_000_000,
    { chunks: eagerRefs.length, rawBytes: eagerBytes, gzipBytes: eagerGzip },
  );

  // B3（project-model-and-programmability.md §4）：模型声明随发布内联；项目脚本随产物分发
  check("模型声明内联进 index.html", html.includes('"models"') && html.includes('"orders"'));
  const releaseManifest = JSON.parse(readFileSync(path.join(outDir, "release.json"), "utf8"));
  check("清单含模型计数", releaseManifest.counts?.models === 1, releaseManifest.counts);
  check(
    "项目脚本随产物分发（dist/__modu/scripts/）",
    existsSync(path.join(outDir, "dist", "__modu", "scripts", "hello.js")),
  );

  // 主题（theming.md §8/§10 断言 7）
  check("主题随发布内联进 index.html", html.includes('"theme"') && html.includes('"cyan"'), "缺 theme 快照");
  check("主题品牌位随发布内联", html.includes("发布主题"));

  // 种子 + jsondir（2026-10-31）：发布快照带 seeds；声明文件拷到 dist/__modu/data/
  const releaseJson = JSON.parse(readFileSync(path.join(outDir, "release.json"), "utf8"));
  check("种子计数进清单（counts.seeds）", releaseJson.counts?.seeds === 1, releaseJson.counts);
  check(
    "jsondir 声明文件随产物分发（dist/__modu/data/，静态部署不依赖 hub）",
    existsSync(path.join(outDir, "dist", "__modu", "data", "reports", "dashboard_trend.json")),
    outDir,
  );
  check("jsondir 拷贝计数进清单", releaseJson.jsondirFiles === 1, releaseJson.jsondirFiles);
  // 内联配置必须同时带 seeds（workbench 启动期铺底数据源）
  check("内联 __MODU_RELEASE__ 带 seeds 载荷", html.includes('"seeds"') && html.includes('"REL-1"'), html.length);
}

// ---- 2. 只读项目目录 ----
check(
  "打包不改项目文件",
  readdirSync(path.join(projectDir, ".modu", "specs")).join(",") === snapshotBefore,
);

// ---- 3. 非法 spec 拒绝发布 ----
writeProject({ bad: JSON.stringify({ ...spec, elements: { root: { type: "NotAMaterial" } } }, null, 2) });
const rejected = build(projectDir);
check("非法 spec：打包失败（退出码非 0）", rejected.status !== 0, rejected.status);
check(
  "非法 spec：错误信息指名文件与原因",
  /bad\.json/.test(rejected.stderr ?? "") && /NotAMaterial/.test(rejected.stderr ?? ""),
  rejected.stderr?.slice(0, 220),
);

// ---- 3b. 非法主题拒绝发布（铁律 4）----
writeProject({ home: JSON.stringify(spec, null, 2) });
writeFileSync(
  path.join(projectDir, ".modu", "theme.json"),
  JSON.stringify({ version: 1, colors: { primary: "blue" } }, null, 2),
);
const badTheme = build(projectDir);
check("非法主题：打包失败（退出码非 0）", badTheme.status !== 0, badTheme.status);
check(
  "非法主题：错误信息指名 theme",
  /theme/i.test(badTheme.stderr ?? ""),
  badTheme.stderr?.slice(0, 200),
);

// ---- 4. 坏 JSON 也拒绝 ----
writeProject({ broken: "{不是 JSON" });
const broken = build(projectDir);
check("坏 JSON：打包失败", broken.status === 0 ? false : true, broken.status);

rmSync(work, { recursive: true, force: true });

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 发布打包：${passed} 项全部通过`);
} else {
  console.log(`✗ 发布打包：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
