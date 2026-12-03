/**
 * 管理类操作的共享审计写入口（工单 P-20261203）。
 *
 * 此前附件通道与 IAM 写入各有一份「只 append `.modu/audit/admin.jsonl`」的实现，
 * 审计事实留在文件里、不进骨架库，查询页只能靠扫文件。本模块把两份实现收成一份：
 *
 *   - 每条事件补 `eventId`（randomUUID），同时写进 JSONL 行与 DB `detail.eventId`；
 *     两边同 id 才能对账（sink=both 时合并视图也靠它去重）。
 *   - 落点由 `opts.sink` > `MODU_AUDIT_SINK` > 默认（有 db 句柄 = both，无 = file）决定。
 *   - 先写文件、再写库（明确顺序，排查时文件永远先有痕迹）。
 *   - 库写失败**抛出**（fail-closed）：管理操作不能被「审计没落库」悄悄放过。
 *
 * 建表是懒建的：模块级 boolean 只建一次；不改 `packages/core/src/system/schema.ts`
 * 的迁移数组（骨架库若已按迁移建过表，`if not exists` 是空操作）。
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

type Json = Record<string, unknown>;

export type AdminAuditSink = "file" | "db" | "both";

/** 只依赖最小 query 面：PGlite / pg.Pool / AttachmentDb 都能直接传 */
export interface AdminAuditDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface AdminAuditOptions {
  db?: AdminAuditDb;
  sink?: AdminAuditSink;
}

const AUDIT_TABLE_SQL = `create table if not exists modu_sys_audit (
  id bigserial primary key,
  actor text not null,
  action text not null,
  entity text not null,
  entity_id text,
  detail jsonb,
  created_at timestamptz not null default now()
)`;

const AUDIT_INDEX_SQL =
  "create index if not exists modu_sys_audit_created_idx on modu_sys_audit(created_at desc)";

/**
 * 建表缓存按 db 句柄记（不是模块级 boolean）：一个进程可托管多个应用，
 * 每个应用一个库；全局 boolean 会让第二个应用的 insert 撞「表不存在」。
 * 建失败不置位，下一次仍会重试。
 */
const auditTableReady = new WeakSet<object>();

function resolveSink(options: AdminAuditOptions | undefined): AdminAuditSink {
  if (options?.sink) return options.sink;
  const fromEnv = process.env.MODU_AUDIT_SINK;
  if (fromEnv === "file" || fromEnv === "db" || fromEnv === "both") return fromEnv;
  return options?.db ? "both" : "file";
}

function writeFileLine(projectDir: string, line: Json): void {
  const dir = path.join(projectDir, ".modu", "audit");
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "admin.jsonl"), `${JSON.stringify(line)}\n`, { flag: "a" });
}

/** DB detail：只收实际存在的键，再加对账用的 eventId 与来源标记 */
function detailOf(entry: Json, eventId: string): Json {
  const detail: Json = {};
  for (const key of ["result", "code", "reason", "summary", "storage", "rev"] as const) {
    if (entry[key] !== undefined) detail[key] = entry[key];
  }
  detail.eventId = eventId;
  detail.sink = "admin";
  return detail;
}

function entityIdOf(entry: Json): string | null {
  const raw = entry.entityId ?? entry.attachmentId ?? entry.changeSetId;
  return raw === undefined || raw === null ? null : String(raw);
}

async function ensureAuditTable(db: AdminAuditDb): Promise<void> {
  if (auditTableReady.has(db)) return;
  await db.query(AUDIT_TABLE_SQL);
  await db.query(AUDIT_INDEX_SQL);
  auditTableReady.add(db);
}

/** 只落文件的同步写法：CLI / file 模式依赖「写失败即抛」的同步语义，不能改成浮动 Promise */
export function appendAdminAuditSync(projectDir: string, entry: Json): void {
  writeFileLine(projectDir, { ...entry, eventId: randomUUID() });
}

/**
 * 追加一条管理审计。
 *
 * `entry` 沿用原 JSONL 形态（ts/action/actor/result/code/reason/summary/...），
 * `entity` 由调用方给（历史 IAM 行没有该字段，按 `iam` 兜底）。
 */
export async function appendAdminAudit(
  projectDir: string,
  entry: Json,
  options?: AdminAuditOptions,
): Promise<string> {
  const sink = resolveSink(options);
  const eventId = randomUUID();
  const action = String(entry.action ?? "");

  // ① 文件：保持一行一条的既有格式，只补 eventId
  if (sink === "file" || sink === "both") {
    writeFileLine(projectDir, { ...entry, eventId });
  }

  // ② 库：sink 明确要求时没有句柄只能拒绝，不能静默降级成「只写了文件」
  if (sink === "db" || sink === "both") {
    const db = options?.db;
    if (!db) throw new Error(`审计写库需要 db 句柄（action=${action}，sink=${sink}）`);
    const detail = detailOf(entry, eventId);
    try {
      await ensureAuditTable(db);
      await db.query(
        "insert into modu_sys_audit (actor, action, entity, entity_id, detail) values ($1,$2,$3,$4,$5)",
        [
          entry.actor ?? "system",
          action,
          entry.entity ?? "iam",
          entityIdOf(entry),
          JSON.stringify(detail),
        ],
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`审计写库失败（action=${action}）：${message}`);
    }
  }
  return eventId;
}
