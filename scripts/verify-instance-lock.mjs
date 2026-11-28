#!/usr/bin/env node
/**
 * 多实例运行件门禁（P0）：调度文件锁单活 + 登录限流可插拔文件存储 + 数据目录独占锁。
 *
 *   npm run verify:instance-lock
 *
 * 背景：矩阵 §4 原先写着 L2.schedule「无分布式调度锁——多实例部署需外部编排保证单活」、
 * S.ratelimit「内存单进程语义——多实例需换共享存储」。本门禁守的就是把这两条**在单机多进程/
 * 共享卷范围内**做对的那部分：
 *
 *  A. `runLock.ts` 文件锁单元语义：原子创建 / 互斥 / 心跳续租 / 陈旧接管 / token 不匹配不误删 /
 *     目录自建 / TTL 环境变量；
 *  B. `startSchedulerWithLock` 装配层：只有 leader 才 `scheduler.start()`；第二个实例不启动并记
 *     明确日志；失锁 → 立刻停调度；`MODU_SCHEDULER_LOCK=off` 恒 leader；干净释放后下一个实例可接手；
 *  C. 登录限流**跨进程**累计：`MODU_RATELIMIT_STORE=file:<tmp>` 下，进程 A 失败 3 次 +
 *     进程 B 失败 2 次 → 进程 B `check` 必须 locked（累计 5 次生效）；进程 B 成功登录清零后
 *     进程 C 未锁。文件是合法 JSON（原子替换）；内存仍是缺省语义；
 *  D. 两个**真实 serve 进程**共享同一把锁文件（各自独立 PGlite，故不冲突）：
 *     第一个 `/health.observability.schedulerLeader === true`、第二个 `false` 且日志明说
 *     「其它实例持有调度单活锁」，第一个正常退出释放锁后第三个重新成为 leader；
 *  E. **数据目录独占锁**（`dataLock.ts`）：同一数据目录的第二个 serve 必须**拒绝启动**并给出
 *     持锁 pid / 锁路径 / 出路；`kill -9` 后（pid 探活为假）能接管；跨主机持有拒绝；
 *     `MODU_DATA_LOCK=off` 可关；DSN 模式跳过（真 PG 不碰本地目录）。
 *
 * 零外网、零外部依赖（只起本机 loopback 端口）。
 *
 * 为什么「两个 CommandService 指向同一项目目录」不能真跑：项目库是进程内 PGlite，
 * 同一个 dataDir 双开会抢锁（PGlite 不支持同目录多实例）。所以用两种方式证明单活：
 *   - 装配层纯函数断言（同一 lockPath 构造两个调度装配，第二个必须不 start）；
 *   - 两个真实 serve 用**不同项目目录（各自 dataDir）+ 同一把锁文件**（共享卷形态）。
 *
 * E 段反过来：它刻意让第二个 serve 指向**同一个**项目目录，验的就是「拒绝启动」这条。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

import {
  acquireFileLock,
  resolveLockTtlMs,
  resolveSchedulerLockPath,
  startSchedulerWithLock,
  DEFAULT_LOCK_TTL_MS,
} from "../modu-server/src/runLock.ts";
import {
  acquireDataLock,
  dataLockPathFor,
  findLiveLockHolder,
  isPidAlive,
  resolveDataLockPath,
} from "../modu-server/src/dataLock.ts";
import {
  __debugEntries,
  __debugSize,
  __resetForTest,
  check as guardCheck,
  initRateLimitStoreFromEnv,
  recordFailure,
} from "../modu-server/src/loginGuard.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-instance-lock-"));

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 260)}`}`);
  }
}
function section(title) {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- A. runLock 单元语义

section("A. runLock 文件锁（原子创建 / 互斥 / 心跳 / 接管 / 不误删）");
{
  let nowMs = 1_760_000_000_000;
  const clock = () => nowMs;
  const lockPath = path.join(tmp, "a", "scheduler.lock");

  const first = await acquireFileLock(lockPath, { ttlMs: 1_000, now: clock });
  check("acquire 创建锁并返回句柄", first !== null);
  check("锁文件真的落盘", existsSync(lockPath));
  const record = JSON.parse(readFileSync(lockPath, "utf8"));
  check(
    "锁文件形状 {token,pid,startedAt,heartbeatAt}（pid = 本进程）",
    typeof record.token === "string"
      && record.token === first.token
      && record.pid === process.pid
      && record.startedAt === nowMs
      && record.heartbeatAt === nowMs,
    record,
  );

  const second = await acquireFileLock(lockPath, { ttlMs: 1_000, now: clock });
  check("同一路径第二次 acquire → null（别人持有）", second === null);

  nowMs += 500;
  const refreshed = await first.refresh();
  const afterRefresh = JSON.parse(readFileSync(lockPath, "utf8"));
  check("心跳续租：refresh() 成功并推进 heartbeatAt", refreshed === true && afterRefresh.heartbeatAt === nowMs, afterRefresh);

  // 租约过期 → 接管；旧持有者必须发现失锁，且**不得删掉新持有者的锁**
  nowMs += 1_001; // 距上次心跳 1001ms > ttl 1000ms
  const takeover = await acquireFileLock(lockPath, { ttlMs: 1_000, now: clock });
  check("陈旧锁（心跳超 ttl）被接管", takeover !== null);
  check("接管后 token 变化（旧的已不是持有者）", takeover !== null && takeover.token !== first.token);

  const oldRefresh = await first.refresh();
  check("旧持有者 refresh() → false（失锁）", oldRefresh === false);
  check("旧持有者 lost() → true", first.lost() === true);
  const oldRelease = await first.release();
  const stillThere = JSON.parse(readFileSync(lockPath, "utf8"));
  check(
    "release 不误删别人的锁（token 不匹配 → false 且文件仍在、token 是新持有者的）",
    oldRelease === false && stillThere.token === takeover.token,
    stillThere,
  );

  const takeoverRelease = await takeover.release();
  check("新持有者 release() → true 且锁文件删除", takeoverRelease === true && !existsSync(lockPath));
  const third = await acquireFileLock(lockPath, { ttlMs: 1_000, now: clock });
  check("释放后第三个 acquire 成功（无残留）", third !== null);
  await third.release();
}
{
  // 锁目录不存在时自动创建（项目首次启动 `.modu/` 可能还没有）
  const nested = path.join(tmp, "deep", "a", "b", "c", "run.lock");
  const handle = await acquireFileLock(nested, { ttlMs: 10_000 });
  check("锁目录不存在时自动 mkdir（多级）", handle !== null && existsSync(nested));
  await handle.release();
}
{
  const handle = await acquireFileLock(path.join(tmp, "ttl", "run.lock"), { ttlMs: 10_000 });
  check("默认租约 30s（MODU_LOCK_TTL_MS 未设置）", resolveLockTtlMs({}) === DEFAULT_LOCK_TTL_MS && DEFAULT_LOCK_TTL_MS === 30_000);
  check("MODU_LOCK_TTL_MS 可覆盖租约", resolveLockTtlMs({ MODU_LOCK_TTL_MS: "1500" }) === 1_500);
  check("MODU_LOCK_TTL_MS 非法值回落缺省（绝不把笔误当 0）",
    resolveLockTtlMs({ MODU_LOCK_TTL_MS: "abc" }) === DEFAULT_LOCK_TTL_MS
    && resolveLockTtlMs({ MODU_LOCK_TTL_MS: "0" }) === DEFAULT_LOCK_TTL_MS);
  await handle.release();
}

// ---------------------------------------------------------------- B. 调度单活装配层

section("B. startSchedulerWithLock（只有 leader 才 start；失锁立刻停）");
function fakeScheduler(ids = ["s1"]) {
  const stats = { startCalls: 0, stopCalls: 0 };
  return {
    ids,
    stats,
    start() {
      stats.startCalls += 1;
    },
    stop() {
      stats.stopCalls += 1;
    },
  };
}
{
  const projectDir = path.join(tmp, "proj-default");
  check("锁路径缺省 = <项目>/.modu/scheduler.lock",
    resolveSchedulerLockPath(projectDir, undefined) === path.join(projectDir, ".modu", "scheduler.lock"));
  check("MODU_SCHEDULER_LOCK=off → 不加锁（null）", resolveSchedulerLockPath(projectDir, "off") === null);
  check("MODU_SCHEDULER_LOCK=<路径> → 当作路径",
    resolveSchedulerLockPath(projectDir, path.join(tmp, "custom.lock")) === path.join(tmp, "custom.lock"));
  check("无项目目录（纯命令服务）→ 不加锁", resolveSchedulerLockPath(undefined, undefined) === null);
}
{
  const lockPath = path.join(tmp, "b", "scheduler.lock");
  const logsA = [];
  const schedA = fakeScheduler(["cron.noop"]);
  const leaderA = await startSchedulerWithLock(schedA, {
    lockPath,
    ttlMs: 1_000,
    heartbeatIntervalMs: 0,
    log: (message) => logsA.push(message),
  });
  check("实例 A 拿到锁 → leader=true 且启动调度",
    leaderA.leader === true && schedA.stats.startCalls === 1 && leaderA.lockPath === lockPath);

  const logsB = [];
  const schedB = fakeScheduler(["cron.noop"]);
  const leaderB = await startSchedulerWithLock(schedB, {
    lockPath,
    ttlMs: 1_000,
    heartbeatIntervalMs: 0,
    log: (message) => logsB.push(message),
  });
  check("实例 B 拿不到锁 → leader=false 且**不启动**调度",
    leaderB.leader === false && schedB.stats.startCalls === 0);
  check("实例 B 日志明说「其它实例持有调度单活锁」",
    logsB.some((line) => line.includes("其它实例持有调度单活锁")), logsB);
  check("实例 B 仍能读调度清单（ids 只读信息保留）", schedB.ids.length === 1);

  check("A 心跳续租正常", (await leaderA.refresh()) === true);

  // 模拟 A 被接管（例如长时间卡死超过 ttl）：B 的接管者拿到锁后，A 必须失锁并停调度
  const intruder = await acquireFileLock(lockPath, { ttlMs: 1_000, now: () => Date.now() + 3_600_000 });
  check("模拟接管者抢到陈旧锁", intruder !== null);
  check("A 心跳失败 → leader 变 false", (await leaderA.refresh()) === false && leaderA.leader === false);
  check("A 失锁后立刻停调度（stop 一次）", schedA.stats.stopCalls === 1);
  check("A 失锁日志醒目", logsA.some((line) => line.includes("调度单活锁已丢失")), logsA);
  await intruder.release();
  await leaderA.release();
  await leaderB.release();
}
{
  // 干净释放后下一个实例可接手
  const lockPath = path.join(tmp, "b2", "scheduler.lock");
  const first = fakeScheduler();
  const leader1 = await startSchedulerWithLock(first, { lockPath, heartbeatIntervalMs: 0 });
  await leader1.release();
  check("release() 释放锁文件", !existsSync(lockPath));
  const second = fakeScheduler();
  const leader2 = await startSchedulerWithLock(second, { lockPath, heartbeatIntervalMs: 0 });
  check("干净释放后下一个实例成为 leader", leader2.leader === true && second.stats.startCalls === 1);
  await leader2.release();
}
{
  // MODU_SCHEDULER_LOCK=off：显式单实例声明，行为与多实例运行件之前一致
  const sched = fakeScheduler();
  const logs = [];
  const handle = await startSchedulerWithLock(sched, { lockPath: null, log: (message) => logs.push(message) });
  check("off 模式：leader 恒 true 且调度照常启动", handle.leader === true && sched.stats.startCalls === 1);
  check("off 模式：refresh 恒 true、lockPath 为 null", (await handle.refresh()) === true && handle.lockPath === null);
  check("off 模式：日志说明语义（仅限确认只有一个实例）",
    logs.some((line) => line.includes("MODU_SCHEDULER_LOCK=off")), logs);
  await handle.release();
  check("off 模式：release 幂等且不抛", (await handle.release()) === undefined);
}

// ---------------------------------------------------------------- C. 跨进程登录限流（文件存储）

section("C. 登录限流 file 后端（MODU_RATELIMIT_STORE=file:<path>）跨进程累计");

/** 子进程脚本：按命令做失败/成功，然后 check 并输出 JSON（每个子进程都是独立「实例」） */
const childScript = path.join(tmp, "rate-child.mjs");
const guardUrl = pathToFileURL(path.join(root, "modu-server", "src", "loginGuard.ts")).href;
writeFileSync(
  childScript,
  `import { initRateLimitStoreFromEnv, check, recordFailure, recordSuccess, __debugSize } from ${JSON.stringify(guardUrl)};
const cmd = JSON.parse(process.argv[2]);
initRateLimitStoreFromEnv(process.env);
for (let i = 0; i < (cmd.failures ?? 0); i += 1) recordFailure(cmd.username, cmd.ip);
if (cmd.success === true) recordSuccess(cmd.username, cmd.ip);
check(cmd.username, cmd.ip);
console.log(JSON.stringify({ locked: check(cmd.username, cmd.ip), size: __debugSize() }));
`,
);

