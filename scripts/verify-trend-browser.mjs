/**
 * trend 端到端浏览器校验：证明「页面数据来自服务端 PGlite」。
 *
 *   node scripts/verify-trend-browser.mjs
 *
 * 前置（脚本自己会检查，不自己起服务——避免和正在给人看的实例抢端口）：
 *   serve :5190  MODU_PROJECT_DIR=<trend> MODU_AUTH_DISABLED=1 MODU_DEV_ACTOR=... \
 *                MODU_CORS_ORIGINS=http://127.0.0.1:3305
 *   hub   :3305  --project <trend>
 *
 * 断言：
 *  A. 页面带 `?server=` 时真的连上 server（绑定日志/网络请求都指向 5190）
 *  B. 持仓页读的是 `/api/data/project/...`（不是浏览器内置库）
 *  C. **份额 = 流水合计**：南方原油 LOF 显示 1200，且不是旧 json 里的 800
 *  D. 银行ETF易方达 仍显示人工 7100（流水不完整时不被覆盖）
 *  E. 标的代码列有值（除接口明确没返回的 4 个）
 *  F. 控制台无错误、无 401/403
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const BASE = process.env.TREND_HUB_URL ?? "http://127.0.0.1:3305";
const SERVER = process.env.TREND_SERVER_URL ?? "http://127.0.0.1:5190";
/**
 * hub 启动时带 `--server <url>` 会注入 window.__MODU_SERVER_URL__，页面无需 ?server=。
 * 两种形态都要验：默认走注入（用户真实打开方式），`TREND_USE_QUERY_SERVER=1` 走旧查询参数。
 */
const USE_QUERY = process.env.TREND_USE_QUERY_SERVER === "1";
const appUrl = (hash = "") =>
  USE_QUERY ? `${BASE}/?project=trend&server=${encodeURIComponent(SERVER)}${hash}` : `${BASE}/?project=trend${hash}`;
const SHOT_DIR = path.join(root, "docs", "screenshots");

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

/** 代码列形态：A股 `600018.SH`、ETF `516310`（六位数字，可带交易所后缀） */
function cellValueMatches(text) {
  return /^\d{6}(\.(SH|SZ|BJ))?$/.test(String(text ?? "").trim());
}

