/**
 * ChangeSet 的落盘层（N 卡 R2-B B3）。
 *
 * 落点只有两处，与文档 §6.1 的硬约束 1 一致：
 *   - `<项目>/.modu/proposals/changes/<id>.json` —— 提案本体（随项目走，git 可跟踪）
 *   - `<项目>/.modu/audit/admin.jsonl` —— 每次状态变更追加一行（不覆盖历史）
 *
 * 三条纪律：
 *   1. **不覆盖已有提案**：id 撞了就是 409，而不是「更新」。提案是历史的一部分，
 *      覆盖等于让「曾经有个提案要改这个」这件事消失；要改就新建一份。
 *   2. **原子写**：临时文件 + rename，避免半个 JSON 被应用器读到（它会当成「坏提案」而我们看不出为什么）。
 *   3. **审计先写还是先落盘**：先落盘、后审计。反过来的话，写盘失败会留下一条
 *      「说写成功了」的审计——审计宁可少一条，也不能有一条假的。
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  canonicalForHash,
  changeSetSummary,
  validateChangeSet,
  type ChangeSet,
  type ChangeSetStatus,
  type ChangeItemKind,
} from "@modu/core/proposal/changeSet.ts";

/** 单份提案上限：8 MB。提案里可能内联整页 spec，2 MB 会误伤；再大就请用 specPath */
export const MAX_CHANGESET_BYTES = 8 * 1024 * 1024;

export function changesDir(projectDir: string): string {
  return path.join(projectDir, ".modu", "proposals", "changes");
}

/** id 已经是文件名：这里再判一次字符集，防的是「调用方绕过 validateChangeSet 直接拼路径」 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,90}$/;

export function proposalPath(projectDir: string, id: string): string {
  if (!SAFE_ID.test(id)) throw new Error(`提案 id 不能当文件名：${JSON.stringify(id)}`);
  return path.join(changesDir(projectDir), `${id}.json`);
}

/**
 * 内容摘要（应用器的并发保护）。
 *
 * 规范串用 `canonicalForHash`（键序无关），摘要用 sha256 的 UTF-8 字节。
 * 两端必须用同一套：浏览器侧不自己算，一律由 sidecar 把 hash 一并返回——
 * 两套实现一定会分叉，而分叉的症状是「什么都没改，却报 beforeHash 不匹配」。
 */
