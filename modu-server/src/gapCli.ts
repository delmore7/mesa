/**
 * `modu gap`：项目缺口/需求台账 + 提案上游（把应用侧提案变成平台仓库的 issue）。
 *
 *   modu gap list   --project <dir> [--json]
 *   modu gap report --project <dir> [--out <file>] [--json]
 *   modu gap init   [--app <id>] [--rotate] [--json]
 *   modu gap submit <id> [--dry-run] [--relay <url>] [--yes] [--json]
 *   modu gap submit --file <envelope.json> [--relay <url>]      # 发别处导出的签名信封
 *   modu gap status <id> [--sync] [--json]
 *   modu gap export <id> [--out <file>] [--markdown] [--app <id>]
 *   modu gap verify <file> [--json]
 *
 * 边界（proposal-intake.md）：
 *   - 本地记录仍是**唯一写者**：提交只回写 `upstream{proposalId,issue,url,state}`；
 *   - 提案正文只存 GitHub，relay 不存；这里也不存第二份；
 *   - 没密钥/没网都能用：`export` 出签名信封，人工 `gh issue create`。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import {
  scanSensitive,
  toIssueMarkdown,
  validateEnvelope,
  type ProposalEnvelope,
} from "@modu/core/proposal/envelope.ts";
import { DEFAULT_PROPOSAL_RELAY, createKeyPair, keyFileFor, loadKeyPair, signProposal, verifyProposal } from "./proposalSign.ts";
import { cliVersion } from "./version.ts";

interface Record_ {
  [key: string]: unknown;
  id?: string;
  title?: string;
  problem?: string;
  proposal?: string;
  status?: string;
  priority?: string;
  kind?: string;
  capability?: string;
  layer?: string;
  impact?: unknown;
  evidence?: unknown;
  visibility?: string;
  versions?: Record<string, unknown>;
  upstream?: Record<string, unknown>;
}

function arg(argv: string[], name: string, fallback = ""): string {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : fallback;
}

function projectOf(argv: string[]): string {
  return path.resolve(arg(argv, "project", process.cwd()));
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function readProject(appIdProjectDir: string): { id?: string; title?: string } {
  const file = path.join(appIdProjectDir, ".modu", "project.json");
  return existsSync(file) ? readJson<{ id?: string; title?: string }>(file) : {};
}

/** 提案文件解析：gap 与 requirement 两个目录都认，id 必须唯一 */
function resolveProposalFile(projectDir: string, id: string): { file: string; kind: "gap" | "requirement" } | { error: string } {
  const candidates: Array<{ file: string; kind: "gap" | "requirement" }> = [
    { file: path.join(projectDir, ".modu", "proposals", "gaps", `${id}.json`), kind: "gap" },
    { file: path.join(projectDir, ".modu", "proposals", "requirements", `${id}.json`), kind: "requirement" },
  ];
  const hits = candidates.filter((item) => existsSync(item.file));
  if (hits.length > 1) return { error: `id 同时出现在 gaps 与 requirements：${id}（先改掉一个）` };
  if (hits.length === 0) {
    // 兼容 report_gap 生成的文件名与记录 id 不一致的情况：按记录里的 id 扫一遍
    for (const dir of ["gaps", "requirements"]) {
      const base = path.join(projectDir, ".modu", "proposals", dir);
      if (!existsSync(base)) continue;
      for (const name of readdirSync(base)) {
        if (!name.endsWith(".json")) continue;
        try {
          const record = readJson<Record_>(path.join(base, name));
          if (record.id === id) return { file: path.join(base, name), kind: dir === "gaps" ? "gap" : "requirement" };
        } catch {
          /* 坏文件由 list 报 */
        }
      }
    }
    return { error: `找不到提案：${id}（看 modu gap list）` };
  }
  return hits[0];
}

function resolveAppId(projectDir: string, argv: string[]): { appId: string } | { error: string } {
  const explicit = arg(argv, "app");
  if (explicit) return { appId: explicit };
  const project = readProject(projectDir);
  if (project.id) return { appId: project.id };
  return { error: "拿不到应用 id：项目缺 .modu/project.json，或用 --app <id>" };
}

/**
 * relay 地址：内置固定值 → 自托管显式覆盖 → 一次性联调。
 *
 * 优先级刻意是「内置 > 环境变量 > --relay」：env 与 flag 都是**显式逃生口**，
 * 正常用户不需要知道这个地址（写死才不会被配错/钓到别的收集端）。
 */