function runChild(storeFile, command) {
  const result = spawnSync(process.execPath, ["--no-warnings", childScript, JSON.stringify(command)], {
    cwd: root,
    env: { ...process.env, MODU_RATELIMIT_STORE: `file:${storeFile}` },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`子进程失败：${result.stderr || result.stdout}`);
  return JSON.parse(String(result.stdout).trim().split("\n").at(-1));
}

const rateFile = path.join(tmp, "ratelimit", "login-guard.json");
const user = "instlock-user";
const ip = "10.9.0.1";
{
  const a = runChild(rateFile, { username: user, ip, failures: 3 });
  check("进程 A 失败 3 次：未锁、文件里 1 个条目", a.locked.locked === false && a.size === 1, a);
  const fileAfterA = JSON.parse(readFileSync(rateFile, "utf8"));
  const fileKey = `${user}\u0000${ip}`;
  check(
    "文件形状 {version:1,entries:{键:{failures,lockedUntil,lastFailureAt}}}（跨进程可读）",
    fileAfterA.version === 1
      && fileAfterA.entries?.[fileKey]?.failures === 3
      && fileAfterA.entries[fileKey].lastFailureAt > 0,
    fileAfterA,
  );

  const b = runChild(rateFile, { username: user, ip, failures: 2 });
  check("进程 B 再失败 2 次 → 累计 5 次生效，check 必须 locked", b.locked.locked === true, b);
  check("跨进程锁定的 retryAfterSeconds 是 60s 量级",
    b.locked.retryAfterSeconds >= 1 && b.locked.retryAfterSeconds <= 60, b.locked);

  const b2 = runChild(rateFile, { username: user, ip, failures: 0, success: true });
  check("进程 B 成功登录清零 → 未锁", b2.locked.locked === false && b2.size === 0, b2);

  const c = runChild(rateFile, { username: user, ip, failures: 0 });
  check("进程 C 读到清零后的状态 → 未锁（不是各自计数的内存副本）", c.locked.locked === false && c.size === 0, c);
}
{
  // 其它用户名在同一文件里互不影响（键 = username+IP）
  runChild(rateFile, { username: "other-user", ip, failures: 5 });
  const lone = runChild(rateFile, { username: user, ip, failures: 0 });
  check("同一文件里不同 username 互不影响", lone.locked.locked === false, lone);
}

// 内存仍是缺省语义；env 初始化返回文件信息；父进程也能经 env 用文件后端
{
  __resetForTest();
  const info = initRateLimitStoreFromEnv({ MODU_RATELIMIT_STORE: `file:${path.join(tmp, "parent-file.json")}` });
  check("initRateLimitStoreFromEnv 支持 file:<path>（返回 kind/path）",
    info.kind === "file" && info.path === path.join(tmp, "parent-file.json"), info);
  recordFailure("parent-user", "10.9.0.9");
  check("file 后端下 __debugSize 反映文件条目", __debugSize() === 1 && __debugEntries().length === 1);

  const memoryInfo = initRateLimitStoreFromEnv({});
  check("未配置 MODU_RATELIMIT_STORE → 内存后端（行为零变化）", memoryInfo.kind === "memory" && __debugSize() === 0);
  check("未知 MODU_RATELIMIT_STORE 回落内存（不静默失防）",
    initRateLimitStoreFromEnv({ MODU_RATELIMIT_STORE: "redis://nope" }).kind === "memory");

  __resetForTest();
  for (let i = 0; i < 5; i += 1) recordFailure("memory-user", ip);
  check("默认内存后端：5 连败仍锁 60s（既有语义不变）",
    guardCheck("memory-user", ip).locked === true && __debugSize() === 1);
  __resetForTest();
}

// ---------------------------------------------------------------- D. 两个真实 serve 共享同一把锁

section("D. 双 serve 共享锁文件（各自独立 PGlite）：/health.schedulerLeader 实测");

const SCHED_ID = "instlock.noop";
function writeProject(dir) {
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), JSON.stringify({ version: 1, id: path.basename(dir), title: "多实例门禁" }));
  writeFileSync(path.join(dir, ".modu", "commands.json"), "[]");
  writeFileSync(path.join(dir, ".modu", "rules.json"), "[]");
  writeFileSync(path.join(dir, ".modu", "integrations.json"), "[]");
  writeFileSync(path.join(dir, ".modu", "machines.json"), "[]");
  // 一条永不命中的 cron：只用于断言「非 leader 也能读到调度清单」，不会真跑
  writeFileSync(
    path.join(dir, ".modu", "schedules.json"),
    JSON.stringify([{ id: SCHED_ID, cron: "0 0 1 1 *", timeZone: "UTC", command: "noop.cmd", actor: "u-admin" }]),
  );
}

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

