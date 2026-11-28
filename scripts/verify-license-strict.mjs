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
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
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
