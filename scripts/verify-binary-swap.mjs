#!/usr/bin/env node
/**
 * 二进制替换演练（P5，按需）：v1 二进制写数据 → 换成 v2 二进制重启 → 数据保留 → 换回 v1 → 数据仍在。
 * 前置：npm run build:binary。当前只演练本机平台；三平台交叉产物不在本门禁。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const platform = `${process.platform}-${process.arch}`;
const sourceBinary = path.join(root, "modu-server", "dist", "bin", `modu-${platform}`);
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-bin-swap-"));
const projectDir = path.join(tmp, "demo");
const v1 = path.join(tmp, "bin-v1", "modu");
const v2 = path.join(tmp, "bin-v2", "modu");
let passed = 0;
let failed = 0;
let server;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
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
async function start(binary) {
  if (!existsSync(binary)) throw new Error(`二进制不存在：${binary}`);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  server = spawn(binary, ["serve", "--project", projectDir], {
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "binary-swap" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (response.ok) return base;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`二进制 serve 未就绪：${binary}`);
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
async function rows(base, auth, ds) {
  const response = await fetch(`${base}/api/data/${encodeURIComponent(ds)}/modu_app.tasks?select=*`, { headers: auth });
  return await response.json();
}

try {
  console.log(`binary swap v1 (${platform})`);
  if (!existsSync(sourceBinary)) throw new Error(`缺少 ${sourceBinary}：先跑 npm run build:binary`);
  mkdirSync(path.dirname(v1), { recursive: true });
  mkdirSync(path.dirname(v2), { recursive: true });
  copyFileSync(sourceBinary, v1);
  copyFileSync(sourceBinary, v2);
  check("v1/v2 二进制就位", existsSync(v1) && existsSync(v2));

  const newResult = await new Promise((resolve) => {
    const child = spawn(v1, ["new", "--dir", projectDir, "--id", "demo", "--title", "Swap"]);
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.on("close", (code) => resolve({ code, output }));
  });
  check("v1 二进制 new", newResult.code === 0 && existsSync(path.join(projectDir, ".modu", "project.json")), newResult.output.slice(-200));
  writeFileSync(path.join(projectDir, ".modu", "iam.json"), JSON.stringify({ version: 1, users: [{ id: "u-admin", username: "admin", nickname: "管理员", status: "active" }], roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }], userRoles: [{ userId: "u-admin", roleId: "r-super" }], rolePermissions: [], orgs: [] }));
  await new Promise((resolve) => {
    const child = spawn(v1, ["admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);
    child.on("close", resolve);
  });
  writeFileSync(path.join(projectDir, ".modu", "models.json"), JSON.stringify([{ version: 1, id: "task", table: "tasks", title: "任务", columns: [{ name: "title", type: "string", required: true }] }]));
  writeFileSync(path.join(projectDir, ".modu", "commands.json"), JSON.stringify([{ id: "task.create", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.tasks", values: { title: "$input.title" } }] }]));
  const ds = JSON.parse(readFileSync(path.join(projectDir, ".modu", "datasources.json"), "utf8")).find((item) => item.kind === "pglite")?.id ?? "proj";

  let base = await start(v1);
  let auth = await login(base);
  const create = await fetch(`${base}/api/cmd/task.create`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ input: { k: "swap-1", title: "v1 数据" } }) });
  check("v1 写业务数据", create.status === 200, await create.text());

  await stop();
  base = await start(v2);
  auth = await login(base);
  const afterV2 = await rows(base, auth, ds);
  check("换 v2 二进制后数据保留", Array.isArray(afterV2) && afterV2.length === 1, afterV2);

  await stop();
  base = await start(v1);
  auth = await login(base);
  const afterRollback = await rows(base, auth, ds);
  check("换回 v1 后数据仍保留", Array.isArray(afterRollback) && afterRollback.length === 1, afterRollback);
} catch (error) {
  failed += 1;
  console.error(`✗ binary swap 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stop();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nbinary swap v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
