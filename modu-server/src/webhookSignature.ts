/**
 * webhook 签名信封（workflow-binding.md §10.1-B）：与外部工作流引擎**同一格式**——
 * 引擎侧实现是 `notification-channel.service.ts` 的 `signPayload`/`verifyPayload`
 * （HMAC-SHA256(secret, "<ts>.<body>")，`sha256=<hex>` 前缀，timing-safe 比对）。
 *
 * modu 双向使用：
 *  - 入向（hooks.ts）：验外部系统（引擎）发来的 `x-workflow-signature`；
 *  - 出向（runtime.ts OutboxWorker）：集成声明 `auth.type:"hmac"` 时对订阅方签名。
 *
 * 格式冻结承诺（提案 E2）：演进必须两边文档同批改（modu workflow-binding.md §10.1-B ↔
 * workflow-server/docs/modu-integration-proposal.md §2-B），单边修改视为漂移。
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_PREFIX = "sha256=";
/** 缺省时间戳头（引擎现状格式） */
export const DEFAULT_TIMESTAMP_HEADER = "x-workflow-timestamp";
/** 缺省签名头（引擎现状格式） */
export const DEFAULT_SIGNATURE_HEADER = "x-workflow-signature";
/** 缺省防重放时钟窗（秒）：|now − ts| 超过即拒 */
export const DEFAULT_MAX_AGE_SECONDS = 300;

/** `sha256=<hex(HMAC-SHA256(secret, "<timestamp>.<body>"))>` */
export function signWorkflowPayload(secret: string, timestamp: string, body: string): string {
  return `${SIGNATURE_PREFIX}${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * 验签（timing-safe + 长度先行）：签名不匹配 / 格式不对一律 false；
 * 「是否过期」由调用方按时间戳窗另行判定（错误码要分开给：INVALID vs EXPIRED）。
 */
export function verifyWorkflowPayload(secret: string, timestamp: string, body: string, signature: string | undefined): boolean {
  if (typeof signature !== "string" || signature === "") return false;
  const expected = Buffer.from(signWorkflowPayload(secret, timestamp, body));
  const received = Buffer.from(signature);
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}
