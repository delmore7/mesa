#!/usr/bin/env node
/**
 * modu 平台一键启动（**非容器**形态）—— `./start.sh` / `npm start` 的实现。
 *
 *   node scripts/modu-platform.mjs up [目标…] [--app <id>] [--open|--no-open] [--rebuild] [--no-build]
 *   node scripts/modu-platform.mjs down [目标…|--all]
 *   node scripts/modu-platform.mjs restart [目标…]
 *   node scripts/modu-platform.mjs status [--json]
 *   node scripts/modu-platform.mjs logs [目标…] [--follow]
 *   node scripts/modu-platform.mjs list
 *   node scripts/modu-platform.mjs doctor [--json]
 *
 * 目标有三种写法，按顺序判定：
 *   ① 示例 id：`shop` → `examples/shop`（端口沿用 examples/docker-compose.yml 的映射，同址可对照）
 *   ② 目录：`../my-shop` 或绝对路径（目录里必须有 .modu/project.json）
 *   ③ `--app <id>`：用仓库 `.modu/apps.json` 里那条（本机已有的端口/环境/密钥引用直接复用）
 *
 * 它**不是**第二个进程管理器：hub/serve 的启停、健康等待、端口校验、孤儿兜底回收全部交给
 * `scripts/modu-apps.mjs`（`verify:apps` 守着的唯一一份实现）。本脚本只做三件它不管的事：
 *
 *   1. **前置装配**：Node 版本、依赖是否安装、workbench 产物（缺则构建一次）、JWT 密钥落盘；
 *   2. **清单合成**：把「示例 id / 目录」翻译成 apps.json 形状的条目（`.modu/platform/apps.json`），
 *      并显式钉死端口——hub 靠 `MODU_APPS_FILE` 读同一份清单反查 serve 地址，
 *      端口留空就会注入不出后端（页面能开、命令全 502，这是最难查的一种「起来了」）;
 *   3. **给人看得懂**：一条命令起好后打印可点的地址、按需拉起浏览器、日志一条 `logs` 看。
 *
 * 纪律（与窄例外 4 同源，一条不少）：
 *   ① 只绑 127.0.0.1（不设 MODU_BIND_HOST，脚本里也不许出现 0.0.0.0）；
 *   ② 显式端口被占用**即失败并给可操作提示**，绝不静默顺延（AGENTS.md 2.2 / 窄例外 4）；
 *   ③ 项目目录只来自示例表/命令行显式路径/.modu/apps.json，不接受任何请求侧输入；
 *   ④ JWT 密钥只写 `.modu/platform/jwt.key`（0600）并经 `*_FILE` 引用注入，值不进清单/日志/终端。
 *
 * 数据落点与 docker 形态不同（值得知道）：容器把 `.modu/.data` 挂成卷；这里就是项目目录本身，
 * `docker` 与 `start.sh` 用的是**同一份**数据，二者不要同时对同一个项目跑（serve 有目录独占锁，
 * 第二个会拒绝启动——这是设计，不是故障）。
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

const COMMANDS = new Set(["up", "down", "restart", "status", "logs", "list", "doctor", "plan", "help"]);
const first = argv[0];
const command = first && COMMANDS.has(first) ? first : "up";
const rest = command === "up" && first && !COMMANDS.has(first) ? argv : argv.slice(1);

/** 带值开关：`--app shop` / `--app=shop` 两种写法都收（npm 传参两种都会出现） */
const VALUE_FLAGS = new Set(["app", "from", "hub-port", "serve-port", "config", "only"]);

function parseArgs(list) {
  const flags = {};
  const positional = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (!item.startsWith("-")) {
      positional.push(item);
      continue;
    }
    const inline = item.match(/^--([^=]+)=(.+)$/);
    if (inline) {
      flags[inline[1]] = inline[2];
      continue;
    }
    const name = item.replace(/^--/, "");
    const next = list[index + 1];
    if (VALUE_FLAGS.has(name) && next && !next.startsWith("--")) {
      flags[name] = next;
      index += 1;
    } else {
      flags[name] = true;
    }
  }
  return { flags, positional };
}

const { flags, positional } = parseArgs(rest);

// `./start.sh --help` 不能当成「up 一个叫 --help 的目标」——那会真的去构建、起进程

