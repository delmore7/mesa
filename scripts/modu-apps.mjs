#!/usr/bin/env node
/**
 * modu 多应用启动器（`modu apps`）—— 一份清单管多个应用的 hub / serve 进程。
 *
 *   node scripts/modu-apps.mjs start  [--config <apps.json>] [--only a,b] [--dry-run]
 *   node scripts/modu-apps.mjs stop   [--config <apps.json>] [--only a,b] [--all]
 *   node scripts/modu-apps.mjs status [--config <apps.json>] [--json]
 *   node scripts/modu-apps.mjs add    --app <id> --dir <项目目录> [--serve] [--config <apps.json>]
 *   node scripts/modu-apps.mjs check  [--config <apps.json>]
 *
 * 为什么需要它：serve 只认 `MODU_PROJECT_DIR` 单值（进程级单项目），要跑第二个应用就得
 * 再来一个进程。手工起 N 个进程要记 N 组端口/目录/环境变量，出错时表现为「打开的是
 * 另一个应用的页面」——AGENTS.md 端口纪律说的正是这类事故。本启动器把「应用 → 进程」
 * 的映射收成一份可 diff 的清单，并负责端口探测、健康等待与幂等停止。
 *
 * 三条纪律（与窄例外 4 同源）：
 *  ① 只绑 127.0.0.1；② 项目目录只来自清单文件，不接受命令行任意路径拼装；
 *  ③ 只跑白名单子命令（hub / serve），不执行清单里的自由文本命令。
 *
 * 清单（缺省 `<仓库>/.modu/apps.json`，也可 --config 指定）：
 * {
 *   "apps": [
 *     { "app": "trend", "dir": "/abs/trend", "hubPort": 3305,
 *       "serve": { "port": 5190 },
 *       "env": { "TRENDTRADER_API_KEY_FILE": ".secrets/trend_animal.key" } }
 *   ]
 * }
 * env 的两种写法等价：顶层 `env` 与 `serve.env`（合并，顶层优先）。此前只读顶层，
 * `serve.env` 被静默忽略——写了 env 却完全没生效是最难查的一类「配置不生效」。
 *
 * 进程状态落在 `<仓库>/.modu/apps.state.json`（含 pid + 端口 + 启动时刻），stop/status 靠它。
 * 这不是守护进程：启动器退出后子进程继续跑（用途就是「常驻服务」），stop 显式收尸。
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripAgentFsInjection } from "./lib/agent-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const command = argv[0] ?? "help";

function flag(name, fallback = undefined) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = argv[index + 1];
  return next && !next.startsWith("--") ? next : true;
}

const CONFIG_PATH = path.resolve(flag("config", path.join(root, ".modu", "apps.json")));
const STATE_PATH = path.join(path.dirname(CONFIG_PATH), "apps.state.json");

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

const DEFAULT_HUB_PORT = 3300;
const DEFAULT_SERVE_PORT = 5190;
/**
 * 就绪等待上限（每个进程）。
 *
 * 20s 在**冷启动**上不够：全新项目的 `.data` 要现建两个 PGlite 集群（system + app），
 * 机器上同时开着 IDE / 容器 / 微信时实测到 **34s**（本仓库 2026-11-04 量的），
 * 于是 `verify:apps` 在负载高的机器上会假红——而且只在「目录是新建的」时候红，
 * 排查时很容易误判成启动器坏了。60s 是「慢但能过」，不掩盖真正的起不来
 * （真挂住的进程不会因为等更久而回话）。
 */
const READY_TIMEOUT_MS = Number(process.env.MODU_APPS_READY_TIMEOUT_MS) > 0
  ? Number(process.env.MODU_APPS_READY_TIMEOUT_MS)
  : 60_000;

// ---------------------------------------------------------------- 清单

function readConfig() {
  if (!existsSync(CONFIG_PATH)) {
    return { apps: [], path: CONFIG_PATH, missing: true };
  }
  const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const apps = Array.isArray(raw) ? raw : (raw.apps ?? []);
  return { apps, path: CONFIG_PATH, missing: false };
}

function readState() {
  if (!existsSync(STATE_PATH)) return { procs: [] };
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return { procs: Array.isArray(raw.procs) ? raw.procs : [] };
  } catch {
    return { procs: [] };
  }
}

