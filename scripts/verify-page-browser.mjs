#!/usr/bin/env node
/**
 * 页面浏览器验收（P5，按需）：hub + serve + 登录 + 打开数据包页面。
 * 前置：modu-workbench/dist（npm run build:workbench）。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-page-browser-"));
const projectDir = path.join(tmp, "demo");
const packDir = path.join(tmp, "pm.core");
let passed = 0;
let failed = 0;
let serve;
let hub;
let browser;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`); }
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
async function waitHttp(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(1000) }); if (response.ok) return true; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

try {
  console.log("page browser v1");
  if (!existsSync(path.join(root, "modu-workbench", "dist", "index.html"))) throw new Error("缺少 modu-workbench/dist：先 npm run build:workbench");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, "models.json"), JSON.stringify([{ version: 1, id: "task", table: "tasks", title: "任务", columns: [{ name: "title", type: "string", required: true }] }]));
  writeFileSync(path.join(packDir, "task-list.json"), JSON.stringify({ version: 2, id: "task-list", title: "任务台账", root: "root", elements: { root: { type: "Stack", props: { direction: "vertical" }, children: ["title"] }, title: { type: "Text", props: { text: "页面验收通过" } } } }));
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.0.0", contributions: { models: "models.json", specs: ["task-list.json"] } }, null, 2));
  await run([path.join(root, "scripts", "modu.mjs"), "new", "--dir", projectDir, "--id", "demo", "--title", "Demo"]);
  await run([path.join(root, "scripts", "modu.mjs"), "pack", "apply", packDir, "--project", projectDir, "--json"]);
  writeFileSync(path.join(projectDir, ".modu", "iam.json"), JSON.stringify({ version: 1, users: [{ id: "u-admin", username: "admin", nickname: "管理员", status: "active" }], roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }], userRoles: [{ userId: "u-admin", roleId: "r-super" }], rolePermissions: [], orgs: [] }));
  await run([path.join(root, "scripts", "modu.mjs"), "admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);

  const servePort = await freePort();
  const hubPort = await freePort();
  serve = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root, env: { ...process.env, VITE_PORT_SERVER: String(servePort), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "page-browser" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const serveBase = `http://127.0.0.1:${servePort}`;
  check("serve 就绪", await waitHttp(`${serveBase}/health`));

  hub = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "hub", "--project", projectDir, "--port", String(hubPort)], {
    cwd: root, env: { ...process.env, MODU_HUB_SERVER: serveBase }, stdio: ["ignore", "pipe", "pipe"],
  });
  const hubBase = `http://127.0.0.1:${hubPort}`;
  check("hub 就绪", await waitHttp(`${hubBase}/?project=demo`));

  const { chromium } = await import("playwright");
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`${hubBase}/?project=demo`, { waitUntil: "networkidle" });
  await page.locator("#username").fill("admin");
  await page.locator("#password").fill("Passw0rd!");
  await page.locator("button[type=submit]").click();
  await page.waitForTimeout(1_500);
  check("浏览器登录进入工作台", !page.url().includes("/login"), page.url());
  await page.goto(`${hubBase}/?project=demo#/pages/task-list`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1_200);
  const body = await page.locator("body").innerText();
  check("数据包页面渲染", body.includes("页面验收通过"), body.slice(0, 300));
} catch (error) {
  failed += 1;
  console.error(`✗ page browser 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await browser?.close().catch(() => undefined);
  for (const proc of [hub, serve]) {
    if (!proc) continue;
    proc.kill("SIGTERM");
  }
  await new Promise((resolve) => setTimeout(resolve, 700));
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\npage browser v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