export function hashOfValue(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalForHash(value), "utf8").digest("hex")}`;
}

export function hashOfFile(projectDir: string, target: string): string | null {
  const absolute = path.join(projectDir, target);
  if (!existsSync(absolute)) return null;
  try {
    return hashOfValue(JSON.parse(readFileSync(absolute, "utf8")));
  } catch {
    // 不是 JSON（例如 .mbel 源文件）：按原始字节摘要，仍然能挡住并发覆盖
    return `sha256:${createHash("sha256").update(readFileSync(absolute)).digest("hex")}`;
  }
}

export interface ProposalReadResult {
  ok: boolean;
  status: number;
  problems: string[];
  changeSet?: ChangeSet;
  /** 信封不合法时也返回原始内容（驾驶舱要能显示「这份提案坏了」而不是白屏） */
  raw?: unknown;
}

// ---------------------------------------------------------------- 提交期 beforeHash 预检

/**
 * 「还没落地、但迟早会互相覆盖」的状态：这三档之外的提案已经改过文件了，不再构成撞车。
 *
 * `rejected` / `applied` / `rolled_back` / `failed` 都不算：前两者不会再写，
 * 后两者要恢复也是「按当前内容重做」，不是「和这份抢同一个基线」。
 */
export const OPEN_PROPOSAL_STATUSES: ChangeSetStatus[] = ["draft", "submitted", "approved"];

/**
 * 覆盖式目标：`.modu/<name>.json` —— 整份配置文件（所有对象挤在同一个文件里，
 * 如 `menus.json` / `iam.json` / `datasources.json` / `models.json` / `theme.json`）。
 *
 * 为什么按**路径形状**判而不是按 kind 列一张表：kind 与文件的对应关系在应用器那边
 * （`changeApply` 直接按 `item.target` 写），列第二张表就会漂移。判据只有一条：
 * 这个文件不是「一对象一文件」（那种在 `.modu/<子目录>/<对象>.json`，例如 specs/），
 * 所以两份提案打中它 = 整文件互斥，后应用的那份必须把前一份的改动重进来。
 */
export function isOverwriteTarget(target: string): boolean {
  const segments = target.split("/");
  return segments.length === 2 && segments[0] === ".modu" && Boolean(segments[1]) && segments[1]!.endsWith(".json");
}

/** 提案碰到的目标文件（去重；坏信封里的非字符串 target 直接忽略，不猜） */
export function proposalTargets(changeSet: unknown): string[] {
  const items = (changeSet as { items?: unknown })?.items;
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    const target = (item as { target?: unknown })?.target;
    if (typeof target === "string" && target && !out.includes(target)) out.push(target);
  }
  return out;
}

/**
 * 提交期预检：逐项比对 `beforeHash` 与目标文件**当前**摘要。
 *
 * 这不是把应用侧的门挪到这里——`changeApply` 的预检语义逐字不动（它才是最后一道门，
 * 而且它按 `--target` 解析出的环境目录算摘要，可能是 uat 而非项目目录）。
 * 这一层的价值只在**发现得早**：草稿生成之后文件被人改过（或另一个人也提了一份），
 * 在提交那一刻就说清「哪个文件、期望什么、现在是什么、下一步做什么」，
 * 而不是等审批人批完、CLI 应用时才撞 409。
 */
export function beforeHashProblems(projectDir: string, changeSet: ChangeSet): string[] {
  const problems: string[] = [];
  for (const item of changeSet.items) {
    const current = hashOfFile(projectDir, item.target);
    if (item.beforeHash === null) {
      // 新建语义（设计器 +new 产出的就是这一支）：目标必须还不存在，否则「新建」= 覆盖别人的文件
      if (current !== null) {
        problems.push(
          `${item.target}：这份提案要新建该文件，但它已经存在（当前摘要 ${current}）。` +
            "    下一步：读取当前内容，把改动重放到它上面，再按当前摘要（beforeHash 填这个值）重新提交一份",
        );
      }
      continue;
    }
    if (current === item.beforeHash) continue;
    problems.push(
      `${item.target}：提案的基线是 ${item.beforeHash}，当前文件是 ${current ?? "（文件不存在，被删了或还没建）"}——` +
        "基线在草稿生成之后被改过。" +
        "    下一步：重新加载该文件的当前内容、把同样的改动重做一遍，生成一份**新提案**（换 id、beforeHash 用当前摘要）；" +
        "不要沿用这份旧基线去覆盖",
    );
  }
  return problems;
}

export function readProposal(projectDir: string, id: string): ProposalReadResult {
  let file: string;
  try {
    file = proposalPath(projectDir, id);
  } catch (error) {
    return { ok: false, status: 400, problems: [error instanceof Error ? error.message : String(error)] };
  }
  if (!existsSync(file)) return { ok: false, status: 404, problems: [`没有这份提案：${id}`] };
  const buffer = readFileSync(file);
  if (buffer.byteLength > MAX_CHANGESET_BYTES) {
    return { ok: false, status: 413, problems: [`提案文件过大（>${MAX_CHANGESET_BYTES} 字节）：${file}`] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(buffer.toString("utf8"));
  } catch (error) {
    return { ok: false, status: 500, problems: [`${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`] };
  }
  const problems = validateChangeSet(raw);
  return { ok: true, status: 200, problems, changeSet: raw as ChangeSet, raw };
}

export interface ProposalConflict {
  target: string;
  /** 同一目标上的其它未应用提案 id（不含自己） */
  with: string[];
  /** 覆盖式目标（整份配置文件）：两份提案互斥 */
  overwrite: boolean;
}

export interface ProposalSummary {
  id: string;
  title: string;
  status: ChangeSetStatus;
  createdAt: string;
  author: { kind: string; id: string };
  itemCount: number;
  kinds: ChangeItemKind[];
  /** 信封不合法时为 true（列表要能标出来，而不是悄悄漏掉） */
  broken: boolean;
  problems: string[];
  /** 这份提案碰的目标文件（去重） */
  targets: string[];
  /** 与哪些未应用提案打了同一个目标（空 = 没撞车） */
  conflicts: ProposalConflict[];
}
/** 列表：坏文件也返回（标 broken），不因为一份坏提案让整个列表打不开 */
export function listProposals(projectDir: string): { entries: ProposalSummary[]; problems: string[] } {
  const dir = changesDir(projectDir);
  if (!existsSync(dir)) return { entries: [], problems: [] };
  const problems: string[] = [];
  const entries: ProposalSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    const read = readProposal(projectDir, id);
    if (!read.ok || !read.changeSet) {
      problems.push(...read.problems);
      entries.push({
        id,
        title: name,
        status: "draft",
        createdAt: new Date(0).toISOString(),
        author: { kind: "unknown", id: "unknown" },
        itemCount: 0,
        kinds: [],
        broken: true,
        problems: read.problems,
        targets: [],
        conflicts: [],
      });
      continue;
    }
    const changeSet = read.changeSet;
    const valid = read.problems.length === 0;
    if (!valid) problems.push(...read.problems.map((problem) => `${id}: ${problem}`));
    entries.push({
      id: String(changeSet.id ?? id),
      title: String(changeSet.title ?? ""),
      status: changeSet.status ?? "draft",
      createdAt: typeof changeSet.createdAt === "string" ? changeSet.createdAt : new Date(0).toISOString(),
      author: changeSet.author ?? { kind: "unknown", id: "unknown" },
      itemCount: Array.isArray(changeSet.items) ? changeSet.items.length : 0,
      kinds: Array.isArray(changeSet.items) ? changeSet.items.map((item) => item.kind) : [],
      broken: !valid,
      problems: read.problems,
      targets: proposalTargets(changeSet),
      conflicts: [],
    });
  }
  // 新的在前：驾驶舱打开就想看最近提了什么
  entries.sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0));
  attachConflicts(entries);
  return { entries, problems };
}

/**
 * 给每份提案标出「同一目标上还有别的未应用提案」。
 *
 * 为什么要在列表里算而不是等应用时报：两份提案各自都带着自己生成时的 beforeHash，
 * 先应用的那份一改文件，另一份的基线立刻作废——`changeApply` 会挡住它（那是对的），
 * 但审批人当时看到的是两份「已批准」，没人告诉他这两份只能活一份。
 * 覆盖式目标（`.modu/<name>.json` 整份配置）额外标 `overwrite`，措辞是「互斥」而不是「小心」。
 */
export function attachConflicts(entries: ProposalSummary[]): void {
  const open = entries.filter((entry) => OPEN_PROPOSAL_STATUSES.includes(entry.status));
  const byTarget = new Map<string, string[]>();
  for (const entry of open) {
    for (const target of entry.targets) byTarget.set(target, [...(byTarget.get(target) ?? []), entry.id]);
  }
  for (const entry of entries) {
    const conflicts: ProposalConflict[] = [];
    for (const target of entry.targets) {
      const others = (byTarget.get(target) ?? []).filter((id) => id !== entry.id);
      if (others.length > 0) conflicts.push({ target, with: others, overwrite: isOverwriteTarget(target) });
    }
    entry.conflicts = conflicts;
  }
}

export interface CreateResult {
  ok: boolean;
  status: number;
  problems: string[];
  changeSet?: ChangeSet;
  path?: string;
}

/**
 * 新建提案。
 *
 * 端点侧的 `status` 一律从 `submitted` 开始——驾驶舱的「提交」就是提交，
 * 不存在「先存草稿到服务端」这一步（草稿留在浏览器里，什么时候想落盘再提交）。
 * 调用方显式传 `draft` 也允许（Agent 写一半先存档）。
 */
export function createProposal(
  projectDir: string,
  candidate: unknown,
  options: { bytes?: number } = {},
): CreateResult {
  if (!existsSync(path.join(projectDir, ".modu"))) {
    return { ok: false, status: 404, problems: [`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`] };
  }
  if (options.bytes !== undefined && options.bytes > MAX_CHANGESET_BYTES) {
    return { ok: false, status: 413, problems: [`请求体过大（${options.bytes} > ${MAX_CHANGESET_BYTES} 字节）`] };
  }
  const problems = validateChangeSet(candidate);
  if (problems.length > 0) return { ok: false, status: 400, problems };
  const changeSet = candidate as ChangeSet;

  const file = proposalPath(projectDir, changeSet.id);
  if (existsSync(file)) {
    return {
      ok: false,
      status: 409,
      problems: [`提案 ${changeSet.id} 已存在（提案只追加不覆盖；改内容请换一个 id 重新提交）`],
    };
  }
  /*
   * 提交期 beforeHash 预检（发现得早，不是最后一道门）：
   * 基线过期在这里就拒，审批人不会批一份注定应用不了的提案。应用侧 `changeApply` 的
   * 预检语义逐字不变——它按 `--target` 解析出的环境目录算摘要，仍是唯一的落盘闸门。
   */
  const stale = beforeHashProblems(projectDir, changeSet);
  if (stale.length > 0) {
    return {
      ok: false,
      status: 409,
      problems: [
        `${stale.length} 项目标的基线已过期（提案是按旧内容生成的）：现在提交，审批通过后应用必然 409`,
        ...stale,
        ...sameTargetOpenProposals(projectDir, changeSet),
      ],
    };
  }
  saveProposal(projectDir, changeSet);
  return { ok: true, status: 201, problems: [], changeSet, path: file };
}

/**
 * 同一目标上的其它未应用提案（信息行，**不**单独构成拒绝理由）。
 *
 * 为什么不当成拒绝：两份提案打同一个文件是**正常协作**（先后改同一个页面的不同字段），
 * 真正的信号是「它们的基线不可能同时成立」。把它当拒绝会把协作堵死；
 * 只在基线确实过期时附带这一行，才既看得见又不误伤。
 */
export function sameTargetOpenProposals(projectDir: string, changeSet: ChangeSet): string[] {
  const mine = new Set(proposalTargets(changeSet));
  if (mine.size === 0) return [];
  const { entries } = listProposals(projectDir);
  const hits = entries.filter(
    (entry) =>
      entry.id !== changeSet.id &&
      OPEN_PROPOSAL_STATUSES.includes(entry.status) &&
      entry.targets.some((target) => mine.has(target)),
  );
  if (hits.length === 0) return [];
  return [
    `同一目标上还有 ${hits.length} 份未应用提案：${hits.map((entry) => `${entry.id}（${entry.status}）`).join("、")}——` +
      "先应用的那份会让另一份的基线作废，两份都批了也只能活一份",
  ];
}

/** 原子写（状态变更也走这里；备份不做——`.modu/proposals/` 本身就是历史） */
export function saveProposal(projectDir: string, changeSet: ChangeSet): string {
  const file = proposalPath(projectDir, changeSet.id);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(changeSet, null, 2)}\n`, "utf8");
  renameSync(temp, file);
  return file;
}