function writeState(state) {
  mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------- 端口

function probeFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

/** 从 start 起找连续 count 个空闲端口（hub 与 serve 成对分配，避免交错占用） */
async function findFreePorts(start, count) {
  let port = start;
  const found = [];
  for (let budget = 0; budget < 200 && found.length < count; budget += 1) {
    if (await probeFree(port)) found.push(port);
    port += 1;
  }
  return found.length === count ? found : undefined;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHealthy(url, timeoutMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return true;
    } catch {
      /* 尚未就绪 */
    }
    await sleep(250);
  }
  return false;
}

// ---------------------------------------------------------------- 环境

/**
 * 密钥注入：清单里只写**引用**（`*_FILE` 指向项目内的密钥文件），
 * 启动器读文件内容注入子进程 env。绝不把密钥写进清单、日志或状态文件。
 *
 * env 先过 `stripAgentFsInjection`：常驻服务不能继承「把 fs 转发给外部 broker」的注入，
 * 否则进程活得比 broker 久、之后每次读文件都失败（事故见 scripts/lib/agent-env.mjs 注释）。
 */
function buildEnv(app) {
  const env = stripAgentFsInjection({ ...process.env });
  /* `serve.env` 与顶层 `env` 合并（顶层优先）：两种写法都生效，历史清单不用改 */
  const spec = { ...(app.serve?.env ?? {}), ...(app.env ?? {}) };
  for (const [key, value] of Object.entries(spec)) {
    if (typeof value !== "string") continue;
    if (key.endsWith("_FILE")) {
      const target = path.isAbsolute(value) ? value : path.join(app.dir, value);
      if (!existsSync(target)) {
        return { error: `密钥文件不存在：${target}（应用 ${app.app}）` };
      }
      const envKey = key.slice(0, -"_FILE".length);
      env[envKey] = readFileSync(target, "utf8").trim();
      continue;
    }
    env[key] = value;
  }
  return { env };
}

// ---------------------------------------------------------------- 进程

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动一个 modu 进程。
 *
 * stdio 必须**全部指向文件或 ignore**，不能用管道：管道随父进程退出而断开，子进程此后
 * 一写就 EPIPE；而且只要子进程还握着写端，父进程的事件循环就不会自然退出（实测：父进程
 * 卡住不返回，`start` 永远不结束）。日志落 `<状态目录>/logs/<app>-<kind>.log`。
 */
function spawnModu(args, env, cwd, logFile) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const out = openSync(logFile, "a");
  /*
   * 交付态优先用二进制（req-20261101-distributed-app-binding S4）：
   *   MODU_BIN=/path/to/modu-<platform> → 直接跑它（子命令与开发态一致）
   * 缺省回落 node + cli.ts（开发态等价入口）。
   */
  const bin = process.env.MODU_BIN;
  const command = bin ? bin : process.execPath;
  const commandArgs = bin ? args : [path.join(root, "modu-server", "src", "cli.ts"), ...args];
  const child = spawn(command, commandArgs, {
    cwd,
    env,
    stdio: ["ignore", out, out],
    detached: true, // 启动器退出后进程继续跑（常驻服务）
  });
  child.unref();
  closeSync(out);
  return child;
}

/** 读日志尾部，用于启动失败时给人看现场 */
function tailLog(logFile, max = 1200) {
  try {
    return readFileSync(logFile, "utf8").slice(-max);
  } catch {
    return "";
  }
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGTERM");
    return true;
  } catch {
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 反查某端口上的监听进程（只用于 stop 兜底回收，不用于启动决策）。
 * 用 lsof：macOS/Linux 都有；拿不到就返回 undefined，绝不猜 pid。
 */
function portListener(port) {
  const result = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pc"], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout) return undefined;
  let pid;
  let command = "";
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c")) command = line.slice(1);
  }
  return Number.isInteger(pid) && pid > 0 ? { pid, command } : undefined;
}

// ---------------------------------------------------------------- 校验

