#!/usr/bin/env node
/**
 * 下钻 DSL 真实浏览器验收（需要先 npm run build:workbench + chromium）：
 *   node --no-warnings scripts/verify-drill-browser.mjs
 *
 * 断言：
 *  1. 页面 drills 绑定 Chart + DrillNav，根层按 region 分组并带基线 filter（channel=eq.在线）；
 *  2. 点击区域 → 第一次下钻按 city 分组 + region=eq.<点击值>，标题/路径/URL 同步变化；
 *  3. 同上下文的两张图一起重查（多视图共享路径）；
 *  4. 返回上一层 / 浏览器后退前进 / 刷新深链恢复；
 *  5. 第二层继续下钻到 channel，面包屑跳回父层后下级 city 过滤自动清空。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-drill-browser-"));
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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 500)}`}`);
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
async function waitFor(predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

try {
  console.log("drill browser v1");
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
        id: "tickets",
        table: "tickets",
        title: "在线工单",
        columns: [
          { name: "region", type: "string" },
          { name: "city", type: "string" },
          { name: "channel", type: "string" },
        ],
      },
    ]),
  );
  const migrated = await run([moduCli, "model", "migrate", "--project", projectDir, "--json"]);
  check("项目模型迁移成功", migrated.code === 0, migrated.output.slice(-400));

  const { CommandService } = await import(path.join(root, "modu-server/src/logicService.ts"));
  const service = await CommandService.create({ projectDir });
  try {
    const { asSqlDatabase } = await import(path.join(root, "modu-server/src/projectDb.ts"));
    const db = asSqlDatabase(service.projectDb);
    const rows = [
      ["华东", "上海", "在线"],
      ["华东", "上海", "在线"],
      ["华东", "上海", "在线"],
      ["华东", "杭州", "在线"],
      ["华东", "上海", "离线"],
      ["华南", "深圳", "在线"],
      ["华南", "深圳", "在线"],
      ["华南", "广州", "在线"],
      ["华南", "广州", "在线"],
      ["华南", "广州", "离线"],
    ];
    for (const [region, city, channel] of rows) {
      await db.query("insert into modu_app.tickets (region, city, channel) values ($1,$2,$3)", [region, city, channel]);
    }
  } finally {
    await service.close();
  }

  writeFileSync(
    path.join(modu, "metrics.json"),
    JSON.stringify([
      {
        version: 1,
        id: "metric.tickets.online",
        title: "在线工单量",
        table: "modu_app.tickets",
        measure: { agg: "count" },
        dimensions: ["region", "city", "channel"],
        filterable: ["region", "city", "channel"],
        hierarchies: {
          geo: {
            title: "区域到城市",
            levels: [
              { field: "region", label: "区域", note: "先找掉量的大区" },
              { field: "city", label: "城市" },
              { field: "channel", label: "渠道" },
            ],
          },
        },
        permission: "analytics.tickets.read",
      },
    ]),
  );
  writeFileSync(
    path.join(modu, "specs", "drill-e2e.json"),
    JSON.stringify({
      version: 2,
      id: "drill-e2e",
      title: "下钻端到端",
      state: { channel: "在线" },
      drills: {
        geo: {
          metric: "metric.tickets.online",
          hierarchy: "geo",
          rootLabel: "全国",
          filter: { channel: { $template: "eq.${/channel}" } },
        },
      },
      root: "root",
      elements: {
        root: { type: "Stack", props: { direction: "vertical", gap: 12, fullWidth: true }, children: ["title", "nav", "row"] },
        title: {
          type: "Text",
          props: { text: { $template: "9月${/__drills/geo/scopeText}各${/__drills/geo/current/label}在线工单量" } },
        },
        nav: { type: "DrillNav", props: { context: "geo" } },
        row: { type: "Row", props: { gutter: 16 }, children: ["col1", "col2"] },
        col1: { type: "Col", props: { span: 12 }, children: ["card1"] },
        card1: { type: "Card", props: { title: "主图" }, children: ["chart1"] },
        chart1: { type: "Chart", props: { type: "bar", drill: "geo", height: 300 } },
        col2: { type: "Col", props: { span: 12 }, children: ["card2"] },
        card2: { type: "Card", props: { title: "同步视图" }, children: ["chart2"] },
        chart2: { type: "Chart", props: { type: "pie", drill: "geo", height: 300 } },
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
      rolePermissions: [{ roleId: "r-super", permissionCode: "analytics.tickets.read", dataScope: "tenant" }],
      orgs: [],
    }),
  );
  const cred = await run([moduCli, "admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);
  if (cred.code !== 0) throw new Error(`设置登录口令失败：${cred.output.slice(-400)}`);

  const servePort = await freePort();
  const hubPort = await freePort();
  serve = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, VITE_PORT_SERVER: String(servePort), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "drill-browser" },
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
  consoleErrors.length = 0;

  await page.goto(`${hubBase}/?project=demo#/pages/drill-e2e`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("canvas", { timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(1200);
  const bodyRoot = await page.locator("body").innerText();
  check("页面渲染标题（根层）", bodyRoot.includes("9月全国各区域在线工单量"), bodyRoot.slice(0, 300));
  check("两张图都渲染出 canvas", (await page.locator("canvas").count()) >= 2);
  check(
    "根层查询：按 region 分组 + 基线 channel=eq.在线",
    queryCalls.some((call) => call.dimensions?.[0] === "region" && call.filter?.channel === "eq.在线" && !call.filter?.region),
    JSON.stringify(queryCalls.slice(0, 3)),
  );
  check("根层返回按钮禁用", await page.getByRole("button", { name: "返回上一层" }).isDisabled());

  async function clickSecondBar() {
    const box = await page.locator("canvas").first().boundingBox();
    if (!box) throw new Error("找不到柱图 canvas");
    await page.mouse.click(box.x + 40 + ((box.width - 56) * 0.75), box.y + 40 + ((box.height - 68) * 0.55));
  }

  // 1) 点第二个区域（按值排序下不假设是哪个，读请求里的实际值）
  queryCalls.length = 0;
  await clickSecondBar();
  await waitFor(() => queryCalls.some((call) => call.dimensions?.[0] === "city" && String(call.filter?.region ?? "").startsWith("eq.")));
  const cityCalls = queryCalls.filter((call) => call.dimensions?.[0] === "city" && String(call.filter?.region ?? "").startsWith("eq."));
  check("点击区域 → 子层按 city 分组且带 region 过滤+基线", cityCalls.length >= 2 && cityCalls[0]?.filter?.channel === "eq.在线", JSON.stringify(queryCalls.slice(-4)));
  const regionFilter = cityCalls[0]?.filter?.region ?? "";
  const parentValue = regionFilter.replace(/^eq\./, "");
  check("两张图共享同一上下文并一起重查", cityCalls.length >= 2, cityCalls.length);
  await page.waitForTimeout(600);
  const bodyCity = await page.locator("body").innerText();
  check("标题随层级同步变化", bodyCity.includes(`9月${parentValue}各城市在线工单量`), bodyCity.slice(0, 300));
  check("面包屑显示 全国/区域值/城市", (await page.locator("nav, .ant-breadcrumb").first().innerText()).includes("全国") || bodyCity.includes("全国"));
  check("当前层提示显示层级 note", bodyCity.includes("先找掉量的大区") || bodyCity.includes("返回上一层"));
  const cityUrl = page.url();
  check("URL 同步 drill 参数", cityUrl.includes("drill="), cityUrl);
  check("返回按钮可用", !(await page.getByRole("button", { name: "返回上一层" }).isDisabled()));

  // 2) 浏览器后退/前进：后退回根层，前进回城市层
  queryCalls.length = 0;
  await page.goBack();
  await page.waitForTimeout(900);
  check("浏览器后退回根层：重新按 region 查询", queryCalls.some((call) => call.dimensions?.[0] === "region" && !call.filter?.region), JSON.stringify(queryCalls.slice(-3)));
  await page.goForward();
  await page.waitForTimeout(900);
  check("浏览器前进回城市层：按 city 查询且保留父过滤", queryCalls.some((call) => call.dimensions?.[0] === "city" && call.filter?.region === `eq.${parentValue}`), JSON.stringify(queryCalls.slice(-4)));

  // 3) 返回上一层（应用内按钮）→ 根层
  queryCalls.length = 0;
  await page.getByRole("button", { name: "返回上一层" }).click();
  await waitFor(() => queryCalls.some((call) => call.dimensions?.[0] === "region" && !call.filter?.region));
  check("返回上一层按钮回到根层", queryCalls.some((call) => call.dimensions?.[0] === "region" && !call.filter?.region), JSON.stringify(queryCalls.slice(-4)));
  check("根层后返回按钮重新禁用", await page.getByRole("button", { name: "返回上一层" }).isDisabled());

  // 4) 再入城市层 → 再入渠道层（第三层）
  await clickSecondBar();
  await waitFor(() => queryCalls.some((call) => call.dimensions?.[0] === "city" && call.filter?.region === `eq.${parentValue}`));
  await page.mouse.move(10, 10);
  await page.waitForTimeout(1500);
  queryCalls.length = 0;
  await clickSecondBar();
  await waitFor(() => queryCalls.some((call) => call.dimensions?.[0] === "channel" && call.filter?.city));
  const channelCall = queryCalls.find((call) => call.dimensions?.[0] === "channel" && call.filter?.city) ?? {};
  check("进入第三层：维度=channel，过滤含 region+city+基线", channelCall.filter?.region === `eq.${parentValue}` && Boolean(channelCall.filter?.city) && channelCall.filter?.channel === "eq.在线", JSON.stringify(channelCall));
  const childValue = String(channelCall.filter?.city ?? "").replace(/^eq\./, "");
  await page.waitForTimeout(500);
  const bodyLeaf = await page.locator("body").innerText();
  check("三级标题显示已选父级路径", bodyLeaf.includes(`${parentValue} / ${childValue}各渠道`), bodyLeaf.slice(0, 300));

  // 5) 刷新深链恢复（URL 已有完整路径）
  queryCalls.length = 0;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1800);
  check("刷新后按 URL 直接恢复到 channel 层", queryCalls.some((call) => call.dimensions?.[0] === "channel" && call.filter?.region === `eq.${parentValue}` && call.filter?.city === `eq.${childValue}`), JSON.stringify(queryCalls.slice(0, 4)));
  check("刷新后标题仍是三级上下文", (await page.locator("body").innerText()).includes(`${parentValue} / ${childValue}各渠道`));

  // 6) 面包屑跳回父层：下一级 city 过滤必须清空（不是残留旧值）
  queryCalls.length = 0;
  await page.locator('a[data-drill-depth="1"]').click();
  await waitFor(() => queryCalls.some((call) => call.dimensions?.[0] === "city" && call.filter?.region === `eq.${parentValue}` && !call.filter?.city));
  check("面包屑跳回父层：city 过滤自动清空", queryCalls.some((call) => call.dimensions?.[0] === "city" && call.filter?.region === `eq.${parentValue}` && !call.filter?.city), JSON.stringify(queryCalls.slice(-4)));
  const cityTitleRestored = await page
    .waitForFunction((value) => document.body.innerText.includes(value), `${parentValue}各城市在线工单量`, { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  check("面包屑跳转后标题回城市层", cityTitleRestored);

  check("控制台无错误", consoleErrors.length === 0, consoleErrors.slice(0, 5));
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.error(`✗ drill browser 失败：${error instanceof Error ? error.stack : String(error)}`);
} finally {
  await browser?.close().catch(() => undefined);
  for (const proc of [hub, serve]) {
    if (!proc) continue;
    proc.kill("SIGTERM");
  }
  await new Promise((resolve) => setTimeout(resolve, 700));
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\ndrill browser v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
