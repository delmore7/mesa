#!/usr/bin/env node
/**
 * license 严格模式验收（P5，按需）：Ed25519 有效 license 放行；无效/过期在 MODU_LICENSE_STRICT=1 下拒绝启动。
 */
import { createServer } from "node:net";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-license-"));
const projectDir = path.join(tmp, "demo");
const licenseFile = path.join(tmp, "demo.license");
let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`); }
}
function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.on("close", (code) => resolve({ code, output }));
  });
}
async function freePort() {
  return await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      const port = typeof address === "object" && address ? address.port : 0;
      socket.close(() => resolve(port));
    });
    socket.on("error", reject);
  });
}
function startServer(port, env) {
  return spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, ...env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
async function waitHealth(base, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (response.ok) return await response.json();
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

try {
  console.log("license strict v1");
  await run([path.join(root, "scripts/modu.mjs"), "new", projectDir, "--id", "demo", "--title", "Demo"]);
  const native = await import("@modu/native");
  const keys = native.licenseKeypairGenerate();
  const valid = native.licenseSign(JSON.stringify({ customer: "clean-room", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }), keys.privateKey);
  writeFileSync(licenseFile, valid);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { MODU_LICENSE_FILE: licenseFile, MODU_LICENSE_PUBLIC_KEY: keys.publicKey, MODU_LICENSE_STRICT: "1", MODU_JWT_SECRET: "license-test" };
  const server = startServer(port, env);
  let logs = "";
  server.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  server.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const health = await waitHealth(base);
  check("有效 license + STRICT：服务启动", health?.ok === true, { health, logs: logs.slice(-300) });
  check("启动日志报告 license 客户", logs.includes("license 有效") && logs.includes("clean-room"), logs.slice(-300));
  server.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (!server.killed) server.kill("SIGKILL");

  // 安装位：install → 不带参数 verify → status → 覆盖保护 → uninstall
  {
    const cli = path.join(root, "modu-server", "src", "cli.ts");
    const installDir = path.join(tmp, "license-home");
    const installEnv = { MODU_LICENSE_DIR: installDir };
    const mlic = path.join(tmp, "clean-room.mlic");
    writeFileSync(mlic, JSON.stringify({ schema: "mesa-license/1", license: valid, publicKey: keys.publicKey }));
    const install = await run([cli, "license", "install", mlic, "--json"], installEnv);
    check("license install：写入安装位", install.code === 0 && existsSync(path.join(installDir, "license.txt")), install.output.slice(0, 300));

    const noArg = await run([cli, "license", "verify", "--json"], installEnv);
    check("license verify 不带参数：读安装位并有效", noArg.code === 0 && JSON.parse(noArg.output).customer === "clean-room", noArg.output.slice(0, 300));

    const status = await run([cli, "license", "status", "--json"], installEnv);
    const statusJson = (() => { try { return JSON.parse(status.output); } catch { return undefined; } })();
    check("license status：已安装且有效", status.code === 0 && statusJson?.installed === true && statusJson?.ok === true, status.output.slice(0, 300));

    // 另一张 license 不带 --force 必须被拒，且不破坏已装的那张
    const other = native.licenseSign(JSON.stringify({ customer: "other", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }), keys.privateKey);
    const otherMlic = path.join(tmp, "other.mlic");
    writeFileSync(otherMlic, JSON.stringify({ schema: "mesa-license/1", license: other, publicKey: keys.publicKey }));
    const refused = await run([cli, "license", "install", otherMlic], installEnv);
    const stillMine = await run([cli, "license", "verify", "--json"], installEnv);
    check("换一张不带 --force：拒绝覆盖且原 license 完好", refused.code === 1 && JSON.parse(stillMine.output).customer === "clean-room", `${refused.output}${stillMine.output}`.slice(0, 400));

    const forced = await run([cli, "license", "install", otherMlic, "--force"], installEnv);
    check("--force：允许覆盖", forced.code === 0, forced.output.slice(0, 300));

    const removed = await run([cli, "license", "uninstall"], installEnv);
    const gone = await run([cli, "license", "status"], installEnv);
    check("uninstall：删干净且 status 报未安装", removed.code === 0 && gone.code === 1 && !existsSync(path.join(installDir, "license.txt")), `${removed.output}${gone.output}`.slice(0, 300));
  }

  writeFileSync(licenseFile, "not-a-license");
  const badPort = await freePort();
  const bad = startServer(badPort, { ...env });
  let badLogs = "";
  bad.stdout.on("data", (chunk) => { badLogs += chunk.toString(); });
  bad.stderr.on("data", (chunk) => { badLogs += chunk.toString(); });
  const code = await new Promise((resolve) => { bad.on("close", resolve); setTimeout(() => { bad.kill("SIGKILL"); resolve(-1); }, 8_000); });
  check("无效 license + STRICT：拒绝启动", code !== 0 && badLogs.includes("license 无效"), { code, logs: badLogs.slice(-400) });
} catch (error) {
  failed += 1;
  console.error(`✗ license strict 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nlicense strict v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
