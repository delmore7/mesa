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
import { embedConfig, embedTexts, ensureMemoryVectors } from "./memorySemantic.ts";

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

function entryOf(row: MemoryRow): MemoryRow {
  return { ...row, created_at: new Date(row.created_at).toISOString() };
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
  const semantic = argv.includes("--semantic");
  const minScoreRaw = flag(argv, "min-score");
  if (scope && !SCOPES.includes(scope as MemoryScope)) return emit(json, { ok: false, error: `--scope 非法：${scope}（允许 ${SCOPES.join(" / ")}）` }, 2);
  if (queryGiven && query.trim() === "") return emit(json, { ok: false, error: "--query 不能为空" }, 2);
  if (!Number.isInteger(limit) || limit <= 0 || limit > 500) return emit(json, { ok: false, error: "--limit 必须是 1..500 的整数" }, 2);
  if (minScoreRaw) {
    const parsed = Number(minScoreRaw);
    if (!Number.isFinite(parsed) || parsed < -1 || parsed > 1) return emit(json, { ok: false, error: "--min-score 必须是 -1..1 的数字" }, 2);
  }
  const label = projectLabel(dir);
  const { db, close } = await openMemoryDb(dir);
  try {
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
    const select = "select id, created_at, project_id, scope, key, value, source, actor from modu_rt.modu_memory";
    const baseWhere = conditions.join(" and ");

    const lexicalList = async (withQuery: boolean, whereBase: string[], paramsBase: unknown[]) => {
      const where = [...whereBase];
      const values = [...paramsBase];
      if (withQuery && query) {
        // B4.1：子串检索；转义 LIKE 元字符，表达式与 GIN 索引逐字一致（memory-search.md §3.2）
        values.push(`%${query.replace(/[\\%_]/g, "\\$&")}%`);
        where.push(`(key || ' ' || value::text) ilike $${values.length}`);
      }
      values.push(limit);
      const result = await db.query<MemoryRow>(
        `${select} where ${where.join(" and ")} order by created_at desc limit $${values.length}`,
        values,
      );
      return result.rows.map(entryOf);
    };

    if (!semantic) {
      const entries = await lexicalList(true, conditions, params);
      return emit(json, { ok: true, count: entries.length, entries, summary: `${entries.length} 条记忆` }, 0);
    }
    if (!query) {
      const entries = await lexicalList(false, conditions, params);
      return emit(json, { ok: true, count: entries.length, entries, mode: "lexical", degraded: true, reason: "--semantic 需要非空 --query", summary: `${entries.length} 条记忆` }, 0);
    }

    // B4.2：精确子串命中钉死在前，向量只补 tail；provider/后端不可用一律降级词法。
    const pinned = await lexicalList(true, conditions, params);
    const cfg = { ...embedConfig(), ...(minScoreRaw ? { minScore: Number(minScoreRaw) } : {}) };
    const degraded = (reason: string) =>
      emit(json, {
        ok: true, count: pinned.length, entries: pinned.map((entry) => ({ ...entry, via: "exact" })),
        mode: "lexical", degraded: true, reason, summary: `${pinned.length} 条记忆（语义降级）`,
      }, 0);
    if (pinned.length >= limit) {
      return emit(json, {
        ok: true, count: pinned.length, entries: pinned.map((entry) => ({ ...entry, via: "exact" })),
        mode: "hybrid", degraded: false, model: cfg.model, summary: `${pinned.length} 条记忆`,
      }, 0);
    }

    const candidates = await db.query<MemoryRow>(`${select} where ${baseWhere}`, params);
    if (candidates.rows.length === 0) {
      return emit(json, { ok: true, count: 0, entries: [], mode: "hybrid", degraded: false, model: cfg.model, summary: "0 条记忆" }, 0);
    }

    let indexed;
    try {
      indexed = await ensureMemoryVectors(db, candidates.rows, cfg);
    } catch (error) {
      return degraded(error instanceof Error ? error.message : String(error));
    }
    if (!indexed.ok) return degraded(indexed.reason ?? "EMBEDDING_FAILED");

    let queryVector: number[];
    try {
      const embedded = await embedTexts([query], cfg);
      if (embedded.dim !== indexed.dim) throw new Error(`EMBED_DIM_MISMATCH: query=${embedded.dim} index=${indexed.dim}`);
      queryVector = embedded.vectors[0];
    } catch (error) {
      return degraded(error instanceof Error ? error.message : String(error));
    }

    const semWhere: string[] = ["m.project_id = $1", "v.model = $2", "v.dim = $3"];
    const semParams: unknown[] = [label, cfg.model, indexed.dim];
    if (scope) {
      semParams.push(scope);
      semWhere.push(`m.scope = $${semParams.length}`);
    }
    if (key) {
      semParams.push(key);
      semWhere.push(`m.key = $${semParams.length}`);
    }
    semParams.push(JSON.stringify(queryVector));
    const vecParam = semParams.length;
    semParams.push(cfg.minScore);
    semWhere.push(`1 - (v.embedding <=> $${vecParam}::vector) >= $${semParams.length}`);
    if (pinned.length > 0) {
      semParams.push(pinned.map((entry) => entry.id));
      semWhere.push(`not (m.id = any($${semParams.length}::text[]))`);
    }
    semParams.push(limit - pinned.length);
    const semanticRows = await db.query<MemoryRow & { score: number }>(
      `select m.id, m.created_at, m.project_id, m.scope, m.key, m.value, m.source, m.actor,
              1 - (v.embedding <=> $${vecParam}::vector) as score
       from modu_rt.modu_memory m
       join modu_rt.modu_memory_vec v on v.memory_id = m.id
       where ${semWhere.join(" and ")}
       order by v.embedding <=> $${vecParam}::vector
       limit $${semParams.length}`,
      semParams,
    );
    const entries = [
      ...pinned.map((entry) => ({ ...entry, via: "exact" })),
      ...semanticRows.rows.map((row) => ({ ...entryOf(row), score: Number(row.score), via: "semantic" })),
    ];
    return emit(json, {
      ok: true, count: entries.length, entries, mode: "hybrid", degraded: false,
      model: cfg.model, minScore: cfg.minScore, summary: `${entries.length} 条记忆（混合检索）`,
    }, 0);
  } finally {
    await close();
  }
}