const MANIFEST_PATH = path.resolve(flags.config && flags.config !== true ? String(flags.config) : path.join(root, ".modu", "platform", "apps.json"));
const RUNTIME_DIR = path.dirname(MANIFEST_PATH);
const STATE_PATH = path.join(RUNTIME_DIR, "apps.state.json");
const LOG_DIR = path.join(RUNTIME_DIR, "logs");
const JWT_KEY_PATH = path.join(RUNTIME_DIR, "jwt.key");
const DEFAULT_APPS_FILE = path.resolve(flags.from && flags.from !== true ? String(flags.from) : path.join(root, ".modu", "apps.json"));

/**
 * 示例端口表：与 `examples/docker-compose.yml` 逐条对齐。
 *
 * 为什么刻意同址：容器与非容器是同一套业务的两种外壳，地址一致才能「照文档点开就行」；
 * 代价是两者不能同时跑（端口冲突），而这本来就是不该同时跑的事（同一份 PGlite 数据）。
 */
const EXAMPLE_PORTS = {
  shop: [3310, 5210],
  leave: [3311, 5211],
  notify: [3312, 5212],
  "water-quality": [3313, 5213],
  "water-quality-uat": [3314, 5214],
  "bi-readonly": [3315, 5215],
  "lab-compliance": [3316, 5216],
};

