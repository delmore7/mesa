/**
 * Cloudflare Worker 版提案 relay（与 scripts/proposal-relay.mjs 同协议）。
 *
 * 为什么单独一份：Workers 没有 node:http / fs / node:crypto。这里只换 IO 与密码学实现：
 *   - 验签：WebCrypto Ed25519（与 Node 的 Ed25519 同一算法、同一字节）
 *   - canonical：**复用** `packages/core/src/proposal/envelope.ts`（不复制第二套排序规则）
 *   - 存储：KV（索引、nonce、配额），**不存提案正文**
 *   - GitHub 出站：fetch + App JWT（RS256）或 PAT
 *
 * 已知上限（KV 不是事务存储）：
 *   - 配额/去重是「先读后写」，并发下可能短暂超出：严格配额需换 Durable Object；
 *   - nonce 去重同理（窗口 24h，TTL 过期后重放会被时间窗挡住）。
 *   这两条是刻意取舍：提案不是资金路径，宁可用 KV 的简单与便宜。
 *
 * 路由（可按 BASE_PATH 挂到 /proposals 下）：
 *   GET  /v1/health
 *   POST /v1/proposals
 *   GET  /v1/proposals/{proposalId}
 *   POST /v1/keys/bind | /v1/keys/revoke
 *   GET  /v1/quota?keyId=
 *   POST /v1/webhook/github
 */
import {
  scanSensitive,
  signingPayload,
  toIssueMarkdown,
  validateEnvelope,
} from "../../packages/core/src/proposal/envelope.ts";

interface Env {
  PROPOSAL_KV: KVNamespaceLike;
  GH_REPO?: string;
  GH_PRIVATE_REPO?: string;
  /** 对外公布的公开仓（accepted 时同步一条脱敏 issue）；空 = 不同步 */
  GH_PUBLIC_REPO?: string;
  GH_TOKEN?: string;
  GH_APP_ID?: string;
  GH_PRIVATE_KEY?: string; // PKCS8 PEM
  GH_INSTALLATION_ID?: string;
  GH_API_BASE?: string;
  WEBHOOK_SECRET?: string;
  BIND_SECRET?: string;
  LICENSE_PUBKEY?: string; // base64 raw 32B
  TRUST_TOFU?: string;
  RATE_PER_KEY?: string;
  RATE_LICENSED?: string;
  BASE_PATH?: string;
}

