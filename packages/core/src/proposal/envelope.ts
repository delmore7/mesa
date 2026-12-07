/**
 * 提案信封 v1（纯数据 + 纯函数，Node/浏览器都能载入）。
 *
 * 分工（与 [proposal-intake.md](../../../../docs/requirements/proposal-intake.md) §3–§4 对齐）：
 *   - 这里只做**形状校验、canonical 串、脱敏扫描、issue 正文**——不碰 crypto、不碰 fs；
 *   - 签名/验签在 `modu-server/src/proposalSign.ts`（node:crypto），但 canonical 串只此一份：
 *     license / pack / 提案共用同一套排序规则（open-core-split「一份验签」）。
 *
 * 为什么要单独一个模块：relay（域名服务）、CLI（modu gap）、MCP（report_gap 上传）三方都要
 * 判断「这个信封合不合法、要签的字节是什么」。三处各写一份校验，症状是「CLI 能发、relay 拒收」。
 */
import { stableStringify } from "../system/diff.ts";

export const PROPOSAL_ENVELOPE_VERSION = 1 as const;

/**
 * 提案上游的**内置地址**：应用侧不需要配置任何东西，`modu gap submit` 默认打这里。
 *
 * 为什么固定：地址是可变的配置项，就会有人配错/被钓鱼改成别人的收集端——
 * 而提案里带应用 id、版号、业务缺口描述，改地址等于改数据去向。
 *
 * 为什么和 license 验签**共用域名**（`license.sombo.top`）：两者是同一套信任链的两端
 * （license 证明「哪个客户」，提案签名证明「哪个应用」）。共用域名意味着同一张证书、
 * 同一套边界策略、同一处审计；路径上按 `/proposals` 划命名空间，不占 license 的根路径。
 *
 * 自托管（含 Cloudflare）用 `MODU_PROPOSAL_RELAY` 显式覆盖；`--relay` 只给测试与一次性联调。
 */
export const DEFAULT_PROPOSAL_RELAY = "https://license.sombo.top/proposals";

/** 提案类型（与 gap v1 的 kind 对齐；bug 与 requirement 分开，分诊标签不同） */
export const PROPOSAL_KINDS = ["gap", "requirement", "bug"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_ID_RE = /^gp-[a-f0-9]{12}$/;
/** keyId = "sha256:" + 公钥 SPKI DER 的 sha256 前 16 位十六进制 */
export const PROPOSAL_KEY_ID_RE = /^sha256:[a-f0-9]{16}$/;

/** 信封里允许出现的凭据字段名（出现即视为泄漏，拒绝发送；与 projectValidate 同一清单） */
export const SENSITIVE_KEYS = ["apiKey", "token", "password", "secret", "privateKey", "accessKey"];

export interface ProposalSignature {
  alg: "ed25519";
  keyId: string;
  /** 公钥 PEM（spki）。带上它，`modu gap verify <file>` 才能离线自证；relay 用 keyId 判身份 */
  publicKey: string;
  /** base64，对 canonical(信封去掉 signature) 的签名 */
  sig: string;
  signedAt: string;
  nonce: string;
}

export interface ProposalEnvelope {
  version: typeof PROPOSAL_ENVELOPE_VERSION;
  proposalId: string;
  proposal: Record<string, unknown>;
  context: Record<string, unknown>;
  signature: ProposalSignature;
}

export interface EnvelopeVerdict {
  ok: boolean;
  errors: string[];
}

/** 信封去掉签名后的可签对象（键序无关，签名/摘要都用它） */
export function signingPayload(envelope: Omit<ProposalEnvelope, "signature"> & { signature?: unknown }): string {
  const { signature: _ignored, ...rest } = envelope as Record<string, unknown>;
  return stableStringify(rest);
}

/** canonical 串：稳定排序，同一内容不同书写顺序必须得到同一字符串 */
export function canonicalEnvelope(envelope: unknown): string {
  return stableStringify(envelope);
}

/** 摘要输入：提案核心 + 上下文里的应用/版本（不含 nonce/时间，改时间不该改 id） */
export function proposalIdSource(input: {
  proposal: Record<string, unknown>;
  context: Record<string, unknown>;
}): string {
  return stableStringify({
    proposal: input.proposal,
    appId: input.context?.appId ?? null,
    versions: input.context?.versions ?? null,
  });
}

/** 深度扫描明文凭据字段（返回命中的键路径；不回显值） */
/** FNV-1a 短哈希（跨 node/bun/worker，不依赖 node:crypto）。 */
function shortHash(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function scanSensitive(value: unknown, prefix = ""): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => hits.push(...scanSensitive(item, `${prefix}[${index}]`)));
    return hits;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (SENSITIVE_KEYS.includes(key)) hits.push(path);
      else hits.push(...scanSensitive(item, path));
    }
  }
  return hits;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 信封形状校验（relay 与 CLI 共用；不做签名验证） */
