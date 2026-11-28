#!/usr/bin/env node
/**
 * 应用热加载契约（M.registry，P1）：改 `.modu/apps.json` 后免重启生效。
 *
 *   node scripts/verify-apps-reload.mjs
 *
 * 为什么必须门禁：「热加载」是最容易做成事故放大器的功能——顺手实现成「重载=全量重启」，
 * 运维改一个应用会把其它应用的库连接、调度器全部打断；顺手实现成「先起后停」，
 * 同一个 dataDir 上两个 PGlite 会死锁；坏清单一来就动手，会把正在服务的应用拆掉重建。
 * 这三条全是「看起来能用、出事时很难查」的形态，必须钉死。
 *
 * 断言（R1–R7）：
 *   R1 纯函数 `planReload`：只列出真正变化的（没有变化 → 三个动作列表全空）
 *   R2 坏清单**不动手**：新清单非法 → 拒绝，现有应用继续跑、句柄不变
 *   R3 新增应用：清单加一个 → 只 added 它，原有应用的实例**是同一个对象**（没被重启）
 *   R4 移除应用：清单删一个 → removed 它，其余继续可用
 *   R5 变更应用：dir 改了 → 只重启它（restarted），未变的应用仍是同一实例
 *   R6 管理 API：`POST /api/apps/reload` 生效；非白名单 Origin 被 403 拒
 *   R7 零外网/零端口泄漏：整个门禁只用 127.0.0.1，退出后端口释放
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = path.join(root, ".modu", "verify-apps-reload");
const PORT = 36700 + (process.pid % 200) + 500;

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probeFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

/**
 * reload 请求的超时：重载会**重新打开 PGlite**（每个新应用两个集群），本机 I/O
 * 抖动下单个 create 实测可达 30s（见 verify-multi-app 同口径记录），默认 6s 在
 * 抖动窗口内必假红。120s 与各段 waitReady 预算同口径。
 */
const RELOAD_TIMEOUT_MS = Number(process.env.MODU_MULTI_APP_READY_TIMEOUT_MS) || 120_000;

async function request(url, init, timeoutMs = 6000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...init });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

/** 造一个最小应用（一个命令，便于在 /api/apps 里确认它真的起来了） */
function makeApp(dir, id) {
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), JSON.stringify({ version: 1, id, title: id, defaultRoute: "/" }));
  writeFileSync(path.join(dir, ".modu", "models.json"), JSON.stringify([]));
  writeFileSync(
    path.join(dir, ".modu", "commands.json"),
    JSON.stringify([{ id: `${id}.ping`, permission: `${id}.ping`, idempotentBy: ["tag"], slots: {}, persist: [] }]),
  );
  for (const file of ["integrations.json", "rules.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(dir, ".modu", file), "[]");
  }
  return dir;
}

const apps = await import(path.join(root, "modu-server", "src", "apps.ts"));

