/**
 * modu test 的执行入口（被 scripts/modu.mjs 以子进程方式调用，避免 ESM/CJS 装载差）。
 *
 *   node --no-warnings scripts/dsl-test/cli.ts <projectDir> [--json] [--report]
 */
import { attachProjectPlugins, loadProject, runProjectTests } from "./runner.ts";
import { buildReport, printReport } from "./report.ts";

const args = process.argv.slice(2);
const projectDir = args.find((item) => !item.startsWith("--"));
const asJson = args.includes("--json");
const wantReport = args.includes("--report");

if (!projectDir) {
  console.error("用法：modu test <projectDir> [--json] [--report]");
  process.exit(1);
}

const project = await attachProjectPlugins(loadProject(projectDir));
const results = await runProjectTests(project);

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
    project: projectDir,
    files: results,
    loadErrors: project.loadErrors,
    ...(wantReport ? { report: buildReport(project, results) } : {}),
  };
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log(`modu test · ${projectDir}（${results.length} 个测试文件）\n`);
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

const ok =
  project.loadErrors.length === 0
  && results.every((item) => item.errors.length === 0 && item.cases.every((testCase) => testCase.pass));
process.exitCode = ok ? 0 : 1;
