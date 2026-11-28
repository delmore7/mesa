#!/usr/bin/env node
/**
 * Clean-room 服务验收（P4/P5，按需）：new → pack apply → serve → 登录 → 配置/数据可用。
 * 不在 verify:all 默认跑：要起真 serve 进程，单独 `npm run verify:clean-room:server`。
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-clean-server-"));
const projectDir = path.join(tmp, "demo");
const packDir = path.join(tmp, "pm.core");
let server;
let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args) {
  return execFileSync(process.execPath, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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
async function waitHealth(base, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return await response.json();
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`serve /health 未就绪：${base}`);
}

try {
  console.log("clean-room server v1");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, "models.json"), JSON.stringify([{ version: 1, id: "task", table: "tasks", title: "任务", columns: [{ name: "title", type: "string", required: true }] }]));
  writeFileSync(path.join(packDir, "commands.json"), JSON.stringify([{ id: "task.create", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.tasks", values: { title: "$input.title" } }] }]));
  writeFileSync(path.join(packDir, "task-list.json"), JSON.stringify({ version: 2, id: "task-list", title: "任务", root: "root", elements: { root: { type: "Stack", props: { direction: "vertical" }, children: ["title"] }, title: { type: "Text", props: { text: "任务" } } } }));
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.0.0", contributions: { models: "models.json", commands: "commands.json", specs: ["task-list.json"] } }, null, 2));

  run([path.join(root, "scripts/modu.mjs"), "new", projectDir, "--id", "demo", "--title", "Demo"]);
  mkdirSync(path.join(projectDir, ".modu", "specs"), { recursive: true });
  writeFileSync(path.join(projectDir, ".modu", "models.json"), readFileSync(path.join(packDir, "models.json")));
  writeFileSync(path.join(projectDir, ".modu", "commands.json"), readFileSync(path.join(packDir, "commands.json")));
  writeFileSync(path.join(projectDir, ".modu", "specs", "task-list.json"), readFileSync(path.join(packDir, "task-list.json")));
  check("new + 项目配置完成", existsSync(path.join(projectDir, ".modu", "models.json")) && existsSync(path.join(projectDir, ".modu", "specs", "task-list.json")));

  writeFileSync(path.join(projectDir, ".modu", "iam.json"), JSON.stringify({
    version: 1,
    users: [{ id: "u-admin", username: "admin", nickname: "管理员", status: "active" }],
    roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }],
    userRoles: [{ userId: "u-admin", roleId: "r-super" }],
    rolePermissions: [],
    orgs: [],
  }));
  run([path.join(root, "scripts/modu.mjs"), "admin", "credential", "set", "--project", projectDir, "--username", "admin", "--password", "Passw0rd!"]);
  check("admin credential 设置", existsSync(path.join(projectDir, ".modu", ".data", "system")) || existsSync(path.join(projectDir, ".modu", ".data")), "data dir");

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "clean-room-server" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  server.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  server.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const health = await waitHealth(base);
  check("serve /health 就绪且项目身份正确", health.ok === true && health.appId === "demo", health);

  const loginResponse = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "Passw0rd!" }) });
  const login = await loginResponse.json();
  check("登录成功", loginResponse.status === 200 && typeof login.token === "string" && login.user?.id === "u-admin", login);
  const auth = { authorization: `Bearer ${login.token}` };

  const configResponse = await fetch(`${base}/__modu/config`);
  const config = await configResponse.json();
  check("只读配置含数据包页面", Array.isArray(config.pages) && config.pages.some((page) => page.id === "task-list"), config.pages?.map((page) => page.id));

  const datasources = JSON.parse(readFileSync(path.join(projectDir, ".modu", "datasources.json"), "utf8"));
  const ds = datasources.find((item) => item.kind === "pglite")?.id;
  const dataResponse = await fetch(`${base}/api/data/${encodeURIComponent(ds)}/modu_app.tasks?select=*`, { headers: auth });
  check("登录后读项目库资源", dataResponse.status === 200, { status: dataResponse.status, body: await dataResponse.text() });
} catch (error) {
  failed += 1;
  console.error(`✗ clean-room server 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (server) {
    server.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!server.killed) server.kill("SIGKILL");
  }
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nclean-room server v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