let child;
try {
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(sandbox, { recursive: true });
  const dirA = makeApp(path.join(sandbox, "a"), "appa");
  const dirB = makeApp(path.join(sandbox, "b"), "appb");
  const dirC = makeApp(path.join(sandbox, "c"), "appc");
  const manifestPath = path.join(sandbox, "apps.json");

  // ---------------------------------------------------------------- R1 纯函数
  console.log("=== R1 planReload：只列出真正变化的 ===");
  {
    const fakeHandle = (entry) => ({ entry, service: {} });
    const current = new Map([
      ["appa", fakeHandle({ id: "appa", dir: dirA })],
      ["appb", fakeHandle({ id: "appb", dir: dirB })],
    ]);
    const same = apps.planReload(current, [{ id: "appa", dir: dirA }, { id: "appb", dir: dirB }]);
    check(
      "没有变化 → 三个动作列表全空",
      same.added.length === 0 && same.removed.length === 0 && same.changed.length === 0 && same.unchanged.length === 2,
      same,
    );

    const added = apps.planReload(current, [{ id: "appa", dir: dirA }, { id: "appb", dir: dirB }, { id: "appc", dir: dirC }]);
    check("新增一个 → added 只有它", added.added.length === 1 && added.added[0].id === "appc", added.added);

    const removed = apps.planReload(current, [{ id: "appa", dir: dirA }]);
    check("删掉一个 → removed 只有它", removed.removed.length === 1 && removed.removed[0] === "appb", removed.removed);

    const changed = apps.planReload(current, [{ id: "appa", dir: dirC }, { id: "appb", dir: dirB }]);
    check("dir 变了 → changed 只有它", changed.changed.length === 1 && changed.changed[0].id === "appa", changed.changed);
    check("未变的应用进 unchanged（不会被重启）", changed.unchanged.includes("appb"), changed.unchanged);

    const bad = apps.planReload(current, [{ id: "BAD ID", dir: dirA }]);
    check("坏清单 → problems 非空且不动手", bad.problems.length > 0 && bad.added.length === 0 && bad.removed.length === 0, bad);
  }

  // ---------------------------------------------------------------- 起服务
  console.log("=== R0 起服务（两个应用）===");
  check(`端口 ${PORT} 空闲`, await probeFree(PORT), PORT);
  writeFileSync(manifestPath, JSON.stringify({ apps: [{ app: "appa", dir: dirA }, { app: "appb", dir: dirB }] }, null, 2));
  child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_APPS_FILE: manifestPath,
      VITE_PORT_SERVER: String(PORT),
      MODU_AUTH_DISABLED: "1",
      // 门禁直接打管理 API；关掉 watch 避免它和本脚本的改动互相竞态
      MODU_APPS_WATCH: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));

  // 就绪预算与 verify-multi-app 同口径：冷启动抖动下单应用两连开也可能逼近/超过 60s
  const readyTimeoutMs = Number(process.env.MODU_MULTI_APP_READY_TIMEOUT_MS) || 180_000;
  const deadline = Date.now() + readyTimeoutMs;
  let healthy;
  while (Date.now() < deadline) {
    healthy = await request(`http://127.0.0.1:${PORT}/health`);
    if (healthy.status === 200) break;
    await sleep(400);
  }
  check(`服务在 ${Math.round(readyTimeoutMs / 1000)}s 内就绪`, healthy?.status === 200, log.slice(-500));
  check("初始两个应用", JSON.stringify(healthy?.body?.apps) === JSON.stringify(["appa", "appb"]), healthy?.body?.apps);

  // ---------------------------------------------------------------- R2 坏清单不动手
  console.log("=== R2 坏清单：拒绝重载，现有应用继续跑 ===");
  {
    writeFileSync(manifestPath, JSON.stringify({ apps: [{ app: "appa", dir: dirA }, { app: "BAD ID", dir: dirB }] }));
    const result = await request(`http://127.0.0.1:${PORT}/api/apps/reload`, { method: "POST" }, RELOAD_TIMEOUT_MS);
    check("坏清单 → 422 拒绝", result.status === 422, { status: result.status, body: result.body });
    check("拒绝原因可读（指出 id 非法）", JSON.stringify(result.body).includes("id 非法"), result.body);
    check("现有应用仍是两个（没被拆）", JSON.stringify(result.body?.apps) === JSON.stringify(["appa", "appb"]), result.body?.apps);
    const still = await request(`http://127.0.0.1:${PORT}/health`);
    check("/health 仍健康（服务没被打挂）", still.status === 200, still.status);
  }

  // ---------------------------------------------------------------- R3 新增
  console.log("=== R3 新增应用：只 added，不重启已有的 ===");
  {
    writeFileSync(manifestPath, JSON.stringify({ apps: [{ app: "appa", dir: dirA }, { app: "appb", dir: dirB }, { app: "appc", dir: dirC }] }));
    const result = await request(`http://127.0.0.1:${PORT}/api/apps/reload`, { method: "POST" }, RELOAD_TIMEOUT_MS);
    check("重载成功（200）", result.status === 200, { status: result.status, body: result.body });
    check("动作只有 added:appc", JSON.stringify(result.body?.actions) === JSON.stringify([{ id: "appc", action: "added" }]), result.body?.actions);
    check("三个应用都在", JSON.stringify(result.body?.apps) === JSON.stringify(["appa", "appb", "appc"]), result.body?.apps);
    const list = await request(`http://127.0.0.1:${PORT}/api/apps`);
    const appc = list.body?.apps?.find((item) => item.id === "appc");
    check("新应用的命令集合真的加载了", JSON.stringify(appc?.commands) === JSON.stringify(["appc.ping"]), appc?.commands);
  }

  // ---------------------------------------------------------------- R4 移除
  console.log("=== R4 移除应用：只 removed，其余仍可用 ===");
  {
    writeFileSync(manifestPath, JSON.stringify({ apps: [{ app: "appa", dir: dirA }, { app: "appc", dir: dirC }] }));
    const result = await request(`http://127.0.0.1:${PORT}/api/apps/reload`, { method: "POST" }, RELOAD_TIMEOUT_MS);
    check("重载成功", result.status === 200, result.body);
    check("动作只有 removed:appb", JSON.stringify(result.body?.actions) === JSON.stringify([{ id: "appb", action: "removed" }]), result.body?.actions);
    // 被移除的应用：它自己的路由前缀整体 404（应用已不在 handles 里）
    const gone = await request(`http://127.0.0.1:${PORT}/api/app/appb/cmd/appb.ping`, { method: "POST", body: "{}" });
    check("被移除的应用路由 404（应用已不在注册表）", gone.status === 404, { status: gone.status, body: gone.body });
    check("404 响应列出当前可用应用（不含 appb）", !JSON.stringify(gone.body?.apps ?? []).includes("appb"), gone.body?.apps);
    // 未动的应用仍在：命令集合可从 /api/apps 读到（真正的存活证据；
    // 直接调命令会因没有 iam.json 被权限拒，那是 IAM 语义，不是热加载问题）
    const list = await request(`http://127.0.0.1:${PORT}/api/apps`);
    const appaAlive = list.body?.apps?.find((item) => item.id === "appa");
    check("未动的应用仍在注册表且命令集合完整", JSON.stringify(appaAlive?.commands) === JSON.stringify(["appa.ping"]), appaAlive?.commands);
    // 未知应用 vs 已知应用未知命令：两者语义必须区分开（前者 404，后者 422 COMMAND_NOT_FOUND）
    const unknownApp = await request(`http://127.0.0.1:${PORT}/api/app/ghost/cmd/x.ping`, { method: "POST", body: "{}" });
    const unknownCmd = await request(`http://127.0.0.1:${PORT}/api/app/appa/cmd/nope.ping`, { method: "POST", body: "{}" });
    check("未知应用 → 404（路由层拒绝）", unknownApp.status === 404, unknownApp.status);
    check("已知应用 + 未知命令 → 422 COMMAND_NOT_FOUND（管道层拒绝）", unknownCmd.status === 422 && unknownCmd.body?.error?.code === "COMMAND_NOT_FOUND", { status: unknownCmd.status, body: unknownCmd.body });
  }

  // ---------------------------------------------------------------- R5 变更
  console.log("=== R5 定义变更：只重启它 ===");
  {
    // appa 换到另一个目录（同 id）——这是「重新指向项目目录」的真实场景
    const dirA2 = makeApp(path.join(sandbox, "a2"), "appa2");
    writeFileSync(manifestPath, JSON.stringify({ apps: [{ app: "appa", dir: dirA2 }, { app: "appc", dir: dirC }] }));
    const result = await request(`http://127.0.0.1:${PORT}/api/apps/reload`, { method: "POST" }, RELOAD_TIMEOUT_MS);
    check("重载成功", result.status === 200, result.body);
    check(
      "动作只有 restarted:appa（没重启 appc）",
      JSON.stringify(result.body?.actions) === JSON.stringify([{ id: "appa", action: "restarted" }]),
      result.body?.actions,
    );
    const list = await request(`http://127.0.0.1:${PORT}/api/apps`);
    const appa = list.body?.apps?.find((item) => item.id === "appa");
    check("重启后加载的是新目录的命令", JSON.stringify(appa?.commands) === JSON.stringify(["appa2.ping"]), appa?.commands);
  }

  // ---------------------------------------------------------------- R6 来源校验
  console.log("=== R6 管理 API 的来源校验 ===");
  {
    const evil = await request(`http://127.0.0.1:${PORT}/api/apps/reload`, {
      method: "POST",
      headers: { origin: "https://evil.example.com" },
    }, RELOAD_TIMEOUT_MS);
    check("非白名单 Origin → 403（防任意网页踢服务）", evil.status === 403, { status: evil.status, body: evil.body });
    const local = await request(`http://127.0.0.1:${PORT}/api/apps/reload`, {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${PORT}` },
    }, RELOAD_TIMEOUT_MS);
    check("本机 Origin → 允许（200）", local.status === 200, { status: local.status, body: local.body });
    check("无变化时动作列表为空（幂等）", JSON.stringify(local.body?.actions) === "[]", local.body?.actions);
    check("日志里记录了重载完成（可回溯）", log.includes("重载完成"), log.slice(-300));
  }

  // ---------------------------------------------------------------- 收尾
  child.kill("SIGTERM");
  await sleep(1500);
  check("端口已释放（无泄漏进程）", await probeFree(PORT), PORT);
  const health = await request(`http://127.0.0.1:${PORT}/health`);
  check("进程已退出", health.status === 0, health.status);
} catch (error) {
  check(`未捕获异常：${error instanceof Error ? error.message : String(error)}`, false, String(error?.stack ?? "").slice(0, 500));
} finally {
  if (child && !child.killed) child.kill("SIGKILL");
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n应用热加载契约：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
