/**
 * TLC 接线（dsl-testing-and-formal.md §3.2 / F1 的 TLA+ 引擎侧）。
 *
 *   node scripts/formal/run-tlc.mjs
 *
 * 行为（2026-10-30 起缺省**强制**：jar 已 vendor 进 formal/，双引擎是门禁的一部分）：
 *   1. 找 java（JAVA_HOME 或 PATH）+ tla2tools.jar（MODU_TLA_JAR 或 formal/tla2tools.jar）；
 *   2. pipeline-guarded.cfg 穷举 → 断言零违反；
 *   3. pipeline-unguarded.cfg 再跑 → 断言 Inv2 被违反（模型自检：check-then-set 的洞必须可演示）；
 *   4. 前置缺失：默认 FAIL（退出码 1）；MODU_TLC_OPTIONAL=1 时显式 SKIP（退出码 3，verify:formal 不计失败）。
 *
 * 双引擎事实（2026-10-30 实测）：guarded 下 TLC 穷举 125 个 distinct 状态（深度 21），
 * 与 scripts/formal/model-check.ts 的 TS 穷举**逐个一致**；unguarded 下 Inv2 如期被违反。
 * TLC 真跑曾抓出 4 个 TLA+ 手写错误（漏 Invoke 动作、Guard=> 空真不变量、rows 用集合掩盖双写、
 * UNCHANGED 与分支赋值矛盾）——这正是保留第二引擎的理由。
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";

const formalDir = path.resolve(import.meta.dirname, "../../formal");
const jar = process.env.MODU_TLA_JAR ?? path.join(formalDir, "tla2tools.jar");
const optional = process.env.MODU_TLC_OPTIONAL === "1";

/**
 * 清 TLC 运行残留（states/ 状态盘 + `<model>_TTrace_<ts>.tla/.bin` 轨迹）。
 *
 * 为什么挂在 `process.on("exit")` 上而不是只写在成功路径里：
 * TLC 失败时脚本会 `process.exit(1)` **提前退出**，成功路径的清理根本跑不到——
 * 于是「模型检查失败」反而留下最多垃圾。这个洞真实存在过：
 * `formal/states/` 与 `_TTrace_` 文件曾因中途退出而积累并被误提交进版本库。
 *
 * .gitignore 也已覆盖它们（双保险）：清理是「保持工作区干净」，
 * ignore 是「即使没清干净也不要点进版本库」——两件事都要做。
 */
function cleanupTlcArtifacts() {
  try {
    for (const entry of readdirSync(formalDir)) {
      if (entry === "states" || /_TTrace_/.test(entry)) {
        rmSync(path.join(formalDir, entry), { recursive: true, force: true });
      }
    }
  } catch {
    /* 目录读不到就没什么可清 */
  }
}
process.on("exit", cleanupTlcArtifacts);

function skip(reason) {
  if (!optional) {
    console.log(`TLC: FAIL —— ${reason}`);
    console.log("  处置：装 JRE 21+ 并设 JAVA_HOME/PATH，或把 tla2tools.jar 放 formal/（或 MODU_TLA_JAR 指定）；");
    console.log("  本机暂不想装 Java：MODU_TLC_OPTIONAL=1 npm run verify:formal（显式降级为可选，报告会亮明）。");
    process.exit(1);
  }
  console.log(`TLC: SKIPPED —— ${reason}`);
  console.log("  说明：常跑的穷举引擎是 scripts/formal/model-check.ts（同一模型的 TS 编码，已在本机穷举）。");
  process.exit(3);
}

if (!existsSync(jar)) skip(`未找到 tla2tools.jar（${jar}）`);

/** java 探测顺序：JAVA_HOME → PATH → ~/tools 下 jdk 开头的目录（本机约定位置，见 formal/README.md） */
function discoverJava() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, "bin", "java"));
  candidates.push("java");
  try {
    const toolsDir = path.join(os.homedir(), "tools");
    for (const entry of readdirSync(toolsDir).sort().reverse()) {
      if (!entry.startsWith("jdk-")) continue;
      candidates.push(path.join(toolsDir, entry, "Contents/Home/bin/java"));
      candidates.push(path.join(toolsDir, entry, "bin/java"));
    }
  } catch {
    /* ~/tools 不存在：忽略 */
  }
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["-version"], { stdio: "pipe" });
      return candidate;
    } catch {
      continue;
    }
  }
  return "java";
}