const DEFAULT_HUB_PORT = 3300;
const DEFAULT_SERVE_PORT = 5190;

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function fail(message, hint) {
  console.error(`${C.red("✗")} ${message}`);
  if (hint) console.error(`  ${C.dim(hint)}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 清单来源

/** 仓库 `.modu/apps.json`（`npm run apps` 的缺省清单）：只取条目字段，不改它 */
function launcherEntries() {
  const raw = readJson(DEFAULT_APPS_FILE, { apps: [] });
  return Array.isArray(raw) ? raw : (raw.apps ?? []);
}

function projectIdOf(dir) {
  const project = readJson(path.join(dir, ".modu", "project.json"), undefined);
  return typeof project?.id === "string" && project.id ? project.id : undefined;
}

function exampleDirs() {
  return Object.keys(EXAMPLE_PORTS).filter((id) => existsSync(path.join(root, "examples", id, ".modu", "project.json")));
}

/**
 * 把一个目标说明解析成启动条目。
 *
 * 优先级刻意是「本机清单 > 示例端口表 > 缺省端口」：`.modu/apps.json` 里已经因为某端口被
 * 占用而改过 5196 的项目，不该被示例表里的 5210 覆盖回去——那是「启动器否掉了使用者刚做的决定」。
 */
function resolveOne(spec) {
  const byAppFlag = flags.app && flags.app !== true ? String(flags.app) : undefined;
  const wantApp = byAppFlag ?? spec;

  const listed = launcherEntries().find((entry) => entry?.app === wantApp);
  if (listed && listed.dir) {
    return {
      app: listed.app,
      dir: path.resolve(listed.dir),
      hubPort: listed.hub === false ? undefined : Number(listed.hubPort ?? DEFAULT_HUB_PORT),
      servePort: listed.serve ? Number(listed.serve.port ?? DEFAULT_SERVE_PORT) : undefined,
      env: listed.env ?? {},
      note: listed.note,
      source: path.relative(root, DEFAULT_APPS_FILE) || DEFAULT_APPS_FILE,
      explicitPorts: true,
    };
  }

  const exampleDir = path.join(root, "examples", String(spec ?? ""));
  if (spec && existsSync(path.join(exampleDir, ".modu", "project.json"))) {
    const [hubPort, servePort] = EXAMPLE_PORTS[String(spec)] ?? [];
    return {
      app: String(spec),
      dir: exampleDir,
      hubPort,
      servePort,
      env: {},
      source: "examples（端口与 docker-compose 对齐）",
      explicitPorts: Boolean(hubPort),
    };
  }

  const dir = path.resolve(String(spec ?? ""));
  if (spec && existsSync(path.join(dir, ".modu", "project.json"))) {
    const id = projectIdOf(dir);
    if (!id) fail(`${dir} 的 .modu/project.json 缺少 id`, "补一个 id，或改用 `--app <id>` 从 .modu/apps.json 取条目");
    return { app: id, dir, hubPort: undefined, servePort: undefined, env: {}, source: "路径", explicitPorts: false };
  }

  fail(
    `不认识的目标：${spec}`,
    `可用示例：${exampleDirs().join("、")}；也可给项目目录，或 --app <id>（读 ${path.relative(root, DEFAULT_APPS_FILE)}）`,
  );
}

function planTargets() {
  const wanted = positional.length > 0 ? positional : [];
  const appFlag = flags.app && flags.app !== true ? String(flags.app) : undefined;

  if (flags.all === true) {
    const all = [...new Set([...exampleDirs(), ...launcherEntries().map((entry) => entry?.app).filter(Boolean)])];
    return all.map((item) => resolveOne(item));
  }
  if (appFlag) return [resolveOne(appFlag)];
  if (wanted.length > 0) return wanted.map((item) => resolveOne(item));
  // 缺省跑旗舰示例：新克隆下来的仓库 `npm start` 一条命令就能看到东西
  return [resolveOne("shop")];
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

async function firstFreeFrom(start) {
  for (let port = start; port < start + 200; port += 1) {
    if (await probeFree(port)) return port;
  }
  return undefined;
}

/** 已在跑的条目直接复用状态里的端口：否则「再 up 一次」会把自己占的端口判成冲突 */
function livePorts() {
  const state = readJson(STATE_PATH, { procs: [] });
  const map = new Map();
  for (const proc of state.procs ?? []) {
    if (!proc?.app || !proc?.port) continue;
    try {
      process.kill(proc.pid, 0);
    } catch {
      continue;
    }
    const current = map.get(proc.app) ?? {};
    current[proc.kind] = Number(proc.port);
    map.set(proc.app, current);
  }
  return map;
}

async function assignPorts(entry, running) {
  const hubRunning = running?.hub;
  const serveRunning = running?.serve;

  // 命令行覆盖先落到 preferred，再走探测——否则覆盖值绕过了占用检查，冲突要等 serve 起来才暴露
  let hubPort = hubRunning ?? (flags["hub-port"] && flags["hub-port"] !== true ? Number(flags["hub-port"]) : entry.hubPort);
  let servePort = serveRunning ?? (flags["serve-port"] && flags["serve-port"] !== true ? Number(flags["serve-port"]) : entry.servePort);

  if (hubPort === undefined) {
    hubPort = await firstFreeFrom(DEFAULT_HUB_PORT);
    if (!hubPort) fail(`从 ${DEFAULT_HUB_PORT} 起找不到空闲的 hub 端口`);
  } else if (!hubRunning && !(await probeFree(hubPort))) {
    fail(
      `${entry.app} 的 hub 端口 ${hubPort} 已被占用（显式端口不顺延）`,
      `先 ./start.sh down ${entry.app}，或 lsof -nP -iTCP:${hubPort} -sTCP:LISTEN 看是谁；也可 --hub-port 换一个`,
    );
  }

  if (servePort === undefined) {
    servePort = await firstFreeFrom(DEFAULT_SERVE_PORT);
    if (!servePort) fail(`从 ${DEFAULT_SERVE_PORT} 起找不到空闲的 serve 端口`);
  } else if (!serveRunning && !(await probeFree(servePort))) {
    fail(
      `${entry.app} 的 serve 端口 ${servePort} 已被占用（显式端口不顺延）`,
      `先 ./start.sh down ${entry.app}，或 lsof -nP -iTCP:${servePort} -sTCP:LISTEN 看是谁；也可 --serve-port 换一个`,
    );
  }

  return { hubPort, servePort };
}

// ---------------------------------------------------------------- 前置装配

function nodeMajor() {
  return Number(process.versions.node.split(".")[0]);
}

const SERVER_ENTRIES = [
  ["dist/bin", path.join(root, "modu-server", "dist", "bin")],
  ["dist", path.join(root, "modu-server", "dist", "modu.mjs")],
  ["源码", path.join(root, "modu-server", "src", "cli.ts")],
];

function serverEntry() {
  for (const [kind, target] of SERVER_ENTRIES) {
    if (kind === "dist/bin") {
      if (!existsSync(target)) continue;
      const found = readdirSync(target).find((name) => name.startsWith("modu-"));
      if (found) return { kind, file: path.join(target, found) };
      continue;
    }
    if (existsSync(target)) return { kind, file: target };
  }
  return undefined;
}

const WORKBENCH_INDEX = path.join(root, "modu-workbench", "dist", "index.html");

function ensureWorkbench({ rebuild, noBuild }) {
  if (existsSync(WORKBENCH_INDEX) && !rebuild) return { built: false };
  if (noBuild) {
    fail(
      "workbench 产物缺失（modu-workbench/dist/index.html）",
      "去掉 --no-build 让脚本构建一次，或先跑 npm run build:workbench",
    );
  }
  console.log(`${C.dim("·")} 构建 workbench 产物（首次或 --rebuild；约 5-20s）`);
  const result = spawnSync("npm", ["run", "build:workbench"], { cwd: root, stdio: "inherit", env: process.env });
  if (result.status !== 0) fail("workbench 构建失败", "单独跑 npm run build:workbench 看完整报错");
  if (!existsSync(WORKBENCH_INDEX)) fail("构建完成但 modu-workbench/dist/index.html 仍不存在", "检查 vite 配置的 outDir");
  return { built: true };
}

function ensurePrereqs(options) {
  if (nodeMajor() < 24) {
    fail(
      `Node ${process.versions.node} 太旧（需要 ≥ 24）`,
      "serve/hub 直接跑 TypeScript 源，Node 24 才默认支持类型剥离；nvm use 24 后重试",
    );
  }
  if (!existsSync(path.join(root, "node_modules"))) {
    fail("依赖未安装（缺 node_modules）", "先 npm install（离线环境按仓库 README 的 cache 约定装）");
  }
  return ensureWorkbench(options);
}

/**
 * JWT 密钥：一次生成、长期复用。
 *
 * 不给密钥时 serve 每次启动换随机值，重启即全体掉线（登录态还在、令牌全失效），
 * 而这类「重启后要重新登录」最容易被当成浏览器问题查半天。密钥只落文件（0600），
 * 清单里写 `MODU_JWT_SECRET_FILE` 引用——值与 docker 形态同一条纪律。
 */
function ensureJwtKey() {
  mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  if (!existsSync(JWT_KEY_PATH)) {
    writeFileSync(JWT_KEY_PATH, `${crypto.randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    chmodSync(JWT_KEY_PATH, 0o600);
    return { created: true };
  }
  chmodSync(JWT_KEY_PATH, 0o600);
  return { created: false };
}

// ---------------------------------------------------------------- 清单合成

function loadManifest() {
  const raw = readJson(MANIFEST_PATH, { apps: [] });
  const apps = Array.isArray(raw) ? raw : (raw.apps ?? []);
  // 目录没了的条目会让 apps.mjs 整份清单拒绝启动（validateConfig 是全局校验），先剪掉
  return apps.filter((entry) => entry?.dir && existsSync(path.join(entry.dir, ".modu", "project.json")));
}

function writeManifest(entries) {
  mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify({ apps: entries }, null, 2)}\n`, "utf8");
}

function buildEntry(entry, ports) {
  const env = { ...(entry.env ?? {}) };
  /*
   * hub 的后端地址写 `MODU_HUB_SERVER`，不写 `MODU_APPS_FILE`。
   *
   * 坑：apps.mjs 的 env 约定是「`*_FILE` 键 = 读该文件、把**内容**注入去掉后缀的键」——
   * 它给 `MODU_JWT_SECRET_FILE` 用得很对，但 `MODU_APPS_FILE` 恰好也是 `*_FILE` 形状，
   * 于是会被展开成 `MODU_APPS=<清单 JSON 全文>`，serve 拿去按 `<id>=<dir>` 解析，
   * 报「MODU_APPS 条目格式应为 <id>=<绝对路径>」直接起不来（2026-11-12 实测踩到）。
   * 而 `MODU_HUB_SERVER` 不是这个形状，原样透传，且是 hub 解析后端的第一顺位。
   */
  env.MODU_HUB_SERVER = `http://127.0.0.1:${ports.servePort}`;
  if (!env.MODU_JWT_SECRET && !env.MODU_JWT_SECRET_FILE) env.MODU_JWT_SECRET_FILE = JWT_KEY_PATH;
  const built = {
    app: entry.app,
    dir: entry.dir,
    hubPort: ports.hubPort,
    serve: { port: ports.servePort },
    env,
  };
  if (entry.note) built.note = entry.note;
  return built;
}

