/**
 * `modu pack <verb>` —— 安装态/二进制载体（任务卡 O 第 1 步）。
 *
 * 实现唯一来源：`packages/core/src/pack/packOps.ts`（仓库态 `scripts/modu-pack.mjs` 也是它）。
 * 平台版本：给 `MODU_PLATFORM_VERSION` 兜底注入 `cliVersion()`——`minPlatform` 校验在
 * 安装态没有可读的仓库 package.json，不注入会误判「0.0.0 < 0.1.5」。
 *
 *   modu pack validate <packDir> [--json]
 *   modu pack list --project <dir> | show <packDir> | plan/apply/upgrade/rollback/disable/enable/remove …
 */
import { cliVersion } from "./version.ts";
import { runPackCli } from "@modu/core/pack/packOps.ts";

export async function runPack(argv: string[]): Promise<number> {
  if (!process.env.MODU_PLATFORM_VERSION) process.env.MODU_PLATFORM_VERSION = cliVersion();
  await runPackCli(argv);
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}
