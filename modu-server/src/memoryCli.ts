/**
 * `modu memory`：Harness 记忆载体（B4 / harness.md §2–§3）。
 *
 * 记忆 = `rt` 段的追加式日志（`modu_rt.modu_memory`）：只追加、可导出、可审计；
 * **不是影子配置**（影响行为的配置必须回到 IR，本 CLI 没有「改配置」的动词）。
 *
 *   list   --project <目录> [--scope <s>] [--key <k>] [--limit <n>] [--json]
 *   append --project <目录> --scope project|user|task --key <k> --value <json|-> [--source <s>] [--actor <a>]
 *   export --project <目录> [--scope <s>] [--out <file>] [--json]   → JSONL（每行一条）
 *
 * 单一写者：直接写 rt 表（与 `modu admin` / `modu menu` 同纪律：先校验 → 写 → 审计）；
 * 后端随 MODU_STORAGE_LAYOUT / MODU_PG_DSN 走（dual：骨架库；single/DSN：同库三段）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { migrateRtSchema } from "./rtSchema.ts";
import { openRawDb, type ServerDbOptions } from "./store.ts";
import { flag, projectDir, readInput } from "./projectConfigCli.ts";
import { appendAdminAuditSync } from "./iamWrite.ts";

const SCOPES = ["project", "user", "task"] as const;
type MemoryScope = (typeof SCOPES)[number];
const KEY_RE = /^[a-z][a-z0-9_.-]{0,120}$/;

/** 应用标签（v13 一库多应用）：取 `.modu/project.json` 的 id，缺失回落目录名。
 *  只用于记忆分账，不进权限判定——租户级隔离仍是分库。 */
function projectLabel(dir: string): string {
  try {
    const config = JSON.parse(readFileSync(path.join(dir, ".modu", "project.json"), "utf8")) as { id?: string };
    if (typeof config.id === "string" && config.id.trim()) return config.id.trim();
  } catch {
    // 没有 project.json / 坏 JSON：回落目录名，不阻断记忆读写
  }
  return path.basename(dir);
}

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ ${String(payload.summary ?? "")}`);
  else {
    console.error(`✗ ${String(payload.error ?? "失败")}`);
  }
  return code;
}

/** 记忆库句柄：dual 布局开骨架库（rt 段先寄骨架库），single/DSN 同库。 */
async function openMemoryDb(dir: string): Promise<{ db: Awaited<ReturnType<typeof openRawDb>>; close: () => Promise<void> }> {
  const dsn = process.env.MODU_PG_DSN;
  const options: ServerDbOptions = dsn
    ? { dsn }
    : { dataDir: path.join(dir, ".modu", ".data", process.env.MODU_STORAGE_LAYOUT === "single" ? "" : "system"), ignoreEnvDsn: true };
  const db = await openRawDb(options);
  await migrateRtSchema(db);
  return { db, close: () => db.close() };
}

interface MemoryRow {
  id: string;
  created_at: string;
  project_id: string;
  scope: string;
  key: string;
  value: unknown;
  source: string | null;
  actor: string | null;
}

function audit(dir: string, argv: string[], action: string, summary: string, entityId?: string): void {
  appendAdminAuditSync(dir, {
    ts: new Date().toISOString(),
    action,
    actor: flag(argv, "actor") || process.env.MODU_ACTOR || "cli",
    project: path.basename(dir),
    summary,
    entity: "memory",
    ...(entityId ? { entityId } : {}),
    result: "ok",
  });
}

async function runList(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dir = projectDir(argv);
  const scope = flag(argv, "scope");
  const key = flag(argv, "key");
  const query = flag(argv, "query");
  const queryGiven = argv.includes("--query");
  const limitRaw = flag(argv, "limit");
  const limit = limitRaw ? Number(limitRaw) : 50;
  if (scope && !SCOPES.includes(scope as MemoryScope)) return emit(json, { ok: false, error: `--scope 非法：${scope}（允许 ${SCOPES.join(" / ")}）` }, 2);
  if (queryGiven && query.trim() === "") return emit(json, { ok: false, error: "--query 不能为空" }, 2);
  if (!Number.isInteger(limit) || limit <= 0 || limit > 500) return emit(json, { ok: false, error: "--limit 必须是 1..500 的整数" }, 2);
  const label = projectLabel(dir);
  const { db, close } = await openMemoryDb(dir);
  try {
    // 先按应用标签过滤：同一个库里的其它应用记忆对本次查询不可见（v13）
    const conditions: string[] = ["project_id = $1"];
    const params: unknown[] = [label];
    if (scope) {
      params.push(scope);
      conditions.push(`scope = $${params.length}`);
    }
    if (key) {
      params.push(key);
      conditions.push(`key = $${params.length}`);
    }
    if (query) {
      // B4.1：子串检索；转义 LIKE 元字符，表达式与 GIN 索引逐字一致（memory-search.md §3.2）
      params.push(`%${query.replace(/[\\%_]/g, "\\$&")}%`);
      conditions.push(`(key || ' ' || value::text) ilike $${params.length}`);
    }
    params.push(limit);
    const where = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
    const result = await db.query<MemoryRow>(
      `select id, created_at, project_id, scope, key, value, source, actor from modu_rt.modu_memory ${where} order by created_at desc limit $${params.length}`,
      params,
    );
    const entries = result.rows.map((row) => ({ ...row, created_at: new Date(row.created_at).toISOString() }));
    return emit(json, { ok: true, count: entries.length, entries, summary: `${entries.length} 条记忆` }, 0);
  } finally {
    await close();
  }
}

async function runAppend(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dir = projectDir(argv);
  const scope = flag(argv, "scope");
  const key = flag(argv, "key");
  const valueArg = flag(argv, "value");
  if (!scope || !SCOPES.includes(scope as MemoryScope)) return emit(json, { ok: false, error: `--scope 必填且 ∈ ${SCOPES.join(" / ")}` }, 2);
  if (!key || !KEY_RE.test(key)) return emit(json, { ok: false, error: `--key 必填且合法（[a-z][a-z0-9_.-]{0,120}）：${String(key)}` }, 2);
  if (!valueArg) return emit(json, { ok: false, error: "--value 必填（JSON 文本或 `-` 读 stdin）" }, 2);
  let value: unknown;
  try {
    if (valueArg === "-") {
      value = readInput("-"); // stdin
    } else {
      try {
        value = JSON.parse(valueArg); // 内联 JSON
      } catch {
        value = readInput(valueArg); // JSON 文件路径
      }
    }
  } catch (error) {
    return emit(json, { ok: false, error: `--value 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }, 1);
  }
  const id = randomUUID();
  const label = projectLabel(dir);
  const { db, close } = await openMemoryDb(dir);
  try {
    await db.query(
      `insert into modu_rt.modu_memory (id, project_id, scope, key, value, source, actor) values ($1,$2,$3,$4,$5::jsonb,$6,$7)`,
      [id, label, scope, key, JSON.stringify(value ?? null), flag(argv, "source") || null, flag(argv, "actor") || process.env.MODU_ACTOR || "cli"],
    );
  } catch (error) {
    return emit(json, { ok: false, error: `记忆写入失败：${error instanceof Error ? error.message : String(error)}` }, 1);
  } finally {
    await close();
  }
  audit(dir, argv, "memory.append", `追加记忆 ${scope}/${key}（${id}）`, id);
  return emit(json, { ok: true, id, scope, key, summary: `记忆已追加：${scope}/${key}` }, 0);
}

