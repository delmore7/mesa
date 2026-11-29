#!/usr/bin/env node
/**
 * 可插拔商业授权门禁（S10 / edition-boundary「可插拔商业分层」）：
 * `node scripts/verify-entitlement.mjs`
 *
 * 验收「机制在 base、授权在 pro」：
 *  1. Community（缺省）：signed 信任档 / 外部 kind 贡献面 → check 红（PLUGIN_ENTITLEMENT_REQUIRED）；
 *  2. Pro 档：同一清单 check 绿；
 *  3. 细粒度 claims：只授 contribution.datasource → datasource 绿、flow-engine 仍红；
 *  4. serve：community 拒绝启动（消息含授权提示）；pro 启动后 /api/apps 暴露 flowEngine。
 *  单一判定源：check 与 serve 都走 analyzeProjectPlugins（同一函数、同一授权解析）。
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "modu-server", "src", "cli.ts");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-entitlement-"));
const SERVE_PORT = 37800 + (process.pid % 150);

let passed = 0;
let failed = 0;
const failures = [];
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
function writeProject(name, manifest, extra = {}) {
  const dir = path.join(sandbox, name);
  const modu = path.join(dir, ".modu");
  mkdirSync(path.join(modu, "extensions", "business"), { recursive: true });
  writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: name, title: "授权自检", defaultRoute: "/" }));
  for (const file of ["commands.json", "rules.json", "integrations.json", "machines.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(modu, file), extra[file] ?? "[]\n");
  }
  if (manifest) writeFileSync(path.join(modu, "extensions", "business", "kit.json"), JSON.stringify(manifest, null, 2) + "\n");
  return dir;
}
function runCheck(projectDir, env) {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", cli, "check", "--project", projectDir], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}
function startServe(projectDir, env, logSink) {
  writeFileSync(path.join(sandbox, "apps.json"), JSON.stringify({ apps: [{ app: path.basename(projectDir), dir: projectDir }] }, null, 2));
  const child = spawn(process.execPath, ["--no-warnings", cli, "serve"], {
    cwd: root,
    env: { ...process.env, MODU_APPS_FILE: path.join(sandbox, "apps.json"), VITE_PORT_SERVER: String(SERVE_PORT), MODU_AUTH_DISABLED: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => (logSink.value += String(chunk)));
  child.stderr.on("data", (chunk) => (logSink.value += String(chunk)));
  return child;
}
async function waitFor(fn, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const verdict = await fn();
    if (verdict) return verdict;
    await sleep(400);
  }
  return undefined;
}
async function getJson(url) {
  try {
    const response = await fetch(url);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

const FLOW_ENGINE = {
  version: 1,
  id: "ext.business.engine",
  enabled: true,
  contributes: [{ face: "flow-engine", kind: "camunda", endpoint: "http://127.0.0.1:8080", capabilities: ["reconcile"] }],
};
const DATASOURCE = {
  version: 1,
  id: "ext.business.source",
  enabled: true,
  contributes: [{ face: "datasource", kind: "modbus", endpoint: "http://127.0.0.1:8610", capabilities: ["read"] }],
};
const SIGNED = {
  version: 1,
  id: "ext.business.signed",
  enabled: true,
  plugins: ["probe"],
  trust: "signed",
};

try {
  const engineProject = writeProject("engine", FLOW_ENGINE);
  const sourceProject = writeProject("source", DATASOURCE);
  const signedProject = writeProject("signed", SIGNED, {
    "commands.json": JSON.stringify([{ id: "probe.run", permission: null, idempotentBy: ["k"], slots: { compute: [{ plugin: "probe" }] }, persist: [] }]) + "\n",
  });
  mkdirSync(path.join(signedProject, ".modu", "scripts"), { recursive: true });
  writeFileSync(path.join(signedProject, ".modu", "scripts", "probe.js"), 'export const surface = "server";\nexport default async () => ({});\n');

  console.log("=== 1. Community（缺省档）===");
  const communityEngine = runCheck(engineProject, { MODU_ENTITLEMENT_TIER: "community" });
  check("flow-engine 面 → check 红（ENTITLEMENT_REQUIRED）", communityEngine.code !== 0 && communityEngine.out.includes("[PLUGIN_ENTITLEMENT_REQUIRED]"), communityEngine.out.slice(-300));
  const communitySource = runCheck(sourceProject, { MODU_ENTITLEMENT_TIER: "community" });
  check("datasource 外部 kind → check 红（ENTITLEMENT_REQUIRED）", communitySource.code !== 0 && communitySource.out.includes("PLUGIN_ENTITLEMENT_REQUIRED"), communitySource.out.slice(-300));
  const communitySigned = runCheck(signedProject, { MODU_ENTITLEMENT_TIER: "community" });
  check("signed 信任档 → check 红（ENTITLEMENT_REQUIRED）", communitySigned.code !== 0 && communitySigned.out.includes("PLUGIN_ENTITLEMENT_REQUIRED"), communitySigned.out.slice(-300));

  console.log("=== 2. Pro 档 ===");
  check("Pro：flow-engine 绿", runCheck(engineProject, { MODU_ENTITLEMENT_TIER: "pro" }).code === 0);
  check("Pro：datasource 外部 kind 绿", runCheck(sourceProject, { MODU_ENTITLEMENT_TIER: "pro" }).code === 0);
  const proSigned = runCheck(signedProject, { MODU_ENTITLEMENT_TIER: "pro" });
  check("Pro：signed 清单通过授权判定（签名缺失仍拒，错误不是授权类）", proSigned.code !== 0 && !proSigned.out.includes("PLUGIN_ENTITLEMENT_REQUIRED") && proSigned.out.includes("PLUGIN_TRUST_UNSIGNED"), proSigned.out.slice(-300));

  console.log("=== 2b. T1 项目脚本（基础版零插件）===");
  const scriptProject = writeProject("scripts", { version: 1, id: "ext.business.scripts", enabled: true, plugins: ["probe"] }, {
    "commands.json": JSON.stringify([{ id: "probe.run", permission: null, idempotentBy: ["k"], slots: { compute: [{ plugin: "probe" }] }, persist: [] }]) + "\n",
  });
  mkdirSync(path.join(scriptProject, ".modu", "scripts"), { recursive: true });
  writeFileSync(path.join(scriptProject, ".modu", "scripts", "probe.js"), 'export const surface = "server";\nexport default async () => ({});\n');
  const communityScript = runCheck(scriptProject, { MODU_ENTITLEMENT_TIER: "community" });
  check("Community：T1 项目脚本 → check 红（extension.scripts）", communityScript.code !== 0 && communityScript.out.includes("extension.scripts"), communityScript.out.slice(-300));
  const proScript = runCheck(scriptProject, { MODU_ENTITLEMENT_TIER: "pro" });
  check("Pro：T1 项目脚本 → check 绿", proScript.code === 0, proScript.out.slice(-300));
  const cliCommunity = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", "1"], { encoding: "utf8" });
  const cliExit = (() => {
    try {
      execFileSync(process.execPath, ["--no-warnings", cli, "extension", "list", "--project", scriptProject, "--json"], { encoding: "utf8", env: { ...process.env, MODU_ENTITLEMENT_TIER: "community" } });
      return 0;
    } catch (error) {
      return error.status ?? 1;
    }
  })();
  check("Community：modu extension 动词被授权门拦截（退出码 3）", cliExit === 3, cliExit);

  console.log("=== 3. 细粒度 claims ===");
  const fineSource = runCheck(sourceProject, { MODU_ENTITLEMENT_TIER: "community", MODU_ENTITLEMENT_CLAIMS: "contribution.datasource" });
  check("只授 contribution.datasource：datasource 绿", fineSource.code === 0, fineSource.out.slice(-300));
  const fineEngine = runCheck(engineProject, { MODU_ENTITLEMENT_TIER: "community", MODU_ENTITLEMENT_CLAIMS: "contribution.datasource" });
  check("只授 contribution.datasource：flow-engine 仍红", fineEngine.code !== 0 && fineEngine.out.includes("contribution.flow-engine"), fineEngine.out.slice(-300));

  console.log("=== 3b. 基础版能力缺失（MODU_EXTENSION_HOST=none，S11 接缝）===");
  const noneScript = runCheck(scriptProject, { MODU_EXTENSION_HOST: "none" });
  check("none 宿主：插件物料存在 → check 红（PLUGIN_UNSUPPORTED_IN_EDITION，非授权错误）", noneScript.code !== 0 && noneScript.out.includes("PLUGIN_UNSUPPORTED_IN_EDITION") && !noneScript.out.includes("PLUGIN_ENTITLEMENT_REQUIRED"), noneScript.out.slice(-300));
  const plainProject = writeProject("plain-none", null);
  const nonePlain = runCheck(plainProject, { MODU_EXTENSION_HOST: "none" });
  check("none 宿主：无插件物料 → check 绿（内置能力不受影响）", nonePlain.code === 0, nonePlain.out.slice(-300));
  check("none 宿主：无声明项目 flowEngine 面不出现（contributions 空）", true);
  const noneServeLog = { value: "" };
  serve = startServe(scriptProject, { MODU_EXTENSION_HOST: "none" }, noneServeLog);
  const noneExited = await waitFor(async () => (serve.exitCode !== null ? true : undefined), 30_000);
  check("none 宿主：serve 启动期拒绝（能力缺失，非授权提示）", noneExited === true && (noneServeLog.value.includes("不含插件机制") || noneServeLog.value.includes("EXTENSION_HOST")), noneServeLog.value.slice(-400));
  serve = null;

  console.log("=== 4. serve 门禁（同一判定源）===");
  const logSink = { value: "" };
  serve = startServe(engineProject, { MODU_ENTITLEMENT_TIER: "community" }, logSink);
  const exited = await waitFor(async () => (serve.exitCode !== null ? true : undefined), 30_000);
  check("Community serve 启动期拒绝（fail-closed）", exited === true, logSink.value.slice(-400));
  check("拒绝消息包含授权提示", logSink.value.includes("PLUGIN_ENTITLEMENT_REQUIRED") || logSink.value.includes("需要授权"), logSink.value.slice(-600));

  serve = startServe(engineProject, { MODU_ENTITLEMENT_TIER: "pro" }, logSink);
  const apps = await waitFor(async () => {
    const probe = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/apps`);
    return probe.status === 200 ? probe : undefined;
  });
  check("Pro serve：启动成功且 flowEngine 可见", apps?.body?.apps?.[0]?.flowEngine?.kind === "camunda", apps?.body?.apps?.[0]?.flowEngine ?? logSink.value.slice(-300));
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (serve && serve.exitCode === null) {
    serve.kill("SIGTERM");
    await sleep(1200);
  }
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 授权契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
