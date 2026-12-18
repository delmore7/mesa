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
 *   modu gap flush  [--yes] [--relay <url>] [--json]     # 重试出站队列（断网/5xx 自动入队）
 *
 * 边界（proposal-intake.md）：
 *   - 本地记录仍是**唯一写者**：提交只回写 `upstream{proposalId,issue,url,state}`；
 *   - 提案正文只存 GitHub，relay 不存；这里也不存第二份；
 *   - 没密钥/没网都能用：`export` 出签名信封，人工 `gh issue create`；
 *   - 出站队列只存「哪个文件没发出去」，不存信封：`flush` 时重新读文件签名，
 *     内容没变则 proposalId 不变，relay 幂等返回同一 issue（重试不会重复建单）。
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import {
  scanSensitive,
  toIssueMarkdown,
  validateEnvelope,
  type ProposalEnvelope,
} from "@modu/core/proposal/envelope.ts";
import { DEFAULT_PROPOSAL_RELAY, createKeyPair, keyFileFor, loadKeyPair, signProposal, verifyProposal } from "./proposalSign.ts";
import { writeAtomic } from "./projectConfigCli.ts";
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

/**
 * 统一失败出口。
 *
 * 为什么要有这个：`--json` 的契约是「stdout 恰好一份 JSON」，驾驶舱靠 `error` 码区分
 * 「业务拒绝（找不到提案 / id 冲突）」与「系统故障（spawn 失败 / 超时）」——前者不该让用户
 * 去查网络，后者才该。原先 cmdSubmit 头部五处直接 `console.error` + return，`--json` 下
 * stdout 是空的，调用方只能去猜 stderr 的中文，这是契约缺口而不是调用方的错。
 */
