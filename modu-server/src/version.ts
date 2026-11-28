/**
 * CLI 构建版本。构建期由 esbuild define 注入 `__MODU_BUILD_VERSION__`（根 package.json 的 version），
 * 产物态/二进制态不再依赖可读的 package.json；源码直跑（测试/开发）退回根 package.json，
 * 保证 verify:server 的「源码态 ↔ 产物态 /health 等价」不因版本来源分叉。
 */
import { readFileSync } from "node:fs";

declare const __MODU_BUILD_VERSION__: string | undefined;

export function cliVersion(): string {
  if (typeof __MODU_BUILD_VERSION__ === "string" && __MODU_BUILD_VERSION__ !== "") return __MODU_BUILD_VERSION__;
  if (process.env.MODU_VERSION) return process.env.MODU_VERSION;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "dev";
  } catch {
    return "dev";
  }
}
