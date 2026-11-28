/**
 * 工作项（交付闭环 P1 的 join key）：`.modu/workitems/<id>.json`。
 *
 * 设计要点（agent-delivery-loop.md §4.1/§5/§8-V2）：
 *   - **只存身份与指针**：标题、kind、目标、来源、创建时间。不存状态、不存判决、不存过程叙述——
 *     状态由关联的 ChangeSet **派生**（`deriveStatus`），所以永远不会和提案打架；
 *   - 关联不复制：工作项不写 `changesets[]`，反向由提案的 `workItemId` 扫出来。两处各写一份必然漂移；
 *   - 它是平台侧、免费可读的文件，不进 `.modu/mcp/`（知识归 MCP，事实归平台）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isChangeItemKind, type ChangeSet, type ChangeSetStatus } from "@modu/core/proposal/changeSet.ts";

import { listProposals, saveProposal, appendProposalAudit } from "./proposalStore.ts";

export const WORK_ITEM_ID_PATTERN = /^wi-\d{8}-\d{2,3}$/;

export interface WorkItemOrigin {
  /**
   * 来源通道。**只记录通道事实，不记录「可信」**——当前三条写通道都是本机
   * （CLI / stdio MCP / 回环 cockpit），没有身份来源，"trusted" 只能是调用方自报的
   * 布尔，拿它做判定等于把安全声明交给写它的人。要判来源就判 channel。
   */
  channel: "mcp" | "cli" | "cockpit";
  /** 关联的需求提案 id（可选） */
  requirement?: string;
}

export interface WorkItem {
  version: 1;
  id: string;
  title: string;
  /** 主 kinds（与应用器的 kind 同源，可多值） */
  kinds: string[];
  targets: string[];
  origin: WorkItemOrigin;
  createdAt: string;
  updatedAt: string;
}

export type WorkItemStatus = "open" | "in_review" | "blocked" | "done";

export interface WorkItemEntry extends WorkItem {
  status: WorkItemStatus;
  /** 关联的提案 id（派生，不落盘） */
  changesets: string[];
}

export function workItemsDir(projectDir: string): string {
  return path.join(projectDir, ".modu", "workitems");
}

function workItemPath(projectDir: string, id: string): string {
  return path.join(workItemsDir(projectDir), `${id}.json`);
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").slice(0, 8);
}

/** 读一个工作项（不存在 / 坏 JSON 都返回人话问题，不抛） */
export function readWorkItem(projectDir: string, id: string): { ok: boolean; workItem?: WorkItem; problems: string[] } {
  if (!WORK_ITEM_ID_PATTERN.test(id)) return { ok: false, problems: [`工作项 id 不合法：${id}（应形如 wi-20261125-01）`] };
  const file = workItemPath(projectDir, id);
  if (!existsSync(file)) return { ok: false, problems: [`找不到工作项：${path.relative(projectDir, file)}`] };
  try {
    const workItem = JSON.parse(readFileSync(file, "utf8")) as WorkItem;
    if (workItem.id !== id) return { ok: false, problems: [`${file} 里的 id（${workItem.id}）与文件名不一致`] };
    return { ok: true, workItem, problems: [] };
  } catch (error) {
    return { ok: false, problems: [`工作项不是合法 JSON：${error instanceof Error ? error.message : String(error)}`] };
  }
}

export interface CreateWorkItemInput {
  title: string;
  kinds: string[];
  targets?: string[];
  channel: WorkItemOrigin["channel"];
  requirement?: string;
  now?: () => Date;
}

/**
 * 建一个工作项。id 形如 `wi-20261125-01`（按天递增；重名即报错，不静默覆盖）。
 */
export function createWorkItem(
  projectDir: string,
  input: CreateWorkItemInput,
): { ok: boolean; workItem?: WorkItem; problems: string[] } {
  const title = input.title?.trim();
  if (!title) return { ok: false, problems: ["缺 title"] };
  if (title.length > 200) return { ok: false, problems: ["title 过长（>200 字符）"] };
  const kinds = [...new Set(input.kinds ?? [])];
  if (kinds.length === 0) return { ok: false, problems: ["至少给一个 kind（页面/菜单/逻辑…）"] };
  const badKind = kinds.find((kind) => !isChangeItemKind(kind));
  if (badKind) return { ok: false, problems: [`kind 不在白名单：${badKind}`] };

  const dir = workItemsDir(projectDir);
  mkdirSync(dir, { recursive: true });
  const now = (input.now ?? (() => new Date()))();
  const day = stamp(now);
  const existing = readdirSync(dir).filter((file) => file.startsWith(`wi-${day}-`)).length;
  const id = `wi-${day}-${String(existing + 1).padStart(2, "0")}`;
  if (existsSync(workItemPath(projectDir, id))) {
    return { ok: false, problems: [`id 冲突：${id}（并发创建？重试一次）`] };
  }

  const workItem: WorkItem = {
    version: 1,
    id,
    title,
    kinds,
    targets: input.targets ?? [],
    origin: {
      channel: input.channel,
      ...(input.requirement ? { requirement: input.requirement } : {}),
    },
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  const file = workItemPath(projectDir, id);
  const temp = `${file}.tmp-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(workItem, null, 2)}\n`, "utf8");
  renameSync(temp, file);

  appendProposalAudit(projectDir, {
    ts: workItem.createdAt,
    action: "workitem.create",
    actor: input.channel,
    project: projectDir,
    entity: "workitem",
    entityId: id,
    changeSetId: id,
    summary: `建工作项「${title}」（kinds=${kinds.join(",")}）`,
    result: "ok",
    code: 200,
  });
  return { ok: true, workItem, problems: [] };
}

