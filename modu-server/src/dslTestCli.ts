/**
 * `modu test` 的执行实现（DSL 测试工件跑生产执行器，dsl-testing-and-formal.md §2.2）。
 *
 * 装配与 scripts/dsl-test/cli.ts（仓库态直跑入口，verify:dsl 以子进程打它）完全同源：
 * 同一个 @modu/core/dsltest runner、同一个 project.ts 装载器（唯一碰 .modu/ 目录布局的
 * 模块，保持原位避免门禁漂移）、同一套 Node host（QueryClient 工厂 + wasm 字节装载）。
 * 区别只有两点：
 *   1. wasm 字节走 logicFiles.initMbelForValidation 的候选链（仓库 core vendor → bundle
 *      dist/mbel-vendor → 二进制拍平根），scripts/dsl-test/runner.ts 只认仓库路径；
 *   2. 多一条项目目录前置检查（缺 .modu/ 快速失败退出 1，不给崩溃栈——二进制动词覆盖
 *     循环的契约：坏输入快速退出、不挂住）。
 * --json payload 形状与 scripts/dsl-test/cli.ts 逐字段一致。
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { QueryClient } from "@tanstack/query-core";
import { buildReport, printReport } from "@modu/core/dsltest/report.ts";
import { runProjectTests } from "@modu/core/dsltest/runner.ts";
import { attachProjectPlugins, loadProject } from "../../scripts/dsl-test/project.ts";
import { initMbelForValidation } from "./logicFiles.ts";

const NODE_HOST = { createQueryClient: () => new QueryClient() };

/**
 * 跑一个项目的全部 DSL 测试（只读项目配置；测试执行器自己开库）。
 * 单独导出给 `change verify` 用：判决里的 `dsl-test` 门禁必须与 `modu test` 同一份装配，
 * 否则会出现「verify 说测试过了、modu test 跑不过」。
 */
export async function runDslTests(projectDir: string) {
  initMbelForValidation();
  const project = await attachProjectPlugins(loadProject(projectDir));
  const results = await runProjectTests(project, NODE_HOST);
  const ok =
    project.loadErrors.length === 0
    && results.every((item) => item.errors.length === 0 && item.cases.every((testCase) => testCase.pass));
  return { ok, project, results };
}

export async function runDslTestCli(args: string[] = process.argv.slice(3)): Promise<number> {
  const projectDirArg = args.find((item) => !item.startsWith("--"));
  const asJson = args.includes("--json");
  const wantReport = args.includes("--report");

  if (!projectDirArg) {
    console.error("用法：modu test <projectDir> [--json] [--report]");
    return 1;
  }
  const resolved = path.resolve(projectDirArg);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory() || !existsSync(path.join(resolved, ".modu"))) {
    console.error(`✗ ${projectDirArg} 不是 modu 项目目录（缺 .modu/）——先 modu new 或 MCP project_create`);
    return 1;
  }
  const { ok, project, results } = await runDslTests(resolved);

  for (const item of project.loadErrors) {
    console.error(`✗ ${item.file} 装载失败：${item.error}`);
  }

  let failedCases = 0;
  let failedFiles = 0;

  if (asJson) {
    const payload = {
      ok:
        project.loadErrors.length === 0
        && results.every((item) => item.errors.length === 0 && item.cases.every((testCase) => testCase.pass)),
      project: projectDirArg,
      files: results,
      loadErrors: project.loadErrors,
      ...(wantReport ? { report: buildReport(project, results) } : {}),
    };
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`modu test · ${projectDirArg}（${results.length} 个测试文件）\n`);
    for (const file of results) {
      const bad = file.errors.length > 0 || file.cases.some((testCase) => !testCase.pass);
      if (bad) failedFiles += 1;
      const mark = bad ? "✗" : "✓";
      const head = `${mark} ${file.file.padEnd(52)} ${file.kind}/${file.target}${file.tier ? `  ${file.tier}` : ""}`;
      console.log(head);
      for (const message of file.errors) console.log(`    ✗ ${message}`);
      for (const testCase of file.cases) {
        if (testCase.pass) console.log(`    ✓ ${testCase.name}`);
        else {
          failedCases += 1;
          console.log(`    ✗ ${testCase.name}`);
          if (testCase.diff) console.log(`      ${testCase.diff}`);
        }
      }
    }
    if (wantReport) printReport(buildReport(project, results));
    const totalCases = results.reduce((sum, item) => sum + item.cases.length, 0);
    const passedCases = totalCases - failedCases;
    console.log(
      `\n${failedFiles > 0 || project.loadErrors.length > 0 ? "失败" : "通过"}：${passedCases}/${totalCases} 用例、` +
        `${results.length - failedFiles}/${results.length} 文件` +
        (project.loadErrors.length > 0 ? `、${project.loadErrors.length} 装载错误` : ""),
    );
  }

  return ok ? 0 : 1;
}
