/**
 * License 信任链原语：钥集合解析、吊销清单、轮换凭证。
 * 规范见 docs/requirements/license-verification-service.md（§1.1 轮换凭证四条安全边界）。
 *
 * 三条纪律：
 *  1. 本模块零 I/O，只做纯验证；落盘纪律（凭证只认 sync 通道）由调用方 licenseCli/licenseStore 守。
 *  2. 轮换凭证用**发行主钥（primary，即编译期内置的那把）**签；license 与吊销清单用**签发钥**签
 *     （初始态签发钥=主钥，轮换后=凭证里的 newPublicKey）。主钥永不真废——它泄露只能发版兜底
 *     （known limitation，与 Cloudflare 账户沦陷同级的天花板）；签发钥泄露正是轮换要解的主场景。
 *  3. retireAt 只做「逻辑退役」：主钥仍物理在二进制里，但 effectiveNow 过 retireAt 后不再参与
 *     license/清单验签；拨表推迟 retireAt 被调用方的 lastSeenAt 锚挡住（effectiveNow 取 max）。
 *
 * EMBEDDED_ISSUER_PUBLIC_KEY：源码缺省空（社区/开发形态走外部输入，优先级不变）；
 * 商业发行构建由 modu-server/build.binary.mjs 以 bun --define 注入真实发行主钥。
 * 内置非空时外部公钥输入（flag / env / 安装位）一律忽略并记入 ignoredExternal（锁公钥语义）。
 */
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { Buffer } from "node:buffer";

import { verifyLicense, type LicenseCheck, type VerifyOptions } from "./verify.ts";

/**
 * 发行主钥的编译期注入点（bun --define 只能替换「未声明全局标识符」，所以走 declare const）：
 * 商业发行构建（modu-server/build.binary.mjs）以
 *   --define:EMBEDDED_ISSUER_KEY_INJECTED='"<base64>"'
 * 注入真实发行主钥；源码/社区构建不 define，typeof 探测为 undefined，常量回落空串
 * （社区形态走外部输入，优先级不变）。运行时环境变量永远改不了它——这是锁公钥的物理基础。
 */
declare const EMBEDDED_ISSUER_KEY_INJECTED: string | undefined;

/** 发行主钥（base64，32 字节 Ed25519 raw）。构建期注入；源码缺省空。 */
export const EMBEDDED_ISSUER_PUBLIC_KEY: string =
  typeof EMBEDDED_ISSUER_KEY_INJECTED === "string" ? EMBEDDED_ISSUER_KEY_INJECTED : "";

/**
 * 内置桌面试用钥（trial key）的编译期注入点。它只能验 `trial:true` 的 payload
 * （见 verifyLicense 的 requireTrial）；配套私钥可以随桌面试用包分发，正式发行主钥私钥绝不进包。
 */
declare const EMBEDDED_TRIAL_KEY_INJECTED: string | undefined;

export const EMBEDDED_TRIAL_PUBLIC_KEY: string =
  typeof EMBEDDED_TRIAL_KEY_INJECTED === "string" ? EMBEDDED_TRIAL_KEY_INJECTED : "";

export const REVOCATION_SCHEMA = "mesa-revocation/1";
export const KEY_ROTATION_SCHEMA = "mesa-key-rotation/1";

/** 吊销宽限缺省（天）：清单过期超过宽限仍放行（同步 fail-open 的口径），仅 status 报 stale。 */
export const DEFAULT_GRACE_DAYS = 30;

export interface KeyRotation {
  newPublicKey: string;
  effectiveAt: string;
  retireAt: string;
  comment?: string;
}

export interface RevocationList {
  issuedAt: string;
  expiresAt: string;
  revoked: string[];
}

export interface VerifierKeySet {
  /** 参与 license/清单验签的公钥（base64）；主钥在前，retireAt 后主钥被剔除 */
  keys: string[];
  /** 内置试用钥（base64 raw Ed25519）；只用于验 trial license，且强制 payload.trial === true */
  trialKeys: string[];
  /** 主钥（embedded 或外部输入） */
  primary: string;
  /** 发行版（内置非空）时被忽略的外部输入来源，供 CLI 打警告 */
  ignoredExternal: string[];
  /** 已验签的轮换凭证（overlay） */
  rotation?: KeyRotation;
  /** effectiveNow ≥ retireAt：主钥已逻辑退役 */
  primaryRetired: boolean;
  /** 非致命警告（坏凭证等，不阻断验签） */
  warnings: string[];
}

// ---------------------------------------------------------------- 基础件

const isRfc3339 = (text: unknown): text is string =>
  typeof text === "string" && !Number.isNaN(Date.parse(text)) && text.length >= 10;

