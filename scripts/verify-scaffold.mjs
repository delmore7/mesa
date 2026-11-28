#!/usr/bin/env node
/** modu scaffold 门禁：模型 label/ui → list-detail 页面。 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-scaffold-"));
const projectDir = path.join(tmp, "demo");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ id: "demo", title: "Demo" }));
writeFileSync(path.join(projectDir, ".modu", "models.json"), JSON.stringify([
  { version: 1, id: "task", table: "modu_app.tasks", title: "任务", columns: [
    { name: "title", type: "string", required: true, label: "任务标题", ui: { placeholder: "请输入任务标题" } },
    { name: "status", type: "string", enumValues: ["todo", "done"], label: "状态", ui: { widget: "select" } },
    { name: "due_at", type: "date", label: "截止日期", ui: { widget: "date" } },
    { name: "attachment", type: "file", label: "附件" },
    { name: "project_id", type: "uuid", label: "项目" },
  ], relations: [{ column: "project_id", references: { model: "project", column: "id" }, labelField: "name" }] },
  { version: 1, id: "project", table: "modu_app.projects", title: "项目", columns: [{ name: "name", type: "string", label: "名称" }] },
]));
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}

try {
  const output = execFileSync(process.execPath, [path.join(root, "scripts", "modu.mjs"), "scaffold", "--project", projectDir, "--model", "task", "--id", "task-page", "--json"], { encoding: "utf8" });
  const result = JSON.parse(output);
  const spec = result.spec;
  const form = spec.elements?.editForm?.props?.fields ?? [];
  const titleField = form.find((field) => field.name === "title");
  const statusField = form.find((field) => field.name === "status");
  const fileField = form.find((field) => field.name === "attachment");
  const relationField = form.find((field) => field.name === "project_id");
  check("scaffold：生成页面文件", result.ok === true && existsSync(path.join(projectDir, ".modu", "specs", "task-page.json")), result);
  check("scaffold：label 自动消费", titleField?.label === "任务标题" && titleField?.required === true, titleField);
  check("scaffold：ui.placeholder/widget 自动消费", titleField?.placeholder === "请输入任务标题" && statusField?.type === "select", { titleField, statusField });
  check("scaffold：file 字段类型透传", fileField?.type === "file", fileField);
  check("scaffold：relation 元数据透传", relationField?.type === "relation" && relationField?.relation?.resource === "modu_app.projects" && relationField?.relation?.labelField === "name", relationField);
  const { loadCore } = await import(path.join(root, "scripts", "core-loader.mjs"));
  await loadCore("spec/contracts/index.ts");
  const { validateSpec } = await loadCore("spec/catalog.ts");
  const verdict = validateSpec(spec);
  check("scaffold：生成 spec 通过 catalog 校验", verdict.errors.length === 0, verdict.errors);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nmodu scaffold：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
