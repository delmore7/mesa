import assert from "node:assert/strict";
import { test } from "node:test";
import {
  UNCATEGORIZED,
  categoryParts,
  categoryTone,
  flattenCategory,
  groupByCategory,
  rootCategory,
  type DefinitionSummary,
} from "../src/categories.ts";

function definition(
  key: string,
  category: string | null = null,
): DefinitionSummary {
  return {
    key,
    name: key,
    category,
    latestVersion: "1.0.0",
    latestPublishedVersion: "1.0.0",
    updatedAt: "2026-10-20T00:00:00Z",
  };
}

test("splits slash paths and blanks into the fallback bucket", () => {
  assert.deepEqual(categoryParts("财务类/报销管理"), ["财务类", "报销管理"]);
  assert.deepEqual(categoryParts("  行政办公类 / 用车  "), ["行政办公类", "用车"]);
  assert.deepEqual(categoryParts(null), [UNCATEGORIZED]);
  assert.deepEqual(categoryParts("  /  "), [UNCATEGORIZED]);
  assert.equal(rootCategory("财务类/报销管理"), "财务类");
  assert.equal(rootCategory(null), UNCATEGORIZED);
});

test("files a definition at its deepest level only", () => {
  const groups = groupByCategory([definition("a", "财务类/报销管理")]);
  assert.equal(groups.length, 1);
  const finance = groups[0]!;
  assert.equal(finance.name, "财务类");
  // The parent counts it but does not list it; the leaf does.
  assert.equal(finance.definitions.length, 0);
  assert.equal(finance.children.length, 1);
  assert.equal(finance.children[0]!.definitions[0]!.key, "a");
});

test("parent counts cover the whole subtree", () => {
  const groups = groupByCategory([
    definition("a", "财务类/报销管理"),
    definition("b", "财务类/报销管理"),
    definition("c", "财务类/付款"),
    definition("d", "财务类"),
  ]);
  const finance = groups.find((group) => group.name === "财务类")!;
  assert.equal(finance.count, 4);
  assert.equal(finance.definitions.length, 1);
  assert.equal(finance.definitions[0]!.key, "d");
  const reimbursement = finance.children.find((group) => group.name === "报销管理")!;
  assert.equal(reimbursement.count, 2);
  assert.deepEqual(
    finance.children.map((child) => child.name),
    ["报销管理", "付款"],
  );
});

test("roots sort by size with 未分类 last", () => {
  const groups = groupByCategory([
    definition("x"),
    definition("a", "人事类"),
    definition("b", "人事类"),
    definition("c", "行政类"),
  ]);
  assert.deepEqual(
    groups.map((group) => group.name),
    ["人事类", "行政类", UNCATEGORIZED],
  );
});

test("path is unique across the tree and tone is stable", () => {
  const groups = groupByCategory([
    definition("a", "财务类/报销管理"),
    definition("b", "行政类/报销管理"),
  ]);
  const paths: string[] = [];
  const walk = (nodes: typeof groups): void => {
    for (const node of nodes) {
      paths.push(node.path);
      walk(node.children);
    }
  };
  walk(groups);
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(paths.includes("财务类/报销管理"));

  assert.equal(categoryTone("财务类/报销管理"), categoryTone("财务类/付款"));
  assert.notEqual(categoryTone("财务类"), categoryTone("人事类"));
});

test("an empty list yields no groups", () => {
  assert.deepEqual(groupByCategory([]), []);
});

test("flatten emits every flow, including the ones under a sub-category", () => {
  const groups = groupByCategory([
    definition("top", "财务类"),
    definition("r1", "财务类/报销管理"),
    definition("r2", "财务类/报销管理"),
    definition("pay", "财务类/资金付款"),
  ]);
  const rows = flattenCategory(groups[0]!);
  assert.deepEqual(
    rows.map((row) => (row.kind === "flow" ? row.key : `#${row.group.name}`)),
    ["top", "#报销管理", "r1", "r2", "#资金付款", "pay"],
  );
  // Nothing is dropped: heading rows plus flows account for every definition.
  assert.equal(rows.filter((row) => row.kind === "flow").length, 4);
});

test("flatten keeps a leaf-only category as a flat flow list", () => {
  const groups = groupByCategory([definition("a", "法务"), definition("b", "法务")]);
  const rows = flattenCategory(groups[0]!);
  assert.deepEqual(rows.map((row) => row.kind), ["flow", "flow"]);
});
