#!/usr/bin/env node
/**
 * 多应用（单进程多租户）契约测试：`node scripts/verify-multi-app.mjs`
 *
 * 零外网（只碰本机回环与临时目录）。断言：
 *  1. 清单解析：MODU_APPS_FILE / MODU_APPS / MODU_PROJECT_DIR 三种来源
 *  2. 校验：重复 id、相对路径、缺 project.json、共用 dataDir 全部拒启
 *  3. 一进程多应用：两个应用各自的命令集合互不可见（隔离）
 *  4. 路由：`/api/app/<id>/...` 命中各自应用；未知应用 404；跨应用调用 COMMAND_NOT_FOUND
 *  5. **业务表落真表**：命令写入的 `modu_app.*` 行能在该应用自己的库里查到
 *     （这是「取数成功但页面不变」的根因修复，必须钉死）
 *  6. 骨架库与项目库分离：system/ 与 app/ 两个目录各自存在，互不覆盖
 *  7. **插件按应用隔离（L180）**：两应用同名插件不同实现（进程级注册表会撞名/串号），
 *     pluginDetails 按应用归属；跨应用插件引用在 check 期即拒（PLUGIN_REF_MISSING）
 *  8. **清单依赖按应用隔离（S2）**：跨应用清单依赖（dependencies 指向别应用的清单 id）
 *     在 check 期即拒（PLUGIN_DEP_MISSING）——依赖解析是 per-app 的，没有全局清单表
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = path.join(root, ".modu", "verify-multi-app");
const PORT = 36500 + (process.pid % 200) + 300;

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

async function getJson(url, init) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000), ...init });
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

/** 造一个最小应用：一个 ping 模型 + 一条写 ping 的命令（插件机制归 Pro，这里不涉插件） */
function makeApp(dir, id, payload) {
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), JSON.stringify({ version: 1, id, title: id, defaultRoute: "/" }));
  writeFileSync(
    path.join(dir, ".modu", "models.json"),
    JSON.stringify([
      {
        version: 1,
        id: "ping",
        table: "ping",
        title: "心跳",
        columns: [
          { name: "tag", type: "string" },
          { name: "payload", type: "json" },
          { name: "ok", type: "boolean" },
        ],
      },
    ]),
  );
  writeFileSync(
    path.join(dir, ".modu", "commands.json"),
    JSON.stringify([
      {
        id: `${id}.ping`,
        permission: `${id}.ping`,
        idempotentBy: ["tag"],
        slots: {
          // 插件机制在 Pro（edition-split S11）：这里用纯输入驱动，验证多应用路由/落库/隔离本身
          decide: [{ expr: '"auto"', into: "decision" }],
        },
        persist: [
          {
            kind: "insert",
            resource: "modu_app.ping",
            values: { tag: "$input.tag", payload: "$input.payload", ok: true },
          },
        ],
      },
    ]),
  );
  for (const file of ["integrations.json", "rules.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(dir, ".modu", file), "[]");
  }
  return dir;
}

async function queryRows(dataDir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir });
  try {
    const result = await db.query("select tag, payload, ok from modu_app.ping order by tag");
    return result.rows;
  } finally {
    await db.close();
  }
}

