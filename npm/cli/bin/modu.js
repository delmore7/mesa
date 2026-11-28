#!/usr/bin/env node
/**
 * modu-platform wrapper —— `bin` 入口，按 platform/arch 定位平台包里的单文件二进制并透传。
 *
 * 为什么需要这一层：npm bin 只能指向主包内文件，跨平台必须经主包分发（esbuild 式）。
 * 平台包（modu-platform-<platform>-<arch>，optionalDependencies）无 bin、无 exports，
 * 本文件经 require.resolve 子路径定位其中的二进制。
 *
 * `mcp` 动词在基础版只做 MESA Pro 指路：MCP 本体在 mesa-pro，不在本包内。
 */
"use strict";

const { spawn } = require("node:child_process");

// 与 modu-server/build.binary.mjs 的 TARGETS 同源：目录名 / 双产物文件名
const TARGETS = {
  "darwin arm64": ["modu-platform-darwin-arm64", "modu-darwin-arm64"],
  "linux x64": ["modu-platform-linux-x64", "modu-linux-x64"],
  "win32 x64": ["modu-platform-windows-x64", "modu-windows-x64.exe"],
};

const target = TARGETS[`${process.platform} ${process.arch}`];
if (!target) {
  console.error(`modu 不支持当前平台 ${process.platform}-${process.arch}（支持：darwin-arm64 / linux-x64 / windows-x64）。`);
  process.exit(1);
}
const [platformPkg, serverBin] = target;

// require.resolve 以本包位置为起点（modu-platform 与平台包在宿主 node_modules 平级）
function resolveBinary(subpath) {
  try {
    return require.resolve(`${platformPkg}/${subpath}`);
  } catch {
    console.error(`找不到平台二进制：${platformPkg}/${subpath}`);
    console.error("常见原因：平台包未安装（npm 安装时 optional 被跳过，如 --omit=optional / --no-optional）。");
    console.error(`修复：重装 modu-platform，或直接安装平台包：npm i -g ${platformPkg}。`);
    process.exit(1);
  }
}

const userArgs = process.argv.slice(2);
if (userArgs[0] === "mcp") {
  console.error("modu mcp 需要 MESA Pro：安装 mesa-pro 后把 modu-mcp 放到 PATH，或设置 MODU_MCP_BIN。");
  console.error("基础版（MESA）不包含 MCP 本体；见 docs/requirements/open-core-split.md。");
  process.exit(1);
}
const binary = resolveBinary(serverBin);
const args = userArgs;

const child = spawn(binary, args, { stdio: "inherit", env: process.env, windowsHide: true });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch {
      /* 子进程已退出 */
    }
  });
}
child.on("error", (error) => {
  console.error(`modu 启动失败：${error.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  // 信号杀 → 128+n（shell 约定）；SIGINT=2 / SIGTERM=15 / SIGHUP=1
  const signalNumbers = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
  process.exit(signal ? 128 + (signalNumbers[signal] ?? 15) : (code ?? 1));
});
