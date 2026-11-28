import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addIsoDurationWorkdays,
  defaultIsWorkday,
  buildBusinessKey,
  evaluateBoolean,
  evaluateFormRules,
  expressionProblems,
  inspectDefinition,
  validateBusinessKeyRule,
  validateFormData,
} from "../dist/index.js";

const expenseDefinition = {
  schemaVersion: "1.0",
  key: "expense-approval",
  name: "费用报销审批",
  version: "1.0.0",
  settings: {},
  nodes: [
    { id: "start", type: "start", name: "开始" },
    {
      id: "approve-mgr",
      type: "approval",
      name: "主管审批",
      config: {
        assignee: { source: "initiator" },
        mode: "any",
      },
    },
    { id: "end", type: "end", name: "结束" },
  ],
  edges: [
    { id: "e1", source: "start", target: "approve-mgr" },
    { id: "e2", source: "approve-mgr", target: "end" },
  ],
  form: { key: "expense-form", version: "1.0.0" },
};

test("inspectDefinition accepts a valid graph", () => {
  assert.deepEqual(inspectDefinition(expenseDefinition), []);
});

test("inspectDefinition reports dangling edges", () => {
  const problems = inspectDefinition({
    ...expenseDefinition,
    edges: [...expenseDefinition.edges, { id: "e3", source: "approve-mgr", target: "ghost" }],
  });
  assert.deepEqual(problems.map((problem) => problem.code), ["UNKNOWN_EDGE_NODE"]);
});

test("expression engine evaluates comparisons and paths", () => {
  const context = { form: { amount: 860, type: "travel" }, vars: {} };
  assert.equal(evaluateBoolean("form.amount > 500", context), true);
  assert.equal(evaluateBoolean("form.type == \"meal\"", context), false);
});

test("expression problems are reported for broken syntax", () => {
  assert.ok(expressionProblems("form.amount >").length > 0);
  assert.deepEqual(expressionProblems("form.amount > 100"), []);
});

test("form rules apply value effects in order", () => {
  const form = {
    schemaVersion: "1.0",
    key: "f",
    name: "f",
    version: "1.0.0",
    jsonSchema: {
      type: "object",
      properties: {
        amount: { type: "number" },
        level: { type: "string" },
      },
      additionalProperties: false,
    },
    uiSchema: { layout: [] },
    rules: [
      {
        id: "r1",
        target: "level",
        effect: "value",
        expression: {
          schemaVersion: "1.0",
          dialect: "standard",
          source: "\"high\"",
          resultType: "string",
        },
      },
    ],
  };
  const result = evaluateFormRules(form, { amount: 860 }, { form: { amount: 860 }, vars: {} });
  assert.equal(result.data.level, "high");
  assert.equal(result.state.level.value, "high");
});

test("form validation rejects unknown and missing fields", () => {
  const form = {
    schemaVersion: "1.0",
    key: "f",
    name: "f",
    version: "1.0.0",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: { reason: { type: "string" } },
    },
    uiSchema: { layout: [] },
  };
  const ok = validateFormData(form, { reason: "x" }, { context: { form: {}, vars: {} } });
  assert.equal(ok.valid, true);
  const missing = validateFormData(form, {}, { context: { form: {}, vars: {} } });
  assert.equal(missing.valid, false);
  const extra = validateFormData(form, { reason: "x", ghost: 1 }, { context: { form: {}, vars: {} } });
  assert.equal(extra.valid, false);
});

test("business key builder formats prefix, date and sequence", () => {
  const now = new Date("2026-11-06T00:00:00Z");
  const rule = {
    enabled: true,
    prefix: "BX",
    dateFormat: "YYYYMMDD",
    sequenceLength: 4,
    sequenceReset: "never",
  };
  const parts = buildBusinessKey(rule, 12, now);
  assert.equal(parts.value, "BX-20261106-0012");
  assert.equal(parts.period, "all");
  assert.equal(validateBusinessKeyRule(rule), null);
  assert.match(
    validateBusinessKeyRule({ ...rule, sequenceReset: "monthly" }),
    /YYYYMM/,
  );
});

test("addIsoDurationWorkdays skips weekends and honours overrides", () => {
  // 周五 2026-11-13（UTC）+1 天 → 落周一 2026-11-16
  const friday = new Date("2026-11-13T10:00:00Z");
  const monday = addIsoDurationWorkdays(friday, "P1D");
  assert.equal(monday?.toISOString().slice(0, 10), "2026-11-16");
  // 两天跨周末：周五 +2 天 → 周二
  const tuesday = addIsoDurationWorkdays(friday, "P2D");
  assert.equal(tuesday?.toISOString().slice(0, 10), "2026-11-17");
  // 节假日覆盖：11-16 被标成假期 → +1 天落到周二
  const shifted = addIsoDurationWorkdays(friday, "P1D", (day) =>
    day === "2026-11-16" ? false : defaultIsWorkday(new Date(`${day}T00:00:00Z`)),
  );
  assert.equal(shifted?.toISOString().slice(0, 10), "2026-11-17");
  // 调休上班：周六 11-14 被标成工作日 → 周五 +1 天落周六
  const makeup = addIsoDurationWorkdays(friday, "P1D", (day) =>
    day === "2026-11-14" ? true : defaultIsWorkday(new Date(`${day}T00:00:00Z`)),
  );
  assert.equal(makeup?.toISOString().slice(0, 10), "2026-11-14");
  // 非法 duration 透传 null
  assert.equal(addIsoDurationWorkdays(friday, "bogus"), null);
});