async function runExport(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dir = projectDir(argv);
  const scope = flag(argv, "scope");
  const out = flag(argv, "out");
  if (scope && !SCOPES.includes(scope as MemoryScope)) return emit(json, { ok: false, error: `--scope 非法：${scope}（允许 ${SCOPES.join(" / ")}）` }, 2);
  const label = projectLabel(dir);
  const { db, close } = await openMemoryDb(dir);
  let entries: MemoryRow[] = [];
  try {
    // 导出同样按应用标签过滤：导出的是「这个应用的记忆」，不是整库
    const params: unknown[] = [label];
    const where = scope ? "where project_id = $1 and scope = $2" : "where project_id = $1";
    if (scope) params.push(scope);
    const result = await db.query<MemoryRow>(
      `select id, created_at, project_id, scope, key, value, source, actor from modu_rt.modu_memory ${where} order by created_at asc`,
      params,
    );
    entries = result.rows.map((row) => ({ ...row, created_at: new Date(row.created_at).toISOString() }));
  } finally {
    await close();
  }
  const jsonl = entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length > 0 ? "\n" : "");
  if (out) {
    writeFileSync(out, jsonl, "utf8");
    audit(dir, argv, "memory.export", `导出记忆 ${entries.length} 条 → ${out}`);
    return emit(json, { ok: true, count: entries.length, out, summary: `已导出 ${entries.length} 条记忆 → ${out}` }, 0);
  }
  if (json) return emit(json, { ok: true, count: entries.length, entries }, 0);
  process.stdout.write(jsonl);
  return 0;
}

/** `modu memory <子命令>` 入口；返回值即退出码。 */
export async function runMemory(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub === "list") return runList(argv.slice(1));
  if (sub === "append") return runAppend(argv.slice(1));
  if (sub === "export") return runExport(argv.slice(1));
  console.error(
    "用法：modu memory <list [--query <text>] | append --scope project|user|task --key <k> --value <json|-> | export --out <file>> --project <目录> [--json]",
  );
  return 2;
}
