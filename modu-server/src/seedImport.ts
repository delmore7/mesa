/**
 * 服务端种子导入：把 `.modu/seeds/*.json` 灌进服务端项目库（`modu_app.*` 真表）。
 *
 * 为什么需要：数据必须只有一个真相。原先 seeds 只进浏览器 PGlite（hub 的 `/__modu/config`
 * 下发），服务端库是空的——于是「页面读浏览器副本、命令写服务端真表」，两边永远对不上。
 * 现在 seeds 在 serve 启动时落到服务端库，页面经 DataProxy 读同一张表。
 *
 * 三条纪律（与浏览器侧 `applySeed` 同口径）：
 *  ① **只首次铺底**：表里已有数据就跳过。人工事实（持仓/名单/流水/台账）绝不被种子覆盖。
 *  ② **参考表显式声明**：只有种子文件写成 `{ "refresh": true, "rows": [...] }` 的表才允许
 *     「变则重灌」，用指纹判断变化——不再按表名硬编码（表名不是所有权，见
 *     `packages/core/src/models/seedFile.ts`）。core 与服务端共用同一份形态解析。
 *  ③ **校验先于写入**：复用 `validateSeed`（列名必须已在模型里声明），不合格整表跳过并报出原因。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { legacyRefreshHint, parseSeedFile } from "@modu/core/models/seedFile.ts";
import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import type { ModelSpec } from "@modu/core/models/types.ts";

import type { ProjectDb } from "./projectDb.ts";

const SEED_STATE_TABLE = "modu_seed_state";

interface SeedValidation {
  ok: boolean;
  errors: string[];
  rows?: Array<Record<string, unknown>>;
  refresh?: boolean;
}

/** 列名必须已在模型里声明（防 typo；与本文件外的浏览器侧校验同语义） */
function validateSeed(models: ModelSpec[], table: string, raw: unknown): SeedValidation {
  const model = models.find((item) => item.table === table);
  if (!model) return { ok: false, errors: [`没有 table="${table}" 的模型声明；种子必须对应一个已声明的模型`] };
  let parsed: ReturnType<typeof parseSeedFile>;
  try {
    parsed = parseSeedFile(raw);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
  if (!Array.isArray(parsed.rows)) {
    return { ok: false, errors: ["种子文件必须是对象数组（每行一条记录）或 { refresh, rows: [...] }"] };
  }
  const columns = new Set(model.columns.map((column) => column.name));
  const errors: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  parsed.rows.forEach((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      errors.push(`第 ${index + 1} 行不是对象`);
      return;
    }
    for (const key of Object.keys(row as Record<string, unknown>)) {
      if (!columns.has(key)) {
        errors.push(`第 ${index + 1} 行的列 "${key}" 不在模型 ${model.id} 的声明里（防 typo：改模型或改种子）`);
      }
    }
    rows.push(row as Record<string, unknown>);
  });
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, errors: [], rows, refresh: parsed.refresh };
}

export interface SeedOutcome {
  table: string;
  /** applied = 写入行数；skipped 给出原因 */
  applied?: number;
  skipped?: string;
}

export interface SeedReport {
  outcomes: SeedOutcome[];
  applied: number;
  skipped: number;
}