async function runReindex(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dir = projectDir(argv);
  const label = projectLabel(dir);
  const cfg = embedConfig();
  const { db, close } = await openMemoryDb(dir);
  try {
    const rows = await db.query<{ id: string; key: string; value: unknown }>(
      "select id, key, value from modu_rt.modu_memory where project_id = $1 order by created_at asc",
      [label],
    );
    const result = await ensureMemoryVectors(db, rows.rows, cfg);
    if (!result.ok) return emit(json, { ok: false, error: result.reason ?? "EMBEDDING_FAILED" }, 1);
    return emit(json, {
      ok: true, count: rows.rows.length, indexed: result.indexed, model: result.model, dim: result.dim,
      summary: `已确保 ${rows.rows.length} 条记忆的向量（新增/更新 ${result.indexed} 条，模型 ${result.model}）`,
    }, 0);
  } catch (error) {
    return emit(json, { ok: false, error: `语义索引失败：${error instanceof Error ? error.message : String(error)}` }, 1);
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
  if (sub === "search") return runList(["--semantic", ...argv.slice(1)]);
  if (sub === "reindex") return runReindex(argv.slice(1));
  if (sub === "append") return runAppend(argv.slice(1));
  if (sub === "export") return runExport(argv.slice(1));
  console.error(
    "用法：modu memory <list [--query <text>] [--semantic] | search --query <自然语言> | reindex | append --scope project|user|task --key <k> --value <json|-> | export --out <file>> --project <目录> [--json]",
  );
  return 2;
}