/** base64 形状检查（宽松：长度与字符集；用途是拒明显垃圾，安全由签名验证兜底）。 */
function isBase64Bytes(text: unknown, byteLength: number): text is string {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return false;
  return Buffer.from(trimmed, "base64").length === byteLength;
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Ed25519 验签（payloadBytes + 签名 + raw 公钥 base64）。与 verify.ts 同一 SPKI 容器技巧。 */
function verifyEd25519(payloadBytes: Buffer, signatureB64: string, publicKeyB64: string): boolean {
  const signature = Buffer.from(signatureB64, "base64");
  if (signature.length !== 64) return false;
  const keyBytes = Buffer.from(publicKeyB64, "base64");
  if (keyBytes.length !== 32) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, keyBytes]), format: "der", type: "spki" });
    return cryptoVerify(null, payloadBytes, key, signature);
  } catch {
    return false;
  }
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 有效时钟：max(本机时钟, lastSeen)。lastSeen 是安装位 meta 里的单调锚（拨表回拨无效）。 */
export function effectiveNow(localIso: string, lastSeenIso?: string): string {
  if (!lastSeenIso || Number.isNaN(Date.parse(lastSeenIso))) return localIso;
  return Date.parse(lastSeenIso) > Date.parse(localIso) ? lastSeenIso : localIso;
}

/** 多钥验 license：逐把尝试，任何一把在役钥过即过（轮换并行期的语义）。 */
export function verifyLicenseAny(license: string, keys: string[], nowIso: string, options: VerifyOptions = {}): LicenseCheck {
  let last: LicenseCheck | undefined;
  for (const key of keys) {
    const result = verifyLicense(license, key, nowIso, options);
    if (result.ok) return result;
    last = result;
    // 形状类错误（非签名失败）换钥匙也不会变好，直接短路
    if (result.reason && !result.reason.includes("签名验证失败") && !result.reason.includes("公钥")) break;
  }
  return last ?? { ok: false, reason: "没有可用的验签公钥" };
}

/**
 * 按钥角色验签：先用发行主钥（含轮换钥），失败再尝试内置 trial 钥（强制 trial license）。
 * 内置 trial 私钥若随桌面包分发并被提取，最坏只能伪造受 trialDays/能力白名单封顶的试用 license。
 */
export function verifyLicenseWithKeyset(
  license: string,
  keyset: VerifierKeySet,
  nowIso: string,
  options: VerifyOptions = {},
): LicenseCheck {
  const primary = verifyLicenseAny(license, keyset.keys, nowIso, options);
  if (primary.ok) return primary;
  const trialKeys = keyset.trialKeys ?? [];
  if (trialKeys.length > 0) {
    const trialTry = verifyLicenseAny(license, trialKeys, nowIso, { ...options, requireTrial: true });
    if (trialTry.ok) return trialTry;
    if (typeof primary.reason === "string" && primary.reason.includes("签名验证失败") && trialTry.reason) return trialTry;
  }
  return primary;
}

// ---------------------------------------------------------------- 轮换凭证

export interface KeyRotationCheck {
  ok: boolean;
  reason?: string;
  rotation?: KeyRotation;
}

/**
 * 校验轮换凭证：`{ schema, newPublicKey, effectiveAt, retireAt, comment?, sig }`，
 * 签名覆盖白名单字段（固定键序 canonical JSON），用**主钥单把**验（见文件头纪律 2）。
 */
export function verifyKeyRotation(text: string, primaryKey: string, _nowIso: string): KeyRotationCheck {
  const fail = (reason: string): KeyRotationCheck => ({ ok: false, reason });
  const record = parseJson(String(text ?? "").trim());
  if (!record) return fail("轮换凭证不是 JSON 对象");
  if (record.schema !== KEY_ROTATION_SCHEMA) return fail(`schema 必须是 ${KEY_ROTATION_SCHEMA}`);
  const newPublicKey = record.newPublicKey;
  if (!isBase64Bytes(newPublicKey, 32)) return fail("newPublicKey 必须是 32 字节 base64");
  const effectiveAt = record.effectiveAt;
  const retireAt = record.retireAt;
  if (!isRfc3339(effectiveAt)) return fail("effectiveAt 必须是 RFC3339 时间串");
  if (!isRfc3339(retireAt)) return fail("retireAt 必须是 RFC3339 时间串");
  if (Date.parse(retireAt) <= Date.parse(effectiveAt)) return fail("retireAt 必须晚于 effectiveAt");
  let comment: string | undefined;
  if (record.comment !== undefined) {
    if (typeof record.comment !== "string") return fail("comment 必须是字符串");
    comment = record.comment;
  }
  const sig = record.sig;
  if (!isBase64Bytes(sig, 64)) return fail("sig 必须是 64 字节 base64 签名");

  const canonical = comment === undefined
    ? JSON.stringify({ schema: KEY_ROTATION_SCHEMA, newPublicKey, effectiveAt, retireAt })
    : JSON.stringify({ schema: KEY_ROTATION_SCHEMA, newPublicKey, effectiveAt, retireAt, comment });
  if (!verifyEd25519(Buffer.from(canonical, "utf8"), sig, primaryKey)) {
    return fail("签名验证失败（凭证被篡改或主钥不匹配）");
  }
  return { ok: true, rotation: comment === undefined ? { newPublicKey, effectiveAt, retireAt } : { newPublicKey, effectiveAt, retireAt, comment } };
}

