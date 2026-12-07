#!/usr/bin/env node
/**
 * Cloudflare Worker 版 relay 门禁（在 Node 里直接跑同一个 Worker handler）。
 *
 * 为什么能这样测：Worker 只用标准 API（WebCrypto / fetch / Request / Response），Node 24 全都有。
 * 所以「部署到 CF 才验」变成「提交前就验」——不联网、不需要 wrangler/CF 账号。
 *
 * 覆盖：路由前缀、验签、重放、幂等、脱敏、聚合、标签补齐、webhook HMAC、
 *      mock GitHub 出站（PAT 模式）、license 归因。
 */
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-proposal-worker-"));

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 400)}`}`);
  }
}

/** 内存 KV（Node 无 KV 命名空间；只实现 worker 用到的三件事） */
function createFakeKv() {
  const store = new Map();
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    _dump: () => Object.fromEntries(store),
  };
}

// ── mock GitHub（PAT 模式出站）
const ghRequests = [];
let issueSeq = 7;
const mockGh = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += String(chunk)));
  req.on("end", () => {
    ghRequests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null, auth: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && req.url === "/repos/acme/test/labels") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ name: JSON.parse(raw).name }));
    }
    if (req.method === "POST" && req.url === "/repos/acme/test/issues") {
      res.statusCode = 201;
      // issue 号自增：多个提案各自独立（真实 GitHub 不会复用号；固定 7 会让 issue 索引互相覆盖）
      const number = issueSeq++;
      return res.end(JSON.stringify({ number, html_url: `https://github.example/acme/test/issues/${number}` }));
    }
    if (req.method === "POST" && req.url === "/repos/acme/test/issues/7/comments") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ id: 1 }));
    }
    // 公开仓：labels 与 issue 创建
    if (req.method === "POST" && req.url === "/repos/acme/public/labels") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ name: JSON.parse(raw).name }));
    }
    if (req.method === "POST" && req.url === "/repos/acme/public/issues") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ number: 11, html_url: "https://github.example/acme/public/issues/11" }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: "not found" }));
  });
});
const ghPort = await new Promise((resolve, reject) => {
  mockGh.listen(0, "127.0.0.1", () => resolve(mockGh.address().port));
  mockGh.on("error", reject);
});

