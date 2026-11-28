#!/usr/bin/env node
/**
 * Contract/license CLI gate: `modu contract --json` handshake and `modu license verify` must work
 * from the source CLI and the repo dispatcher, using the contracts implementation.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "mesa-cli-"));
const licenseFile = path.join(tmp, "demo.license");
const badFile = path.join(tmp, "bad.license");
const menuGood = path.join(tmp, "menus.json");
const menuBad = path.join(tmp, "menus-bad.json");
const dsGood = path.join(tmp, "datasource.json");
const dsBad = path.join(tmp, "datasource-bad.json");
const modelGood = path.join(tmp, "models.json");
const modelBad = path.join(tmp, "models-bad.json");

function run(entry, args) {
  return spawnSync(process.execPath, ["--no-warnings", path.join(root, entry), ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

try {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublic = Buffer.from(publicKey.export({ format: "der", type: "spki" }))
    .subarray(-32)
    .toString("base64");
  const payload = JSON.stringify({
    customer: "cli-conformance",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  writeFileSync(licenseFile, `${Buffer.from(payload).toString("base64")}.${signature}`);
  writeFileSync(badFile, "not-a-license");
  writeFileSync(menuGood, JSON.stringify([{ id: "home", label: "首页", kind: "group" }]));
  writeFileSync(menuBad, JSON.stringify([{ id: "home", kind: "group" }]));
  writeFileSync(dsGood, JSON.stringify({ id: "demo-pg", kind: "postgrest", label: "Demo", baseUrl: "http://127.0.0.1:3000" }));
  writeFileSync(dsBad, JSON.stringify({ id: "pglite", kind: "pglite", label: "内置" }));
  writeFileSync(
    modelGood,
    JSON.stringify({ version: 1, models: [{ version: 1, id: "task", table: "task", title: "任务", columns: [{ name: "title", type: "string" }] }] }),
  );
  writeFileSync(
    modelBad,
    JSON.stringify({ version: 1, models: [{ version: 2, id: "task", table: "task", title: "任务", columns: [{ name: "title", type: "string" }] }] }),
  );

  const contract = run("modu-server/src/cli.ts", ["contract", "--json"]);
  assert.equal(contract.status, 0, contract.stderr);
  const info = JSON.parse(contract.stdout);
  assert.equal(info.package, "@modu/contracts");
  assert.equal(info.subpaths.includes("license"), true);
  const pkgVersion = JSON.parse(readFileSync(path.join(root, "packages/contracts/package.json"), "utf8")).version;
  assert.equal(info.version, pkgVersion, "contract version must match package version");

  const valid = run("modu-server/src/cli.ts", [
    "license",
    "verify",
    licenseFile,
    "--public-key",
    rawPublic,
    "--json",
  ]);
  assert.equal(valid.status, 0, valid.stderr);
  const validJson = JSON.parse(valid.stdout);
  assert.equal(validJson.ok, true);
  assert.equal(validJson.customer, "cli-conformance");

  const invalid = run("modu-server/src/cli.ts", [
    "license",
    "verify",
    badFile,
    "--public-key",
    rawPublic,
    "--json",
  ]);
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).ok, false);

  const viaDispatcher = run("scripts/modu.mjs", ["contract", "--json"]);
  assert.equal(viaDispatcher.status, 0, viaDispatcher.stderr);
  assert.equal(JSON.parse(viaDispatcher.stdout).package, "@modu/contracts");

  for (const [kind, good, bad] of [
    ["menu", menuGood, menuBad],
    ["datasource", dsGood, dsBad],
    ["model", modelGood, modelBad],
  ]) {
    const goodResult = run("modu-server/src/cli.ts", ["validate", "--kind", kind, good, "--json"]);
    assert.equal(goodResult.status, 0, `${kind} valid rejected: ${goodResult.stderr || goodResult.stdout}`);
    assert.equal(JSON.parse(goodResult.stdout).ok, true);
    const badResult = run("modu-server/src/cli.ts", ["validate", "--kind", kind, bad, "--json"]);
    assert.equal(badResult.status, 1, `${kind} invalid accepted`);
    assert.equal(JSON.parse(badResult.stdout).ok, false);
  }

  console.log("✓ contract/license/validate CLI: contract --json, license verify, menu/datasource/model --kind, dispatcher forwarding");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
