#!/usr/bin/env node
/**
 * 零代码指标门禁（roadmap §2.3 / §9.6 / 任务卡 O）。
 *
 * 判定口径（全部机器可读，零网络）：
 *  - ZCR = (C0+C1)/N、EIR = (C2+C3)/N：每应用 `.modu/metrics.json` 显式需求清单（作者声明、可 diff）；
 *  - PTR = 使用至少一个共享包的应用 / 全部应用（`.modu/packs.lock.json` 的 packs 非空）；
 *  - GCR：`platform/gaps.json` 的 delivered 按层计数——strict 只算 C4 层新原语面，
 *    broad 算全部通用件（C0/C1/C4）；阈值只对 broad 生效（§2.3 修订口径）；
 *  - C5：需求声明出现 C5 → 直接失败（C5 必须走提案，不允许应用侧内核改动）。
 *
 * 防漂移（任务卡 O1 的 R2）：
 *  - C2 条目必须能指到真实 `.modu/scripts/*.js`；
 *  - C3 条目必须能指到真实 `integrations.json`；
 *  - N 不得少于该应用 spec 页数（每条需求至少覆盖页面，防「少报需求」刷 ZCR）。
 *
 * 用法：node scripts/verify-zcr.mjs [--json]
 * 退出码：0 全绿（PTR 未达标时按 warnings 输出，O2 完成后把 PTR_ENFORCE 置 true 升为失败）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const asJson = argv.includes("--json");

/** O2（四域打包自铺底）已完成（2026-11-18）：PTR 未达标按失败处理 */
const PTR_ENFORCE = true;
const TARGETS = { zcr: 0.85, eir: 0.15, ptr: 0.5, gcrBroad: 0.7 };

const errors = [];
const warnings = [];
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const isFile = (file) => existsSync(file) && statSync(file).isFile();

// ---------------------------------------------------------------- 应用扫描
const examplesDir = path.join(root, "examples");
const appDirs = readdirSync(examplesDir)
  .map((name) => path.join(examplesDir, name))
  // `*-uat` 是同一应用的 UAT 环境副本（§2.7④），不是独立应用——不进 PTR 分母
  .filter((dir) => !path.basename(dir).endsWith("-uat"))
  .filter((dir) => statSync(dir).isDirectory() && isFile(path.join(dir, ".modu", "project.json")))
  .sort();

const LAYERS = new Set(["C0", "C1", "C2", "C3"]);

function appMetrics(appDir) {
  const name = path.basename(appDir);
  const modu = path.join(appDir, ".modu");
  const packsLock = path.join(modu, "packs.lock.json");
  const packs = isFile(packsLock) ? Object.keys(readJson(packsLock).packs ?? {}) : [];
  const specsDir = path.join(modu, "specs");
  const specs = existsSync(specsDir) && statSync(specsDir).isDirectory() ? readdirSync(specsDir).filter((file) => file.endsWith(".json")).length : 0;
  const metricsFile = path.join(modu, "metrics.json");
  if (!isFile(metricsFile)) return { name, declared: false, packs, specs, N: 0, counts: { C0: 0, C1: 0, C2: 0, C3: 0 } };

  let raw;
  try {
    raw = readJson(metricsFile);
  } catch (error) {
    errors.push(`${name}: metrics.json 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`);
    return { name, declared: true, packs, specs, N: 0, counts: { C0: 0, C1: 0, C2: 0, C3: 0 } };
  }
  const list = Array.isArray(raw?.requirements) ? raw.requirements : [];
  if (raw?.version !== 1) errors.push(`${name}: metrics.json version 必须是 1`);
  if (list.length === 0) errors.push(`${name}: metrics.json 没有 requirements`);
  const ids = new Set();
  const counts = { C0: 0, C1: 0, C2: 0, C3: 0 };
  for (const [index, item] of list.entries()) {
    const at = `${name}.requirements[${index}]`;
    const id = typeof item?.id === "string" ? item.id : "";
    if (!id) errors.push(`${at}: 缺 id`);
    else if (ids.has(id)) errors.push(`${at}: id 重复（${id}）`);
    ids.add(id);
    const layer = item?.layer;
    if (layer === "C5") errors.push(`${at}: C5 不允许（内核改动必须走提案，不许应用侧声明）`);
    else if (!LAYERS.has(layer)) errors.push(`${at}: layer 必须是 C0/C1/C2/C3，当前 ${String(layer)}`);
    else {
      counts[layer] += 1;
      if ((layer === "C2" || layer === "C3") && (typeof item?.reason !== "string" || item.reason.trim() === "")) {
        errors.push(`${at}: ${layer} 条目必须写 reason（有预算的例外，§2.5）`);
      }
    }
  }
  // 防漂移：C2/C3 必须能指到真实工件
  if (counts.C2 > 0) {
    const scriptsDir = path.join(modu, "scripts");
    const hasScript = existsSync(scriptsDir) && readdirSync(scriptsDir).some((file) => file.endsWith(".js"));
    if (!hasScript) errors.push(`${name}: 声明了 C2（项目脚本）但 .modu/scripts/*.js 不存在`);
  }
  if (counts.C3 > 0) {
    const integrations = path.join(modu, "integrations.json");
    if (!isFile(integrations) || readJson(integrations).length === 0) {
      errors.push(`${name}: 声明了 C3（外部服务）但 integrations.json 不存在或为空`);
    }
  }
  const N = list.length;
  if (N < specs) errors.push(`${name}: 需求条目 ${N} 少于 spec 页数 ${specs}（每条需求至少覆盖一个页面，防少报刷 ZCR）`);
  return { name, declared: true, packs, specs, N, counts };
}

