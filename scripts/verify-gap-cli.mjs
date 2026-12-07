#!/usr/bin/env node
/**
 * modu gap CLI 门禁：缺口 list/report 聚合 + 提案签名上游（init/submit/verify/status）。
 *
 * 签名全程离线：submit 只跑 --dry-run，verify 在本地验签，不碰 relay。
 * 密钥落在 MODU_CONFIG_DIR 指向的临时目录，绝不碰用户真实 ~/.config/mesa。
 */
import { execFileSync } from "node:child_process";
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

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args, env) { return execFileSync(process.execPath, [path.join(root, "scripts", "modu.mjs"), ...args], { encoding: "utf8", env: { ...process.env, ...(env ?? {}) } }); }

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
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\nmodu gap CLI：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
