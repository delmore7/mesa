/**
 * modu 可执行文件入口：只做 argv → runCli 的转接。
 *
 * 程序化入口在 `src/run.ts`（`runCli`）与 `src/api.ts`（聚合导出）——
 * MESA Pro 发行版把 base 运行时编进同一个二进制时用它们，不再跨进程转发。
 */
import "./mesaEnv.ts";
import { runCli } from "./run.ts";

process.exitCode = await runCli(process.argv.slice(2));
