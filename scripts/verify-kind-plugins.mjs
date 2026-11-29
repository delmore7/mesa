#!/usr/bin/env node
/**
 * 外部 kind 契约门禁（contribution-face.md S2/S3）：`node scripts/verify-kind-plugins.mjs`
 *
 * 真 serve + mock Modbus 网关（examples/modbus-kit）。断言：
 *  1. 清单 contributes 登记外部 kind → 数据代理读通（数据来自网关，不是项目库）；
 *  2. 逻辑面插件（afterCommit + ctx.db）读网关派生落库（能力面 + 逻辑面两招同项目）；
 *  3. 停用清单（只改 .modu/ 文件，平台代码零改动）→ 外部 kind 消失 → 数据读显式报错；
 *  4. 清单端点不得含凭据 / kind 不得顶内置（check 层 fail-closed，此处复验）。
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-kind-"));
const GATEWAY_PORT = 37200 + (process.pid % 180);
const SERVE_PORT = 37400 + (process.pid % 180);
const gatewayUrl = `http://127.0.0.1:${GATEWAY_PORT}`;

let passed = 0;
let failed = 0;
const failures = [];
let gateway = null;
let serve = null;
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
async function waitFor(fn, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const verdict = await fn();
    if (verdict) return verdict;
    await sleep(400);
  }
  return undefined;
}
function spawnGateway(dir) {
  const child = spawn(process.execPath, [path.join(dir, "gateway.mjs")], {
    env: { ...process.env, MODBUS_GATEWAY_PORT: String(GATEWAY_PORT), MODU_ENTITLEMENT_TIER: "pro" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", () => undefined);
  return child;
}
function spawnServe(appDir, logSink) {
  const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_APPS_FILE: path.join(sandbox, "apps.json"),
      VITE_PORT_SERVER: String(SERVE_PORT),
      MODU_AUTH_DISABLED: "1",
      MODU_ENTITLEMENT_TIER: "pro",
      MODBUS_GATEWAY_URL: gatewayUrl,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logSink.value += String(chunk)));
  child.stderr.on("data", (chunk) => (logSink.value += String(chunk)));
  return child;
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await sleep(1500);
  if (child.exitCode === null) child.kill("SIGKILL");
}
function runCheck(projectDir) {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", path.join(root, "modu-server/src/cli.ts"), "check", "--project", projectDir], { encoding: "utf8", env: { ...process.env, MODU_ENTITLEMENT_TIER: "pro" } });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}
function rewriteManifest(projectDir, patch) {
  const file = path.join(projectDir, ".modu", "extensions", "business", "modbus-kit.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(manifest, patch);
  if (patch.contributes) manifest.contributes = patch.contributes;
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

try {
  // 0) 复制示例到沙箱（不改仓库示例；端点改成动态端口）
  const projectDir = path.join(sandbox, "modbus-kit");
  cpSync(path.join(root, "examples", "modbus-kit"), projectDir, { recursive: true });
  rewriteManifest(projectDir, {
    contributes: [{ face: "datasource", kind: "modbus", title: "Modbus 网关", endpoint: gatewayUrl, capabilities: ["read", "introspect"] }],
  });
  const checked = runCheck(projectDir);
  check("清单 contributes 合法（check 绿）", checked.code === 0, checked.out.slice(-300));

  // 1) 网关 + serve
  gateway = spawnGateway(projectDir);
  const gatewayReady = await waitFor(async () => {
    const probe = await getJson(`${gatewayUrl}/registers?limit=1`);
    return probe.status === 200 ? probe : undefined;
  });
  check("mock 网关就绪（PostgREST 子集）", Boolean(gatewayReady), gatewayReady);
  writeFileSync(path.join(sandbox, "apps.json"), JSON.stringify({ apps: [{ app: "modbus-kit", dir: projectDir }] }, null, 2));
  const logSink = { value: "" };
  serve = spawnServe(projectDir, logSink);
  const healthy = await waitFor(async () => {
    const probe = await getJson(`http://127.0.0.1:${SERVE_PORT}/health`);
    return probe.status === 200 ? probe : undefined;
  });
  check("服务就绪（外部 kind 表加载后启动）", Boolean(healthy), logSink.value.slice(-400));

  // 2) 数据代理读通：数据来自网关（端点由清单 contributes 兜底）
  const read = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/app/modbus-kit/data/modbus-main/registers?limit=2`, { headers: { "x-modu-actor": "u-op" } });
  check("外部 kind 读通（200）", read.status === 200, read.body);
  const rows = Array.isArray(read.body?.data) ? read.body.data : Array.isArray(read.body) ? read.body : [];
  check("行来自网关（首行 value=42、单位 kWh）", rows.length === 2 && Number(rows[0]?.value) === 42 && rows[0]?.unit === "kWh", rows);

  // 3) 逻辑面：命令 → 插件读网关 → ctx.db 派生落库
  const command = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/app/modbus-kit/cmd/registers.snapshot`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-modu-actor": "u-op" },
    body: JSON.stringify({ input: { key: "snap-1" } }),
  });
  check("快照命令跑通", command.status === 200 || command.status === 201, command.body);

  await stop(serve);
  serve = null;
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir: path.join(projectDir, ".modu", ".data", "app") });
  try {
    const snapshots = await db.query("select addr, value, unit from modu_app.register_snapshots order by addr");
    check("派生落库：插件从网关读到的 3 行写入快照表", snapshots.rows.length === 3 && Number(snapshots.rows[0].value) === 42 && snapshots.rows[2].unit === "V", snapshots.rows);
  } finally {
    await db.close();
  }

  // 4) 停用：只改清单（enabled:false + 清命令引用），外部 kind 消失 → 显式报错
  rewriteManifest(projectDir, { enabled: false });
  writeFileSync(path.join(projectDir, ".modu", "commands.json"), "[]\n");
  serve = spawnServe(projectDir, logSink);
  const healthy2 = await waitFor(async () => {
    const probe = await getJson(`http://127.0.0.1:${SERVE_PORT}/health`);
    return probe.status === 200 ? probe : undefined;
  });
  check("停用后服务仍可启动（插件清单关闭）", Boolean(healthy2), logSink.value.slice(-400));
  const disabledRead = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/app/modbus-kit/data/modbus-main/registers`, { headers: { "x-modu-actor": "u-op" } });
  check(
    "停用后外部 kind 消失：数据读显式报错（kind 不在已注册外部表）",
    disabledRead.status === 400 && String(JSON.stringify(disabledRead.body)).includes("modbus"),
    disabledRead.body,
  );

  // 5) fail-closed 复验：端点带凭据 / kind 顶内置 → check 红
  rewriteManifest(projectDir, {
    enabled: true,
    contributes: [{ face: "datasource", kind: "modbus", endpoint: "http://user:pass@127.0.0.1:8610", capabilities: ["read"] }],
  });
  const credentials = runCheck(projectDir);
  check("端点含凭据 → check 红", credentials.code !== 0 && credentials.out.includes("PLUGIN_MANIFEST_INVALID"), credentials.out.slice(-300));
  rewriteManifest(projectDir, {
    contributes: [{ face: "datasource", kind: "pglite", endpoint: gatewayUrl, capabilities: ["read"] }],
  });
  const builtinClash = runCheck(projectDir);
  check("kind 顶内置 → check 红", builtinClash.code !== 0 && builtinClash.out.includes("PLUGIN_MANIFEST_INVALID"), builtinClash.out.slice(-300));
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stop(serve);
  await stop(gateway);
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 外部 kind 契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
