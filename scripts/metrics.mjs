#!/usr/bin/env node
/** P6 指标快照：能力目录/缺口/claims 汇总（可重复生成；verify:metrics 对拍）。 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const catalog = JSON.parse(readFileSync(path.join(root, "platform", "catalog.json"), "utf8"));
const gaps = JSON.parse(readFileSync(path.join(root, "platform", "gaps.json"), "utf8"));
const claims = JSON.parse(readFileSync(path.join(root, "platform", "claims.json"), "utf8"));
const countBy = (items, key) => items.reduce((acc, item) => {
  const value = String(item[key] ?? "unknown");
  acc[value] = (acc[value] ?? 0) + 1;
  return acc;
}, {});
const capabilities = catalog.capabilities ?? [];
const gapList = gaps.gaps ?? [];
const claimList = claims.claims ?? [];
const metrics = {
  version: 1,
  updatedAt: new Date().toISOString().slice(0, 10),
  capabilities: { total: capabilities.length, byStatus: countBy(capabilities, "status"), byKind: countBy(capabilities, "kind") },
  gaps: { total: gapList.length, byStatus: countBy(gapList, "status"), open: gapList.filter((gap) => gap.status === "open").length },
  claims: { total: claimList.length },
  proxy: {
    availableRatio: capabilities.length === 0 ? 0 : Number(((capabilities.filter((c) => c.status === "available").length / capabilities.length) * 100).toFixed(1)),
    gapDeliveryRatio: gapList.length === 0 ? 0 : Number(((gapList.filter((g) => g.status === "delivered").length / gapList.length) * 100).toFixed(1)),
  },
};
const out = path.join(root, "platform", "metrics.json");
if (process.argv.includes("--check")) {
  const existing = JSON.parse(readFileSync(out, "utf8"));
  const problems = [];
  if (existing.capabilities?.total !== metrics.capabilities.total) problems.push("capabilities.total");
  if (existing.gaps?.open !== metrics.gaps.open) problems.push("gaps.open");
  if (existing.claims?.total !== metrics.claims.total) problems.push("claims.total");
  if (problems.length > 0) { console.error(`✗ metrics 漂移：${problems.join("、")}（重跑 node scripts/metrics.mjs）`); process.exit(1); }
  console.log("✓ metrics 与目录一致");
  process.exit(0);
}
writeFileSync(out, `${JSON.stringify(metrics, null, 2)}\n`);
console.log(`✓ 指标快照 → ${path.relative(root, out)}（能力 ${metrics.capabilities.total}，open ${metrics.gaps.open}，claims ${metrics.claims.total}）`);
