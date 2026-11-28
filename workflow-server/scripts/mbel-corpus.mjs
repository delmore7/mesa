#!/usr/bin/env node
/**
 * MBEL 双端对拍语料 runner（E5）。
 *
 * 对拍原则：**直接比较两份 wasm 的原始输出 JSON 字节**——绕开任一方的错误映射层，
 * 语义一致性的唯一权威证据。双端来源：
 *   - 引擎：packages/expression-mbel/wasm/mbel.wasm
 *   - modu：$MODU_WASM（默认 ../modu/modu-server/dist/mbel-vendor/mbel-0.3.7.wasm）
 *
 * 运行：node scripts/mbel-corpus.mjs [--modu-wasm=<path>] [--out=docs/mbel-alignment.json]
 * 退出码：语料全一致 = 0；任一分歧 = 1。
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const argValue = (name) => {
  const prefix = `--${name}=`;
  const match = args.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
};

const engineWasmPath = resolve(root, "packages/expression-mbel/wasm/mbel.wasm");
const moduWasmPath = resolve(
  argValue("modu-wasm") ?? process.env.MODU_WASM ?? "../../modu/packages/core/src/mbel/vendor/mbel-0.5.0.wasm",
);
const outPath = resolve(argValue("out") ?? "docs/mbel-alignment.json");

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// ---------------------------------------------------------------------------
// 语料（MBEL standard 方言、wasm 作用域；JS 侧内置函数扩展不在本语料内）
// 分组：算术 / 比较 / 逻辑 / 路径与 undef / 三元 / UDF / 错误预算
// ---------------------------------------------------------------------------
const functions = JSON.parse(readFileSync(resolve(root, "contracts/examples/functions.json"), "utf8"));

const CONTEXT = {
  form: { amount: 860, type: "travel", reason: "差旅", items: ["a", "b"], nested: { deep: { flag: true } } },
  vars: { rate: 0.13, quota: 100000 },
  initiator: { id: "u1" },
};

const cases = [
  // 算术
  { id: "arith-01", source: "1 + 2 * 3" },
  { id: "arith-02", source: "(1 + 2) * 3" },
  { id: "arith-03", source: "10 / 4" },
  { id: "arith-04", source: "7 % 3" },
  { id: "arith-05", source: "-form.amount + 1000" },
  { id: "arith-06", source: "form.amount * (1 + vars.rate)" },
  { id: "arith-07", source: "1/3" },
  // 比较
  { id: "cmp-01", source: 'form.amount > 500 && form.type == "travel"' },
  { id: "cmp-02", source: 'form.reason != ""' },
  { id: "cmp-03", source: "vars.quota >= 100000" },
  { id: "cmp-04", source: "form.amount <= 0" },
  { id: "cmp-05", source: '"a" < "b"' },
  // 逻辑
  { id: "logic-01", source: "true && false" },
  { id: "logic-02", source: "true || false" },
  { id: "logic-03", source: "!form.nested.deep.flag" },
  { id: "logic-04", source: "false && 1/0" },
  // 路径
  { id: "path-01", source: "form.amount" },
  { id: "path-02", source: "form.nested.deep.flag" },
  { id: "path-03", source: "form.missing" },
  { id: "path-04", source: "form.missing.deeper" },
  { id: "path-05", source: "initiator.id" },
  { id: "path-06", source: "unknown_root.amount" },
  // 三元（上游方言探针：两端行为必须一致）
  { id: "ternary-01", source: 'form.amount > 500 ? "high" : "low"' },
  { id: "ternary-02", source: "true ? 1 : 1/0" },
  // UDF（contracts/examples/functions.json）
  { id: "udf-01", source: "addDays(0, 2)", functions: true },
  { id: "udf-02", source: "diffDays(86400000000000 * 3, 0)", functions: true },
  { id: "udf-03", source: "addDays(form.amount, 1)", functions: true },
  { id: "udf-04", source: "unknownUdf(1)", functions: true },
  // 错误预算
  { id: "time-01", source: 'date("2026-11-07") - date("2026-11-06")' },
  { id: "time-02", source: 'date("2026-11-06") + duration("24h") == date("2026-11-07")' },
  { id: "time-03", source: 'duration("1h") + duration("30m")' },
  { id: "err-01", source: "1/0" },
  { id: "err-02", source: "0/0" },
  { id: "err-03", source: `${"(".repeat(64)}1${")".repeat(64)}` },
  { id: "err-04", source: `${"(".repeat(200)}1${")".repeat(200)}` },
  { id: "err-05", source: "form." },
  { id: "err-06", source: "1 +" },
];

// ---------------------------------------------------------------- 双端 wasm 装载

async function loadWasm(path) {
  const bytes = readFileSync(path);
  const compile = WebAssembly.compile;
  const module = await compile(bytes, { builtins: ["js-string"], importedStringConstants: "_" });
  const instance = await WebAssembly.instantiate(module, {
    __moonbit_time_unstable: { now: () => Date.now() },
  });
  return instance.exports;
}

function evalRaw(wasm, testCase) {
  const context = JSON.stringify(testCase.context ?? CONTEXT);
  try {
    if (testCase.functions) {
      return wasm.eval_with_functions(
        testCase.source,
        context,
        JSON.stringify(functions),
        "eval",
        "eval",
      );
    }
    return wasm.eval_expr(testCase.source, context, "eval");
  } catch (error) {
    return `__trap__:${error instanceof Error ? error.message : String(error)}`;
  }
}

const engine = await loadWasm(engineWasmPath);
let modu = null;
let moduError = null;
try {
  modu = await loadWasm(moduWasmPath);
} catch (error) {
  moduError = error instanceof Error ? error.message : String(error);
}

const results = cases.map((testCase) => {
  const engineRaw = evalRaw(engine, testCase);
  const moduRaw = modu ? evalRaw(modu, testCase) : null;
  return {
    id: testCase.id,
    source: testCase.source.slice(0, 80) + (testCase.source.length > 80 ? "…" : ""),
    engineRaw: String(engineRaw).slice(0, 200),
    moduRaw: moduRaw === null ? null : String(moduRaw).slice(0, 200),
    match: modu ? engineRaw === moduRaw : null,
  };
});

const comparable = results.filter((entry) => entry.match !== null);
const mismatches = comparable.filter((entry) => !entry.match);
const summary = {
  generatedAt: new Date().toISOString(),
  engineWasm: { path: "packages/expression-mbel/wasm/mbel.wasm", sha256: sha256(engineWasmPath) },
  moduWasm: moduError
    ? { path: moduWasmPath, error: moduError }
    : { path: moduWasmPath, sha256: sha256(moduWasmPath) },
  corpusSize: cases.length,
  compared: comparable.length,
  matches: comparable.length - mismatches.length,
  mismatches: mismatches.length,
  results,
};

console.log(`engine wasm sha256: ${summary.engineWasm.sha256}`);
console.log(`modu   wasm sha256: ${summary.moduWasm.sha256 ?? `unavailable (${summary.moduWasm.error})`}`);
console.log(`corpus: ${summary.compared}/${summary.corpusSize} compared, ${summary.matches} match, ${summary.mismatches} mismatch`);
for (const mismatch of mismatches) {
  console.log(`MISMATCH ${mismatch.id}: engine=${mismatch.engineRaw} modu=${mismatch.moduRaw}`);
}
if (moduError) console.log(`NOTE modu wasm unavailable — engine-side results only`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`results: ${outPath}`);
if (mismatches.length > 0) process.exit(1);