function findChromium() {
  if (process.env.PW_CHROMIUM_PATH) return process.env.PW_CHROMIUM_PATH;
  const cacheDir = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (!existsSync(cacheDir)) return undefined;
  const candidates = readdirSync(cacheDir)
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const name of candidates) {
    const exe = path.join(cacheDir, name, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

/**
 * 按**列名**取该列所属那张表的表头与行（页面里有多张表：主表 + 点行展开的明细表 + 登记表）。
 *
 * 为什么不能像早期版本那样把整页 `thead th` 拼成一个数组再按下标读：一个页面多张表时
 * 拼出来的下标不属于任何一张表，列一改就静默读到隔壁表的数字（曾经把「收益率 0.0289」
 * 当成「份额」断言）。这里把「表头 → 列下标 → 同一张表的行」锁在一个 evaluate 里，
 * 下标永远来自行所在的那张表。
 */
async function readTableByColumn(page, columnLabel) {
  return page
    .evaluate((label) => {
      const text = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
      const table = [...document.querySelectorAll("table")].find((item) =>
        [...item.querySelectorAll("thead th")].some((th) => text(th) === label),
      );
      if (!table) return undefined;
      const header = [...table.querySelectorAll("thead th")].map((th) => text(th));
      const rows = [...table.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map(text));
      return { header, rows };
    }, columnLabel)
    .catch(() => undefined);
}

let browser;
let exitCode = 0;
try {
  console.log(`=== 0. 前置检查 ===`);
  const hubHealth = await fetch(`${BASE}/healthz`).catch(() => undefined);
  check(`hub 可达（${BASE}）`, hubHealth?.ok === true, hubHealth?.status);
  const serveHealth = await fetch(`${SERVER}/health`).then((r) => r.json()).catch(() => undefined);
  check(`serve 可达（${SERVER}）`, serveHealth?.ok === true, serveHealth);

  mkdirSync(SHOT_DIR, { recursive: true });
  browser = await chromium.launch({ executablePath: findChromium() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const apiCalls = [];
  const apiFailures = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/api/data/") || url.includes("/api/cmd/")) apiCalls.push(url);
  });
  page.on("response", (response) => {
    const url = response.url();
    if ((url.includes("/api/data/") || url.includes("/api/cmd/")) && response.status() >= 400) {
      apiFailures.push(`${response.status()} ${url}`);
    }
  });

  console.log(`\n=== 1. 打开页面（带 ?server= 指向 serve）===`);
  // 注意：hub 的 `/` 会 302 到 ?project=trend；带 project+server 直接进，避免重定向丢参数
  await page.goto(appUrl(), { waitUntil: "domcontentloaded" });

  const bound = await page
    .waitForFunction(() => {
      const text = document.body.innerText;
      return text.includes("趋势动物") || text.includes("宏观");
    }, { timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  check("应用外壳渲染完成", bound);

  console.log(`\n=== 2. 持仓页：份额应=流水合计 ===`);
  await page.goto(appUrl("#/pages/trend-holdings"), { waitUntil: "domcontentloaded" });
  // 等表格出现（holdTable 有 23 列，等任意行）
  const tableReady = await page
    .waitForSelector(".ant-table-tbody tr.ant-table-row", { timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  check("持仓表已渲染出行", tableReady);

  const holdTable = await readTableByColumn(page, "份额");
  const rows = holdTable?.rows ?? [];
  const quantityIndex = holdTable?.header.indexOf("份额") ?? -1;
  const flowColumnIndex = holdTable?.header.indexOf("流水数") ?? -1;
  check("持仓表按「份额」列定位到所属表", Boolean(holdTable) && quantityIndex >= 0, holdTable?.header?.slice(0, 8));
  check("持仓表至少 2 行", rows.length >= 2, rows.length);

  const findRow = (name) => rows.find((cells) => cells.some((cell) => cell.includes(name)));
  const oil = findRow("南方原油");
  const bank = findRow("银行ETF");

  check("找到「南方原油 LOF」行", Boolean(oil), rows.map((r) => r[0]));
  check("找到「银行ETF易方达」行", Boolean(bank), rows.map((r) => r[0]));

  const oilQty = oil?.[quantityIndex];
  const bankQty = bank?.[quantityIndex];
  check(`南方原油 LOF 份额 = 1200（流水合计 800+400）`, oilQty === "1200", { got: oilQty, column: holdTable?.header[quantityIndex] });
  check(`南方原油 LOF 份额不是旧 json 的 800`, oilQty !== "800", { got: oilQty });
  check(
    `银行ETF易方达 份额 = 7100（由 1 笔流水结转，不再是手工汇总）`,
    bankQty === "7100",
    { got: bankQty, column: holdTable?.header[quantityIndex] },
  );

  // 两行都必须是「流水支撑」：流水笔数列非空（=份额确实由 trade 合计而来）
  check("持仓表有「流水数」列", flowColumnIndex >= 0, flowColumnIndex);
  if (flowColumnIndex >= 0) {
    check("南方原油 LOF 流水数 = 2", oil?.[flowColumnIndex] === "2", oil?.[flowColumnIndex]);
    check("银行ETF易方达 流水数 = 1", bank?.[flowColumnIndex] === "1", bank?.[flowColumnIndex]);
  }

  console.log(`\n=== 3. 数据确实来自服务端（不是浏览器副本）===`);
  const dataCalls = apiCalls.filter((url) => url.includes("modu_app."));
  check("页面确实向 /api/data 发起了业务查询", dataCalls.length > 0, dataCalls.slice(0, 3));
  check("业务查询指向 serve 端口", dataCalls.every((url) => url.includes(SERVER.replace(/^https?:\/\//, ""))), dataCalls.slice(0, 2));
  check("持仓页读的是 holding_detail 资源", dataCalls.some((url) => url.includes("holding_detail")), dataCalls.slice(0, 5));
  check("无 4xx/5xx 的 API 响应", apiFailures.length === 0, apiFailures.slice(0, 5));

  await page.screenshot({ path: path.join(SHOT_DIR, "trend-holdings-server.png"), fullPage: true });

  console.log(`\n=== 4. 标的代码列 ===`);
  const watchOk = await page
    .goto(appUrl("#/pages/trend-watch"), { waitUntil: "domcontentloaded" })
    .then(() => true)
    .catch(() => false);
  check("观察数据页可达", watchOk);
  await page.waitForSelector(".ant-table-tbody tr.ant-table-row", { timeout: 20_000 }).catch(() => {});
  const watchTable = await readTableByColumn(page, "代码");
  const watchRows = watchTable?.rows ?? [];
  const symbolIndex = watchTable?.header.indexOf("代码") ?? -1;
  check("观察页按「代码」列定位到所属表", Boolean(watchTable) && symbolIndex >= 0, watchTable?.header?.slice(0, 8));
  // 注意「已移出」是布尔列，必须渲染成 是/否（裸 true/false 是验收明令禁止的）

  const withSymbol = watchRows.filter((cells) => cellValueMatches(cells[symbolIndex] ?? ""));
  check("含「代码」列的表有行", watchRows.length > 0, watchRows.length);
  check("代码列有真实代码（非「—」）", withSymbol.length > 0, {
    index: symbolIndex,
    sample: watchRows.slice(0, 3).map((r) => [r[1], r[symbolIndex]]),
  });

  // 布尔列不得渲染成裸 true/false（AGENTS 验收：表格里**任何一张**都没有 true/false 裸值 → 全页扫）
  const pageCells = await page
    .$$eval("table tbody tr", (trs) =>
      trs.map((tr) => [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").trim())),
    )
    .catch(() => []);
  const bareBooleans = pageCells.flat().filter((text) => text === "true" || text === "false");
  check("表格无裸 true/false", bareBooleans.length === 0, bareBooleans.slice(0, 3));

  // 「已移出」必须渲染成 是/否 —— 只取**含该列的那张表**的行（页面有多张表，混在一起会误判）
  const movedTable = await readTableByColumn(page, "已移出");
  const movedIndex = movedTable?.header.indexOf("已移出") ?? -1;
  const movedColumn = (movedTable?.rows ?? []).map((cells) => cells[movedIndex]).filter(Boolean);
  check(
    "「已移出」列渲染为 是/否",
    movedColumn.length > 0 && movedColumn.every((text) => text === "是" || text === "否"),
    movedTable === undefined ? "未找到含该列的表" : [...new Set(movedColumn)].slice(0, 5),
  );

  await page.screenshot({ path: path.join(SHOT_DIR, "trend-watch-server.png"), fullPage: true });

  console.log(`\n=== 5. 控制台 ===`);
  const realErrors = consoleErrors.filter((text) => !/favicon|ResizeObserver|Warning:/i.test(text));
  check("无控制台错误", realErrors.length === 0, realErrors.slice(0, 3));
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (browser) await browser.close().catch(() => {});
}

const total = passed + failed;
console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ trend 浏览器端到端：${total} 项全部通过`);
} else {
  console.log(`✗ trend 浏览器端到端：${passed}/${total} 通过，失败：${failures.join("、")}`);
  exitCode = 1;
}
process.exit(exitCode);
