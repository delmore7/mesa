/**
 * @modu/native 加载器：平台候选链解析原生绑定。
 * 候选必须是**字面量路径**——esbuild/bun 静态扫描 require 才能定位：
 *  - dist 产物：build.mjs 把 <platform>-<arch>/index.node 复制进 dist 根的同名目录；
 *  - bun 二进制：字面量 require 的 .node 会被 bun compile 内嵌（官方 N-API 通道）；
 *  - 源码态：解析 packages/native/<platform>-<arch>/index.node。
 * 本包只在 Node/Bun（服务端）使用；浏览器路径走 @modu/core 的 TS 实现。
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

let binding;
let lastError;
const candidates = [
  "./darwin-arm64/index.node",
  "./darwin-x64/index.node",
  "./linux-x64/index.node",
  "./linux-arm64/index.node",
  "./win32-x64/index.node",
  "./index.node",
];
for (const candidate of candidates) {
  try {
    binding = require(candidate);
    break;
  } catch (error) {
    lastError = error;
  }
}
if (!binding) {
  throw new Error(
    `@modu/native 原生绑定缺失（${process.platform}-${process.arch}）——先跑 npm run build:native；${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

// 数据范围 filter builder（lib.rs）
export const scopeFilter = binding.scopeFilter;
export const toScopeConditions = binding.toScopeConditions;
export const scopeConditionsFor = binding.scopeConditionsFor;
export const pgWhere = binding.pgWhere;
export const applyScopeConditions = binding.applyScopeConditions;
export const restScopeQuery = binding.restScopeQuery;

// 生成内核（grow.rs）
export const growApp = binding.growApp;
export const growPage = binding.growPage;
export const fingerprintSchemas = binding.fingerprintSchemas;
export const fingerprintPage = binding.fingerprintPage;
export const hashText = binding.hashText;

// license 基线（license.rs）
export const licenseKeypairGenerate = binding.licenseKeypairGenerate;
export const licenseSign = binding.licenseSign;
export const licenseVerify = binding.licenseVerify;
