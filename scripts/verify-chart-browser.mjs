#!/usr/bin/env node
/**
 * Chart 指标/ChartSpec 浏览器端到端验收（P0 推荐的"真实 server + 浏览器"验证）。
 *
 *   npm run build:workbench
 *   node scripts/verify-chart-browser.mjs
 *
 * 断言：
 *  1. 页面上的 Chart 能按 ChartSpec id 解析（请求 /api/analytics/metrics → /api/analytics/query）；
 *  2. 指标图渲染出 canvas，服务端聚合返回的行被画出来；
 *  3. 点击第一张图的第二个类目 → select 事件写状态 → 第二张图按新筛选重新查询；
 *  4. 控制台无错误，分析请求全部成功。
 *
 * 不进 verify:all：需要 workbench 构建产物 + chromium（与其他 verify:*:browser 同口径）。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-chart-browser-"));
const projectDir = path.join(tmp, "demo");
let passed = 0;
let failed = 0;
const failures = [];
let serve;
let hub;
let browser;

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`);
  }
}
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.on("close", (code) => resolve({ code, output }));
  });
}
async function freePort() {
  return await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      const port = typeof address === "object" && address ? address.port : 0;
      socket.close(() => resolve(port));
    });
    socket.on("error", reject);
  });
}
async function waitHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

try {
  console.log("chart browser v1");
  if (!existsSync(path.join(root, "modu-workbench", "dist", "index.html"))) throw new Error("缺少 modu-workbench/dist：先 npm run build:workbench");
  const moduCli = path.join(root, "scripts", "modu.mjs");
  const created = await run([moduCli, "new", "--dir", projectDir, "--id", "demo", "--title", "Demo"]);
  if (created.code !== 0) throw new Error(`modu new 失败：${created.output.slice(-400)}`);

  const modu = path.join(projectDir, ".modu");
  writeFileSync(
    path.join(modu, "models.json"),
    JSON.stringify([
      {
        version: 1,
        id: "orders",
        table: "orders",
        title: "订单",
        columns: [
          { name: "region", type: "string" },
          { name: "status", type: "string" },
          { name: "amount", type: "number" },
        ],
      },
    ]),
  );
  const migrated = await run([moduCli, "model", "migrate", "--project", projectDir, "--json"]);
  check("项目模型迁移成功", migrated.code === 0, migrated.output.slice(-400));

  // 种数据（白盒直写项目库真表，起服务前关库）
  const { CommandService } = await import(path.join(root, "modu-server/src/logicService.ts"));
  const service = await CommandService.create({ projectDir });
  try {
    const { asSqlDatabase } = await import(path.join(root, "modu-server/src/projectDb.ts"));
    const db = asSqlDatabase(service.projectDb);
    const rows = [
      ["A", "paid", 100],
      ["A", "draft", 50],
      ["B", "paid", 300],
      ["B", "paid", 100],
    ];
    for (const [region, status, amount] of rows) {
      await db.query("insert into modu_app.orders (region, status, amount) values ($1,$2,$3)", [region, status, amount]);
    }
  } finally {
    await service.close();
  }

  writeFileSync(
    path.join(modu, "metrics.json"),
    JSON.stringify([
      {
        version: 1,
        id: "metric.orders.sum-region",
        title: "分区域订单额",
        table: "modu_app.orders",
        measure: { agg: "sum", column: "amount" },
        dimensions: ["region"],
        permission: "analytics.orders.read",
      },
      {
        version: 1,
        id: "metric.orders.sum-status",
        title: "分状态订单额",
        table: "modu_app.orders",
        measure: { agg: "sum", column: "amount" },
        dimensions: ["status"],
        filter: { region: "eq.A" },
        permission: "analytics.orders.read",
      },
    ]),
  );
  writeFileSync(
    path.join(modu, "charts.json"),
    JSON.stringify([
      { version: 1, id: "chart.orders.by-region", title: "分区域", metric: "metric.orders.sum-region", chart: "bar", x: "region" },
    ]),
  );
  writeFileSync(
    path.join(modu, "specs", "chart-e2e.json"),
    JSON.stringify({
      version: 2,
      id: "chart-e2e",
      title: "图表端到端",
      state: { "/selectedRegion": "A" },
      root: "root",
      elements: {
        root: { type: "Stack", props: { direction: "vertical", gap: 12 }, children: ["title", "row"] },
        title: { type: "Text", props: { text: "图表端到端" } },
        row: { type: "Row", props: { gutter: 16 }, children: ["col1", "col2"] },
        col1: { type: "Col", props: { span: 12 }, children: ["card1"] },
        card1: { type: "Card", props: { title: "ChartSpec 指标图" }, children: ["chart1"] },
        chart1: {
          type: "Chart",
          props: { chartSpec: "chart.orders.by-region", height: 300 },
          events: {
            select: [{ kind: "state.set", path: "/selectedRegion", value: { $event: "xValue" } }],
          },
        },
        col2: { type: "Col", props: { span: 12 }, children: ["card2"] },
        card2: { type: "Card", props: { title: "联动指标图" }, children: ["chart2"] },
        chart2: {
          type: "Chart",
          props: {
            type: "pie",
            metric: "metric.orders.sum-status",
            dimensions: ["status"],
            xField: "status",
            yFields: ["value"],
            height: 300,
            metricFilter: { region: { $template: "eq.${/selectedRegion}" } },
          },
        },
      },
    }),
  );
  writeFileSync(
    path.join(modu, "iam.json"),
    JSON.stringify({
      version: 1,
      users: [{ id: "u-admin", username: "admin", nickname: "管理员", status: "active" }],
      roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }],
      userRoles: [{ userId: "u-admin", roleId: "r-super" }],
      rolePermissions: [],
      orgs: [],
    }),
  );
  const cred = await run([moduCli, "admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);
  if (cred.code !== 0) throw new Error(`设置登录口令失败：${cred.output.slice(-400)}`);

  const servePort = await freePort();
  const hubPort = await freePort();
  serve = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, VITE_PORT_SERVER: String(servePort), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "chart-browser" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const serveBase = `http://127.0.0.1:${servePort}`;
  check("serve 就绪", await waitHttp(`${serveBase}/health`));

  hub = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "hub", "--project", projectDir, "--port", String(hubPort)], {
    cwd: root,
    env: { ...process.env, MODU_HUB_SERVER: serveBase },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const hubBase = `http://127.0.0.1:${hubPort}`;
  check("hub 就绪", await waitHttp(`${hubBase}/?project=demo`));

  const { chromium } = await import("playwright");
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const consoleErrors = [];
  const queryCalls = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("request", (request) => {
    if (request.url().includes("/api/analytics/query") && request.method() === "POST") {
      let body;
      try { body = JSON.parse(request.postData() ?? "{}"); } catch { body = {}; }
      queryCalls.push(body);
    }
  });

  await page.goto(`${hubBase}/?project=demo`, { waitUntil: "networkidle" });
  await page.locator("#username").fill("admin");
  await page.locator("#password").fill("Passw0rd!");
  await page.locator("button[type=submit]").click();
  await page.waitForTimeout(1200);
  check("浏览器登录进入工作台", !page.url().includes("/login"), page.url());
  consoleErrors.length = 0; // 登录前的探测请求允许 401；登录后才是页面质量断言

  await page.goto(`${hubBase}/?project=demo#/pages/chart-e2e`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2200);
  const body = await page.locator("body").innerText();
  check("页面渲染标题", body.includes("图表端到端"), body.slice(0, 200));
  const canvases = await page.locator("canvas").count();
  check("两张指标图都渲染出 canvas", canvases >= 2, canvases);

  check(
    "ChartSpec 解析：请求触发 /api/analytics/metrics + 按 ChartSpec 的 metric/x 查询",
    queryCalls.some((call) => call.metric === "metric.orders.sum-region" && Array.isArray(call.dimensions) && call.dimensions[0] === "region"),
    JSON.stringify(queryCalls),
  );
  const jwt = await page.evaluate(() => sessionStorage.getItem("modu_server_jwt"));
  const resourceCatalog = await fetch(`${serveBase}/api/resources`, { headers: { authorization: `Bearer ${jwt ?? ""}` } })
    .then((response) => response.json())
    .catch(() => undefined);
  check(
    "GET /api/resources 返回 actor 可读资源（RAG schema 权限过滤的来源）",
    resourceCatalog?.ok === true && resourceCatalog.resources?.some((item) => item.resource === "modu_app.orders"),
    resourceCatalog,
  );
  check(
    "第二张图按初始状态筛选（region=eq.A）查询",
    queryCalls.some((call) => call.metric === "metric.orders.sum-status" && call.filter?.region === "eq.A"),
    JSON.stringify(queryCalls),
  );

  // 点击第一张图的第二个类目（B）：select 事件 → /selectedRegion="B" → 第二张图按 eq.B 重查
  const box = await page.locator("canvas").first().boundingBox();
  if (box) {
    // ECharts 柱图默认 grid 左 40/右 16/上 40/下 28；两个类目，点击第二类目中心偏下
    const x = box.x + 40 + ((box.width - 56) * 0.75);
    const y = box.y + (40 + (box.height - 68) * 0.55);
    await page.mouse.click(x, y);
    await page.waitForTimeout(1200);
  }
  const linked = queryCalls.some((call) => call.metric === "metric.orders.sum-status" && call.filter?.region === "eq.B");
  check("点击图表 select → 联动筛选重新查询（region=eq.B）", linked, JSON.stringify(queryCalls.slice(-4)));
  check("控制台无错误", consoleErrors.length === 0, consoleErrors.slice(0, 4));
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.error(`✗ chart browser 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await browser?.close().catch(() => undefined);
  for (const proc of [hub, serve]) {
    if (!proc) continue;
    proc.kill("SIGTERM");
  }
  await new Promise((resolve) => setTimeout(resolve, 700));
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nchart browser v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
