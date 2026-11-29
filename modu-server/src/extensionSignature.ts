/**
 * 扩展清单 Ed25519 签名（S3c / architecture.md §7.3 信任三档的 signed 档）。
 *
 * 信封与 pack 同款（packages/core/src/pack/signature.ts）：detached `<清单>.sig`，
 * `{ version:1, alg:"ed25519", createdAt, files:[{path,sha256}], signature }`，签名覆盖
 * `canonicalJson({version,alg,createdAt,files})`。文件集 = 清单文件本身 + 该清单 `plugins`
 * 声明的全部脚本（`.modu/scripts/<name>.js`）；路径一律相对项目根、正斜杠。
 *
 * 公钥来源（信任面）：`project.json` 的 `trustKeys`（raw 32 字节 Ed25519 公钥 base64 数组，
 * 应用级「这个项目信谁的签」配置，与 auth/features 同层）。
 *
 * 判定单一源纪律：signed 清单的校验在 analyzeProjectPlugins（check / serve / `modu test`
 * 共用那一份），本模块只提供载荷构造 / 签名 / 验签三个纯步骤，不是第二套判定。
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { Buffer } from "node:buffer";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { canonicalJson, type PackSignatureEnvelope, type PackSignatureFile } from "@modu/core/pack/signature.ts";

// 与 pack signature.ts 同一 SPKI 前缀：raw 32 字节公钥 → SPKI DER（@modu/contracts/license 同款）
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface ExtensionSignatureTarget {
  /** 相对项目根的清单路径（`.modu/extensions/business/lab.json`） */
  manifestRel: string;
  /** 相对项目根的脚本路径集合（`.modu/scripts/x.js`） */
  scriptRels: string[];
}

export interface ExtensionVerifyResult {
  ok: boolean;
  reason?: string;
  /** 命中的 trustKeys 序号（从 0 起） */
  keyIndex?: number;
  createdAt?: string;
}

/** 收集签名目标文件的 {path, sha256}；任一文件缺失即抛（清单与它声明的脚本必须在盘上）。 */
export function collectExtensionFiles(projectDir: string, target: ExtensionSignatureTarget): PackSignatureFile[] {
  const rels = [target.manifestRel, ...target.scriptRels];
  const files: PackSignatureFile[] = [];
  for (const rel of [...new Set(rels)].sort()) {
    const full = path.join(projectDir, ...rel.split("/"));
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`签名目标缺文件：${rel}`);
    }
    files.push({ path: rel, sha256: createHash("sha256").update(readFileSync(full)).digest("hex") });
  }
  return files;
}

export function buildExtensionEnvelope(projectDir: string, target: ExtensionSignatureTarget): PackSignatureEnvelope {
  return {
    version: 1,
    alg: "ed25519",
    createdAt: new Date().toISOString(),
    files: collectExtensionFiles(projectDir, target),
    signature: "",
  };
}

/** 用 PKCS#8 PEM 私钥对信封签名，返回 signature 已填的完整信封。私钥不落盘、不进审计。 */
export function signExtensionEnvelope(envelope: PackSignatureEnvelope, privateKeyPem: string): PackSignatureEnvelope {
  const payload = canonicalJson({
    version: envelope.version,
    alg: envelope.alg,
    createdAt: envelope.createdAt,
    files: envelope.files,
  });
  const signature = cryptoSign(null, Buffer.from(payload, "utf8"), createPrivateKey(privateKeyPem));
  return { ...envelope, signature: signature.toString("base64") };
}

