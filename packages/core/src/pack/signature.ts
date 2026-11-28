/**
 * Pack v1 signature verification (Ed25519, detached `pack.sig`).
 *
 * `pack.sig` is a JSON envelope:
 *   { version:1, alg:"ed25519", createdAt, files:[{path,sha256}], signature }
 * The signature covers the canonical JSON of `{version,alg,createdAt,files}` (keys sorted,
 * compact). `files` covers every regular file in the pack except `pack.sig`; extra or missing
 * files fail. Signing lives in MESA Pro; this module only verifies.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { Buffer } from "node:buffer";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface PackSignatureFile {
  path: string;
  sha256: string;
}

export interface PackSignatureEnvelope {
  version: 1;
  alg: "ed25519";
  createdAt: string;
  files: PackSignatureFile[];
  signature: string;
}

export interface PackVerifyResult {
  ok: boolean;
  reason?: string;
  files?: PackSignatureFile[];
  createdAt?: string;
}

/** Stable JSON: object keys sorted recursively, arrays in order, compact separators. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function decodeBase64(text: unknown): Buffer | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(trimmed, "base64");
  return bytes.toString("base64") === trimmed ? bytes : undefined;
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** All regular files under packDir except pack.sig; symlinks are rejected. */
export function collectPackFiles(packDir: string, rel = ""): PackSignatureFile[] {
  const dir = path.join(packDir, rel);
  const out: PackSignatureFile[] = [];
  for (const name of readdirSync(dir).sort()) {
    const childRel = rel ? path.join(rel, name) : name;
    const full = path.join(packDir, childRel);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`pack 不允许符号链接：${childRel}`);
    if (stat.isDirectory()) {
      out.push(...collectPackFiles(packDir, childRel));
      continue;
    }
    if (!stat.isFile()) continue;
    if (childRel === "pack.sig") continue;
    out.push({ path: childRel.split(path.sep).join("/"), sha256: sha256File(full) });
  }
  return out.sort((left, right) => left.path.localeCompare(right.path));
}

function validateEnvelope(envelope: unknown): { ok: true; value: PackSignatureEnvelope } | { ok: false; reason: string } {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return { ok: false, reason: "pack.sig 必须是对象" };
  const record = envelope as Record<string, unknown>;
  if (record.version !== 1) return { ok: false, reason: "pack.sig version 必须是 1" };
  if (record.alg !== "ed25519") return { ok: false, reason: "pack.sig alg 只支持 ed25519" };
  if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    return { ok: false, reason: "pack.sig createdAt 必须是时间串" };
  }
  if (!Array.isArray(record.files) || record.files.length === 0) return { ok: false, reason: "pack.sig files 不能为空" };
  const files: PackSignatureFile[] = [];
  const seen = new Set<string>();
  for (const entry of record.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: "pack.sig files 项必须是对象" };
    const { path: filePath, sha256 } = entry as Record<string, unknown>;
    if (typeof filePath !== "string" || !filePath || path.isAbsolute(filePath) || filePath.includes("..") || filePath.includes("\\")) {
      return { ok: false, reason: `pack.sig 路径非法：${String(filePath)}` };
    }
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
      return { ok: false, reason: `pack.sig sha256 非法：${String(sha256)}` };
    }
    if (seen.has(filePath)) return { ok: false, reason: `pack.sig 重复路径：${filePath}` };
    seen.add(filePath);
    files.push({ path: filePath, sha256 });
  }
  return {
    ok: true,
    value: {
      version: 1,
      alg: "ed25519",
      createdAt: record.createdAt,
      files: files.sort((left, right) => left.path.localeCompare(right.path)),
      signature: String(record.signature ?? ""),
    },
  };
}

export function verifyPackDirSignature(packDir: string, publicKey: string, signatureFile = "pack.sig"): PackVerifyResult {
  const file = path.join(packDir, signatureFile);
  if (!existsSync(file)) return { ok: false, reason: `缺少签名文件：${signatureFile}` };
  let envelope: unknown;
  try {
    envelope = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, reason: `pack.sig 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  const validated = validateEnvelope(envelope);
  if (!validated.ok) return validated;
  const value = validated.value;
  const signature = decodeBase64(value.signature);
  if (!signature || signature.length !== 64) return { ok: false, reason: "签名必须是 64 字节 base64" };
  const keyBytes = decodeBase64(publicKey);
  if (!keyBytes || keyBytes.length !== 32) return { ok: false, reason: "公钥必须是 32 字节 base64" };
  let key;
  try {
    key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, keyBytes]), format: "der", type: "spki" });
  } catch {
    return { ok: false, reason: "公钥无法构造验证器" };
  }

  const payload = { version: 1, alg: "ed25519", createdAt: value.createdAt, files: value.files };
  const valid = cryptoVerify(null, Buffer.from(canonicalJson(payload), "utf8"), key, signature);
  if (!valid) return { ok: false, reason: "签名验证失败（清单被篡改或公钥不匹配）" };

  let actual: PackSignatureFile[];
  try {
    actual = collectPackFiles(packDir);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const expected = new Map(value.files.map((item) => [item.path, item.sha256]));
  for (const item of actual) {
    if (!expected.has(item.path)) return { ok: false, reason: `签名未覆盖文件：${item.path}` };
    if (expected.get(item.path) !== item.sha256) return { ok: false, reason: `文件哈希不符：${item.path}` };
  }
  for (const item of value.files) {
    if (!actual.some((entry) => entry.path === item.path)) return { ok: false, reason: `签名清单里的文件缺失：${item.path}` };
  }
  return { ok: true, files: actual, createdAt: value.createdAt };
}
