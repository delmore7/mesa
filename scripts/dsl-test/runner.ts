/**
 * DSL 测试 runner 的 Node 适配层。
 *
 * 核心实现在 `@modu/core/dsltest`（浏览器安全、QueryClient 注入）；本文件只补两件 Node 事：
 *  1. wasm 字节装载（Node 用 fs 读 vendor 产物；浏览器走 Vite ?url）；
 *  2. QueryClient 工厂（@tanstack/query-core）。
 *
 * 目录装载（fs）在 ./project.ts——那是唯一碰 Node API 的模块。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const coreSrc = path.resolve(import.meta.dirname, "../../packages/core/src");
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { QueryClient } = await import("@tanstack/query-core");

const runner = await import("@modu/core/dsltest/runner.ts");
const projectMod = await import("./project.ts");

const NODE_HOST = {
  createQueryClient: () => new QueryClient(),
};

export const { validateTestFile } = runner;
export const runTestFile = (project: Parameters<typeof runner.runTestFile>[0], file: string) =>
  runner.runTestFile(project, file, NODE_HOST);
export const runProjectTests = (project: Parameters<typeof runner.runProjectTests>[0]) =>
  runner.runProjectTests(project, NODE_HOST);
export const loadProject = projectMod.loadProject;
export const attachProjectPlugins = projectMod.attachProjectPlugins;
export type DslProject = ReturnType<typeof projectMod.loadProject>;
