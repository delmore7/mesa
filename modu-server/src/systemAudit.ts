/**
 * 配置审计的合并视图（N 卡 A4）。
 *
 * 三处记录，一个页面。每处都有它存在的理由，分开看都合理：
 *
 * | 来源 | 落点 | 记什么 |
 * |---|---|---|
 * | `skeleton` | `modu_sys_audit` | 菜单/字典的每次写入（含内置拦截之外的成功写） |
 * | `command` | `modu_audit_log` | 业务命令的每次执行（ok/rejected/failed/dryrun） |
 * | `config` | `.modu/audit/admin.jsonl` | 授权变更（`iam set` / 引导 / 迁移） |
 *
 * 但「这段时间谁动了什么」只有一个答案，所以合并。三条纪律：
 *   1. **不分页再合并**：先按时间合并再切页，否则「第一页只有骨架写」看起来像命令没跑过；
 *   2. **id 前缀化**：三源的 id 各自唯一，跨源会撞（`skeleton:12` vs `command:<uuid>`）；
 *   3. **只读**：没有任何删除/改写端点。审计能改就等于没有审计。
 *
 * 导出走客户端生成（CSV）：不新增导出端点，导出格式与 `GET /api/logic/audit/export`
 * 同一套字段名，免得两个导出各叫各的。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { CommandAuditEntry } from "@modu/core/logic/types.ts";
import type { SystemAuditSource, SystemAuditView } from "@modu/core/system/types.ts";

export interface SkeletonAuditRow {
  id: number | string;
  actor: string;
  action: string;
  entity: string;
  entity_id?: string | null;
  detail?: unknown;
  created_at?: string | Date | null;
}

export interface ConfigAuditRow {
  ts: string;
  action: string;
  actor: string;
  project?: string;
  summary?: string;
  bytes?: number;
  /**
   * 实体类型。缺省 `iam`（历史行都是授权变更）。
   *
   * N 卡 R2-B 之后 `admin.jsonl` 里还有**提案**事件（提交/批准/退回/应用/回滚），
   * 它们必须能与授权变更分开看——混成同一个 `entity: "iam"` 会让
   * 「谁改了权限」和「谁批了提案」在同一列里无法区分。
   */
  entity?: string;
  /** 实体 id：提案事件里是 changeSetId，配置审计页的搜索框靠它做到「按提案聚合」 */
  entityId?: string;
  changeSetId?: string;
  /** 对账 id（P-20261203）：JSONL 与骨架库同名事件同 id，sink=both 时靠它去重 */
  eventId?: string;
  from?: string;
  to?: string;
  result?: string;
  reason?: string;
}

export interface AuditFilter {
  source?: SystemAuditSource;
  actor?: string;
  /** 动作或实体名的包含匹配（大小写不敏感） */
  keyword?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface AuditPage {
  entries: SystemAuditView[];
  /** 过滤后的总条数（分页前） */
  total: number;
  limit: number;
  offset: number;
  /** 各源在过滤前的原始条数（「最近没有任何记录」与「读失败」要分得开） */
  counts: Record<SystemAuditSource, number>;
}

function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return new Date(0).toISOString();
}

function detailOf(raw: unknown): Record<string, unknown> | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : { value: raw };
    } catch {
      return { value: raw };
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : { value: raw };
}

export function skeletonToView(row: SkeletonAuditRow): SystemAuditView {
  return {
    id: `skeleton:${String(row.id)}`,
    source: "skeleton",
    actor: String(row.actor ?? "system"),
    action: String(row.action ?? ""),
    entity: String(row.entity ?? ""),
    entityId: row.entity_id == null ? undefined : String(row.entity_id),
    detail: detailOf(row.detail),
    createdAt: isoOf(row.created_at),
  };
}

