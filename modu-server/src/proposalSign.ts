/**
 * 提案信封的**唯一**签名/验签实现（node:crypto）。
 *
 * 为什么在这里而不在 core：Ed25519 用 Node 内置 crypto（open-core-split §4 规则 4：「Node
 * `crypto.verify` 即可，native 只做可选加速」）。core 的 envelope.ts 保持纯数据，签名只此一份，
 * CLI / relay / MCP 都调这里——三处各写一份，症状是「本地能验、relay 说签名不对」。
 *
 * 私钥落点：`<配置目录>/mesa/keys/<appId>.ed25519`（0600）。配置目录按
 * `MODU_CONFIG_DIR` > `XDG_CONFIG_HOME` > `~/.config` 解析。
 * **绝不写进项目目录**：提案目录随 git 走，密钥跟着走等于泄漏。
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  DEFAULT_PROPOSAL_RELAY,
  canonicalEnvelope,
  proposalIdSource,
  signingPayload,
  type ProposalEnvelope,
  type ProposalSignature,
} from "@modu/core/proposal/envelope.ts";

export { DEFAULT_PROPOSAL_RELAY };

export interface ProposalKeyPair {
  appId: string;
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  file: string;
}

/** 工具配置目录（与 CLI 其他本机状态同一解析顺序） */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MODU_CONFIG_DIR ?? (env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "mesa") : path.join(homedir(), ".config", "mesa"));
}

export function keyFileFor(appId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,60}$/i.test(appId)) throw new Error(`应用 id 不能当文件名：${JSON.stringify(appId)}`);
  return path.join(configDir(env), "keys", `${appId}.ed25519`);
}

function spkiDer(publicKeyPem: string): Buffer {
  const key = createPublicKey({ key: publicKeyPem, format: "pem", type: "spki" });
  return key.export({ format: "der", type: "spki" }) as Buffer;
}

/** keyId = "sha256:" + SPKI DER 的 sha256 前 8 字节（16 位 hex） */
export function keyIdOf(publicKeyPem: string): string {
  return `sha256:${createHash("sha256").update(spkiDer(publicKeyPem)).digest("hex").slice(0, 16)}`;
}

/** 新建密钥对并落盘（0600）；rotate 时旧文件先备份成 `.bak-<时间>` */
export function createKeyPair(appId: string, options: { rotate?: boolean; env?: NodeJS.ProcessEnv } = {}): ProposalKeyPair {
  const env = options.env ?? process.env;
  const file = keyFileFor(appId, env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (existsSync(file)) {
    if (!options.rotate) throw new Error(`密钥已存在：${file}（要换用 --rotate）`);
    writeFileSync(`${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`, readFileSync(file), { mode: 0o600 });
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }) as string;
  writeFileSync(file, privateKeyPem, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* 某些文件系统不支持 chmod：写模式已经 0600，忽略 */
  }
  return { appId, keyId: keyIdOf(publicKeyPem), publicKeyPem, privateKeyPem, file };
}

export function loadKeyPair(appId: string, env: NodeJS.ProcessEnv = process.env): ProposalKeyPair {
  const file = keyFileFor(appId, env);
  if (!existsSync(file)) throw new Error(`没有密钥：${file}（先运行 modu gap init）`);
  const privateKeyPem = readFileSync(file, "utf8");
  const publicKeyPem = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "pem", type: "spki" }) as string;
  return { appId, keyId: keyIdOf(publicKeyPem), publicKeyPem, privateKeyPem, file };
}

/** 提案 id：同一个「提案核心 + 应用 + 版本」永远得到同一个 id（幂等与查重都靠它） */
export function computeProposalId(proposal: Record<string, unknown>, context: Record<string, unknown>): string {
  const digest = createHash("sha256").update(proposalIdSource({ proposal, context }), "utf8").digest("hex");
  return `gp-${digest.slice(0, 12)}`;
}

function nonce(): string {
  return createHash("sha256")
    .update(`${process.hrtime.bigint()}:${process.pid}:${Math.random()}`)
    .digest("base64url")
    .slice(0, 16);
}

/** 组装并签名（提案核心 + 上下文 → 信封）。signature 里带公钥，离线可自证。 */
export function signProposal(input: {
  proposal: Record<string, unknown>;
  context: Record<string, unknown>;
  key: Pick<ProposalKeyPair, "privateKeyPem" | "publicKeyPem" | "keyId">;
  signedAt?: string;
}): ProposalEnvelope {
  const unsigned = {
    version: 1 as const,
    proposalId: computeProposalId(input.proposal, input.context),
    proposal: input.proposal,
    context: input.context,
  };
  const signature: Omit<ProposalSignature, "sig"> = {
    alg: "ed25519",
    keyId: input.key.keyId,
    publicKey: input.key.publicKeyPem,
    signedAt: input.signedAt ?? new Date().toISOString(),
    nonce: nonce(),
  };
  const sig = sign(null, Buffer.from(signingPayload(unsigned), "utf8"), createPrivateKey(input.key.privateKeyPem)).toString("base64");
  return { ...unsigned, signature: { ...signature, sig } };
}

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  /** 信封里的 id 与内容算出来的 id 是否一致（不一致说明被改过） */
  idMatches: boolean;
}

/**
 * 验签 + id 自洽 + 时间窗。
 *
 * 时间窗是防重放的一半（另一半是 relay 的 nonce 去重）：只验签名不看时间，
 * 一个截获的旧信封可以无限次重放。
 */
export function verifyProposal(envelope: ProposalEnvelope, options: { now?: Date; maxSkewMinutes?: number } = {}): VerifyResult {
  const errors: string[] = [];
  const maxSkew = (options.maxSkewMinutes ?? 1440) * 60 * 1000;
  const now = (options.now ?? new Date()).getTime();
  let idMatches = false;

  try {
    idMatches = computeProposalId(envelope.proposal, envelope.context) === envelope.proposalId;
    if (!idMatches) errors.push("proposalId 与内容摘要不一致（信封被改过）");
  } catch (error) {
    errors.push(`无法计算摘要：${error instanceof Error ? error.message : String(error)}`);
  }

  if (envelope.signature.keyId !== keyIdOf(envelope.signature.publicKey)) {
    errors.push("keyId 与 publicKey 不匹配");
  }
  try {
    const payload = Buffer.from(signingPayload(envelope), "utf8");
    const ok = verify(null, payload, createPublicKey(envelope.signature.publicKey), Buffer.from(envelope.signature.sig, "base64"));
    if (!ok) errors.push("签名验证失败");
  } catch (error) {
    errors.push(`签名验证异常：${error instanceof Error ? error.message : String(error)}`);
  }

  const signedAt = Date.parse(envelope.signature.signedAt);
  if (!Number.isFinite(signedAt)) errors.push("signedAt 不是合法时间");
  else if (Math.abs(now - signedAt) > maxSkew) errors.push(`signedAt 超出时间窗（±${options.maxSkewMinutes ?? 1440} 分钟）`);

  // canonical 串里出现非法字符（如 NaN）时 stableStringify 会给出不同结果，这里兜一个往返断言
  if (canonicalEnvelope(envelope).length === 0) errors.push("信封无法 canonical 化");

  return { ok: errors.length === 0, errors, idMatches };
}
