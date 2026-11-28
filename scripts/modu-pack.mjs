#!/usr/bin/env node
/**
 * 数据包 v1 CLI（仓库态 thin wrapper）——实现唯一来源：packages/core/src/pack/packOps.ts。
 * 安装态/二进制走同一实现（modu-server/src/cli.ts 的 pack 动词），MCP 走 pack_validate/pack_apply。
 */
import { runPackCli } from "../packages/core/src/pack/packOps.ts";

await runPackCli(process.argv.slice(2));
