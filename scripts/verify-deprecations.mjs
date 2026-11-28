#!/usr/bin/env node
/** 弃用登记门禁：platform/deprecations.json 形状 + capability/replacement 引用 + 时间顺序。 */
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const registry = JSON.parse(readFileSync(path.join(root, "platform", "deprecations.json"), "utf8"));
const catalog = JSON.parse(readFileSync(path.join(root, "platform", "catalog.json"), "utf8"));
const ids = new Set((catalog.capabilities ?? []).map((item) => item.id));
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
check("弃用登记：version=1 且 entries 是数组", registry.version === 1 && Array.isArray(registry.entries), registry);
const seen = new Set();
const problems = [];
for (const entry of registry.entries ?? []) {
  if (!entry || typeof entry !== "object") { problems.push("条目必须是对象"); continue; }
  if (typeof entry.id !== "string" || entry.id === "") problems.push("缺 id");
  else if (seen.has(entry.id)) problems.push(`id 重复：${entry.id}`);
  else seen.add(entry.id);
  if (!ids.has(entry.capability)) problems.push(`${entry.id}: capability 不存在：${entry.capability}`);
  if (entry.replacement !== undefined && !ids.has(entry.replacement)) problems.push(`${entry.id}: replacement 不存在：${entry.replacement}`);
  if (typeof entry.deprecatedAt !== "string" || Number.isNaN(Date.parse(entry.deprecatedAt))) problems.push(`${entry.id}: deprecatedAt 非法`);
  if (entry.removeAfter !== undefined && (typeof entry.removeAfter !== "string" || Number.isNaN(Date.parse(entry.removeAfter)))) problems.push(`${entry.id}: removeAfter 非法`);
  if (entry.deprecatedAt && entry.removeAfter && Date.parse(entry.removeAfter) < Date.parse(entry.deprecatedAt)) problems.push(`${entry.id}: removeAfter 早于 deprecatedAt`);
}
check("弃用登记：引用/时间/唯一性", problems.length === 0, problems);
console.log(`\n弃用登记：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
