#!/usr/bin/env node
/** 绑定槽位目录门禁：platform/bindings.json 必须与真实注册表派生结果一致。 */
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const { exportBindings } = await import(`${root}/packages/core/src/bindings/registry.ts`);
const expected = exportBindings();
const actual = JSON.parse(readFileSync(path.join(root, "platform", "bindings.json"), "utf8"));
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
check("bindings.json 版本为 1", actual.version === 1, actual.version);
check("bindings.json 与真实注册表一致", JSON.stringify(actual) === JSON.stringify(expected), "运行 modu bindings export --out platform/bindings.json 重新生成");
check("槽位非空且含 material/action/datasource-kind", actual.descriptors.length > 0 && ["material", "action", "datasource-kind"].every((slot) => actual.descriptors.some((item) => item.slot === slot)), actual.descriptors.map((item) => item.slot));
check("descriptorSchema：版本/必填字段齐备", actual.schemaVersion === 1 && Array.isArray(actual.descriptorSchema?.required) && ["slot", "id", "title", "source"].every((key) => actual.descriptorSchema.required.includes(key)), actual.descriptorSchema);
check("descriptorSchema：每条 descriptor 必填字段在场", actual.descriptors.every((item) => ["slot", "id", "title", "source"].every((key) => typeof item[key] === "string" && item[key] !== "")), actual.descriptors.slice(0, 2));
console.log(`\n绑定槽位目录：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