interface KVNamespaceLike {
  get(key: string, options?: { type?: "text" } | string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

const enc = new TextEncoder();
const MAXY_BODY = 64 * 1024;
const WINDOW_MS = 24 * 3600 * 1000;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function err(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: { code, message }, ...extra }, status);
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesToB64(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function bytesToB64url(bytes: Uint8Array<ArrayBuffer>): string {
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  return b64ToBytes(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** keyId = sha256(SPKI DER) 前 8 字节；与 Node/CLI 完全一致 */
async function keyIdOfPem(publicKeyPem: string): Promise<string> {
  return `sha256:${(await sha256Hex(pemToDer(publicKeyPem))).slice(0, 16)}`;
}

async function verifyEd25519(publicKeyPem: string, signature: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const key = await crypto.subtle.importKey("spki", pemToDer(publicKeyPem), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
}

/** MESA license：base64(payload).base64(sig)，验签对象是 payload 解码后的原始字节 */
async function verifyLicenseBlob(blob: string, publicKeyB64: string): Promise<{ ok: boolean; reason?: string; payload?: Record<string, any> }> {
  const [payloadPart, signaturePart] = String(blob).trim().split(".");
  if (!payloadPart || !signaturePart) return { ok: false, reason: "license 形状必须是 base64(payload).base64(signature)" };
  const raw = b64ToBytes(publicKeyB64);
  if (raw.byteLength !== 32) return { ok: false, reason: "LICENSE_PUBKEY 必须是 32 字节 base64" };
  const prefix = b64ToBytes("MCowBQYDK2VwAyEA"); // SPKI DER 前缀（Ed25519）
  const spki = new Uint8Array(prefix.length + raw.length);
  spki.set(prefix, 0);
  spki.set(raw, prefix.length);
  const key = await crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
  const payloadBytes = b64ToBytes(payloadPart);
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, b64ToBytes(signaturePart), payloadBytes);
  if (!ok) return { ok: false, reason: "license 签名验证失败" };
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { ok: false, reason: "license payload 不是 JSON" };
  }
  if (payload.expiresAt && Date.parse(payload.expiresAt) < Date.now()) return { ok: false, reason: "license 已过期" };
  return { ok: true, payload };
}

// ---------------------------------------------------------------- KV 小助手

async function kvGet<T>(env: Env, key: string): Promise<T | null> {
  const raw = await env.PROPOSAL_KV.get(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function kvPut(env: Env, key: string, value: unknown, ttl?: number): Promise<void> {
  await env.PROPOSAL_KV.put(key, JSON.stringify(value), ttl ? { expirationTtl: ttl } : undefined);
}

// ---------------------------------------------------------------- GitHub 出站

const labelCache = new Map<string, Set<string>>();

async function githubToken(env: Env): Promise<string> {
  if (env.GH_TOKEN) return env.GH_TOKEN;
  if (!env.GH_APP_ID || !env.GH_PRIVATE_KEY || !env.GH_INSTALLATION_ID) {
    throw new Error("缺少 GitHub 凭据：GH_TOKEN 或 (GH_APP_ID + GH_PRIVATE_KEY + GH_INSTALLATION_ID)");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = bytesToB64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = bytesToB64url(enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: env.GH_APP_ID })));
  const unsigned = `${header}.${payload}`;
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(env.GH_PRIVATE_KEY), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(unsigned));
  const api = (env.GH_API_BASE ?? "https://api.github.com").replace(/\/+$/, "");
  const response = await fetch(`${api}/app/installations/${env.GH_INSTALLATION_ID}/access_tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${unsigned}.${bytesToB64url(new Uint8Array(signature))}`, accept: "application/vnd.github+json", "user-agent": "mesa-proposal-relay-worker" },
  });
  if (!response.ok) throw new Error(`GitHub App token 获取失败：HTTP ${response.status}`);
  const body = (await response.json()) as { token: string };
  return body.token;
}

function labelsFor(envelope: any): string[] {
  const proposal = envelope.proposal ?? {};
  const kind = typeof proposal.kind === "string" ? proposal.kind : "gap";
  const labels = [`source:app-signed`, `trust:tofu`, `kind:${kind}`, "status:needs-triage"];
  // trust 标签在提交处理里按实际 identity 补（这里先给默认，下面会被覆盖）
  if (typeof proposal.layer === "string" && /^C[0-5]$/.test(proposal.layer)) labels.push(`layer:${proposal.layer.toLowerCase()}`);
  if (typeof proposal.priority === "string" && /^P[0-3]$/.test(proposal.priority)) labels.push(`priority:${proposal.priority.toLowerCase()}`);
  if (envelope.context?.appId) labels.push(`app:${String(envelope.context.appId).slice(0, 40)}`);
  return labels;
}

async function ensureLabels(env: Env, repo: string, labels: string[], token: string): Promise<void> {
  const known = labelCache.get(repo) ?? new Set<string>();
  const api = (env.GH_API_BASE ?? "https://api.github.com").replace(/\/+$/, "");
  for (const name of labels) {
    if (known.has(name)) continue;
    try {
      const response = await fetch(`${api}/repos/${repo}/labels`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "mesa-proposal-relay-worker" },
        body: JSON.stringify({ name, color: "ededed" }),
      });
      if (response.ok || response.status === 422) known.add(name);
    } catch {
      /* 下次再补 */
    }
  }
  labelCache.set(repo, known);
}

