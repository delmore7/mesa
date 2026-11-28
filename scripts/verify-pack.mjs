#!/usr/bin/env node
/**
 * base pack gate: format validation + signature verification only.
 * Install/upgrade/rollback lifecycle now belongs to MESA Pro (`mesa-pack`).
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJson, collectPackFiles, verifyPackDirSignature } from "../packages/core/src/pack/signature.ts";

const root = path.resolve(import.meta.dirname, "..");
let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args) {
  return execFileSync(process.execPath, [path.join(root, "scripts", "modu-pack.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function runFail(args) {
  try {
    execFileSync(process.execPath, [path.join(root, "scripts", "modu-pack.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return "";
  } catch (error) {
    return `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-pack-format-"));
try {
  const packDir = path.join(tmp, "demo.core");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, "menus.json"), "[]\n");
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "demo.pack", title: "Demo", packVersion: "1.0.0", contributions: { menus: "menus.json" } }, null, 2));

  const valid = JSON.parse(run(["validate", packDir, "--json"]));
  check("validate：合法包", valid.ok === true && valid.id === "demo.pack" && valid.files.length === 1, valid);

  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "Bad ID", title: "Demo", packVersion: "1.0.0", contributions: { menus: "menus.json" } }));
  check("validate：非法 id 被拒", runFail(["validate", packDir, "--json"]).includes("PACK") || runFail(["validate", packDir, "--json"]).includes("非法"));

  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "demo.pack", title: "Demo", packVersion: "1.0.0", contributions: { scripts: "probe.js" } }));
  writeFileSync(path.join(packDir, "probe.js"), "export const surface = 'x';\n");
  check("validate：插件贡献被拒", runFail(["validate", packDir, "--json"]).includes("PACK_PLUGIN_UNSUPPORTED"));

  // installer verbs are Pro-only now
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "demo.pack", title: "Demo", packVersion: "1.0.0", contributions: { menus: "menus.json" } }));
  check("apply：base 明确拒绝并指向 Pro", runFail(["apply", packDir, "--project", path.join(tmp, "app")]).includes("MESA Pro"));

  // signature verify (base free)
  const signed = path.join(tmp, "signed.core");
  mkdirSync(signed, { recursive: true });
  writeFileSync(path.join(signed, "menus.json"), "[]\n");
  writeFileSync(path.join(signed, "pack.json"), JSON.stringify({ version: 1, id: "signed.pack", title: "Signed", packVersion: "1.0.0", contributions: { menus: "menus.json" } }, null, 2));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicRaw = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const files = collectPackFiles(signed);
  const payload = { version: 1, alg: "ed25519", createdAt: "2026-11-28T00:00:00.000Z", files };
  const signature = cryptoSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
  writeFileSync(path.join(signed, "pack.sig"), JSON.stringify({ ...payload, signature }, null, 2));
  check("verify：有效签名覆盖全部文件", verifyPackDirSignature(signed, publicRaw).ok === true);
  check("verify CLI：有效签名", JSON.parse(run(["verify", signed, "--public-key", publicRaw, "--json"])).ok === true);
  writeFileSync(path.join(signed, "menus.json"), "[{\"tampered\":true}]\n");
  check("verify：内容篡改被拒", verifyPackDirSignature(signed, publicRaw).ok === false);
  check("verify CLI：篡改非零", runFail(["verify", signed, "--public-key", publicRaw, "--json"]).includes("哈希不符"));
  rmSync(path.join(signed, "pack.sig"));
  check("verify：缺签名被拒", verifyPackDirSignature(signed, publicRaw).ok === false);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\npack v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
