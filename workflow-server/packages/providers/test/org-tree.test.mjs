import assert from "node:assert/strict";
import { test } from "node:test";
import { buildOrgTree } from "../dist/org-tree.js";

test("builds a nested tree and keeps orphans as roots", () => {
  const tree = buildOrgTree([
    { id: "b", name: "B", parentId: "a", path: "/a/b" },
    { id: "a", name: "A", parentId: null, path: "/a" },
    { id: "c", name: "C", parentId: "missing", path: "/c" },
    { id: "d", name: "D", parentId: "b", path: "/a/b/d" },
  ]);
  assert.deepEqual(tree.map((node) => node.id).sort(), ["a", "c"]);
  const a = tree.find((node) => node.id === "a");
  assert.equal(a.children[0].id, "b");
  assert.equal(a.children[0].children[0].id, "d");
});

test("handles cycles without dropping nodes", () => {
  const tree = buildOrgTree([
    { id: "a", name: "A", parentId: "b", path: null },
    { id: "b", name: "B", parentId: "a", path: null },
  ]);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].id, "a");
  assert.equal(tree[0].children[0].id, "b");
});