// ---------------------------------------------------------------- 吊销清单

export interface RevocationCheck {
  ok: boolean;
  reason?: string;
  list?: RevocationList;
  /** nowIso > expiresAt：清单有效性窗口已过（是否阻断由调用方按 graceDays 裁决） */
  stale: boolean;
}

/**
 * 校验吊销清单：`{ schema, issuedAt, expiresAt, revoked: [serial], sig }`，
 * 签名用**签发钥集合**（轮换并行期可能两把在役，逐把试）。
 */
export function verifyRevocationList(text: string, keys: string[], nowIso: string): RevocationCheck {
  const fail = (reason: string): RevocationCheck => ({ ok: false, reason, stale: false });
  const record = parseJson(String(text ?? "").trim());
  if (!record) return fail("吊销清单不是 JSON 对象");
  if (record.schema !== REVOCATION_SCHEMA) return fail(`schema 必须是 ${REVOCATION_SCHEMA}`);
  const issuedAt = record.issuedAt;
  const expiresAt = record.expiresAt;
  if (!isRfc3339(issuedAt)) return fail("issuedAt 必须是 RFC3339 时间串");
  if (!isRfc3339(expiresAt)) return fail("expiresAt 必须是 RFC3339 时间串");
  const revoked = record.revoked;
  if (!Array.isArray(revoked) || revoked.some((s) => typeof s !== "string")) return fail("revoked 必须是字符串数组");
  const sig = record.sig;
  if (!isBase64Bytes(sig, 64)) return fail("sig 必须是 64 字节 base64 签名");

  const canonical = JSON.stringify({ schema: REVOCATION_SCHEMA, issuedAt, expiresAt, revoked });
  const payload = Buffer.from(canonical, "utf8");
  let signed = false;
  for (const key of keys) {
    if (verifyEd25519(payload, sig, key)) {
      signed = true;
      break;
    }
  }
  if (!signed) return fail("签名验证失败（清单被篡改或钥集不匹配）");

  return {
    ok: true,
    stale: Date.parse(nowIso) > Date.parse(expiresAt),
    list: { issuedAt, expiresAt, revoked },
  };
}

// ---------------------------------------------------------------- 钥集合解析

/**
 * 解析验签钥集合。
 *
 *   embedded 非空（发行版）  → primary = 内置主钥；external/installed 记入 ignoredExternal（忽略）
 *   embedded 空（社区/dev）  → primary = external（flag/env 解析结果）?? installed（安装位）?? ""
 *
 * rotationText 给了且主钥能验过 → overlay 生效：
 *   primaryRetired = effectiveNow ≥ retireAt；keys = 退役后 [newPublicKey] / 并行期 [primary, newPublicKey]。
 * 凭证验签**只走 primary**（多轮轮换 = 每张凭证都用主钥签，见文件头纪律 2）。
 */
export function resolveVerifierKeys(opts: {
  embedded?: string;
  embeddedTrial?: string;
  external?: string;
  installed?: string;
  rotationText?: string;
  nowIso: string;
}): VerifierKeySet {
  const warnings: string[] = [];
  const ignoredExternal: string[] = [];
  const embedded = (opts.embedded ?? EMBEDDED_ISSUER_PUBLIC_KEY).trim();
  const embeddedTrial = (opts.embeddedTrial ?? EMBEDDED_TRIAL_PUBLIC_KEY).trim();
  const external = opts.external?.trim() || undefined;
  const installed = opts.installed?.trim() || undefined;
  const primary = embedded || external || installed || "";
  if (embedded) {
    if (external) ignoredExternal.push("--public-key / MODU_LICENSE_PUBLIC_KEY");
    if (installed) ignoredExternal.push("安装位 public-key.txt");
  }

  let rotation: KeyRotation | undefined;
  let primaryRetired = false;
  if (primary && opts.rotationText) {
    const check = verifyKeyRotation(opts.rotationText, primary, opts.nowIso);
    if (check.ok && check.rotation) {
      rotation = check.rotation;
      primaryRetired = Date.parse(opts.nowIso) >= Date.parse(rotation.retireAt);
    } else {
      warnings.push(`轮换凭证无效（已忽略）：${check.reason}`);
    }
  }

  let keys: string[] = [];
  if (primary) {
    keys = rotation ? (primaryRetired ? [rotation.newPublicKey] : [primary, rotation.newPublicKey]) : [primary];
  }
  let trialKeys: string[] = [];
  if (embeddedTrial) {
    if (isBase64Bytes(embeddedTrial, 32)) trialKeys = [embeddedTrial];
    else warnings.push("内置 trial 验签钥形状非法（应为 32 字节 base64）——已忽略");
  }
  return { keys, trialKeys, primary, ignoredExternal, rotation, primaryRetired, warnings };
}