/** 信封形状校验（pack validateEnvelope 的清单版）；返回问题列表，空 = 形状合法。 */
function envelopeProblems(envelope: unknown): string[] {
  const problems: string[] = [];
  if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) return ["信封必须是对象"];
  const env = envelope as Partial<PackSignatureEnvelope> & Record<string, unknown>;
  if (env.version !== 1) problems.push("信封 version 必须是 1");
  if (env.alg !== "ed25519") problems.push("信封 alg 必须是 ed25519");
  if (typeof env.createdAt !== "string" || env.createdAt === "") problems.push("信封缺 createdAt");
  if (!Array.isArray(env.files) || env.files.length === 0) problems.push("信封 files 必须是非空数组");
  for (const file of env.files ?? []) {
    const item = file as Partial<PackSignatureFile> & Record<string, unknown>;
    if (typeof item.path !== "string" || item.path === "" || item.path.startsWith("/") || item.path.includes("..") || item.path.includes("\\")) {
      problems.push(`信封文件路径非法：${String(item.path)}`);
    }
    if (typeof item.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.sha256)) {
      problems.push(`信封文件 sha256 非法：${item.path ?? "?"}`);
    }
  }
  if (typeof env.signature !== "string" || env.signature === "") problems.push("信封缺 signature");
  return problems;
}

/**
 * 验签：信封形状 → 文件集与哈希逐项对账（多文件/少文件/内容不符都拒）→ 逐个公钥尝试。
 * `publicKeys` 是 raw 32 字节 Ed25519 公钥的 base64 数组（project.json `trustKeys`）。
 */
export function verifyExtensionSignature(
  projectDir: string,
  target: ExtensionSignatureTarget,
  envelopeText: string,
  publicKeys: readonly string[],
): ExtensionVerifyResult {
  let envelope: unknown;
  try {
    envelope = JSON.parse(envelopeText);
  } catch (error) {
    return { ok: false, reason: `签名文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  const shape = envelopeProblems(envelope);
  if (shape.length > 0) return { ok: false, reason: shape.join("；") };
  const env = envelope as PackSignatureEnvelope;

  let current: PackSignatureFile[];
  try {
    current = collectExtensionFiles(projectDir, target);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const expected = current.map((file) => file.path);
  const listed = env.files.map((file) => file.path).sort();
  if (JSON.stringify(listed) !== JSON.stringify([...expected].sort())) {
    return { ok: false, reason: "签名文件集与清单声明的文件集不一致（改了 plugins 后要重新 sign）" };
  }
  const listedMap = new Map(env.files.map((file) => [file.path, file.sha256]));
  for (const file of current) {
    if (listedMap.get(file.path) !== file.sha256) {
      return { ok: false, reason: `文件内容与签名不符：${file.path}（改了清单或脚本后要重新 modu extension sign）` };
    }
  }
  const payload = Buffer.from(
    canonicalJson({ version: env.version, alg: env.alg, createdAt: env.createdAt, files: env.files }),
    "utf8",
  );
  const signature = Buffer.from(env.signature, "base64");
  for (const [index, key] of publicKeys.entries()) {
    try {
      const raw = Buffer.from(key, "base64");
      if (raw.length !== 32) continue;
      const publicKey = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
      if (cryptoVerify(null, payload, publicKey, signature)) {
        return { ok: true, keyIndex: index, createdAt: env.createdAt };
      }
    } catch {
      continue; // 坏公钥不炸，换下一把
    }
  }
  return { ok: false, reason: `签名与 trustKeys 里任何一把公钥都对不上（${publicKeys.length} 把）` };
}

/** 从 PKCS#8 PEM 私钥导出 raw 32 字节公钥 base64（trustKeys / verify --public-key-file 用的形态）。 */
export function rawPublicKeyBase64(privateKeyPem: string): string {
  const der = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "der", type: "spki" }) as Buffer;
  if (!der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) {
    throw new Error("不是 Ed25519 公钥（SPKI 前缀不符）");
  }
  return der.subarray(SPKI_PREFIX.length).toString("base64");
}

/** 读 project.json 的 trustKeys（容错：文件缺/坏/格式不对 → 空数组；格式合法性由 validateManifest 在 check 报）。 */
export function readExtensionTrustKeys(projectDir: string): string[] {
  const file = path.join(projectDir, ".modu", "project.json");
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { trustKeys?: unknown };
    if (!Array.isArray(raw.trustKeys)) return [];
    return raw.trustKeys.filter((key): key is string => typeof key === "string");
  } catch {
    return [];
  }
}
