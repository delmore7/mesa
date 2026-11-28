import assert from "node:assert/strict";
import { test } from "node:test";
import { MbelExpressionEngine } from "../dist/index.js";

const engine = new MbelExpressionEngine({ timeoutMs: 500 });

test("evaluates a workflow condition with context", async () => {
  const result = await engine.evaluate("form.amount > 500000 && form.type == \"travel\"", {
    form: { amount: 600000, type: "travel" },
  });
  assert.equal(result.errors.length, 0);
  assert.equal(result.value, true);
  assert.equal(result.type, "boolean");
});

test("validates unknown and undefined names", async () => {
  const unknown = await engine.validate("unknownName > 1", { form: { amount: 1 } });
  assert.equal(unknown.valid, false);
  assert.equal(unknown.errors[0].code, "EXPR_UNKNOWN_NAME");

  const undefinedField = await engine.validate("form.missing", { form: { amount: 1 } });
  assert.equal(undefinedField.valid, false);
  assert.equal(undefinedField.errors[0].code, "EXPR_UNDEFINED_VALUE");

  const syntax = await engine.validate("1 +", {});
  assert.equal(syntax.valid, false);
  assert.equal(syntax.errors[0].code, "EXPR_SYNTAX");
});

test("evaluates date/duration in nanoseconds", async () => {
  const result = await engine.evaluate(
    'date("2024-01-01") + duration("24h") == date("2024-01-02")',
    {},
  );
  assert.equal(result.errors.length, 0);
  assert.equal(result.value, true);
});

test("now() works with the v0.5.0 i64 BigInt-ms clock host", async () => {
  // v0.5.0 的 __moonbit_time_unstable.now 是 i64 导入：宿主必须返回 BigInt 毫秒。
  // 回归锁：传毫秒 Number 曾抛 "Cannot convert … to a BigInt"，
  // 传纳秒值曾让 now() Int64 溢出为负。
  const result = await engine.evaluate(
    'now() > date("2026-01-01") && now() - duration("1h") < now()',
    {},
  );
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  assert.equal(result.value, true);
});

test("reports structured $code from the v0.5.0 error envelope", async () => {
  const result = await engine.evaluate("nope(1)", {});
  assert.equal(result.errors.length, 1);
  // eval 模式的未知函数运行时错误带结构化码（0.5.0 新增 $code）。
  assert.equal(result.errors[0].code, "EXPR_UNKNOWN_NAME");
});

test("normalizes undefined and non-finite results", async () => {
  const undef = await engine.evaluate("form.missing", { form: {} });
  assert.equal(undef.errors[0].code, "EXPR_UNDEFINED_VALUE");
  const inf = await engine.evaluate("1 / 0", {});
  assert.equal(inf.errors[0].code, "EXPR_NON_FINITE");
});

test("reports budget exhaustion", async () => {
  const result = await engine.evaluate("sum(1..10000001)", {});
  assert.equal(result.errors[0].code, "EXPR_BUDGET_EXCEEDED");
});

test("supports expression-defined functions", async () => {
  const result = await engine.evaluate("addDays(now, 2)", { now: 1000 }, {
    functions: {
      version: 1,
      functions: [{ name: "addDays", params: ["ts", "days"], body: "ts + days * 86400000000000" }],
    },
  });
  assert.equal(result.errors.length, 0);
  assert.equal(result.value, 1000 + 2 * 86400000000000);
});

test("enforces the wall-clock timeout", async () => {
  const slow = new MbelExpressionEngine({ timeoutMs: 1 });
  try {
    const result = await slow.evaluate("sum(1..1000001)", {});
    assert.equal(result.errors[0].code, "EXPR_TIMEOUT");
  } finally {
    await slow.close();
  }
});

test.after(async () => {
  await engine.close();
});
