#!/usr/bin/env node
/**
 * 登录限流 + /health 可观测字段门禁（任务 C）。
 *
 *   npm run verify:ratelimit
 *
 * 断言（6 组）：
 *  1. 同 username+IP 连续失败 5 次 → 第 6 次 429
 *  2. 锁定期内仍 429（带 retryAfterSeconds）
 *  3. 成功登录后清零（之前的失败不再触发锁定）
 *  4. 不同用户互不影响
 *  5. /health 含 observability 字段（schedules / outbox / metrics）
 *  6. 无失败时不锁（成功/首次失败路径都正常放行）
 *  7. 内存纪律：失败窗口衰减（跨窗口的旧失败不计入）、锁过期条目被清理、
 *     条目数不超过 MAX_ENTRIES（轮换 username/IP 的爆破不会撑爆进程内存）
 *  8. 可插拔存储：`MODU_RATELIMIT_STORE=file:<path>` 由 env 初始化（落盘 + 稳定形状），
 *     文件后端上策略同样生效；缺省仍是内存（5 连败照锁）；测试钩子可注入/恢复。
 *     跨进程累计由 `verify:instance-lock` 的 C 节用真实子进程实测。
 *
 * 实现：直接引入 modu-server 的 loginGuard（单进程内存 Map），再启一个
 * 带 IAM 的 server 实例，真打 /api/auth/login 与 /health；零外网。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  __debugSize,
  __resetForTest,
  __resetStoreForTest,
  __setClockForTest,
  __setStoreForTest,
  check as guardCheck,
  FAILURE_WINDOW_MS,
  initRateLimitStoreFromEnv,
  MAX_ENTRIES,
  recordFailure,
  recordSuccess,
} from "../modu-server/src/loginGuard.ts";
import { MemoryRateLimitStore } from "../modu-server/src/rateLimitStore.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 220)}`}`);
  }
}

// ---------------------------------------------------------------- 1. loginGuard 单测（不依赖 server）

function assertGuard() {
  const user = "guard-tester";
  const ip = "127.0.0.1";
  // 先清零（Map 是进程级单例，避免之前跑的残留）
  recordSuccess(user, ip);

  // 6. 无失败时不锁
  check("无失败时不锁（首次 check 返回 locked=false）", guardCheck(user, ip).locked === false);

  // 失败 4 次 → 仍未锁
  for (let i = 0; i < 4; i += 1) recordFailure(user, ip);
  check("连续失败 4 次尚未锁定", guardCheck(user, ip).locked === false);

  // 第 5 次失败 → 锁
  recordFailure(user, ip);
  const locked = guardCheck(user, ip);
  check("连续失败 5 次后锁定（locked=true）", locked.locked === true);
  check("锁定返回 retryAfterSeconds（60s 量级）", locked.retryAfterSeconds >= 1 && locked.retryAfterSeconds <= 60);

  // 2. 锁定期内仍 429（再次 check 仍 locked）
  check("锁定期内再次 check 仍 locked", guardCheck(user, ip).locked === true);

  // 3. 成功清零
  recordSuccess(user, ip);
  check("成功登录后清零（再次 check 未锁）", guardCheck(user, ip).locked === false);

  // 4. 不同用户互不影响：把 userA 打到锁，userB 仍未锁
  const userA = "guard-a";
  const userB = "guard-b";
  recordSuccess(userA, ip);
  recordSuccess(userB, ip);
  for (let i = 0; i < 5; i += 1) recordFailure(userA, ip);
  check("不同用户互不影响（A 锁定不波及 B）",
    guardCheck(userA, ip).locked === true && guardCheck(userB, ip).locked === false);
  // 清理
  recordSuccess(userA, ip);
  recordSuccess(userB, ip);
}

console.log("loginGuard 内存语义");
assertGuard();

// ---------------------------------------------------------------- 1b. 内存纪律（窗口衰减 / 清理 / 上界）

/**
 * 防护机制不能自己被打爆：
 *  - 失败计数必须随窗口衰减（旧失败不葬送用户）；
 *  - 锁过期条目必须被清理；
 *  - 条目数必须有上界（轮换 username/IP 的爆破是常态，不是例外）。
 * 用注入时钟断言，不 sleep、不依赖真实时间。
 */
