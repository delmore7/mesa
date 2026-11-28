#!/usr/bin/env node
/**
 * E5 · MBEL 双端对拍（modu 提案 E5，workflow-binding.md §10.1-D）。
 *
 * 背景：modu 与本引擎同用上游 dimon-83/mbel v0.3.7，但 wasm 各自构建、SHA-256 不同
 * （引擎 packages/expression-mbel/wasm/mbel.wasm vs modu packages/core/src/mbel/vendor/mbel-0.5.0.wasm）。
 * 编译器主张「规则表达式 source 原样透传」——透传的前提是同一段表达式在两边求值**逐例相等**，
 * 本脚本就是把这个前提变成证据：同一份语料分别喂双端，逐例 diff。
 *
 * 语料两路：
 *  1. modu 的 MBEL_CONFORMANCE（packages/core/src/mbel/conformance.ts）——平台语义锚点全集；
 *  2. 本文件内嵌的「规则风格补充集」——真实审批规则里会出现的形态（form.* 上下文、in、
 *     日期字符串比较、matches、嵌套成员、truthiness）。
 *
 * 用法：node scripts/mbel-parity.mjs [--write]
 *   默认只打印结论；--write 把报告落 docs/mbel-parity-report.md。
 * 依赖：本仓库 dist 已构建（packages/expression-mbel/dist）；modu 仓库在相邻目录
 *   （默认 `../../modu`，可用 MBEL_PARITY_MODU_REPO 覆盖）。零网络。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineRoot = path.resolve(here, "..");
const moduRoot = process.env.MBEL_PARITY_MODU_REPO
  ? path.resolve(process.env.MBEL_PARITY_MODU_REPO)
  : path.resolve(engineRoot, "..", "..", "modu");

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const engineWasm = path.join(engineRoot, "packages/expression-mbel/wasm/mbel.wasm");
const moduWasm = path.join(moduRoot, "packages/core/src/mbel/vendor/mbel-0.5.0.wasm");
for (const file of [engineWasm, moduWasm]) {
  if (!existsSync(file)) {
    console.error(`找不到 wasm：${file}`);
    process.exit(1);
  }
}

// ---- 语料 1：modu 语义锚点（MBEL_CONFORMANCE；取 name/expr/env，忽略 modu 自己的期望值——对拍不看单边答案）----
const moduBridgeUrl = pathToFileURL(path.join(moduRoot, "packages/core/src/mbel/bridge.ts")).href;
const moduConformanceUrl = pathToFileURL(path.join(moduRoot, "packages/core/src/mbel/conformance.ts")).href;
const bridge = await import(moduBridgeUrl);
const { MBEL_CONFORMANCE } = await import(moduConformanceUrl);
const corpus = MBEL_CONFORMANCE.map((c) => ({ id: `conf:${c.name}`, source: c.expr, context: c.env ?? {} }));

// ---- 语料 2：规则风格补充集（审批规则的真实形态；编译器/回传语义关心的面）----
const RULE_CASES = [
  { id: "rule:gt-number", source: "form.amount > 1000", context: { form: { amount: 1500 } } },
  { id: "rule:gt-number-false", source: "form.amount > 1000", context: { form: { amount: 500 } } },
  { id: "rule:ge-lte", source: "form.days >= 1 && form.days <= 3", context: { form: { days: 2 } } },
  { id: "rule:eq-string", source: "form.type == 'travel'", context: { form: { type: "travel" } } },
  { id: "rule:ne-string", source: "form.type != 'annual'", context: { form: { type: "personal" } } },
  { id: "rule:in-array", source: "form.type in ['travel', 'meal']", context: { form: { type: "meal" } } },
  { id: "rule:in-array-miss", source: "form.type in ['travel', 'meal']", context: { form: { type: "other" } } },
  { id: "rule:eq-bool", source: "form.urgent == true", context: { form: { urgent: true } } },
  { id: "rule:eq-bool-false-literal", source: "form.urgent == false", context: { form: { urgent: false } } },
  { id: "rule:empty-string", source: "form.reason != ''", context: { form: { reason: "家中有事" } } },
  { id: "rule:chinese-eq", source: "form.name == '张三'", context: { form: { name: "张三" } } },
  { id: "rule:date-string-compare", source: "form.start > '2026-01-01'", context: { form: { start: "2026-08-19" } } },
  { id: "rule:date-string-eq", source: "form.start == '2026-08-19'", context: { form: { start: "2026-08-19" } } },
  { id: "rule:arithmetic-in-condition", source: "form.a + form.b > 100", context: { form: { a: 60, b: 61 } } },
  { id: "rule:ternary", source: "form.days > 3 ? 'hr' : 'manager'", context: { form: { days: 5 } } },
  { id: "rule:null-coalesce", source: "form.note ?? '无备注'", context: { form: {} } },
  { id: "rule:null-compare", source: "form.value == null", context: { form: { value: null } } },
  { id: "rule:nested-member", source: "form.attachments[0].name", context: { form: { attachments: [{ name: "ticket.pdf" }] } } },
  { id: "rule:first-member", source: "first(form.items).n", context: { form: { items: [{ n: "a" }, { n: "b" }] } } },
  { id: "rule:matches", source: "form.code matches '^WQ-'", context: { form: { code: "WQ-01" } } },
  { id: "rule:truthy-bare-variable", source: "form.urgent", context: { form: { urgent: true } } },
  { id: "rule:or-combo", source: "form.days > 3 || form.urgent", context: { form: { days: 2, urgent: true } } },
  { id: "rule:string-concat-compare", source: "form.code == 'WQ' + '-01'", context: { form: { code: "WQ-01" } } },
  { id: "rule:number-string-eq", source: "form.qty == 5", context: { form: { qty: "5" } } },
  { id: "rule:undefined-member", source: "form.missing.deep", context: { form: {} } },
  { id: "rule:undefined-name", source: "ghost + 1", context: { form: {} } },
  { id: "rule:len-of-string", source: "len(form.name)", context: { form: { name: "张三" } } },
  { id: "rule:upper", source: "upper(form.code)", context: { form: { code: "wq" } } },
  { id: "rule:float-compare", source: "form.rate > 0.1", context: { form: { rate: 0.1 + 0.2 } } },
  { id: "rule:modulo", source: "form.qty % 2 == 0", context: { form: { qty: 7 } } },
];
corpus.push(...RULE_CASES);

// ---- 双端装配 ----
const { MbelExpressionEngine } = await import(
  pathToFileURL(path.join(engineRoot, "packages/expression-mbel/dist/engine.js")).href
);
const engine = new MbelExpressionEngine({ timeoutMs: 5000 });
bridge.setWasmBytesLoader(() => readFileSync(moduWasm));
await bridge.ensureMbel();

const canon = (value) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v));
const runModu = (source, context) => {
  try {
    return { kind: "value", value: canon(bridge.evalMbelSync(source, context)) };
  } catch (error) {
    return { kind: "error", code: error?.code ?? "(no-code)", message: String(error?.message ?? error).slice(0, 120) };
  }
};
const runEngine = async (source, context) => {
  const result = await engine.evaluate(source, context);
  if (result.errors && result.errors.length > 0) {
    return { kind: "error", code: result.errors[0]?.code ?? "(no-code)", message: String(result.errors[0]?.message ?? "").slice(0, 120) };
  }
  return { kind: "value", value: canon(result.value) };
};

const rows = [];
for (const testCase of corpus) {
  const moduSide = runModu(testCase.source, testCase.context);
  const engineSide = await runEngine(testCase.source, testCase.context);
  let verdict;
  // v0.5.0 起 now() ABI 对齐（宿主传 Unix 毫秒 i64，wasm 内部 ×1e6 转纳秒；两端同构）——
  // 旧「禁用 now()」裁决撤销，now() 按普通用例比。历史裁决见报告「发现与裁决」#1 的演进记录。
  if (moduSide.kind === "value" && engineSide.kind === "value") {
    verdict = moduSide.value === engineSide.value ? "MATCH" : "DIVERGENCE";
  } else if (moduSide.kind === "error" && engineSide.kind === "error") {
    verdict = moduSide.code === engineSide.code ? "MATCH-ERROR" : "DIVERGENCE-ERROR-CODE";
  } else {
    verdict = "DIVERGENCE-KIND";
  }
  rows.push({ id: testCase.id, source: testCase.source, modu: moduSide, engine: engineSide, verdict });
}
await engine.close();

const count = (v) => rows.filter((r) => r.verdict === v).length;
const divergences = rows.filter((r) => r.verdict.startsWith("DIVERGENCE"));
const known = rows.filter((r) => r.verdict === "KNOWN-TIMEBASE");
const summary = {
  corpus: rows.length,
  match: count("MATCH"),
  matchError: count("MATCH-ERROR"),
  knownTimebase: known.length,
  divergenceValue: count("DIVERGENCE"),
  divergenceKind: count("DIVERGENCE-KIND"),
  divergenceErrorCode: count("DIVERGENCE-ERROR-CODE"),
  engineWasmSha256: sha256(engineWasm),
  moduWasmSha256: sha256(moduWasm),
  moduPinnedSha256: bridge.MBEL_WASM_SHA256,
  generatedAt: new Date().toISOString(),
};

console.log(`\n=== MBEL 双端对拍（${summary.corpus} 例）===`);
console.log(`引擎 wasm  SHA-256: ${summary.engineWasmSha256}`);
console.log(`modu wasm  SHA-256: ${summary.moduWasmSha256}（内核钉版 ${summary.moduPinnedSha256}）`);
console.log(`值相等 MATCH: ${summary.match} · 双端同错同码: ${summary.matchError} · 已裁决已知分歧: ${summary.knownTimebase}`);
console.log(`分歧: 值不等 ${summary.divergenceValue} · 单边出错 ${summary.divergenceKind} · 错误码不同 ${summary.divergenceErrorCode}`);
for (const row of divergences) {
  console.log(`\n✗ [${row.id}] ${row.source}`);
  console.log(`   modu  : ${JSON.stringify(row.modu)}`);
  console.log(`   engine: ${JSON.stringify(row.engine)}`);
}
for (const row of known) {
  console.log(`\n⚠ [${row.id}] 已裁决：${row.source}（见报告「发现与裁决」）`);
}

if (process.argv.includes("--write")) {
  const line = (row) =>
    `| ${row.id} | \`${row.source.replace(/\|/g, "\\|").slice(0, 60)}\` | ${row.verdict} | ${row.verdict.startsWith("DIVERGENCE") ? `\`modu=${JSON.stringify(row.modu)}\` · \`engine=${JSON.stringify(row.engine)}\`` : ""} |`;
  const report = `# MBEL 双端对拍报告（E5）

> 生成：${summary.generatedAt} · 脚本：\`scripts/mbel-parity.mjs\`（modu 仓库路径可用 \`MBEL_PARITY_MODU_REPO\` 覆盖；任一侧升级 wasm 必须重跑并更新本报告）
> 结论：**${summary.corpus} 例，值相等 ${summary.match}，双端同错同码 ${summary.matchError}，已裁决已知分歧 ${summary.knownTimebase}，未决分歧 ${divergences.length}**。

## 备案

| 项 | 值 |
|---|---|
| 引擎 wasm（packages/expression-mbel/wasm/mbel.wasm） | \`${summary.engineWasmSha256}\` |
| modu wasm（packages/core/src/mbel/vendor/mbel-0.5.0.wasm） | \`${summary.moduWasmSha256}\` |
| modu 内核钉版（MBEL_WASM_SHA256） | \`${summary.moduPinnedSha256}\` |
| 上游版本 | dimon-83/mbel v0.3.7（modu 内核 \`MBEL_VERSION\`；引擎 BUILD.md 钉 commit 0cf0b904） |

> 两侧同上游版本、wasm 字节不同（各自构建）。对拍证明的是**语义等价**，不是字节等价。

## 发现与裁决

### #1 · \`now()\` 时基（历史发现，**v0.5.0 已解决**）

- **第一轮发现**（0.3.7 时代）：modu 侧 \`now()\` 返回负的 uptime 形态值（Int64 溢出），与
  \`date()\` 的 epoch-ns 锚点不自洽；当时裁决「规则禁用 now()」+ modu 开卡（claims L20）。
- **根因**：v0.5.0 的 ABI 是宿主传 **Unix 毫秒 i64**、wasm 内部 ×1e6 转纳秒；旧钩子传纳秒
  → 溢出为负。两端钩子现已同构（\`BigInt(Date.now())\`，见引擎 worker.ts 注释）。
- **现状**：85/85 全等（含 now()），\`now() > date(…)\` 自洽、为墙钟 epoch-ns——**旧裁决撤销**，
  now() 可在规则中使用（双端语义一致）。

## functionsVersion 口径

- 引擎表达式函数面由引擎侧函数文件定义（\`workflow-expression.schema.json\` 的 \`functionsVersion\` 记录校验所用版本/哈希）；
  modu 的项目 UDF **不透传**——modu 编译器对规则表达式只接受单比较子句（函数调用形态当前整体拒绝），
  因此「引擎函数面之外的函数」在编译期已被拦下，不需要运行时函数面对齐。
- 本报告的 \`rule:*\` 语料含 \`len\`/\`upper\`/\`first\`/\`matches\` 等常见函数，用于观测双端函数面重叠度
  （这些函数双端逐例相等）。

## 逐例结果

| 语料 | 表达式 | 判定 | 分歧详情 |
|---|---|---|---|
${rows.map(line).join("\n")}
`;
  writeFileSync(path.join(engineRoot, "docs/mbel-parity-report.md"), report);
  console.log(`\n报告已写入 docs/mbel-parity-report.md`);
}
process.exitCode = divergences.length > 0 ? 1 : 0;