/** 读 `.modu/seeds/` 下所有 *.json（跳过 `_archive` 等子目录） */
export function loadSeedFiles(projectDir: string): Array<{ table: string; rows: unknown }> {
  const dir = path.join(projectDir, ".modu", "seeds");
  if (!existsSync(dir)) return [];
  const files: Array<{ table: string; rows: unknown }> = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    const full = path.join(dir, entry);
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as unknown;
      files.push({ table: entry.slice(0, -".json".length), rows: parsed });
    } catch (error) {
      // 坏文件必须让人看见，不静默跳过
      throw new Error(`种子文件无法解析：${full} —— ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return orderByRelations(files, loadModels(projectDir));
}

/**
 * 读 `.modu/models.json`（读不到就当没有模型声明）。
 *
 * 只有排序需要它，所以坏文件**不抛**：种子本身的校验与写入另有 `validateSeed`，
 * 不该因为 models.json 解析失败而让整个种子流程连带失败。
 */
function loadModels(projectDir: string): ModelSpec[] {
  const file = path.join(projectDir, ".modu", "models.json");
  if (!existsSync(file)) return [];
  try {
    // 形态解析走 parseModelsFile 单源；坏文件仍然不抛（只有排序需要它，不让种子连带失败）
    return parseModelsFile(JSON.parse(readFileSync(file, "utf8")) as unknown, "models.json");
  } catch {
    return [];
  }
}

/**
 * 种子铺底顺序：**按外键拓扑排**，不是按表名字母序（shop 案例 G8）。
 *
 * 原状：`a.table.localeCompare(b.table)` 让 `inventories` 排在 `products` 前面。
 * 没声明外键时无所谓（案例为此一度不声明 relations），**一旦声明了**，首次铺底就会
 * 撞「父行还没写、外键已经指向它」——而且报错发生在建表完成之后、业务数据为空之前，
 * 表现是「应用起来了但没有数据」，很难联想到排序。
 *
 * 同一层内保持字母序（可复现）；出现环时不猜，退回字母序并把环打印出来——
 * 环意味着种子数据本身无法拓扑排序（A 指 B、B 又指 A），那需要人来决定先插哪张。
 */
function orderByRelations(
  files: Array<{ table: string; rows: unknown }>,
  models: ModelSpec[],
): Array<{ table: string; rows: unknown }> {
  const byTable = new Map(files.map((file) => [file.table, file]));
  const alphabetical = [...files].sort((a, b) => a.table.localeCompare(b.table));
  if (models.length === 0) return alphabetical;

  const tableOfModel = new Map(models.map((model) => [model.id, model.table]));
  const parentsOf = new Map<string, Set<string>>();
  for (const model of models) {
    const parents = new Set<string>();
    for (const relation of model.relations ?? []) {
      const parent = tableOfModel.get(relation.references.model);
      if (parent && parent !== model.table) parents.add(parent);
    }
    parentsOf.set(model.table, parents);
  }

  const ordered: Array<{ table: string; rows: unknown }> = [];
  const remaining = new Set(alphabetical.map((file) => file.table));
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((table) => [...(parentsOf.get(table) ?? [])].every((parent) => !remaining.has(parent)))
      .sort((a, b) => a.localeCompare(b));
    if (ready.length === 0) {
      const cycle = [...remaining].sort((a, b) => a.localeCompare(b));
      console.warn(
        `[seeds] 外键成环，无法拓扑排序，退回字母序：${cycle.join(" → ")}（请检查 models.json 的 relations）`,
      );
      for (const table of cycle) {
        const file = byTable.get(table);
        if (file) ordered.push(file);
      }
      break;
    }
    for (const table of ready) {
      const file = byTable.get(table);
      if (file) ordered.push(file);
      remaining.delete(table);
    }
  }
  return ordered;
}

async function tableExists(db: ProjectDb, table: string): Promise<boolean> {
  const result = await db.query<{ exists: boolean }>(
    "select exists (select 1 from information_schema.tables where table_schema = 'modu_app' and table_name = $1) as exists",
    [table],
  );
  return result.rows[0]?.exists === true;
}

async function ensureSeedStateTable(db: ProjectDb): Promise<void> {
  await db.exec(
    `create table if not exists "modu_app"."${SEED_STATE_TABLE}" (
       table_name text primary key,
       fingerprint text not null,
       applied_at timestamptz not null default now()
     )`,
  );
}

/** 与浏览器侧同算法的简化版：行数 + 内容哈希（用于判断种子是否变化） */
function fingerprintOf(rows: unknown[]): string {
  const text = JSON.stringify(rows);
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0;
  }
  return `${rows.length}:${hash.toString(16)}`;
}

/**
 * 导入全部种子。任何一表失败只影响该表（记进报告），不影响其它表——
 * 但**表不存在**属于配置错误，会明确报出来（通常是 models.json 少了对应模型）。
 */
export async function applySeeds(db: ProjectDb, models: ModelSpec[], projectDir: string): Promise<SeedReport> {
  const files = loadSeedFiles(projectDir);
  const outcomes: SeedOutcome[] = [];
  let applied = 0;
  let skipped = 0;

  for (const { table, rows } of files) {
    const validation = validateSeed(models, table, rows);
    if (!validation.ok) {
      outcomes.push({ table, skipped: validation.errors[0] ?? "校验未通过" });
      skipped += 1;
      continue;
    }
    if (!(await tableExists(db, table))) {
      outcomes.push({ table, skipped: `modu_app.${table} 不存在（models.json 里没有对应模型，先声明模型再铺种子）` });
      skipped += 1;
      continue;
    }

    const seedRows = (validation.rows ?? []) as Array<Record<string, unknown>>;
    const existing = await db.query<{ count: string }>(
      `select count(*)::text as count from "modu_app"."${table}"`,
    );
    const count = Number(existing.rows[0]?.count ?? 0);
    const refreshable = validation.refresh === true;
    const fingerprint = fingerprintOf(seedRows);

    if (count > 0) {
      if (!refreshable) {
        const hint = legacyRefreshHint(table);
        if (hint) console.warn(`[seeds] ${hint}`);
        outcomes.push({ table, skipped: `表已有 ${count} 行（种子只做首次铺底）` });
        skipped += 1;
        continue;
      }
      await ensureSeedStateTable(db);
      const prev = await db.query<{ fingerprint: string }>(
        `select fingerprint from "modu_app"."${SEED_STATE_TABLE}" where table_name = $1`,
        [table],
      );
      if ((prev.rows[0]?.fingerprint ?? null) === fingerprint) {
        outcomes.push({ table, skipped: `参考表（已声明 refresh）且种子未变（${count} 行）` });
        skipped += 1;
        continue;
      }
      await db.exec(`delete from "modu_app"."${table}"`);
    }

    // 逐行插入（列名已经过 validateSeed 白名单校验）
    let inserted = 0;
    for (const row of seedRows) {
      const keys = Object.keys(row);
      if (keys.length === 0) continue;
      const columns = keys.map((key) => `"${key}"`).join(", ");
      const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
      const params = keys.map((key) => {
        const value = row[key];
        if (value === undefined || value === null) return null;
        return typeof value === "object" ? JSON.stringify(value) : value;
      });
      await db.query(`insert into "modu_app"."${table}" (${columns}) values (${placeholders})`, params);
      inserted += 1;
    }

    if (refreshable) {
      await ensureSeedStateTable(db);
      await db.query(
        `insert into "modu_app"."${SEED_STATE_TABLE}" (table_name, fingerprint) values ($1, $2)
         on conflict (table_name) do update set fingerprint = excluded.fingerprint, applied_at = now()`,
        [table, fingerprint],
      );
    }
    outcomes.push({ table, applied: inserted });
    applied += inserted;
  }

  return { outcomes, applied, skipped };
}