async function createIssue(env: Env, envelope: any, trust: string): Promise<{ issue: number; url: string; repo: string }> {
  const repo = envelope.proposal.visibility === "internal" ? (env.GH_PRIVATE_REPO ?? "mesa/support") : (env.GH_REPO ?? "mesa/mesa");
  const token = await githubToken(env);
  const labels = labelsFor(envelope)
    .filter((label) => !label.startsWith("trust:"))
    .concat(`trust:${trust}`, trust === "licensed" ? "source:pro" : "source:app-signed");
  await ensureLabels(env, repo, labels, token);
  const api = (env.GH_API_BASE ?? "https://api.github.com").replace(/\/+$/, "");
  const envelopeForIssue = { ...envelope, context: { ...envelope.context, ...(envelope.context?.license ? { license: "<redacted:见 relay 验签记录>" } : {}) } };
  const response = await fetch(`${api}/repos/${repo}/issues`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "mesa-proposal-relay-worker" },
    body: JSON.stringify({
      title: `[${String(envelope.proposal.kind ?? "gap")}] ${String(envelope.proposal.title ?? "").slice(0, 120)}`,
      body: toIssueMarkdown(envelopeForIssue),
      labels,
    }),
  });
  if (!response.ok) throw new Error(`GitHub 建 issue 失败：HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  const issue = (await response.json()) as { number: number; html_url: string };
  return { issue: issue.number, url: issue.html_url, repo };
}

/** 公开 issue 的正文：只放结构化摘要（能力/优先级/类型/标题），自由文本由维护者人工过目后编辑。 */
function toPublicMarkdown(entry: any): string {
  const pub = entry.public ?? {};
  return [
    "## 需求",
    "",
    String(pub.title || entry.title || ""),
    "",
    "## 能力与优先级",
    "",
    `- 能力：${pub.capability || "（未标注）"}`,
    `- 优先级：${pub.priority || "P2"}`,
    `- 类型：${pub.kind || "gap"}`,
    "",
    "## 计划",
    "",
    "待排期。交付后本 issue 会标记为 closed 并注明版本。",
    "",
    "_本文由应用侧提案系统同步的结构化摘要（人工审核后公开）；不含应用身份、内部上下文与原始证据。_",
  ].join("\n");
}

async function createPublicIssue(env: Env, entry: any, token: string): Promise<{ issue: number; url: string; repo: string }> {
  const repo = String(env.GH_PUBLIC_REPO ?? "").trim();
  if (!repo) throw new Error("GH_PUBLIC_REPO 为空");
  const labels = ["source:proposal", "status:accepted"];
  await ensureLabels(env, repo, labels, token);
  const api = (env.GH_API_BASE ?? "https://api.github.com").replace(/\/+$/, "");
  // 标题只取一次：有 capability 用能力名，否则用提案标题（旧 entry 可能没有 public 字段，兜底 entry.title）
  const label = String(entry.public?.capability ?? "").trim() || String(entry.title ?? "").slice(0, 100);
  const title = `[${String(entry.public?.kind ?? "gap")}] ${label}`.trim();
  const response = await fetch(`${api}/repos/${repo}/issues`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "mesa-proposal-relay-worker" },
    body: JSON.stringify({ title, body: toPublicMarkdown(entry), labels }),
  });
  if (!response.ok) throw new Error(`公开仓建 issue 失败：HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  const issue = (await response.json()) as { number: number; html_url: string };
  return { issue: issue.number, url: issue.html_url, repo };
}