/**
 * 派生状态（agent-delivery-loop.md §5 的规则，纯函数）：
 *
 *   blocked   ← 任一判决 failed，或任一提案还在 submitted/draft（等人）
 *   done      ← 全部 applied / rolled_back
 *   in_review ← 其余（都已判决、还没应用完）
 *   open      ← 还没有任何提案
 *
 * 为什么不落盘：状态一旦落盘就会和提案的真实状态漂移；派生永远一致，缓存也不需要。
 */
export function deriveStatus(workItem: WorkItem, changeSets: ChangeSet[]): WorkItemStatus {
  const related = changeSets.filter((changeSet) => changeSet.workItemId === workItem.id);
  if (related.length === 0) return "open";
  const waiting: ChangeSetStatus[] = ["draft", "submitted"];
  if (related.some((changeSet) => changeSet.verification?.status === "failed")) return "blocked";
  // apply 失败（status=failed）同样是「需要人处理」：此前会落到 in_review，注意力视图因此说谎
  if (related.some((changeSet) => changeSet.status === "failed")) return "blocked";
  if (related.some((changeSet) => waiting.includes(changeSet.status))) return "blocked";
  if (related.every((changeSet) => changeSet.status === "applied" || changeSet.status === "rolled_back")) return "done";
  return "in_review";
}

/** 列出全部工作项（状态与关联提案都是现算的） */
export function listWorkItems(projectDir: string): { entries: WorkItemEntry[]; problems: string[] } {
  const dir = workItemsDir(projectDir);
  if (!existsSync(dir)) return { entries: [], problems: [] };
  const { entries: proposals, problems: proposalProblems } = listProposals(projectDir);
  const problems = [...proposalProblems];
  const changeSets: ChangeSet[] = [];
  for (const entry of proposals) {
    const file = path.join(projectDir, ".modu", "proposals", "changes", `${entry.id}.json`);
    try {
      changeSets.push(JSON.parse(readFileSync(file, "utf8")) as ChangeSet);
    } catch (error) {
      // 坏信封不能让整个列表崩掉：跳过并如实报告（修好或删掉它再看工作项）
      problems.push(`${entry.id}: 提案读不出来（${error instanceof Error ? error.message : String(error)}）——已跳过`);
    }
  }
  const entries: WorkItemEntry[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    const id = file.replace(/\.json$/, "");
    const read = readWorkItem(projectDir, id);
    if (!read.ok || !read.workItem) {
      problems.push(...read.problems);
      continue;
    }
    const related = changeSets.filter((changeSet) => changeSet.workItemId === id);
    entries.push({ ...read.workItem, status: deriveStatus(read.workItem, changeSets), changesets: related.map((changeSet) => changeSet.id) });
  }
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { entries, problems };
}

/**
 * 把提案挂到工作项上（写回提案的 `workItemId`）。
 *
 * 只允许「从无到有」或「同值重写」：提案已挂到另一个工作项时拒绝——静默改挂会让两个工作项
 * 各自以为自己有一条证据链。工作项一侧不写任何东西（关联是派生的）。
 */
export function stampWorkItem(
  projectDir: string,
  changeSet: ChangeSet,
  workItemId: string,
): { ok: boolean; changeSet?: ChangeSet; problems: string[] } {
  const read = readWorkItem(projectDir, workItemId);
  if (!read.ok || !read.workItem) return { ok: false, problems: read.problems };
  if (changeSet.workItemId && changeSet.workItemId !== workItemId) {
    return {
      ok: false,
      problems: [`提案已挂在 ${changeSet.workItemId}，不能再挂到 ${workItemId}（改挂会让两条证据链都失真；先人工确认）`],
    };
  }
  if (changeSet.workItemId === workItemId) return { ok: true, changeSet, problems: [] };
  const next: ChangeSet = { ...changeSet, workItemId };
  saveProposal(projectDir, next);
  return { ok: true, changeSet: next, problems: [] };
}
