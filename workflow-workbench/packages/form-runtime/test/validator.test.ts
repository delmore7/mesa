import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowForm } from "../src/types.ts";
import { clearHiddenValues, prepareSubmission } from "../src/rules.ts";
import { issuesByField, validateFormValues } from "../src/validator.ts";

const form: WorkflowForm = {
  schemaVersion: "1.0",
  key: "expense-form",
  name: "费用报销",
  version: "1.0.0",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    required: ["type", "reason", "amount", "occurredAt", "backup"],
    properties: {
      type: {
        type: "string",
        enum: ["travel", "meal", "office"],
        "x-wf": { label: "报销类型", widget: "select" },
      },
      reason: {
        type: "string",
        minLength: 2,
        maxLength: 10,
        "x-wf": { label: "报销事由", widget: "textarea" },
      },
      amount: {
        type: "integer",
        minimum: 0,
        maximum: 100000000,
        "x-wf": { label: "金额", widget: "number" },
      },
      occurredAt: {
        type: "string",
        format: "date",
        "x-wf": { label: "发生日期", widget: "date" },
      },
      attachment: {
        type: "array",
        maxItems: 2,
        items: { type: "string" },
        "x-wf": { label: "附件", widget: "attachment" },
      },
      backup: { type: "string", "x-wf": { label: "主管", widget: "person" } },
      costCenter: { type: "string", "x-wf": { label: "成本中心", widget: "input" } },
    },
  },
  uiSchema: {
    layout: [{ type: "section", title: "报销信息", fields: ["type", "reason", "amount"] }],
  },
};

const valid = {
  type: "travel",
  reason: "客户拜访",
  amount: 628000,
  occurredAt: "2026-10-18",
  backup: "u-1002",
};

function codes(data: Record<string, unknown>, options = {}): string[] {
  return validateFormValues(data, form, options).map((issue) => issue.code);
}

test("accepts a valid document", () => {
  assert.deepEqual(validateFormValues(valid, form), []);
});

test("enforces required, including dynamic required fields", () => {
  const missing = codes({ ...valid, reason: "" });
  assert.ok(missing.includes("required"));
  assert.equal(missing.filter((code) => code === "required").length, 1);

  const dynamic = validateFormValues(valid, form, { required: ["costCenter"] });
  assert.equal(dynamic.length, 1);
  assert.equal(dynamic[0]?.path, "costCenter");
  assert.match(dynamic[0]?.message ?? "", /成本中心/);
});

test("enforces enum, numeric bounds and integer type", () => {
  assert.ok(codes({ ...valid, type: "hotel" }).includes("enum"));
  assert.ok(codes({ ...valid, amount: -1 }).includes("minimum"));
  assert.ok(codes({ ...valid, amount: 100000001 }).includes("maximum"));
  assert.ok(codes({ ...valid, amount: 12.5 }).includes("type"));
});

test("enforces string length and date format", () => {
  assert.ok(codes({ ...valid, reason: "x" }).includes("min_length"));
  assert.ok(codes({ ...valid, reason: "这是一段超过十个字符的报销事由" }).includes("max_length"));
  assert.ok(codes({ ...valid, occurredAt: "2026-02-30" }).includes("format"));
  assert.ok(codes({ ...valid, occurredAt: "18/10/2026" }).includes("format"));
});

test("enforces array bounds, items and additionalProperties", () => {
  assert.ok(codes({ ...valid, attachment: ["a", "b", "c"] }).includes("max_items"));
  assert.ok(codes({ ...valid, attachment: ["a", 2] }).includes("type"));
  assert.ok(codes({ ...valid, unknownField: true }).includes("additional_property"));
});

test("groups issues by top-level field", () => {
  const grouped = issuesByField(validateFormValues({ ...valid, amount: -2 }, form));
  assert.equal(grouped.amount?.[0]?.code, "minimum");
});

test("clears hidden values and builds edit-only submissions", () => {
  const cleared = clearHiddenValues({ ...valid, costCenter: "CC-1" }, ["costCenter"]);
  assert.equal("costCenter" in cleared.data, false);
  assert.deepEqual(cleared.removed, ["costCenter"]);

  const submission = prepareSubmission(
    { ...valid, costCenter: "CC-1" },
    { hidden: ["backup"], editable: ["reason", "costCenter"] },
  );
  assert.deepEqual(submission.data, { reason: valid.reason, costCenter: "CC-1" });
  assert.deepEqual(submission.removed, ["backup"]);
});
