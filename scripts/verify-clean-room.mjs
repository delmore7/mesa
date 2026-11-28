#!/usr/bin/env node
/**
 * Clean-room 验收（P4）：空目录 modu new → pack apply → modu check → 幂等 apply。
 * 全程不碰仓库源码、不启动服务；验证「数据包 + 项目骨架」能独立成立。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-clean-"));
const projectDir = path.join(tmp, "demo");
const packDir = path.join(tmp, "pm.core");

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args, expectOk = true) {
  try {
    const output = execFileSync(process.execPath, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MODU_PACK_DEV: "1" } });
    return { ok: true, output };
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    if (expectOk) throw new Error(`命令失败：${args.join(" ")}\n${output}`);
    return { ok: false, output };
  }
}

try {
  console.log("clean-room v1");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, "models.json"), JSON.stringify([
    { version: 1, id: "task", table: "tasks", title: "任务", columns: [{ name: "title", type: "string", required: true }] },
  ], null, 2));
  writeFileSync(path.join(packDir, "commands.json"), JSON.stringify([
    { id: "task.create", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.tasks", values: { title: "$input.title" } }] },
  ], null, 2));
  writeFileSync(path.join(packDir, "task-list.json"), JSON.stringify({
    version: 2, id: "task-list", title: "任务", root: "root",
    elements: { root: { type: "Stack", props: { direction: "vertical" }, children: ["title"] }, title: { type: "Text", props: { text: "任务" } } },
  }, null, 2));
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({
    version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.0.0",
    contributions: { models: "models.json", commands: "commands.json", specs: ["task-list.json"] },
  }, null, 2));

  const version = JSON.parse(run([path.join(root, "scripts/modu.mjs"), "version", "--json"]).output);
  check("版本面：modu version 可读", version.ok === true && /^\d+\.\d+\.\d+$/.test(version.version), version);
  const created = run([path.join(root, "scripts/modu.mjs"), "new", projectDir, "--id", "demo", "--title", "Demo"]);
  check("modu new：空目录生成工程", created.ok && existsSync(path.join(projectDir, ".modu", "project.json")));

  const applied = run([path.join(root, "scripts/modu.mjs"), "pack", "apply", packDir, "--project", projectDir, "--json"]);
  const appliedJson = JSON.parse(applied.output);
  check("pack apply：物化模型/命令/页面", appliedJson.ok === true && existsSync(path.join(projectDir, ".modu", "models.json")) && existsSync(path.join(projectDir, ".modu", "specs", "task-list.json")), appliedJson);
  check("pack apply：写 lockfile", existsSync(path.join(projectDir, ".modu", "packs.lock.json")));

  const checked = run([path.join(root, "scripts/modu.mjs"), "check", "--project", projectDir]);
  check("modu check：交付态自检通过", checked.ok && checked.output.includes("modu check：全部通过"));

  const again = JSON.parse(run([path.join(root, "scripts/modu.mjs"), "pack", "apply", packDir, "--project", projectDir, "--json"]).output);
  check("pack apply：幂等（全部 skipped）", again.ok === true && again.written.length === 0 && again.skipped.length === 3, again);

  const plan = JSON.parse(run([path.join(root, "scripts/modu.mjs"), "pack", "plan", packDir, "--project", projectDir, "--json"]).output);
  check("pack plan：无差异全部 same", plan.ok === true && plan.changes.every((item) => item.action === "same"), plan);

  const lock = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
  check("lockfile：记录 pack 版本与文件 hash", lock.packs["pm.core"]?.packVersion === "1.0.0" && Object.keys(lock.packs["pm.core"].files).length === 3, lock);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nclean-room v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