async function startServe(projectDir, port, lockPath) {
  const env = {
    ...process.env,
    VITE_PORT_SERVER: String(port),
    MODU_PROJECT_DIR: projectDir,
    MODU_AUTH_DISABLED: "1",
    MODU_SCHEDULER_LOCK: lockPath,
  };
  delete env.MODU_APPS_FILE;
  delete env.MODU_APPS;
  const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "main.ts")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  // 冷启动预算与 verify-server 同口径：PGlite 单个 create 实测可达 30s，一个应用要建两个
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return { child, logs, health: await response.json() };
    } catch {
      /* 还没起来 */
    }
    if (logs.join("").includes("启动失败")) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`serve 启动超时：\n${logs.join("")}`);
}

async function stopServe(instance) {
  if (instance.child.exitCode !== null) return;
  instance.child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => instance.child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 10_000)),
  ]);
  if (instance.child.exitCode === null) instance.child.kill("SIGKILL");
}

/** 起一个 serve 并等它**自己退出**（用于断言「拒绝启动」）。返回退出码与全部日志。 */
async function runToExit(projectDir, port, timeoutMs = 25_000) {
  const env = {
    ...process.env,
    VITE_PORT_SERVER: String(port),
    MODU_PROJECT_DIR: projectDir,
    MODU_AUTH_DISABLED: "1",
  };
  delete env.MODU_APPS_FILE;
  delete env.MODU_APPS;
  const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "main.ts")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  const code = await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => {
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve("timeout");
      }, timeoutMs);
    }),
  ]);
  return { code, logs: logs.join("") };
}

