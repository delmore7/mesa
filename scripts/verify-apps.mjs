#!/usr/bin/env node
/**
 * 多应用启动器契约测试（scripts/modu-apps.mjs，零外网：只碰本机回环）。
 *
 *   node scripts/verify-apps.mjs
 *
 * 断言：
 *  1. check：字段/端口/目录校验能挡住坏清单（未知字段、重复端口、非绝对路径、缺 project.json）
 *  2. start：一次拉起两个应用的 hub+serve，不等父进程挂住（stdio 必须落文件，不能是管道）
 *  3. 隔离：两个 serve 各自的 project 与 command 集合互不串味；两个 hub 的 project.id 各是各的
 *  4. 幂等：重复 start 不产生新进程
 *  5. stop：停掉指定应用后端口释放，另一个应用不受影响
 *  6. 端口纪律：清单显式指定且被占用时**拒绝启动**，不静默顺延
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripAgentFsInjection } from "./lib/agent-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const launcher = path.join(root, "scripts", "modu-apps.mjs");
const sandbox = path.join(root, ".modu", "verify-apps");
const CONFIG = path.join(sandbox, "apps.json");
const STATE = path.join(sandbox, "apps.state.json");

const BASE_PORT = 36400 + (process.pid % 200) * 4;
const [A_HUB, A_SERVE, B_HUB, B_SERVE] = [BASE_PORT, BASE_PORT + 1, BASE_PORT + 2, BASE_PORT + 3];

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

// ---- 0. 环境纪律：常驻进程不得继承 fs shim 注入 ----
// 事故（2026-11-12）：hub 从 Agent shell 起来，继承 `NODE_OPTIONS=--require .../node-language-shim.cjs`，
// 文件读被转发给 sandbox broker。broker 随工具调用结束而断，进程比它活得久，
// 于是之后每次读文件都 `connect failed: Connection refused` —— 页面永远打不开。
// 启动器现在会剥掉这层注入，这里钉住剥离规则。
{
  console.log("环境纪律（常驻进程剥离 fs shim）");
  check(
    "剥离 --require=...node-language-shim.cjs（整条 NODE_OPTIONS 清空）",
    stripAgentFsInjection({ NODE_OPTIONS: '--require="/x/node-language-shim.cjs"' }).NODE_OPTIONS === undefined,
  );
  check(
    "剥离 node-brokered-fs-shim.cjs，其它 flag 留下",
    stripAgentFsInjection({ NODE_OPTIONS: '--require="/x/node-brokered-fs-shim.cjs" --enable-source-maps' })
      .NODE_OPTIONS === "--enable-source-maps",
  );
  const mixed = stripAgentFsInjection({ NODE_OPTIONS: '--require="/x/node-language-shim.cjs" --max-old-space-size=2048' });
  check("只剥 shim，用户自己的内存上限保留", mixed.NODE_OPTIONS === "--max-old-space-size=2048", mixed.NODE_OPTIONS);
  check(
    "非 shim 的 --require 原样保留",
    stripAgentFsInjection({ NODE_OPTIONS: '--require="/app/x.cjs"' }).NODE_OPTIONS === '--require="/app/x.cjs"',
  );
  const cleaned = stripAgentFsInjection({
    NODE_OPTIONS: "--enable-source-maps",
    CODEBUDDY_BROKERED_FS_HOOK_ENABLED: "1",
    CODEBUDDY_SANDBOX_BROKER_SESSION_ID: "abc",
    PATH: "/usr/bin",
  });
  check(
    "broker 相关变量一并清掉，其余环境不动",
    cleaned.CODEBUDDY_BROKERED_FS_HOOK_ENABLED === undefined &&
      cleaned.CODEBUDDY_SANDBOX_BROKER_SESSION_ID === undefined &&
      cleaned.PATH === "/usr/bin" &&
      cleaned.NODE_OPTIONS === "--enable-source-maps",
    cleaned,
  );
}

/**
 * 启动等待预算（毫秒）。
 *
 * 为什么这么大：一个应用**冷启动**要现建两个 PGlite 集群（system + app），本机 I/O
 * 抖动下单个 create 实测可达 **30s**（2026-11-04 时间戳：四个集群串行 117s 才 READY，
 * 见 verify-multi-app 的同口径记录）。两个应用串行等就绪，所以：
 *  - 先把启动器的单应用就绪超时放宽到 180s（仅测试进程内生效，不影响运行时缺省）；
 *  - 总预算 ≥ 2×单应用就绪超时 + 余量。
 */
