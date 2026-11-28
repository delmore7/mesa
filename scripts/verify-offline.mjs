#!/usr/bin/env node
/**
 * 离线包验收（P5，按需）：把已构建的主/ MCP 二进制打成 tar.gz，解压后不依赖仓库跑 new/serve。
 * 前置：npm run build:binary（dist/bin 产物）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { createServer as createNetServer } from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-offline-"));
const platform = `${process.platform}-${process.arch}`;
const bin = path.join(root, "modu-server", "dist", "bin", `modu-${platform}`);
const mcp = path.join(root, "modu-server", "dist", "bin", `modu-mcp-${platform}`);
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`); }
}
function run(file, args, options = {}) {
  return execFileSync(file, args, { cwd: options.cwd ?? root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
async function freePort() {
  return await new Promise((resolve, reject) => {
    const socket = createNetServer();
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      const port = typeof address === "object" && address ? address.port : 0;
      socket.close(() => resolve(port));
    });
    socket.on("error", reject);
  });
}
async function waitHealth(base) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (response.ok) return await response.json();
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return undefined;
}

try {
  console.log(`offline bundle v1 (${platform})`);
  if (!existsSync(bin) || !existsSync(mcp)) {
    throw new Error(`缺少 ${bin} / ${mcp}：先跑 npm run build:binary`);
  }
  const bundleDir = path.join(tmp, "bundle");
  execFileSync("mkdir", ["-p", bundleDir]);
  run("cp", [bin, path.join(bundleDir, "modu")]);
  run("cp", [mcp, path.join(bundleDir, "modu-mcp")]);
  run("cp", [path.join(root, "LICENSE"), path.join(bundleDir, "LICENSE")]);
  const archive = path.join(tmp, "modu-offline.tar.gz");
  run("tar", ["-czf", archive, "-C", bundleDir, "."]);
  check("离线包：tar.gz 生成", existsSync(archive) && archive.endsWith(".tar.gz"));

  const install = path.join(tmp, "install");
  execFileSync("mkdir", ["-p", install]);
  run("tar", ["-xzf", archive, "-C", install]);
  check("离线包：解压得到 modu/modu-mcp", existsSync(path.join(install, "modu")) && existsSync(path.join(install, "modu-mcp")));

  const project = path.join(tmp, "demo");
  const newResult = run(path.join(install, "modu"), ["new", "--dir", project, "--id", "demo", "--title", "Offline"]);
  check("解压后的 modu new：生成工程", existsSync(path.join(project, ".modu", "project.json")), newResult.slice(-300));

  const port = await freePort();
  const server = spawn(path.join(install, "modu"), ["serve", "--project", project], {
    env: { ...process.env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off", MODU_JWT_SECRET: "offline-test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  server.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  server.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const health = await waitHealth(`http://127.0.0.1:${port}`);
  check("解压后的 modu serve：/health 就绪", health?.ok === true && health.appId === "demo", { health, logs: logs.slice(-300) });
  server.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (!server.killed) server.kill("SIGKILL");
} catch (error) {
  failed += 1;
  console.error(`✗ offline bundle 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\noffline bundle v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
