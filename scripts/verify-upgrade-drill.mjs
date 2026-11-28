#!/usr/bin/env node
/**
 * 升级/回滚演练（P5，按需）：serve + 登录 + 命令写数据 → pack upgrade → 重启 → 数据保留 → rollback → 再重启。
 * 不验证二进制替换（需要构建三平台产物）；验证「包 + 数据 + 重启」这一层。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-upgrade-"));
const projectDir = path.join(tmp, "demo");
const packDir = path.join(tmp, "pm.core");
let passed = 0;
let failed = 0;
let server;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args) {
  try {
    return execFileSync(process.execPath, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`命令失败：${args.join(" ")}\n${error.stdout ?? ""}${error.stderr ?? ""}`);
  }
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
async function start() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "upgrade-drill" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return base;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`serve 未就绪：${base}`);
}
async function login(base) {
  const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "Passw0rd!" }) });
  const body = await response.json();
  if (response.status !== 200 || !body.token) throw new Error(`登录失败：${JSON.stringify(body)}`);
  return { authorization: `Bearer ${body.token}` };
}
async function stop() {
  if (!server) return;
  const proc = server;
  server = undefined;
  proc.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 600));
  if (!proc.killed) proc.kill("SIGKILL");
}

try {
  console.log("upgrade drill v1");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, "models.json"), JSON.stringify([{ version: 1, id: "task", table: "tasks", title: "任务", columns: [{ name: "title", type: "string", required: true }] }]));
  writeFileSync(path.join(packDir, "commands.json"), JSON.stringify([{ id: "task.create", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.tasks", values: { title: "$input.title" } }] }]));
  writeFileSync(path.join(packDir, "task-list.json"), JSON.stringify({ version: 2, id: "task-list", title: "任务", root: "root", elements: { root: { type: "Stack", props: { direction: "vertical" }, children: ["title"] }, title: { type: "Text", props: { text: "任务" } } } }));
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.0.0", contributions: { models: "models.json", commands: "commands.json", specs: ["task-list.json"] } }, null, 2));

  run([path.join(root, "scripts/modu.mjs"), "new", projectDir, "--id", "demo", "--title", "Demo"]);
  run([path.join(root, "scripts/modu.mjs"), "pack", "apply", packDir, "--project", projectDir, "--json"]);
  const datasources = JSON.parse(readFileSync(path.join(projectDir, ".modu", "datasources.json"), "utf8"));
  const ds = datasources.find((item) => item.kind === "pglite")?.id ?? datasources[0]?.id ?? "proj";
  writeFileSync(path.join(projectDir, ".modu", "iam.json"), JSON.stringify({ version: 1, users: [{ id: "u-admin", username: "admin", nickname: "管理员", status: "active" }], roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }], userRoles: [{ userId: "u-admin", roleId: "r-super" }], rolePermissions: [], orgs: [] }));
  run([path.join(root, "scripts/modu.mjs"), "admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);

  let base = await start();
  let auth = await login(base);
  const commandResponse = await fetch(`${base}/api/cmd/task.create`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ input: { k: "drill-1", title: "升级前" } }) });
  const commandBody = await commandResponse.json();
  check("命令写入业务数据", commandResponse.status === 200 && commandBody.ok === true, commandBody);
  const before = await (await fetch(`${base}/api/data/${encodeURIComponent(ds)}/modu_app.tasks?select=*`, { headers: auth })).json();
  check("升级前数据存在", Array.isArray(before) && before.length === 1, JSON.stringify(before));
  await stop();

  writeFileSync(path.join(packDir, "task-detail.json"), JSON.stringify({ version: 2, id: "task-detail", title: "任务详情", root: "root", elements: { root: { type: "Card", props: { title: "详情" } } } }));
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.1.0", contributions: { models: "models.json", commands: "commands.json", specs: ["task-list.json", "task-detail.json"] } }, null, 2));
  run([path.join(root, "scripts/modu.mjs"), "pack", "upgrade", packDir, "--project", projectDir, "--json"]);

  base = await start();
  auth = await login(base);
  const configAfterUpgrade = await (await fetch(`${base}/__modu/config`)).json();
  check("升级后新页面出现", configAfterUpgrade.pages.some((page) => page.id === "task-detail"), configAfterUpgrade.pages?.map((page) => page.id));
  const afterUpgrade = await (await fetch(`${base}/api/data/${encodeURIComponent(ds)}/modu_app.tasks?select=*`, { headers: auth })).json();
  check("升级重启后数据保留", Array.isArray(afterUpgrade) && afterUpgrade.length === 1, afterUpgrade);
  await stop();

  run([path.join(root, "scripts/modu.mjs"), "pack", "rollback", "pm.core", "--project", projectDir, "--json"]);
  base = await start();
  auth = await login(base);
  const configAfterRollback = await (await fetch(`${base}/__modu/config`)).json();
  check("回滚后新页面消失", !configAfterRollback.pages.some((page) => page.id === "task-detail"), configAfterRollback.pages?.map((page) => page.id));
  const afterRollback = await (await fetch(`${base}/api/data/${encodeURIComponent(ds)}/modu_app.tasks?select=*`, { headers: auth })).json();
  check("回滚重启后数据保留", Array.isArray(afterRollback) && afterRollback.length === 1, afterRollback);
} catch (error) {
  failed += 1;
  console.error(`✗ upgrade drill 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stop();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nupgrade drill v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