process.env.MODU_APPS_READY_TIMEOUT_MS ||= "180000";
const START_BUDGET_MS = Number(process.env.MODU_APPS_START_BUDGET_MS) > 0
  ? Number(process.env.MODU_APPS_START_BUDGET_MS)
  : 400_000;

function run(args, timeout = START_BUDGET_MS) {
  const result = spawnSync(process.execPath, [launcher, ...args, "--config", CONFIG], {
    encoding: "utf8",
    timeout,
  });
  return { code: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function probeFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function getJson(url, timeout = 2000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- 造两个最小项目 ----
function makeProject(id, commands) {
  const dir = path.join(sandbox, id);
  mkdirSync(path.join(dir, ".modu", "specs"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), JSON.stringify({ version: 1, id, title: id, defaultRoute: "/" }));
  writeFileSync(path.join(dir, ".modu", "commands.json"), JSON.stringify(commands));
  writeFileSync(path.join(dir, ".modu", "integrations.json"), "[]");
  writeFileSync(path.join(dir, ".modu", "rules.json"), "[]");
  writeFileSync(path.join(dir, ".modu", "schedules.json"), "[]");
  writeFileSync(path.join(dir, ".modu", "menus.json"), "[]");
  // 模型声明：命令 persist 目标是 modu_app.ping（服务身份测试真的会执行一次写入）
  writeFileSync(
    path.join(dir, ".modu", "models.json"),
    JSON.stringify([{ version: 1, id: "ping", table: "ping", title: "Ping", columns: [{ name: "tag", type: "string" }] }]),
  );
  return dir;
}

function pingCommand(appId) {
  return [
    {
      id: `${appId}.ping`,
      permission: `${appId}.ping`,
      idempotentBy: ["id"],
      slots: { decide: [{ expr: '"auto"', into: "decision" }] },
      persist: [{ kind: "insert", resource: "modu_app.ping", values: { tag: "$input.id" } }],
    },
    // 应用间调用用的最小命令（专测服务身份与 trace；写库与 ping 同一张表）
    {
      id: `${appId}.echo`,
      permission: `${appId}.echo`,
      idempotentBy: ["id"],
      slots: { decide: [{ expr: '"auto"', into: "decision" }] },
      persist: [{ kind: "insert", resource: "modu_app.ping", values: { tag: "$input.id" } }],
    },
  ];
}

rmSync(sandbox, { recursive: true, force: true });
mkdirSync(sandbox, { recursive: true });

const dirA = makeProject("appa", pingCommand("appa"));
// 应用间通讯（S3）：appa 接受 appb 的服务令牌，只允许调用 appa.echo
writeFileSync(
  path.join(dirA, ".modu", "apps.json"),
  JSON.stringify({
    apps: [
      {
        id: "appb",
        baseUrl: "http://127.0.0.1:1",
        inbound: { tokenRef: "MODU_PEER_TOKEN_APPB", allowCommands: ["appa.echo"] },
      },
    ],
  }),
);
const dirB = makeProject("appb", pingCommand("appb"));

function writeConfig(apps) {
  writeFileSync(CONFIG, JSON.stringify({ apps }, null, 2));
}

const goodApps = [
  { app: "appa", dir: dirA, hubPort: A_HUB, serve: { port: A_SERVE } },
  { app: "appb", dir: dirB, hubPort: B_HUB, serve: { port: B_SERVE } },
];

let exitCode = 0;
try {
  console.log("=== 1. check：坏清单必须被挡住 ===");
  writeConfig([{ app: "appa", dir: dirA, hubPort: A_HUB, serve: { port: A_SERVE }, bogusField: 1 }]);
  let r = run(["check"]);
  check("未知字段被拒", r.code !== 0 && r.out.includes("未知字段"), r.out.slice(-200));

  writeConfig([
    { app: "a", dir: dirA, hubPort: A_HUB },
    { app: "b", dir: dirB, hubPort: A_HUB },
  ]);
  r = run(["check"]);
  check("端口冲突被拒", r.code !== 0 && r.out.includes("同时占用"), r.out.slice(-200));

  writeConfig([{ app: "a", dir: "relative/path", hubPort: A_HUB }]);
  r = run(["check"]);
  check("相对路径被拒", r.code !== 0 && r.out.includes("绝对路径"), r.out.slice(-200));

  writeConfig([{ app: "a", dir: path.join(sandbox, "not-a-project"), hubPort: A_HUB }]);
  r = run(["check"]);
  check("缺 .modu/project.json 被拒", r.code !== 0 && r.out.includes("project.json"), r.out.slice(-200));

  writeConfig(goodApps);
  r = run(["check"]);
  check("好清单通过", r.code === 0 && r.out.includes("校验通过"), r.out.slice(-200));

  // 跨源部署（前端与 serve 不同源）必需：白名单只对命中源回显 CORS 头
  const CORS_ORIGIN = "http://127.0.0.1:5199";
  process.env.MODU_CORS_ORIGINS = CORS_ORIGIN;
  process.env.MODU_PEER_TOKEN_APPB = "peer-token-appa-1";

  console.log("=== 2. start：两个应用同时起，父进程必须正常返回 ===");
  const startedAt = Date.now();
  r = run(["start"]);
  const elapsed = Date.now() - startedAt;
  check("start 正常退出（不被子进程管道挂住）", r.code === 0, r.out.slice(-400));
  check(`start 在 ${Math.round(START_BUDGET_MS / 1000)}s 预算内返回`, elapsed < START_BUDGET_MS, { elapsed });

  const healthA = await getJson(`http://127.0.0.1:${A_SERVE}/health`);
  const healthB = await getJson(`http://127.0.0.1:${B_SERVE}/health`);
  check("appa serve 就绪", healthA?.ok === true, healthA);
  check("appb serve 就绪", healthB?.ok === true, healthB);

  console.log("=== 3. 隔离：各自的 project 与命令集合 ===");
  check("appa 只认自己的命令", JSON.stringify(healthA?.commands) === JSON.stringify(["appa.echo", "appa.ping"]), healthA?.commands);
  check("appb 只认自己的命令", JSON.stringify(healthB?.commands) === JSON.stringify(["appb.echo", "appb.ping"]), healthB?.commands);
  check("appa 的 projectId 是 appa", healthA?.projectId === "appa", { got: healthA?.projectId });
  check("appb 的 projectId 是 appb", healthB?.projectId === "appb", { got: healthB?.projectId });
  check("serve /health 不再回绝对路径", healthA?.project === undefined, healthA?.project);
  // /health 自检字段（req-20261101-distributed-app-binding P0-1）：前端靠 appId/version 判断连的是哪个实例
  check("appa /health 带 appId", healthA?.appId === "appa", healthA?.appId);
  check("appb /health 带 appId", healthB?.appId === "appb", healthB?.appId);
  check("/health 带 version（非空字符串）", typeof healthA?.version === "string" && healthA.version.length > 0, healthA?.version);
  check("/health 带 logic 计数", typeof healthA?.logic?.rules === "number" && typeof healthA?.logic?.commands === "number", healthA?.logic);

  const preflight = await fetch(`http://127.0.0.1:${A_SERVE}/api/cmd/appa.ping`, {
    method: "OPTIONS",
    headers: { origin: CORS_ORIGIN, "access-control-request-method": "POST" },
  });
  check("预检 OPTIONS → 204 且回显 Origin", preflight.status === 204 && preflight.headers.get("access-control-allow-origin") === CORS_ORIGIN, {
    status: preflight.status,
    acao: preflight.headers.get("access-control-allow-origin"),
  });
  check("预检声明允许 authorization 头", String(preflight.headers.get("access-control-allow-headers") ?? "").includes("authorization"));
  const allowedRead = await fetch(`http://127.0.0.1:${A_SERVE}/health`, { headers: { origin: CORS_ORIGIN } });
  check("白名单源普通请求带 ACAO", allowedRead.headers.get("access-control-allow-origin") === CORS_ORIGIN);
  const deniedCors = await fetch(`http://127.0.0.1:${A_SERVE}/health`, { headers: { origin: "http://evil.example" } });
  check("非白名单源不回 CORS 头（不是通配 *）", deniedCors.headers.get("access-control-allow-origin") === null);

  /*
   * 配置端点的来源门（2026-12-11 intake #3）：跨源部署时 UI 用 `?server=<abs>` 直连 serve，
   * 过去这里只认回环 → 403，而 workbench 把失败吞成「回退本地库」，登录后就是空壳（无报错）。
   * 白名单源必须放行；非白名单源仍然拒（不是把门拆掉）。
   */
  const configAllowed = await fetch(`http://127.0.0.1:${A_SERVE}/__modu/config`, { headers: { origin: CORS_ORIGIN } });
  check(
    "白名单源可取只读配置（跨源部署的 workbench 靠它拿 pages/menus）",
    configAllowed.status === 200 && configAllowed.headers.get("access-control-allow-origin") === CORS_ORIGIN,
    { status: configAllowed.status, acao: configAllowed.headers.get("access-control-allow-origin") },
  );
  const configDenied = await fetch(`http://127.0.0.1:${A_SERVE}/__modu/config`, { headers: { origin: "http://evil.example" } });
  check("非白名单源仍取不到配置（403）", configDenied.status === 403, { status: configDenied.status });

  console.log("=== 3b. 服务身份（应用间命令）：allowCommands + trace ===");
  const peerCall = (command, token, trace = "trace-abc") => fetch(`http://127.0.0.1:${A_SERVE}/api/cmd/${command}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-modu-trace": trace },
    body: JSON.stringify({ input: { id: "peer-1" }, source: "api" }),
  });
  const peerOk = await peerCall("appa.echo", "peer-token-appa-1");
  check("服务令牌 + 允许的命令 → 200", peerOk.status === 200, peerOk.status);
  check("回显 x-modu-trace（两端可对账）", peerOk.headers.get("x-modu-trace") === "trace-abc", peerOk.headers.get("x-modu-trace"));
  const peerForbidden = await peerCall("appa.ping", "peer-token-appa-1");
  check("服务令牌调未授权命令 → 403", peerForbidden.status === 403, peerForbidden.status);
  const peerBad = await peerCall("appa.echo", "wrong-token");
  check("错误服务令牌不会放行（非 200）", peerBad.status !== 200, peerBad.status);

  const cfgFromServe = await getJson(`http://127.0.0.1:${A_SERVE}/__modu/config`);
  check("serve 提供只读配置（?server= 单参数模式）", cfgFromServe?.project?.id === "appa", cfgFromServe?.project?.id);
  const cfgDenied = await fetch(`http://127.0.0.1:${A_SERVE}/__modu/config`, { headers: { origin: "http://evil.example" } });
  check("serve 配置端点拒绝非本机 Origin", cfgDenied.status === 403, cfgDenied.status);

  const cfgA = await getJson(`http://127.0.0.1:${A_HUB}/__modu/config`);
  const cfgB = await getJson(`http://127.0.0.1:${B_HUB}/__modu/config`);
  check("appa hub 的 project.id = appa", cfgA?.project?.id === "appa", cfgA?.project?.id);
  check("appb hub 的 project.id = appb", cfgB?.project?.id === "appb", cfgB?.project?.id);

  console.log("=== 4. 幂等：重复 start 不新建进程 ===");
  const before = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(STATE, "utf8")));
  r = run(["start"]);
  const after = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(STATE, "utf8")));
  check("重复 start 仍成功", r.code === 0, r.out.slice(-200));
  check("重复 start 不新增进程", after.procs.length === before.procs.length, { before: before.procs.length, after: after.procs.length });
  check("提示「已运行」", r.out.includes("已运行"), r.out.slice(-200));

  console.log("=== 5. stop：只停指定应用，另一个不受影响 ===");
  r = run(["stop", "--only", "appa"]);
  check("stop appa 成功", r.code === 0, r.out.slice(-300));
  await sleep(1200);
  check("appa hub 端口已释放", await probeFree(A_HUB), { port: A_HUB });
  check("appa serve 端口已释放", await probeFree(A_SERVE), { port: A_SERVE });
  const healthB2 = await getJson(`http://127.0.0.1:${B_SERVE}/health`);
  check("appb serve 仍在运行", healthB2?.ok === true, healthB2);

  console.log("=== 6. 端口纪律：显式端口被占用时拒绝启动，不顺延 ===");
  writeConfig([{ app: "appa", dir: dirA, hubPort: B_HUB, serve: { port: A_SERVE } }]);
  r = run(["start"]);
  check("显式端口被占用 → 拒绝", r.code !== 0 && r.out.includes("已被占用"), r.out.slice(-300));
  check("拒绝时不提示顺延", !r.out.includes("自动避让"), r.out.slice(-300));

  const statusJson = await import("node:child_process").then(({ spawnSync: sp }) =>
    sp(process.execPath, [launcher, "status", "--json", "--config", CONFIG], { encoding: "utf8" }),
  );
  const parsed = JSON.parse(statusJson.stdout || "{}");
  check("status --json 是结构化输出", Array.isArray(parsed.procs), parsed);
  const serveProc = (parsed.procs ?? []).find((proc) => proc.kind === "serve");
  check("status 并发探活：serve 可达", serveProc?.health?.reachable === true, serveProc?.health);
  check(
    "探活带 projectId 与 version（运维面不再靠绝对路径认实例）",
    typeof serveProc?.health?.projectId === "string" && typeof serveProc?.health?.version === "string",
    serveProc?.health,
  );
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  console.log("=== 清理 ===");
  run(["stop", "--all"]);
  await sleep(800);
  const leftovers = [];
  for (const port of [A_HUB, A_SERVE, B_HUB, B_SERVE]) {
    if (!(await probeFree(port))) leftovers.push(port);
  }
  check("清理后所有测试端口释放", leftovers.length === 0, leftovers);

  // 兜底回收：故意删掉 state（模拟「状态文件丢失的孤儿进程」），再 stop 必须能收干净
  console.log("=== 7. 兜底回收：state 丢失后 stop --all 仍能收干净 ===");
  writeFileSync(CONFIG, JSON.stringify({ apps: goodApps }, null, 2));
  run(["start"]);
  await sleep(300);
  rmSync(STATE, { force: true });
  const orphanAlive = (await getJson(`http://127.0.0.1:${A_SERVE}/health`))?.ok === true;
  check("state 删除后进程仍在（构造孤儿）", orphanAlive, { probe: A_SERVE });
  const stopR = run(["stop", "--all"]);
  check("stop --all 在无 state 时仍返回成功", stopR.code === 0, stopR.out.slice(-300));
  await sleep(1200);
  check("兜底回收后 appa serve 端口释放", await probeFree(A_SERVE), { port: A_SERVE });
  check("兜底回收后 appb hub 端口释放", await probeFree(B_HUB), { port: B_HUB });

  rmSync(path.join(sandbox, "appa"), { recursive: true, force: true });
  rmSync(path.join(sandbox, "appb"), { recursive: true, force: true });
  rmSync(CONFIG, { force: true });
  rmSync(STATE, { force: true });
}

const total = passed + failed;
console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 多应用启动器契约：${total} 项全部通过`);
} else {
  console.log(`✗ 多应用启动器契约：${passed}/${total} 通过，失败：${failures.join("、")}`);
  exitCode = 1;
}
process.exit(exitCode);
