#!/usr/bin/env node
/**
 * `system.json` 漂移检测的契约测试（N 卡 R0）。
 *
 *   node --no-warnings scripts/verify-system-diff.ts
 *
 * 为什么单开一个门禁：`modu check` 的逻辑段要拉 MBEL 内核（wasm-gc，Node 24+），
 * 在低版本 Node 上整条 check 跑不起来，于是「漂移检测对不对」会被一个无关的能力错误淹没。
 * 这里只测纯文件面（`checkSystem.ts` + `system/diff.ts`），任何运行时都能跑。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const { systemSection } = await import(`${root}modu-server/src/checkSystem.ts`);
const { defaultSystemSpec, mergeSystemSpec } = await import(`${root}packages/core/src/system/spec.ts`);
const { stripBaseEntries, stableEqual } = await import(`${root}packages/core/src/system/diff.ts`);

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

console.log("system.json 漂移检测（R0）");

const dirs: string[] = [];
function project(systemJson: string | undefined): string {
  const dir = mkdtempSync(path.join(tmpdir(), "modu-sys-"));
  dirs.push(dir);
  const modu = path.join(dir, ".modu");
  mkdirSync(modu, { recursive: true });
  if (systemJson !== undefined) writeFileSync(path.join(modu, "system.json"), systemJson, "utf8");
  return dir;
}
function read(dir: string): string {
  return readFileSync(path.join(dir, ".modu", "system.json"), "utf8");
}

// ---- 1. 出厂纯差异：无告警 ----
{
  const dir = project('{\n  "version": 1\n}\n');
  const section = systemSection(dir, false);
  assert.ok(section);
  check("纯差异文件：0 错误 0 提示", section.errors.length === 0 && section.warnings.length === 0, section);
}

// ---- 2. 陈旧全量拷贝：提示 + --fix 收敛 ----
{
  const dir = project(`${JSON.stringify(defaultSystemSpec(), null, 2)}\n`);
  const dry = systemSection(dir, false);
  assert.ok(dry);
  check(
    "全量拷贝：dry-run 给出陈旧提示",
    dry.warnings.some((warning) => warning.includes("陈旧全量拷贝")),
    dry.warnings,
  );
  check("全量拷贝：dry-run 不改文件", JSON.parse(read(dir)).pages.length === 5);

  const fixed = systemSection(dir, true);
  assert.ok(fixed);
  const after = JSON.parse(read(dir));
  check("--fix 后收敛为纯差异", stableEqual(after, { version: 1 }), after);
  check("--fix 报告剥离条数", fixed.warnings.some((warning) => warning.includes("已剥离")));
  check(
    "--fix 前后生效配置一致",
    stableEqual(mergeSystemSpec(defaultSystemSpec()), mergeSystemSpec(after)),
  );
  const again = systemSection(dir, false);
  assert.ok(again);
  check("--fix 之后不再告警（幂等）", again.warnings.length === 0, again.warnings);
}

// ---- 3. 真定制：保留且不告警 ----
{
  const base = defaultSystemSpec();
  const usersPage = { ...base.pages.find((page) => page.id === "users")!, icon: "ExperimentOutlined" };
  // 只有一条真差异（改 icon）；其余全部交给 base——这才是「纯差异」的正常形态
  const custom = { version: 1, pages: [usersPage] };
  const dir = project(`${JSON.stringify(custom, null, 2)}\n`);
  const section = systemSection(dir, false);
  assert.ok(section);
  check("定制文件：不告警（有真差异）", !section.warnings.some((w) => w.includes("陈旧")), section.warnings);

  const before = read(dir);
  systemSection(dir, true);
  const spec = JSON.parse(read(dir));
  check("--fix 不动真定制", spec.pages.length === 1 && spec.pages[0].icon === "ExperimentOutlined", spec.pages);
  check("--fix 对真定制文件是空操作（内容不变）", read(dir) === before);
  check(
    "剥离纯差异后合并结果不变",
    stableEqual(mergeSystemSpec(spec), mergeSystemSpec(custom)),
  );
}

// ---- 3.1 混合：真差异 + 其它条目的拷贝 → 只剥拷贝，保留差异 ----
{
  const mixed = defaultSystemSpec();
  mixed.pages = mixed.pages.map((page) =>
    page.id === "users" ? { ...page, icon: "ExperimentOutlined" } : page,
  );
  const dir = project(`${JSON.stringify(mixed, null, 2)}\n`);
  const section = systemSection(dir, false);
  assert.ok(section);
  check("混合文件：提示陈旧拷贝", section.warnings.some((w) => w.includes("陈旧全量拷贝")));
  systemSection(dir, true);
  const after = JSON.parse(read(dir));
  check(
    "混合文件 --fix：只留那一条差异",
    after.pages.length === 1 && after.pages[0].id === "users" && after.dictionaries === undefined,
    after,
  );
  check("混合文件 --fix：生效配置不变", stableEqual(mergeSystemSpec(after), mergeSystemSpec(mixed)));
}

// ---- 4. 坏输入 ----
{
  const dir = project("{ not json ");
  const section = systemSection(dir, false);
  assert.ok(section);
  check("坏 JSON：报解析错误", section.errors.some((error) => error.includes("JSON 解析失败")), section.errors);
}
{
  const dir = project('{"version": 2}');
  const section = systemSection(dir, false);
  assert.ok(section);
  check(
    "version 非 1：报错（不能被 merge 悄悄改成 1）",
    section.errors.some((error) => error.includes("version 必须为 1")),
    section.errors,
  );
}
{
  const dir = project('["version"]');
  const section = systemSection(dir, false);
  assert.ok(section);
  check("数组：报必须是对象", section.errors.some((error) => error.includes("必须是一个对象")), section.errors);
}

// ---- 5. 没有文件 = 不产生分节（老项目不会被判红） ----
{
  const dir = project(undefined);
  check("缺 system.json：返回 undefined（不新增噪音）", systemSection(dir, false) === undefined);
}

// ---- 6. 纯函数：空输入 ----
check("stripBaseEntries(undefined) = {version:1}", stableEqual(stripBaseEntries(undefined).spec, { version: 1 }));
check(
  "stripBaseEntries 能识别 base 中的字典拷贝",
  stripBaseEntries({ version: 1, dictionaries: defaultSystemSpec().dictionaries }).stripped.length ===
    defaultSystemSpec().dictionaries.length,
);

for (const dir of dirs) rmSync(dir, { recursive: true, force: true });

console.log("\n────────────────────────────────────────────────────────────");
if (failed === 0) {
  console.log(`✓ system.json 漂移检测：${passed} 项全部通过`);
  process.exit(0);
}
console.log(`✗ system.json 漂移检测：${passed} 通过 / ${failed} 失败：${failures.join("；")}`);
process.exit(1);
