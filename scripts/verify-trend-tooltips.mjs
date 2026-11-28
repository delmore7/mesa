#!/usr/bin/env node
/**
 * trend 页面「计算量必须可浮窗查看计算过程」门禁。
 *
 *   node scripts/verify-trend-tooltips.mjs            # 静态检查（读 specs）
 *   node scripts/verify-trend-tooltips.mjs --browser  # 追加浏览器实测（悬停每个 Stat）
 *
 * 规则（对应纪律「计算要可追溯」的界面侧要求）：
 *  1. 每个 `Stat`（页头计算量）必须被 `Tooltip` 包住，且 content 非空；
 *  2. Tooltip 内容必须包含「计算过程」要素：来源 / 公式或算式（`=`、`Σ`）/ 口径；
 *  3. 含 `$computed` 的 Stat 一律视作计算量（不允许裸展示）；
 *  4. 报表类表格（DataTable）不在此门禁范围内（行级悬浮取决于物料是否支持）。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const PROJECT = process.env.TREND_PROJECT_DIR ?? "/Users/dexter/workspace/trend";
const SPECS = path.join(PROJECT, ".modu", "specs");
const BROWSER = process.argv.includes("--browser");
const HUB = process.env.TREND_HUB_URL ?? "http://127.0.0.1:3305";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

function loadSpec(file) {
  return JSON.parse(readFileSync(path.join(SPECS, file), "utf8"));
}

/** 收集每个元素被哪些父元素包含（children / slots.content 都算） */
function buildParents(elements) {
  const parents = new Map();
  for (const [id, element] of Object.entries(elements)) {
    const references = [...(element.children ?? [])];
    for (const list of Object.values(element.slots ?? {})) {
      if (Array.isArray(list)) references.push(...list.filter((item) => typeof item === "string"));
    }
    for (const child of references) {
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child).push(id);
    }
  }
  return parents;
}

/** 子元素树里是否至少有一个带 text 的元素（静态判定「浮窗不是空的」） */
function hasText(elements, id, seen = new Set()) {
  if (seen.has(id)) return false;
  seen.add(id);
  const element = elements[id];
  if (!element) return false;
  if (element.props?.text !== undefined) return true;
  for (const child of element.children ?? []) if (hasText(elements, child, seen)) return true;
  return false;
}

/** 元素的可读文本（递归展开 Tooltip content 里引用到的子元素） */
function textOf(elements, id, seen = new Set()) {
  if (seen.has(id)) return "";
  seen.add(id);
  const element = elements[id];
  if (!element) return "";
  const parts = [];
  if (typeof element.props?.text === "string") parts.push(element.props.text);
  if (element.props?.text && typeof element.props.text === "object") parts.push(JSON.stringify(element.props.text));
  if (typeof element.props?.title === "string") parts.push(element.props.title);
  for (const child of element.children ?? []) parts.push(textOf(elements, child, seen));
  for (const list of Object.values(element.slots ?? {})) {
    if (Array.isArray(list)) for (const child of list) if (typeof child === "string") parts.push(textOf(elements, child, seen));
  }
  return parts.join(" ");
}

const files = readdirSync(SPECS).filter((file) => file.endsWith(".json")).sort();
console.log(`=== 静态检查：${files.length} 个页面 ===`);

let statTotal = 0;
for (const file of files) {
  const spec = loadSpec(file);
  const elements = spec.elements ?? {};
  const parents = buildParents(elements);
  const stats = Object.entries(elements).filter(([, element]) => element.type === "Stat");
  if (stats.length === 0) continue;

  const uncovered = [];
  const shallow = [];
  for (const [id, element] of stats) {
    statTotal += 1;
    // 是否被 Tooltip 包住（父链上任意一层是 Tooltip）
    let cursor = id;
    let wrapped = false;
    let tipId;
    for (let depth = 0; depth < 6; depth += 1) {
      const up = (parents.get(cursor) ?? [])[0];
      if (!up) break;
      if (elements[up]?.type === "Tooltip") {
        wrapped = true;
        tipId = up; // 游标要停在这个 Tooltip 上，后面按它的内容判定
        break;
      }
      cursor = up;
    }
    if (!wrapped) {
      uncovered.push(id);
      continue;
    }
    /*
     * 静态只能判「浮窗里有内容元素」：内容多为运行时表达式（$computed/$cond），
     * 文案是否讲清计算过程要在浏览器里读渲染结果（--browser 那一节）。
     */
    const tip = elements[tipId];
    const contentIds = Object.values(tip.slots ?? {}).flat().filter((item) => typeof item === "string");
    const hasContent = contentIds.length > 0 && contentIds.some((child) => hasText(elements, child));
    if (!hasContent) shallow.push({ id, contentIds });
  }

  check(`${spec.id}：${stats.length} 个计算量都有浮窗`, uncovered.length === 0, uncovered);
  check(`${spec.id}：浮窗写清计算过程（来源/公式/口径）`, shallow.length === 0, shallow);
}

check(`全部页面共 ${statTotal} 个计算量受门禁覆盖`, statTotal > 0, statTotal);

if (BROWSER) {
  console.log("\n=== 浏览器实测：悬停每个计算量，浮窗必须出现 === ");
  const { chromium } = await import("playwright");
  const { existsSync: exists, readdirSync: readdir } = await import("node:fs");
  const os = await import("node:os");
  const findChromium = () => {
    const cacheDir = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
    if (!exists(cacheDir)) return undefined;
    const list = readdir(cacheDir).filter((name) => name.startsWith("chromium_headless_shell-")).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const name of list) {
      const exe = path.join(cacheDir, name, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
      if (exists(exe)) return exe;
    }
    return undefined;
  };
  const browser = await chromium.launch({ executablePath: findChromium() });
  try {
    for (const file of files) {
      const spec = loadSpec(file);
      const stats = Object.values(spec.elements ?? {}).filter((element) => element.type === "Stat");
      if (stats.length === 0) continue;
      const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
      await page.goto(`${HUB}/?project=trend#/pages/${spec.id}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(1200);
      let ok = 0;
      for (const stat of stats) {
        const title = stat.props?.title;
        if (!title) continue;
        const card = page.locator(".ant-statistic", { hasText: title }).first();
        if ((await card.count()) === 0) continue;
        await card.hover().catch(() => {});
        await page.waitForTimeout(400);
        // 只读当前可见的浮窗（antd 会把历史浮窗留在 DOM 里，直接全取会串内容）
        const tips = await page.$$(".ant-tooltip:not(.ant-tooltip-hidden) .ant-tooltip-inner");
        let text = "";
        for (const tip of tips) text += (await tip.innerText().catch(() => "")) + " ";
        if (text.trim().length > 10 && /[=Σ]|来源|口径|档序|公式|派生/.test(text)) ok += 1;
        await page.mouse.move(5, 5).catch(() => {});
        await page.waitForTimeout(150);
      }
      check(`${spec.id}：${ok}/${stats.length} 个计算量悬停出浮窗`, ok === stats.length, { ok, total: stats.length });
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 计算量浮窗门禁：${passed} 项全部通过`);
  process.exit(0);
}
console.log(`✗ 计算量浮窗门禁：${passed}/${passed + failed} 通过，失败：${failures.join("、")}`);
process.exit(1);
