#!/usr/bin/env node
/**
 * Built-package gate: the tsc output must be importable and the npm tarball must contain JS + d.ts,
 * never raw TypeScript source.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { validateMenuItems } from "../packages/contracts/dist/menu/menuSchema.js";
import { validateDescriptorInput } from "../packages/contracts/dist/datasource/operations.js";
import { formatDateValue } from "../packages/contracts/dist/logic/dateFormat.js";
import { parseModelsFile } from "../packages/contracts/dist/model/modelFile.js";
import { verifyLicense } from "../packages/contracts/dist/license/verify.js";
import { CONTRACTS_VERSION } from "../packages/contracts/dist/version.js";

const root = path.resolve(import.meta.dirname, "..");
const pkgDir = path.join(root, "packages/contracts");
assert.equal(existsSync(path.join(pkgDir, "dist/index.js")), true, "dist/index.js missing");
assert.equal(existsSync(path.join(pkgDir, "dist/index.d.ts")), true, "dist/index.d.ts missing");
const pkgVersion = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
assert.equal(CONTRACTS_VERSION, pkgVersion, "dist version must match package version");

assert.equal(validateMenuItems([{ id: "home", label: "首页", kind: "group" }]).ok, true);
assert.equal(validateDescriptorInput({ id: "demo-pg", kind: "postgrest", label: "Demo", baseUrl: "http://127.0.0.1:3000" }).ok, true);
assert.equal(parseModelsFile({ version: 1, models: [{ id: "task" }] }).length, 1);
assert.equal(formatDateValue({ from: "2026-11-28" }), "2026-11-28");

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublic = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("base64");
const payload = JSON.stringify({ customer: "dist", issuedAt: new Date().toISOString() });
const license = `${Buffer.from(payload).toString("base64")}.${sign(null, Buffer.from(payload), privateKey).toString("base64")}`;
assert.equal(verifyLicense(license, rawPublic).ok, true, "dist license verify failed");

const packed = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: pkgDir, encoding: "utf8" }),
)[0];
const files = packed.files.map((file) => file.path);
assert.equal(files.includes("dist/index.js"), true, "pack missing dist/index.js");
assert.equal(files.includes("dist/index.d.ts"), true, "pack missing dist/index.d.ts");
assert.equal(files.includes("conformance/contracts.json"), true, "pack missing conformance/contracts.json");
assert.equal(files.includes("conformance/README.md"), true, "pack missing conformance/README.md");
assert.equal(
  files.some((file) => file.endsWith(".ts") && !file.endsWith(".d.ts")),
  false,
  "pack must not ship raw .ts source (d.ts is expected)",
);
console.log(`✓ contracts dist: ${files.length} packed files, JS+d.ts importable, no raw TS source`);