export function commandToView(entry: CommandAuditEntry): SystemAuditView {
  const actor = String(entry.actor ?? "unknown");
  return {
    id: `command:${String(entry.traceId ?? entry.runId)}`,
    source: "command",
    actor,
    action: String(entry.command ?? ""),
    entity: "command",
    entityId: entry.traceId ?? entry.runId,
    detail: {
      source: entry.source,
      status: entry.status,
      inputSummary: entry.inputSummary,
      ...(entry.error ? { error: entry.error } : {}),
    },
    status: entry.status,
    createdAt: isoOf(entry.at),
  };
}

export function configToView(row: ConfigAuditRow): SystemAuditView {
  return {
    id: `config:${row.ts}`,
    source: "config",
    actor: String(row.actor ?? "unknown"),
    action: String(row.action ?? ""),
    entity: row.entity ?? "iam",
    // 提案事件把 changeSetId 放在 entityId：配置审计页的 keyword 只搜 action/entity/entityId，
    // 放 detail 里就搜不到，而「按 changeSetId 聚合」是 R2-B 的退出标准之一。
    entityId: row.entityId ?? row.changeSetId,
    detail: {
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.bytes === undefined ? {} : { bytes: row.bytes }),
      ...(row.changeSetId ? { changeSetId: row.changeSetId } : {}),
      ...(row.from ? { from: row.from } : {}),
      ...(row.to ? { to: row.to } : {}),
      ...(row.eventId ? { eventId: row.eventId } : {}),
      ...(row.result ? { result: row.result } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    },
    status: row.result,
    createdAt: isoOf(row.ts),
  };
}

/** 读 `.modu/audit/admin.jsonl`（不存在 = 空；坏行跳过而不是整页失败） */
export function readConfigAudit(projectDir: string): { rows: ConfigAuditRow[]; problems: string[] } {
  const file = path.join(projectDir, ".modu", "audit", "admin.jsonl");
  if (!existsSync(file)) return { rows: [], problems: [] };
  const rows: ConfigAuditRow[] = [];
  const problems: string[] = [];
  let bad = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ConfigAuditRow;
      if (parsed && typeof parsed.ts === "string") rows.push(parsed);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  if (bad > 0) problems.push(`${file} 有 ${bad} 行无法解析（已跳过；不要为了"干净"删审计文件）`);
  return { rows, problems };
}

