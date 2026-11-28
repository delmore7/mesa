#!/usr/bin/env node
/**
 * 指标卡 × 外部通道：浏览器渲染门禁（roadmap §9.7 P1-3 的最后一厘米）。
 *
 *   npm run verify:datastat:browser    # 先 build:workbench + build:server（两端都跑发布物，hub 只发产物）
 *
 * `verify:agg` §9 已经在 Node 下证明 `statFailureText(error)` 这个**纯函数**会说那句边界。
 * 纯函数过了不等于页面上看得见：这一层要证的三件事都只能在真浏览器里成立——
 *  ① 物料真的把那句文案渲染出来（`DataStat` 的 `query.isError` 分支接的是它，不是别的兜底）；
 *  ② 数值位**没有**被折叠成 0——「取数失败」和「一行都没有」是三态里的两个状态，
 *     一个显示 0 的指标卡会把越权/边界读成「这个数就是零」，那是最贵的一类假数据；
 *  ③ 同一页的项目库通道那张卡照常出数。这条是**防空绿**的：整页没连上服务端时，
 *     「看见一句错误文案」也会成立，所以必须有一张卡证明链路是通的。
 *
 * 另外把「拒答发生在转发之前」延伸到浏览器这一侧：loopback 假上游对聚合请求零命中
 * （`verify:runtime` §4 在服务层证过一次，这里证明**页面发的那条**也没漏出去）。
 *
 * 不进 `verify:all`：要 workbench 构建产物 + 真 chromium（与其余 `verify:*:browser` 同口径）。
 */
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const SHOT_DIR = path.join(root, "docs", "screenshots");
const SUM_ROWS = [
  { region: "east", amount: 10.5 },
  { region: "west", amount: 20.5 },
];
/** 项目库通道那张卡的期望合计：用 .5 + .5 让二进制浮点也能精确落在 31 */
const EXPECTED_SUM = "31";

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

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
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

const children = [];
/**
 * 按 `Statistic` 的标题读那一张卡：数值位 + 卡下方的说明句。
 *
 * 不用 `.ant-card`：物料渲染出来的是 `Space(Statistic, 失败文案)`，外面那层卡片是页面骨架的，
 * 一张卡里可以并排好几张指标（实测用 `.ant-card` 找不到任何一张，只能用标题精确定位）。
 * `note` 取整个 Space 的文本减掉 Statistic 自己的文本，就是那句失败说明。
 */
