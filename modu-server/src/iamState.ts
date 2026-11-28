/**
 * IAM 授权在库里的**存储原语**（docs/requirements/iam-dual-source.md §3.2 / §3.4）。
 *
 * 形态：单行 state（`id=1` 恒一行），`rev` 是乐观并发版本，`json` 是
 * `IamAuthFileExtended` 原文（含 resourceAcl / fieldPolicies）。
 *
 * 为什么不是 users/roles/orgs/... 五张范式表：`applyIamSet` 的写语义本来就是
 * 「整份替换」，读侧消费的也是整份数组（casbin 重建、org 树裁剪、scopeOf 归并）——
 * 范式化换来的是运行时用不上的逐实体查询，却要在每次快照时五表拼装。
 * 将来做细粒度管理界面再范式化，`IamFileLoader` 接口不变（本文件是 P0 不是终点）。
 *
 * 本文件只做行级读写，**不含**校验/备份/审计（那是 iamWrite 的唯一写实现），
 * 也不 import iamWrite（避免 iamWrite ↔ iamDb 的循环依赖）。
 */
import type { SqlDatabase } from "./store.ts";

export const IAM_STATE_TABLE = "modu_iam_state";

const CREATE_IAM_STATE = `create table if not exists ${IAM_STATE_TABLE} (
  id int primary key default 1 check (id = 1),
  rev bigint not null,
  json jsonb not null,
  updated_at timestamptz not null default now()
)`;

/** 行快照：`rev` 已归一成 number（pg 的 bigint 会以字符串返回） */
export interface IamStateRow {
  rev: number;
  json: unknown;
}

/** jsonb 读出可能是对象也可能（少见驱动）是字符串：统一成对象视图 */
export function normalizeIamJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** 表是否存在（不存在 ≠ 坏数据：db 模式未引导就是这种形态） */
export async function iamStateTableExists(db: SqlDatabase): Promise<boolean> {
  const result = await db.query<{ name: string | null }>("select to_regclass($1) as name", [`public.${IAM_STATE_TABLE}`]);
  return Boolean(result.rows[0]?.name);
}

/**
 * 建表（幂等）。返回 `created`：**本次之前表不存在**。
 *
 * 这个返回值是 §8.5 的口径依据：自动导入只允许发生在「表完全不存在」（首次启用 db 模式）；
 * 表存在但为空（被清过）一律不自动导入，走显式 `modu admin iam migrate --into db`。
 */
export async function ensureIamStateTable(db: SqlDatabase): Promise<{ created: boolean }> {
  const existed = await iamStateTableExists(db).catch(() => false);
  if (!existed) await db.query(CREATE_IAM_STATE);
  return { created: !existed };
}

/** 读当前行；没有行（未引导）→ null。表不存在时返回 null（调用方按「未引导」处理） */
export async function readIamStateRow(db: SqlDatabase): Promise<IamStateRow | null> {
  let result: { rows: Array<{ rev: unknown; json: unknown }> };
  try {
    result = await db.query<{ rev: unknown; json: unknown }>(`select rev, json from ${IAM_STATE_TABLE} where id = 1`);
  } catch (error) {
    // 42P01 = undefined_table：db 模式尚未引导时的正常形态，不是故障
    if (isMissingTable(error)) return null;
    throw error;
  }
  const row = result.rows[0];
  if (!row) return null;
  return { rev: Number(row.rev), json: normalizeIamJson(row.json) };
}

/** 只读 rev（轮询热路径：不拉 json，省一次大对象解析） */
export async function readIamStateRev(db: SqlDatabase): Promise<number | null> {
  let result: { rows: Array<{ rev: unknown }> };
  try {
    result = await db.query<{ rev: unknown }>(`select rev from ${IAM_STATE_TABLE} where id = 1`);
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
  const rev = result.rows[0]?.rev;
  return rev === undefined || rev === null ? null : Number(rev);
}

export type IamStateWriteOutcome = { ok: true; rev: number } | { ok: false; conflict: true };

/**
 * 写一行（乐观并发）。
 *
 * - `expectedRev === null`：只允许 insert（未引导 → 首次引导）；已有行 = 冲突。
 * - `expectedRev` 是读到的版本：`update ... where rev = $2`，0 行命中 = 并发冲突。
 *
 * 整个动作在一个事务里（PGlite / pg 双驱动的 `transaction`），命中判定靠 RETURNING 行数
 * ——`SqlDatabase` 不暴露 rowCount，用 RETURNING 是同一份语义且两种驱动都成立。
 */
export async function writeIamStateRow(
  db: SqlDatabase,
  value: unknown,
  expectedRev: number | null,
): Promise<IamStateWriteOutcome> {
  const json = JSON.stringify(value);
  return db.transaction(async (tx) => {
    if (expectedRev === null) {
      const inserted = await tx.query<{ rev: unknown }>(
        `insert into ${IAM_STATE_TABLE} (id, rev, json) values (1, 1, $1::jsonb)
         on conflict (id) do nothing returning rev`,
        [json],
      );
      const rev = inserted.rows[0]?.rev;
      if (rev === undefined) return { ok: false, conflict: true };
      return { ok: true, rev: Number(rev) };
    }
    const updated = await tx.query<{ rev: unknown }>(
      `update ${IAM_STATE_TABLE} set json = $1::jsonb, rev = rev + 1, updated_at = now()
       where id = 1 and rev = $2 returning rev`,
      [json, expectedRev],
    );
    const rev = updated.rows[0]?.rev;
    if (rev === undefined) return { ok: false, conflict: true };
    return { ok: true, rev: Number(rev) };
  });
}

/** 显式种子导入（migrate / 首启自动导入共用）：只在没有行时写入 rev=1 */
export async function seedIamStateRow(db: SqlDatabase, value: unknown): Promise<number | null> {
  const outcome = await writeIamStateRow(db, value, null);
  return outcome.ok ? outcome.rev : null;
}

function isMissingTable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "42P01") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /relation .* does not exist|no such table|undefined_table/i.test(message);
}
