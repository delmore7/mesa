#!/usr/bin/env node
/**
 * 项目插件端到端门禁（L160）：`node scripts/verify-plugin-e2e.mjs`
 *
 * 为什么必须独立一条：插件能力此前的门禁全在「装载器/校验器」层（verify:programmability
 * 扫目录、verify:logic 进程内注册），没有一条真的把 `.modu/scripts` 里的代码交给 serve、
 * 再经 HTTP 跑一次命令。缺这条时，三类事故都能全绿通过：
 *   ① 启动期没加载（只注册了校验器）→ 命令运行期 PLUGIN_NOT_FOUND；
 *   ② 重启后丢失（内存注册表/热重载误判）→ 第一次调度才发现；
 *   ③ 坏插件不 fail-closed（启动照常，第一次调用 500）。
 *
 * 断言：
 *   E1 serve 启动 → /health 报出插件（名字/api/scope）
 *   E2 POST /api/cmd → 插件执行（with→ctx.args、patch.derived、patch.decision 落库）
 *   E3 杀进程重启 → 同一命令仍可执行（启动期加载，不靠上一次进程的内存）
 *   E4 `modu test` 也加载同一份插件（含 {plugin} 的命令用例不再 PLUGIN_NOT_FOUND）
 *   E5 坏了就拒绝启动（fail-closed，stderr 点名文件/错误码）
 *
 * 零外网：只碰 127.0.0.1 与临时目录。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-plugin-e2e-"));
const projectDir = path.join(sandbox, "proj");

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(0));
    server.once("listening", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
    server.listen(0, "127.0.0.1");
  });
}

async function getJson(url, init) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), ...init });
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

const GOOD_PLUGIN = `export const surface = "server";

export default async function probe(ctx) {
  return {
    patch: {
      derived: { n: Number(ctx.args.n) * 2 },
      decision: { allow: true, value: "auto" },
    },
  };
}
`;

function writeProject() {
  const modu = path.join(projectDir, ".modu");
  mkdirSync(path.join(modu, "scripts"), { recursive: true });
  mkdirSync(path.join(modu, "extensions", "business"), { recursive: true });
  mkdirSync(path.join(modu, "tests", "commands"), { recursive: true });
  writeFileSync(
    path.join(modu, "project.json"),
    JSON.stringify({ version: 1, id: "plugin-e2e", title: "插件端到端", auth: "none", defaultRoute: "/" }, null, 2),
  );
  writeFileSync(
    path.join(modu, "models.json"),
    JSON.stringify(
      [
        {
          version: 1,
          id: "probe_row",
          table: "probe_row",
          title: "插件探针",
          columns: [
            { name: "k", type: "string", required: true },
            { name: "n", type: "number" },
            { name: "decision", type: "string" },
          ],
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(modu, "commands.json"),
    JSON.stringify(
      [
        {
          id: "probe.hello",
          permission: null,
          idempotentBy: ["k"],
          slots: { compute: [{ plugin: "probe", with: { n: "$input.n" } }], decide: [{ plugin: "probe-decide" }] },
          persist: [
            {
              kind: "insert",
              resource: "modu_app.probe_row",
              values: { k: "$input.k", n: "$derived.n", decision: "$decision" },
            },
          ],
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(path.join(modu, "scripts", "probe.js"), GOOD_PLUGIN);
  writeFileSync(
    path.join(modu, "scripts", "probe-decide.js"),
    'export const surface = "server";\nexport default async () => ({ patch: { decision: { allow: true, value: "auto" } } });\n',
  );
  writeFileSync(
    path.join(modu, "extensions", "business", "e2e-probe.json"),
    JSON.stringify({ version: 1, id: "e2e.probe", enabled: true, plugins: ["probe", "probe-decide"] }, null, 2),
  );
  writeFileSync(
    path.join(modu, "tests", "commands", "probe.hello.test.json"),
    JSON.stringify(
      {
        target: { kind: "command", id: "probe.hello" },
        tier: "④",
        cases: [
          {
            name: "插件 with→ctx.args、patch.derived/decision 落库",
            input: { k: "e2e-1", n: 21 },
            expect: {
              ok: true,
              store: { "modu_app.probe_row": [{ k: "e2e-1", n: 42, decision: "auto" }] },
            },
          },
        ],
      },
      null,
      2,
    ),
  );
}

function spawnServe(port) {
  const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_ENTITLEMENT_TIER: "pro" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  return { child, output: () => ({ stdout, stderr }) };
}

async function waitHealthy(port, timeoutMs = 30000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const health = await getJson(`http://127.0.0.1:${port}/health`);
    if (health.status === 200 && health.body?.ok === true) return health.body;
    await sleep(250);
  }
  return null;
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const startedAt = Date.now();
  while (child.exitCode === null && Date.now() - startedAt < 10000) await sleep(100);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function waitExit(child, timeoutMs = 30000) {
  const startedAt = Date.now();
  while (child.exitCode === null && Date.now() - startedAt < timeoutMs) await sleep(100);
  return child.exitCode;
}

writeProject();

let serve = null;
try {
  // ---- E1/E2：启动加载 + HTTP 调用 ----
  const port = await freePort();
  serve = spawnServe(port);
  const health = await waitHealthy(port);
  check("E1 serve 启动：/health 报出插件（名字/api/scope）", Boolean(health), serve.output());
  check(
    "E1 /health.pluginDetails：probe api=1 scope=business",
    Array.isArray(health?.pluginDetails) &&
      health.pluginDetails.some((item) => item.name === "probe" && item.api === 1 && item.scope === "business"),
    health?.pluginDetails,
  );

  const first = await getJson(`http://127.0.0.1:${port}/api/cmd/probe.hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { k: "e2e-1", n: 21 } }),
  });
  check(
    "E2 POST /api/cmd：插件 with→ctx.args、patch.derived 生效（n=42）",
    first.status === 200 && first.body?.ok === true && first.body?.data?.derived?.n === 42,
    first,
  );
  check(
    "E2 插件 patch.decision 进 $decision 并落库（decision=auto）",
    first.body?.data?.patches?.[0]?.values?.decision === "auto",
    first.body?.data?.patches,
  );

  // ---- E3：重启后仍加载（不是上一次进程的内存残留） ----
  await stop(serve.child);
  serve = spawnServe(port);
  const health2 = await waitHealthy(port);
  check("E3 重启后 serve 正常起来", Boolean(health2), serve.output());
  const second = await getJson(`http://127.0.0.1:${port}/api/cmd/probe.hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: { k: "e2e-2", n: 5 } }),
  });
  check(
    "E3 重启后同一命令仍可用（启动期加载）",
    second.status === 200 && second.body?.ok === true && second.body?.data?.derived?.n === 10,
    second,
  );
  await stop(serve.child);
  serve = null;

  // ---- E4：modu test 走同一个加载器 ----
  const testRun = spawn(process.execPath, ["--no-warnings", path.join(root, "scripts", "modu.mjs"), "test", projectDir, "--json"], {
    env: { ...process.env, MODU_ENTITLEMENT_TIER: "pro" },
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let testOut = "";
  let testErr = "";
  testRun.stdout.on("data", (chunk) => (testOut += String(chunk)));
  testRun.stderr.on("data", (chunk) => (testErr += String(chunk)));
  const testCode = await waitExit(testRun, 60000);
  let testPayload = null;
  try {
    testPayload = JSON.parse(testOut);
  } catch {
    testPayload = null;
  }
  check(
    "E4 modu test：含 {plugin} 的命令用例能跑（不再 PLUGIN_NOT_FOUND）",
    testCode === 0 && testPayload?.ok === true && testPayload?.files?.[0]?.cases?.[0]?.pass === true,
    { testCode, testPayload: testPayload ?? { stdout: testOut.slice(-400), stderr: testErr.slice(-400) } },
  );

  // ---- E5：坏插件拒绝启动（fail-closed） ----
  writeFileSync(path.join(projectDir, ".modu", "scripts", "probe.js"), 'export const surface = "server";\nexport default (\n');
  const broken = spawnServe(port);
  const brokenCode = await waitExit(broken.child, 30000);
  const brokenOutput = broken.output();
  check(
    "E5 坏插件 → serve 拒绝启动（非零退出，stderr 点名 PLUGIN_LOAD_FAILED）",
    brokenCode !== 0 && /PLUGIN_LOAD_FAILED|插件加载失败/.test(brokenOutput.stderr + brokenOutput.stdout),
    { brokenCode, output: `${brokenOutput.stdout.slice(-300)}${brokenOutput.stderr.slice(-300)}` },
  );
  await stop(broken.child);

  // 还原（便于人工复跑）
  writeFileSync(path.join(projectDir, ".modu", "scripts", "probe.js"), GOOD_PLUGIN);
} finally {
  if (serve) await stop(serve.child);
  rmSync(sandbox, { recursive: true, force: true });
}

console.log("\n────────────────────────────────────────────");
if (failed > 0) {
  console.log(`✗ 插件端到端：${passed} 通过 / ${failed} 失败`);
  for (const failure of failures) console.log(`   - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`✓ 插件端到端：${passed} 项全部通过`);
}