const java = discoverJava();
try {
  execFileSync(java, ["-version"], { stdio: "pipe" });
} catch {
  skip(`java 不可用（探测过 JAVA_HOME / PATH / ~/tools/jdk-*）`);
}

function runTlc(cfg) {
  try {
    const stdout = execFileSync(
      java,
      ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-cleanup", "-nowarning", "-config", cfg, "pipeline.tla"],
      { cwd: formalDir, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
    );
    return { stdout, violated: false };
  } catch (error) {
    const err = error;
    const stdout = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    return { stdout, violated: /Invariant [A-Za-z0-9_]+ is violated|Invariant Violation|Temporal properties were violated/i.test(stdout) };
  }
}

const guarded = runTlc("pipeline-guarded.cfg");
if (!/No error has been found/i.test(guarded.stdout) || guarded.violated) {
  console.log("TLC: FAIL —— guard=TRUE 模型存在违反\n");
  console.log(guarded.stdout.slice(-3000));
  process.exit(1);
}
const guardedStates = guarded.stdout.match(/(\d+) distinct states found/)?.[1] ?? "?";
console.log(`TLC: guard=TRUE —— 零违反（${guardedStates} 个 distinct 状态全穷举，INV-1..7 成立）`);

const unguarded = runTlc("pipeline-unguarded.cfg");
const inv2Hit = /Invariant Inv2_AtMostOneRow is violated/i.test(unguarded.stdout);
if (!unguarded.violated || !inv2Hit) {
  console.log("TLC: FAIL —— guard=FALSE 没有以 Inv2 违反的形式暴露：模型没有刻画出 check-then-set 的洞，模型错了");
  console.log(unguarded.stdout.slice(-2000));
  process.exit(1);
}
console.log("TLC: guard=FALSE —— Inv2 如期被违反（应用层幂等索引的洞被第二引擎独立演示；生产由数据库唯一约束兜底）");
// 运行残留统一由 process.on("exit") 的 cleanupTlcArtifacts 清理（成功/失败/提前退出都覆盖）

// ---- 模型 2：乐观锁 CAS（pipeline_version.tla，enterprise-hardening.md §2 / INV-8）----
function runModel2(file, cfg) {
  try {
    const stdout = execFileSync(
      java,
      ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-cleanup", "-nowarning", "-config", cfg, file],
      { cwd: formalDir, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
    );
    return { stdout, violated: /Invariant [A-Za-z0-9_]+ is violated|Invariant Violation|Temporal properties were violated/i.test(stdout) };
  } catch (error) {
    const err = error;
    const stdout = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    return { stdout, violated: /Invariant [A-Za-z0-9_]+ is violated|Invariant Violation|Temporal properties were violated/i.test(stdout) };
  }
}

const casGood = runModel2("pipeline_version.tla", "pipeline_version-cas.cfg");
if (!/No error has been found/i.test(casGood.stdout) || casGood.violated) {
  console.log("TLC: FAIL —— 乐观锁 CAS 模型（CasGuard=TRUE）存在违反\n");
  console.log(casGood.stdout.slice(-2500));
  process.exit(1);
}
const casStates = casGood.stdout.match(/(\d+) distinct states found/)?.[1] ?? "?";
console.log(`TLC: 乐观锁 CAS（CasGuard=TRUE）—— 零违反（${casStates} 个 distinct 状态；INV-8：同快照双更新至多一次成功）`);

const casHole = runModel2("pipeline_version.tla", "pipeline_version-plain.cfg");
if (!casHole.violated || !/Inv8_AtMostOneSuccess/.test(casHole.stdout)) {
  console.log("TLC: FAIL —— CasGuard=FALSE 没有以 Inv8 违反暴露：丢失更新的洞没有被模型演示，模型错了");
  console.log(casHole.stdout.slice(-2000));
  process.exit(1);
}
console.log("TLC: 乐观锁 CAS（CasGuard=FALSE）—— Inv8 如期被违反（丢失更新的洞；无 CAS 的 last-write-wins）");

console.log("\nTLC: 双模型双跑通过（两模型生产配置零违反 + 两类洞均可演示）");
