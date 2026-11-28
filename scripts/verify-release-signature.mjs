#!/usr/bin/env node
/** 发布签名门禁：临时密钥签发/验签 + 清单篡改必须失败。 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const source = path.join(root, "modu-server", "dist", "release-manifest.json");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-release-sign-"));
const manifest = path.join(tmp, "release-manifest.json");
const signature = `${manifest}.sig`;
let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
try {
  if (!existsSync(source)) throw new Error("缺少 dist/release-manifest.json：先 npm run release:manifest");
  copyFileSync(source, manifest);
  const native = await import("@modu/native");
  const keys = native.licenseKeypairGenerate();
  execFileSync(process.execPath, [path.join(root, "scripts", "release-signature.mjs"), "--sign", keys.privateKey, "--manifest", manifest], { stdio: "pipe" });
  check("签名：生成 .sig", existsSync(signature));
  execFileSync(process.execPath, [path.join(root, "scripts", "release-signature.mjs"), "--verify", keys.publicKey, "--manifest", manifest], { stdio: "pipe" });
  check("验签：原清单通过", true);
  const tampered = JSON.parse(readFileSync(manifest, "utf8"));
  tampered.release = "0.0.0-tampered";
  writeFileSync(manifest, `${JSON.stringify(tampered, null, 2)}\n`);
  let rejected = false;
  try { execFileSync(process.execPath, [path.join(root, "scripts", "release-signature.mjs"), "--verify", keys.publicKey, "--manifest", manifest], { stdio: "pipe" }); } catch { rejected = true; }
  check("验签：篡改清单被拒", rejected);
} catch (error) {
  failed += 1;
  console.error(`✗ release signature 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n发布签名：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
