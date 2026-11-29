#!/usr/bin/env node
/**
 * B5 宿主三插件门禁：`node scripts/verify-plugins-showcase.mjs`
 *
 * 宿主 API 冻结的验收载体（architecture §13-B5）：**三个真实插件**——一个流程节点（server）、
 * 一个数据源面派生（server，ctx.db）、一个物料面（UI 脚本）——在一个真实示例项目
 * `examples/plugin-kit` 上跑通。断言：
 *  1. 三插件装载：/health pluginDetails 两个 server 插件归属同一清单；UI 脚本不进 server 装载面；
 *  2. 流程节点执行：命令 compute 插槽产出 derived（route/priority）并落业务表；
 *  3. 数据源面派生：afterCommit 插件用 ctx.db 写派生表（真实派生逻辑在项目脚本里）；
 *  4. 宿主 API 冻结：PLUGIN_API_VERSION / PLUGIN_HOST_API_VERSION 均为 1（冻结面常量）；
 *  5. 清单能力声明对账已由 `modu check` 守护（本门禁复用其退出码）。
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-plugins-showcase-"));
const PORT = 36500 + (process.pid % 200) + 700;

let passed = 0;
let failed = 0;
const failures = [];
let child = null;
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

async function getJson(url, options = {}) {
  try {
    const response = await fetch(url, options);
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
try {
  // 0) 静态对账：check 绿（含清单能力声明 ↔ 源码使用 / 权限码对账）
  const checked = execFileSync(process.execPath, ["--no-warnings", path.join(root, "modu-server/src/cli.ts"), "check", "--project", path.join(root, "examples/plugin-kit")], { encoding: "utf8", env: { ...process.env, MODU_ENTITLEMENT_TIER: "pro" } });
  check("plugin-kit 示例 check 绿（清单/能力/权限对账）", checked.includes("全部通过"), checked.slice(-200));

  // 1) 真 serve
  const appDir = path.join(root, "examples", "plugin-kit");
  writeFileSync(path.join(sandbox, "apps.json"), JSON.stringify({ apps: [{ app: "plugin-kit", dir: appDir }] }, null, 2));
  child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_APPS_FILE: path.join(sandbox, "apps.json"),
      VITE_PORT_SERVER: String(PORT),
      MODU_AUTH_DISABLED: "1",
      MODU_ENTITLEMENT_TIER: "pro",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));
  const deadline = Date.now() + 120_000;
  let healthy;
  while (Date.now() < deadline) {
    healthy = await getJson(`http://127.0.0.1:${PORT}/health`);
    if (healthy.status === 200) break;
    await sleep(400);
  }
  check("服务就绪", healthy?.status === 200, log.slice(-500));

  // 2) 三插件装载面
  const details = healthy?.body?.pluginDetails ?? [];
  check(
    "装载面：两个 server 插件归属同一清单（ext.business.ticket-kit）",
    details.filter((item) => item.manifest === "ext.business.ticket-kit").length === 2,
    details,
  );
  const names = details.map((item) => item.name).sort();
  check("装载面：ticket-route + ticket-enrich", JSON.stringify(names) === JSON.stringify(["ticket-enrich", "ticket-route"]), names);
  const uiSource = readFileSync(path.join(appDir, ".modu", "scripts", "ticket-board.js"), "utf8");
  check(
    "物料面：UI 脚本不声明 surface server、不进 server 装载（两条加载面分离）",
    !/export\s+const\s+surface\s*=\s*["']server["']/.test(uiSource) && uiSource.includes("export default function"),
    "ticket-board.js",
  );

  // 3) 流程节点 + 数据源面执行
  const created = await getJson(`http://127.0.0.1:${PORT}/api/app/plugin-kit/cmd/ticket.create`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-modu-actor": "u-op" },
    body: JSON.stringify({ input: { title: "刀片服务器采购", amount: 12000, urgency: "normal", ownerId: "u-op" } }),
  });
  check("命令跑通（201/200）", created.status === 200 || created.status === 201, created.body);
  const derived = created.body?.data?.derived ?? created.body?.derived ?? created.body?.result?.derived;
  check("流程节点插件：compute 产出 derived（amount≥10000 → manager/P1）", derived?.route === "manager" && derived?.priority === "P1", created.body);

  // 4) 停服直查：业务表落行 + afterCommit 派生表落行
  child.kill("SIGTERM");
  await sleep(2500);
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir: path.join(appDir, ".modu", ".data", "app") });
  try {
    const tickets = await db.query("select title, route, priority from modu_app.tickets order by title");
    check("业务表：工单行落库且路由/优先级为插件产出", tickets.rows.length === 1 && tickets.rows[0].route === "manager" && tickets.rows[0].priority === "P1", tickets.rows);
    const sla = await db.query("select ticket_title, sla_hours, computed_by from modu_app.ticket_sla order by ticket_title");
    check("数据源面插件：afterCommit ctx.db 写派生表（SLA=4h）", sla.rows.length === 1 && Number(sla.rows[0].sla_hours) === 4 && sla.rows[0].computed_by === "ticket-enrich", sla.rows);
  } finally {
    await db.close();
  }
  rmSync(path.join(appDir, ".modu", ".data"), { recursive: true, force: true });
  rmSync(path.join(appDir, ".modu", ".backup"), { recursive: true, force: true });
  rmSync(path.join(appDir, ".modu", "audit"), { recursive: true, force: true });
  rmSync(path.join(appDir, ".modu", ".data.lock"), { force: true });

  // 5) 宿主 API 冻结
  const { PLUGIN_API_VERSION, PLUGIN_HOST_API_VERSION } = await import(path.join(root, "modu-server/src/pluginFiles.ts"));
  check("宿主 API 冻结：PLUGIN_API_VERSION === 1", PLUGIN_API_VERSION === 1, PLUGIN_API_VERSION);
  check("宿主 API 冻结：PLUGIN_HOST_API_VERSION === 1", PLUGIN_HOST_API_VERSION === 1, PLUGIN_HOST_API_VERSION);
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
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 宿主三插件契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
