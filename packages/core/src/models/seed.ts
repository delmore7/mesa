/**
 * 项目模型种子数据（project-model-and-programmability.md §2.5 种子段）。
 *
 * 形态：`.modu/seeds/<table>.json` = 对象数组；键必须是该模型声明过的列。
 *
 * 纪律（每一条都对应铁律）：
 *  - 只在 pglite（modu 自有库）上执行——种子是「项目自带演示数据」，不是接入数据源写入（铁律 2）；
 *  - 每行 insert 走 $n 参数绑定，零字符串拼接（与 provider 同一纪律）；
 *  - 列名经模型 spec 白名单：模型里没有的列直接拒收（不静默丢弃，防 typo 漏数据）；
 *  - 幂等：目标表已有数据（count > 0）时整表跳过——种子是「首次铺底」，不是同步。
 *  - **参考表要跟着种子走**：种子内容变了（换了数据日、补了列），已经打开过的客户端
 *    否则永远停在旧数据上——「Safari 显示 UNKNOWN、Edge 正常」就是这么来的。
 *    但「可刷新」是**文件里显式声明的**（`{ "refresh": true, "rows": [...] }`），
 *    不是按表名猜：人工事实表（持仓/名单/流水/台账）永远只首次铺底，绝不覆盖。
 *    表名不是所有权——见 models/seedFile.ts。
 *
 * 纯数据 + 纯函数：Node 可加载（verify:model 用），无 React、无 IO。
 */
import type { SystemDatabase } from "../system/database.ts";
import { legacyRefreshHint, parseSeedFile } from "./seedFile.ts";
import { MODEL_APP_SCHEMA, type ModelColumn, type ModelSpec } from "./types.ts";

/** 单个种子的校验结果 */
export interface SeedValidation {
  ok: boolean;
  errors: string[];
  /** 校验通过的行（列已收敛到模型声明集） */
  rows?: Array<Record<string, unknown>>;
  /** 种子文件是否显式声明为参考表（变则重灌） */
  refresh?: boolean;
}

/**
 * 校验一份种子文件内容（表必须已由模型声明；键必须是声明列）。
 * `models` 是全量模型清单（种子在多模型间不交叉引用，但目标表要能找到）。
 */
export function validateSeed(models: ModelSpec[], table: string, raw: unknown): SeedValidation {
  const model = models.find((item) => item.table === table);
  if (!model) {
    return { ok: false, errors: [`没有 table="${table}" 的模型声明；种子必须对应一个已声明的模型`] };
  }
  let parsed: ReturnType<typeof parseSeedFile>;
  try {
    parsed = parseSeedFile(raw);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
  if (!Array.isArray(parsed.rows)) {
    return { ok: false, errors: ["种子文件必须是对象数组（每行一条记录）或 { refresh, rows: [...] }"] };
  }
  const columnNames = new Set(model.columns.map((column) => column.name));
  const errors: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  parsed.rows.forEach((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      errors.push(`第 ${index + 1} 行不是对象`);
      return;
    }
    for (const key of Object.keys(row as Record<string, unknown>)) {
      if (!columnNames.has(key)) {
        errors.push(`第 ${index + 1} 行的列 "${key}" 不在模型 ${model.id} 的声明里（防 typo：改模型或改种子）`);
      }
    }
    if (errors.length === 0) rows.push(row as Record<string, unknown>);
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], rows, refresh: parsed.refresh };
}

export interface SeedResult {
  table: string;
  /** 跳过原因（表非空 / 模型缺失）或插入行数 */
  inserted?: number;
  skipped?: string;
}

/**
 * 应用一份种子：表为空才插入（幂等）；只有文件显式声明 `refresh: true` 的参考表
 * 才允许「变则整表重灌」。列名全部来自模型 spec（白名单），值走 $n 绑定。
 * 返回操作描述，不抛错（启动期种子失败不阻塞页面）。
 */
const SEED_STATE_TABLE = "__seed_state";

/** 内容指纹：长度 + 简易滚动哈希，够用来判断「种子有没有变」。 */
function fingerprintOf(rows: Array<Record<string, unknown>>): string {
  const text = JSON.stringify(rows);
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return `${rows.length}:${text.length}:${hash >>> 0}`;
}

async function ensureSeedStateTable(db: SystemDatabase): Promise<void> {
  await db.query(
    `create table if not exists "${MODEL_APP_SCHEMA}"."${SEED_STATE_TABLE}" (
       table_name text primary key,
       fingerprint text not null,
       applied_at timestamptz not null default now()
     )`,
  );
}

