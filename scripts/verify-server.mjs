#!/usr/bin/env node
/**
 * 服务端产物冒烟（AGENTS.md §7 verify:server；docs/requirements/deployment.md 基线层闸门）。
 *
 *   npm run verify:server   # = build:server && node scripts/verify-server.mjs
 *
 * 断言（坑 3「发布物变异」的自动化形态）：
 *  1. 产物形态：dist/modu-server.mjs 存在、无 sourcemap、MBEL vendor wasm 与
 *     PGlite wasm/data 随产物分发（产物独立于 node_modules）
 *  2. 可启动：产物以「examples/water-quality 的临时副本」为 MODU_PROJECT_DIR 启动成功——
 *     启动本身即证明 PGlite 迁移、MBEL wasm 加载、逻辑 spec 校验都在产物内完成。
 *     每个实例一份副本是硬要求：PGlite 单写，两个进程共开同一 `.modu/.data` 会 `Aborted()`
 *     ——冒烟脚本自己绝不能示范「一次事故的正确成因」。
 *  3. 行为等价：同一组只读请求（/health、/api/logic/bundle、audit、outbox、未知命令 POST）
 *     在「源码态 node src/main.ts」与「产物态 node dist/modu-server.mjs」响应一致
 *     （易变字段——UUID/时间戳——先归一再比）
 *
 * 零网络：只打本机回环；不触发带真实外联的命令（measurement.create 会调
 * erp.example.com / flow.example.com 集成），未知命令在执行器层短路。
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, cp, mkdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const fs = { mkdtemp, cp, rm };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "modu-server", "dist");
const bundle = path.join(distDir, "modu.mjs");
const projectDir = path.join(root, "examples", "water-quality");
const MBEL_WASM_SIZE = 616_470; // packages/core/src/mbel/vendor/mbel-0.5.0.wasm（上游 v0.5.0 验证产物，2026-11-07 双端统一）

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

// ---- 1. 产物形态 ----
console.log("产物形态");
check("dist/modu.mjs 存在（serve/hub 子命令合一）", existsSync(bundle));
if (existsSync(bundle)) {
  const size = statSync(bundle).size;
  check(`bundle 体积合理（${(size / 1024 / 1024).toFixed(1)} MB ≥ 0.5 MB）`, size > 512 * 1024);
}
const distFiles = [];
(function walk(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else distFiles.push(path.relative(distDir, full).split(path.sep).join("/"));
  }
})(distDir);
// 基线层「不出 .map」针对**本构建**的产物；vendor 进 dist/node_modules 的第三方包自带 .map
// （minimatch/@casbin 等的上游构建产物），不属于本构建的 sourcemap 纪律范围。
check(
  "无 sourcemap（基线层不出 .map；vendored 依赖自带的 .map 不算）",
  distFiles.filter((file) => !file.startsWith("node_modules/")).every((file) => !file.endsWith(".map")),
);
check("MBEL vendor wasm 随产物分发", distFiles.includes("mbel-vendor/mbel-0.5.0.wasm") &&
  statSync(path.join(distDir, "mbel-vendor", "mbel-0.5.0.wasm")).size === MBEL_WASM_SIZE);
check("PGlite wasm 随产物同名复制", distFiles.includes("pglite.wasm"));

// ---- 起两个服务：源码态 / 产物态 ----
// 向内核要一个真实空闲端口（盲选随机数会撞被占端口——独立分发断言曾因此偶发超时）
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
const sourcePort = await freePort();
const distPort = await freePort();

/*
 * 每个实例一份项目副本（各自带 `.modu/.data`），不再共用 examples/water-quality。
 *
 * 原因是实测出来的：两个进程**同时**在一个空 `.data` 上初始化 PGlite 集群，会互相把目录
 * 写坏——两实例都起不来，之后单起也 `Aborted()`；而已经初始化过的库再并发打开没问题。
 * 本脚本每次都在干净目录上跑（`.data` 是 gitignore 的运行态），正好落在这个竞态窗口里，
 * 于是「独立分发」那一项长期假红，还顺手把示例项目的数据目录写废。
 *
 * 共用目录原本只为容忍 `schedulerLeader` 两侧不同；但 `normalize()` 已经把它归成
 * `<runtime-leader>`，等于没断言。「两个实例抢调度单活锁」由 `verify:instance-lock` 专门验证，
 * 不该在这里蹭。
 *
 * 副本排除 `.data` / `.snapshots`：让每个实例自己冷启动建库 + 跑迁移，
 * 这本身就是「产物能独立起一个干净的库」的最强证明。
 */