/** 在私仓 issue 上回链公开 issue（失败不阻断，状态已更新）。 */
async function commentLink(env: Env, repo: string, issue: number, body: string, token: string): Promise<void> {
  const api = (env.GH_API_BASE ?? "https://api.github.com").replace(/\/+$/, "");
  try {
    await fetch(`${api}/repos/${repo}/issues/${issue}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "mesa-proposal-relay-worker" },
      body: JSON.stringify({ body }),
    });
  } catch {
    /* 回链是增强信息，不阻断主流程 */
  }
}

/** 公开投影：只在显式 `public` 标记（comment 或 label）时调用；幂等、失败不阻断。 */
async function publishIfNeeded(env: Env, entry: any, repo: string, issueNumber: number): Promise<void> {
  if (!env.GH_PUBLIC_REPO || entry.publicUrl || entry.aggregatedInto) return;
  try {
    const token = await githubToken(env);
    const pub = await createPublicIssue(env, entry, token);
    entry.publicIssue = pub.issue;
    entry.publicUrl = pub.url;
    entry.publicRepo = pub.repo;
    await commentLink(env, repo, issueNumber, `已公开：${pub.url}`, token);
  } catch (error) {
    console.error(`公开仓同步失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------- 主处理

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    let pathname = url.pathname;
    const base = (env.BASE_PATH ?? "/proposals").replace(/\/+$/, "");
    if (base) {
      if (pathname === base) pathname = "/";
      else if (pathname.startsWith(`${base}/`)) pathname = pathname.slice(base.length);
      else return err(404, "NOT_FOUND", `relay 挂在 ${base} 下：${pathname}`);
    }

    if (request.method === "GET" && pathname === "/v1/health") {
      return json({
        ok: true,
        runtime: "cloudflare-worker",
        basePath: base || "/",
        github: { repo: env.GH_REPO ?? "mesa/mesa", ready: Boolean(env.GH_TOKEN || env.GH_APP_ID) },
        tofu: env.TRUST_TOFU !== "0",
      });
    }

    if (request.method === "POST" && pathname === "/v1/webhook/github") {
      const secret = env.WEBHOOK_SECRET;
      const header = request.headers.get("x-hub-signature-256") ?? "";
      const raw = await request.text();
      if (!secret) return err(401, "SIGNATURE_INVALID", "worker 未配置 WEBHOOK_SECRET");
      // 用 subtle.verify 做常量时间比较：自己 sign 再比字符串既多一步，也不是恒定时间
      const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      const hex = header.startsWith("sha256=") ? header.slice("sha256=".length) : "";
      const sigBytes = new Uint8Array(hex.length / 2);
      for (let index = 0; index < sigBytes.length; index += 1) sigBytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
      const hookOk = hex.length === 64 && (await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(raw)));
      if (!hookOk) return err(401, "SIGNATURE_INVALID", "webhook HMAC 校验失败");
      let event: any;
      try {
        event = JSON.parse(raw);
      } catch {
        return err(400, "ENVELOPE_INVALID", "webhook body 不是 JSON");
      }
      const repo: string | undefined = event.repository?.full_name;
      // label `public`：维护者用打标签的方式同意公开（与 comment public 等价）
      if (event.action === "labeled" && event.label?.name === "public" && event.issue) {
        const proposalId = await findProposalByIssue(env, repo, event.issue.number);
        if (proposalId) {
          const entry = (await kvGet<any>(env, `proposal:${proposalId}`)) ?? {};
          if (repo) await publishIfNeeded(env, entry, repo, event.issue.number);
          entry.updatedAt = new Date().toISOString();
          await kvPut(env, `proposal:${proposalId}`, entry);
        }
      }
      if (event.issue) {
        // 只有 closed/reopened 才改状态：GitHub 关闭 issue 时会连发 status_changed + closed，
        // 乱序到达时若把所有 issue 事件都写成 open，后到的 status_changed 会把 closed 覆盖回去
        // （线上踩过：关 issue 后状态又变回 open）。
        const proposalId = await findProposalByIssue(env, repo, event.issue.number);
        if (proposalId && (event.action === "closed" || event.action === "reopened")) {
          const entry = (await kvGet<any>(env, `proposal:${proposalId}`)) ?? {};
          entry.state = event.action === "closed" ? "closed" : "open";
          entry.updatedAt = new Date().toISOString();
          await kvPut(env, `proposal:${proposalId}`, entry);
        }
      }
      if (event.comment && event.issue) {
        // 人工审核标记（约定词，大小写不敏感）：
        //   accepted            → 人审通过/可实现，后续工作流可据此自动推进
        //   delivered in <版本> → 已交付，记录版本
        //   public              → 同意公开：同步一条结构化摘要到公开仓（P0-2 人工 gate）
        // delivered 优先；public 只做公开投影、不改状态。
        const body = String(event.comment.body ?? "");
        const delivered = /delivered in ([\w.\-]+)/i.exec(body);
        const accepted = !delivered && /\baccepted\b/i.test(body);
        const wantPublic = !delivered && !accepted && /\bpublic\b/i.test(body);
        const proposalId = await findProposalByIssue(env, repo, event.issue.number);
        if ((delivered || accepted || wantPublic) && proposalId) {
          const entry = (await kvGet<any>(env, `proposal:${proposalId}`)) ?? {};
          if (delivered) {
            entry.state = "delivered";
            entry.deliveredIn = delivered[1];
          } else if (accepted) {
            entry.state = "accepted";
            entry.acceptedAt = new Date().toISOString();
          }
          if (wantPublic && repo) await publishIfNeeded(env, entry, repo, event.issue.number);
          entry.updatedAt = new Date().toISOString();
          await kvPut(env, `proposal:${proposalId}`, entry);
        }
      }
      return json({ ok: true });
    }

    if (request.method === "POST" && pathname === "/v1/keys/bind") {
      if (!env.BIND_SECRET) return err(403, "BIND_DISABLED", "worker 未配置 BIND_SECRET");
      if (request.headers.get("x-bind-secret") !== env.BIND_SECRET) return err(401, "UNAUTHENTICATED", "x-bind-secret 不正确");
      const body: any = await request.json().catch(() => ({}));
      const keyId = String(body.keyId ?? "");
      const publicKey = String(body.publicKey ?? "");
      if (!/^sha256:[a-f0-9]{16}$/.test(keyId) || !publicKey.includes("BEGIN PUBLIC KEY")) return err(400, "ENVELOPE_INVALID", "需要 keyId 与 publicKey(PEM)");
      if ((await keyIdOfPem(publicKey)) !== keyId) return err(400, "KEY_MISMATCH", "keyId 与 publicKey 不匹配");
      const existing = (await kvGet<any>(env, `key:${keyId}`)) ?? {};
      await kvPut(env, `key:${keyId}`, { ...existing, keyId, publicKey, appId: String(body.appId ?? existing.appId ?? "?"), trust: "verified", boundGithub: body.githubLogin ?? existing.boundGithub ?? null, createdAt: existing.createdAt ?? new Date().toISOString() });
      return json({ ok: true, keyId, trust: "verified" });
    }

    if (request.method === "POST" && pathname === "/v1/keys/revoke") {
      if (!env.BIND_SECRET || request.headers.get("x-bind-secret") !== env.BIND_SECRET) return err(401, "UNAUTHENTICATED", "需要 x-bind-secret");
      const body: any = await request.json().catch(() => ({}));
      const keyId = String(body.keyId ?? "");
      const existing = await kvGet<any>(env, `key:${keyId}`);
      if (!existing) return err(404, "KEY_UNKNOWN", `没有 keyId：${keyId}`);
      await kvPut(env, `key:${keyId}`, { ...existing, revokedAt: new Date().toISOString() });
      return json({ ok: true, keyId, revoked: true });
    }

    if (request.method === "GET" && pathname.startsWith("/v1/proposals/")) {
      const proposalId = decodeURIComponent(pathname.slice("/v1/proposals/".length));
      const entry = await kvGet<any>(env, `proposal:${proposalId}`);
      if (!entry) return err(404, "PROPOSAL_NOT_FOUND", `没有提案：${proposalId}`);
      return json({ ok: true, proposalId, issue: entry.issue, url: entry.url, state: entry.state, deliveredIn: entry.deliveredIn ?? null, ...(entry.publicIssue ? { publicIssue: entry.publicIssue } : {}), ...(entry.publicUrl ? { publicUrl: entry.publicUrl } : {}), updatedAt: entry.updatedAt });
    }

    if (request.method === "GET" && pathname === "/v1/quota") {
      const keyId = url.searchParams.get("keyId") ?? "";
      const used = Number((await env.PROPOSAL_KV.get(quotaKey(keyId))) ?? "0");
      const limit = Number(env.RATE_PER_KEY ?? 20);
      return json({ ok: true, keyId, used, limit, remaining: Math.max(0, limit - used) });
    }

    if (request.method === "POST" && pathname === "/v1/proposals") {
      const raw = await request.text();
      if (raw.length > MAXY_BODY) return err(413, "ENVELOPE_TOO_LARGE", "信封超过 64 KB");
      let envelope: any;
      try {
        envelope = JSON.parse(raw);
      } catch {
        return err(400, "ENVELOPE_INVALID", "body 不是 JSON");
      }
      const shape = validateEnvelope(envelope);
      if (!shape.ok) return err(400, "ENVELOPE_INVALID", shape.errors.join("；"));

      let keyId: string;
      try {
        keyId = await keyIdOfPem(envelope.signature.publicKey);
      } catch {
        return err(401, "SIGNATURE_INVALID", "公钥无法解析");
      }
      if (keyId !== envelope.signature.keyId) return err(401, "SIGNATURE_INVALID", "keyId 与 publicKey 不匹配");
      let signatureOk = false;
      try {
        signatureOk = await verifyEd25519(envelope.signature.publicKey, b64ToBytes(envelope.signature.sig), enc.encode(signingPayload(envelope)));
      } catch (error) {
        return err(401, "SIGNATURE_INVALID", `签名验证异常：${error instanceof Error ? error.message : String(error)}`);
      }
      if (!signatureOk) return err(401, "SIGNATURE_INVALID", "签名验证失败");
      const signedAt = Date.parse(envelope.signature.signedAt);
      if (!Number.isFinite(signedAt)) return err(401, "SIGNATURE_INVALID", "signedAt 不是合法时间");
      if (Math.abs(Date.now() - signedAt) > WINDOW_MS) return err(409, "STALE_SIGNATURE", "signedAt 超出时间窗（±24 小时）");
      const sensitive = scanSensitive(envelope.proposal);
      if (sensitive.length > 0) return err(422, "SENSITIVE_CONTENT", `proposal 里出现明文凭据字段：${sensitive.join("、")}`);

      // 身份：已登记优先；未登记按 TOFU（可关）
      let key = await kvGet<any>(env, `key:${keyId}`);
      if (key?.revokedAt) return err(401, "KEY_REVOKED", "keyId 已吊销");
      if (key && key.publicKey !== envelope.signature.publicKey) return err(401, "KEY_MISMATCH", "keyId 已登记的公钥与信封不一致");
      if (!key) {
        if (env.TRUST_TOFU === "0") return err(401, "KEY_UNKNOWN", "keyId 未登记（worker 关闭了 TOFU）");
        key = { keyId, publicKey: envelope.signature.publicKey, appId: String(envelope.context.appId ?? "?"), trust: "tofu", createdAt: new Date().toISOString() };
        await kvPut(env, `key:${keyId}`, key);
      }

      // license 归因
      let licenseId: string | null = null;
      if (typeof envelope.context?.license === "string" && envelope.context.license.trim() !== "") {
        if (!env.LICENSE_PUBKEY) return err(422, "LICENSE_UNCONFIGURED", "worker 未配置 LICENSE_PUBKEY");
        const check = await verifyLicenseBlob(envelope.context.license, env.LICENSE_PUBKEY);
        if (!check.ok) return err(401, "LICENSE_INVALID", check.reason ?? "license 无效");
        licenseId = check.payload?.licenseId ?? check.payload?.customer ?? "unknown";
        key = { ...key, trust: "licensed", licenseId, licenseCustomer: check.payload?.customer ?? null };
        await kvPut(env, `key:${keyId}`, key);
      }
      if (envelope.proposal.visibility === "internal" && !["verified", "licensed"].includes(key.trust)) {
        return err(403, "TRUST_INSUFFICIENT", "internal 提案需要 verified/licensed 档位");
      }

      // 重放：nonce 24h
      const nonceKey = `nonce:${keyId}:${envelope.signature.nonce}`;
      if (await env.PROPOSAL_KV.get(nonceKey)) return err(409, "STALE_SIGNATURE", "nonce 已使用（重放）");

      // 内容级幂等
      const existing = await kvGet<any>(env, `proposal:${envelope.proposalId}`);
      if (existing) {
        return err(409, "PROPOSAL_DUPLICATE", "同一提案已提交（幂等返回）", { proposalId: envelope.proposalId, issue: existing.issue, url: existing.url, state: existing.state });
      }

      // 同能力聚合
      const capability = typeof envelope.proposal.capability === "string" ? envelope.proposal.capability.trim() : "";
      const aggKey = capability ? `cap:${String(envelope.proposal.kind ?? "gap")}:${capability}` : "";
      if (capability) {
        const agg = await kvGet<any>(env, aggKey);
        if (agg) {
          const target = await kvGet<any>(env, `proposal:${agg.proposalId}`);
          if (target?.state === "open") {
            const occurrences = Number(agg.occurrences ?? 1) + 1;
            const apps = [...new Set([...(agg.apps ?? []), String(envelope.context.appId ?? "?")])].slice(-20);
            await kvPut(env, aggKey, { ...agg, occurrences, apps });
            await env.PROPOSAL_KV.put(issueKey(target.repo, target.issue), agg.proposalId);
            await kvPut(env, `proposal:${envelope.proposalId}`, { proposalId: envelope.proposalId, issue: target.issue, url: target.url, repo: target.repo, state: target.state, keyId, appId: String(envelope.context.appId ?? "?"), title: String(envelope.proposal.title ?? ""), aggregatedInto: agg.proposalId, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
            try {
              const token = await githubToken(env);
              const api = (env.GH_API_BASE ?? "https://api.github.com").replace(/\/+$/, "");
              await fetch(`${api}/repos/${target.repo}/issues/${target.issue}/comments`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "mesa-proposal-relay-worker" },
                body: JSON.stringify({ body: `+1 应用 \`${String(envelope.context.appId ?? "?")}\` 也报告了同一能力缺口（累计 ${occurrences} 次）。` }),
              });
            } catch {
              /* 评论失败不回滚聚合 */
            }
            return err(409, "PROPOSAL_DUPLICATE", "同能力缺口已存在，已聚合", { aggregated: true, proposalId: envelope.proposalId, issue: target.issue, url: target.url, state: target.state, occurrences });
          }
        }
      }

      // 配额（KV 非原子：并发可能短暂超出；严格配额换 Durable Object）
      const limit = key.trust === "licensed" ? Number(env.RATE_LICENSED ?? 100) : Number(env.RATE_PER_KEY ?? 20);
      const quotaK = quotaKey(keyId);
      const used = Number((await env.PROPOSAL_KV.get(quotaK)) ?? "0");
      if (used >= limit) return json({ error: { code: "RATE_LIMITED", message: `keyId 今日配额用尽（${limit}/天）` } }, 429, { "retry-after": "3600" });
      await env.PROPOSAL_KV.put(quotaK, String(used + 1), { expirationTtl: 2 * 86400 });

      let created;
      try {
        created = await createIssue(env, envelope, key.trust);
      } catch (error) {
        return err(503, "GITHUB_UNAVAILABLE", String(error instanceof Error ? error.message : error).slice(0, 400));
      }

      await env.PROPOSAL_KV.put(nonceKey, "1", { expirationTtl: 86400 });
      await kvPut(env, `proposal:${envelope.proposalId}`, {
        proposalId: envelope.proposalId,
        issue: created.issue,
        url: created.url,
        repo: created.repo,
        state: "open",
        keyId,
        appId: String(envelope.context.appId ?? "?"),
        title: String(envelope.proposal.title ?? ""),
        // 脱敏投影：accepted 时用它建公开 issue（不含 evidence/context/签名）
        public: {
          kind: String(envelope.proposal.kind ?? "gap"),
          title: String(envelope.proposal.title ?? ""),
          problem: String(envelope.proposal.problem ?? ""),
          proposal: String(envelope.proposal.proposal ?? ""),
          capability: String(envelope.proposal.capability ?? ""),
          priority: String(envelope.proposal.priority ?? "P2"),
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await env.PROPOSAL_KV.put(issueKey(created.repo, created.issue), envelope.proposalId);
      if (capability) await kvPut(env, aggKey, { proposalId: envelope.proposalId, issue: created.issue, occurrences: 1, apps: [String(envelope.context.appId ?? "?")] });

      return json({ ok: true, proposalId: envelope.proposalId, issue: created.issue, url: created.url, state: "open", trust: key.trust, ...(licenseId ? { licenseId } : {}) });
    }

    return err(404, "NOT_FOUND", `无此端点：${request.method} ${pathname}`);
  },
};

function quotaKey(keyId: string): string {
  return `quota:${keyId}:${new Date().toISOString().slice(0, 10)}`;
}

function issueKey(repo: string, issue: number): string {
  return `issue:${repo}#${issue}`;
}

async function findProposalByIssue(env: Env, repo: string | undefined, issue: number): Promise<string | null> {
  // KV 没有二级索引：建 issue 时写一条 issue:<repo>#<n> → proposalId
  return (await env.PROPOSAL_KV.get(issueKey(repo ?? "?", issue))) ?? null;
}