async function rememberFingerprint(
  db: SystemDatabase,
  table: string,
  fingerprint: string,
): Promise<void> {
  await db.query(
    `insert into "${MODEL_APP_SCHEMA}"."${SEED_STATE_TABLE}" (table_name, fingerprint)
     values ($1, $2)
     on conflict (table_name) do update set fingerprint = excluded.fingerprint, applied_at = now()`,
    [table, fingerprint],
  );
}

export async function applySeed(
  db: SystemDatabase,
  models: ModelSpec[],
  table: string,
  raw: unknown,
): Promise<SeedResult> {
  const validation = validateSeed(models, table, raw);
  if (!validation.ok) {
    return { table, skipped: validation.errors[0] };
  }
  const model = models.find((item) => item.table === table)!;
  const existing = await db.query<{ count: string }>(
    `select count(*)::text as count from "${MODEL_APP_SCHEMA}"."${table}"`,
  );
  const fingerprint = fingerprintOf(validation.rows ?? []);
  const refreshable = validation.refresh === true;
  let stale = false;
  if (refreshable) {
    await ensureSeedStateTable(db);
    const prev = await db.query<{ fingerprint: string }>(
      `select fingerprint from "${MODEL_APP_SCHEMA}"."${SEED_STATE_TABLE}" where table_name = $1`,
      [table],
    );
    stale = (prev.rows[0]?.fingerprint ?? null) !== fingerprint;
  }
  if (Number(existing.rows[0]?.count ?? 0) > 0) {
    if (!refreshable) {
      const hint = legacyRefreshHint(table);
      if (hint) console.warn(`[modu] ${hint}`);
      return { table, skipped: "表已有数据（种子只做首次铺底）" };
    }
    if (!stale) {
      await rememberFingerprint(db, table, fingerprint);
      return { table, skipped: "种子未变（指纹一致）" };
    }
    // 参考表：种子变了就整表重灌。只动这张表，不碰人工事实表。
    await db.query(`delete from "${MODEL_APP_SCHEMA}"."${table}"`);
  }
  // 批量插入：逐行 insert 在浏览器里是灾难——PGlite 挂在 IndexedDB 上，
  // 每条 INSERT 都会触发一次持久化。6019 行的 verdict 逐行插实测要几分钟
  // 且看起来像「卡死」（启动期种子把整条链路堵住）。这里按 SEED_BATCH 行合成
  // 一条多行 VALUES，圆整次数据库往返少两个数量级。
  const rows = validation.rows ?? [];
  let inserted = 0;
  for (let start = 0; start < rows.length; start += SEED_BATCH) {
    const chunk = rows.slice(start, start + SEED_BATCH);
    // 同一批用列交集：种子行允许缺列（缺失列走表默认值），但一批必须同一列集
    const columns = model.columns.filter((column) => chunk.some((row) => row[column.name] !== undefined));
    if (columns.length === 0) continue;
    const placeholders: string[] = [];
    const values: unknown[] = [];
    for (const row of chunk) {
      const tuple = columns.map((column) => {
        const value = row[column.name];
        if (value === undefined) return "default";
        values.push(toSeedValue(column, value));
        return `$${values.length}`;
      });
      placeholders.push(`(${tuple.join(", ")})`);
    }
    await db.query(
      `insert into "${MODEL_APP_SCHEMA}"."${table}" (${columns.map((column) => `"${column.name}"`).join(", ")}) values ${placeholders.join(", ")}`,
      values,
    );
    inserted += chunk.length;
  }
  if (refreshable) await rememberFingerprint(db, table, fingerprint);
  return { table, inserted };
}

/** 每次 INSERT 携带的行数（降低 IndexedDB 持久化次数） */
const SEED_BATCH = 400;

/** 种子值 → 绑定参数。json 列要先把裸值序列化成合法 JSON 文本。 */
function toSeedValue(column: ModelColumn, value: unknown): unknown {
  if (column.type === "json" && value !== null && value !== undefined && typeof value !== "string") {
    return JSON.stringify(value);
  }
  if (column.type === "json" && typeof value === "string" && !isJsonText(value)) {
    return JSON.stringify(value); // 裸字符串（UNKNOWN / 温度档等）→ JSON 字符串
  }
  return value;
}

/** 已经是合法 JSON 文本的字符串（如 '{"a":1}' / '["x"]' / 'UNKNOWN' 之外的 JSON 字面量）原样透传 */
function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