function assertGuardHardening() {
  let nowMs = 1_760_000_000_000;
  __resetForTest();
  __setClockForTest(() => nowMs);

  // (a) 窗口衰减：4 次旧失败 + 跨窗口后再失败 1 次 ≠ 连续 5 次
  for (let i = 0; i < 4; i += 1) recordFailure("decay-user", "10.1.0.1");
  nowMs += FAILURE_WINDOW_MS + 1_000;
  recordFailure("decay-user", "10.1.0.1");
  check("失败窗口衰减：跨窗口的 4 次旧失败不计入（不误锁）",
    guardCheck("decay-user", "10.1.0.1").locked === false);

  // (b) 锁过期清理：锁到点后条目被清掉（不给过期状态长期占内存）
  __resetForTest();
  __setClockForTest(() => nowMs);
  for (let i = 0; i < 5; i += 1) recordFailure("expire-user", "10.1.0.2");
  check("窗口内 5 连败确实锁定（既有语义不变）", guardCheck("expire-user", "10.1.0.2").locked === true);
  const beforeCleanup = __debugSize();
  nowMs += 61_000;
  check("锁到期后 check 未锁", guardCheck("expire-user", "10.1.0.2").locked === false);
  check("锁到期条目被清理（条目数回落）", __debugSize() < beforeCleanup && __debugSize() === 0);

  // (c) 内存上界：轮换 username/IP 灌满也不超 MAX_ENTRIES
  __resetForTest();
  __setClockForTest(() => nowMs);
  for (let i = 0; i < MAX_ENTRIES + 50; i += 1) recordFailure(`flood-${i}`, `10.2.${i % 256}.${i % 251}`);
  check(`内存上界：条目数不超 ${MAX_ENTRIES}（轮换爆破不撑爆进程）`, __debugSize() <= MAX_ENTRIES);

  // 收尾：恢复真实时钟与空状态（后面的 server 集成段用真实时间）
  __resetForTest();
}

assertGuardHardening();

// ---------------------------------------------------------------- 1c. 可插拔存储（file 后端可由 env 初始化；内存仍是缺省）

/**
 * 多实例运行件（P0）：`MODU_RATELIMIT_STORE=file:<path>` 时用文件后端做**跨进程**累计，
 * 未配置时仍是内存（行为零变化）。策略（窗口衰减/上界/清理）对两种后端同一套——
 * 这里断言「换存储不换语义」，跨进程累计本身由 `verify:instance-lock` 用子进程实测。
 */
function assertPluggableStore() {
  const storeDir = mkdtempSync(path.join(os.tmpdir(), "modu-ratelimit-store-"));
  const filePath = path.join(storeDir, "login-guard.json");
  try {
    // (a) file 后端可由 env 初始化
    initRateLimitStoreFromEnv({ MODU_RATELIMIT_STORE: `file:${filePath}` });
    recordFailure("file-store-user", "10.3.0.1");
    check("MODU_RATELIMIT_STORE=file:<path> 由 env 初始化文件后端（落盘 + __debugSize 可见）",
      existsSync(filePath) && __debugSize() === 1);
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    check("文件后端内容 {version:1, entries:{...}}（跨进程可读的稳定形状）",
      parsed.version === 1 && typeof parsed.entries === "object" && parsed.entries !== null);

    // (b) 文件后端上窗口衰减策略同样生效（策略层对两种后端一致）
    __resetForTest();
    let nowMs = 1_760_000_000_000;
    __setClockForTest(() => nowMs);
    initRateLimitStoreFromEnv({ MODU_RATELIMIT_STORE: `file:${filePath}` });
    for (let i = 0; i < 4; i += 1) recordFailure("file-decay", "10.3.0.2");
    nowMs += FAILURE_WINDOW_MS + 1_000;
    recordFailure("file-decay", "10.3.0.2");
    check("文件后端同样有窗口衰减（跨窗口的旧失败不计入）", guardCheck("file-decay", "10.3.0.2").locked === false);

    // (c) 内存仍是缺省语义（未配置 → memory，5 连败照锁）
    __resetForTest();
    check("未配置 MODU_RATELIMIT_STORE → 内存后端（__debugSize 从 0 起）",
      initRateLimitStoreFromEnv({}).kind === "memory" && __debugSize() === 0);
    for (let i = 0; i < 5; i += 1) recordFailure("memory-default", "10.3.0.3");
    check("内存缺省语义不变：5 连败仍锁 60s", guardCheck("memory-default", "10.3.0.3").locked === true);

    // (d) 测试钩子可替换/恢复存储（不碰真实 env）
    const injected = new MemoryRateLimitStore();
    __setStoreForTest(injected);
    recordFailure("injected-user", "10.3.0.4");
    check("__setStoreForTest 注入的存储被使用（条目写进注入实例）",
      injected.size() === 1 && __debugSize() === 1);
    __resetStoreForTest();
    check("__resetStoreForTest 恢复默认内存存储（清空）", __debugSize() === 0);
  } finally {
    __resetForTest();
    rmSync(storeDir, { recursive: true, force: true });
  }
}

assertPluggableStore();

// ---------------------------------------------------------------- 2. /health 可观测字段 + 真登录端点集成

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-ratelimit-"));
const projectDir = path.join(tmp, "proj");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });

const IAM = {
  version: 1,
  users: [
    { id: "u-admin", username: "admin", nickname: "超管", status: "active", createdAt: 0, updatedAt: 0 },
  ],
  roles: [{ id: "r-super", code: "super_admin", name: "超管", isBuiltin: true, isProtected: true }],
  userRoles: [{ userId: "u-admin", roleId: "r-super" }],
  orgs: [{ id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 }],
  rolePermissions: [],
};
writeFileSync(path.join(projectDir, ".modu/iam.json"), JSON.stringify(IAM, null, 2));
writeFileSync(
  path.join(projectDir, ".modu/project.json"),
  JSON.stringify({ version: 1, id: "ratelimit-proj", title: "限流测试", auth: "iam" }),
);
writeFileSync(path.join(projectDir, ".modu/commands.json"), "[]");
writeFileSync(path.join(projectDir, ".modu/rules.json"), "[]");
writeFileSync(path.join(projectDir, ".modu/integrations.json"), "[]");
writeFileSync(path.join(projectDir, ".modu/machines.json"), "[]");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function seedCredential() {
  // 直接用 CommandService 给 u-admin 设口令（与 verify-runtime 同手法）
  const { CommandService } = await import(path.join(root, "modu-server", "src", "logicService.ts"));
  const svc = await CommandService.create({ projectDir, jwtSecret: "ratelimit-secret" });
  await svc.credentials.setPassword("u-admin", "admin-pass");
  await svc.close();
}

console.log("启动 modu-server + 设口令");
await seedCredential();

const port = await freePort();
const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "main.ts")], {
  cwd: root,
  env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_PROJECT_DIR: projectDir },
  stdio: ["ignore", "pipe", "pipe"],
});
const logs = [];
child.stdout.on("data", (c) => logs.push(String(c)));
child.stderr.on("data", (c) => logs.push(String(c)));

async function waitReady() {
  // 冷启动预算与 verify-server 同口径：PGlite 单个 create 实测可达 30s，一个应用要建两个
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return await r.json();
    } catch { /* not ready */ }
    if (logs.join("").includes("启动失败")) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server 启动超时：\n${logs.join("")}`);
}

try {
  await waitReady();

  // 5. /health 含 observability 字段
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  // metrics（O.logs/O.health，P1）：运行期计数必须存在，否则「服务是不是在报错」只能靠猜
  check("/health 含 observability.metrics（uptime/requests/errors/commands/routes）",
    health.observability
    && health.observability.metrics
    && typeof health.observability.metrics.uptimeSeconds === "number"
    && typeof health.observability.metrics.requests === "number"
    && typeof health.observability.metrics.errors?.["5xx"] === "number"
    && Array.isArray(health.observability.metrics.routes),
    JSON.stringify(health.observability?.metrics ?? null).slice(0, 250));
  check("/health 含 observability.schedules（count/ids/failing）",
    health.observability
    && health.observability.schedules
    && typeof health.observability.schedules.count === "number"
    && Array.isArray(health.observability.schedules.ids)
    && Array.isArray(health.observability.schedules.failing),
    health.observability);
  check("/health 含 observability.outbox（pending/deadLettered/skippedNoConsumer/oldestPendingAgeSeconds 或 null）",
    health.observability
    && health.observability.outbox !== undefined
    && (health.observability.outbox === null
      || (typeof health.observability.outbox.pending === "number"
        && typeof health.observability.outbox.deadLettered === "number"
        && typeof health.observability.outbox.skippedNoConsumer === "number"
        && (health.observability.outbox.oldestPendingAgeSeconds === null
          || typeof health.observability.outbox.oldestPendingAgeSeconds === "number"))),
    health.observability?.outbox);

  // 1. 5 次失败 → 429；2. 锁定期内仍 429
  const loginBase = `http://127.0.0.1:${port}/api/auth/login`;
  async function login(username, password) {
    const r = await fetch(loginBase, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    return { status: r.status, body: await r.json() };
  }

  const freshUser = "admin";
  // 前 4 次失败 → 401
  for (let i = 0; i < 4; i += 1) {
    const r = await login(freshUser, "wrong");
    check(`第 ${i + 1} 次失败 → 401`, r.status === 401, r.body);
  }
  // 第 5 次失败：计数达阈值，但本请求 check 发生在 recordFailure 之前，仍是 401
  const fifth = await login(freshUser, "wrong");
  check("第 5 次失败仍是 401（锁定在本次失败之后生效）", fifth.status === 401, fifth.body);

  // 第 6 次：check 命中锁定 → 429
  const blocked = await login(freshUser, "wrong");
  check("连续失败后下一次 → 429（锁定）", blocked.status === 429, blocked.body);
  check("429 响应含 retryAfterSeconds",
    blocked.status === 429 && typeof blocked.body?.retryAfterSeconds === "number", blocked.body);

  // 2. 锁定期内仍 429
  const stillBlocked = await login(freshUser, "admin-pass");
  check("锁定期内即便正确口令也仍 429", stillBlocked.status === 429, stillBlocked.body);
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} 项通过，${failed} 项失败`);
if (failed > 0) {
  console.error("失败项：", failures.join(", "));
  process.exit(1);
}