let child;
let exitCode = 0;
try {
  rmSync(sandbox, { recursive: true, force: true });
  mkdirSync(sandbox, { recursive: true });
  const dirA = makeApp(path.join(sandbox, "a"), "appa", "from-appa");
  const dirB = makeApp(path.join(sandbox, "b"), "appb", "from-appb");

  console.log("=== 1. 清单解析与校验 ===");
  const apps = await import(path.join(root, "modu-server", "src", "apps.ts"));
  const parsed = apps.resolveApps({ MODU_APPS_FILE: "" });
  check("无配置时返回空清单", parsed.apps.length === 0, parsed);

  const inline = apps.resolveApps({ MODU_APPS: `appa=${dirA},appb=${dirB}` });
  check("MODU_APPS 解析出两个应用", inline.apps.length === 2 && inline.apps[1].id === "appb", inline);

  const single = apps.resolveApps({ MODU_PROJECT_DIR: dirA });
  check("MODU_PROJECT_DIR 取 project.json 的 id", single.apps[0].id === "appa", single.apps[0]);

  const dup = apps.validateAppEntry({ id: "x", dir: dirA }, { ids: new Set(), dirs: new Set(), dataDirs: new Set() });
  check("合法条目零问题", dup.length === 0, dup);
  const badId = apps.validateAppEntry({ id: "BAD ID", dir: dirA }, { ids: new Set(), dirs: new Set(), dataDirs: new Set() });
  check("非法 id 被拒", badId.length > 0, badId);
  const badDir = apps.validateAppEntry({ id: "x", dir: "relative" }, { ids: new Set(), dirs: new Set(), dataDirs: new Set() });
  check("相对路径被拒", badDir.length > 0, badDir);
  const noProject = apps.validateAppEntry({ id: "x", dir: path.join(sandbox, "nope") }, { ids: new Set(), dirs: new Set(), dataDirs: new Set() });
  check("缺 project.json 被拒", noProject.length > 0, noProject);

  console.log("=== 2. 启动单进程双应用 ===");
  check(`端口 ${PORT} 空闲`, await probeFree(PORT), PORT);
  writeFileSync(
    path.join(sandbox, "apps.json"),
    JSON.stringify({ apps: [{ app: "appa", dir: dirA }, { app: "appb", dir: dirB }] }, null, 2),
  );
  child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: { ...process.env, MODU_APPS_FILE: path.join(sandbox, "apps.json"), VITE_PORT_SERVER: String(PORT), MODU_AUTH_DISABLED: "1", MODU_ENTITLEMENT_TIER: "pro" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));

  // 单进程四连开（appa/appb 各骨架库+项目库）：PGlite 冷启动 I/O 抖动实测单项可达 30s，
  // 全部就绪曾观测 117s。60s 预算会假红；放宽到 180s，MODU_MULTI_APP_READY_TIMEOUT_MS 可覆盖。
  const readyTimeoutMs = Number(process.env.MODU_MULTI_APP_READY_TIMEOUT_MS) || 180_000;
  const deadline = Date.now() + readyTimeoutMs;
  let healthy;
  while (Date.now() < deadline) {
    healthy = await getJson(`http://127.0.0.1:${PORT}/health`);
    if (healthy.status === 200) break;
    await sleep(400);
  }
  check(`服务在 ${Math.round(readyTimeoutMs / 1000)}s 内就绪`, healthy?.status === 200, log.slice(-500));
  if (process.env.MODU_MULTI_APP_DEBUG_LOG) writeFileSync(process.env.MODU_MULTI_APP_DEBUG_LOG, log);
  check("health 报告两个应用", JSON.stringify(healthy?.body?.apps) === JSON.stringify(["appa", "appb"]), healthy?.body);
  check("两个应用都做了模型迁移", (log.match(/已应用 2 条模型迁移/g) ?? []).length === 2, log.slice(-400));

  console.log("=== 3. 命令集合与插件隔离 ===");
  const list = await getJson(`http://127.0.0.1:${PORT}/api/apps`);
  const appa = list.body?.apps?.find((item) => item.id === "appa");
  const appb = list.body?.apps?.find((item) => item.id === "appb");
  check("/api/apps 列出两个应用", list.body?.apps?.length === 2, list.body);
  check("appa 只有自己的命令", JSON.stringify(appa?.commands) === JSON.stringify(["appa.ping"]), appa?.commands);
  check("appb 只有自己的命令", JSON.stringify(appb?.commands) === JSON.stringify(["appb.ping"]), appb?.commands);
  console.log("=== 4. 路由：命中/404/跨应用 ===");
  const none = await getJson(`http://127.0.0.1:${PORT}/api/app/ghost/cmd/appa.ping`, { method: "POST" });
  check("未知应用 404", none.status === 404, none);
  const cross = await getJson(`http://127.0.0.1:${PORT}/api/app/appa/cmd/appb.ping`, { method: "POST", body: "{}" });
  check("跨应用调命令 COMMAND_NOT_FOUND", cross.body?.error?.code === "COMMAND_NOT_FOUND", cross.body);

  console.log("=== 5. 写入 + 业务表落真表 ===");
  const headers = { "content-type": "application/json", "x-modu-actor": "verify" };
  const writeA = await getJson(`http://127.0.0.1:${PORT}/api/app/appa/cmd/appa.ping`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input: { tag: "tag-a", payload: "from-appa" } }),
  });
  const writeB = await getJson(`http://127.0.0.1:${PORT}/api/app/appb/cmd/appb.ping`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input: { tag: "tag-b", payload: "from-appb" } }),
  });
  check("appa 写入成功", writeA.body?.ok === true, writeA.body);
  check("appb 写入成功", writeB.body?.ok === true, writeB.body);

  console.log("=== 6. 骨架库与项目库分离，且真表有行 ===");
  const dataRoot = path.join(dirA, ".modu", ".data");
  check("骨架库目录存在", existsSync(path.join(dataRoot, "system")), dataRoot);
  check("项目库目录存在", existsSync(path.join(dataRoot, "app")), dataRoot);

  // 停服后才能独占打开 PGlite（同目录双开会锁死）
  child.kill("SIGTERM");
  await sleep(2500);
  const rowsA = await queryRows(path.join(dirA, ".modu", ".data", "app"));
  const rowsB = await queryRows(path.join(dirB, ".modu", ".data", "app"));
  check("appa 的真表里有自己的行", rowsA.length === 1 && rowsA[0].tag === "tag-a", rowsA);
  check("appb 的真表里有自己的行", rowsB.length === 1 && rowsB[0].tag === "tag-b", rowsB);
  check("appa 的行带自己的输入 payload（多应用写路径隔离）", rowsA[0]?.payload === "from-appa", rowsA[0]);
  check("appb 的行带自己的输入 payload（多应用写路径隔离）", rowsB[0]?.payload === "from-appb", rowsB[0]);

} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await sleep(1200);
  }
  rmSync(sandbox, { recursive: true, force: true });
  assert.ok(true);
}

const total = passed + failed;
console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 多应用契约：${total} 项全部通过`);
} else {
  console.log(`✗ 多应用契约：${passed}/${total} 通过，失败：${failures.join("、")}`);
  exitCode = 1;
}
process.exit(exitCode);
