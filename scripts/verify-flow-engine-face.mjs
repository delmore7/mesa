#!/usr/bin/env node
/**
 * 流程引擎面门禁（contribution-face.md §6 v1）：`node scripts/verify-flow-engine-face.mjs`
 *
 * 验收「按需加载的存在性面」：引擎通过清单 contributes 声明（每应用至多一个）→ 平台登记并
 * 在 /api/apps 暴露；未声明 = 零存在（null）；停用即消失。本批**不改变**出站/回调/对账接线
 * （适配器抽取是后续批次），只把存在性从隐式 env 变成显式声明 + 生命周期。
 *
 * 断言：
 *  1. 合法 flow-engine 声明 → check 绿；能力词表按面（datasource/flow-engine 不混用）；
 *  2. 非法能力词 / datasource 面写引擎词 / 两个 flow-engine 声明 → check 红；
 *  3. 真 serve：/api/apps 暴露 flowEngine（kind/endpoint/capabilities）；停用 → null；
 *     无声明项目 → null（零存在）。
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-flow-engine-face-"));
const SERVE_PORT = 37600 + (process.pid % 180);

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
async function getJson(url) {
  try {
    const response = await fetch(url);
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
function spawnServe(appDir, logSink) {
  const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_APPS_FILE: path.join(sandbox, "apps.json"),
      VITE_PORT_SERVER: String(SERVE_PORT),
      MODU_AUTH_DISABLED: "1",
      MODU_ENTITLEMENT_TIER: "pro",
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
function writeBaseProject(projectDir) {
  const modu = path.join(projectDir, ".modu");
  mkdirSync(path.join(modu, "extensions", "business"), { recursive: true });
  writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: path.basename(projectDir), title: "引擎面自检", defaultRoute: "/" }, null, 2));
  for (const file of ["commands.json", "rules.json", "integrations.json", "machines.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(modu, file), "[]\n");
  }
}
function writeManifest(projectDir, name, value) {
  writeFileSync(path.join(projectDir, ".modu", "extensions", "business", `${name}.json`), JSON.stringify(value, null, 2) + "\n");
}
const ENGINE = { face: "flow-engine", kind: "camunda", title: "Camunda", endpoint: "http://127.0.0.1:8080", capabilities: ["reconcile", "outbox"] };

try {
  const withEngine = path.join(sandbox, "with-engine");
  writeBaseProject(withEngine);
  writeManifest(withEngine, "engine", { version: 1, id: "ext.business.engine", enabled: true, contributes: [ENGINE] });
  check("合法 flow-engine 声明 → check 绿", runCheck(withEngine).code === 0, runCheck(withEngine).out.slice(-300));

  writeManifest(withEngine, "engine", { version: 1, id: "ext.business.engine", enabled: true, contributes: [{ ...ENGINE, capabilities: ["start", "write"] }] });
  const badCap = runCheck(withEngine);
  check("能力词不在该面词表（write）→ check 红", badCap.code !== 0 && badCap.out.includes("PLUGIN_MANIFEST_INVALID"), badCap.out.slice(-300));

  writeManifest(withEngine, "engine", { version: 1, id: "ext.business.engine", enabled: true, contributes: [{ ...ENGINE, face: "datasource" }] });
  const mixedWords = runCheck(withEngine);
  check("datasource 面写引擎词（outbox）→ check 红（逐面词表）", mixedWords.code !== 0 && mixedWords.out.includes("PLUGIN_MANIFEST_INVALID"), mixedWords.out.slice(-300));

  writeManifest(withEngine, "engine", { version: 1, id: "ext.business.engine", enabled: true, contributes: [ENGINE] });
  writeManifest(withEngine, "engine2", { version: 1, id: "ext.business.engine2", enabled: true, contributes: [{ ...ENGINE, kind: "temporal" }] });
  const duplicate = runCheck(withEngine);
  check("每应用两个 flow-engine 声明 → check 红（所有权不明）", duplicate.code !== 0 && duplicate.out.includes("[PLUGIN_CONTRIBUTION_INVALID]"), duplicate.out.slice(-300));
  rmSync(path.join(withEngine, ".modu", "extensions", "business", "engine2.json"), { force: true });

  // 真 serve：声明可见 + 停用即消失
  writeManifest(withEngine, "engine", { version: 1, id: "ext.business.engine", enabled: true, contributes: [ENGINE] });
  writeFileSync(path.join(sandbox, "apps.json"), JSON.stringify({ apps: [{ app: path.basename(withEngine), dir: withEngine }] }, null, 2));
  const logSink = { value: "" };
  serve = spawnServe(withEngine, logSink);
  const apps = await waitFor(async () => {
    const probe = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/apps`);
    return probe.status === 200 ? probe : undefined;
  });
  const engine = apps?.body?.apps?.[0]?.flowEngine ?? null;
  check("serve：/api/apps 暴露 flowEngine（kind/endpoint/capabilities）", engine?.kind === "camunda" && engine?.endpoint === "http://127.0.0.1:8080" && engine?.capabilities?.includes("outbox"), engine);
  check("flowEngine 声明了来源清单（manifestId 可审计）", engine?.manifestId === "ext.business.engine", engine?.manifestId);

  await stop(serve);
  serve = null;
  writeManifest(withEngine, "engine", { version: 1, id: "ext.business.engine", enabled: false, contributes: [ENGINE] });
  serve = spawnServe(withEngine, logSink);
  const appsOff = await waitFor(async () => {
    const probe = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/apps`);
    return probe.status === 200 ? probe : undefined;
  });
  check("停用清单 → flowEngine 消失（null，零存在）", appsOff?.body?.apps?.[0]?.flowEngine === null, appsOff?.body?.apps?.[0]?.flowEngine);

  await stop(serve);
  serve = null;

  // 无声明项目 → null（零存在）
  const plain = path.join(sandbox, "plain");
  writeBaseProject(plain);
  writeFileSync(path.join(sandbox, "apps.json"), JSON.stringify({ apps: [{ app: path.basename(plain), dir: plain }] }, null, 2));
  serve = spawnServe(plain, logSink);
  const appsPlain = await waitFor(async () => {
    const probe = await getJson(`http://127.0.0.1:${SERVE_PORT}/api/apps`);
    return probe.status === 200 ? probe : undefined;
  });
  check("未声明引擎的项目 → flowEngine = null（不启用 = 零存在）", appsPlain?.body?.apps?.[0]?.flowEngine === null, appsPlain?.body?.apps?.[0]?.flowEngine);
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  await stop(serve);
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 流程引擎面契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
