#!/usr/bin/env node
/**
 * Contracts conformance: the first P1 slice (menu) must behave the same through the contracts
 * package and through the core compatibility re-export.
 */
import assert from "node:assert/strict";
import { validateMenuItems as fromContracts } from "../packages/contracts/src/menu/menuSchema.ts";
import { validateMenuItems as fromCore } from "../packages/core/src/lowcode/menuSchema.ts";

const valid = [
  { id: "home", label: "首页", kind: "group" },
  { id: "res", label: "资源", kind: "resource", resourceId: "public.t", parentId: "home" },
];
const ok = fromContracts(valid);
assert.equal(ok.ok, true, `valid menu rejected: ${ok.errors.join("; ")}`);
assert.equal(ok.items?.length, 2);
assert.equal(ok.items?.[1]?.parentId, "home");

const missingResource = fromContracts([{ id: "res", label: "资源", kind: "resource" }]);
assert.equal(missingResource.ok, false);
assert.match(missingResource.errors.join("\n"), /resourceId/);

const duplicate = fromContracts([
  { id: "x", label: "一", kind: "group" },
  { id: "x", label: "二", kind: "group" },
]);
assert.match(duplicate.errors.join("\n"), /重复/);

const dangling = fromContracts([{ id: "x", label: "一", kind: "group", parentId: "nope" }]);
assert.match(dangling.errors.join("\n"), /不存在/);

assert.equal(fromCore, fromContracts, "core re-export must expose the same implementation");
console.log("✓ contracts: menu conformance (valid / missing resourceId / duplicate / dangling parent)");
