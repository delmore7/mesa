/**
 * 提案台账的只读投影（gaps + requirements）。
 *
 * 为什么单独一个模块而不是复用 `gapCli.ts` 的 `loadGaps`：
 *   - `gapCli` 是 CLI 层（带 readline、带 `process.exit`），sidecar 引用它等于把 CLI 的
 *     副作用面拉进长驻进程；
 *   - `loadGaps` 只读 `gaps/`，驾驶舱要的是「缺口 + 需求」一张表，还要把 `outbox.json`
 *     的排队状态叠上去，否则看见的都是「没提交」，实际是「提交失败在队列里」。
 *
 * 四条纪律：
 *   1. **纯读**：不写文件、不建目录、不改 mtime。缺目录就是空列表，不是错误；
 *   2. **坏文件不吞**：解析失败的进 `problems`，列表里跳过——静默跳过等于台账少一条却没人知道；
 *   3. **id 冲突要报**：`gaps/` 与 `requirements/` 同 id 时 `gap submit` 会拒（它自己判了重复），
 *      台账这里也标出来，不要合并成一条让驾驶舱以为只有一个；
 *   4. **不编造状态**：记录里没有 `status` 就是 `open`（与 `gap add` 的落盘默认一致），
 *      不猜 `submitted`；有没有真发出去只看 `upstream.proposalId`。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export type LedgerSource = "gap" | "requirement";

export interface LedgerUpstream {
  proposalId?: string;
  issue?: number;
  url?: string;
  state?: string;
  syncedAt?: string;
}

export interface LedgerEntry {
  id: string;
  /** 来自哪个目录。这是「记录在哪」，不是记录里的 `kind` 字段（那是提案类别） */
  source: LedgerSource;
  title: string;
  priority: string;
  status: string;
  layer?: string;
  capability?: string;
  visibility?: string;
  createdAt?: string;
  updatedAt?: string;
  /** problem 前 160 字，列表里够判断「值不值得发」；全文仍只在文件里 */
  problemPreview: string;
  /** 相对 projectDir，驾驶舱点开时用它定位 */
  file: string;
  /** 有 proposalId 才叫「已提交上游」 */
  submitted: boolean;
  upstream?: LedgerUpstream;
  /** 在出站队列里等重试 */
  queued: boolean;
}

export interface LedgerOutbox {
  id: string;
  file: string;
  kind: string;
  attempts: number;
  lastError?: string;
  firstQueuedAt?: string;
}

export interface LedgerResult {
  entries: LedgerEntry[];
  outbox: LedgerOutbox[];
  counts: {
    total: number;
    gap: number;
    requirement: number;
    submitted: number;
    /** 本地有记录、上游没有 proposalId、也不在队列里 → 从没发过 */
    neverSent: number;
    queued: number;
  };
  problems: string[];
}

const DIRS: Array<{ dir: string; source: LedgerSource }> = [
  { dir: path.join(".modu", "proposals", "gaps"), source: "gap" },
  { dir: path.join(".modu", "proposals", "requirements"), source: "requirement" },
];

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function upstreamOf(raw: unknown): LedgerUpstream | undefined {
  const record = jsonObject(raw);
  if (!record) return undefined;
  const proposalId = text(record.proposalId);
  // 一个 upstream 里连 proposalId 都没有，说明只是占了个键：不当作「已提交」
  if (!proposalId) return undefined;
  const issue = Number(record.issue);
  return {
    proposalId,
    ...(Number.isFinite(issue) && issue > 0 ? { issue } : {}),
    ...(text(record.url) ? { url: text(record.url) } : {}),
    ...(text(record.state) ? { state: text(record.state) } : {}),
    ...(text(record.syncedAt) ? { syncedAt: text(record.syncedAt) } : {}),
  };
}

function readOutbox(projectDir: string): { entries: LedgerOutbox[]; problems: string[] } {
  const file = path.join(projectDir, ".modu", "proposals", "outbox.json");
  if (!existsSync(file)) return { entries: [], problems: [] };
  try {
    const raw = jsonObject(JSON.parse(readFileSync(file, "utf8")));
    const list = Array.isArray(raw?.entries) ? raw.entries : [];
    const entries: LedgerOutbox[] = [];
    for (const item of list) {
      const entry = jsonObject(item);
      if (!entry) continue;
      entries.push({
        id: text(entry.id),
        file: text(entry.file),
        kind: text(entry.kind),
        attempts: Number(entry.attempts) || 0,
        ...(text(entry.lastError) ? { lastError: text(entry.lastError) } : {}),
        ...(text(entry.firstQueuedAt) ? { firstQueuedAt: text(entry.firstQueuedAt) } : {}),
      });
    }
    return { entries, problems: [] };
  } catch (error) {
    return { entries: [], problems: [`outbox.json 解析失败：${error instanceof Error ? error.message : String(error)}`] };
  }
}