// ---------------------------------------------------------------- E. 数据目录独占锁

try {
  section("E. 数据目录独占锁（同目录第二个 serve 拒绝启动 / 崩溃后可接管）");
  const dlRoot = path.join(tmp, "datalock");
  const unitLock = dataLockPathFor(path.join(dlRoot, ".data"));
  check("锁路径由数据目录推导：<dataDir>.lock", unitLock === path.join(dlRoot, ".data.lock"), unitLock);
  check("MODU_DATA_LOCK=off → 不加锁", resolveDataLockPath(dlRoot, "off") === null);
  check(
    "MODU_DATA_LOCK=<路径> → 用给定路径",
    resolveDataLockPath(dlRoot, path.join(tmp, "custom.lock")) === path.join(tmp, "custom.lock"),
  );

  const held = await acquireDataLock(unitLock, { projectDir: "/p", appId: "demo" });
  check("首次 acquire 成功", held.ok === true, held);
  const unitRecord = JSON.parse(readFileSync(unitLock, "utf8"));
  check(
    "锁记录 {token,pid,hostname,startedAt}（pid = 本进程）",
    unitRecord.pid === process.pid
      && unitRecord.hostname === os.hostname()
      && typeof unitRecord.token === "string"
      && unitRecord.startedAt > 0,
    unitRecord,
  );

  const byLive = await acquireDataLock(unitLock);
  check(
    "持有者 pid 还活着 → 拒绝（held，并给出 holder）",
    byLive.ok === false && byLive.reason === "held" && byLive.holder?.pid === process.pid,
    byLive,
  );

  // 跨主机：pid 无意义，一律拒绝（猜错的代价是坏库）
  writeFileSync(unitLock, JSON.stringify({ token: "t-other", pid: 1, hostname: "another-host", startedAt: 1 }));
  const byHost = await acquireDataLock(unitLock);
  check("不同主机持有 → 拒绝（other-host，不做 pid 判断）", byHost.ok === false && byHost.reason === "other-host", byHost);

  // 同主机但 pid 已死：真实探针（999_999 不存在，上面已单独断言）
  writeFileSync(unitLock, JSON.stringify({ token: "t-dead", pid: 999_999, hostname: os.hostname(), startedAt: 1 }));
  const dead = await acquireDataLock(unitLock);
  check("同主机 pid 已死 → 接管成功（不误判别人的锁，也不被死锁卡住）", dead.ok === true, dead);
  check("接管后锁文件里的 token 是新持有者的", dead.ok && JSON.parse(readFileSync(unitLock, "utf8")).token === dead.handle.token);
  check("findLiveLockHolder（探针为假）→ null", (await findLiveLockHolder(unitLock, { probe: () => false })) === null);
  check(
    "findLiveLockHolder（探针为真）→ 记录",
    (await findLiveLockHolder(unitLock, { probe: () => true }))?.pid === process.pid,
  );
  check("isPidAlive(本进程) 为真", isPidAlive(process.pid) === true);
  check("isPidAlive(不存在的 pid) 为假", isPidAlive(999_999) === false);

  const released = dead.ok ? await dead.handle.release() : false;
  check("release 删掉锁文件", released === true && !existsSync(unitLock));
  check("重复 release → false（幂等，不误删）", dead.ok ? (await dead.handle.release()) === false : false);

  // DSN 模式跳过：真 PG 不碰本地数据目录，天然支持多实例
  const appsSource = readFileSync(path.join(root, "modu-server", "src", "apps.ts"), "utf8");
  check(
    "DSN 模式跳过数据目录锁（if (!dsn) 才 acquireDataLock）",
    /if \(!dsn\) \{[\s\S]{0,400}?acquireDataLock\(/.test(appsSource),
  );

  // ---- 真服务：同目录第二个必须拒绝启动
  const dlProject = path.join(tmp, "serve-datalock");
  writeProject(dlProject);
  const dlLock = path.join(dlProject, ".modu", ".data.lock");
  const dlSchedulerLock = path.join(tmp, "datalock-scheduler.lock");

  const firstPort = await freePort();
  const firstServe = await startServe(dlProject, firstPort, dlSchedulerLock);
  check(
    "serve 启动后占用数据目录锁（pid = 子进程）",
    existsSync(dlLock) && JSON.parse(readFileSync(dlLock, "utf8")).pid === firstServe.child.pid,
  );

  const secondPort = await freePort();
  const second = await runToExit(dlProject, secondPort);
  check("同目录第二个 serve 拒绝启动（exit=1）", second.code === 1, second.code);
  check("日志：「数据目录已被占用」", second.logs.includes("数据目录已被占用"), second.logs.slice(-600));
  check("日志：给出持锁 pid", second.logs.includes(`pid ${firstServe.child.pid}`), second.logs.slice(-600));
  check("日志：给出锁文件路径", second.logs.includes(dlLock), second.logs.slice(-600));
  check("日志：给出出路（MODU_DSN）", second.logs.includes("MODU_DSN"), second.logs.slice(-600));
  check("第一个实例不受影响（仍活着且已监听）", firstServe.child.exitCode === null);

  // 崩溃（SIGKILL）→ 锁残留 → 下一个实例靠 pid 探活接管
  firstServe.child.kill("SIGKILL");
  await new Promise((resolve) => firstServe.child.once("exit", resolve));
  check("SIGKILL 后锁文件残留（模拟崩溃）", existsSync(dlLock));

  const thirdPort = await freePort();
  const thirdServe = await startServe(dlProject, thirdPort, dlSchedulerLock);
  check("崩溃后能被接管（pid 探活为假 → 视为陈旧）", JSON.parse(readFileSync(dlLock, "utf8")).pid === thirdServe.child.pid);

  await stopServe(thirdServe);
  check("正常退出释放锁", !existsSync(dlLock));
  // 锁释放后同目录能再起（证明拒绝是锁造成的，不是目录被搞坏）
  const fourthServe = await startServe(dlProject, await freePort(), dlSchedulerLock);
  check("锁释放后同目录可以再起", fourthServe.health?.ok === true || fourthServe.child.exitCode === null);
  await stopServe(fourthServe);
} catch (error) {
  failed += 1;
  failures.push("E. 数据目录独占锁");
  console.log(`  ✗ E. 数据目录独占锁 -> ${error instanceof Error ? error.message : String(error)}`);
}

try {
  const projectA = path.join(tmp, "serve-a");
  const projectB = path.join(tmp, "serve-b");
  writeProject(projectA);
  writeProject(projectB);
  const sharedLock = path.join(tmp, "shared", "scheduler.lock");
  const portA = await freePort();
  const portB = await freePort();

  const serveA = await startServe(projectA, portA, sharedLock);
  check("实例 A（先起）：/health.observability.schedulerLeader === true", serveA.health.observability?.schedulerLeader === true,
    serveA.health.observability);
  check("实例 A：调度清单可读（ids 含 schedules.json 条目）",
    Array.isArray(serveA.health.observability?.schedules?.ids)
    && serveA.health.observability.schedules.ids.includes(SCHED_ID),
    serveA.health.observability?.schedules);
  const lockOnDisk = JSON.parse(readFileSync(sharedLock, "utf8"));
  check("锁文件由实例 A 持有（pid = A 子进程 pid）", lockOnDisk.pid === serveA.child.pid, lockOnDisk);
  check("实例 A 启动日志说明自己拿到了锁",
    serveA.logs.join("").includes("调度单活锁已获取"), serveA.logs.join("").slice(-400));

  const serveB = await startServe(projectB, portB, sharedLock);
  check("实例 B（后起）：/health.observability.schedulerLeader === false",
    serveB.health.observability?.schedulerLeader === false, serveB.health.observability);
  check("实例 B：仍能读到调度清单（ids 含条目——只读信息不受影响）",
    Array.isArray(serveB.health.observability?.schedules?.ids)
    && serveB.health.observability.schedules.ids.includes(SCHED_ID),
    serveB.health.observability?.schedules);
  check("实例 B 启动日志明说「其它实例持有调度单活锁，本实例不跑调度」",
    serveB.logs.join("").includes("其它实例持有调度单活锁"), serveB.logs.join("").slice(-400));
  check("锁文件仍属于 A（B 不抢）", JSON.parse(readFileSync(sharedLock, "utf8")).pid === serveA.child.pid);

  // A 正常退出：先停调度、再释放锁；释放后第三个实例可接手
  await stopServe(serveA);
  check("实例 A 退出后锁文件已释放", !existsSync(sharedLock));
  const serveC = await startServe(projectA, portA, sharedLock);
  check("实例 C（A 退出后）：重新成为 leader", serveC.health.observability?.schedulerLeader === true,
    serveC.health.observability);
  await stopServe(serveC);
  await stopServe(serveB);
} catch (error) {
  failed += 1;
  failures.push("D. 双 serve 共享锁集成");
  console.log(`  ✗ D. 双 serve 共享锁集成 -> ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} 项通过，${failed} 项失败`);
if (failed > 0) {
  console.error("失败项：", failures.join(", "));
  process.exit(1);
}
