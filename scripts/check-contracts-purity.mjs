#!/usr/bin/env node
/**
 * Contracts purity gate: `packages/contracts` must stay free of platform/runtime dependencies.
 * Every import in the package must be relative (the package owns its source), so it can be
 * consumed by the base and MESA Pro without pulling React/PGlite/casbin/server code.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const contractsSrc = path.join(root, "packages", "contracts", "src");
const importRe = /\bfrom\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
// license 校验需要标准 Node crypto/buffer；除此之外 contracts 不引平台/运行时依赖。
const NODE_ALLOWED = new Set(["node:crypto", "node:buffer"]);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const files = walk(contractsSrc);
const violations = [];
for (const file of files) {
  const rel = path.relative(root, file);
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(importRe)) {
    const specifier = match[1] ?? match[2];
    if (!specifier) continue;
    if (specifier.startsWith("node:")) {
      if (!NODE_ALLOWED.has(specifier)) violations.push(`${rel}: 非允许的 Node 内置 "${specifier}"`);
      continue;
    }
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
      violations.push(`${rel}: 非相对 import "${specifier}"`);
    }
  }
}
if (violations.length > 0) {
  console.error(`✗ contracts purity: ${violations.length} 处违规`);
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}
console.log(`✓ contracts purity: ${files.length} 个源文件，相对 import + 允许的 node:crypto/node:buffer`);
