#!/usr/bin/env node
/**
 * binding pack 运行时门禁（P4，按需）：已安装 binding 与当前二进制不匹配时 serve 拒绝启动。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-binding-runtime-"));
const projectDir = path.join(tmp, "demo");
let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`); }
}
function runSync(args) {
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
function startServer(port) {
  return spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "binding-runtime" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
async function waitHealth(base, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) }); if (response.ok) return true; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}
function writeLock(bindings) {
  writeFileSync(path.join(projectDir, ".modu", "packs.lock.json"), JSON.stringify({ version: 1, packs: { "binding.pack": { kind: "binding", bindings, packVersion: "1.0.0", appliedAt: new Date().toISOString(), files: {} } } }, null, 2));
}

try {
  console.log("binding runtime v1");
  await runSync([path.join(root, "scripts/modu.mjs"), "new", "--dir", projectDir, "--id", "demo", "--title", "Binding"]);
  writeLock([{ slot: "material", id: "DataTable" }]);
  const port = await freePort();
  const server = startServer(port);
  const alive = await waitHealth(`http://127.0.0.1:${port}`);
  check("有效 binding + 当前二进制：serve 启动", alive);
  server.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));

  writeLock([{ slot: "material", id: "ThisMaterialDoesNotExist" }]);
  const badPort = await freePort();
  const bad = startServer(badPort);
  let logs = "";
  bad.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  bad.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const code = await new Promise((resolve) => { bad.on("close", resolve); setTimeout(() => { bad.kill("SIGKILL"); resolve(-1); }, 8_000); });
  check("binding 与二进制不匹配：serve 拒启", code !== 0 && logs.includes("PACK_BINDING_NOT_BUILT"), { code, logs: logs.slice(-400) });
} catch (error) {
  failed += 1;
  console.error(`✗ binding runtime 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nbinding runtime v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
