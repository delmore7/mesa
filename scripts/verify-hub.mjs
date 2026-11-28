#!/usr/bin/env node
/**
 * 本地 hub 契约测试（AGENTS.md 窄例外 4，零外网：只碰本机回环）。
 *
 *   node scripts/verify-hub.mjs
 *
 * 断言：
 *  1. 只读配置端点：GET /__modu/config 返回 project/pages/menus/datasources
 *  2. 只读边界：POST/PUT/DELETE 一律 405（P3 无写端点）
 *  3. 来源校验：跨站 Origin 被 403；本机 Origin 放行
 *  4. 路径白名单：静态服务不允许路径穿越；项目目录只来自启动参数
 *  5. 启停：进程可起可停，端口占用时报错清晰
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripAgentFsInjection } from "./lib/agent-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 35100 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const projectDir = path.join(root, ".modu", "verify-hub-project");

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

// ---- 造一个最小项目 ----
mkdirSync(path.join(projectDir, ".modu", "specs"), { recursive: true });
writeFileSync(
  path.join(projectDir, ".modu", "project.json"),
  JSON.stringify({ version: 1, id: "hub-test", title: "hub 测试项目", features: ["pages"] }, null, 2),
);
writeFileSync(
  path.join(projectDir, ".modu", "specs", "home.json"),
  JSON.stringify({ version: 2, id: "home", title: "首页", app: "hub-test", root: "root", elements: { root: { type: "Stack" } } }, null, 2),
);
writeFileSync(path.join(projectDir, ".modu", "menus.json"), JSON.stringify([{ id: "m1", label: "首页", kind: "link", path: "/pages/home", enabled: true, order: 1, parentId: null, createdAt: 1, updatedAt: 1 }], null, 2));
// jsondir（datasources.md §3.5）：数据文件 + 描述符清单 —— 数据端点只回白名单文件（窄例外 4 ⑤b）
mkdirSync(path.join(projectDir, "reports"), { recursive: true });
writeFileSync(
  path.join(projectDir, "reports", "dashboard_trend.json"),
  JSON.stringify([{ id: "t1", month: "2026-01", value: 12.5 }, { id: "t2", month: "2026-02", value: 14 }], null, 2),
);
writeFileSync(
  path.join(projectDir, "reports", "secret_not_listed.json"),
  JSON.stringify([{ id: "x", token: "should-not-be-readable" }], null, 2), // secret-scan: allow (fixture)
);
writeFileSync(
  path.join(projectDir, ".modu", "datasources.json"),
  JSON.stringify(
    [
      { id: "trend", kind: "jsondir", label: "趋势报表", readOnly: true, files: ["reports/dashboard_trend.json"] },
    ],
    null,
    2,
  ),
);
// 种子（project-model doc §2.5）：.modu/seeds/<table>.json 应随 /__modu/config 下发
mkdirSync(path.join(projectDir, ".modu", "seeds"), { recursive: true });
writeFileSync(
  path.join(projectDir, ".modu", "models.json"),
  JSON.stringify(
    [
      {
        version: 1,
        id: "metric",
        table: "metrics",
        title: "指标",
        columns: [{ name: "name", type: "string", required: true }, { name: "value", type: "number" }],
      },
    ],
    null,
    2,
  ),
);
writeFileSync(
  path.join(projectDir, ".modu", "seeds", "metrics.json"),
  JSON.stringify([{ name: "ph", value: 7.2 }], null, 2),
);

// IAM 授权数据：故意混入一个带 passwordHash 的用户 —— hub 必须剥掉（studio-scope §1b 凭据纪律）
writeFileSync(
  path.join(projectDir, ".modu", "iam.json"),
  JSON.stringify(
    {
      version: 1,
      users: [
        { id: "user_admin", username: "admin", nickname: "管理员", status: "active", createdAt: 1, updatedAt: 1 },
        { id: "user_dirty", username: "dirty", passwordHash: "fnv1a$deadbeef", nickname: "脏数据", status: "active", createdAt: 1, updatedAt: 1 },
      ],
      roles: [],
      userRoles: [],
      orgs: [],
      rolePermissions: [],
    },
    null,
    2,
  ),
);

// 项目自定义脚本（可编程边界「路由」的加载通道）：白名单内一个、白名单外一个诱饵
mkdirSync(path.join(projectDir, ".modu", "scripts"), { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "scripts", "hello.js"), "export const greet = () => 'hello';\n");
writeFileSync(path.join(projectDir, ".modu", "iam.json.bak"), '{"leak":"should-not-be-readable"}');

// ---- /__srv__ 反代的上游：mock serve ----
// 真实 serve 是 Fastify 大进程，这里只需要「能回 JSON、能回显方法/路径/body」的替身。
// 随机端口，写进 apps.json 的 serve.port —— 与启动器形态一致（serve.port 推导）。
const MOCK_PORT = 35600 + Math.floor(Math.random() * 300);
const mockServe = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        upstream: "mock-serve",
        path: req.url,
        method: req.method,
        body: Buffer.concat(chunks).toString("utf8"),
      }),
    );
  });
});
await new Promise((resolve) => mockServe.listen(MOCK_PORT, "127.0.0.1", resolve));
writeFileSync(
  path.join(projectDir, "apps.json"),
  JSON.stringify({ apps: [{ app: "hub-test", dir: projectDir, serve: { port: MOCK_PORT } }] }),
);

// 最小 dist：只为验证 HTML 注入（真实 dist 由 verify-system-browser 覆盖）。
// assets/ 里只放一个 **.map 诱饵**：真实构建已不产 map（L146 阶段 1a），这里证明的是
// 「即使有人手滑带 map 部署，静态层也拒绝出网」（isStaticBlocked）；wasm probe 与
// 静态 404 断言仍走「资源缺失」路径。
const distDir = path.join(projectDir, "dist");
mkdirSync(path.join(distDir, "assets"), { recursive: true });
writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>hub-test</title></head><body><div id=root></div></body></html>\n");
writeFileSync(path.join(distDir, "assets", "main-abc.js.map"), '{"sources":["/leaked/original.ts"]}\n');

const child = spawn(
  process.execPath,
  ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "hub", "--project", projectDir, "--port", String(PORT), "--dist", distDir],
  {
  stdio: ["ignore", "pipe", "pipe"],
  // 与启动器同款环境纪律：hub 子进程不能继承「把 fs 转发给外部 broker」的注入，
  // 否则测试跑着跑着 broker 一断，静态文件全部 500，红得莫名其妙。
  env: stripAgentFsInjection({ ...process.env }),
});
const logs = [];
child.stdout.on("data", (chunk) => logs.push(String(chunk)));
child.stderr.on("data", (chunk) => logs.push(String(chunk)));

const ready = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("hub 启动超时")), 8000);
  const tick = setInterval(() => {
    if (logs.join("").includes("业务系统")) {
      clearInterval(tick);
      clearTimeout(timer);
      resolve();
    }
  }, 100);
});

try {
  console.log("本地 hub 契约（窄例外 4）");
  await ready;

  // 1. 配置端点
  const config = await fetch(`${BASE}/__modu/config`).then((r) => r.json());
  check("GET /__modu/config：返回项目配置", config?.project?.id === "hub-test", config?.project);
  check("配置含 pages 与 menus", Array.isArray(config?.pages) && config.pages[0].id === "home" && config.menus.length === 1);
  // iam 授权数据随载荷下发（studio-scope §1b），但口令材料必须被 hub 剥离
  const hubIam = config?.iam;
  check(
    "配置含 iam 授权数据（admin 在列）",
    Array.isArray(hubIam?.users) && hubIam.users.some((user) => user.username === "admin"),
    hubIam,
  );
  check(
    "iam 载荷绝不携带 passwordHash / session（凭据纪律，hub 侧剥离）",
    Array.isArray(hubIam?.users) &&
      hubIam.users.every((user) => !("passwordHash" in user)) &&
      !("session" in (hubIam ?? {})),
    hubIam,
  );
  check("hub 日志对剥离动作说了出来（不静默）", logs.join("").includes("passwordHash"));

  // 2. 只读边界
  const health = await fetch(`${BASE}/healthz`).then((r) => r.json());
  check("GET /healthz：存活且报告页面数", health?.ok === true && health.specs === 1, health);

  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const response = await fetch(`${BASE}/__modu/config`, { method, body: "{}" }).catch(() => undefined);
    check(`${method}：被拒（405 只读边界）`, response?.status === 405, response?.status);
  }

  // 3. 来源校验
  const crossed = await fetch(`${BASE}/__modu/config`, { headers: { Origin: "https://evil.example" } });
  check("跨站 Origin：403（防任意网页读走项目配置）", crossed.status === 403, crossed.status);
  const local = await fetch(`${BASE}/__modu/config`, { headers: { Origin: `http://127.0.0.1:${PORT}` } });
  check("本机 Origin：放行", local.status === 200, local.status);

  // 4. 路径穿越：客户端会规范化 ../，所以直接验证「服务端解析器」拒绝穿越
  //    （用编码后的 ..%2f 也能被 URL 解析还原，但这里断言解析函数的边界更直接）
  const rawTraversal = await fetch(`${BASE}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`).catch(() => undefined);
  check(
    "路径穿越：编码后的 ../ 不会返回系统文件",
    !rawTraversal || rawTraversal.status !== 200 || !String(rawTraversal.headers.get("content-type")).includes("octet"),
    rawTraversal?.status,
  );

  // 5. jsondir 数据端点（窄例外 4 ⑤b）：只回 datasources.json 声明的 files 白名单
  const dataOk = await fetch(`${BASE}/__modu/data/reports/dashboard_trend.json`, { headers: { Origin: `http://127.0.0.1:${PORT}` } });
  const dataBody = dataOk.status === 200 ? await dataOk.json().catch(() => undefined) : undefined;
  check(
    "GET /__modu/data/<白名单文件>：清单内 JSON 可读",
    dataOk.status === 200 && Array.isArray(dataBody) && dataBody.length === 2 && dataBody[0].month === "2026-01",
    { status: dataOk.status, body: dataBody },
  );
  const dataNotListed = await fetch(`${BASE}/__modu/data/reports/secret_not_listed.json`);
  check(
    "GET /__modu/data/<未声明文件>：404（清单外不可读，防任意文件读）",
    dataNotListed.status === 404,
    dataNotListed.status,
  );
  const dataTraversal = await fetch(`${BASE}/__modu/data/%2e%2e%2f.modu%2fiam.json`).catch(() => undefined);
  check("GET /__modu/data：编码穿越拒收（404，不回 iam.json）", dataTraversal?.status === 404, dataTraversal?.status);
  const dataCrossed = await fetch(`${BASE}/__modu/data/reports/dashboard_trend.json`, { headers: { Origin: "https://evil.example" } });
  check("GET /__modu/data：跨站 Origin 403（同 config 纪律）", dataCrossed.status === 403, dataCrossed.status);
  const dataWrite = await fetch(`${BASE}/__modu/data/reports/dashboard_trend.json`, { method: "DELETE" }).catch(() => undefined);
  check("GET /__modu/data：写方法被拒（405 只读）", dataWrite?.status === 405, dataWrite?.status);
  check(
    "配置含 models 与 seeds 载荷（workbench 启动期自动迁移 + 铺底）",
    Array.isArray(config?.models) && config.models[0]?.table === "metrics" &&
      config?.seeds?.metrics?.length === 1 && config.seeds.metrics[0].name === "ph",
    { models: config?.models, seeds: config?.seeds },
  );

  // 5b. 项目脚本端点（可编程边界路由的加载通道，窄例外 4 ②：不接受请求传路径）
  //     文件名字符集白名单（[a-z0-9_-]，不含 .）+ 只在 .modu/scripts/ 内解析 + 全局 Origin/405。
  const scriptOk = await fetch(`${BASE}/__modu/scripts/hello.js`, { headers: { Origin: `http://127.0.0.1:${PORT}` } });
  const scriptBody = scriptOk.status === 200 ? await scriptOk.text() : "";
  check(
    "GET /__modu/scripts/<白名单>：白名单内脚本可读且为 JS MIME",
    scriptOk.status === 200 && scriptBody.includes("greet") && String(scriptOk.headers.get("content-type")).includes("javascript"),
    { status: scriptOk.status, type: scriptOk.headers.get("content-type") },
  );
  const scriptNested = await fetch(`${BASE}/__modu/scripts/secrets/iam.json`);
  check("GET /__modu/scripts/<带斜杠路径>：404（不接受请求传路径）", scriptNested.status === 404, scriptNested.status);
  const scriptExt = await fetch(`${BASE}/__modu/scripts/iam.json.bak`);
  check("GET /__modu/scripts/<非 js 后缀>：404（文件名白名单，不回 .bak 诱饵）", scriptExt.status === 404, scriptExt.status);
  const scriptTraversal = await fetch(`${BASE}/__modu/scripts/..%2fiam.json`).catch(() => undefined);
  check("GET /__modu/scripts：编码穿越拒收（404，不回 iam.json）", scriptTraversal?.status === 404, scriptTraversal?.status);
  const scriptCrossed = await fetch(`${BASE}/__modu/scripts/hello.js`, { headers: { Origin: "https://evil.example" } });
  check("GET /__modu/scripts：跨站 Origin 403（同 config 纪律）", scriptCrossed.status === 403, scriptCrossed.status);
  const scriptWrite = await fetch(`${BASE}/__modu/scripts/hello.js`, { method: "PUT", body: "x" }).catch(() => undefined);
  check("GET /__modu/scripts：写方法被拒（405 只读）", scriptWrite?.status === 405, scriptWrite?.status);

  // 5c. /__srv__ 反代（窄例外 ⑥）：serve 后端经 hub 同一入口同域可达，前端注入相对地址，
  //     局域网/隧道访问者零配置。自成闸门：方法全放行 + Origin 必须与 Host 同源。
  const proxied = await fetch(`${BASE}/__srv__/health`);
  const proxiedBody = proxied.status === 200 ? await proxied.json().catch(() => undefined) : undefined;
  check(
    "GET /__srv__/health：透传 serve（同域反代，路径剥离 /__srv__ 前缀）",
    proxied.status === 200 && proxiedBody?.upstream === "mock-serve" && proxiedBody?.path === "/health",
    { status: proxied.status, body: proxiedBody },
  );
  const cmdPost = await fetch(`${BASE}/__srv__/api/cmd/demo.echo`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd: "demo" }),
  });
  const cmdBody = cmdPost.status === 200 ? await cmdPost.json().catch(() => undefined) : undefined;
  check(
    "POST /__srv__/api/cmd/...：命令方法透传（405 豁免）且 body 完整",
    cmdPost.status === 200 &&
      cmdBody?.method === "POST" &&
      cmdBody?.path === "/api/cmd/demo.echo" &&
      cmdBody?.body === JSON.stringify({ cmd: "demo" }),
    { status: cmdPost.status, body: cmdBody },
  );
  const sameOriginPost = await fetch(`${BASE}/__srv__/api/cmd/demo.echo`, {
    method: "POST",
    headers: { Origin: `http://127.0.0.1:${PORT}`, "Content-Type": "application/json" },
    body: "{}",
  });
  check("POST /__srv__（同源 Origin）：放行", sameOriginPost.status === 200, sameOriginPost.status);
  const srvCrossed = await fetch(`${BASE}/__srv__/health`, { headers: { Origin: "https://evil.example" } });
  check("跨站 Origin 打 /__srv__：403（Same-Origin 策略）", srvCrossed.status === 403, srvCrossed.status);
  const htmlEntry = await fetch(`${BASE}/?project=hub-test`).then((r) => r.text()).catch(() => "");
  check(
    "HTML 注入相对地址：window.__MODU_SERVER_URL__=\"/__srv__\"",
    htmlEntry.includes('window.__MODU_SERVER_URL__="/__srv__"'),
    htmlEntry.slice(-300),
  );
  // serve 不可达：mock 关闭后反代 502（不哑挂），hub 进程存活
  await new Promise((resolve) => mockServe.close(() => resolve()));
  const unreachable = await fetch(`${BASE}/__srv__/health`).catch(() => undefined);
  check("serve 不可达：反代 502（不哑挂）", unreachable?.status === 502, unreachable?.status);
  const stillAlive = await fetch(`${BASE}/healthz`).then((r) => r.json()).catch(() => undefined);
  check("serve 不可达后 hub 存活（单请求失败不带走进程）", stillAlive?.ok === true, stillAlive);

  // 6. wasm MIME：PGlite 依赖 application/wasm，缺了系统管理页整个打不开
  //    （真实踩过：页面在、数据永远空，控制台 "Incorrect response MIME type"）
  const wasmProbe = await fetch(`${BASE}/assets/probe.wasm`).catch(() => undefined);
  check(
    "静态 404 时不冒充 wasm（避免 MIME 误判）",
    !wasmProbe || wasmProbe.status !== 200 || String(wasmProbe.headers.get("content-type")).includes("wasm"),
    wasmProbe?.status,
  );

  // 7. 静态产物缺失时给出 404 而不是崩溃
  const missing = await fetch(`${BASE}/assets/not-exist.js`);
  check("静态缺失：404 而不是 500", missing.status === 404, missing.status);
  // 7b. sourcemap 永不出网（L146 阶段 1b）：dist 里有 map 诱饵，静态层必须拒绝——
  // 不是「文件不存在的那种 404」，是 resolveStatic 主动拦（isStaticBlocked 与形态 A 共用）
  const mapRes = await fetch(`${BASE}/assets/main-abc.js.map`);
  check("静态 sourcemap 诱饵 → 404（isStaticBlocked，源码不出网）", mapRes.status === 404, mapRes.status);
} catch (error) {
  failed += 1;
  failures.push(`测试执行中断：${error.message}`);
  console.log(`  ✗ 测试执行中断 -> ${error.message}`);
} finally {
  // 反代断言正常走到「serve 不可达」时 mock 已关闭；这里兜底中途异常的场景
  mockServe.close(() => {});
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (!child.killed) child.kill("SIGKILL");
  rmSync(projectDir, { recursive: true, force: true });
}

// ---- 8. 后端绑定解析：配置优先，命令行只作覆盖 ----
{
  const { resolveServerBinding } = await import(path.join(root, "modu-server", "src", "hub.ts"));
  const sandbox = path.join(root, ".modu", "verify-binding");
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(path.join(sandbox, "proj", ".modu"), { recursive: true });
  writeFileSync(
    path.join(sandbox, "proj", ".modu", "project.json"),
    JSON.stringify({ version: 1, id: "proj", title: "proj" }),
  );

  check("无任何配置 → 不注入（不猜地址）", resolveServerBinding(path.join(sandbox, "proj"), []).url === "");

  // ③ 启动器清单按目录匹配
  // 清单放在项目目录下（`<项目>/apps.json` 是受支持的候选位置之一）
  writeFileSync(
    path.join(sandbox, "proj", "apps.json"),
    JSON.stringify({ apps: [{ app: "proj", dir: path.join(sandbox, "proj"), serve: { port: 5299 } }] }),
  );
  const fromManifest = resolveServerBinding(path.join(sandbox, "proj"), []);
  check("从 apps.json 的 serve.port 推导", fromManifest.url === "http://127.0.0.1:5299", fromManifest);
  check("同时带出应用 id", fromManifest.appId === "proj", fromManifest);

  // ② 项目自己的 project.json 优先于清单
  writeFileSync(
    path.join(sandbox, "proj", ".modu", "project.json"),
    JSON.stringify({ version: 1, id: "proj", title: "proj", server: "http://10.1.2.3:8080" }),
  );
  const fromProject = resolveServerBinding(path.join(sandbox, "proj"), []);
  check("project.json#server 覆盖清单", fromProject.url === "http://10.1.2.3:8080", fromProject);
  check("来源标注正确", fromProject.source === "project.json#server", fromProject);

  // ① 命令行覆盖一切
  const fromFlag = resolveServerBinding(path.join(sandbox, "proj"), ["--server", "http://127.0.0.1:5190/"]);
  check("--server 覆盖配置（且去掉尾部斜杠）", fromFlag.url === "http://127.0.0.1:5190", fromFlag);
  check("--server 来源标注正确", fromFlag.source === "--server", fromFlag);

  rmSync(sandbox, { recursive: true, force: true });
}

// ---- 9. 单个请求处理失败不得带走进程 ----
// 请求处理函数没有 try/catch 时，静态文件读取一抛（EACCES / 文件被删 / IO 代理断连）就是
// uncaughtException：整个 hub 退出，用户侧看到的是「页面打不开 + 502」，只有重启能恢复。
// 用隔离的临时 dist 造一个不可读资源复现该失败，断言「这一个请求失败，其他请求照常」。
{
  const faultDir = path.join(root, ".modu", "verify-hub-fault");
  const distDir = path.join(faultDir, "dist");
  const projDir = path.join(faultDir, "proj");
  rmSync(faultDir, { recursive: true, force: true });
  mkdirSync(path.join(projDir, ".modu", "specs"), { recursive: true });
  mkdirSync(distDir, { recursive: true });
  writeFileSync(path.join(projDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "fault", title: "fault" }));
  writeFileSync(path.join(distDir, "index.html"), "<html><head></head><body>fault-probe</body></html>");
  const badFile = path.join(distDir, "unreadable.js");
  writeFileSync(badFile, "console.log(1)");
  chmodSync(badFile, 0o000);

  const faultPort = PORT + 1;
  const faultBase = `http://127.0.0.1:${faultPort}`;
  const faultChild = spawn(
    process.execPath,
    [
      "--no-warnings",
      path.join(root, "modu-server", "src", "cli.ts"),
      "hub",
      "--project",
      projDir,
      "--port",
      String(faultPort),
      "--dist",
      distDir,
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: stripAgentFsInjection({ ...process.env }) },
  );
  const faultLogs = [];
  faultChild.stdout.on("data", (chunk) => faultLogs.push(String(chunk)));
  faultChild.stderr.on("data", (chunk) => faultLogs.push(String(chunk)));
  const faultReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("hub（故障探针）启动超时")), 8000);
    const tick = setInterval(() => {
      if (faultLogs.join("").includes("业务系统")) {
        clearInterval(tick);
        clearTimeout(timer);
        resolve();
      }
    }, 100);
  });
  try {
    await faultReady;
    const badRes = await fetch(`${faultBase}/unreadable.js`);
    if (badRes.status === 200) {
      // root 身份能读 000 文件，这条断言在本机无意义 —— 如实说明，不假装通过
      console.log("  - 跳过「不可读资源 → 500」：当前身份可读 000 文件（疑似 root）");
    } else {
      const body = await badRes.text();
      check("不可读静态资源 → 500（不是 200 + 空 body）", badRes.status === 500, badRes.status);
      check(
        "500 响应带失败原因（便于定位，不再只是一段 stack）",
        body.includes("请求处理失败") && body.includes("EACCES"),
        body.slice(0, 160),
      );
    }
    check("读失败后 hub 仍存活（/healthz 200）", (await fetch(`${faultBase}/healthz`)).status === 200);
    check("读失败后其他静态资源照常", (await fetch(`${faultBase}/index.html`)).status === 200);
  } finally {
    if (!faultChild.killed) faultChild.kill("SIGKILL");
    try {
      chmodSync(badFile, 0o644);
    } catch {
      /* 已被清理 */
    }
    rmSync(faultDir, { recursive: true, force: true });
  }
}

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 本地 hub：${passed} 项全部通过`);
} else {
  console.log(`✗ 本地 hub：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
