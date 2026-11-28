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

  console.log("✓ contract/license CLI: contract --json, valid/invalid license verify, dispatcher forwarding");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