try {
  // 签名用与 CLI 同一份实现（临时配置目录，不碰真实密钥）
  process.env.MODU_CONFIG_DIR = path.join(tmp, "config");
  const sign = await import(pathToFileURL(path.join(root, "modu-server/src/proposalSign.ts")).href);
  const key = sign.createKeyPair("worker-demo");
  const worker = (await import(pathToFileURL(path.join(root, "cloudflare/proposal-relay/worker.ts")).href)).default;

  const env = {
    PROPOSAL_KV: createFakeKv(),
    GH_TOKEN: "test-token",
    GH_API_BASE: `http://127.0.0.1:${ghPort}`,
    GH_REPO: "acme/test",
    GH_PUBLIC_REPO: "acme/public",
    BASE_PATH: "",
    TRUST_TOFU: "1",
    WEBHOOK_SECRET: "whsec-worker",
    BIND_SECRET: "bind-worker",
  };
  const call = (pathname, init = {}) => worker.fetch(new Request(`http://relay.local${pathname}`, init), env);
  const postJson = (pathname, body, headers = {}) =>
    call(pathname, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  const health = await (await call("/v1/health")).json();
  check("worker /v1/health", health.ok === true && health.runtime === "cloudflare-worker", health);

  const makeEnvelope = (id, extra = {}) =>
    sign.signProposal({
      proposal: { version: 1, id, kind: "gap", title: `验收 ${id}`, problem: "p", proposal: "q", status: "open", priority: "P1", capability: extra.capability, ...(extra.evidence ? { evidence: extra.evidence } : {}), visibility: "public" },
      context: { appId: "worker-demo", versions: { platform: "test", contract: 1 } },
      key,
    });

  const envelope = makeEnvelope("gap-worker-1", { capability: "view.gantt" });
  const submit = await postJson("/v1/proposals", envelope);
  const submitBody = await submit.json();
  check("worker 提交：建 issue 并回 url", submit.status === 200 && submitBody.issue === 7 && submitBody.trust === "tofu", submitBody);

  const issueReq = ghRequests.find((item) => item.method === "POST" && item.url === "/repos/acme/test/issues");
  const labelReqs = ghRequests.filter((item) => item.method === "POST" && item.url === "/repos/acme/test/labels");
  check("worker 出站：PAT Bearer + 标签补建 + labels 带 status", issueReq?.auth === "Bearer test-token" && labelReqs.length >= 3 && issueReq?.body?.labels?.includes("status:needs-triage"), { labels: labelReqs.length, auth: issueReq?.auth });

  const byId = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker 状态可查", byId.ok === true && byId.issue === 7 && byId.state === "open", byId);

  const duplicate = await postJson("/v1/proposals", envelope);
  const duplicateBody = await duplicate.json();
  check("worker 重放被拒（nonce）", duplicate.status === 409 && duplicateBody.error?.code === "STALE_SIGNATURE", duplicateBody);

  const sameContent = makeEnvelope("gap-worker-1", { capability: "view.gantt" });
  const dupContent = await postJson("/v1/proposals", sameContent);
  const dupContentBody = await dupContent.json();
  check("worker 内容幂等 409 + 同一 issue", dupContent.status === 409 && (dupContentBody.issue === 7 || dupContentBody.error?.code === "PROPOSAL_DUPLICATE"), dupContentBody);

  const badKey = sign.signProposal({
    proposal: { version: 1, id: "gap-bad", kind: "gap", title: "bad", problem: "p", proposal: "q", status: "open", priority: "P2", visibility: "public" },
    context: { appId: "worker-demo", versions: { platform: "test", contract: 1 } },
    key,
  });
  badKey.signature.publicKey = badKey.signature.publicKey.replace(/[A-Za-z0-9+/=]{16}/, "AAAAAAAAAAAAAAAA");
  const bad = await postJson("/v1/proposals", badKey);
  check("worker 错钥 401", bad.status === 401, bad.status);

  const agg2 = sign.signProposal({
    proposal: { version: 1, id: "gap-worker-2", kind: "gap", title: "同能力缺口", problem: "p2", proposal: "q2", status: "open", priority: "P2", capability: "view.gantt", visibility: "public" },
    context: { appId: "worker-demo", versions: { platform: "test", contract: 1 } },
    key,
  });
  const agg = await postJson("/v1/proposals", agg2);
  const aggBody = await agg.json();
  check("worker 同能力缺口聚合", agg.status === 409 && aggBody.aggregated === true && aggBody.occurrences === 2, aggBody);

  // 脱敏：信封里塞 token（签名覆盖它，所以先签再改会被验签拦；这里直接构造并签名合法信封）
  const sensitive = sign.signProposal({
    proposal: { version: 1, id: "gap-secret", kind: "gap", title: "带密钥", problem: "p", proposal: "q", status: "open", priority: "P2", visibility: "public", token: "sk-xxx" },
    context: { appId: "worker-demo", versions: { platform: "test", contract: 1 } },
    key,
  });
  const sensitiveRes = await postJson("/v1/proposals", sensitive);
  const sensitiveBody = await sensitiveRes.json();
  check(
    "worker 明文凭据被拒（400/422）",
    (sensitiveRes.status === 422 && sensitiveBody.error?.code === "SENSITIVE_CONTENT") ||
      (sensitiveRes.status === 400 && sensitiveBody.error?.code === "ENVELOPE_INVALID"),
    sensitiveBody,
  );

  // webhook：HMAC 正确 → closed；错误 → 401
  const { createHmac } = await import("node:crypto");
  const event = JSON.stringify({ action: "closed", repository: { full_name: "acme/test" }, issue: { number: 7 } });
  const sigHeader = `sha256=${createHmac("sha256", "whsec-worker").update(event).digest("hex")}`;
  const hook = await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sigHeader }, body: event });
  const afterHook = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker webhook closed → state=closed", hook.status === 200 && afterHook.state === "closed", { hook: hook.status, state: afterHook.state });

  const badHook = await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=dead" }, body: event });
  check("worker webhook 坏签名 401", badHook.status === 401, badHook.status);

  // 回归：labeled/status_changed 不能把 closed 覆盖回 open（真实 GitHub 会连发这两个事件）
  const labelEvent = JSON.stringify({ action: "labeled", repository: { full_name: "acme/test" }, issue: { number: 7 }, label: { name: "status:accepted" } });
  const labelSig = `sha256=${createHmac("sha256", "whsec-worker").update(labelEvent).digest("hex")}`;
  await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": labelSig }, body: labelEvent });
  const afterLabel = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker webhook labeled 不改状态（closed 不被覆盖）", afterLabel.state === "closed", afterLabel.state);

  const statusEvent = JSON.stringify({ action: "status_changed", repository: { full_name: "acme/test" }, issue: { number: 7 } });
  const statusSig = `sha256=${createHmac("sha256", "whsec-worker").update(statusEvent).digest("hex")}`;
  await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": statusSig }, body: statusEvent });
  const afterStatus = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker webhook status_changed 不改状态（乱序也不回退）", afterStatus.state === "closed", afterStatus.state);

  // 人工审核标记：comment "accepted" → accepted；"delivered in 0.6.0" → delivered（优先）
  const commentEvent = (body) => {
    const ev = JSON.stringify({ action: "created", repository: { full_name: "acme/test" }, issue: { number: 7 }, comment: { body } });
    return { ev, sig: `sha256=${createHmac("sha256", "whsec-worker").update(ev).digest("hex")}` };
  };
  const accepted1 = commentEvent("accepted，这条可以排期");
  await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": accepted1.sig }, body: accepted1.ev });
  const afterAccepted = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker comment accepted → state=accepted", afterAccepted.state === "accepted", afterAccepted.state);
  check("worker accepted 不自动公开（公开需显式 public 标记）", !ghRequests.some((r) => r.url === "/repos/acme/public/issues"), "accepted 时不应有公开仓请求");

  // P0-4：数据最小化——带 evidence 的提案，私有 issue 正文不含 evidence 原文、不含 appId
  const evidenceEnvelope = makeEnvelope("gap-evidence-1", { evidence: { log: "secret-evidence-payload", sample: "customer-data" } });
  await postJson("/v1/proposals", evidenceEnvelope);
  const evidenceIssue = ghRequests.filter((r) => r.method === "POST" && r.url === "/repos/acme/test/issues").pop();
  check(
    "worker issue 正文不上传 evidence 原文（只留摘要）",
    evidenceIssue && !/secret-evidence-payload/.test(evidenceIssue.body?.body ?? "") && /原文不上传/.test(evidenceIssue.body?.body ?? ""),
    (evidenceIssue?.body?.body ?? "").slice(0, 200),
  );
  check("worker issue 正文不含 appId（数据最小化）", evidenceIssue && !/worker-demo/.test(evidenceIssue.body?.body ?? ""), "appId 不应出现在 issue 正文");

  // P0-2：显式 public 标记才公开，且公开内容只含结构化摘要
  const publicEvent2 = commentEvent("public");
  await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": publicEvent2.sig }, body: publicEvent2.ev });
  const afterPublic = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  const publicReq = ghRequests.filter((r) => r.method === "POST" && r.url === "/repos/acme/public/issues").pop();
  check(
    "worker comment public → 建公开 issue（只含结构化摘要）",
    afterPublic.publicUrl === "https://github.example/acme/public/issues/11" &&
      publicReq &&
      /^\[gap\]/.test(publicReq.body?.title ?? "") &&
      /## 需求/.test(publicReq.body?.body ?? "") &&
      /能力/.test(publicReq.body?.body ?? "") &&
      !/## 问题/.test(publicReq.body?.body ?? "") &&
      !/worker-demo/.test(publicReq.body?.body ?? "") &&
      !/secret-evidence-payload/.test(publicReq.body?.body ?? ""),
    { url: afterPublic.publicUrl, body: (publicReq?.body?.body ?? "").slice(0, 300) },
  );
  check(
    "worker public → 私仓 issue 回链公开链接",
    ghRequests.some((r) => r.method === "POST" && r.url === "/repos/acme/test/issues/7/comments" && /已公开：https:\/\/github.example\/acme\/public\/issues\/11/.test(r.body?.body ?? "")),
    ghRequests.filter((r) => r.url?.includes("comments")).length,
  );

  const delivered1 = commentEvent("delivered in 0.6.0");
  await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": delivered1.sig }, body: delivered1.ev });
  const afterDelivered = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker comment delivered in 0.6.0 → state=delivered + 版本", afterDelivered.state === "delivered" && afterDelivered.deliveredIn === "0.6.0", afterDelivered);

  const both = commentEvent("accepted 并 delivered in 0.7.0");
  await call("/v1/webhook/github", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": both.sig }, body: both.ev });
  const afterBoth = await (await call(`/v1/proposals/${envelope.proposalId}`)).json();
  check("worker delivered 优先于 accepted", afterBoth.state === "delivered" && afterBoth.deliveredIn === "0.7.0", afterBoth);

  // 前缀：BASE_PATH=/proposals 时只有带前缀的路径可用
  const prefixedEnv = { ...env, BASE_PATH: "/proposals" };
  const prefixed = await worker.fetch(new Request("http://relay.local/proposals/v1/health"), prefixedEnv);
  const rootPath = await worker.fetch(new Request("http://relay.local/v1/health"), prefixedEnv);
  check("worker BASE_PATH=/proposals：前缀可用、根路径 404", prefixed.status === 200 && rootPath.status === 404, { prefixed: prefixed.status, root: rootPath.status });

  // license：构造 license（与 native 同格式），worker 用 WebCrypto 验
  const { generateKeyPairSync, sign: cryptoSign } = await import("node:crypto");
  const licenseKeys = generateKeyPairSync("ed25519");
  const pubDer = licenseKeys.publicKey.export({ format: "der", type: "spki" });
  const pubRaw = pubDer.subarray(pubDer.length - 32).toString("base64");
  const payload = JSON.stringify({ customer: "acme", expiresAt: new Date(Date.now() + 86400000).toISOString(), licenseId: "lic-worker-1" });
  const licenseBlob = `${Buffer.from(payload).toString("base64")}.${cryptoSign(null, Buffer.from(payload), licenseKeys.privateKey).toString("base64")}`;
  const licensedEnv = { ...env, PROPOSAL_KV: createFakeKv(), LICENSE_PUBKEY: pubRaw, BASE_PATH: "" };
  const licensedEnvelope = sign.signProposal({
    proposal: { version: 1, id: "gap-worker-licensed", kind: "gap", title: "license 归因", problem: "p", proposal: "q", status: "open", priority: "P2", visibility: "public" },
    context: { appId: "worker-demo", versions: { platform: "test", contract: 1 }, license: licenseBlob },
    key,
  });
  const licensedRes = await worker.fetch(new Request("http://relay.local/v1/proposals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(licensedEnvelope) }), licensedEnv);
  const licensedBody = await licensedRes.json();
  check("worker license 归因 trust=licensed", licensedRes.status === 200 && licensedBody.trust === "licensed" && licensedBody.licenseId === "lic-worker-1", licensedBody);
} catch (error) {
  failed += 1;
  console.log(`  ✗ 未捕获异常：${error?.stack ?? error}`);
} finally {
  mockGh.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nCloudflare Worker relay：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
