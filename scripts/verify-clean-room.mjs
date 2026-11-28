#!/usr/bin/env node
/**
 * Clean-room 验收（P4）：空目录 modu new → pack validate → modu check。
 * 数据包安装生命周期在 MESA Pro；base 只验证格式与项目骨架。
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
    const output = execFileSync(process.execPath, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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

  const validated = JSON.parse(run([path.join(root, "scripts/modu.mjs"), "pack", "validate", packDir, "--json"]).output);
  check("pack validate：包格式/贡献文件合法", validated.ok === true && validated.files.length === 3, validated);

  const checked = run([path.join(root, "scripts/modu.mjs"), "check", "--project", projectDir]);
  check("modu check：项目骨架自检通过", checked.ok && checked.output.includes("modu check：全部通过"));

  const rejected = run([path.join(root, "scripts/modu.mjs"), "pack", "apply", packDir, "--project", projectDir], false);
  check("pack apply：base 明确指向 MESA Pro", rejected.ok === false && rejected.output.includes("MESA Pro"));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nclean-room v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
