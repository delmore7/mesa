#!/usr/bin/env node
/** 版次裁剪门禁：MODU_FEATURES 白名单只注册允许的 feature，其余记 disabled。 */
import { execFileSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
if (process.argv.includes("--probe")) {
  // 2026-11-18（L145）builtin 拆分：community 3 条在 builtin.ts，enterprise 11 条在
  // builtin-enterprise.ts（构建期才按 BUILD_EDITION 注册）。probe 测的是 registry
  // 白名单机制本身，源码态把两份声明都注册满再裁。
  await import(path.join(root, "packages/core/src/features/builtin.ts"));
  await import(path.join(root, "packages/core/src/features/builtin-enterprise.ts"));
  const registry = await import(path.join(root, "packages/core/src/features/registry.ts"));
  console.log(JSON.stringify({ features: registry.listFeatures().map((item) => item.id), systemDisabled: registry.isFeatureDisabled("system") }));
  process.exit(0);
}
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
const probe = JSON.parse(execFileSync(process.execPath, [process.argv[1], "--probe"], { encoding: "utf8", env: { ...process.env, MODU_FEATURES: "dashboard" } }));
check("版次白名单：只注册 dashboard", probe.features.includes("dashboard") && !probe.features.includes("system"), probe);
check("版次白名单：被裁 feature 标记 disabled", probe.systemDisabled === true, probe);
const all = JSON.parse(execFileSync(process.execPath, [process.argv[1], "--probe"], { encoding: "utf8", env: { ...process.env, MODU_FEATURES: "" } }));
check("MODU_FEATURES 空串 = 全部裁掉", all.features.length === 0 && all.systemDisabled === true, all);
console.log(`\n版次裁剪：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