function validateConfig(config) {
  const problems = [];
  const seenApps = new Set();
  const seenPorts = new Map();

  for (const app of config.apps) {
    const label = app.app ?? "(缺 app)";
    if (!app.app || typeof app.app !== "string") {
      problems.push("清单里有一条缺少 app 字段");
      continue;
    }
    if (seenApps.has(app.app)) {
      problems.push(`应用 id 重复：${app.app}`);
    }
    seenApps.add(app.app);

    if (!app.dir || typeof app.dir !== "string") {
      problems.push(`应用 ${label} 缺少 dir`);
    } else if (!path.isAbsolute(app.dir)) {
      problems.push(`应用 ${label} 的 dir 必须是绝对路径（现在是 ${app.dir}）`);
    } else if (!existsSync(path.join(app.dir, ".modu", "project.json"))) {
      problems.push(`应用 ${label} 的目录里没有 .modu/project.json：${app.dir}`);
    }

    const ports = [];
    if (app.hubPort !== undefined) ports.push(["hubPort", Number(app.hubPort)]);
    if (app.serve && app.serve.port !== undefined) ports.push(["serve.port", Number(app.serve.port)]);
    for (const [key, port] of ports) {
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        problems.push(`应用 ${label} 的 ${key} 非法：${port}`);
        continue;
      }
      if (seenPorts.has(port)) {
        problems.push(`端口 ${port} 被 ${seenPorts.get(port)} 与 ${label} 同时占用`);
      }
      seenPorts.set(port, label);
    }

    for (const key of Object.keys(app)) {
      if (!["app", "dir", "hubPort", "serve", "env", "note", "hub"].includes(key)) {
        problems.push(`应用 ${label} 出现未知字段 ${key}（只允许 app/dir/hubPort/hub/serve/env/note）`);
      }
    }
    if (app.serve !== undefined && typeof app.serve !== "object") {
      problems.push(`应用 ${label} 的 serve 必须是对象或省略`);
    } else if (app.serve) {
      for (const key of Object.keys(app.serve)) {
        if (!["port", "env"].includes(key)) problems.push(`应用 ${label} 的 serve 出现未知字段 ${key}（只允许 port/env）`);
      }
      if (app.serve.env !== undefined && (typeof app.serve.env !== "object" || Array.isArray(app.serve.env))) {
        problems.push(`应用 ${label} 的 serve.env 必须是对象`);
      }
    }
    if (app.env !== undefined && (typeof app.env !== "object" || Array.isArray(app.env))) {
      problems.push(`应用 ${label} 的 env 必须是对象`);
    }
    // 非字符串值会被 buildEnv 静默跳过——宁可拒绝清单，也不让「配了没生效」再出现
    for (const [where, spec] of [["env", app.env], ["serve.env", app.serve?.env]]) {
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
      for (const [key, value] of Object.entries(spec)) {
        if (typeof value !== "string") problems.push(`应用 ${label} 的 ${where}.${key} 必须是字符串（收到 ${typeof value}）`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- 命令

async function cmdCheck() {
  const config = readConfig();
  if (config.missing) {
    console.error(`${C.red("✗")} 清单不存在：${config.path}`);
    console.error(`  先创建一份，例如：${C.dim("node scripts/modu-apps.mjs add --app trend --dir /abs/trend --serve --hub-port 3305 --serve-port 5190")}`);
    process.exit(1);
  }
  const problems = validateConfig(config);
  if (problems.length === 0) {
    console.log(`${C.green("✓")} 清单校验通过：${config.apps.length} 个应用（${config.path}）`);
    for (const app of config.apps) {
      const hub = app.hub === false ? "无 hub" : `hub ${app.hubPort ?? DEFAULT_HUB_PORT}`;
      const api = app.serve ? `serve ${app.serve.port ?? DEFAULT_SERVE_PORT}` : "无 serve";
      console.log(`  · ${app.app.padEnd(14)} ${C.dim(app.dir)}  ${hub} · ${api}`);
    }
    return;
  }
  console.error(`${C.red("✗")} 清单有 ${problems.length} 处问题：`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

async function cmdAdd() {
  const appId = flag("app");
  const dir = flag("dir");
  if (!appId || !dir || appId === true || dir === true) {
    console.error("用法：modu apps add --app <id> --dir <绝对路径> [--hub-port 3305] [--serve-port 5190] [--no-serve] [--no-hub]");
    process.exit(1);
  }
  const config = readConfig();
  const apps = config.apps.filter((item) => item.app !== appId);
  const entry = { app: String(appId), dir: String(dir) };
  if (flag("no-hub") !== true) entry.hubPort = Number(flag("hub-port", DEFAULT_HUB_PORT));
  else entry.hub = false;
  if (flag("no-serve") !== true) {
    entry.serve = { port: Number(flag("serve-port", DEFAULT_SERVE_PORT)) };
  }
  apps.push(entry);

  mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify({ apps }, null, 2)}\n`, "utf8");

  const problems = validateConfig({ apps });
  console.log(`${problems.length === 0 ? C.green("✓") : C.yellow("!")} 已写入 ${config.path}`);
  for (const problem of problems) console.log(`  ${C.yellow("!")} ${problem}`);
  console.log(`  下一步：${C.dim("node scripts/modu-apps.mjs start")}`);
}

async function cmdStart() {
  const config = readConfig();
  if (config.missing) {
    console.error(`${C.red("✗")} 清单不存在：${config.path}`);
    process.exit(1);
  }
  const problems = validateConfig(config);
  if (problems.length > 0) {
    console.error(`${C.red("✗")} 清单有 ${problems.length} 处问题，拒绝启动：`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  const only = flag("only");
  const wanted = only && only !== true ? String(only).split(",").map((item) => item.trim()) : undefined;
  const dryRun = flag("dry-run") === true;
  const targets = config.apps.filter((item) => !wanted || wanted.includes(item.app));

  if (targets.length === 0) {
    console.error(`${C.red("✗")} --only ${wanted?.join(",")} 没有匹配到任何应用`);
    process.exit(1);
  }

  const state = readState();
  // 清掉已死的记录
  state.procs = state.procs.filter((proc) => alive(proc.pid));

  for (const app of targets) {
    const plan = [];
    const wantsHub = app.hub !== false;
    const wantsServe = Boolean(app.serve);

    if (wantsHub) plan.push({ kind: "hub", preferred: Number(app.hubPort ?? DEFAULT_HUB_PORT) });
    if (wantsServe) plan.push({ kind: "serve", preferred: Number(app.serve.port ?? DEFAULT_SERVE_PORT) });

    const already = state.procs.filter((proc) => proc.app === app.app);
    const hubRunning = already.find((proc) => proc.kind === "hub");
    const serveRunning = already.find((proc) => proc.kind === "serve");

    if ((wantsHub && hubRunning) || (wantsServe && serveRunning) || (!wantsHub && !wantsServe)) {
      const note = wantsHub && hubRunning ? `hub 已在 ${hubRunning.port}` : "";
      const note2 = wantsServe && serveRunning ? `serve 已在 ${serveRunning.port}` : "";
      console.log(`${C.dim("·")} ${app.app}：已运行 ${[note, note2].filter(Boolean).join("，") || "（无需启动）"}`);
      continue;
    }

    for (const item of plan) {
      const existing = state.procs.find((proc) => proc.app === app.app && proc.kind === item.kind);
      if (existing && alive(existing.pid)) continue;

      // 端口：清单给了就严格用清单；占用即失败（AGENTS 端口纪律：绝不静默顺延）
      let port = item.preferred;
      const free = await probeFree(port);
      if (!free) {
        if (app.hubPort || (app.serve && app.serve.port)) {
          console.error(`${C.red("✗")} ${app.app} 的 ${item.kind} 端口 ${port} 已被占用（清单显式指定，不顺延）`);
          console.error(`  ${C.dim(`lsof -nP -iTCP:${port} -sTCP:LISTEN`)}`);
          process.exitCode = 1;
          continue;
        }
        const fallback = await findFreePorts(port, 1);
        if (!fallback) {
          console.error(`${C.red("✗")} ${app.app} 的 ${item.kind} 找不到空闲端口（从 ${port} 起）`);
          process.exitCode = 1;
          continue;
        }
        port = fallback[0];
        console.log(`${C.yellow("!")} ${app.app} 的 ${item.kind} 自动避让到 ${port}（清单未指定端口）`);
      }

      const built = buildEnv(app);
      if (built.error) {
        console.error(`${C.red("✗")} ${built.error}`);
        process.exitCode = 1;
        continue;
      }

      const args =
        item.kind === "hub"
          ? ["hub", "--project", app.dir, "--port", String(port)]
          : ["serve"];
      const env = { ...built.env };
      if (item.kind === "serve") {
        env.MODU_PROJECT_DIR = app.dir;
        env.VITE_PORT_SERVER = String(port);
        /*
         * hub 页面（另一端口）跨源调 serve 是启动器装配的标准形态：浏览器会先发
         * CORS 预检，serve 没有白名单就一律 "Failed to fetch"（门禁都是起 serve
         * 时手工设这个 env——verify-apps/verify-agg/verify-trend-browser 同款）。
         * 启动器知道成对的 hubPort，代劳；清单/环境里显式配了 MODU_CORS_ORIGINS 就尊重。
         */
        if (!env.MODU_CORS_ORIGINS && app.hubPort) {
          env.MODU_CORS_ORIGINS = `http://127.0.0.1:${app.hubPort}`;
        }
      }

      if (dryRun) {
        console.log(`${C.dim("·")} [dry-run] ${app.app} ${item.kind} → 127.0.0.1:${port}`);
        continue;
      }

      const logFile = path.join(path.dirname(STATE_PATH), "logs", `${app.app}-${item.kind}.log`);
      let child;
      try {
        child = spawnModu(args, env, root, logFile);
      } catch (error) {
        console.error(`${C.red("✗")} ${app.app} 的 ${item.kind} 无法启动：${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        continue;
      }
      const healthUrl = item.kind === "hub" ? `http://127.0.0.1:${port}/healthz` : `http://127.0.0.1:${port}/health`;
      const ready = await waitHealthy(healthUrl);
      if (!ready) {
        console.error(`${C.red("✗")} ${app.app} 的 ${item.kind} 启动超时（端口 ${port}）`);
        const tail = tailLog(logFile);
        if (tail) console.error(C.dim(tail.slice(-800)));
        else console.error(C.dim(`（日志为空，见 ${logFile}）`));
        killGroup(child.pid);
        process.exitCode = 1;
        continue;
      }
      state.procs.push({
        app: app.app,
        kind: item.kind,
        port,
        pid: child.pid,
        dir: app.dir,
        log: logFile,
        startedAt: new Date().toISOString(),
      });
      writeState(state);
      const url = item.kind === "hub" ? `http://127.0.0.1:${port}/?project=${app.app}` : `http://127.0.0.1:${port}`;
      console.log(`${C.green("✓")} ${app.app.padEnd(14)} ${item.kind.padEnd(5)} ${C.bold(url)}`);
    }
  }
  if (!dryRun) console.log(`\n${C.dim(`状态：${STATE_PATH}｜停止：node scripts/modu-apps.mjs stop`)}`);
}

/**
 * 按清单端口兜底回收（state 丢失时的最后一手）。
 *
 * 为什么需要：state 文件是「谁在跑」的唯一记录，一旦被删/被覆盖（清库、切分支、测试
 * 删目录），进程就成孤儿——端口占着、`status` 看不见、`stop` 停不掉，下次 start 还会
 * 因为「显式端口被占用」而失败。这里按清单里的端口反查监听进程并终止。
 */
async function reclaimByPorts(config, wanted, out) {
  const ports = [];
  for (const app of config.apps) {
    if (wanted && !wanted.includes(app.app)) continue;
    if (app.hub !== false) ports.push(app.hubPort ?? DEFAULT_HUB_PORT);
    if (app.serve) ports.push(app.serve.port ?? DEFAULT_SERVE_PORT);
  }
  let reclaimed = 0;
  for (const port of ports) {
    const info = portListener(port);
    if (!info) continue;
    const ok = killGroup(info.pid);
    out.push(`${ok ? C.green("✓") : C.yellow("!")} 兜底回收端口 ${port}（pid ${info.pid}，${info.command.slice(0, 60)}）`);
    if (ok) reclaimed += 1;
  }
  return reclaimed;
}

async function cmdStop() {
  const config = readConfig();
  const state = readState();
  const only = flag("only");
  const wanted = only && only !== true ? String(only).split(",").map((item) => item.trim()) : undefined;
  const all = flag("all") === true;

  let stopped = 0;
  for (const proc of state.procs) {
    const match = all || !wanted || wanted.includes(proc.app);
    if (!match) continue;
    if (!alive(proc.pid)) continue;
    const ok = killGroup(proc.pid);
    console.log(`${ok ? C.green("✓") : C.yellow("!")} 停止 ${proc.app} ${proc.kind}（pid ${proc.pid}，端口 ${proc.port}）`);
    if (ok) stopped += 1;
  }
  state.procs = state.procs.filter((proc) => alive(proc.pid) && !(all || (wanted && wanted.includes(proc.app))));
  writeState(state);

  // 兜底：清单里的端口上还有监听进程（state 丢失/被覆盖的孤儿），一并回收
  const notes = [];
  const reclaimed = await reclaimByPorts(config, all ? undefined : wanted, notes);
  for (const note of notes) console.log(note);

  if (stopped === 0 && reclaimed === 0) console.log(C.dim("没有在运行的应用进程（或 --only 未匹配）"));
}

/** 探活一个进程：hub 用 /healthz，serve 用 /health（1.5s 超时，失败如实记原因） */
async function probeProc(proc) {
  const url = proc.kind === "hub" ? `http://127.0.0.1:${proc.port}/healthz` : `http://127.0.0.1:${proc.port}/health`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return { reachable: false, status: response.status };
    const body = await response.json();
    return {
      reachable: true,
      status: response.status,
      projectId: typeof body?.projectId === "string" ? body.projectId : undefined,
      version: typeof body?.version === "string" ? body.version : undefined,
      commands: Array.isArray(body?.commands) ? body.commands.length : undefined,
      appId: typeof body?.appId === "string" ? body.appId : undefined,
    };
  } catch (error) {
    return { reachable: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdStatus() {
  const config = readConfig();
  const state = readState();
  const live = state.procs.filter((proc) => alive(proc.pid));
  if (state.procs.length !== live.length) writeState({ procs: live });

  // 并发探活：一条命令看全实例（可达性 / 项目 id / 版本 / 命令数）
  const health = await Promise.all(live.map((proc) => probeProc(proc)));

  if (flag("json") === true) {
    console.log(JSON.stringify({
      apps: config.apps.map((app) => ({ app: app.app, dir: app.dir })),
      procs: live.map((proc, index) => ({ ...proc, health: health[index] })),
    }, null, 2));
    return;
  }

  if (live.length === 0) {
    console.log(C.dim("没有在运行的应用进程"));
    if (config.apps.length > 0) console.log(`${C.dim("清单里有")} ${config.apps.length} ${C.dim("个应用：")} ${config.apps.map((app) => app.app).join("、")}`);
    return;
  }
  console.log(
    `${C.bold("应用")}         ${C.bold("类型")}  ${C.bold("端口")}  ${C.bold("pid")}     ${C.bold("健康")}  ${C.bold("版本")}   ${C.bold("项目")}    ${C.bold("地址")}`,
  );
  for (const [index, proc] of live.entries()) {
    const url = proc.kind === "hub" ? `http://127.0.0.1:${proc.port}/?project=${proc.app}` : `http://127.0.0.1:${proc.port}`;
    const h = health[index];
    const state = h.reachable ? C.green("ok") : C.red("down");
    const version = h.version ?? "-";
    const project = h.projectId ?? "-";
    console.log(
      `${proc.app.padEnd(14)} ${proc.kind.padEnd(5)} ${String(proc.port).padEnd(6)} ${String(proc.pid).padEnd(7)} ${state.padEnd(6)} ${version.padEnd(8)} ${project.padEnd(9)} ${url}`,
    );
    if (!h.reachable) console.log(`${" ".repeat(15)}${C.dim(h.error ?? `HTTP ${h.status}`)}`);
  }
}

async function cmdInit() {
  if (existsSync(CONFIG_PATH) && flag("force") !== true) {
    console.error(`${C.red("✗")} 清单已存在：${CONFIG_PATH}（加 --force 覆盖）`);
    process.exit(1);
  }
  const sample = {
    apps: [
      {
        app: "trend",
        dir: "/Users/dexter/workspace/trend",
        hubPort: 3305,
        serve: { port: 5190 },
        env: { TRENDTRADER_API_KEY_FILE: ".secrets/trend_animal.key" },
        note: "趋势动物：hub 3305（页面）+ serve 5190（命令/调度）",
      },
    ],
  };
  mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(sample, null, 2)}\n`, "utf8");
  console.log(`${C.green("✓")} 已写入样例清单 ${CONFIG_PATH}`);
  console.log(`  ${C.dim("按需改 dir / 端口，然后 node scripts/modu-apps.mjs check")}`);
}

function cmdHelp() {
  console.log(`modu 多应用启动器

  node scripts/modu-apps.mjs init                      生成样例清单
  node scripts/modu-apps.mjs check                     校验清单（端口/目录/字段）
  node scripts/modu-apps.mjs add  --app trend --dir <绝对路径> [--hub-port 3305] [--serve-port 5190] [--no-serve]
  node scripts/modu-apps.mjs start [--only a,b] [--dry-run]
  node scripts/modu-apps.mjs stop  [--only a,b] [--all]
  node scripts/modu-apps.mjs status [--json]

清单缺省：${CONFIG_PATH}
状态文件：${STATE_PATH}
`);
}

// ---------------------------------------------------------------- 分发

const commands = {
  init: cmdInit,
  check: cmdCheck,
  add: cmdAdd,
  start: cmdStart,
  stop: cmdStop,
  status: cmdStatus,
  help: cmdHelp,
};

const run = commands[command];
if (!run) {
  console.error(`未知命令：${command}`);
  cmdHelp();
  process.exit(1);
}
await run();
