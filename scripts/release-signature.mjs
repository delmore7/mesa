#!/usr/bin/env node
/**
 * 发布物签名（P5，按需）：对 release-manifest.json 的 sha256 做 Ed25519 detached 签名。
 * 复用 @modu/native 的 licenseSign/licenseVerify（同一套 Ed25519 实现）；私钥只从命令行传，不落仓库。
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const manifestPath = path.resolve(flag("--manifest") ?? path.join(root, "modu-server", "dist", "release-manifest.json"));
const sigPath = `${manifestPath}.sig`;
const native = await import("@modu/native");

async function keygen() {
  const keys = native.licenseKeypairGenerate();
  const out = flag("--out");
  if (out) {
    const target = path.resolve(out);
    writeFileSync(target, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
    chmodSync(target, 0o600);
    console.log(JSON.stringify({ out: path.relative(root, target), publicKey: keys.publicKey }, null, 2));
    return;
  }
  console.log(JSON.stringify(keys, null, 2));
}

function keyFromFile(file, field) {
  const parsed = JSON.parse(readFileSync(path.resolve(file), "utf8"));
  const value = typeof parsed === "string" ? parsed : parsed[field];
  if (typeof value !== "string" || value === "") throw new Error(`${file} 缺少 ${field}`);
  return value;
}

async function sign() {
  const keyFile = flag("--sign-key-file");
  const privateKey = flag("--sign") ?? (keyFile ? keyFromFile(keyFile, "privateKey") : undefined);
  if (!privateKey) throw new Error("缺 --sign <privateKey> 或 --sign-key-file <file>");
  if (!existsSync(manifestPath)) throw new Error(`清单不存在：${manifestPath}`);
  const sha256 = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
  const payload = JSON.stringify({ customer: "release-manifest", issuedAt: new Date().toISOString(), sha256 });
  const signature = native.licenseSign(payload, privateKey);
  writeFileSync(sigPath, `${signature}\n`);
  console.log(`✓ 已签名 ${path.relative(root, manifestPath)} → ${path.relative(root, sigPath)}（sha256 ${sha256.slice(0, 12)}…）`);
}

async function verify() {
  const keyFile = flag("--verify-key-file");
  const publicKey = flag("--verify") ?? (keyFile ? keyFromFile(keyFile, "publicKey") : undefined);
  if (!publicKey) throw new Error("缺 --verify <publicKey> 或 --verify-key-file <file>");
  if (!existsSync(manifestPath) || !existsSync(sigPath)) throw new Error("清单或签名文件不存在");
  const signature = readFileSync(sigPath, "utf8").trim();
  const verdict = native.licenseVerify(signature, publicKey, new Date().toISOString());
  if (verdict.ok !== true) throw new Error(`签名无效：${verdict.reason ?? "unknown"}`);
  const payload = JSON.parse(verdict.payload);
  const actual = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
  if (payload.sha256 !== actual) throw new Error("签名有效但清单 sha256 不匹配（清单被替换）");
  console.log(`✓ 签名有效且清单 hash 一致（sha256 ${actual.slice(0, 12)}…）`);
}

try {
  if (args.includes("--keygen")) await keygen();
  else if (flag("--sign") || flag("--sign-key-file")) await sign();
  else if (flag("--verify") || flag("--verify-key-file")) await verify();
  else { console.error("用法：node scripts/release-signature.mjs --keygen [--out <file>] | --sign <privateKey> | --sign-key-file <file> | --verify <publicKey> | --verify-key-file <file> [--manifest <file>]"); process.exit(2); }
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