function matches(view: SystemAuditView, filter: AuditFilter): boolean {
  if (filter.source && view.source !== filter.source) return false;
  if (filter.actor && view.actor !== filter.actor) return false;
  if (filter.keyword) {
    const needle = filter.keyword.toLowerCase();
    const haystack = `${view.action} ${view.entity} ${view.entityId ?? ""}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  if (filter.since && view.createdAt < filter.since) return false;
  if (filter.until && view.createdAt > filter.until) return false;
  return true;
}

/**
 * 合并三源 → 过滤 → 排序 → 分页。
 *
 * 排序在**合并之后**做，分页在排序之后做：先各自排序再交叉取前 N 会漏条目
 * （例如骨架里今天有 3 条、命令审计有 500 条，先各取 50 就会把今天那 3 条截掉）。
 */
export function mergeAudit(
  sources: { skeleton?: SkeletonAuditRow[]; command?: CommandAuditEntry[]; config?: ConfigAuditRow[] },
  filter: AuditFilter = {},
): AuditPage {
  const rawViews: SystemAuditView[] = [
    ...(sources.skeleton ?? []).map(skeletonToView),
    ...(sources.command ?? []).map(commandToView),
    ...(sources.config ?? []).map(configToView),
  ];
  const counts: Record<SystemAuditSource, number> = {
    skeleton: sources.skeleton?.length ?? 0,
    command: sources.command?.length ?? 0,
    config: sources.config?.length ?? 0,
  };
  /*
   * sink=both 时同一条事件同时来自 config(文件) 与 skeleton(DB)，两边 eventId 相同。
   * 去重必须发生在**过滤之后**：先按 eventId 去重再按 source 过滤，会把
   * 「source=config」的查询连人带行一起滤掉（保留下来的那条是 skeleton）。
   * counts 仍是各源的原始条数（页面用它判断「这一源有没有记录」）；
   * entries/total 才是去重后的事件数。
   */
  const dedupe = (views: SystemAuditView[]): SystemAuditView[] => {
    const seen = new Set<string>();
    const out: SystemAuditView[] = [];
    for (const view of views) {
      const eventId = typeof view.detail?.eventId === "string" ? view.detail.eventId : undefined;
      if (eventId) {
        if (seen.has(eventId)) continue;
        seen.add(eventId);
      }
      out.push(view);
    }
    return out;
  };
  const filtered = dedupe(rawViews.filter((view) => matches(view, filter))).sort((left, right) =>
    left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0,
  );
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 500);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  return { entries: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset, counts };
}

/** 导出用的扁平字段（CSV 表头与之一一对应；客户端生成，不新增端点） */
export function auditCsvRows(entries: SystemAuditView[]): Array<Record<string, string>> {
  return entries.map((entry) => ({
    time: entry.createdAt,
    source: entry.source,
    actor: entry.actor,
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId ?? "",
    status: entry.status ?? "",
    detail: entry.detail ? JSON.stringify(entry.detail) : "",
  }));
}

export interface AuditContext {
  projectDir: string;
  actor?: string;
  /** 是否通过授权（由 main.ts 用 casbin / 超管判定后传入；本模块不做身份判断） */
  allowed: boolean;
  /** 骨架写审计（`modu_sys_audit`，按时间倒序取最近 N 条） */
  loadSkeleton: (limit: number) => Promise<SkeletonAuditRow[]>;
  /** 命令审计（`modu_audit_log`，服务端 store 的查询） */
  loadCommand: (limit: number) => Promise<CommandAuditEntry[]>;
}

export interface AuditHandlerReply {
  status: number;
  body: unknown;
}

/** 单次请求最多扫多少条（合并视图要三源都取够，否则「第一页只有一类」） */
const SCAN_LIMIT = 500;

/**
 * `GET /api/system/audit`：三源合并的只读视图。
 *
 * 参数与 `GET /api/logic/audit` 保持同一套语义（source/actor/since/until/limit/offset），
 * 多一个 `keyword`（动作或实体名的包含匹配）——管理页的搜索框用得上，而命令审计那边
 * 已有 `command` 精确匹配，不必改它的契约。
 */
export async function handleAuditGet(
  ctx: AuditContext,
  query: Record<string, string | undefined>,
): Promise<AuditHandlerReply> {
  if (!ctx.actor) {
    return { status: 401, body: { ok: false, error: "UNAUTHENTICATED", message: "需要登录身份" } };
  }
  if (!ctx.allowed) {
    return { status: 403, body: { ok: false, error: "FORBIDDEN", message: "当前身份没有 modu.system.audit.read" } };
  }
  const num = (raw: string | undefined): number | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const source = query.source;
  const filter: AuditFilter = {
    source: (["skeleton", "command", "config"] as const).includes(source as never)
      ? (source as SystemAuditSource)
      : undefined,
    actor: query.actor || undefined,
    keyword: query.keyword || undefined,
    since: query.since || undefined,
    until: query.until || undefined,
    limit: num(query.limit),
    offset: num(query.offset),
  };

  const [skeleton, command] = await Promise.all([
    ctx.loadSkeleton(SCAN_LIMIT).catch(() => [] as SkeletonAuditRow[]),
    ctx.loadCommand(SCAN_LIMIT).catch(() => [] as CommandAuditEntry[]),
  ]);
  const config = readConfigAudit(ctx.projectDir);
  const page = mergeAudit({ skeleton, command, config: config.rows }, filter);
  return {
    status: 200,
    body: {
      ok: true,
      ...page,
      // 读失败与「没有记录」必须区分：这里把问题随数据一起返回
      problems: config.problems,
    },
  };
}
