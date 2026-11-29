#!/usr/bin/env node
/**
 * 工作流引擎内化门禁（L184，workflow-internalization.md §M2）：
 *
 *   node scripts/verify-workflow.mjs            # 双层全跑
 *   node scripts/verify-workflow.mjs --static   # 只跑零网络层（vendored 契约/场景/单测）
 *
 * 层 1（零网络）：vendored workflow-server / workflow-workbench 自带测试
 *   （contracts:check + contracts:lint + conformance:check + node:test 单元）——
 *   收编后的契约与场景在 Mesa 仓内可复现。
 * 层 2（回路，真跑双进程，零 docker 零外网）：
 *   PGlite socket（Postgres 协议）→ migrate+seed → engine api（RS256 模式，
 *   AUTH_JWKS_URL 指向 modu 的 /.well-known/jwks.json）→ modu serve（同钥作 IdP）→
 *   断言链：JWKS 跨进程验签（含错钥 401 负例）→ 种子定义在案 → Idempotency-Key 幂等发起 →
 *   主管/财务两级审批推进到 completed → 引擎 outbox webhook HMAC 回调 modu hook 落库
 *   （payload 键 → 信封根回退取值）→ 篡改签名 401 负例 → 停服后直查 modu 真表核行。
 *
 * 前置：`npm run workflow:install`（vendored 依赖安装；缺 node_modules 本门禁明确红，
 * 不静默跳过——按需门禁不进 verify:all，理由在 scripts/verify-all.mjs EXCLUDED）。
 */
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, createSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverDir = path.join(root, "workflow-server");
const workbenchDir = path.join(root, "workflow-workbench");
const staticOnly = process.argv.includes("--static");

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probeFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function fetchJson(url, init) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000), ...init });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

async function waitFor(name, fn, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last.ok) return last;
    await sleep(intervalMs);
  }
  return { ok: false, ...last };
}

/** RS256 JWT（node:crypto 手签；claims 按 engine auth-token.ts 惯例：sub + tid + iss） */
function mintRc256Token(privateKeyPem, { sub, tenantId, issuer }) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = enc({ alg: "RS256", typ: "JWT" });
  const now = Math.floor(Date.now() / 1000);
  const payload = enc({ sub, tid: tenantId, iss: issuer, iat: now, exp: now + 3600 });
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(privateKeyPem).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function spawnProc(name, command, args, options, readyCheck, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let log = "";
    const append = (chunk) => (log += String(chunk));
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${name} 未在 ${Math.round(timeoutMs / 1000)}s 内就绪：${log.slice(-600)}`));
    }, timeoutMs);
    const poll = async () => {
      if (child.exitCode !== null) {
        clearTimeout(timer);
        reject(new Error(`${name} 提前退出（${child.exitCode}）：${log.slice(-600)}`));
        return;
      }
      let ready;
      try {
        ready = await readyCheck();
      } catch {
        ready = false;
      }
      if (ready) {
        clearTimeout(timer);
        resolve({ child, log, stop: () => new Promise((done) => child.once("exit", done)) });
        return;
      }
      setTimeout(poll, 500);
    };
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (!child.killed) reject(new Error(`${name} 提前退出（${code}）：${log.slice(-600)}`));
    });
    poll();
  });
}

const children = [];
async function stopAll() {
  for (const child of children.reverse()) {
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.race([new Promise((done) => child.once("exit", done)), sleep(4000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {}
  }
}

// ─────────────────────────── 层 0：前置 ───────────────────────────
console.log("=== 0. 前置 ===");
check("workflow-server 已收编（VENDORED.md 在案）", existsSync(path.join(serverDir, "VENDORED.md")));
check("workflow-workbench 已收编", existsSync(path.join(workbenchDir, "VENDORED.md")));
const depsReady = existsSync(path.join(serverDir, "node_modules")) && existsSync(path.join(workbenchDir, "node_modules"));
check("vendored 依赖已安装（缺则先跑 npm run workflow:install）", depsReady);
if (!depsReady || !existsSync(path.join(serverDir, "VENDORED.md"))) {
  console.log(`\n✗ verify:workflow：${passed}/${passed + failed} 通过，失败：${failures.join("、")}`);
  process.exit(1);
}

// ─────────────────────────── 层 1：零网络 ───────────────────────────
console.log("=== 1. vendored 契约/场景/单测（零网络） ===");
{
  // engine/sdk 等包的测试消费 dist/——先跑根 build（各 workspace 有序构建 + gen:sdk），产物可缓存复跑
  const build = spawnSync("npm", ["run", "build"], { cwd: serverDir, encoding: "utf8", timeout: 15 * 60_000 });
  check("workflow-server 构建（per-workspace + gen:sdk）", build.status === 0, `${build.stdout ?? ""}${build.stderr ?? ""}`.slice(-500));
  const server = spawnSync("npm", ["test"], { cwd: serverDir, encoding: "utf8", timeout: 15 * 60_000 });
  check("workflow-server npm test（contracts/conformance/单测）", server.status === 0, `${server.stdout ?? ""}${server.stderr ?? ""}`.slice(-500));
  const bench = spawnSync("npm", ["test"], { cwd: workbenchDir, encoding: "utf8", timeout: 5 * 60_000 });
  check("workflow-workbench npm test（form-runtime/表达式）", bench.status === 0, `${bench.stdout ?? ""}${bench.stderr ?? ""}`.slice(-500));
}
if (staticOnly) {
  console.log(`\n${failed === 0 ? "✓" : "✗"} verify:workflow（--static）：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
  process.exit(failed === 0 ? 0 : 1);
}

