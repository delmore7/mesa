#!/usr/bin/env node
/**
 * `mesa package` 契约测试（零外网/零服务：只碰临时目录）。
 *
 * 断言：
 *  1. 合格项目打包到 <项目>/target/，返回 --json 单文档；
 *  2. 只带运行期配置 + jsondir 数据，排除 tests/proposals/.data/audit/ai.json/README/packs/node_modules/*.map；
 *  3. 产物自身可过 `mesa check --project target`；
 *  4. 重复打包会清掉旧残留；
 *  5. 非法 spec 拒绝打包（铁律 4）；
 *  6. --out 指向项目目录时拒绝（防误删源码）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "mesa-package-"));
const projectDir = path.join(tmp, "proj");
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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail).slice(0, 220)}`}`);
  }
}
function write(rel, content) {
  const full = path.join(projectDir, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}
function run(args) {
  return spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
}

const spec = {
  version: 2,
  id: "home",
  title: "首页",
  app: "pkg-demo",
  root: "root",
  elements: { root: { type: "Stack", props: { gap: 8 } } },
};

function writeProject(invalidSpec = false) {
  rmSync(projectDir, { recursive: true, force: true });
  mkdirSync(projectDir, { recursive: true });
  write(".modu/project.json", JSON.stringify({ version: 1, id: "pkg-demo", title: "打包演示", features: ["pages"], auth: "none", readOnly: true }, null, 2));
  write(".modu/specs/home.json", JSON.stringify(invalidSpec ? { ...spec, elements: { root: { type: "NotAMaterial" } } } : spec, null, 2));
  write(".modu/menus.json", "[]\n");
  write(".modu/seeds/items.json", "[]\n");
  write(".modu/templates/print.html", "<p>t</p>\n");
  write(".modu/logic/functions.json", "[]\n");
  write(".modu/datasources.json", JSON.stringify([{ id: "trend", kind: "jsondir", label: "趋势", readOnly: true, files: ["reports/a.json"] }], null, 2));
  write("reports/a.json", "[{\"a\":1}]\n");
  // 开发期/运行态文件：全部不应进包
  write(".modu/tests/pages/home.test.json", "{}\n");
  write(".modu/proposals/changes/c1.json", "{}\n");
  write(".modu/audit/admin.jsonl", "{}\n");
  write(".modu/attachments/a.bin", "x");
  write(".modu/.data/app/PG_VERSION", "18\n");
  write(".modu/.backup/b.json", "{}\n");
  write(".modu/.release/dist/index.html", "<html></html>\n");
  write(".modu/logs/app.log", "log\n");
  write(".modu/mcp/state.json", "{}\n");
  write(".modu/workitems/w1.json", "{}\n");
  write(".modu/apps.json", "{}\n");
  write(".modu/envs.json", JSON.stringify({ version: 1, envs: [{ name: "uat", dir: "/tmp/uat", appId: "uat", createdAt: new Date(0).toISOString() }] }, null, 2));
  write(".modu/releases.json", "{}\n");
  write(".modu/ai.json", "{\"apiKeyRef\":\"X\"}\n");
  write(".modu/demo-login.json", "{}\n");
  write(".modu/apps.state.json", "{}\n");
  write(".modu/scheduler.lock", "lock\n");
  write(".modu/.data.lock", "lock\n");
  write(".modu/junk.map", "map\n");
  write(".modu/.DS_Store", "x");
  write("README.md", "# dev doc\n");
  write("business.md", "# dev doc\n");
  write("packs/shop.core/pack.json", "{}\n");
  write("node_modules/x/index.js", "x");
  write("node_modules/.bin/x.map", "x");
}

try {
  console.log("mesa package 契约");
  writeProject();
  const packaged = run([path.join(root, "scripts", "modu.mjs"), "package", "--project", projectDir, "--json"]);
  const result = packaged.status === 0 ? JSON.parse(packaged.stdout) : null;
  check("合格项目：打包成功（--json 单文档）", packaged.status === 0 && result?.ok === true, packaged.stderr || packaged.stdout);
  const outDir = path.join(projectDir, "target");
  check("缺省输出到 <项目>/target/", result?.out === outDir && existsSync(outDir), result?.out);

  const has = (rel) => existsSync(path.join(outDir, rel));
  check("包含运行期配置", has(".modu/project.json") && has(".modu/specs/home.json") && has(".modu/menus.json") && has(".modu/seeds/items.json") && has(".modu/templates/print.html") && has(".modu/logic/functions.json"));
  check("包含 jsondir 数据文件", has("reports/a.json"));
  check("包含打包清单", has("mesa-package.json") && JSON.parse(readFileSync(path.join(outDir, "mesa-package.json"), "utf8")).id === "pkg-demo");

  const excluded = [
    ".modu/tests", ".modu/proposals", ".modu/audit", ".modu/attachments", ".modu/.data", ".modu/.backup",
    ".modu/.release", ".modu/logs", ".modu/mcp", ".modu/workitems", ".modu/apps.json", ".modu/envs.json",
    ".modu/releases.json", ".modu/ai.json", ".modu/demo-login.json", ".modu/apps.state.json",
    ".modu/scheduler.lock", ".modu/.data.lock", ".modu/junk.map", ".modu/.DS_Store",
    "README.md", "business.md", "packs", "node_modules", "target/.modu/.data",
  ];
  const leaked = excluded.filter(has);
  check(`排除开发期/运行态文件（${excluded.length} 项）`, leaked.length === 0, leaked);
  check("不递归包进 target 自身", !has("target/target") && !has("target/.modu/target"));

  const checked = run([path.join(root, "scripts", "modu.mjs"), "check", "--project", outDir]);
  check("产物自身通过 mesa check", checked.status === 0, checked.stdout.slice(-160) + checked.stderr.slice(-160));

  // 重复打包清旧残留
  write("target/stale.txt", "stale\n");
  const second = run([path.join(root, "scripts", "modu.mjs"), "package", "--project", projectDir, "--json"]);
  check("重复打包清掉旧残留", second.status === 0 && !has("stale.txt"), second.stderr);

  // 非法 spec 拒绝，且不破坏已有产物
  writeProject(true);
  const rejected = run([path.join(root, "scripts", "modu.mjs"), "package", "--project", projectDir, "--json"]);
  const rejectedJson = rejected.status === 0 ? {} : JSON.parse(rejected.stdout);
  check("非法 spec 拒绝打包（铁律 4）", rejected.status !== 0 && rejectedJson.ok === false && Array.isArray(rejectedJson.errors) && rejectedJson.errors.length > 0, rejected.stdout);

  // --out 护栏
  writeProject();
  const guarded = run([path.join(root, "scripts", "modu.mjs"), "package", "--project", projectDir, "--out", projectDir, "--json"]);
  check("--out 指向项目目录被拒绝", guarded.status !== 0 && existsSync(path.join(projectDir, ".modu", "project.json")), guarded.stderr);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nmesa package 契约：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
