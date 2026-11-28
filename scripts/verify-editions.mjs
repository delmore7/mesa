#!/usr/bin/env node
/** 版次清单门禁：community/enterprise 的 feature 必须真实存在、无重复、community ⊆ enterprise。 */
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const editions = JSON.parse(readFileSync(path.join(root, "platform", "editions.json"), "utf8"));
const { KNOWN_FEATURES } = await import(path.join(root, "packages/core/src/features/builtin.ts"));
const known = new Set(KNOWN_FEATURES);
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
const entries = Object.entries(editions.editions ?? {});
const invalid = entries.flatMap(([id, edition]) => (edition.features ?? []).filter((feature) => !known.has(feature)).map((feature) => `${id}:${feature}`));
check("版次 feature 都在 KNOWN_FEATURES", invalid.length === 0, invalid);
const duplicates = entries.flatMap(([id, edition]) => { const list = edition.features ?? []; return list.filter((f, i) => list.indexOf(f) !== i).map((f) => `${id}:${f}`); });
check("版次 feature 不重复", duplicates.length === 0, duplicates);
const community = new Set(editions.editions?.community?.features ?? []);
const enterprise = new Set(editions.editions?.enterprise?.features ?? []);
check("community ⊆ enterprise", [...community].every((feature) => enterprise.has(feature)), [...community].filter((feature) => !enterprise.has(feature)));
check("版次非空且含 enterprise", entries.length >= 2 && enterprise.size > 0, entries.map(([id]) => id));
console.log(`\n版次清单：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