function relayUrl(argv: string[]): string {
  const explicit = arg(argv, "relay");
  const fromEnv = process.env.MODU_PROPOSAL_RELAY;
  return (explicit || fromEnv || DEFAULT_PROPOSAL_RELAY).replace(/\/+$/, "");
}

/** 记录 → 可签的提案核心（只带摘要，证据正文不上传） */
function proposalCoreOf(record: Record_, kind: "gap" | "requirement"): Record<string, unknown> {
  const evidence = Array.isArray(record.evidence)
    ? record.evidence
        .map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>) : null))
        .filter(Boolean)
        .map((item) => ({
          kind: item!.kind ?? "text",
          sha256: item!.sha256,
          bytes: item!.bytes,
          redacted: item!.redacted,
        }))
    : undefined;
  return {
    version: 1,
    id: record.id,
    kind: record.kind ?? kind,
    title: record.title,
    problem: record.problem,
    proposal: record.proposal,
    status: record.status ?? "open",
    priority: record.priority ?? "P2",
    frequency: record.frequency,
    occurrences: record.occurrences,
    impact: record.impact,
    capability: record.capability,
    layer: record.layer,
    visibility: record.visibility ?? "public",
    evidence,
  };
}

function contextOf(appId: string, record: Record_, argv: string[]): Record<string, unknown> {
  // license 归因（可选）：--license <file> 或 MODU_LICENSE_FILE；内容随信封走（relay 验签后才认）
  const licenseFlag = arg(argv, "license");
  let license: string | undefined;
  const licenseSource = licenseFlag || process.env.MODU_LICENSE_FILE || "";
  if (licenseSource) {
    try {
      license = readFileSync(path.resolve(licenseSource), "utf8").trim();
    } catch {
      license = undefined;
    }
  }
  return {
    appId,
    platform: { os: process.platform, arch: process.arch },
    versions: { platform: cliVersion(), contract: 1 },
    capability: record.capability ?? null,
    layer: record.layer ?? null,
    trust: license ? "licensed" : "app-signed",
    ...(license ? { license } : {}),
  };
}

function buildEnvelope(projectDir: string, file: string, kind: "gap" | "requirement", argv: string[]): { envelope: ProposalEnvelope } | { error: string } {
  const app = resolveAppId(projectDir, argv);
  if ("error" in app) return app;
  let key;
  try {
    key = loadKeyPair(app.appId);
  } catch (error) {
    return { error: `${error instanceof Error ? error.message : String(error)}（先运行 modu gap init）` };
  }
  let record: Record_;
  try {
    record = readJson<Record_>(file);
  } catch (error) {
    return { error: `提案文件解析失败：${error instanceof Error ? error.message : String(error)}` };
  }
  const proposal = proposalCoreOf(record, kind);
  // 两处都扫：记录里（哪怕没进信封）有凭据也拒——它多半是误贴，先清掉再谈上游
  const hits = [...new Set([...scanSensitive(record), ...scanSensitive(proposal)])];
  if (hits.length > 0) return { error: `提案里出现明文凭据字段：${hits.join("、")}（拒绝发送）` };
  return { envelope: signProposal({ proposal, context: contextOf(app.appId, record, argv), key }) };
}

function writeUpstream(file: string, patch: Record<string, unknown>): void {
  const record = readJson<Record_>(file);
  const next = { ...record, upstream: { ...(record.upstream ?? {}), ...patch, syncedAt: new Date().toISOString() } };
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temp, file);
}

function auditLine(projectDir: string, line: Record<string, unknown>): void {
  try {
    const dir = path.join(projectDir, ".modu", "audit");
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, "admin.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), ...line })}\n`);
  } catch {
    /* 审计写失败不该阻断提交，但调用方已经拿到 issue 号 */
  }
}

