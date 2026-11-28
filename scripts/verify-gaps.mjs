#!/usr/bin/env node
/**
 * 零代码 P0：能力目录 + 缺口台账的静态门禁。
 *
 * 为什么需要：`platform/catalog.json` 与 `platform/gaps.json` 是平台产品化的
 * 机器可读底座（MCP list_capabilities / roadmap 排序 / clean-room 验收共用）。
 * 没有消费点的台账会退化成第二份愿望清单——本门禁就是最小消费点：
 *   - 目录条目合法、证据文件存在、missing/partial 必须写限制；
 *   - 缺口条目合法、引用真实能力、来源文件存在；
 *   - 双向对齐：目录里的 gap 必须存在；每个 missing 能力至少有一个 open gap。
 *
 * 不做：不执行应用代码、不判断“主张是否完整成立”（那是 verify:* 测试的活）。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
let failed = 0;
const lines = [];

function readJson(rel) {
  return JSON.parse(readFileSync(path.join(root, rel), "utf8"));
}
function check(name, ok, details = []) {
  if (ok) {
    lines.push(`✓ ${name}`);
  } else {
    failed += 1;
    lines.push(`✗ ${name}`);
    for (const detail of details.slice(0, 20)) lines.push(`    - ${detail}`);
  }
}
function existsFile(rel) {
  return existsSync(path.join(root, String(rel).split("#")[0]));
}
function isDate(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

const catalog = readJson("platform/catalog.json");
const ledger = readJson("platform/gaps.json");
const caps = Array.isArray(catalog.capabilities) ? catalog.capabilities : [];
const gaps = Array.isArray(ledger.gaps) ? ledger.gaps : [];

const kinds = new Set(catalog.kinds ?? []);
const statuses = new Set(catalog.statuses ?? []);
const layers = new Set(catalog.layers ?? []);
const gapStatuses = new Set(["open", "accepted", "delivered", "rejected"]);
const ID_RE = /^[a-z][a-z0-9_.-]+$/;
const GAP_RE = /^gap-\d{8}-[a-z0-9-]+$/;

check("catalog 顶层形状", catalog.version === 1 && isDate(catalog.updatedAt) && caps.length > 0, [
  `version=${catalog.version} updatedAt=${catalog.updatedAt} capabilities=${caps.length}`,
]);
check("gaps 顶层形状", ledger.version === 1 && isDate(ledger.updatedAt) && gaps.length > 0, [
  `version=${ledger.version} updatedAt=${ledger.updatedAt} gaps=${gaps.length}`,
]);

const capIds = new Set();
for (const cap of caps) {
  const at = `catalog:${cap.id ?? "?"}`;
  const errs = [];
  if (!ID_RE.test(String(cap.id ?? ""))) errs.push(`${at} id 非法`);
  if (capIds.has(cap.id)) errs.push(`${at} id 重复`);
  capIds.add(cap.id);
  if (!kinds.has(cap.kind)) errs.push(`${at} kind 非法：${cap.kind}`);
  if (!statuses.has(cap.status)) errs.push(`${at} status 非法：${cap.status}`);
  if (!layers.has(cap.layer)) errs.push(`${at} layer 非法：${cap.layer}`);
  if (!cap.title) errs.push(`${at} 缺 title`);
  if (!Array.isArray(cap.evidence) || cap.evidence.length === 0) errs.push(`${at} 缺 evidence`);
  for (const evidence of cap.evidence ?? []) if (!existsFile(evidence)) errs.push(`${at} evidence 不存在：${evidence}`);
  if (["missing", "partial"].includes(cap.status) && (!Array.isArray(cap.limitations) || cap.limitations.length === 0)) {
    errs.push(`${at} ${cap.status} 必须写 limitations`);
  }
  check(at, errs.length === 0, errs);
}

const gapIds = new Set();
for (const gap of gaps) {
  const at = `gap:${gap.id ?? "?"}`;
  const errs = [];
  if (!GAP_RE.test(String(gap.id ?? ""))) errs.push(`${at} id 非法`);
  if (gapIds.has(gap.id)) errs.push(`${at} id 重复`);
  gapIds.add(gap.id);
  for (const key of ["title", "app", "requirement", "capability", "source"]) {
    if (!gap[key]) errs.push(`${at} 缺 ${key}`);
  }
  if (!layers.has(gap.layer)) errs.push(`${at} layer 非法：${gap.layer}`);
  if (!gapStatuses.has(gap.status)) errs.push(`${at} status 非法：${gap.status}`);
  if (!Number.isInteger(gap.frequency) || gap.frequency < 1 || gap.frequency > 5) errs.push(`${at} frequency 必须是 1..5 整数`);
  if (!Array.isArray(gap.impact) || gap.impact.length === 0) errs.push(`${at} 缺 impact`);
  if (!existsFile(gap.source)) errs.push(`${at} source 不存在：${gap.source}`);
  if (["open", "accepted"].includes(gap.status) && !gap.workaround) errs.push(`${at} 未关闭必须写 workaround`);
  if (gap.status === "delivered" && !gap.deliveredBy) errs.push(`${at} delivered 必须写 deliveredBy`);
  if (gap.capability && !capIds.has(gap.capability)) errs.push(`${at} 引用未知能力：${gap.capability}`);
  check(at, errs.length === 0, errs);
}

// 目录 → 缺口：写进目录的 gap 必须存在
const dangling = caps
  .filter((cap) => cap.gap && !gapIds.has(cap.gap))
  .map((cap) => `${cap.id} → ${cap.gap}`);
check("catalog.gap 指向真实缺口", dangling.length === 0, dangling);

// 缺口 → 目录：已关闭缺口引用的能力必须存在（上面已查），并给 missing 能力一个 open 缺口
const openByCap = new Set(gaps.filter((gap) => ["open", "accepted"].includes(gap.status)).map((gap) => gap.capability));
const uncovered = caps
  .filter((cap) => cap.status === "missing" && !openByCap.has(cap.id))
  .map((cap) => cap.id);
check("每个 missing 能力至少有一个 open 缺口", uncovered.length === 0, uncovered);

const byStatus = Object.fromEntries([...gapStatuses].map((status) => [status, gaps.filter((gap) => gap.status === status).length]));
const byKind = Object.fromEntries([...kinds].map((kind) => [kind, caps.filter((cap) => cap.kind === kind).length]));
lines.push("");
lines.push(`catalog：${caps.length} 条 · ${Object.entries(byKind).map(([k, v]) => `${k}=${v}`).join(" ")}`);
lines.push(`gaps：${gaps.length} 条 · ${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join(" ")}`);

console.log(lines.join("\n"));
if (failed > 0) {
  console.error(`\n✗ 能力目录/缺口台账 ${failed} 处不合法`);
  process.exitCode = 1;
} else {
  console.log("\n✓ 能力目录与缺口台账一致");
}