// ─────────────────────────── 层 2：回路（双进程真跑） ───────────────────────────
console.log("=== 2. 回路：modu IdP ↔ engine ↔ HMAC 回调 ===");
const enginePort = 37700 + (process.pid % 100);
const moduPort = enginePort + 1;
const pgPort = enginePort + 2;
const secret = "verify-workflow-hmac-secret"; // secret-scan: allow（门禁固定 HMAC，非真实凭据）
const issuer = "mesa-verify";
const tenantId = "11111111-1111-7111-8111-111111111111";
const users = {
  u1: "10000000-0000-7000-8000-000000000001", // member/tenant_admin/employee/manager —— 发起人
  u4: "10000000-0000-7000-8000-000000000004", // finance —— 第二步审批
  u5: "10000000-0000-7000-8000-000000000005", // manager —— 表单 backup 字段指定的第一步审批人
};

const engine = (route, init, port = enginePort) => fetchJson(`http://127.0.0.1:${port}${route}`, init);
const bearer = (token) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });

const tmp = mkdtempSync(path.join(os.tmpdir(), "mesa-verify-workflow-"));
try {
  // 0) 端口与密钥
  for (const port of [enginePort, moduPort, pgPort]) check(`端口 ${port} 空闲`, await probeFree(port));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const wrongPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const keyDir = path.join(tmp, "keys");
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(path.join(keyDir, "id.pem"), pem);
  writeFileSync(path.join(keyDir, "id.pub"), pubPem);

  // modu 项目 fixture：wf_events 真表 + HMAC hook（payload 键映射，缺省回退信封根）
  const fixture = path.join(tmp, "project");
  const modu = path.join(fixture, ".modu");
  for (const dir of ["extensions/generic", "scripts"]) mkdirSync(path.join(modu, dir), { recursive: true });
  const write = (rel, value) => writeFileSync(path.join(modu, rel), JSON.stringify(value, null, 2));
  write("project.json", { version: 1, id: "wf-verify", title: "工作流回路自检", defaultRoute: "/" });
  write("models.json", [
    {
      version: 1,
      id: "wf_events",
      table: "wf_events",
      title: "引擎回调事件",
      columns: [
        { name: "event_type", type: "string" },
        { name: "aggregate_id", type: "string" },
        { name: "occurred_at", type: "string" },
        { name: "received_at", type: "string" },
      ],
    },
  ]);
  write("commands.json", []);
  writeFileSync(
    path.join(modu, "hooks.json"),
    JSON.stringify(
      [
        {
          id: "wf-verify",
          into: "modu_app.wf_events",
          fields: { eventType: "event_type", aggregateId: "aggregate_id", occurredAt: "occurred_at" },
          signature: { secretRef: "WORKFLOW_HOOK_SECRET" },
        },
      ],
      null,
      2,
    ),
  );
  for (const file of ["integrations.json", "rules.json", "schedules.json", "menus.json", "iam.json"]) {
    writeFileSync(path.join(modu, file), file === "iam.json" ? '{"version":1,"orgs":[],"roles":[],"users":[],"userRoles":[],"rolePermissions":[]}' : "[]");
  }

  // 1) PGlite socket（Postgres 协议）
  const pglite = spawn("node", ["scripts/dev-pg.mjs"], {
    cwd: serverDir,
    env: { ...process.env, PGLITE_PORT: String(pgPort), PGLITE_DIR: path.join(tmp, "pglite"), PGLITE_MAX_CONNECTIONS: "20" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(pglite);
  const dsn = `postgres://postgres:postgres@127.0.0.1:${pgPort}/postgres`;
  // dev-pg 的就绪信号走 stdout 行；直接轮询 TCP 端口更可靠
  const pgUp = await waitFor("pglite 端口", async () => {
    const response = await new Promise((resolve) => {
      const socket = net.createConnection(pgPort, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
      socket.setTimeout(1500, () => { socket.destroy(); resolve(false); });
    });
    return { ok: response };
  }, 45_000, 800);
  check("PGlite socket（Postgres 协议）就绪", pgUp.ok, pgUp.ok ? dsn : "超时");

  // 2) migrate + seed
  const migrate = spawnSync("npm", ["run", "db:migrate"], { cwd: serverDir, encoding: "utf8", timeout: 180_000, env: { ...process.env, DATABASE_URL: dsn } });
  check("workflow schema 迁移（34 表）", migrate.status === 0, `${migrate.stdout ?? ""}${migrate.stderr ?? ""}`.slice(-400));
  const seed = spawnSync("npm", ["run", "db:seed"], { cwd: serverDir, encoding: "utf8", timeout: 180_000, env: { ...process.env, DATABASE_URL: dsn } });
  check("demo 种子（目录/角色/已发布定义）", seed.status === 0, `${seed.stdout ?? ""}${seed.stderr ?? ""}`.slice(-400));

  // 3) engine api（RS256 + JWKS 指向 modu；内联 outbox worker 投 HMAC webhook）
  const apiBuilt = spawnSync("npm", ["run", "build", "-w", "@workflow/api"], { cwd: serverDir, encoding: "utf8", timeout: 300_000 });
  check("engine api 构建（tsc）", apiBuilt.status === 0, `${apiBuilt.stdout ?? ""}${apiBuilt.stderr ?? ""}`.slice(-400));
  const engineEnv = {
    ...process.env,
    PORT: String(enginePort),
    DATABASE_URL: dsn,
    AUTH_JWKS_URL: `http://127.0.0.1:${moduPort}/.well-known/jwks.json`,
    AUTH_ISSUER: issuer,
    AUTH_ALGORITHMS: "RS256",
    OUTBOX_WEBHOOK_URL: `http://127.0.0.1:${moduPort}/api/hooks/wf-verify`,
    OUTBOX_WEBHOOK_SECRET: secret,
    OUTBOX_WORKER: "true",
    TIMER_WORKER: "false",
    TRIGGER_WORKER: "false",
    NODE_ENV: "development",
    AUTO_MIGRATE: "false",
  };
  delete engineEnv.AUTH_SECRET;
  const engineProc = await spawnProc(
    "engine api",
    "npm",
    ["run", "start", "-w", "@workflow/api"],
    { cwd: serverDir, env: engineEnv },
    async () => (await engine("/healthz")).status === 200,
    180_000,
  );
  children.push(engineProc.child);
  check("engine api 就绪（/healthz）", true);

  // 4) modu serve（IdP：RS256 私钥 → JWKS；HMAC hook env）
  const moduProc = await spawnProc(
    "modu serve",
    process.execPath,
    ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"],
    {
      cwd: root,
      env: {
        ...process.env,
        MODU_PROJECT_DIR: fixture,
        VITE_PORT_SERVER: String(moduPort),
        MODU_AUTH_DISABLED: "1",
        MODU_JWT_PRIVATE_KEY_FILE: path.join(keyDir, "id.pem"),
        MODU_JWT_PUBLIC_KEY_FILE: path.join(keyDir, "id.pub"),
        WORKFLOW_HOOK_SECRET: secret,
        MODU_SCHEDULER_LOCK: "off",
      },
    },
    async () => (await fetchJson(`http://127.0.0.1:${moduPort}/health`)).status === 200,
    180_000,
  );
  children.push(moduProc.child);
  const jwks = await fetchJson(`http://127.0.0.1:${moduPort}/.well-known/jwks.json`);
  check("modu JWKS 端点（RS256 已发布）", jwks.status === 200 && jwks.body?.keys?.[0]?.kty === "RSA", jwks.body);

  // 5) 跨进程验签：modu 签 token → engine 验
  const u1Token = mintRc256Token(pem, { sub: users.u1, tenantId, issuer });
  const me = await engine("/v1/me", { headers: bearer(u1Token) });
  check("modu IdP 签发 → engine JWKS 验签（/v1/me 200）", me.status === 200, me);
  const wrongToken = mintRc256Token(wrongPair.privateKey.export({ type: "pkcs8", format: "pem" }), { sub: users.u1, tenantId, issuer });
  const rejected = await engine("/v1/me", { headers: bearer(wrongToken) });
  check("错钥签名被拒（401）", rejected.status === 401, rejected);

  // 6) 种子定义 + 幂等发起
  const defs = await engine("/v1/definitions", { headers: bearer(u1Token) });
  check("种子定义 expense-approval 已发布", defs.status === 200 && JSON.stringify(defs.body).includes("expense-approval"), String(defs.body).slice(0, 200));
  const idemKey = `verify-wf-${process.pid}`;
  const startBody = {
    definitionKey: "expense-approval",
    businessKey: `WF-VERIFY-${process.pid}`,
    title: "verify:workflow 回路",
    formData: { type: "travel", reason: "verify:workflow 回路自检", amount: 100, occurredAt: new Date().toISOString().slice(0, 10), backup: users.u5 },
  };
  const started = await engine("/v1/instances", { method: "POST", headers: { ...bearer(u1Token), "Idempotency-Key": idemKey }, body: JSON.stringify(startBody) });
  check("发起实例（201）", started.status === 201, started);
  const instanceId = started.body?.id;
  check("实例 id 在案", typeof instanceId === "string" && instanceId.length > 0, started.body);
  const replay = await engine("/v1/instances", { method: "POST", headers: { ...bearer(u1Token), "Idempotency-Key": idemKey }, body: JSON.stringify(startBody) });
  check("同 Idempotency-Key 重放 → 同一实例（幂等）", [200, 201].includes(replay.status) && replay.body?.id === instanceId, replay);

  // 7) 两级审批推进到 completed
  async function approveAs(userId, token, opinion) {
    const detail = await engine(`/v1/instances/${instanceId}`, { headers: bearer(token) });
    const pending = (detail.body?.tasks ?? []).find((task) => task.status === "pending");
    if (!pending) return { ok: false, detail: detail.body, step: "no-pending-task" };
    const acted = await engine(`/v1/instances/${instanceId}/actions/approve`, {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify({ taskId: pending.id, opinion }),
    });
    return { ok: acted.status === 200 || acted.status === 201, detail: acted, step: pending.id };
  }
  const mgrStep = await approveAs(users.u5, mintRc256Token(pem, { sub: users.u5, tenantId, issuer }), "verify-mgr 通过");
  check("主管步（表单 backup 指定 u5）通过", mgrStep.ok, mgrStep);
  const finStep = await approveAs(users.u4, mintRc256Token(pem, { sub: users.u4, tenantId, issuer }), "verify-fin 通过");
  check("财务步（finance 角色）通过", finStep.ok, finStep);
  const finalState = await engine(`/v1/instances/${instanceId}`, { headers: bearer(u1Token) });
  check("实例终态 completed", finalState.body?.status === "completed" || finalState.body?.summary?.status === "completed", {
    status: finalState.body?.status,
    summary: finalState.body?.summary?.status,
  });

  // 8) 引擎 outbox → modu hook（HMAC HTTP 回调，dev 回环形态的主路径）。桥 2s 轮询，宽限期后
  //    停 modu 直查真表核行——确定性优于猜端点形状。
  //    J4-3 已落地（2026-11-29）：终态 instance.completed / instance.failed 出进程走 outbox 信封（webhook-envelope v1
  //    兼容追加），hook 回调收敛为主路径，reconcile 降为兜底巡检（workflow-binding §10.1-C 语义已同步改写）。
  //    M3.1 回调省一跳（wfOutboxBridge）为真 PG 同机形态（MODU_WF_OUTBOX_DSN 开关）——PGlite socket 上
  //    跨连接写永久阻塞（实测），dev 回环不用桥；本层 8b 断言对两种投递形态通用。
  //    J4-3 已落地（2026-11-29）：终态 instance.completed / instance.failed 出进程走 outbox 信封（webhook-envelope v1
  //    兼容追加），hook 回调收敛为主路径，reconcile 降为兜底巡检（workflow-binding §10.1-C 语义已同步改写）。
  await sleep(9000);
  const tampered = await fetchJson(`http://127.0.0.1:${moduPort}/api/hooks/wf-verify`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-workflow-timestamp": String(Math.floor(Date.now() / 1000)), "x-workflow-signature": "sha256=" + "0".repeat(64) },
    body: JSON.stringify({ eventType: "instance.completed", aggregateId: instanceId, payload: {} }),
  });
  check("篡改签名被 modu hook 拒绝（401）", tampered.status === 401, tampered);

  // 9s 后二探：区分「interval 从未触发」（lastTickAt 仍 null）与「延迟/缓慢触发」
  moduProc.child.kill("SIGTERM");
  await moduProc.stop();
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir: path.join(fixture, ".modu", ".data", "app") });
  try {
    const rows = await db.query("select event_type, aggregate_id, occurred_at from modu_app.wf_events order by received_at");
    check("回调落 modu 真表（≥1 行、聚合 id 对得上）", rows.rows.length >= 1 && rows.rows.some((row) => row.aggregate_id === instanceId), rows.rows);
    check("instance.started 事件已投递（信封根键映射）", rows.rows.some((row) => row.event_type === "instance.started"), rows.rows.map((row) => row.event_type));
    check("instance.completed 事件已投递（终态事件面 J4-3）", rows.rows.some((row) => row.event_type === "instance.completed" && row.aggregate_id === instanceId), rows.rows.map((row) => row.event_type));
  } finally {
    await db.close();
  }

  // 8b) 引擎侧落账核行：workflow_outbox 全部进投递完成态（引擎词汇 = sent；HTTP 投递完成的对账面）
  const { Client } = await import("pg");
  const engineDb = new Client({ connectionString: dsn });
  await engineDb.connect();
  try {
    const outbox = await engineDb.query("select status, count(*)::int as count from workflow_outbox group by status");
    const byStatus = Object.fromEntries(outbox.rows.map((row) => [row.status, row.count]));
    const total = outbox.rows.reduce((sum, row) => sum + row.count, 0);
    const deliveredState = (byStatus.sent ?? 0) + (byStatus.delivered ?? 0);
    check(
      "引擎 outbox 全部落账（无 pending/dead 残留）",
      total > 0 && deliveredState === total && !byStatus.pending && !byStatus.dead && !byStatus.delivering,
      { byStatus, total },
    );
    const events = await engineDb.query("select event_type from workflow_outbox where event_type in ('instance.started','instance.completed') order by event_type");
    check("终态事件在引擎 outbox 在案（instance.started/completed）", events.rows.some((row) => row.event_type === "instance.started") && events.rows.some((row) => row.event_type === "instance.completed"), events.rows);
  } finally {
    await engineDb.end();
  }
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stopAll();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} verify:workflow：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