async function statCard(page, title) {
  return page.evaluate((label) => {
    const stat = [...document.querySelectorAll(".ant-statistic")].find(
      (node) => (node.querySelector(".ant-statistic-title")?.textContent ?? "").trim() === label,
    );
    if (!stat) return undefined;
    const value = stat.querySelector(".ant-statistic-content-value")?.textContent?.trim() ?? null;
    const space = stat.closest(".ant-space");
    const note = space ? (space.textContent ?? "").replace(stat.textContent ?? "", "").replace(/\s+/g, " ").trim() : "";
    return { value, note };
  }, title);
}
function start(entry, args, env, label) {
  const child = spawn(process.execPath, ["--no-warnings", entry, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  children.push({ child, logs, label });
  return { child, logs };
}

async function waitReady(url, session, label, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.text();
    } catch {
      /* 尚未就绪 */
    }
    if (session.logs.join("").includes("启动失败")) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} 未就绪：\n${session.logs.join("").slice(-800)}`);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-datastat-gate-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu/specs"), { recursive: true });
mkdirSync(path.join(projectDir, ".modu/seeds"), { recursive: true });

let browser;
let upstream;
let exitCode = 0;
try {
  console.log("=== 0. 夹具：临时项目 + loopback 假上游 ===");
  const upstreamPort = await freePort();
  /** 上游收到的每一条请求：断言「聚合根本没出网」靠它，不靠日志好看 */
  const upstreamSeen = [];
  upstream = createServer((req, res) => {
    upstreamSeen.push(req.url ?? "");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify([{ amount_sum: 999 }]));
  });
  await new Promise((resolve) => upstream.listen(upstreamPort, "127.0.0.1", resolve));
  /*
   * 先自己打一发确认上游**通**并且**在计数**：后面「零命中」那两条要靠这个计数器，
   * 而「没人来过」和「管道是断的」在日志里长得一样。
   */
  const probe = await fetch(`http://127.0.0.1:${upstreamPort}/probe?select=amount`).then((r) => r.json()).catch(() => undefined);
  check(
    "U0 loopback 假上游可达且在记账（后面的「上游零命中」才有意义）",
    probe?.[0]?.amount_sum === 999 && upstreamSeen.length === 1 && upstreamSeen[0] === "/probe?select=amount",
    { probe, seen: upstreamSeen.slice() },
  );

  writeFileSync(
    path.join(projectDir, ".modu/project.json"),
    JSON.stringify({
      version: 1,
      id: "statgate",
      title: "指标卡通道边界",
      // defaultRoute 不是可选项：workbench 骨架对它做字符串判断，缺了整页白屏
      // （实测 TypeError: Cannot read properties of undefined (reading 'includes')）
      defaultRoute: "/",
      features: ["pages", "datasources"],
      schemas: [],
      // resources.include 同样不是可选项：App.tsx:142 把目录里的每张表按本应用范围过滤，
      // 缺这个字段就在 useMemo 里炸掉整个骨架（实测 TypeError: reading 'include'，白屏）
      resources: { include: ["^.*$"] },
      readOnly: false,
      auth: "none",
    }),
  );
  writeFileSync(
    path.join(projectDir, ".modu/models.json"),
    JSON.stringify([
      {
        version: 1,
        id: "sale",
        table: "sale",
        title: "销售行",
        columns: [
          { name: "region", type: "string", required: true },
          { name: "amount", type: "number" },
        ],
      },
    ]),
  );
  writeFileSync(path.join(projectDir, ".modu/seeds/sale.json"), JSON.stringify(SUM_ROWS));
  writeFileSync(
    path.join(projectDir, ".modu/datasources.json"),
    JSON.stringify([
      { id: "project", kind: "proxy", label: "项目库", baseUrl: "", schemas: ["modu_app"], writable: true },
      {
        id: "ext",
        // 浏览器侧只有 `proxy` 才走 serve 的 /api/data；写成 postgrest 会直接建一个
        // 浏览器端 PostgREST 客户端打 baseUrl（实测 CORS 预检被挡、错误退化成「取数失败」），
        // 那就测不到代理的边界判定这一层了。服务端读法：proxy + baseUrl = HTTP 转发
        kind: "proxy",
        label: "外部上游",
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        readOnly: true,
      },
    ]),
  );
  for (const name of ["integrations.json", "rules.json", "machines.json", "schedules.json"]) {
    writeFileSync(path.join(projectDir, ".modu", name), "[]");
  }
  writeFileSync(
    path.join(projectDir, ".modu/specs/gate-stat.json"),
    JSON.stringify({
      version: 2,
      id: "gate-stat",
      title: "聚合边界",
      app: "statgate",
      root: "root",
      elements: {
        root: { type: "Stack", props: { direction: "vertical", gap: 16 }, children: ["bad", "good"] },
        bad: {
          type: "DataStat",
          props: {
            title: "外部上游合计",
            data: { dataSource: "ext", resource: "ext:modu_app.sale" },
            aggregate: "sum",
            field: "amount",
          },
        },
        good: {
          type: "DataStat",
          props: {
            title: "项目库合计",
            data: { dataSource: "project", resource: "project:modu_app.sale" },
            aggregate: "sum",
            field: "amount",
          },
        },
      },
    }),
  );

  if (!existsSync(path.join(root, "modu-workbench", "dist", "index.html"))) {
    throw new Error("modu-workbench/dist 不存在：先 npm run build:workbench（本门禁由 npm script 串联，直接跑 .mjs 请自行构建）");
  }

  const servePort = await freePort();
  const hubPort = await freePort();
  /*
   * 两端都跑**发布物**（`modu-server/dist/modu.mjs`），不是 src：这一层要证的不是「代码写对了」
   * （verify:agg §9 / verify:runtime §4 在源码态已经证过），而是「打进 bundle 的那份代理与物料，
   * 在真实浏览器里仍然说这句话」——发布物变异是 AGENTS.md 坑 3，源码态绿不代表交付出去的还是绿的。
   */
  const bundle = path.join(root, "modu-server", "dist", "modu.mjs");
  if (!existsSync(bundle)) {
    throw new Error("modu-server/dist/modu.mjs 不存在：先 npm run build:server（本门禁全程跑发布物）");
  }
  const serve = start(bundle, ["serve"], {
    MODU_PROJECT_DIR: projectDir,
    VITE_PORT_SERVER: String(servePort),
    MODU_AUTH_DISABLED: "1",
    MODU_DEV_ACTOR: "u-all",
    MODU_CORS_ORIGINS: `http://127.0.0.1:${hubPort}`,
    MODU_LOG_LEVEL: "error",
  }, "serve");
  await waitReady(`http://127.0.0.1:${servePort}/health`, serve, "serve");
  /*
   * 资源串带 `<数据源>:` 前缀（与 trend 页面里的 `project:modu_app.instrument` 同形态），
   * 所以这里的路径**就是**页面自己会发的那一条；换成 `modu_app.sale` 那种「更干净」的写法
   * 反而是在测一条没有请求者存在的 URL。
   */
  const PROJECT = `/api/data/project/project:modu_app.sale`;
  const seeded = await fetch(`http://127.0.0.1:${servePort}${PROJECT}?limit=5`)
    .then((r) => r.json())
    .catch(() => undefined);
  check(
    "S1 发布物 serve 在临时项目上建了表并铺好两行种子（项目库通道由此坐实）",
    Array.isArray(seeded) && seeded.length === 2 && seeded.every((row) => typeof row?.amount === "number"),
    { seeded },
  );

  const hub = start(bundle, ["hub", "--project", projectDir, "--port", String(hubPort), "--server", `http://127.0.0.1:${servePort}`], {
    MODU_LOG_LEVEL: "error",
  }, "hub");
  await waitReady(`http://127.0.0.1:${hubPort}/healthz`, hub, "hub");
  const shellHtml = await fetch(`http://127.0.0.1:${hubPort}/`).then((r) => r.text()).catch(() => "");
  check(
    "S2 hub 把 serve 地址注进了页面（否则浏览器读的是内置库，B1 那个数就是假的）",
    shellHtml.includes(`http://127.0.0.1:${servePort}`),
    { injected: /__MODU_SERVER_URL__/.test(shellHtml) },
  );

  /*
   * 先看服务端自己怎么说：页面出现这句文案之前，要能证明 422 真的来自**服务端**，
   * 不是浏览器把一次正常响应读成了错误。
   */
  const direct = await fetch(`http://127.0.0.1:${servePort}/api/data/ext/ext:modu_app.sale?select=amount(sum)&limit=1`);
  const directBody = await direct.text();
  const seenBeforePage = upstreamSeen.length;
  check(
    "S3 外部通道的聚合在**转发前**就拒：serve 回 422 AGGREGATE_UNSUPPORTED_UPSTREAM，假上游零命中",
    direct.status === 422 && directBody.includes("AGGREGATE_UNSUPPORTED_UPSTREAM") && upstreamSeen.length === seenBeforePage,
    { status: direct.status, body: directBody.slice(0, 120), upstreamHits: upstreamSeen.length },
  );

  console.log("\n=== 2. 浏览器：页面上看得见的那句边界 ===");
  mkdirSync(SHOT_DIR, { recursive: true });
  browser = await chromium.launch({ executablePath: findChromium() });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const apiRequests = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${error.message}`));
  page.on("request", (request) => {
    if (request.url().includes("/api/data/")) apiRequests.push(decodeURIComponent(request.url()));
  });
  /*
   * URL 只带 `?project=`，**不带** `&server=`：带了它，配置源也会跟着指向 serve
   * （`hubSource.ts:57-70` 的优先序 ②），而 serve 不对 `/__modu/config` 开 CORS →
   * 预检被拒 → 整页白屏。`--server` 已经让 hub 把 `__MODU_SERVER_URL__` 注进 index.html：
   * 配置同源、只有数据跨源，这正是用户真实打开方式（trend 的 hub :3305 + serve :5190）。
   */
  await page.goto(`http://127.0.0.1:${hubPort}/?project=statgate#/pages/gate-stat`, { waitUntil: "domcontentloaded" });

  // 项目库那张卡先出数：链路不通就没必要谈文案（也排除「整页报错的假绿」）
  const control = await page
    .waitForFunction(
      () => {
        const stat = [...document.querySelectorAll(".ant-statistic")].find(
          (node) => (node.querySelector(".ant-statistic-title")?.textContent ?? "").trim() === "项目库合计",
        );
        const value = stat?.querySelector(".ant-statistic-content-value")?.textContent?.trim() ?? "";
        return /^\d/.test(value);
      },
      { timeout: 60_000 },
    )
    .then(() => statCard(page, "项目库合计"))
    .catch(() => undefined);
  check("B1 项目库通道的指标卡出数（页面确实连上了 serve，不是整页失败）", control !== undefined && /^\d/.test(control.value), { control });
  check(
    `B2 项目库那张卡的值是合计本身（期望 ${EXPECTED_SUM}）`,
    control !== undefined && (control.value === EXPECTED_SUM || control.value === `${EXPECTED_SUM}.0`),
    control,
  );

  const bad = await page
    .waitForFunction(
      () => {
        const stat = [...document.querySelectorAll(".ant-statistic")].find(
          (node) => (node.querySelector(".ant-statistic-title")?.textContent ?? "").trim() === "外部上游合计",
        );
        const space = stat?.closest(".ant-space");
        return Boolean(space) && (space.textContent ?? "").includes("该数据源通道不支持服务端聚合");
      },
      { timeout: 30_000 },
    )
    .then(() => statCard(page, "外部上游合计"))
    .catch(() => statCard(page, "外部上游合计"));
  check("B3 外部通道那张卡把边界**说出口**：卡下方出现「该数据源通道不支持服务端聚合」", bad !== undefined && bad.note.includes("不支持服务端聚合"), bad);
  check(
    "B4 那句边界不是笼统的「取数失败」，且带着「不是 0」：取数失败 ≠ 一行都没有",
    bad !== undefined &&
      bad.note.includes("指标卡只在项目库通道出数") &&
      bad.note.includes("· 不是 0") &&
      bad.note !== "取数失败（不是 0）",
    bad,
  );
  check(
    "B5 外部那张卡的数值位是「—」（不知道），不是 0 也不是任何数字：失败态就留着失败态",
    bad !== undefined && (bad.value === "—" || bad.value === "-"),
    bad,
  );

  const aggregateHits = upstreamSeen.filter((url) => decodeURIComponent(url).includes("amount(sum)"));
  check(
    "B6 浏览器发出去的那条聚合也没漏到上游（loopback 假上游零命中）",
    aggregateHits.length === 0,
    { hits: upstreamSeen.map((url) => decodeURIComponent(url)).slice(0, 4) },
  );
  const browserAggregateCalls = apiRequests.filter((url) => url.includes("amount(sum)"));
  check("B7 页面确实发起了这条聚合请求（否则 B6 的「零命中」只是因为没问）", browserAggregateCalls.length > 0, browserAggregateCalls.slice(0, 2));

  await page.screenshot({ path: path.join(SHOT_DIR, "datastat-channel-boundary.png"), fullPage: true });
  check("B8 截图落盘（人工复核这一屏说什么）", existsSync(path.join(SHOT_DIR, "datastat-channel-boundary.png")));

  const realErrors = consoleErrors.filter(
    (text) => !/favicon|ResizeObserver|Download the React DevTools|Failed to load resource|422/i.test(text),
  );
  check("B9 除那条预期内的 422 之外无控制台错误", realErrors.length === 0, realErrors.slice(0, 3));
} catch (error) {
  failed += 1;
  failures.push(String(error instanceof Error ? error.message : error));
  console.log(`  ✗ 执行中断：${error instanceof Error ? error.message : error}`);
  exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  for (const session of children) session.child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  upstream?.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 指标卡通道边界（浏览器）：${passed} 项全部通过`);
} else {
  console.log(`✗ 指标卡通道边界（浏览器）：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  exitCode = 1;
}
process.exit(exitCode);