export interface ProposalAuditEntry {
  ts: string;
  action: string;
  actor: string;
  project: string;
  /**
   * 实体类型：提案事件是 `proposal`，版本记录是 `release`。
   * 只放这两个是因为它们都写 `admin.jsonl`；授权变更（`iam`）由 `iamWrite.ts` 自己写。
   */
  entity: "proposal" | "release" | "workitem";
  entityId: string;
  changeSetId: string;
  from?: string | ChangeSetStatus;
  to?: string | ChangeSetStatus;
  summary: string;
  /** 被拒的请求也要有记录（§6.1 硬约束 5），所以带 result 与 code */
  result: "ok" | "rejected";
  code: number;
  /** 被拒原因（截断；绝不带凭据值，也不带 after 全文） */
  reason?: string;
}

/**
 * 追加提案审计。
 *
 * 为什么写 `admin.jsonl` 而不是 `mcp.jsonl`：`admin.jsonl` 已经被配置审计页
 * （`systemAudit.ts` 的三源合并）消费，写进去才会在「配置审计」里看见；
 * 另开一个文件等于再造一个没人读的日志。
 */
export function appendProposalAudit(projectDir: string, entry: ProposalAuditEntry): void {
  const dir = path.join(projectDir, ".modu", "audit");
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "admin.jsonl"), `${JSON.stringify(entry)}\n`, { flag: "a" });
}

/** 按标题生成一个可用的 id（重名自动加序号，不覆盖） */
export function suggestId(projectDir: string, title: string, now = new Date()): string {
  const slug =
    String(title ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/[\u4e00-\u9fa5]/g, "")
      .replace(/-+/g, "-")
      .slice(0, 32) || "change";
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const base = `cs-${date}-${slug}`;
  let candidate = base;
  let seq = 2;
  while (existsSync(path.join(changesDir(projectDir), `${candidate}.json`))) {
    candidate = `${base}-${seq}`;
    seq += 1;
  }
  return candidate;
}

/** 审计 summary（一行，给配置审计页看） */
export function auditSummary(changeSet: ChangeSet): string {
  return changeSetSummary(changeSet);
}