// ---------------------------------------------------------------- 委托 apps.mjs

function apps(args) {
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "modu-apps.mjs"), ...args], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
}

// ---------------------------------------------------------------- 浏览器

function openBrowser(url) {
  const platform = process.platform;
  const [cmd, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* 打不开浏览器不是致命失败：URL 已经打印出来了 */
  }
}

function shouldOpen() {
  if (flags.open === true) return true;
  if (flags["no-open"] === true || flags.json === true) return false;
  return Boolean(process.stdout.isTTY);
}

// ---------------------------------------------------------------- 命令：up

async function cmdUp() {
  const targets = planTargets();
  const dryRun = flags["dry-run"] === true || command === "plan";

  if (!dryRun) {
    if (flags["hub-port"] && targets.length > 1) fail("--hub-port/--serve-port 只能配单个目标（多个目标会撞端口）");
    ensurePrereqs({ rebuild: flags.rebuild === true, noBuild: flags["no-build"] === true });
    ensureJwtKey();
  }

  if (targets.length >= 3) {
    console.log(`${C.yellow("!")} 一次起 ${targets.length} 个应用：每个都是独立 serve 进程 + 一套 PGlite 集群（内存按份数增长）`);
  }

  const running = livePorts();
  const overrideHub = flags["hub-port"] && flags["hub-port"] !== true ? Number(flags["hub-port"]) : undefined;
  const overrideServe = flags["serve-port"] && flags["serve-port"] !== true ? Number(flags["serve-port"]) : undefined;
  const planned = [];
  for (const target of targets) {
    // dry-run 不做端口探测（计划阶段不该因为「端口暂时被占」而失败），只如实反映「将会用哪个」
    const ports = dryRun
      ? {
          hubPort: running.get(target.app)?.hub ?? overrideHub ?? target.hubPort ?? DEFAULT_HUB_PORT,
          servePort: running.get(target.app)?.serve ?? overrideServe ?? target.servePort ?? DEFAULT_SERVE_PORT,
        }
      : await assignPorts(target, running.get(target.app));
    planned.push({ ...target, ...ports, running: Boolean(running.get(target.app)) });
  }

  if (dryRun) {
    const payload = {
      manifest: MANIFEST_PATH,
      apps: planned.map((item) => ({
        app: item.app,
        dir: item.dir,
        hubPort: item.hubPort,
        servePort: item.servePort,
        hubUrl: `http://127.0.0.1:${item.hubPort}/?project=${encodeURIComponent(item.app)}`,
        serveUrl: `http://127.0.0.1:${item.servePort}`,
        source: item.source,
      })),
    };
    if (flags.json === true) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`${C.bold("计划")}（dry-run：不构建、不起进程）`);
      for (const item of payload.apps) {
        console.log(`  ${item.app.padEnd(20)} hub ${String(item.hubPort).padEnd(6)} serve ${String(item.servePort).padEnd(6)} ${C.dim(item.dir)}`);
      }
    }
    return;
  }

  const kept = loadManifest().filter((entry) => !planned.some((item) => item.app === entry.app));
  writeManifest([...kept, ...planned.map((item) => buildEntry(item, { hubPort: item.hubPort, servePort: item.servePort }))]);

  const ids = planned.map((item) => item.app);
  const code = apps(["start", "--config", MANIFEST_PATH, "--only", ids.join(",")]);
  if (code !== 0) {
    console.error(`${C.red("✗")} 启动未全部成功（日志：${path.relative(root, LOG_DIR)}）`);
    console.error(`  ${C.dim(`./start.sh logs ${ids[0]}   # 看现场`)}`);
    process.exitCode = code;
    return;
  }

  console.log("");
  for (const item of planned) {
    const url = `http://127.0.0.1:${item.hubPort}/?project=${encodeURIComponent(item.app)}`;
    console.log(`  ${C.green("●")} ${C.bold(item.app)}  ${url}`);
    console.log(`    ${C.dim(`serve http://127.0.0.1:${item.servePort}｜数据 ${path.join(item.dir, ".modu", ".data")}`)}`);
  }
  console.log(`\n  ${C.dim(`停止 ./start.sh down${ids.length > 1 ? " --all" : ` ${ids[0]}`}｜状态 ./start.sh status｜日志 ./start.sh logs`)}`);

  if (shouldOpen()) openBrowser(`http://127.0.0.1:${planned[0].hubPort}/?project=${encodeURIComponent(planned[0].app)}`);
}

// ---------------------------------------------------------------- 命令：down / restart

function cmdDown() {
  if (!existsSync(MANIFEST_PATH)) {
    console.log(C.dim("没有通过本脚本启动过的应用（清单不存在）"));
    console.log(C.dim(`  清单位置：${MANIFEST_PATH}`));
    return;
  }
  const args = ["stop", "--config", MANIFEST_PATH];
  if (positional.length > 0) args.push("--only", positional.join(","));
  const code = apps(args);
  process.exitCode = code;
}

async function cmdRestart() {
  cmdDown();
  await cmdUp();
}

// ---------------------------------------------------------------- 命令：status / logs / list / doctor

function cmdStatus() {
  if (!existsSync(MANIFEST_PATH)) {
    console.log(C.dim("没有通过本脚本启动过的应用（清单不存在）"));
    return;
  }
  const args = ["status", "--config", MANIFEST_PATH];
  if (flags.json === true) args.push("--json");
  process.exitCode = apps(args);
}

/** 日志尾随：跨平台自己轮询（不依赖 tail -f；Windows 没有） */
function followFiles(files) {
  const offsets = new Map(files.map((file) => [file, existsSync(file) ? statSync(file).size : 0]));
  const timer = setInterval(() => {
    for (const file of files) {
      if (!existsSync(file)) continue;
      const size = statSync(file).size;
      const from = offsets.get(file) ?? 0;
      if (size <= from) {
        if (size < from) offsets.set(file, 0);
        continue;
      }
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(size - from);
        readSync(fd, buffer, 0, buffer.length, from);
        process.stdout.write(buffer);
      } finally {
        closeSync(fd);
      }
      offsets.set(file, size);
    }
  }, 500);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function cmdLogs() {
  const targets = positional.length > 0 ? positional : loadManifest().map((entry) => entry.app);
  if (targets.length === 0) {
    console.log(C.dim("没有可看的日志（还没启动过任何应用）"));
    return;
  }
  const files = [];
  for (const app of targets) {
    for (const kind of ["hub", "serve"]) {
      const file = path.join(LOG_DIR, `${app}-${kind}.log`);
      if (existsSync(file)) files.push(file);
    }
  }
  if (files.length === 0) {
    console.log(C.dim(`没有日志文件（${LOG_DIR}）`));
    return;
  }
  const follow = flags.follow === true || flags.f === true;
  for (const file of files) {
    const tail = readFileSync(file, "utf8").split("\n").slice(-40).join("\n");
    console.log(`${C.dim(`── ${path.relative(root, file)} ──`)}`);
    console.log(tail.trimEnd());
  }
  if (follow) followFiles(files);
}

function cmdList() {
  console.log(`${C.bold("示例")}（端口与 examples/docker-compose.yml 对齐）`);
  for (const id of exampleDirs()) {
    const [hubPort, servePort] = EXAMPLE_PORTS[id] ?? [DEFAULT_HUB_PORT, DEFAULT_SERVE_PORT];
    const title = readJson(path.join(root, "examples", id, ".modu", "project.json"), {})?.title ?? "";
    const listed = launcherEntries().find((entry) => entry?.app === id);
    const mark = listed ? C.yellow("（清单已覆盖端口）") : "";
    console.log(`  ${id.padEnd(20)} hub ${String(hubPort).padEnd(6)} serve ${String(servePort).padEnd(6)} ${C.dim(title)}${mark}`);
  }
  const listed = launcherEntries();
  if (listed.length > 0) {
    console.log(`\n${C.bold("本机清单")} ${C.dim(path.relative(root, DEFAULT_APPS_FILE))}`);
    for (const entry of listed) {
      console.log(`  ${String(entry?.app).padEnd(20)} hub ${String(entry?.hubPort ?? "-").padEnd(6)} serve ${String(entry?.serve?.port ?? "-").padEnd(6)} ${C.dim(entry?.dir ?? "")}`);
    }
  }
  console.log(`\n${C.dim("起一个：./start.sh shop｜或 ./start.sh --app trend｜全部：./start.sh up --all")}`);
}

function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail, fatal = false) => checks.push({ name, ok, detail, fatal });

  const major = nodeMajor();
  add("node", major >= 24, `${process.versions.node}${major >= 24 ? "" : "（需要 ≥ 24）"}`, true);
  add("deps", existsSync(path.join(root, "node_modules")), existsSync(path.join(root, "node_modules")) ? "node_modules 已安装" : "缺 node_modules，先 npm install", true);
  add(
    "workbench",
    existsSync(WORKBENCH_INDEX),
    existsSync(WORKBENCH_INDEX) ? "modu-workbench/dist 已构建" : "未构建（up 会自动构建一次）",
  );
  const server = serverEntry();
  add("server", Boolean(server), server ? `${server.kind}：${path.relative(root, server.file)}` : "缺服务端入口");
  add("examples", exampleDirs().length > 0, `可启动示例 ${exampleDirs().length} 个`);
  add("launcher", existsSync(path.join(root, "scripts", "modu-apps.mjs")), "进程管理委托 scripts/modu-apps.mjs");

  let writable = true;
  try {
    mkdirSync(RUNTIME_DIR, { recursive: true });
    const probe = path.join(RUNTIME_DIR, ".doctor-probe");
    writeFileSync(probe, "ok");
    spawnSync("rm", ["-f", probe]);
  } catch {
    writable = false;
  }
  add("runtime", writable, writable ? `运行态目录可写：${path.relative(root, RUNTIME_DIR)}` : `不可写：${RUNTIME_DIR}`);
  add("jwt", existsSync(JWT_KEY_PATH), existsSync(JWT_KEY_PATH) ? "密钥已生成（0600）" : "尚未生成，首次 up 时创建");

  if (flags.json === true) {
    const ok = checks.every((item) => item.ok || !item.fatal);
    console.log(JSON.stringify({ ok, checks }, null, 2));
    process.exitCode = ok ? 0 : 1;
    return;
  }

  console.log(`${C.bold("自检")} ${C.dim(root)}`);
  for (const item of checks) {
    const mark = item.ok ? C.green("✓") : item.fatal ? C.red("✗") : C.yellow("!");
    console.log(`  ${mark} ${item.name.padEnd(10)} ${C.dim(item.detail)}`);
  }
  const fatal = checks.filter((item) => !item.ok && item.fatal);
  if (fatal.length > 0) {
    console.error(`\n${C.red("✗")} ${fatal.length} 项硬性前置不满足`);
    process.exitCode = 1;
  } else {
    console.log(`\n${C.green("✓")} 可以启动：./start.sh${existsSync(WORKBENCH_INDEX) ? "" : "（会先构建 workbench）"}`);
  }
}