export function validateEnvelope(raw: unknown): EnvelopeVerdict {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ["信封必须是对象"] };

  if (raw.version !== PROPOSAL_ENVELOPE_VERSION) errors.push(`version 必须是 ${PROPOSAL_ENVELOPE_VERSION}`);
  if (typeof raw.proposalId !== "string" || !PROPOSAL_ID_RE.test(raw.proposalId)) {
    errors.push("proposalId 必须形如 gp-<12 位 hex>");
  }
  if (!isPlainObject(raw.proposal)) errors.push("proposal 必须是对象");
  else {
    const proposal = raw.proposal;
    for (const field of ["id", "title", "problem", "proposal", "status"]) {
      if (typeof proposal[field] !== "string" || String(proposal[field]).trim() === "") errors.push(`proposal.${field} 必填`);
    }
    if (typeof proposal.title === "string" && proposal.title.length > 120) errors.push("proposal.title 过长（≤120）");
    if (typeof proposal.problem === "string" && proposal.problem.length > 4000) errors.push("proposal.problem 过长（≤4000）");
    if (typeof proposal.proposal === "string" && proposal.proposal.length > 8000) errors.push("proposal.proposal 过长（≤8000）");
    if (proposal.kind !== undefined && !PROPOSAL_KINDS.includes(proposal.kind as ProposalKind)) {
      errors.push(`proposal.kind 只能是 ${PROPOSAL_KINDS.join("/")}`);
    }
    if (proposal.visibility !== undefined && !["public", "internal"].includes(String(proposal.visibility))) {
      errors.push("proposal.visibility 只能是 public/internal");
    }
  }

  if (!isPlainObject(raw.context)) errors.push("context 必须是对象");
  else if (typeof raw.context.appId !== "string" || raw.context.appId.trim() === "") errors.push("context.appId 必填");

  if (!isPlainObject(raw.signature)) errors.push("signature 必须是对象");
  else {
    const sig = raw.signature;
    if (sig.alg !== "ed25519") errors.push("signature.alg 必须是 ed25519");
    if (typeof sig.keyId !== "string" || !PROPOSAL_KEY_ID_RE.test(sig.keyId)) errors.push("signature.keyId 非法");
    if (typeof sig.publicKey !== "string" || !sig.publicKey.includes("BEGIN PUBLIC KEY")) errors.push("signature.publicKey 必须是 PEM(SPKI)");
    if (typeof sig.sig !== "string" || sig.sig.length < 32) errors.push("signature.sig 必须是 base64 签名");
    if (typeof sig.signedAt !== "string" || Number.isNaN(Date.parse(sig.signedAt))) errors.push("signature.signedAt 必须是 ISO 时间");
    if (typeof sig.nonce !== "string" || sig.nonce.length < 8) errors.push("signature.nonce 必填（≥8 字符）");
  }

  const sensitive = scanSensitive(raw.proposal);
  for (const hit of sensitive) errors.push(`proposal 里出现明文凭据字段：${hit}（拒绝发送）`);
  if (JSON.stringify(raw).length > 32 * 1024) errors.push("信封超过 32 KB（证据只传摘要，不传正文）");

  return { ok: errors.length === 0, errors };
}

/** 生成 issue 正文（relay 建 issue 与 `modu gap export --markdown` 共用同一份排版） */
export function toIssueMarkdown(envelope: ProposalEnvelope): string {
  const proposal = envelope.proposal as Record<string, unknown>;
  const context = envelope.context as Record<string, unknown>;
  const impact = Array.isArray(proposal.impact) ? proposal.impact.join("、") : proposal.impact;
  const evidence = proposal.evidence;
  // 数据最小化（proposal-data-usage.md P0-4）：
  //   - evidence 原文不上传（可能含日志/样本/个人信息），只给「是否附了 + 短哈希」；
  //   - context 不含 appId（客户应用标识），只留平台版本/能力/层/影响/优先级；
  //   - 不贴完整信封（含公钥/签名/全部字段），只留 proposalId 与 trust。
  const evidenceMark = evidence === undefined ? "（未附证据）" : `已附（摘要 sha256:${shortHash(JSON.stringify(evidence))}，原文不上传）`;
  return [
    `## 问题`,
    "",
    String(proposal.problem ?? ""),
    "",
    `## 期望`,
    "",
    String(proposal.proposal ?? ""),
    "",
    "## 复现与证据",
    "",
    evidenceMark,
    "",
    "## 上下文",
    "",
    "| 项 | 值 |",
    "| --- | --- |",
    `| 平台版本 | ${String((context.versions as Record<string, unknown> | undefined)?.platform ?? "?")} |`,
    `| 能力 | ${String(context.capability ?? "-")} |`,
    `| 层 | ${String(context.layer ?? "-")} |`,
    `| 影响 | ${impact === undefined ? "-" : String(impact)} |`,
    `| 优先级 | ${String(proposal.priority ?? "-")} |`,
    `| 来源 | \`${envelope.proposalId}\` · trust=${String(context.trust ?? "app-signed")} |`,
  ].join("\n");
}
