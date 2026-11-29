#!/usr/bin/env node
/**
 * 评测任务集运行器（B4 / harness.md §4）：`node scripts/eval-run.mjs [--json]`
 *
 * 任务集 = `eval/tasks/*.json`；每任务对真实项目跑**既有门禁**（v1 只收 `check`）——
 * 评测层不造第二套判定（产出过与人类相同的门禁）。任一任务非零退出 → 红；
 * 「同一任务集上结果质量不退化」= 任务集全绿，任务集本身进 git（改动留痕）。
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = process.argv.includes("--json");
const tasksDir = path.join(root, "eval", "tasks");

const tasks = readdirSync(tasksDir)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => ({ file, ...JSON.parse(readFileSync(path.join(tasksDir, file), "utf8")) }));

const results = [];
for (const task of tasks) {
  const projectDir = path.resolve(root, task.project);
  let ok = true;
  let detail = "";
  for (const check of task.checks) {
    if (check !== "check") {
      ok = false;
      detail = `未知检查项：${check}（v1 只收 check）`;
      break;
    }
    try {
      execFileSync(process.execPath, ["--no-warnings", path.join(root, "modu-server/src/cli.ts"), "check", "--project", projectDir], {
        encoding: "utf8",
        timeout: 120_000,
        stdio: ["ignore", "pipe", "pipe"],
        // 评测语料含授权面（contributes / signed）：评测跑在 Pro 等价授权下
        env: { ...process.env, MODU_ENTITLEMENT_TIER: "pro" },
      });
    } catch (error) {
      ok = false;
      detail = `${String(error.stdout ?? "")}${String(error.stderr ?? "")}`.split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300);
    }
  }
  results.push({ id: task.id, project: task.project, ok, ...(detail ? { detail } : {}) });
}

const passed = results.filter((item) => item.ok).length;
const failed = results.length - passed;
if (json) {
  console.log(JSON.stringify({ ok: failed === 0, total: results.length, passed, failed, tasks: results }, null, 2));
} else {
  for (const item of results) console.log(`  ${item.ok ? "✓" : "✗"} ${item.id}（${item.project}）${item.detail ? ` -> ${item.detail}` : ""}`);
  console.log(`\n${failed === 0 ? "✓" : "✗"} 评测任务集：${passed}/${results.length} 通过`);
}
process.exit(failed === 0 ? 0 : 1);