function cmdHelp() {
  console.log(`modu 平台一键启动（非容器形态）

  ./start.sh                       # = up：默认示例 shop（workbench 缺产物时自动构建一次）
  ./start.sh shop                  # 起某个示例（端口与 docker-compose 对齐）
  ./start.sh --app trend           # 起 .modu/apps.json 里的条目（沿用它的端口/环境/密钥引用）
  ./start.sh up ../my-shop         # 起任意项目目录（端口自动找空闲）
  ./start.sh up --all              # 全部示例 + 清单条目（内存占用大，谨慎）

  ./start.sh down [目标…]          # 停（不带目标 = 全停）
  ./start.sh restart [目标…]
  ./start.sh status [--json]       # 端口/pid/健康/版本（委托 apps status）
  ./start.sh logs [目标…] [--follow]
  ./start.sh list                  # 示例与本机清单的端口一览
  ./start.sh doctor                # 前置自检（Node/依赖/产物/目录可写）

  开关：--hub-port N --serve-port N --open --no-open --rebuild --no-build --dry-run

清单：${MANIFEST_PATH}
日志：${LOG_DIR}
密钥：${JWT_KEY_PATH}（0600，不进版本库）
`);
}

// ---------------------------------------------------------------- 分发

if (flags.help === true || flags.h === true || first === "-h") {
  cmdHelp();
  process.exit(0);
}

switch (command) {
  case "up":
  case "plan":
    await cmdUp();
    break;
  case "down":
    cmdDown();
    break;
  case "restart":
    await cmdRestart();
    break;
  case "status":
    cmdStatus();
    break;
  case "logs":
    cmdLogs();
    break;
  case "list":
    cmdList();
    break;
  case "doctor":
    cmdDoctor();
    break;
  default:
    cmdHelp();
}