const apps = appDirs.map(appMetrics);

// ---------------------------------------------------------------- 汇总
const declared = apps.filter((app) => app.declared);
const totals = declared.reduce(
  (acc, app) => {
    acc.N += app.N;
    for (const layer of ["C0", "C1", "C2", "C3"]) acc[layer] += app.counts[layer];
    return acc;
  },
  { N: 0, C0: 0, C1: 0, C2: 0, C3: 0 },
);
const zcr = totals.N > 0 ? (totals.C0 + totals.C1) / totals.N : 0;
const eir = totals.N > 0 ? (totals.C2 + totals.C3) / totals.N : 0;
const withPack = apps.filter((app) => app.packs.length > 0).length;
const ptr = apps.length > 0 ? withPack / apps.length : 0;

// GCR：读缺口台账（不另建台账）
const gaps = readJson(path.join(root, "platform", "gaps.json")).gaps ?? [];
const delivered = gaps.filter((gap) => gap.status === "delivered");
const strictClosed = delivered.filter((gap) => gap.layer === "C4").length;
const broadClosed = delivered.filter((gap) => ["C0", "C1", "C4"].includes(gap.layer)).length;
const gcrStrict = delivered.length > 0 ? strictClosed / delivered.length : 0;
const gcrBroad = delivered.length > 0 ? broadClosed / delivered.length : 0;

// ---------------------------------------------------------------- 阈值
if (declared.length === 0) errors.push("没有任何应用声明 metrics.json（先铺 examples/{approval,pm,shop}）");
if (totals.N > 0 && zcr < TARGETS.zcr) errors.push(`ZCR ${(zcr * 100).toFixed(0)}% 低于目标 ${TARGETS.zcr * 100}%`);
if (totals.N > 0 && eir > TARGETS.eir) errors.push(`EIR ${(eir * 100).toFixed(0)}% 高于上限 ${TARGETS.eir * 100}%`);
if (gcrBroad < TARGETS.gcrBroad) errors.push(`GCR(broad) ${(gcrBroad * 100).toFixed(0)}% 低于目标 ${TARGETS.gcrBroad * 100}%`);
if (ptr < TARGETS.ptr) {
  const message = `PTR ${(ptr * 100).toFixed(0)}%（${withPack}/${apps.length}）低于目标 ${TARGETS.ptr * 100}%——任务卡 O2 的三域打包未完成`;
  if (PTR_ENFORCE) errors.push(message);
  else warnings.push(`${message}（警告级：O2 完成后置 PTR_ENFORCE=true 升为失败）`);
}

const result = {
  ok: errors.length === 0,
  totals: {
    ZCR: Number(zcr.toFixed(3)),
    EIR: Number(eir.toFixed(3)),
    PTR: Number(ptr.toFixed(3)),
    "GCR.strict": Number(gcrStrict.toFixed(3)),
    "GCR.broad": Number(gcrBroad.toFixed(3)),
    N: totals.N,
    layers: { C0: totals.C0, C1: totals.C1, C2: totals.C2, C3: totals.C3 },
    apps: apps.length,
    appsWithPack: withPack,
    gaps: { delivered: delivered.length, strictC4: strictClosed, broad: broadClosed },
  },
  apps: apps.map((app) => ({
    name: app.name,
    declared: app.declared,
    N: app.N,
    ...app.counts,
    packs: app.packs.length,
    specs: app.specs,
  })),
  targets: TARGETS,
  warnings,
  errors,
};

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`ZCR ${(zcr * 100).toFixed(0)}%（C0 ${totals.C0} · C1 ${totals.C1} / N ${totals.N}，${declared.length} 个申报应用）`);
  console.log(`EIR ${(eir * 100).toFixed(0)}% · GCR strict ${(gcrStrict * 100).toFixed(0)}% / broad ${(gcrBroad * 100).toFixed(0)}% · PTR ${(ptr * 100).toFixed(0)}%（${withPack}/${apps.length} 有包）`);
  for (const app of result.apps) {
    console.log(`  ${app.declared ? "·" : "○"} ${app.name.padEnd(16)} N=${String(app.N).padStart(2)} C0=${app.counts?.C0 ?? app.C0} C1=${app.counts?.C1 ?? app.C1} C2=${app.counts?.C2 ?? app.C2} C3=${app.counts?.C3 ?? app.C3} packs=${app.packs} specs=${app.specs}`);
  }
  for (const warning of warnings) console.log(`  · 警告：${warning}`);
  for (const error of errors) console.log(`  ✗ ${error}`);
  console.log(errors.length === 0 ? "\n✓ 零代码指标门禁通过" : `\n✗ 零代码指标门禁 ${errors.length} 处失败`);
}

if (errors.length > 0) process.exitCode = 1;
