#!/usr/bin/env node
/**
 * 工作流审批（引擎版）一键示例：`node scripts/run-workflow-approval-example.mjs`
 *
 * 复刻 verify:workflow 的回路（零 docker 零外网），但面向 examples/workflow-approval：
 *   PGlite socket（Postgres 协议）→ 引擎 migrate+seed → 引擎 api（RS256，JWKS 指向 modu 作 IdP）
 *   → modu serve（HMAC hook 回调写 modu_app.wf_events）→ 发起 expense-approval 实例
 *   → 主管/财务两级审批推进到 completed → 引擎 outbox HMAC 回调 → 打印 modu 真表核行。
 *
 * 固定端口（与 example 的 integrations/reconcile 端点一致）：
 *   engine 37666 · modu 37667 · pglite socket 37668
 * 前置：`npm run workflow:install`（vendored 依赖；verify:workflow 同前置）。
 * 退出码 0 = 回路走通；非 0 = 见输出（清理临时数据后退出）。
 */
import { spawn, spawnSync } from "node:child_process";
import { createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = path.join(root, "workflow-server");
const exampleDir = path.join(root, "examples", "workflow-approval");
const enginePort = 37666;
const moduPort = 37667;
const pgPort = 37668;
const secret = "run-workflow-approval-hmac-secret"; // secret-scan: allow（本地示例固定 HMAC，非真实凭据）
const issuer = "mesa-workflow-approval";
const tenantId = "11111111-1111-7111-8111-111111111111";
const users = {
  u1: "10000000-0000-7000-8000-000000000001",
  u4: "10000000-0000-7000-8000-000000000004",
  u5: "10000000-0000-7000-8000-000000000005",
};

let step = 0;
function info(message) {
  step += 1;
  console.log(`[${String(step).padStart(2, "0")}] ${message}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function prReady(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
    socket.setTimeout(1500, () => { socket.destroy(); resolve(false); });
  });
}
async function waitReady(name, check, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(600);
  }
  throw new Error(`${name} 未在 ${Math.round(timeoutMs / 1000)}s 内就绪`);
}
async function fetchJson(url, init) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000), ...init });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}
function mintRc256Token(privateKeyPem, { sub, tenantId, issuer }) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = enc({ alg: "RS256", typ: "JWT" });
  const now = Math.floor(Date.now() / 1000);
  const payload = enc({ sub, tid: tenantId, iss: issuer, iat: now, exp: now + 3600 });
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKeyPem).toString("base64url")}`;
}
const tmp = mkdtempSync(path.join(os.tmpdir(), "mesa-wf-approval-example-"));
const children = [];
function track(child) {
  children.push(child);
  return child;
}
async function stopAll() {
  for (const child of children.reverse()) {
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.race([new Promise((done) => child.once("exit", done)), sleep(4000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {}
  }
}

try {
  if (!existsSync(path.join(serverDir, "node_modules"))) {
    console.error("✗ 缺 vendored 依赖：先跑 npm run workflow:install");
    process.exit(2);
  }
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const keyDir = path.join(tmp, "keys");
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(path.join(keyDir, "id.pem"), pem);
  writeFileSync(path.join(keyDir, "id.pub"), pubPem);

  info(`启动 PGlite socket（Postgres 协议）@${pgPort}`);
  track(spawn("node", ["scripts/dev-pg.mjs"], { cwd: serverDir, env: { ...process.env, PGLITE_PORT: String(pgPort), PGLITE_DIR: path.join(tmp, "pglite"), PGLITE_MAX_CONNECTIONS: "20" }, stdio: ["ignore", "pipe", "pipe"] }));
  await waitReady("pglite", () => prReady(pgPort), 60_000);
  const dsn = `postgres://postgres:postgres@127.0.0.1:${pgPort}/postgres`;

  info("引擎 schema 迁移 + demo 种子（目录/角色/已发布定义 expense-approval）");
  for (const script of ["db:migrate", "db:seed"]) {
    const result = spawnSync("npm", ["run", script], { cwd: serverDir, encoding: "utf8", timeout: 300_000, env: { ...process.env, DATABASE_URL: dsn } });
    if (result.status !== 0) throw new Error(`${script} 失败：${`${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-400)}`);
  }

  info("构建引擎 api（tsc）");
  const built = spawnSync("npm", ["run", "build", "-w", "@workflow/api"], { cwd: serverDir, encoding: "utf8", timeout: 300_000 });
  if (built.status !== 0) throw new Error(`engine api 构建失败：${`${built.stdout ?? ""}${built.stderr ?? ""}`.slice(-400)}`);

  info(`启动引擎 api @${enginePort}（JWKS → modu，webhook → modu hook）`);
  const engineEnv = {
    ...process.env,
    PORT: String(enginePort),
    DATABASE_URL: dsn,
    AUTH_JWKS_URL: `http://127.0.0.1:${moduPort}/.well-known/jwks.json`,
    AUTH_ISSUER: issuer,
    AUTH_ALGORITHMS: "RS256",
    OUTBOX_WEBHOOK_URL: `http://127.0.0.1:${moduPort}/api/hooks/wf-callback`,
    OUTBOX_WEBHOOK_SECRET: secret,
    OUTBOX_WORKER: "true",
    TIMER_WORKER: "false",
    TRIGGER_WORKER: "false",
    NODE_ENV: "development",
    AUTO_MIGRATE: "false",
  };
  delete engineEnv.AUTH_SECRET;
  track(spawn("npm", ["run", "start", "-w", "@workflow/api"], { cwd: serverDir, env: engineEnv, stdio: ["ignore", "pipe", "pipe"] }));
  await waitReady("engine api", async () => (await fetchJson(`http://127.0.0.1:${enginePort}/healthz`)).status === 200);

  info(`启动 modu serve @${moduPort}（示例项目 examples/workflow-approval）`);
  track(spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_PROJECT_DIR: exampleDir,
      VITE_PORT_SERVER: String(moduPort),
      MODU_AUTH_DISABLED: "1",
      MODU_JWT_PRIVATE_KEY_FILE: path.join(keyDir, "id.pem"),
      MODU_JWT_PUBLIC_KEY_FILE: path.join(keyDir, "id.pub"),
      WORKFLOW_HOOK_SECRET: secret,
      MODU_SCHEDULER_LOCK: "off",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }));
  await waitReady("modu serve", async () => (await fetchJson(`http://127.0.0.1:${moduPort}/health`)).status === 200);
  const jwks = await fetchJson(`http://127.0.0.1:${moduPort}/.well-known/jwks.json`);
  if (jwks.status !== 200) throw new Error("modu JWKS 端点不可用");

  const token = (sub) => mintRc256Token(pem, { sub, tenantId, issuer });
  const bearer = (sub) => ({ authorization: `Bearer ${token(sub)}`, "content-type": "application/json" });
  const me = await fetchJson(`http://127.0.0.1:${enginePort}/v1/me`, { headers: bearer(users.u1) });
  if (me.status !== 200) throw new Error(`跨进程验签失败：${JSON.stringify(me.body).slice(0, 200)}`);

  info("发起 expense-approval 实例（幂等键 Idempotency-Key）");
  const started = await fetchJson(`http://127.0.0.1:${enginePort}/v1/instances`, {
    method: "POST",
    headers: { ...bearer(users.u1), "Idempotency-Key": `example-${process.pid}` },
    body: JSON.stringify({
      definitionKey: "expense-approval",
      businessKey: `WF-EXAMPLE-${process.pid}`,
      title: "工作流审批示例",
      formData: { type: "travel", reason: "示例回路", amount: 100, occurredAt: new Date().toISOString().slice(0, 10), backup: users.u5 },
    }),
  });
  if (started.status !== 201) throw new Error(`发起失败：${JSON.stringify(started.body).slice(0, 300)}`);
  const instanceId = started.body?.id;
  info(`实例已发起：${instanceId}`);

  async function approveAs(sub, opinion) {
    const detail = await fetchJson(`http://127.0.0.1:${enginePort}/v1/instances/${instanceId}`, { headers: bearer(sub) });
    const pending = (detail.body?.tasks ?? []).find((task) => task.status === "pending");
    if (!pending) throw new Error(`没有待办任务（${sub}）`);
    const acted = await fetchJson(`http://127.0.0.1:${enginePort}/v1/instances/${instanceId}/actions/approve`, {
      method: "POST",
      headers: bearer(sub),
      body: JSON.stringify({ taskId: pending.id, opinion }),
    });
    if (![200, 201].includes(acted.status)) throw new Error(`审批失败（${sub}）：${JSON.stringify(acted.body).slice(0, 300)}`);
  }
  info("主管审批（表单 backup 指定 u5）");
  await approveAs(users.u5, "示例：主管通过");
  info("财务审批（finance 角色 u4）");
  await approveAs(users.u4, "示例：财务通过");
  const finalState = await fetchJson(`http://127.0.0.1:${enginePort}/v1/instances/${instanceId}`, { headers: bearer(users.u1) });
  const status = finalState.body?.status ?? finalState.body?.summary?.status;
  if (status !== "completed") throw new Error(`实例未 completed：${status}`);
  info("实例终态 completed；等待引擎 outbox HMAC 回调落 modu");

  await sleep(9000);
  info("直查 modu 真表核行（modu_app.wf_events）");
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir: path.join(exampleDir, ".modu", ".data", "app") });
  let events = [];
  try {
    events = (await db.query("select event_type, aggregate_id from modu_app.wf_events order by received_at")).rows;
  } finally {
    await db.close();
  }
  console.log(JSON.stringify({ ok: true, instanceId, status, events }, null, 2));
  if (!events.some((row) => row.event_type === "instance.completed")) throw new Error("回调未落 instance.completed");
  console.log(`\n✓ 工作流审批回路走通：实例 ${instanceId} → completed → 回调落 modu_app.wf_events（${events.length} 行）`);
  process.exitCode = 0;
} catch (error) {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await stopAll();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(path.join(exampleDir, ".modu", ".data"), { recursive: true, force: true });
  rmSync(path.join(exampleDir, ".modu", ".backup"), { recursive: true, force: true });
  rmSync(path.join(exampleDir, ".modu", "audit"), { recursive: true, force: true });
  rmSync(path.join(exampleDir, ".modu", ".data.lock"), { force: true });
}
