#!/usr/bin/env node
/**
 * DSL 测试体系门禁（零网络）—— docs/requirements/dsl-testing-and-formal.md §1.4 的机器化形态。
 *
 *   npm run verify:dsl
 *
 * 覆盖断言：
 *   1  测试文件可执行、期望不符 → 退出码 1（含 case diff）
 *   3  target 引用完整性（指向不存在的 spec → 文件级错误）
 *   4  零真实网络（未声明桩的集成调用 → INTEGRATION_RUNNER_MISSING，桩调用为零）
 *   6  --report 覆盖率与台账（tested/total + tier 分布）
 *   12 测试工件不进 core（core 不出现 tests 存储键；packages 下不出现 .test.json）
 * 另含反向断言：故意写错的期望必须让 runner 判红——门禁不是摆设。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function runCli(args: string[]): { status: number; stdout: string } {
  try {
    const stdout = execFileSync(process.execPath, ["--no-warnings", path.join(root, "scripts/dsl-test/cli.ts"), ...args], {
      cwd: root,
      encoding: "utf8",
    });
    return { status: 0, stdout };
  } catch (error) {
    const err = error as { status?: number; stdout?: string };
    return { status: err.status ?? 1, stdout: err.stdout ?? "" };
  }
}

// ---------------------------------------------------------------- 1. 示例项目全绿（examples/* 全扫描）
// L9 收编：案例门禁扫描 examples/*，新增案例必须自带三层测试才能进主干——
// 漏扫意味着「测试工件存在」与「测试工件被跑」脱钩（shop 一度只在自己的提交里绿）。
section("1. 示例项目三层测试全绿（examples/* 全扫描）");
const examplesDir = path.join(root, "examples");
const exampleProjects = readdirSync(examplesDir)
  .filter((name) => statSync(path.join(examplesDir, name)).isDirectory())
  .filter((name) => existsSync(path.join(examplesDir, name, ".modu", "project.json")))
  .sort();
check("案例扫描非空转（≥2 个案例 + 环境副本）", exampleProjects.length >= 2, exampleProjects);
check(
  "主布局 specs/ 至少两个案例承载（旧布局已随 water-quality 迁移收编）",
  exampleProjects.filter((name) => existsSync(path.join(examplesDir, name, ".modu", "specs"))).length >= 2,
  exampleProjects,
);
let totalCases = 0;
const tierSums: Record<string, number> = {};
const payloads: Array<{ name: string; payload: { files: Array<{ file: string; cases: Array<{ pass: boolean }>; errors: string[] }> } }> = [];
for (const name of exampleProjects) {
  const good = runCli([path.join(examplesDir, name), "--report", "--json"]);
  check(`${name}: runner 退出码 0`, good.status === 0, good.stdout.slice(-400));
  const goodPayload = JSON.parse(good.stdout) as {
    ok: boolean;
    files: Array<{ cases: Array<{ pass: boolean }>; errors: string[] }>;
    report: { summary: { cases: number; passed: number }; tiers: Record<string, number> };
  };
  check(`${name}: payload.ok = true`, goodPayload.ok === true);
  check(`${name}: 通过数 = 用例数`, goodPayload.report.summary.passed === goodPayload.report.summary.cases, goodPayload.report.summary);
  payloads.push({ name, payload: { files: goodPayload.files } });
  totalCases += goodPayload.report.summary.cases;
  for (const [tier, count] of Object.entries(goodPayload.report.tiers)) {
    tierSums[tier] = (tierSums[tier] ?? 0) + count;
  }
}
check(`全案例用例总数 ≥ 100（三层工件真实存在；当前 ${totalCases}）`, totalCases >= 100, totalCases);
check(
  "台账含 ①③④ 三档（全案例合计）",
  (tierSums["①"] ?? 0) > 0 && (tierSums["③"] ?? 0) > 0 && (tierSums["④"] ?? 0) > 0,
  tierSums,
);

// ---------------------------------------------------------------- 2. 故意写错必须红（断言 1 的反向形态）
section("2. 反向断言：期望写错的测试必须红（门禁不是摆设）");
const tmp = mkdtempSync(path.join(tmpdir(), "modu-dsl-test-"));
try {
  const projectDir = path.join(tmp, "proj");
  execFileSync("cp", ["-R", path.join(root, "examples/water-quality/.modu"), path.join(tmp, "modu-src")]);
  execFileSync("mkdir", ["-p", projectDir]);
  execFileSync("mv", [path.join(tmp, "modu-src"), path.join(projectDir, ".modu")]);
  const target = path.join(projectDir, ".modu/tests/rules/inlet-exceed.test.json");
  const raw = JSON.parse(readFileSync(target, "utf8")) as { cases: Array<{ expect: unknown }> };
  raw.cases[0]!.expect = { conclusion: "故意写错的期望", level: "nope" };
  writeFileSync(target, JSON.stringify(raw, null, 2));

  // 旧布局双读直测（L9 收编后的形态）：沙箱里摆一个只存在于 .modu/pages/ 的页面，
  // 装载器必须仍能读到—— specs/ 优先、pages/ 兜底的兼容口径不能静默退化。
  {
    mkdirSync(path.join(projectDir, ".modu", "pages"), { recursive: true });
    writeFileSync(
      path.join(projectDir, ".modu", "pages", "legacy-layout.json"),
      JSON.stringify({ version: 2, id: "legacy-layout", title: "旧布局直测页", root: "root", elements: { root: { type: "Stack", props: {} } } }),
    );
    const { loadProject } = await import(`${root}/scripts/dsl-test/project.ts`);
    const legacy = loadProject(projectDir).pages.get("legacy-layout");
    check("旧布局 pages/ 仍被装载器读到（双读兼容不退化）", legacy !== undefined && (legacy as { id?: string }).id === "legacy-layout", legacy?.id ?? null);
  }

  const bad = runCli([projectDir, "--json"]);
  check("runner 退出码 1", bad.status === 1, bad.status);
  const badPayload = JSON.parse(bad.stdout) as { ok: boolean; files: Array<{ cases: Array<{ pass: boolean; diff?: string }> }> };
  check("payload.ok = false", badPayload.ok === false);
  const failedCase = badPayload.files.flatMap((item) => item.cases).find((item) => !item.pass);
  check("失败用例带 diff（期望/实际）", Boolean(failedCase?.diff?.includes("期望")), failedCase?.diff);

  // 断言 3：target 指向不存在的 spec → 文件级错误
  const dangling = path.join(projectDir, ".modu/tests/rules/dangling.test.json");
  writeFileSync(
    dangling,
    JSON.stringify({ target: { kind: "rule", id: "no-such-rule" }, cases: [{ name: "x", env: {}, expect: 1 }] }, null, 2),
  );
  const bad2 = runCli([projectDir, "--json"]);
  check("悬空 target → 退出码 1", bad2.status === 1);
  check(
    "错误指出 target 不存在",
    bad2.stdout.includes("指向不存在的规则"),
    bad2.stdout.slice(0, 300),
  );

  // 未知顶层键（格式纪律）
  const sloppy = path.join(projectDir, ".modu/tests/rules/sloppy.test.json");
  writeFileSync(
    sloppy,
    JSON.stringify(
      { target: { kind: "rule", id: "inlet-exceed" }, cases: [], expectAll: "不是格式的一部分" },
      null,
      2,
    ),
  );
  const bad3 = runCli([projectDir, "--json"]);
  check("未知顶层键 → 退出码 1", bad3.status === 1);
  check("错误指出未知键", bad3.stdout.includes("未知顶层键"), bad3.stdout.slice(0, 300));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4. 零网络默认（断言 4 的机器化）
section("3. 零真实网络：未声明桩的集成调用快速失败（由示例项目 no-stub 文件承载）");
{
  const noStubEntry = payloads.flatMap((item) => item.payload.files.map((file) => ({ name: item.name, file }))).find((entry) => entry.file.file.includes("no-stub"));
  check(
    "no-stub 测试文件被执行且全绿",
    Boolean(noStubEntry && noStubEntry.file.cases.length > 0 && noStubEntry.file.cases.every((c) => c.pass)),
    noStubEntry?.file.file,
  );
}

// ---------------------------------------------------------------- 12. 工件不进 core（断言 12）
section("4. 测试工件不进 core（断言 12 的静态形态）");
{
  const offenders: string[] = [];
  const coreDir = path.join(root, "packages/core/src");
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
        const text = readFileSync(full, "utf8");
        if (text.includes(":tests:v1")) offenders.push(path.relative(root, full));
      }
    }
  };
  walk(coreDir);
  check("core 不出现 tests:v1 存储键（测试工件不属于运行时）", offenders.length === 0, offenders);
  const testFilesInPackages: string[] = [];
  for (const pkg of ["packages", "modu-studio", "modu-workbench", "modu-server"]) {
    const walk2 = (dir: string): void => {
      let entries: string[] = [];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry === "node_modules" || entry === "dist") continue;
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk2(full);
        else if (full.endsWith(".test.json")) testFilesInPackages.push(path.relative(root, full));
      }
    };
    walk2(path.join(root, pkg));
  }
  check("packages/三端源码下没有 .test.json（测试工件只住 examples/项目目录）", testFilesInPackages.length === 0, testFilesInPackages);
}

// ---------------------------------------------------------------- 5. F5 面板 + 断言 13 的结构面
section("5. studio dry-run 面板（F5）与提案携带测试（断言 13）的结构面");
{
  const mustContain: Array<[string, string, string]> = [
    // [文件, 必须包含的串, 说明]
    ["packages/core/src/dsltest/runner.ts", "DslTestHost", "core runner 存在且 QueryClient 由宿主注入（浏览器安全）"],
    ["packages/core/src/dsltest/runner.ts", "spec/contracts/index.ts", "core runner 自带物料契约注册"],
    ["scripts/dsl-test/runner.ts", "@modu/core/dsltest/runner.ts", "Node 侧是适配层（同一份 runner 实现）"],
    ["packages/core/src/config/keys.ts", '| "tests"', "tests:v1 配置键已登记（ConfigName）"],
    // 只断言「这些键名都进了正则」，不锁尾部顺序（新增配置键不该让本断言误报）
    ["packages/core/src/config/keys.ts", "integrations|tests|models|seeds", "isConfigKey 正则同步了全部配置键（漏改会写了读不到）"],
    ["packages/core/src/config/keys.ts", "|theme)", "isConfigKey 覆盖 theme（主题键漏改会写了读不到）"],
    ["scripts/modu.mjs", "cmdTest", "CLI 侧有 modu test（headless 后 DSL 测试的唯一入口）"],
    ["scripts/modu-mcp-service.mjs", "args.tests", "MCP submit_spec 接收 tests"],
    ["scripts/modu-mcp-service.mjs", "validateProposalTests", "MCP 侧对提案测试做同一道闸门（断言 13）"],
  ];
  const offenders: string[] = [];
  for (const [file, needle, why] of mustContain) {
    let text = "";
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      offenders.push(`${file}（读不到）`);
      continue;
    }
    if (!text.includes(needle)) offenders.push(`${file} 缺 ${needle}（${why}）`);
  }
  check("F5 + 断言 13 的全部接线点就位", offenders.length === 0, offenders);
}

// ---------------------------------------------------------------- 6. spec/物料迁移（enterprise-hardening.md §4）
section("6. spec/物料迁移与漂移检测");
{
  const migrateMod = await import(`${path.join(root, "packages/core/src/spec/migrate.ts").replace(/^file:/, "")}`);
  check("迁移注册表非空且 id 唯一（重复注册已被拒）", migrateMod.listSpecMigrations().length >= 1, migrateMod.listSpecMigrations());

  // 指针键迁移正确性 + 幂等（构造样本）
  const sample = {
    version: 2, id: "m-sample", title: "样本", root: "root", elements: {},
    state: { "/orgs": [1, 2], "/filters/keyword": "x", plain: 3 },
  } as never;
  const once = migrateMod.migrateSpec(sample);
  const twice = migrateMod.migrateSpec(once.spec);
  check("指针键迁移命中 state.pointer-keys", once.applied.includes("state.pointer-keys"), once.applied);
  check("迁移后为嵌套键（初值可达）", JSON.stringify((once.spec as { state: Record<string, unknown> }).state) === '{"orgs":[1,2],"filters":{"keyword":"x"},"plain":3}', once.spec.state);
  check("迁移幂等（第二次 unchanged）", twice.unchanged === true, twice.applied);
  check("迁移不丢非指针键", (once.spec as { state: Record<string, unknown> }).state.plain === 3);

  // 漂移检测：未知物料 → 结构化报告
  const broken = { version: 2, id: "b", title: "b", root: "r", elements: { r: { type: "NoSuchMaterial" } } } as never;
  const drift = migrateMod.detectSpecDrift(broken);
  check("漂移检测报告未知物料", drift.clean === false && drift.issues.length > 0, drift);

  // CLI：--presets check 可运行；内置 preset 含指针键 → 可迁移项被列出（退出码 1 是预期语义）
  let cliOut = "";
  try {
    cliOut = execFileSync(process.execPath, ["--no-warnings", path.join(root, "scripts/spec-migrate.ts"), "--presets"], {
      cwd: root, encoding: "utf8",
    });
  } catch (error) {
    cliOut = (error as { stdout?: string }).stdout ?? "";
  }
  check("modu migrate --presets 可运行且报告迁移项", cliOut.includes("state.pointer-keys"), cliOut.slice(0, 200));
}

// ---------------------------------------------------------------- 汇总
console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
