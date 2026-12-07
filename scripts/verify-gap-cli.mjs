#!/usr/bin/env node
/**
 * modu gap CLI 门禁：缺口 list/report 聚合 + 提案签名上游（init/submit/verify/status/flush）。
 *
 * 签名全程离线：submit 只跑 --dry-run，verify 在本地验签，不碰 relay。
 * 密钥落在 MODU_CONFIG_DIR 指向的临时目录，绝不碰用户真实 ~/.config/mesa。
 * flush 用一个**独立进程**的假 relay（同进程会死锁：execFileSync 阻塞事件循环）。
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-gap-cli-"));
const projectDir = path.join(tmp, "demo");
const gapsDir = path.join(projectDir, ".modu", "proposals", "gaps");
mkdirSync(gapsDir, { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ id: "gap-test", title: "缺口测试" }));
writeFileSync(path.join(gapsDir, "gap-a.json"), JSON.stringify({ version: 1, id: "gap-a", title: "A", problem: "p", proposal: "q", capability: "field.relation", layer: "C4", priority: "P1", status: "open" }));
writeFileSync(path.join(gapsDir, "gap-b.json"), JSON.stringify({ version: 1, id: "gap-b", title: "B", problem: "p", proposal: "q", capability: "view.map", layer: "C2", priority: "P2", status: "open" }));

/** 假 relay：同 proposalId 第二次返回 409 + 同一 issue（复刻 relay 的幂等语义）。 */
const relayScript = path.join(tmp, "relay.mjs");
const relayPortFile = path.join(tmp, "relay.port");
const relayLog = path.join(tmp, "relay.log");
writeFileSync(
  relayScript,
  `import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";
const seen = new Map();
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; }).on("end", () => {
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && req.url.startsWith("/v1/proposals/")) {
      const id = decodeURIComponent(req.url.slice("/v1/proposals/".length));
      const issue = seen.get(id);
      if (issue === undefined) return send(404, { error: { code: "PROPOSAL_NOT_FOUND" } });
      return send(200, { ok: true, proposalId: id, issue, url: "https://github.com/delmore7/mesa-intake/issues/" + issue, state: "closed" });
    }
    if (req.method === "POST" && req.url === "/v1/proposals") {
      let envelope = {};
      try { envelope = JSON.parse(body); } catch {}
      const id = String(envelope.proposalId ?? "");
      appendFileSync(${JSON.stringify(relayLog)}, id + "\\n");
      const prior = seen.get(id);
      if (prior !== undefined) return send(409, { error: { code: "DUPLICATE" }, proposalId: id, issue: prior, url: "https://github.com/delmore7/mesa-intake/issues/" + prior, state: "open" });
      const issue = seen.size + 7;
      seen.set(id, issue);
      return send(201, { ok: true, proposalId: id, issue, url: "https://github.com/delmore7/mesa-intake/issues/" + issue, state: "open", trust: "tofu" });
    }
    return send(404, { error: { code: "NOT_FOUND" } });
  });
});
server.listen(0, "127.0.0.1", () => { writeFileSync(${JSON.stringify(relayPortFile)}, String(server.address().port)); });
`,
);

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args, env) { return execFileSync(process.execPath, [path.join(root, "scripts", "modu.mjs"), ...args], { encoding: "utf8", env: { ...process.env, ...(env ?? {}) } }); }
function runFail(args, env) {
  try {
    run(args, env);
    return { status: 0, stderr: "" };
  } catch (error) {
    return { status: error.status ?? 1, stderr: `${error.stderr ?? ""}${error.stdout ?? ""}` };
  }
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

let relay;

try {
  const listed = JSON.parse(run(["gap", "list", "--project", projectDir, "--json"]));
  check("gap list：读到 2 条并按优先级排序", listed.ok === true && listed.count === 2 && listed.items[0]?.id === "gap-a", listed);
  const out = path.join(tmp, "report.json");
  const reported = JSON.parse(run(["gap", "report", "--project", projectDir, "--out", out, "--json"]));
  check("gap report：聚合 byLayer/byPriority", reported.ok === true && reported.report.byLayer.C4 === 1 && reported.report.byPriority.P1 === 1, reported);
  const saved = JSON.parse(readFileSync(out, "utf8"));
  check("gap report --out：落盘文件", saved.total === 2 && saved.byCapability["field.relation"] === 1, saved);

  // ---- 提案签名与上游（不联网）----
  const cfg = path.join(tmp, "cfg");
  const env = { MODU_CONFIG_DIR: cfg };
  const reqDir = path.join(projectDir, ".modu", "proposals", "requirements");
  mkdirSync(reqDir, { recursive: true });
  writeFileSync(path.join(reqDir, "req-a.json"), JSON.stringify({ version: 1, id: "req-a", title: "需求 A", problem: "p", proposal: "q", priority: "P1", status: "proposed" }));

  const inited = JSON.parse(run(["gap", "init", "--project", projectDir, "--json"], env));
  const keyFile = path.join(cfg, "keys", "gap-test.ed25519");
  check("gap init：密钥落在 MODU_CONFIG_DIR（不碰 ~/.config/mesa）", inited.ok === true && inited.appId === "gap-test" && existsSync(keyFile), inited);
  check("gap init：keyId 形如 sha256:<16 hex>", /^sha256:[a-f0-9]{16}$/.test(String(inited.keyId)), inited.keyId);
  check("gap init：私钥权限 0600", (statSync(keyFile).mode & 0o777) === 0o600, (statSync(keyFile).mode & 0o777).toString(8));

  const dry = JSON.parse(run(["gap", "submit", "req-a", "--project", projectDir, "--dry-run", "--json"], env));
  const envelope = dry.envelope ?? {};
  check("gap submit --dry-run：产出信封且不发送", dry.ok === true && dry.dryRun === true, dry);
  check("信封：proposalId 形如 gp-<12 hex>", /^gp-[a-f0-9]{12}$/.test(String(envelope.proposalId)), envelope.proposalId);
  check("信封：context 带 appId 与平台版本", envelope.context?.appId === "gap-test" && typeof envelope.context?.versions?.platform === "string", envelope.context);
  check("信封：signature 为 ed25519 且带公钥", envelope.signature?.alg === "ed25519" && String(envelope.signature?.publicKey).includes("BEGIN PUBLIC KEY"), envelope.signature?.alg);

  const envFile = path.join(tmp, "envelope.json");
  writeFileSync(envFile, JSON.stringify(envelope, null, 2));
  const verified = JSON.parse(run(["gap", "verify", envFile, "--json"], env));
  check("gap verify：离线验签通过（含 id 自洽）", verified.ok === true && verified.proposalId === envelope.proposalId, verified);

  const tampered = JSON.parse(readFileSync(envFile, "utf8"));
  tampered.proposal.title = "被改过的标题";
  const tamperFile = path.join(tmp, "tampered.json");
  writeFileSync(tamperFile, JSON.stringify(tampered, null, 2));
  let tamperRejected = false;
  try {
    run(["gap", "verify", tamperFile, "--json"], env);
  } catch (error) {
    tamperRejected = (error.status ?? 0) !== 0;
  }
  check("gap verify：改过正文的信封被拒", tamperRejected);

  const status = JSON.parse(run(["gap", "status", "req-a", "--project", projectDir, "--json"], env));
  check("gap status：未提交时 upstream 为空", status.ok === true && (status.upstream === null || status.upstream === undefined), status);

  // ---- 出站队列（断网入队 → flush 重试 → 幂等不重复建单）----
  const outboxFile = path.join(projectDir, ".modu", "proposals", "outbox.json");
  const deadRelay = "http://127.0.0.1:1";
  const offlineSubmit = runFail(["gap", "submit", "req-a", "--project", projectDir, "--relay", deadRelay, "--yes", "--json"], env);
  const outbox = existsSync(outboxFile) ? JSON.parse(readFileSync(outboxFile, "utf8")) : { entries: [] };
  check("submit 断网：失败且入出站队列", offlineSubmit.status !== 0 && outbox.entries.length === 1 && outbox.entries[0].id === "req-a", { status: offlineSubmit.status, outbox });

  const queuedStatus = JSON.parse(run(["gap", "status", "req-a", "--project", projectDir, "--json"], env));
  check("gap status：排队项带失败次数与原因", queuedStatus.queued?.attempts >= 1 && typeof queuedStatus.queued.lastError === "string", queuedStatus.queued);

  const noYes = runFail(["gap", "flush", "--project", projectDir, "--json"], env);
  check("gap flush：非交互缺 --yes 被拒（不静默外发）", noYes.status === 2 && noYes.stderr.includes("--yes"), noYes.stderr.slice(-160));

  relay = spawn(process.execPath, [relayScript], { stdio: "ignore" });
  for (let i = 0; i < 200 && !existsSync(relayPortFile); i += 1) sleepSync(25);
  const relayPort = existsSync(relayPortFile) ? readFileSync(relayPortFile, "utf8").trim() : "";
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  check("假 relay 就绪", /^\d+$/.test(relayPort), relayPort);

  const flushed = JSON.parse(run(["gap", "flush", "--project", projectDir, "--relay", relayUrl, "--yes", "--json"], env));
  check("gap flush：队列送达并清空", flushed.ok === true && flushed.delivered.length === 1 && flushed.delivered[0].issue === 7 && flushed.remaining === 0, flushed);

  const afterFlush = JSON.parse(run(["gap", "status", "req-a", "--project", projectDir, "--json"], env));
  check("flush 后：upstream 回写、队列项消失", afterFlush.upstream?.issue === 7 && (afterFlush.queued === null || afterFlush.queued === undefined), afterFlush);

  const emptyFlush = JSON.parse(run(["gap", "flush", "--project", projectDir, "--relay", relayUrl, "--yes", "--json"], env));
  check("gap flush：队列为空时返回 0", emptyFlush.ok === true && emptyFlush.delivered.length === 0 && emptyFlush.remaining === 0, emptyFlush);

  const resubmit = JSON.parse(run(["gap", "submit", "req-a", "--project", projectDir, "--relay", relayUrl, "--yes", "--json"], env));
  check("重发同一份内容：relay 幂等返回同一 issue", resubmit.ok === true && resubmit.deduplicated === true && resubmit.issue === 7, resubmit);

  const posts = readFileSync(relayLog, "utf8").trim().split("\n").filter(Boolean);
  check("重试未产生新单：两次 POST 只对应一个 proposalId", posts.length === 2 && new Set(posts).size === 1, posts);

  const synced = JSON.parse(run(["gap", "status", "req-a", "--project", projectDir, "--sync", "--relay", relayUrl, "--json"], env));
  check("gap status --sync：issue 关单后回写 state=closed", synced.ok === true && synced.upstream?.state === "closed", synced.upstream);

  const syncedAgain = JSON.parse(run(["gap", "status", "req-a", "--project", projectDir, "--json"], env));
  check("sync 结果落盘（本地仍是唯一写者）", syncedAgain.upstream?.state === "closed" && syncedAgain.upstream?.issue === 7, syncedAgain.upstream);

  const rejected = runFail(["gap", "submit", "req-a", "--project", projectDir, "--relay", `${relayUrl}/nope`, "--yes", "--json"], env);
  const outboxAfterReject = existsSync(outboxFile) ? JSON.parse(readFileSync(outboxFile, "utf8")) : { entries: [] };
  check("4xx 确定性失败不入队（避免永久垃圾）", rejected.status !== 0 && outboxAfterReject.entries.length === 0, { status: rejected.status, entries: outboxAfterReject.entries });
} finally {
  relay?.kill();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nmodu gap CLI：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
