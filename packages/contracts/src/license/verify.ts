/**
 * License 基线（Ed25519）的规范校验实现。
 *
 * 与 `packages/native/rust/src/license.rs` 同一格式：`base64(payloadJson) + "." + base64(signature)`；
 * 公钥是 32 字节 Ed25519 raw key（base64），载荷是 `{ customer, issuedAt, expiresAt?, features? }`。
 * 这里只做校验；签发（私钥）在 MESA Pro 侧，私钥永不进本仓。
 *
 * 用 Node 标准 `node:crypto` 实现，native 绑定不再是唯一校验路径。
 */
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { Buffer } from "node:buffer";

export interface LicensePayload {
  customer?: string;
  issuedAt?: string;
  expiresAt?: string;
  features?: string[];
  /** 试用标记：true 时验签端额外执行试用封顶（天数、显式能力白名单、硬截止）。 */
  trial?: boolean;
  /** 试用天数（从安装位首次使用起算），上限 TRIAL_MAX_DAYS。 */
  trialDays?: number;
  [key: string]: unknown;
}

/** 试用 license 的验签端封顶。签发脚本写错也过不了客户端校验（不是只靠签发方自觉）。 */
export const TRIAL_MAX_DAYS = 30;
export const TRIAL_ALLOWED_FEATURES = ["mcp"];
export const TRIAL_ALLOWED_PLUGINS = ["cockpit", "approvals", "datasource", "extension.signed"];

export interface VerifyOptions {
  /** 安装位首次写入的试用起点（单调，不因重复安装回退）。缺省仅做结构与硬截止校验（如安装前验签/离线查看）。 */
  trialStartedAt?: string;
  /** 由专门的内置 trial key 验签时置 true：只接受 trial license，绝不能签出正式授权。 */
  requireTrial?: boolean;
}

export interface LicenseCheck {
  ok: boolean;
  /** 失败原因（形状/base64/签名/过期）；成功为 undefined */
  reason?: string;
  /** 验签通过的载荷原文（JSON 字符串）；失败为 undefined */
  payload?: string;
}

/** Ed25519 raw public key 的 SPKI DER 前缀（Node createPublicKey 需要标准容器） */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const fail = (reason: string): LicenseCheck => ({ ok: false, reason });

function decodeBase64(text: string): Buffer | undefined {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(trimmed, "base64");
  return bytes.toString("base64") === trimmed ? bytes : undefined;
}

/**
 * 校验：license 串 + 公钥（base64）+ 当前时间（RFC3339）→ 形状/签名/过期三道检查。
 * 与 native `licenseVerify` 的返回结构保持一致。
 */
export function verifyLicense(
  license: string,
  publicKey: string,
  nowIso: string = new Date().toISOString(),
  options: VerifyOptions = {},
): LicenseCheck {
  const text = String(license ?? "").trim();
  const dot = text.indexOf(".");
  if (dot <= 0 || dot === text.length - 1) {
    return fail("license 形状必须是 base64(payload).base64(signature)");
  }

  const payloadBytes = decodeBase64(text.slice(0, dot));
  if (!payloadBytes) return fail("payload 不是合法 base64");
  const signatureBytes = decodeBase64(text.slice(dot + 1));
  if (!signatureBytes) return fail("签名不是合法 base64");
  if (signatureBytes.length !== 64) return fail("签名必须是 64 字节");

  const keyBytes = decodeBase64(String(publicKey ?? ""));
  if (!keyBytes) return fail("公钥不是合法 base64");
  if (keyBytes.length !== 32) return fail("公钥必须是 32 字节（base64）");

  let key;
  try {
    key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, keyBytes]),
      format: "der",
      type: "spki",
    });
  } catch {
    return fail("公钥无法构造验证器");
  }

  let valid = false;
  try {
    valid = cryptoVerify(null, payloadBytes, key, signatureBytes);
  } catch {
    valid = false;
  }
  if (!valid) return fail("签名验证失败（载荷被篡改或公钥不匹配）");

  const payloadText = payloadBytes.toString("utf8");
  let payload: LicensePayload;
  try {
    const parsed = JSON.parse(payloadText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail("载荷不是 JSON 对象");
    }
    payload = parsed as LicensePayload;
  } catch {
    return fail("载荷不是合法 JSON");
  }

  if (payload.expiresAt !== undefined) {
    if (typeof payload.expiresAt !== "string" || Number.isNaN(Date.parse(payload.expiresAt))) {
      return fail("expiresAt 必须是 RFC3339 时间串（如 new Date().toISOString()）");
    }
    const now = Date.parse(nowIso);
    if (Number.isNaN(now)) return fail("now 不是合法 RFC3339");
    if (now > Date.parse(payload.expiresAt)) {
      return fail(`license 已过期（expiresAt=${payload.expiresAt}）`);
    }
  }

  if (options.requireTrial === true && payload.trial !== true) {
    return fail("trial key 只能签 trial license（payload 缺少 trial:true）");
  }

  if (payload.trial === true) {
    const trialDays = payload.trialDays;
    if (typeof trialDays !== "number" || !Number.isInteger(trialDays) || trialDays < 1 || trialDays > TRIAL_MAX_DAYS) {
      return fail(`trial license 的 trialDays 必须是 1..${TRIAL_MAX_DAYS} 的整数`);
    }
    if (typeof payload.expiresAt !== "string" || Number.isNaN(Date.parse(payload.expiresAt))) {
      return fail("trial license 必须带硬截止 expiresAt");
    }
    const features = Array.isArray(payload.features) ? payload.features : [];
    for (const feature of features) {
      if (typeof feature !== "string" || !TRIAL_ALLOWED_FEATURES.includes(feature)) {
        return fail(`trial license 含未授权 feature：${String(feature)}（允许：${TRIAL_ALLOWED_FEATURES.join(",")}）`);
      }
    }
    const limits = payload.limits && typeof payload.limits === "object" && !Array.isArray(payload.limits)
      ? (payload.limits as { plugins?: unknown })
      : undefined;
    const plugins = Array.isArray(limits?.plugins) ? limits.plugins : undefined;
    if (!plugins || plugins.length === 0) return fail("trial license 必须在 limits.plugins 显式列出授权插件");
    for (const plugin of plugins) {
      if (typeof plugin !== "string" || !TRIAL_ALLOWED_PLUGINS.includes(plugin)) {
        return fail(`trial license 含未授权插件：${String(plugin)}（允许：${TRIAL_ALLOWED_PLUGINS.join(",")}）`);
      }
    }
    if (options.trialStartedAt !== undefined) {
      const startedMs = Date.parse(options.trialStartedAt);
      const nowMs = Date.parse(nowIso);
      if (Number.isNaN(startedMs)) return fail("trial license 的试用起点不是合法时间");
      if (Number.isNaN(nowMs)) return fail("now 不是合法 RFC3339");
      const trialEnd = startedMs + trialDays * 86_400_000;
      if (nowMs > trialEnd) {
        return fail(
          `trial license 试用期已结束（${trialDays} 天，自 ${new Date(startedMs).toISOString()} 起算；安装位锚 ${options.trialStartedAt}）`,
        );
      }
    }
  }

  return { ok: true, payload: payloadText };
}

/** 把已验签的载荷原文解析成对象；形状异常返回 undefined。 */
export function parseLicensePayload(payload: string | undefined): LicensePayload | undefined {
  if (!payload) return undefined;
  try {
    const parsed = JSON.parse(payload) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as LicensePayload)
      : undefined;
  } catch {
    return undefined;
  }
}
