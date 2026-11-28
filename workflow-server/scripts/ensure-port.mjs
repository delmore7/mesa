#!/usr/bin/env node
/**
 * 端口占用检测：若目标端口被本项目的 node/vite 进程占用则 kill，否则报错退出。
 * 用法: node scripts/ensure-port.mjs <port> [project-keyword]
 *   project-keyword 用于匹配占用进程的命令行（默认取当前目录名）。
 */
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, basename } from "node:path";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) {
  console.error(`[ensure-port] 无效端口: ${process.argv[2]}`);
  process.exit(1);
}

const root = resolve(new URL("..", import.meta.url).pathname);
const keyword = process.argv[3] ?? basename(root);

function lsofPids(p) {
  try {
    const out = execSync(`lsof -nP -iTCP:${p} -sTCP:LISTEN -t 2>/dev/null`, {
      encoding: "utf8",
    }).trim();
    return out ? out.split(/\s+/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function pidCmd(pid) {
  // lsof -F c 输出形如 "p<PID>\nc<COMMAND>"，取 c 开头行
  try {
    const out = execSync(`lsof -p ${pid} -F c 2>/dev/null`, { encoding: "utf8" });
    const cmdLine = out.split("\n").find((l) => l.startsWith("c"));
    return cmdLine ? cmdLine.slice(1) : "";
  } catch {
    return "";
  }
}

function pidCwd(pid) {
  try {
    const out = execSync(`lsof -a -p ${pid} -d cwd -Fn 2>/dev/null`, { encoding: "utf8" });
    const cwdLine = out.split("\n").find((l) => l.startsWith("n"));
    return cwdLine ? cwdLine.slice(1) : "";
  } catch {
    return "";
  }
}

function isOurProcess(pid) {
  const cmd = pidCmd(pid).toLowerCase();
  const isNode = /^(node|vite|tsx|ts-node|esbuild)$/.test(cmd);
  const cwd = pidCwd(pid);
  const cwdMatch = Boolean(cwd) && cwd.startsWith(root);
  return isNode && cwdMatch;
}

const pids = lsofPids(port);
if (pids.length === 0) process.exit(0);

console.log(`[ensure-port] 端口 ${port} 被占用，PID: ${pids.join(", ")}`);
for (const pid of pids) {
  console.log(`[ensure-port]   PID ${pid}: cmd=${pidCmd(pid) || "?"}, cwd=${pidCwd(pid) || "?"}`);
}

const ours = pids.filter(isOurProcess);
const others = pids.filter((p) => !isOurProcess(p));

if (others.length > 0) {
  console.error(
    `[ensure-port] 端口 ${port} 被非本项目进程占用（PID: ${others.join(", ")}），不会自动 kill，请手动处理。`,
  );
  process.exit(1);
}

if (ours.length > 0) {
  console.log(`[ensure-port] 检测到本项目残留进程，正在停止: ${ours.join(", ")}`);
  for (const pid of ours) {
    try {
      process.kill(Number(pid), "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 20; i++) {
    const remaining = lsofPids(port);
    if (remaining.length === 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const still = lsofPids(port);
  for (const pid of still) {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
  console.log(`[ensure-port] 端口 ${port} 已释放。`);
}