function loadGaps(projectDir: string): { items: Record_[]; problems: string[] } {
  const dir = path.join(projectDir, ".modu", "proposals", "gaps");
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  const items: Record_[] = [];
  const problems: string[] = [];
  for (const file of files) {
    try {
      const raw = readJson<Record_>(path.join(dir, file));
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.title !== "string") {
        problems.push(`${file}: 缺 id/title`);
        continue;
      }
      items.push(raw);
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  items.sort((a, b) => String(a.priority ?? "P2").localeCompare(String(b.priority ?? "P2")) || String(a.id).localeCompare(String(b.id)));
  return { items, problems };
}

// ---------------------------------------------------------------- 子命令

function cmdList(argv: string[]): number {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const { items, problems } = loadGaps(projectDir);
  if (json) {
    console.log(JSON.stringify({ ok: problems.length === 0, count: items.length, items, problems }, null, 2));
    return problems.length === 0 ? 0 : 1;
  }
  for (const item of items) console.log(`${String(item.priority ?? "P2").padEnd(3)} ${String(item.layer ?? "?").padEnd(3)} ${item.id}  ${item.title}`);
  if (items.length === 0) console.log("项目里没有缺口记录（report_gap 写入 .modu/proposals/gaps/）");
  if (problems.length > 0) console.error(`! ${problems.length} 个文件未解析：${problems.join("；")}`);
  return problems.length === 0 ? 0 : 1;
}

function cmdReport(argv: string[]): number {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const out = arg(argv, "out");
  const { items, problems } = loadGaps(projectDir);
  const countBy = (key: string) =>
    items.reduce<Record<string, number>>((acc, item) => {
      const value = String(item[key] ?? "?");
      acc[value] = (acc[value] ?? 0) + 1;
      return acc;
    }, {});
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    project: projectDir,
    total: items.length,
    byStatus: countBy("status"),
    byLayer: countBy("layer"),
    byPriority: countBy("priority"),
    byCapability: countBy("capability"),
    items,
    problems,
  };
  if (out) writeFileSync(path.resolve(out), `${JSON.stringify(report, null, 2)}\n`);
  if (json) {
    console.log(JSON.stringify({ ok: problems.length === 0, out: out ?? null, report }, null, 2));
    return problems.length === 0 ? 0 : 1;
  }
  console.log(`缺口 ${report.total} 条 · layer ${JSON.stringify(report.byLayer)} · priority ${JSON.stringify(report.byPriority)}`);
  if (out) console.log(`✓ 聚合报告 → ${out}`);
  return 0;
}

function cmdInit(argv: string[]): number {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const app = resolveAppId(projectDir, argv);
  if ("error" in app) {
    console.error(`✗ ${app.error}`);
    return 1;
  }
  try {
    const rotate = argv.includes("--rotate");
    const existing = existsSync(keyFileFor(app.appId));
    const key = existing && !rotate ? loadKeyPair(app.appId) : createKeyPair(app.appId, { rotate });
    const payload = {
      ok: true,
      appId: key.appId,
      keyId: key.keyId,
      file: key.file,
      rotated: rotate && existing,
      bind: "把 keyId 绑到 GitHub 账号（relay 端）：POST /v1/keys/bind {keyId, publicKey, code}；自托管用 PROPOSAL_BIND_SECRET",
      publicKey: key.publicKeyPem,
    };
    if (json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`✓ 应用密钥：${key.file}（0600）`);
      console.log(`  appId=${key.appId} · keyId=${key.keyId}`);
      console.log("  绑定（可选，未绑定为 TOFU 档）：把公钥与 keyId 交给 relay 的 /v1/keys/bind");
    }
    return 0;
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function postEnvelope(relay: string, envelope: ProposalEnvelope): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${relay}/v1/proposals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
  });
  const text = await response.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { error: text.slice(0, 300) };
  }
  return { status: response.status, body };
}