/**
 * 读一份台账。
 *
 * `entries` 按「优先级 → 创建时间倒序」排：驾驶舱一屏看到的就是该先发的那几条。
 * 排序只用记录里已有的字段，缺 `createdAt` 的排在后面而不是伪造一个时间。
 */
export function readProposalLedger(projectDir: string): LedgerResult {
  const root = path.resolve(projectDir);
  const entries: LedgerEntry[] = [];
  const problems: string[] = [];

  for (const { dir, source } of DIRS) {
    const absolute = path.join(root, dir);
    if (!existsSync(absolute)) continue;
    let names: string[];
    try {
      names = readdirSync(absolute).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      problems.push(`${dir} 读不了：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const name of names) {
      const file = path.join(absolute, name);
      const relative = path.relative(root, file) || file;
      let record: Record<string, unknown> | undefined;
      try {
        record = jsonObject(JSON.parse(readFileSync(file, "utf8")));
      } catch (error) {
        problems.push(`${relative} 解析失败：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!record) {
        problems.push(`${relative} 不是 JSON 对象`);
        continue;
      }
      // 文件名与记录 id 不一致时以记录为准（`gap submit` 也这么认），没有 id 才退回文件名
      const id = text(record.id) || path.basename(name, ".json");
      const upstream = upstreamOf(record.upstream);
      const problem = text(record.problem);
      entries.push({
        id,
        source,
        title: text(record.title) || "(无标题)",
        priority: text(record.priority).toUpperCase() || "P2",
        status: text(record.status) || "open",
        ...(text(record.layer) ? { layer: text(record.layer) } : {}),
        ...(text(record.capability) ? { capability: text(record.capability) } : {}),
        ...(text(record.visibility) ? { visibility: text(record.visibility) } : {}),
        ...(text(record.createdAt) ? { createdAt: text(record.createdAt) } : {}),
        ...(text(record.updatedAt) ? { updatedAt: text(record.updatedAt) } : {}),
        problemPreview: problem.length > 160 ? `${problem.slice(0, 160)}…` : problem,
        file: relative,
        submitted: Boolean(upstream),
        ...(upstream ? { upstream } : {}),
        queued: false,
      });
    }
  }

  // 同 id 出现在两个目录：`gap submit` 会以「id 同时出现在 gaps 与 requirements」拒掉，
  // 台账这边不能悄悄只留一条——否则驾驶舱看到一条、点提交却报重复。
  const byId = new Map<string, LedgerEntry[]>();
  for (const entry of entries) {
    const bucket = byId.get(entry.id) ?? [];
    bucket.push(entry);
    byId.set(entry.id, bucket);
  }
  for (const [id, bucket] of byId) {
    if (bucket.length > 1) {
      problems.push(`id 重复：${id} 同时出现在 ${bucket.map((entry) => entry.source).join(" 与 ")}（先改掉一个，否则提交会被拒）`);
    }
  }

  const outboxRead = readOutbox(root);
  problems.push(...outboxRead.problems);
  const queuedFiles = new Set(outboxRead.entries.map((entry) => entry.file.replace(/\\/g, "/")));
  const queuedIds = new Set(outboxRead.entries.map((entry) => entry.id).filter(Boolean));
  for (const entry of entries) {
    entry.queued = queuedFiles.has(entry.file.replace(/\\/g, "/")) || queuedIds.has(entry.id);
  }

  const rank = (priority: string): number => (["P0", "P1", "P2", "P3"].includes(priority) ? ["P0", "P1", "P2", "P3"].indexOf(priority) : 9);
  entries.sort((left, right) => {
    const byPriority = rank(left.priority) - rank(right.priority);
    if (byPriority !== 0) return byPriority;
    // 没时间戳的排后面：不按「假设它很旧」去插队
    const leftTime = left.createdAt ?? "";
    const rightTime = right.createdAt ?? "";
    if (leftTime === rightTime) return left.id.localeCompare(right.id);
    if (!leftTime) return 1;
    if (!rightTime) return -1;
    return rightTime.localeCompare(leftTime);
  });

  const submitted = entries.filter((entry) => entry.submitted).length;
  const queued = entries.filter((entry) => entry.queued).length;
  return {
    entries,
    outbox: outboxRead.entries,
    counts: {
      total: entries.length,
      gap: entries.filter((entry) => entry.source === "gap").length,
      requirement: entries.filter((entry) => entry.source === "requirement").length,
      submitted,
      neverSent: entries.length - submitted - entries.filter((entry) => !entry.submitted && entry.queued).length,
      queued,
    },
    problems,
  };
}
