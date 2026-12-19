/**
 * 记忆语义检索（B4.2）：pgvector 侧表 + Ollama `/api/embed` 适配。
 *
 * 纪律：
 *  - 向量是派生数据，独立侧表 `modu_rt.modu_memory_vec`，不写主表/导出口径/审计；
 *  - `vector` 列不绑维度，按 `model + dim` 过滤；换模型只需重新索引，不混算；
 *  - pgvector 不可用（旧 PGlite / 未安装扩展的 PG）时 `ensureVectorSchema` 返回 ok:false，
 *    调用方降级为纯词法，不阻断 `memory list`。
 */
import { createHash } from "node:crypto";
import type { SqlDatabase } from "./store.ts";

export const DEFAULT_EMBED_URL = "http://127.0.0.1:11434";
export const DEFAULT_EMBED_MODEL = "qwen3-embedding:0.6b";
export const DEFAULT_EMBED_TIMEOUT_MS = 8000;
export const DEFAULT_MIN_SCORE = 0.35;
export const VEC_TABLE = "modu_rt.modu_memory_vec";

export interface EmbedConfig {
  url: string;
  model: string;
  timeoutMs: number;
  minScore: number;
}

export interface MemoryTextRow {
  id: string;
  key: string;
  value: unknown;
}

function envNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function embedConfig(env: Record<string, string | undefined> = process.env): EmbedConfig {
  return {
    url: (env.MODU_EMBED_URL ?? DEFAULT_EMBED_URL).replace(/\/+$/, ""),
    model: env.MODU_EMBED_MODEL?.trim() || DEFAULT_EMBED_MODEL,
    timeoutMs: envNumber(env.MODU_EMBED_TIMEOUT_MS, DEFAULT_EMBED_TIMEOUT_MS),
    minScore: envNumber(env.MODU_EMBED_MIN_SCORE, DEFAULT_MIN_SCORE),
  };
}

/** 与 pg_trgm 表达式同源的可搜索文本：key + 记忆正文（会话/向量两侧保持一致）。 */
export function memoryText(key: string, value: unknown): string {
  return `${key}\n${JSON.stringify(value ?? null)}`;
}

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function embedTexts(
  input: string[],
  config: EmbedConfig,
): Promise<{ vectors: number[][]; dim: number; model: string }> {
  if (input.length === 0) return { vectors: [], dim: 0, model: config.model };
  const endpoint = config.url.endsWith("/api/embed") ? config.url : `${config.url}/api/embed`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: config.model, input }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`EMBED_HTTP_${response.status}: ${detail.slice(0, 200)}`);
  }
  const body = (await response.json()) as { embeddings?: unknown };
  if (!Array.isArray(body.embeddings) || body.embeddings.length !== input.length) {
    throw new Error("EMBED_BAD_RESPONSE: embeddings 数量不符");
  }
  const vectors = body.embeddings.map((vector) =>
    Array.isArray(vector) && vector.every((n) => typeof n === "number" && Number.isFinite(n))
      ? (vector as number[])
      : [],
  );
  const dim = vectors[0]?.length ?? 0;
  if (dim === 0 || vectors.some((vector) => vector.length !== dim)) {
    throw new Error("EMBED_BAD_RESPONSE: 向量维度不一致");
  }
  return { vectors, dim, model: config.model };
}

const VEC_TABLE_SQL = `create table if not exists modu_rt.modu_memory_vec (
  memory_id text not null references modu_rt.modu_memory(id) on delete cascade,
  model text not null,
  dim int not null,
  content_hash text not null,
  embedding vector not null,
  updated_at timestamptz not null default now(),
  primary key (memory_id, model)
)`;
const VEC_INDEX_SQL = `create index if not exists modu_memory_vec_model_idx on modu_rt.modu_memory_vec (model, dim)`;

/** 幂等确保侧表存在；pgvector 不可用时返回原因（调用方降级词法）。 */
export async function ensureVectorSchema(db: SqlDatabase): Promise<{ ok: boolean; reason?: string }> {
  try {
    const exists = await db.query<{ name: string | null }>("select to_regclass($1) as name", [VEC_TABLE]);
    if (exists.rows[0]?.name) return { ok: true };
    await db.query("create extension if not exists vector");
    await db.query(VEC_TABLE_SQL);
    await db.query(VEC_INDEX_SQL);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `pgvector 不可用：${error instanceof Error ? error.message : String(error)}` };
  }
}

export interface IndexResult {
  ok: boolean;
  model: string;
  dim: number;
  indexed: number;
  reason?: string;
}

/** 为 rows 补齐/刷新当前模型的向量（懒索引与 `memory reindex` 共用）。 */
export async function ensureMemoryVectors(
  db: SqlDatabase,
  rows: MemoryTextRow[],
  config: EmbedConfig,
): Promise<IndexResult> {
  const schema = await ensureVectorSchema(db);
  if (!schema.ok) return { ok: false, model: config.model, dim: 0, indexed: 0, reason: schema.reason };
  if (rows.length === 0) return { ok: true, model: config.model, dim: 0, indexed: 0 };

  const existing = await db.query<{ memory_id: string; content_hash: string; dim: number }>(
    "select memory_id, content_hash, dim from modu_rt.modu_memory_vec where model = $1",
    [config.model],
  );
  const have = new Map(existing.rows.map((row) => [row.memory_id, row]));
  const missing = rows
    .map((row) => ({ row, text: memoryText(row.key, row.value) }))
    .filter(({ row, text }) => {
      const old = have.get(row.id);
      return !old || old.content_hash !== contentHash(text);
    });

  const dim = existing.rows[0]?.dim ?? 0;
  if (missing.length === 0) return { ok: true, model: config.model, dim, indexed: 0 };

  const batchSize = Math.max(1, envNumber(process.env.MODU_EMBED_BATCH, 16));
  let indexed = 0;
  let lastDim = dim;
  for (let offset = 0; offset < missing.length; offset += batchSize) {
    const batch = missing.slice(offset, offset + batchSize);
    const embedded = await embedTexts(batch.map((item) => item.text), config);
    lastDim = embedded.dim;
    for (let i = 0; i < batch.length; i += 1) {
      const { row, text } = batch[i];
      await db.query(
        `insert into modu_rt.modu_memory_vec (memory_id, model, dim, content_hash, embedding, updated_at)
         values ($1, $2, $3, $4, $5::vector, now())
         on conflict (memory_id, model) do update
           set dim = excluded.dim, content_hash = excluded.content_hash, embedding = excluded.embedding, updated_at = now()`,
        [row.id, config.model, embedded.dim, contentHash(text), JSON.stringify(embedded.vectors[i])],
      );
      indexed += 1;
    }
  }
  return { ok: true, model: config.model, dim: lastDim, indexed };
}