async function cmdSubmit(argv: string[]): Promise<number> {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const relay = relayUrl(argv);
  const fileArg = arg(argv, "file");
  let envelope: ProposalEnvelope;
  let target: { file: string; kind: "gap" | "requirement" } | undefined;

  if (fileArg) {
    let raw: unknown;
    try {
      raw = readJson(path.resolve(fileArg));
    } catch (error) {
      console.error(`✗ 读不到信封：${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    const verdict = validateEnvelope(raw);
    if (!verdict.ok) {
      console.error(`✗ 信封不合法：${verdict.errors.join("；")}`);
      return 1;
    }
    envelope = raw as ProposalEnvelope;
    const verified = verifyProposal(envelope);
    if (!verified.ok) {
      console.error(`✗ 验签失败：${verified.errors.join("；")}`);
      return 1;
    }
  } else {
    const id = argv[0] ?? "";
    if (!id) {
      console.error("用法：modu gap submit <id> [--dry-run] [--yes] [--relay <url>] | modu gap submit --file <envelope.json> [--yes]");
      return 2;
    }
    const found = resolveProposalFile(projectDir, id);
    if ("error" in found) {
      console.error(`✗ ${found.error}`);
      return 1;
    }
    target = found;
    const built = buildEnvelope(projectDir, found.file, found.kind, argv);
    if ("error" in built) {
      console.error(`✗ ${built.error}`);
      return 1;
    }
    envelope = built.envelope;
  }

  if (argv.includes("--dry-run")) {
    if (json) console.log(JSON.stringify({ ok: true, dryRun: true, envelope }, null, 2));
    else {
      console.log("—— 以下字节将被发送（未发送）——");
      console.log(JSON.stringify(envelope, null, 2));
      console.log(`—— 目标 relay：${relay} ——`);
    }
    return 0;
  }

  // 知情权 + 数据流向告知（proposal-data-usage.md P0-1）：
  // 非 dry-run 且交互时确认；非交互（CI/脚本）必须显式 --yes，绝不静默外发。
  const assumeYes = argv.includes("--yes");
  if (!assumeYes) {
    if (!process.stdin.isTTY) {
      console.error("✗ 非交互环境提交需要显式 --yes");
      console.error(`  将发送到：${relay}（平台提案服务 / Cloudflare），落点为 GitHub 私有仓`);
      console.error("  信封含：问题/期望、平台版本/能力/优先级；evidence 原文不上传（只传摘要）；被采纳后脱敏摘要可能同步到公开仓");
      return 2;
    }
    console.error(`将要发送到：${relay}（平台提案服务 / Cloudflare）`);
    console.error("  · 落点：GitHub 私有仓（平台 issue 跟踪）；relay 不存正文");
    console.error("  · 信封含：问题/期望、平台版本/能力/优先级；evidence 原文不上传（只传短哈希摘要）");
    console.error("  · 被采纳后，脱敏摘要（能力+标题）可能同步到公开仓");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const answer = await rl.question("继续发送？[y/N] ");
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.error("已取消（未发送）");
      return 1;
    }
  }

  let result: { status: number; body: Record<string, unknown> };
  try {
    result = await postEnvelope(relay, envelope);
  } catch (error) {
    console.error(`✗ 连不上 relay（${relay}）：${error instanceof Error ? error.message : String(error)}`);
    console.error("  离线可用：modu gap export <id> --markdown，然后 gh issue create -F <file>");
    return 1;
  }

  const duplicate = result.status === 409 && (result.body.issue !== undefined || result.body.url !== undefined);
  if ((result.status >= 200 && result.status < 300) || duplicate) {
    const patch = {
      proposalId: String(result.body.proposalId ?? envelope.proposalId),
      issue: result.body.issue,
      url: result.body.url,
      state: String(result.body.state ?? "open"),
    };
    if (target) {
      writeUpstream(target.file, patch);
      auditLine(projectDir, { action: "gap.submit", id: envelope.proposal.id ?? envelope.proposalId, ...patch, deduplicated: duplicate });
    }
    if (json) {
      console.log(JSON.stringify({ ok: true, deduplicated: duplicate, ...(result.body.trust ? { trust: result.body.trust } : {}), ...patch }, null, 2));
    } else {
      console.log(`✓ 提案已上游（${duplicate ? "已存在/已聚合，幂等返回" : "新建 issue"}）：${patch.url ?? "(无 url)"}${result.body.trust ? ` · trust=${String(result.body.trust)}` : ""}`);
      if (target) console.log(`  已回写：${path.relative(projectDir, target.file)} → upstream.state=${patch.state}`);
    }
    return 0;
  }

  const error = result.body.error;
  const code = typeof error === "object" && error ? (error as { code?: string }).code : undefined;
  console.error(`✗ relay 拒绝（HTTP ${result.status}${code ? ` ${code}` : ""}）：${typeof error === "string" ? error : JSON.stringify(result.body).slice(0, 400)}`);
  if (code === "STALE_SIGNATURE") console.error("  本机时钟偏差过大或重放；校准时间后重试");
  if (code === "SIGNATURE_INVALID") console.error("  relay 不认这个签名；确认它的公钥表里有 keyId，且没有用错密钥");
  return 1;
}

async function cmdStatus(argv: string[]): Promise<number> {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const id = argv[0] ?? "";
  if (!id) {
    console.error("用法：modu gap status <id> [--sync] [--json]");
    return 2;
  }
  const found = resolveProposalFile(projectDir, id);
  if ("error" in found) {
    console.error(`✗ ${found.error}`);
    return 1;
  }
  const record = readJson<Record_>(found.file);
  const upstream = record.upstream;

  if (argv.includes("--sync")) {
    if (!upstream?.proposalId) {
      console.error("✗ 本地没有 upstream.proposalId：先 modu gap submit");
      return 1;
    }
    const relay = relayUrl(argv);
    try {
      const response = await fetch(`${relay}/v1/proposals/${encodeURIComponent(String(upstream.proposalId))}`);
      const body = (await response.json()) as Record<string, unknown>;
      if (!response.ok) {
        console.error(`✗ relay 查不到：HTTP ${response.status} ${JSON.stringify(body).slice(0, 200)}`);
        return 1;
      }
      writeUpstream(found.file, { ...upstream, state: String(body.state ?? upstream.state ?? "unknown") });
      if (json) console.log(JSON.stringify({ ok: true, synced: true, upstream: { ...upstream, state: body.state } }, null, 2));
      else console.log(`✓ ${id} upstream.state=${String(body.state ?? "unknown")}${body.url ? ` · ${String(body.url)}` : ""}`);
      return 0;
    } catch (error) {
      console.error(`✗ 连不上 relay：${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (json) {
    console.log(JSON.stringify({ ok: true, id, status: record.status, upstream: upstream ?? null }, null, 2));
    return 0;
  }
  console.log(`${id} · 本地 status=${String(record.status ?? "?")}`);
  console.log(upstream ? `  upstream: #${String(upstream.issue ?? "?")} ${String(upstream.url ?? "")} state=${String(upstream.state ?? "?")}` : "  upstream: 未提交（modu gap submit <id>）");
  return 0;
}

function cmdExport(argv: string[]): number {
  const projectDir = projectOf(argv);
  const id = argv[0] ?? "";
  if (!id) {
    console.error("用法：modu gap export <id> [--out <file>] [--markdown] [--app <id>]");
    return 2;
  }
  const found = resolveProposalFile(projectDir, id);
  if ("error" in found) {
    console.error(`✗ ${found.error}`);
    return 1;
  }
  const built = buildEnvelope(projectDir, found.file, found.kind, argv);
  if ("error" in built) {
    console.error(`✗ ${built.error}`);
    return 1;
  }
  const out = arg(argv, "out");
  const asMarkdown = argv.includes("--markdown");
  const text = asMarkdown ? `${toIssueMarkdown(built.envelope)}\n` : `${JSON.stringify(built.envelope, null, 2)}\n`;
  if (out) {
    writeFileSync(path.resolve(out), text, "utf8");
    console.log(`✓ 已写出 ${path.resolve(out)}`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

function cmdVerify(argv: string[]): number {
  const file = argv[0] ?? "";
  if (!file) {
    console.error("用法：modu gap verify <envelope.json> [--json]");
    return 2;
  }
  const json = argv.includes("--json");
  let raw: unknown;
  try {
    raw = readJson(path.resolve(file));
  } catch (error) {
    console.error(`✗ 读不到文件：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const shape = validateEnvelope(raw);
  if (!shape.ok) {
    if (json) console.log(JSON.stringify({ ok: false, errors: shape.errors }, null, 2));
    else for (const error of shape.errors) console.error(`✗ ${error}`);
    return 1;
  }
  const envelope = raw as ProposalEnvelope;
  const verified = verifyProposal(envelope);
  if (json) {
    console.log(JSON.stringify({ ok: verified.ok, proposalId: envelope.proposalId, keyId: envelope.signature.keyId, errors: verified.errors }, null, 2));
  } else if (verified.ok) {
    console.log(`✓ 验签通过：${envelope.proposalId} · keyId=${envelope.signature.keyId} · 应用=${String(envelope.context.appId ?? "?")}`);
  } else {
    for (const error of verified.errors) console.error(`✗ ${error}`);
  }
  return verified.ok ? 0 : 1;
}

/** `modu gap <sub>` 入口 */
export async function runGap(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "list";
  const rest = argv.slice(1);
  switch (sub) {
    case "list":
      return cmdList(rest);
    case "report":
      return cmdReport(rest);
    case "init":
      return cmdInit(rest);
    case "submit":
      return cmdSubmit(rest);
    case "status":
      return cmdStatus(rest);
    case "export":
      return cmdExport(rest);
    case "verify":
      return cmdVerify(rest);
    default:
      console.error(
        "用法：modu gap <list|report|init|submit|status|export|verify>\n" +
          "  list    --project <dir> [--json]\n" +
          "  report  --project <dir> [--out <file>] [--json]\n" +
          "  init    [--app <id>] [--rotate] [--json]\n" +
          "  submit  <id> [--dry-run] [--relay <url>] [--json]\n" +
          "  submit  --file <envelope.json> [--relay <url>]\n" +
          "  status  <id> [--sync] [--json]\n" +
          "  export  <id> [--out <file>] [--markdown] [--app <id>]\n" +
          "  verify  <file> [--json]",
      );
      return 2;
  }
}
