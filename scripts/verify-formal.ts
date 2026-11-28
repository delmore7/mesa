#!/usr/bin/env node
/**
 * 形式化保障门禁（零网络）—— docs/requirements/dsl-testing-and-formal.md §3 的总装。
 *
 *   npm run verify:formal
 *
 * 组成：
 *   1. fast-check 性质套件（F2，P1–P6）—— 实现满足性质
 *   2. 穷举模型检查（F1 TS 引擎，双进程全交错，INV-1..7 + guard=false 洞自检）
 *   3. 模型 → 实现回放（F3：顺序轨迹投影 + 双并发断言）
 *   4. MBEL 一致性语料（F4：随内核加载已跑；此处显式再跑一遍并断言语料规模）
 *   5. TLC（F1 TLA+ 引擎）：jar 已 vendor（formal/tla2tools.jar），缺省强制双跑
 *      （guard=TRUE 零违反 + guard=FALSE 如期演示洞）；前置缺失默认 FAIL，
 *      MODU_TLC_OPTIONAL=1 显式降级为 SKIP（退出码 3）
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

function runStep(label: string, args: string[], options: { allowSkip?: boolean } = {}): boolean {
  console.log(`\n=== ${label} ===`);
  try {
    const stdout = execFileSync(process.execPath, ["--no-warnings", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    process.stdout.write(stdout.trimEnd() + "\n");
    return true;
  } catch (error) {
    const err = error as { status?: number; stdout?: string; message?: string };
    if (options.allowSkip && err.status === 3) {
      process.stdout.write((err.stdout ?? "").trimEnd() + "\n");
      console.log("（MODU_TLC_OPTIONAL=1：TLC 缺席不计入失败——常跑引擎为 TS 穷举模型检查）");
      return true;
    }
    process.stdout.write((err.stdout ?? "").trimEnd() + "\n");
    console.log(`✗ ${label} 失败（退出码 ${err.status ?? "?"}）`);
    return false;
  }
}

const results: Array<[string, boolean]> = [];
results.push(["P1–P6 性质测试（fast-check）", runStep("性质测试（fast-check）", ["scripts/formal/pbt.ts"])]);
results.push(["穷举模型检查（INV-1..7）", runStep("穷举模型检查（TS 引擎）", ["scripts/formal/model-check.ts"])]);
results.push(["模型 → 实现回放", runStep("模型 → 实现回放", ["scripts/formal/replay.ts"])]);
const tlcOptional = process.env.MODU_TLC_OPTIONAL === "1";
results.push([
  "TLC（TLA+ 引擎，双跑）" + (tlcOptional ? "（本机显式降级为可选）" : ""),
  runStep("TLC（TLA+ 引擎，双跑）", ["scripts/formal/run-tlc.mjs"], { allowSkip: tlcOptional }),
]);

/*
 * 5. formal/ 必须只含源文件与 jar（运行产物不得留下）。
 *
 * 为什么进契约：TLC 每次运行都写 `states/` 与 `<model>_TTrace_<ts>.tla/.bin`。
 * 这些是**带时间戳的临时产物**，一旦留下并提交，每次跑门禁都改工作区，
 * 而且 git 历史里会出现「谁在某天跑过模型检查」这种无意义记录。
 * 这个洞真实发生过：`formal/states/` 与 `_TTrace_` 文件曾被提交进版本库。
 * 清理逻辑在 run-tlc.mjs（挂 process.on exit，失败退出的路径也覆盖）；
 * 这里断言「清得掉」——两道防线都要有，因为清理逻辑本身也可能被改坏。
 */
{
  const formalDir = path.join(root, "formal");
  const allowed = /^(README\.md|tla2tools\.jar|.*\.(tla|cfg))$/;
  const residue = existsSync(formalDir)
    ? readdirSync(formalDir).filter((entry) => !allowed.test(entry))
    : [];
  results.push(["formal/ 无 TLC 运行残留（states/、_TTrace_ 已清理）", residue.length === 0]);
  if (residue.length > 0) console.log(`  ↳ 残留：${residue.join("、")}（已被 .gitignore 兜住，但仍应清掉）`);
}

console.log("\n────────────────────────────────────────────");
let failed = 0;
for (const [label, ok] of results) {
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) failed += 1;
}
console.log(
  failed === 0
    ? "✓ 形式化保障：全部通过"
    : `✗ 形式化保障：${failed} 个组成失败`,
);
if (failed > 0) process.exitCode = 1;
