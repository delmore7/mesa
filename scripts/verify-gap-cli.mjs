#!/usr/bin/env node
/** modu gap CLI 门禁：项目缺口 list + report 聚合。 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-gap-cli-"));
const projectDir = path.join(tmp, "demo");
const gapsDir = path.join(projectDir, ".modu", "proposals", "gaps");
mkdirSync(gapsDir, { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ id: "gap-test", title: "缺口测试" }));
writeFileSync(path.join(gapsDir, "gap-a.json"), JSON.stringify({ version: 1, id: "gap-a", title: "A", problem: "p", proposal: "q", capability: "field.relation", layer: "C4", priority: "P1", status: "open" }));
writeFileSync(path.join(gapsDir, "gap-b.json"), JSON.stringify({ version: 1, id: "gap-b", title: "B", problem: "p", proposal: "q", capability: "view.map", layer: "C2", priority: "P2", status: "open" }));

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args) { return execFileSync(process.execPath, [path.join(root, "scripts", "modu.mjs"), ...args], { encoding: "utf8" }); }

try {
  const listed = JSON.parse(run(["gap", "list", "--project", projectDir, "--json"]));
  check("gap list：读到 2 条并按优先级排序", listed.ok === true && listed.count === 2 && listed.items[0]?.id === "gap-a", listed);
  const out = path.join(tmp, "report.json");
  const reported = JSON.parse(run(["gap", "report", "--project", projectDir, "--out", out, "--json"]));
  check("gap report：聚合 byLayer/byPriority", reported.ok === true && reported.report.byLayer.C4 === 1 && reported.report.byPriority.P1 === 1, reported);
  const saved = JSON.parse(readFileSync(out, "utf8"));
  check("gap report --out：落盘文件", saved.total === 2 && saved.byCapability["field.relation"] === 1, saved);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nmodu gap CLI：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