function failJson(
  json: boolean,
  error: string,
  message: string,
  status: number,
  extra: Record<string, unknown> = {},
): number {
  if (json) console.log(JSON.stringify({ ok: false, error, message, ...extra }, null, 2));
  else console.error(`✗ ${message}`);
  return status;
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
function resolveProposalFile(
  projectDir: string,
  id: string,
): { file: string; kind: "gap" | "requirement" } | { error: string; code: "PROPOSAL_NOT_FOUND" | "PROPOSAL_ID_CONFLICT" } {
  const candidates: Array<{ file: string; kind: "gap" | "requirement" }> = [
    { file: path.join(projectDir, ".modu", "proposals", "gaps", `${id}.json`), kind: "gap" },
    { file: path.join(projectDir, ".modu", "proposals", "requirements", `${id}.json`), kind: "requirement" },
  ];
  const hits = candidates.filter((item) => existsSync(item.file));
  if (hits.length > 1) {
    return { code: "PROPOSAL_ID_CONFLICT", error: `id 同时出现在 gaps 与 requirements：${id}（先改掉一个）` };
  }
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
    return { code: "PROPOSAL_NOT_FOUND", error: `找不到提案：${id}（看 modu gap list）` };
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

/** 回写 upstream 并返回**落盘后**的值：调用方要打印的必须是磁盘上的真相，不是合并前的旧对象 */
function writeUpstream(file: string, patch: Record<string, unknown>): Record<string, unknown> {
  const record = readJson<Record_>(file);
  const upstream = { ...(record.upstream ?? {}), ...patch, syncedAt: new Date().toISOString() };
  const next = { ...record, upstream };
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temp, file);
  return upstream as Record<string, unknown>;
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

/**
 * 出站队列：只记「哪份提案没发出去」，不存信封。
 *
 * 不存信封是刻意的：签名带 `signedAt`（relay 窗口 ±24h），存下来的旧签名重试会
 * 被判 `STALE_SIGNATURE`；存正文又会造出第二份事实源。flush 时按源文件重新签，
 * 内容没变 → proposalId 不变 → relay 幂等返回同一 issue。
 */
interface OutboxEntry {
  id: string;
  /** 相对项目根的路径，挪项目也不会失效 */
  file: string;
  kind: "gap" | "requirement";
  attempts: number;
  firstQueuedAt: string;
  lastAttemptAt: string;
  lastError: string;
}

interface Outbox {
  version: 1;
  entries: OutboxEntry[];
}

function outboxPath(projectDir: string): string {
  return path.join(projectDir, ".modu", "proposals", "outbox.json");
}

function readOutbox(projectDir: string): Outbox {
  try {
    const raw = readJson<Outbox>(outboxPath(projectDir));
    return { version: 1, entries: Array.isArray(raw.entries) ? raw.entries : [] };
  } catch {
    return { version: 1, entries: [] };
  }
}

function writeOutbox(projectDir: string, outbox: Outbox): void {
  const file = outboxPath(projectDir);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(outbox, null, 2)}\n`, "utf8");
  renameSync(temp, file);
}

function enqueueOutbox(projectDir: string, file: string, kind: "gap" | "requirement", reason: string, id?: string): OutboxEntry {
  const outbox = readOutbox(projectDir);
  const relative = path.relative(projectDir, file) || file;
  const now = new Date().toISOString();
  const existing = outbox.entries.find((entry) => entry.file === relative);
  if (existing) {
    existing.attempts += 1;
    existing.lastAttemptAt = now;
    existing.lastError = reason;
    if (id) existing.id = id;
    writeOutbox(projectDir, outbox);
    return existing;
  }
  const entry: OutboxEntry = {
    id: id || path.basename(file, ".json"),
    file: relative,
    kind,
    attempts: 1,
    firstQueuedAt: now,
    lastAttemptAt: now,
    lastError: reason,
  };
  outbox.entries.push(entry);
  writeOutbox(projectDir, outbox);
  return entry;
}

function dequeueOutbox(projectDir: string, file: string): void {
  const outbox = readOutbox(projectDir);
  const relative = path.relative(projectDir, file) || file;
  const next = outbox.entries.filter((entry) => entry.file !== relative);
  if (next.length !== outbox.entries.length) writeOutbox(projectDir, { version: 1, entries: next });
}

function queuedEntryOf(projectDir: string, id: string): OutboxEntry | undefined {
  return readOutbox(projectDir).entries.find((entry) => entry.id === id);
}

/** 只有「重试可能自己好」的失败才入队：断网、限流、5xx。确定性拒绝入队只会变成永久垃圾。 */
function transientFailure(status: number | undefined): boolean {
  return status === undefined || status === 429 || status >= 500;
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

/**
 * 缺口 v1 写入（`agent-delivery-loop.md` §4.3）：应用侧在 `report_gap` 之外的第二条写通道。
 *
 * 为什么要有：此前缺口记录只能由归档仓的 `modu-mcp-service` 写，新基础包里根本没有写入侧，
 * 于是「先记一条缺口，再送上游」这条链在应用侧断头。这里把写入前移到 CLI，MCP 只负责转发。
 *
 * 三条刻意的取舍：
 *   - **不编造评级**：`frequency`（1..5 评级）与 `occurrences`（次数）不填就不写字段，
 *     缺失只给 warning。凭空调成 3 会让平台台账的排序轴变成噪声。
 *   - **`source` 必须真实存在**：写错路径比不写更糟——平台侧会当成证据。
 *   - **同内容去重**：同 title/problem/proposal 已存在时返回原 id（duplicate），
 *     重复上报不制造第二条台账，也避免同一份内容在上游变成两个 issue。
 */
const GAP_LIMITS = { title: 200, problem: 8000, proposal: 8000, workaround: 2000 };

function gapFileOf(projectDir: string, id: string): string {
  return path.join(projectDir, ".modu", "proposals", "gaps", `${id}.json`);
}

function squash(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** 中文标题常常一个 ASCII 都不剩，回落到 capability 尾段或 "entry" */
function slugOf(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function stampOf(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function cmdAdd(argv: string[]): number {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const dryRun = argv.includes("--dry-run");
  const force = argv.includes("--force");

  const fail = (error: string, code: number, errors: string[] = []): number => {
    if (json) console.log(JSON.stringify({ ok: false, error, ...(errors.length ? { errors } : {}) }, null, 2));
    else {
      console.error(`✗ ${error}`);
      for (const item of errors) console.error(`  - ${item}`);
    }
    return code;
  };

  const fileArg = arg(argv, "file");
  let payload: Record<string, unknown> = {};
  if (fileArg) {
    if (fileArg === "-" && process.stdin.isTTY) return fail("--file - 需要从 stdin 传入 JSON（当前是 TTY，读不到内容）", 2);
    try {
      const text = fileArg === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(fileArg), "utf8");
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("缺口记录必须是 JSON 对象", 1);
      payload = parsed as Record<string, unknown>;
    } catch (error) {
      return fail(`读取/解析失败：${error instanceof Error ? error.message : String(error)}`, 1);
    }
  }

  /** flag 优先，其次 payload；两者都空就返回空串 */
  const pick = (name: string): string => arg(argv, name) || squash(payload[name]);

  const title = pick("title");
  const problem = pick("problem");
  const proposal = pick("proposal");
  const capability = pick("capability");
  const layer = pick("layer");
  const workaround = pick("workaround");
  const source = pick("source");
  const priorityRaw = pick("priority").toUpperCase();
  const visibilityRaw = pick("visibility").toLowerCase();
  const statusRaw = pick("status").toLowerCase();

  const errors: string[] = [];
  if (!title) errors.push("title 必填（一句话说清缺什么）");
  if (title.length > GAP_LIMITS.title) errors.push(`title 过长（≤${GAP_LIMITS.title}）`);
  if (!problem) errors.push("problem 必填（复现步骤 / 报错 / 期望 vs 实际）");
  if (problem.length > GAP_LIMITS.problem) errors.push(`problem 过长（≤${GAP_LIMITS.problem}）`);
  if (!proposal) errors.push("proposal 必填（建议平台怎么补）");
  if (proposal.length > GAP_LIMITS.proposal) errors.push(`proposal 过长（≤${GAP_LIMITS.proposal}）`);
  if (workaround.length > GAP_LIMITS.workaround) errors.push(`workaround 过长（≤${GAP_LIMITS.workaround}）`);
  if (statusRaw && statusRaw !== "open") errors.push(`新建缺口 status 只能是 open（${statusRaw} 由平台回填）`);

  const priority = ["P0", "P1", "P2", "P3"].includes(priorityRaw) ? priorityRaw : "P2";
  if (priorityRaw && !["P0", "P1", "P2", "P3"].includes(priorityRaw)) errors.push(`priority 非法：${priorityRaw}（P0..P3）`);

  const visibility = ["internal", "public"].includes(visibilityRaw) ? visibilityRaw : "public";
  if (visibilityRaw && !["internal", "public"].includes(visibilityRaw)) errors.push(`visibility 非法：${visibilityRaw}（internal|public）`);

  const readInt = (value: unknown): number | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : Number.NaN;
  };
  const frequency = readInt(arg(argv, "frequency") || payload.frequency);
  if (Number.isNaN(frequency)) errors.push("frequency 必须是 1..5 的整数（评级，不是次数）");
  else if (frequency !== undefined && (frequency < 1 || frequency > 5)) errors.push(`frequency 越界：${frequency}（1..5）`);
  const occurrences = readInt(arg(argv, "occurrences") || payload.occurrences);
  if (Number.isNaN(occurrences)) errors.push("occurrences 必须是整数（次数）");
  else if (occurrences !== undefined && occurrences < 1) errors.push(`occurrences 至少 1（收到 ${occurrences}）`);

  // impact：显式 > payload > 项目自身（应用侧缺口最可靠的「受影响应用」就是当前项目）
  const impactFlag = arg(argv, "impact");
  const impactRaw = payload.impact;
  let impact: string[] = [];
  if (impactFlag) impact = impactFlag.split(",").map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(impactRaw)) impact = impactRaw.map((item) => squash(item)).filter(Boolean);
  else if (typeof impactRaw === "string") impact = impactRaw.split(",").map((item) => item.trim()).filter(Boolean);
  if (impact.length === 0) {
    const project = readProject(projectDir);
    if (project.id) impact = [project.id];
  }
  if (impact.length === 0) errors.push("impact 必填（受影响应用；项目缺 .modu/project.json 时需用 --impact 指定）");

  // source 必须指向项目内的真实文件：写错路径比不写更糟，平台侧会当成证据；
  // 绝对路径 / ../ 越界同样拒绝（「项目内相对路径」是契约，不是提示）
  if (source) {
    const sourcePath = path.resolve(projectDir, source.split("#")[0]);
    const relative = path.relative(projectDir, sourcePath);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      errors.push(`source 必须是项目内文件：${source}（不允许绝对路径或越出项目根）`);
    } else if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      errors.push(`source 不存在：${source}（相对项目根；必须是真实文件）`);
    }
  }

  if (errors.length > 0) return fail("缺口记录未通过校验", 1, errors);

  const warnings: string[] = [];
  if (!source) warnings.push("缺 source：平台台账要求来源可核（补 --source <相对路径>）");
  if (frequency === undefined) warnings.push("缺 frequency：1..5 评级缺失，平台排序会退化成同级");
  if (!workaround) warnings.push("缺 workaround：open/accepted 状态下平台侧要求写绕行方案");

  // 同内容去重：同 title/problem/proposal 已在台账里，就不写第二条
  const normalized = { title: squash(title), problem: squash(problem), proposal: squash(proposal) };
  const existing = loadGaps(projectDir).items.find(
    (item) =>
      squash(item.title) === normalized.title &&
      squash(item.problem) === normalized.problem &&
      squash(item.proposal) === normalized.proposal,
  );
  if (existing && !force) {
    const where = gapFileOf(projectDir, String(existing.id));
    if (json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            id: existing.id,
            path: where,
            status: existing.status ?? "open",
            duplicate: true,
            next: `同内容缺口已存在，未重写；送上游：modu gap submit ${String(existing.id)} --yes`,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`= 缺口 ${String(existing.id)}（同内容已存在，未重写）\n  ${where}`);
    }
    return 0;
  }

  const explicitId = pick("id");
  let id = explicitId;
  if (id) {
    if (!/^gap-[a-z0-9][a-z0-9-]{2,60}$/.test(id)) errors.push(`id 非法：${id}（形如 gap-20261207-cockpit-submit）`);
    if (errors.length > 0) return fail("缺口记录未通过校验", 1, errors);
  } else {
    const dateArg = arg(argv, "date");
    const stamp = /^\d{8}$/.test(dateArg) ? dateArg : stampOf(new Date());
    const slug = slugOf(pick("slug") || title) || slugOf(capability) || "entry";
    const base = `gap-${stamp}-${slug}`;
    id = base;
    for (let index = 2; index <= 9 && existsSync(gapFileOf(projectDir, id)); index += 1) id = `${base}-${index}`;
    // 同一天同名超过 9 条时用内容摘要兜底，避免无限后缀
    if (existsSync(gapFileOf(projectDir, id))) {
      id = `${base}-${createHash("sha256").update(`${title}\n${problem}`).digest("hex").slice(0, 4)}`;
    }
  }

  const where = gapFileOf(projectDir, id);
  if (existsSync(where) && !force) {
    return fail(`缺口已存在：${id}（用 --force 覆盖，覆盖前会自动备份）`, 1);
  }

  const record: Record_ = {
    version: 1,
    id,
    title: squash(title),
    problem,
    proposal,
    status: "open",
    priority,
    ...(frequency !== undefined ? { frequency } : {}),
    ...(occurrences !== undefined ? { occurrences } : {}),
    impact,
    ...(source ? { source } : {}),
    ...(workaround ? { workaround } : {}),
    ...(capability ? { capability } : {}),
    ...(layer ? { layer } : {}),
    visibility,
    createdAt: new Date().toISOString(),
    versions: { platform: cliVersion(), contract: 1 },
  };

  if (dryRun) {
    if (json) console.log(JSON.stringify({ ok: true, dryRun: true, record, ...(warnings.length ? { warnings } : {}) }, null, 2));
    else {
      console.log("—— 以下记录将落盘（未写入）——");
      console.log(JSON.stringify(record, null, 2));
    }
    return 0;
  }

  const backup = writeAtomic(where, record, "gap");
  auditLine(projectDir, { action: "gap.add", id, title: record.title, priority, ...(source ? { source } : {}), duplicate: false });
  const next = `缺口已落盘（不改任何配置）；送上游：modu gap submit ${id} --yes，或 MCP gap_submit(upload:true)。`;

  if (json) {
    console.log(
      JSON.stringify(
        { ok: true, id, path: where, status: "open", ...(backup ? { backup } : {}), ...(warnings.length ? { warnings } : {}), next },
        null,
        2,
      ),
    );
  } else {
    console.log(`✓ 缺口 ${id}（open）\n  ${where}`);
    for (const warning of warnings) console.error(`! ${warning}`);
    console.log(`  · ${next}`);
  }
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
      return failJson(json, "ENVELOPE_UNREADABLE", `读不到信封：${error instanceof Error ? error.message : String(error)}`, 1);
    }
    const verdict = validateEnvelope(raw);
    if (!verdict.ok) {
      return failJson(json, "ENVELOPE_INVALID", `信封不合法：${verdict.errors.join("；")}`, 1, { errors: verdict.errors });
    }
    envelope = raw as ProposalEnvelope;
    const verified = verifyProposal(envelope);
    if (!verified.ok) {
      return failJson(json, "SIGNATURE_INVALID", `验签失败：${verified.errors.join("；")}`, 1, { errors: verified.errors });
    }
  } else {
    const id = argv[0] ?? "";
    if (!id) {
      return failJson(
        json,
        "USAGE",
        "用法：modu gap submit <id> [--dry-run] [--yes] [--relay <url>] | modu gap submit --file <envelope.json> [--yes]",
        2,
      );
    }
    const found = resolveProposalFile(projectDir, id);
    if ("error" in found) return failJson(json, found.code, found.error, 1);
    target = found;
    const built = buildEnvelope(projectDir, found.file, found.kind, argv);
    if ("error" in built) return failJson(json, "ENVELOPE_BUILD_FAILED", built.error, 1);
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
      if (json) return failJson(true, "CONFIRM_REQUIRED", `非交互环境提交需要显式 --yes（将发送到 ${relay}）`, 2, { relay });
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
    const reason = error instanceof Error ? error.message : String(error);
    if (target) {
      enqueueOutbox(projectDir, target.file, target.kind, reason, typeof envelope.proposal.id === "string" ? envelope.proposal.id : undefined);
      auditLine(projectDir, { action: "gap.submit", id: envelope.proposal.id ?? envelope.proposalId, result: "queued", reason });
    }
    console.error(`✗ 连不上 relay（${relay}）：${reason}`);
    if (target) console.error(`  已加入出站队列：modu gap flush --yes（重试送同一份内容不会重复建 issue）`);
    console.error("  离线可用：modu gap export <id> --markdown，然后 gh issue create -F <file>");
    if (json) console.log(JSON.stringify({ ok: false, error: "RELAY_UNREACHABLE", detail: reason, queued: Boolean(target) }, null, 2));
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
  // 5xx/429 是「现在不行」，入队等下一轮；4xx 是「这份不行」，重试只会永远失败。
  if (target && transientFailure(result.status)) {
    enqueueOutbox(projectDir, target.file, target.kind, `HTTP ${result.status}${code ? ` ${code}` : ""}`, typeof envelope.proposal.id === "string" ? envelope.proposal.id : undefined);
    console.error("  已加入出站队列：modu gap flush --yes");
  }
  if (json) {
    console.log(
      JSON.stringify(
        { ok: false, status: result.status, ...(code ? { error: code } : {}), queued: Boolean(target && transientFailure(result.status)) },
        null,
        2,
      ),
    );
  }
  return 1;
}

async function cmdFlush(argv: string[]): Promise<number> {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const relay = relayUrl(argv);
  const outbox = readOutbox(projectDir);

  if (outbox.entries.length === 0) {
    if (json) console.log(JSON.stringify({ ok: true, delivered: [], failed: [], remaining: 0 }, null, 2));
    else console.log("出站队列为空");
    return 0;
  }

  if (!argv.includes("--yes")) {
    if (!process.stdin.isTTY) {
      console.error(`✗ 非交互环境重试需要显式 --yes（将向 ${relay} 重发 ${outbox.entries.length} 份提案）`);
      return 2;
    }
    console.error(`将要重试 ${outbox.entries.length} 份提案 → ${relay}`);
    for (const entry of outbox.entries) console.error(`  · ${entry.id}（已失败 ${entry.attempts} 次：${entry.lastError}）`);
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const answer = await rl.question("继续？[y/N] ");
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.error("已取消（未发送）");
      return 1;
    }
  }

  const delivered: Array<{ id: string; proposalId: string; issue?: unknown; url?: unknown; deduplicated: boolean }> = [];
  const failed: Array<{ id: string; error: string }> = [];

  for (const entry of readOutbox(projectDir).entries) {
    const file = path.resolve(projectDir, entry.file);
    if (!existsSync(file)) {
      failed.push({ id: entry.id, error: `源文件不在了：${entry.file}` });
      continue;
    }
    const built = buildEnvelope(projectDir, file, entry.kind, argv);
    if ("error" in built) {
      // 签名/脱敏失败是确定性问题，仍留在队列里但把原因刷新给人看
      enqueueOutbox(projectDir, file, entry.kind, built.error);
      failed.push({ id: entry.id, error: built.error });
      continue;
    }

    let result: { status: number; body: Record<string, unknown> };
    try {
      result = await postEnvelope(relay, built.envelope);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      enqueueOutbox(projectDir, file, entry.kind, reason);
      failed.push({ id: entry.id, error: reason });
      continue;
    }

    const duplicate = result.status === 409 && (result.body.issue !== undefined || result.body.url !== undefined);
    if (!((result.status >= 200 && result.status < 300) || duplicate)) {
      const code = (result.body.error as { code?: string } | undefined)?.code;
      const reason = `HTTP ${result.status}${code ? ` ${code}` : ""}`;
      enqueueOutbox(projectDir, file, entry.kind, reason);
      failed.push({ id: entry.id, error: reason });
      continue;
    }

    const patch = {
      proposalId: String(result.body.proposalId ?? built.envelope.proposalId),
      issue: result.body.issue,
      url: result.body.url,
      state: String(result.body.state ?? "open"),
    };
    writeUpstream(file, patch);
    dequeueOutbox(projectDir, file);
    auditLine(projectDir, { action: "gap.flush", id: entry.id, ...patch, deduplicated: duplicate });
    delivered.push({ id: entry.id, proposalId: patch.proposalId, ...(patch.issue !== undefined ? { issue: patch.issue } : {}), ...(patch.url !== undefined ? { url: patch.url } : {}), deduplicated: duplicate });
  }

  const remaining = readOutbox(projectDir).entries.length;
  if (json) {
    console.log(JSON.stringify({ ok: remaining === 0, delivered, failed, remaining }, null, 2));
  } else {
    for (const item of delivered) {
      console.log(`✓ ${item.id} → ${String(item.url ?? "(无 url)")}${item.deduplicated ? " · 幂等返回（未重复建单）" : ""}`);
    }
    for (const item of failed) console.error(`✗ ${item.id}：${item.error}`);
    console.log(remaining === 0 ? "队列已清空" : `仍有 ${remaining} 份在队列：修好网络后 modu gap flush --yes`);
  }
  return remaining === 0 ? 0 : 1;
}

async function cmdStatus(argv: string[]): Promise<number> {
  const projectDir = projectOf(argv);
  const json = argv.includes("--json");
  const id = argv[0] ?? "";
  if (!id) {
    return failJson(json, "USAGE", "用法：modu gap status <id> [--sync] [--json]", 2);
  }
  const found = resolveProposalFile(projectDir, id);
  if ("error" in found) return failJson(json, found.code, found.error, 1);
  const record = readJson<Record_>(found.file);
  const upstream = record.upstream;

  if (argv.includes("--sync")) {
    if (!upstream?.proposalId) {
      return failJson(json, "NOT_SUBMITTED", "本地没有 upstream.proposalId：先 modu gap submit", 1, { id });
    }
    const relay = relayUrl(argv);
    try {
      const response = await fetch(`${relay}/v1/proposals/${encodeURIComponent(String(upstream.proposalId))}`);
      const body = (await response.json()) as Record<string, unknown>;
      if (!response.ok) {
        const code = (body.error as Record<string, unknown> | undefined)?.code;
        return failJson(
          json,
          "RELAY_REJECTED",
          `relay 查不到：HTTP ${response.status} ${JSON.stringify(body).slice(0, 200)}`,
          1,
          { id, status: response.status, upstream, ...(code ? { relayError: String(code) } : {}) },
        );
      }
      // 只回写 relay 说得清的字段：状态、交付版本、公开 issue。
      // deliveredIn / publicUrl 是审核与交付的结果，丢了它们应用侧只知道「关单了」，
      // 不知道交付在哪个版本、公开讨论在哪。
      const patch: Record<string, unknown> = { ...upstream, state: String(body.state ?? upstream.state ?? "unknown") };
      if (body.deliveredIn) patch.deliveredIn = String(body.deliveredIn);
      if (body.publicUrl) patch.publicUrl = String(body.publicUrl);
      const written = writeUpstream(found.file, patch);
      if (json) console.log(JSON.stringify({ ok: true, synced: true, id, upstream: written }, null, 2));
      else
        console.log(
          `✓ ${id} upstream.state=${String(written.state ?? "unknown")}` +
            `${written.deliveredIn ? ` · 交付 ${String(written.deliveredIn)}` : ""}` +
            `${written.url ? ` · ${String(written.url)}` : ""}`,
        );
      return 0;
    } catch (error) {
      return failJson(
        json,
        "RELAY_UNREACHABLE",
        `连不上 relay：${error instanceof Error ? error.message : String(error)}`,
        1,
        { id, relay, upstream },
      );
    }
  }

  const queued = queuedEntryOf(projectDir, id);
  if (json) {
    console.log(JSON.stringify({ ok: true, id, status: record.status, upstream: upstream ?? null, queued: queued ?? null }, null, 2));
    return 0;
  }
  console.log(`${id} · 本地 status=${String(record.status ?? "?")}`);
  console.log(upstream ? `  upstream: #${String(upstream.issue ?? "?")} ${String(upstream.url ?? "")} state=${String(upstream.state ?? "?")}` : "  upstream: 未提交（modu gap submit <id>）");
  if (queued) console.error(`  出站队列：${queued.attempts} 次失败（${queued.lastError}）→ modu gap flush --yes`);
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
    case "add":
      return cmdAdd(rest);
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
    case "flush":
      return cmdFlush(rest);
    default:
      console.error(
        "用法：modu gap <list|report|add|init|submit|status|export|verify|flush>\n" +
          "  list    --project <dir> [--json]\n" +
          "  report  --project <dir> [--out <file>] [--json]\n" +
          "  add     [--file <json|->] [--title ..] [--problem ..] [--proposal ..]\n" +
          "          [--priority P0..P3] [--frequency 1..5] [--occurrences n] [--impact a,b]\n" +
          "          [--source <相对路径>] [--workaround ..] [--capability <id>] [--layer <L>]\n" +
          "          [--visibility internal|public] [--id <id>] [--slug <slug>] [--force] [--dry-run] [--json]\n" +
          "  init    [--app <id>] [--rotate] [--json]\n" +
          "  submit  <id> [--dry-run] [--relay <url>] [--json]\n" +
          "  submit  --file <envelope.json> [--relay <url>]\n" +
          "  status  <id> [--sync] [--json]\n" +
          "  export  <id> [--out <file>] [--markdown] [--app <id>]\n" +
          "  verify  <file> [--json]\n" +
          "  flush   [--yes] [--relay <url>] [--json]   重试出站队列（断网/5xx 自动入队，幂等不重复建单）",
      );
      return 2;
  }
}