const runtimeRoot = await mkdtemp(path.join(tmpdir(), "modu-server-run-"));
async function runtimeCopy(label) {
  const target = path.join(runtimeRoot, label);
  await fs.cp(projectDir, target, {
    recursive: true,
    filter: (from) => !from.includes(`${path.sep}.data`) && !from.includes(`${path.sep}.snapshots`),
  });
  return target;
}
const sourceProject = await runtimeCopy("source");
const distProject = await runtimeCopy("dist");

/**
 * 把「项目副本的绝对路径」归一成 `<project-dir>`。
 *
 * `/health.datasources` 会原样输出 PGlite 的 dataDir（绝对路径），而两个实例各在自己的副本上，
 * 路径必然不同。这属于部署形态差异，不是代码行为差异——不归一就会把等价性断言判红。
 * 连副本名（source / dist / standalone）一起吃掉，否则归一后仍是两个不同的尾巴。
 */
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const runtimeRootPattern = new RegExp(`${escapeRe(runtimeRoot)}[/\\\\][^\\s"']*`, "g");

function startServer(entry, port, projDir, extraEnv = {}) {
  const child = spawn(process.execPath, ["--no-warnings", entry], {
    cwd: root,
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_PROJECT_DIR: projDir, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  return { child, logs };
}

async function waitReady(port, logs, label) {
  // PGlite 冷启动 I/O 抖动实测单项 create 可达 30s（2026-11-04 时间戳：四集群串行 117s，
  // 单应用两集群也逼近 60s）。20s/60s 在全量 verify:all 的负载下都会假红。
  // 180s 与 verify-multi-app / verify-apps 的就绪预算同口径。
  const timeoutMs = Number(process.env.MODU_SERVER_READY_TIMEOUT_MS) || 180_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return await response.json();
    } catch {
      /* 尚未就绪 */
    }
    if (logs.length && logs.join("").includes("启动失败")) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} 启动超时：\n${logs.join("")}`);
}

// UUID / ISO 时间戳 / 执行耗时归一：两侧各自随机生成，不参与等价比较
/**
 * 归一化易变字段，使「源码态」与「产物态」可以逐字段比较。
 *
 * 运行期计数（`observability.metrics`）必须整体归零：两个实例收到的请求数不同
 * （探测顺序、/health 自身也算一次请求），把它算进等价性比较只会造成假失败。
 * 它本身并没有「等价性」语义——等价指的是**同一份代码给出同样的行为**，
 * 而「已处理多少个请求」是运行状态，不是行为。
 *
 * `observability.schedulerLeader` 同理归零：两个实例各自在自己的项目副本上启动，值都是 true；
 * 换成本脚本早先那样共用同一目录，就会是一个 true 一个 false——说明这个字段跟着**部署形态**变，
 * 不跟着代码行为变。多实例抢同一把调度锁的正确性由 `verify:instance-lock` 专门验证，
 * 不靠这里「恰好一个 leader」的巧合。
 */
function normalize(value, key) {
  if (key === "durationMs" && typeof value === "number") return "<ms>";
  if (key === "slotTimings" && value && typeof value === "object") return "<timings>";
  if (key === "metrics" && value && typeof value === "object") return "<runtime-metrics>";
  if (key === "schedulerLeader") return "<runtime-leader>";
  if (key === "uptimeSeconds" || key === "startedAt" || key === "lastErrorAt" || key === "requests") return "<runtime>";
  if (key === "source" && typeof value === "string" && value.startsWith("MODU_PROJECT_DIR=")) return "MODU_PROJECT_DIR=<dir>";
  if (typeof value === "string") {
    // 两个实例各跑在自己的项目副本上：`/health.datasources` 会把 PGlite 的绝对 dataDir 打出来，
    // 那份路径必然不同，属于「部署形态」而不是「代码行为」，归一掉。
    const devirtualized = value.replace(runtimeRootPattern, "<project-dir>");
    if (devirtualized !== value) return devirtualized;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return "<uuid>";
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) return "<iso-time>";
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([entryKey, item]) => [entryKey, normalize(item, entryKey)]));
  }
  return value;
}

async function getJson(base, pathname) {
  const response = await fetch(`${base}${pathname}`);
  return { status: response.status, body: await response.json() };
}

/**
 * 归一之后仍不等价时，列出**具体差在哪几个路径**（值各截 80 字符）。
 * 等价性断言只报「不等价」是不可调试的：/health 有几十个字段，靠肉眼对两份 JSON 找不出差异。
 */
function diffPaths(a, b, prefix = "", out = []) {
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) diffPaths(a[index], b[index], `${prefix}[${index}]`, out);
    return out;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a?.[key], b?.[key], `${prefix}.${key}`, out);
    return out;
  }
  out.push(`${prefix || "$"} 源码态=${JSON.stringify(a)?.slice(0, 80)} 产物态=${JSON.stringify(b)?.slice(0, 80)}`);
  return out;
}

const sourceBase = `http://127.0.0.1:${sourcePort}`;
const distBase = `http://127.0.0.1:${distPort}`;
/*
 * 哨兵：仓库内示例工程的运行态库在这轮门禁里**一次都不该被打开**。
 * 将来谁把 MODU_PROJECT_DIR 改回 examples/water-quality，两个并发写者会当场把它改脏——
 * 这条断言立刻变红，而不是等下一次 `Aborted()`（那已经是 2026-11-03 trend 坏目录事故的形态）。
 * 必须递归取**最新写入时间**：实测两个实例共开这份库时，`pg_wal/`、`global/pg_control`
 * 全被改过，而 `.modu/.data` 这一层目录的 mtime 纹丝不动——只看顶层等于没在看。
 */
function latestMtime(dir) {
  if (!existsSync(dir)) return null;
  let newest = statSync(dir).mtimeMs;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const mtime = statSync(full).mtimeMs;
      if (mtime > newest) newest = mtime;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return newest;
}
const repoDataDir = path.join(projectDir, ".modu", ".data");
const repoDataBefore = latestMtime(repoDataDir);
const source = startServer(path.join("modu-server", "src", "main.ts"), sourcePort, sourceProject);
// 产物态**故意**禁用原生内核（L164）：跨平台产物（Windows exe）里没有可用绑定，服务端必须能用
// core 的 TS 语义源起站；下面整段「行为等价」因此同时是「TS 兜底 ≡ native 镜像」的对拍。
const artifact = startServer(path.join("modu-server", "dist", "modu.mjs"), distPort, distProject, { MODU_NATIVE: "off" });
let sourceReady;
let artifactReady;

try {
  console.log("可启动");
  sourceReady = await waitReady(sourcePort, source.logs, "源码态 server");
  check("源码态启动（PGlite + MBEL + spec 校验）", Boolean(sourceReady?.ok));
  artifactReady = await waitReady(distPort, artifact.logs, "产物态 server");
  check("产物态启动（无 node_modules 依赖，PGlite 迁移 + MBEL wasm 全在产物内）", Boolean(artifactReady?.ok));
  check(
    "产物态确实走了 TS 兜底（MODU_NATIVE=off 生效，不是偷偷用上原生内核）",
    artifact.logs.join("").includes("数据范围内核：TS 兜底"),
  );

  console.log("行为等价");
  const sourceHealth = await getJson(sourceBase, "/health");
  const distHealth = await getJson(distBase, "/health");
  check("/health 等价（命令清单一致；schedulerLeader 属运行态，归一如 metrics）", sourceHealth.status === distHealth.status &&
    JSON.stringify(normalize(sourceHealth.body)) === JSON.stringify(normalize(distHealth.body)),
    diffPaths(normalize(sourceHealth.body), normalize(distHealth.body)));
  // 该字段本身仍必须在两侧存在（多实例运行件的 /health 契约）——只是值取决于谁抢到锁
  check("/health 两侧都暴露 observability.schedulerLeader（布尔）",
    typeof sourceHealth.body?.observability?.schedulerLeader === "boolean"
    && typeof distHealth.body?.observability?.schedulerLeader === "boolean",
    { source: sourceHealth.body?.observability?.schedulerLeader, dist: distHealth.body?.observability?.schedulerLeader });

  const sourceBundle = await getJson(sourceBase, "/api/logic/bundle");
  const distBundle = await getJson(distBase, "/api/logic/bundle");
  check("/api/logic/bundle 等价（rules/machines/commands/integrations）", sourceBundle.status === distBundle.status &&
    JSON.stringify(normalize(sourceBundle.body)) === JSON.stringify(normalize(distBundle.body)));

  // 未知命令：执行器层短路返回 422——不触发集成调用（零网络）
  async function postUnknown(base) {
    const response = await fetch(`${base}/api/cmd/__verify_missing__`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: {}, actor: "verify" }),
    });
    return { status: response.status, body: await response.json() };
  }
  const sourceMissing = await postUnknown(sourceBase);
  const distMissing = await postUnknown(distBase);
  check("未知命令 POST 等价（422，零外联短路）", sourceMissing.status === distMissing.status &&
    distMissing.status === 422 &&
    JSON.stringify(normalize(sourceMissing.body)) === JSON.stringify(normalize(distMissing.body)));

  const sourceAudit = await getJson(sourceBase, "/api/logic/audit");
  const distAudit = await getJson(distBase, "/api/logic/audit");
  check("/api/logic/audit 等价（易变字段归一后）", sourceAudit.status === distAudit.status &&
    JSON.stringify(normalize(sourceAudit.body)) === JSON.stringify(normalize(distAudit.body)));

  const sourceOutbox = await getJson(sourceBase, "/api/logic/outbox");
  const distOutbox = await getJson(distBase, "/api/logic/outbox");
  check("/api/logic/outbox 等价（易变字段归一后）", sourceOutbox.status === distOutbox.status &&
    JSON.stringify(normalize(sourceOutbox.body)) === JSON.stringify(normalize(distOutbox.body)));

  console.log("独立分发");
  // 先把前两个实例停掉：这一步与 PGlite 无关，是为了让「独立目录」这一项只测一件事——
  // 产物离开仓库还能不能起。三个进程同时在跑会让日志与端口都更难读。
  const waitExit = (session) => new Promise((resolve) => {
    const child = session?.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
  });
  for (const session of [source, artifact]) {
    if (session?.child && session.child.exitCode === null && session.child.signalCode === null) {
      session.child.kill("SIGTERM");
    }
  }
  await Promise.race([
    Promise.all([waitExit(source), waitExit(artifact)]),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  // 把 dist 整体复制到仓库外的临时目录再启动——证明产物不依赖 node_modules
  // （打包机/交付机不需要本仓库在场；MODU_PROJECT_DIR 是数据输入，不是代码依赖）
  // 前两个实例已在上面停掉；standalone 用第四份项目副本，互不共享任何写者。
  const tmpParent = await fs.mkdtemp(path.join(tmpdir(), "modu-server-artifact-"));
  try {
    const artifactDir = path.join(tmpParent, "dist");
    await fs.cp(distDir, artifactDir, { recursive: true });
    const port = await freePort();
    const standalone = startServer(path.join(artifactDir, "modu.mjs"), port, await runtimeCopy("standalone"));
    try {
      const health = await waitReady(port, standalone.logs, "独立目录产物 server");
      check("产物在无 node_modules 的目录可启动并响应 /health", Boolean(health?.ok));
    } finally {
      standalone.child.kill("SIGTERM");
    }
  } finally {
    await fs.rm(tmpParent, { recursive: true, force: true });
  }

  console.log("serve 静态托管（形态 A：--dist / MODU_SERVE_DIST）");
  // 形态 A：serve 自托管 workbench dist，页面与 API 单端口；前端注入相对 /__srv__，
  // rewriteUrl 剥前缀命中自身 API。与 hub 反代（形态 B）对浏览器完全同构。
  // 用最小 dist（真 dist 由 verify-system-browser 的浏览器级验证覆盖）。
  {
    const staticDist = path.join(runtimeRoot, "serve-static-dist");
    await mkdir(path.join(staticDist, "assets"), { recursive: true });
    await writeFile(
      path.join(staticDist, "index.html"),
      "<!doctype html><html><head><title>serve-static</title></head><body><div id=root></div></body></html>\n",
    );
    await writeFile(path.join(staticDist, "assets", "probe.js"), "export const probe = true;\n");
    const sessions = [];
    const entries = [
      ["源码态", "modu-server/src/main.ts"],
      ["产物态", "modu-server/dist/modu.mjs"],
    ];
    try {
      for (const [label, entry] of entries) {
        const port = await freePort();
        const session = startServer(entry, port, await runtimeCopy(`serve-static-${label}`), {
          MODU_SERVE_DIST: staticDist,
        });
        sessions.push(session);
        await waitReady(port, session.logs, `${label} serve 静态托管`);
        const base = `http://127.0.0.1:${port}`;

        const page = await fetch(`${base}/?project=demo`);
        const pageBody = page.status === 200 ? await page.text() : "";
        check(
          `${label} GET /：托管 index.html 且注入相对地址`,
          page.status === 200 &&
            String(page.headers.get("content-type")).includes("text/html") &&
            pageBody.includes('window.__MODU_SERVER_URL__="/__srv__"'),
          { status: page.status, type: page.headers.get("content-type") },
        );

        const proxied = await fetch(`${base}/__srv__/health`);
        const proxiedBody = proxied.status === 200 ? await proxied.json().catch(() => undefined) : undefined;
        const direct = await fetch(`${base}/health`).then((r) => r.json()).catch(() => undefined);
        check(
          `${label} GET /__srv__/health：剥前缀命中自身 API（appId 与直连一致）`,
          proxied.status === 200 && proxiedBody?.ok === true && proxiedBody?.appId === direct?.appId,
          { status: proxied.status, via: proxiedBody?.appId, direct: direct?.appId },
        );

        const cmdVia = await fetch(`${base}/__srv__/api/cmd/__verify_missing__`, { method: "POST", body: "{}" });
        check(`${label} POST /__srv__/api/cmd/...：剥前缀后 API 语义不变（422）`, cmdVia.status === 422, cmdVia.status);

        const missing = await fetch(`${base}/assets/missing.js`);
        check(`${label} GET /assets/missing.js：带扩展名不回退 HTML（404）`, missing.status === 404, missing.status);

        const probe = await fetch(`${base}/assets/probe.js`);
        check(
          `${label} GET /assets/probe.js：静态资源按 MIME 原样返回`,
          probe.status === 200 && String(probe.headers.get("content-type")).includes("javascript"),
          { status: probe.status, type: probe.headers.get("content-type") },
        );
      }
    } finally {
      for (const session of sessions) session.child.kill("SIGTERM");
    }
  }

  const repoDataAfter = latestMtime(repoDataDir);
  check("仓库内示例工程的 PGlite 运行态库全程未被打开（单写者纪律：每个实例各用一份临时副本）",
    repoDataAfter === repoDataBefore, { before: repoDataBefore, after: repoDataAfter });
} catch (error) {
  failed += 1;
  failures.push(String(error instanceof Error ? error.message : error));
  console.log(`  ✗ 执行中断：${error instanceof Error ? error.message : error}`);
} finally {
  for (const session of [source, artifact]) {
    session.child.kill("SIGTERM");
  }
  // 收尾等待加超时兜底，避免子进程异常时脚本挂起
  await Promise.race([
    Promise.allSettled([
      new Promise((resolve) => source.child.on("exit", resolve)),
      new Promise((resolve) => artifact.child.on("exit", resolve)),
    ]),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  // 收尾清项目副本：每个副本自带一份 PGlite `.data`，不清会往 tmp 里堆上百 MB
  await fs.rm(runtimeRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\nverify:server：${passed} 项通过，${failed} 项失败`);
if (failed > 0) {
  for (const name of failures) console.log(`  ✗ ${name}`);
  process.exit(1);
}
console.log("✓ 服务端产物纪律全部通过");
