import assert from "node:assert/strict";
import test from "node:test";
import {
  ExpressionError,
  evaluateCondition,
  evaluateExpression,
  safeRuleEvaluator,
} from "../src/expression.ts";
import { evaluateRules, normalizeFieldAccess } from "../src/rules.ts";
import type { FormRule, RuleExpression, WorkflowForm } from "../src/types.ts";

function bool(source: string): RuleExpression {
  return { schemaVersion: "1.0", dialect: "standard", source, resultType: "boolean" };
}

const context = {
  form: { amount: 628000, type: "travel", costCenter: "", reason: "客户拜访" },
};

test("evaluates numeric comparisons used by the expense rule", () => {
  assert.equal(evaluateExpression(bool("form.amount > 500000"), context), true);
  assert.equal(evaluateExpression(bool("form.amount <= 500000"), context), false);
  assert.equal(evaluateExpression(bool("form.amount >= 628000"), context), true);
  assert.equal(evaluateExpression(bool("form.amount != 500000"), context), true);
});

test("composes comparisons and string values", () => {
  assert.equal(evaluateExpression(bool("form.amount > 500000 && form.type == 'travel'"), context), true);
  assert.equal(evaluateExpression(bool("form.amount > 500000 && form.type === 'meal'"), context), false);
  assert.equal(evaluateExpression(bool("form.type == 'meal' || form.amount > 100"), context), true);
  assert.equal(evaluateExpression(bool("!(form.type == 'travel')"), context), false);
  assert.equal(evaluateExpression(bool("form.costCenter == ''"), context), true);
  assert.equal(evaluateExpression(bool("form.reason + '!' == '客户拜访!'"), context), true);
});

test("supports parentheses and arithmetic", () => {
  assert.equal(evaluateExpression(bool("(form.amount / 100) * 2 == 12560"), context), true);
  assert.equal(evaluateExpression(bool("form.amount % 2 == 0"), context), true);
  assert.equal(evaluateExpression(bool("(form.amount > 1 && form.amount < 2) || true"), context), true);
});

test("rejects unsupported syntax and prototype access", () => {
  assert.throws(() => evaluateExpression(bool("form.amount >>> 2"), context), ExpressionError);
  assert.throws(() => evaluateExpression(bool("dangerous() == 1"), context), ExpressionError);
  assert.throws(
    () => evaluateExpression(bool("form.constructor == 1"), context),
    /原型属性/,
  );
  assert.throws(() => evaluateExpression(bool("form.amount >"), context), /表达式不完整/);
});

test("a custom evaluator can replace the local parser", () => {
  const expression = bool("form.amount > 500000");
  const calls: string[] = [];
  const result = evaluateCondition(expression, context, {
    evaluate(rule, ctx) {
      calls.push(rule.source);
      assert.equal(ctx.form.amount, 628000);
      return true;
    },
  });
  assert.equal(result, true);
  assert.deepEqual(calls, ["form.amount > 500000"]);
});

test("rules mark costCenter required when the amount passes the threshold", () => {
  const rules: FormRule[] = [
    {
      id: "cost-center-required",
      target: "costCenter",
      effect: "required",
      expression: bool("form.amount > 500000"),
      message: "金额超过 5000 元时必须填写成本中心",
    },
  ];
  const form = { rules } as WorkflowForm;

  const low = evaluateRules(form, { amount: 500000 }, { evaluator: safeRuleEvaluator });
  assert.equal(low.fields.costCenter?.required, false);

  const high = evaluateRules(form, { amount: 500001 }, { evaluator: safeRuleEvaluator });
  assert.equal(high.fields.costCenter?.required, true);
});

test("rule failures are reported without escaping the renderer", () => {
  const form = {
    rules: [
      {
        id: "bad",
        target: "costCenter",
        effect: "required",
        expression: bool("form.amount >"),
      },
    ],
  } as WorkflowForm;
  const result = evaluateRules(form, { amount: 1 });
  assert.equal(result.fields.costCenter?.required, false);
  assert.equal(result.errors[0]?.ruleId, "bad");
});

test("field access normalization follows the API permission shape", () => {
  assert.equal(normalizeFieldAccess({ visible: false, readonly: false, required: false }), "hidden");
  assert.equal(normalizeFieldAccess({ visible: true, readonly: true, required: false }), "read");
  assert.equal(normalizeFieldAccess({ visible: true, readonly: false, required: true }), "edit");
  assert.equal(normalizeFieldAccess("edit"), "edit");
  assert.equal(normalizeFieldAccess(undefined), undefined);
});

import { BUILTIN_FUNCTIONS } from "../src/expression.ts";

function expr(source: string) {
  return { schemaVersion: "1.0", dialect: "standard" as const, source, resultType: "boolean" as const };
}

test("ternary and builtins evaluate like the MBEL subset", () => {
  const context = { form: { amount: 860, type: "travel", text: "发票复印件" }, vars: {} };
  assert.equal(evaluateCondition(expr("form.amount > 100 ? true : false"), context), true);
  assert.equal(
    evaluateExpression(expr("form.amount > 1000 ? \"高\" : \"低\""), context),
    "低",
  );
  assert.equal(evaluateExpression(expr("contains(form.text, \"发票\")"), context), true);
  assert.equal(evaluateExpression(expr("form.text.startsWith(\"发票\")"), context), true);
  assert.equal(evaluateExpression(expr("upper(\"ab\")"), context), "AB");
  assert.equal(evaluateExpression(expr("max(form.amount, 100, 500)"), context), 860);
  assert.equal(evaluateExpression(expr("if(form.amount > 100, 1, 0)"), context), 1);
  assert.equal(evaluateExpression(expr("len(form.text)"), context), 5);
});

test("contract functions-file definitions compile and run", () => {
  const context = {
    form: { start: 0, end: 5 },
    vars: {},
    functions: {
      addDays: {
        name: "addDays",
        params: ["timestampNs", "days"],
        body: "timestampNs + days * 86400000000000",
      },
    },
  };
  assert.equal(evaluateExpression(expr("addDays(0, 2)"), context), 2 * 86400000000000);
});

test("unknown functions are rejected without touching host globals", () => {
  assert.throws(() => evaluateExpression(expr("fetch(\"http://x\")"), { form: {}, vars: {} }));
  assert.throws(() => evaluateExpression(expr("eval(\"1+1\")"), { form: {}, vars: {} }));
  assert.equal(typeof BUILTIN_FUNCTIONS.round, "function");
});
