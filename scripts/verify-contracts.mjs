#!/usr/bin/env node
/**
 * Contracts conformance: the first P1 slice (menu) must behave the same through the contracts
 * package and through the core compatibility re-export.
 */
import assert from "node:assert/strict";
import { validateMenuItems as fromContracts } from "../packages/contracts/src/menu/menuSchema.ts";
import { validateMenuItems as fromCore } from "../packages/core/src/lowcode/menuSchema.ts";
import { parseModelsFile } from "../packages/contracts/src/model/modelFile.ts";
import { parseModelsFile as coreParseModelsFile } from "../packages/core/src/models/modelFile.ts";
import { sanitizeIdentifier, sqlTypeOf } from "../packages/contracts/src/model/types.ts";
import * as specContracts from "../packages/contracts/src/spec/types.ts";
import * as specCore from "../packages/core/src/spec/types.ts";
import * as logicContracts from "../packages/contracts/src/logic/types.ts";
import * as logicCore from "../packages/core/src/logic/types.ts";
import * as dateContracts from "../packages/contracts/src/logic/dateFormat.ts";
import * as dateCore from "../packages/core/src/logic/dateFormat.ts";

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

const bareModels = parseModelsFile([{ id: "task" }]);
assert.equal(bareModels.length, 1);
const envelopeModels = parseModelsFile({ version: 1, models: [{ id: "task" }] });
assert.equal(envelopeModels.length, 1);
assert.throws(() => parseModelsFile({ models: "nope" }), /models/);
assert.equal(sanitizeIdentifier("task_table"), "task_table");
assert.equal(sanitizeIdentifier("bad-name"), null);
assert.equal(sqlTypeOf("text"), "text");
assert.equal(coreParseModelsFile, parseModelsFile, "core re-export must expose the same implementation");

const pageSpec = { version: 2, id: "home", root: "root", elements: {} };
assert.equal(specContracts.isPageSpecV2(pageSpec), true);
assert.equal(specContracts.isPageSpecV2({ version: 2 }), false);
assert.equal(specContracts.toActionList(undefined).length, 0);
assert.equal(specContracts.toActionList({ type: "navigate" }).length, 1);
assert.equal(specCore.isPageSpecV2, specContracts.isPageSpecV2);
assert.equal(specCore.toActionList, specContracts.toActionList);
assert.equal(logicContracts.asMbelExpr("x"), "x");
assert.equal(logicContracts.asStepRef("s"), "s");
assert.equal(logicCore.asMbelExpr, logicContracts.asMbelExpr);
assert.equal(logicCore.STEP_REF_ROOTS, logicContracts.STEP_REF_ROOTS);
assert.equal(dateContracts.formatDateValue({ from: "2026-11-28" }), "2026-11-28");
assert.equal(dateContracts.formatDateValue({ from: "not-a-date" }), undefined);
assert.equal(dateCore.formatDateValue, dateContracts.formatDateValue);
console.log("✓ contracts: menu + model + spec/logic/date conformance (menu/model cases + PageSpec guard + action list + MBEL ctor + date format)");
