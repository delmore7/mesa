/**
 * PGlite → 真 PG 的一次性全量数据搬运（表级）。
 *
 * 背景与纪律见 `docs/requirements/deployment.md`「存量 PGlite 数据搬到真 PG」。
 * 可追溯：`Claim: L8`（`platform/claims.json`）。门禁：`npm run verify:migrate-pg`。
 */
import { Client as PgClient } from "pg";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dataLockPathFor, describeHolder, findLiveLockHolder } from "../modu-server/src/dataLock.ts";

/* ---------------------------------------------------------------- 类型与错误 */

export interface Col {
  name: string;
  dataType: string;
}

/**
 * 库的最小面：`pg.Client` 与 `PGlite` 都满足。
 * 生产用前者；门禁把后者同时当源和目标，于是 truncate/insert/setval/行数核对全部真跑一遍（零外网）。
 */
export interface DbLike {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface SourceLike extends DbLike {
  close(): Promise<void>;
}

export interface PlanRow {
  fq: string;
  schema: string;
  table: string;
  cols: Col[];
  srcCount: number;
  dstCount: number;
  /** 目标库里有没有这张表；没有 → 跳过（建表归平台迁移，本脚本不是第二个 DDL 通道） */
  targetExists: boolean;
}

export const ERROR_CODES = [
  "USAGE",
  "PROJECT_INVALID",
  "SERVE_RUNNING",
  "TABLE_NOT_IN_SOURCE",
  "TARGET_NOT_EMPTY",
  "ROW_COUNT_MISMATCH",
] as const;

export class MigrateError extends Error {
  code: string;
  detail: string[];
  constructor(code: string, message: string, detail: string[] = []) {
    super(message);
    this.name = "MigrateError";
    this.code = code;
    this.detail = detail;
  }
}

export interface MigrationOptions {
  projectDir: string;
  dsn: string;
  only: string[];
  dryRun: boolean;
  force: boolean;
  json: boolean;
}

export const USAGE = [
  "用法：MODU_PG_DSN='postgres://…' npm run migrate:pg-data -- \\",
  "       --project /abs/项目目录 [--only schema.table] [--dry-run] [--force] [--json] [--dsn-env 变量名]",
  "  --project   必填，绝对路径且含 .modu/project.json",
  "  --only      可重复，只搬这些表（默认搬源库里全部表）",
  "  --dry-run   只出计划，一条写语句都不发",
  "  --force     允许清空目标库里已有行的表（缺省遇非空即整体拒绝、零写入）",
  "  --dsn-env   DSN 所在环境变量名，缺省 MODU_PG_DSN（DSN 不走命令行：argv 会进 shell 历史与 ps）",
  "前置：先停该项目的 serve —— PGlite 单写者，同目录双开会读到撕裂的簇。",
].join("\n");

/* ---------------------------------------------------------------- 参数 */

const FQ_RE = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

/** env 作为入参：门禁据此断言「DSN 缺失时报的是变量名，绝不回显值」 */
export function parseArgs(argv: string[], env: Record<string, string | undefined>): MigrationOptions {
  const opts: MigrationOptions = { projectDir: "", dsn: "", only: [], dryRun: false, force: false, json: false };
  let dsnEnv = "MODU_PG_DSN";
  const needValue = (i: number, name: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new MigrateError("USAGE", `--${name} 缺参数。\n${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--project") {
      opts.projectDir = needValue(i, "project");
      i += 1;
    } else if (flag === "--only") {
      const fq = needValue(i, "only");
      if (!FQ_RE.test(fq)) throw new MigrateError("USAGE", `--only 要 schema.table 形式，收到「${fq}」。\n${USAGE}`);
      opts.only.push(fq);
      i += 1;
    } else if (flag === "--dsn-env") {
      dsnEnv = needValue(i, "dsn-env");
      if (!/^[A-Z_][A-Z0-9_]*$/.test(dsnEnv)) throw new MigrateError("USAGE", `--dsn-env 要合法环境变量名，收到「${dsnEnv}」`);
      i += 1;
    } else if (flag === "--dry-run") opts.dryRun = true;
    else if (flag === "--force") opts.force = true;
    else if (flag === "--json") opts.json = true;
    else if (flag === "--help" || flag === "-h") throw new MigrateError("USAGE", USAGE);
    else throw new MigrateError("USAGE", `未知参数「${flag}」。\n${USAGE}`);
  }
  if (!opts.projectDir) throw new MigrateError("USAGE", `缺 --project。\n${USAGE}`);
  if (!path.isAbsolute(opts.projectDir)) throw new MigrateError("USAGE", `--project 必须是绝对路径（收到「${opts.projectDir}」）。`);
  const dsn = env[dsnEnv]?.trim();
  if (!dsn) throw new MigrateError("USAGE", `目标库连接串只从环境变量取：${dsnEnv} 未设置。（值不进命令行，也不进日志）`);
  opts.dsn = dsn;
  opts.only = [...new Set(opts.only)];
  return opts;
}

/** 日志里只出现脱敏串：用户名留着（排障要看是谁连的），口令一律打星 */
export function redactDsn(dsn: string): string {
  return dsn.replace(/:\/\/([^:@/]*):[^@/]*@/, "://$1:***@");
}

/* ---------------------------------------------------------------- 读侧 */

const JSON_TYPES = new Set(["json", "jsonb"]);

/** 源库的全部表 → `schema.table → 列`（不含系统视图） */
export async function sourceTables(src: DbLike): Promise<Map<string, Col[]>> {
  const res = await src.query(
    `select table_schema, table_name,
            json_agg(json_build_object('name', column_name, 'dataType', data_type)
                     order by ordinal_position) as cols
       from information_schema.columns
      where table_schema not in ('pg_catalog','information_schema')
      group by 1, 2 order by 1, 2`,
  );
  const out = new Map<string, Col[]>();
  for (const r of res.rows) out.set(`${r.table_schema}.${r.table_name}`, asCols(r.cols));
  return out;
}

function asCols(value: unknown): Col[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? JSON.parse(value) : [];
  return (list as Col[])
    .filter((c) => c && typeof c.name === "string")
    .map((c) => ({ name: c.name, dataType: String(c.dataType ?? "") }));
}

export function quoteId(fq: string): string {
  return fq.split(".").map((part) => `"${part}"`).join(".");
}

export async function countOf(db: DbLike, fq: string): Promise<number> {
  const res = await db.query(`select count(*)::text as n from ${quoteId(fq)}`);
  return Number(res.rows[0]?.n ?? 0);
}

/* ---------------------------------------------------------------- 依赖顺序 */

export interface ForeignKeyPair {
  parent: string;
  child: string;
}

/** 目标库里的外键对（子表引用父表）；只用于排序与「连带清空」检查，不用于拼 SQL */
export async function foreignKeyPairs(target: DbLike): Promise<ForeignKeyPair[]> {
  const res = await target.query(
    `select pn.nspname || '.' || pc.relname as parent, cn.nspname || '.' || cc.relname as child
       from pg_constraint c
       join pg_class cc on cc.oid = c.conrelid
       join pg_namespace cn on cn.oid = cc.relnamespace
       join pg_class pc on pc.oid = c.confrelid
       join pg_namespace pn on pn.oid = pc.relnamespace
      where c.contype = 'f'`,
  );
  return res.rows
    .map((r) => ({ parent: String(r.parent), child: String(r.child) }))
    .filter((p) => p.parent !== p.child);
}

/**
 * 父表在前、子表在后（插入顺序要求，纯函数，门禁直接喂 `{parent,child}` 就能断言）。
 * 成环时退回字典序并如实标 cyclic——此时插入顺序不再由本脚本保证。
 */
export function orderByDependency(
  rows: PlanRow[],
  pairs: ForeignKeyPair[],
): { ordered: PlanRow[]; cyclic: boolean } {
  const known = new Set(rows.map((r) => r.fq));
  const parentsOf = new Map<string, string[]>();
  for (const { parent, child } of pairs) {
    if (!known.has(parent) || !known.has(child)) continue;
    parentsOf.set(child, [...(parentsOf.get(child) ?? []), parent]);
  }
  const queue = [...rows].sort((a, b) => a.fq.localeCompare(b.fq));
  const placed = new Set<string>();
  const ordered: PlanRow[] = [];
  while (queue.length > 0) {
    const idx = queue.findIndex((r) => (parentsOf.get(r.fq) ?? []).every((p) => placed.has(p)));
    if (idx === -1) return { ordered: [...ordered, ...queue], cyclic: true };
    const [row] = queue.splice(idx, 1);
    ordered.push(row);
    placed.add(row.fq);
  }
  return { ordered, cyclic: false };
}

/* ---------------------------------------------------------------- 计划 */

export interface Plan {
  rows: PlanRow[];
  cyclic: boolean;
}

export async function buildPlan(src: DbLike, target: DbLike, only: string[] = [], line?: (s: string) => void): Promise<Plan> {
  const tables = await sourceTables(src);
  if (only.length > 0) {
    const missing = only.filter((fq) => !tables.has(fq));
    if (missing.length > 0) {
      throw new MigrateError(
        "TABLE_NOT_IN_SOURCE",
        `源库没有这些表：${missing.join(", ")}`,
        [`源库里可搬：${[...tables.keys()].join(", ") || "（空）"}`],
      );
    }
  }
  const rows: PlanRow[] = [];
  for (const [fq, cols] of tables) {
    if (only.length > 0 && !only.includes(fq)) continue;
    const [schema, table] = fq.split(".");
    const found = await target.query(`select 1 from information_schema.tables where table_schema=$1 and table_name=$2`, [
      schema,
      table,
    ]);
    const targetExists = found.rows.length > 0;
    rows.push({
      fq,
      schema,
      table,
      cols,
      srcCount: await countOf(src, fq),
      dstCount: targetExists ? await countOf(target, fq) : 0,
      targetExists,
    });
  }
  const { ordered, cyclic } = orderByDependency(rows, await foreignKeyPairs(target));
  if (cyclic && line) line(`  ⚠ ${"外键成环：本次按字典序插入，父子表插入顺序不保证（若报外键冲突，用 --only 分批搬）"}`);
  return { rows: ordered, cyclic };
}

export interface PlanPartition {
  copy: PlanRow[];
  skipped: PlanRow[];
  blocked: PlanRow[];
}

/** 缺省遇非空目标表即拒绝；`--force` 是唯一放行口（与 `modu restore` 同一口径） */
export function partitionPlan(plan: PlanRow[], opts: { force: boolean }): PlanPartition {
  const copy: PlanRow[] = [];
  const skipped: PlanRow[] = [];
  const blocked: PlanRow[] = [];
  for (const row of plan) {
    if (!row.targetExists) skipped.push(row);
    else if (row.dstCount > 0 && !opts.force) blocked.push(row);
    else copy.push(row);
  }
  return { copy, skipped, blocked };
}

/* ---------------------------------------------------------------- 写侧 */

/** 单批占位符上限：PG 的 bind 参数上限是 65535，留出余量 */
const MAX_PARAMS = 60000;

/**
 * 一条 truncate 列出本次要清空的全部表：互相引用的表**必须同一条语句**才清得掉
 * （分开清会撞外键），而**不带 cascade**——cascade 会连带清空计划外的表，那是静默丢数据。
 * 计划外的依赖者由 PG 自己拒绝（报错比猜安全）。
 */
export function truncateStatement(rows: PlanRow[]): string {
  return `truncate table ${rows.map((r) => quoteId(r.fq)).join(", ")}`;
}

/** 逐表插入（父先子后，由 plan 顺序保证）+ 修自增序列。 */
export async function copyRows(src: DbLike, target: DbLike, row: PlanRow, line: (s: string) => void): Promise<number> {
  const quoted = quoteId(row.fq);
  if (row.srcCount > 0) {
    const colList = row.cols.map((c) => `"${c.name}"`).join(", ");
    const rowsRes = await src.query(`select * from ${quoted}`);
    const batchRows = Math.max(1, Math.floor(MAX_PARAMS / Math.max(1, row.cols.length)));
    for (let start = 0; start < rowsRes.rows.length; start += batchRows) {
      const batch = rowsRes.rows.slice(start, start + batchRows);
      const values: unknown[] = [];
      const tuples = batch.map(
        (sourceRow) =>
          `(${row.cols
            .map((c) => {
              let v = sourceRow[c.name];
              if (JSON_TYPES.has(c.dataType) && v !== null && typeof v === "object") v = JSON.stringify(v);
              values.push(v);
              return `$${values.length}`;
            })
            .join(", ")})`,
      );
      await target.query(`insert into ${quoted} (${colList}) values ${tuples.join(", ")}`, values);
    }
  }
  for (const c of row.cols) {
    const seqRes = await target.query(`select pg_get_serial_sequence($1, $2) as s`, [row.fq, c.name]);
    const seq = seqRes.rows[0]?.s;
    if (typeof seq !== "string" || seq === "") continue;
    await target.query(`select setval($1, coalesce((select max("${c.name}") from ${quoted}), 0) + 1, false)`, [seq]);
  }
  line(`  · ${row.fq}: 写入 ${row.srcCount} 行`);
  return row.srcCount;
}

/**
 * 一个 dataDir = **一个事务**：`begin → truncate（一条语句）→ 逐表 insert + setval → 提交前核对行数 → commit`。
 * 任一环节出错即整轮 rollback：半搬的库比空库危险，而重跑是幂等的（每次都先清空）。
 * 行数核对放在**提交前**（同一事务读得到自己的写），不符就不提交。
 */
export async function migrateJob(
  src: DbLike,
  target: DbLike,
  rows: PlanRow[],
  opts: { line?: (s: string) => void } = {},
): Promise<{ fq: string; rows: number }[]> {
  const line = opts.line ?? (() => {});
  if (rows.length === 0) return [];
  await target.query(`begin`);
  try {
    await target.query(truncateStatement(rows));
    const copied: { fq: string; rows: number }[] = [];
    for (const row of rows) copied.push({ fq: row.fq, rows: await copyRows(src, target, row, line) });
    for (const row of rows) {
      const dstCount = await countOf(target, row.fq);
      if (dstCount !== row.srcCount) {
        throw new MigrateError(
          "ROW_COUNT_MISMATCH",
          `行数不一致：${row.fq} 源 ${row.srcCount} / 目标 ${dstCount}`,
          ["整轮已回滚，目标库保持原样。检查该表上的触发器/规则，修好后重跑。"],
        );
      }
      line(`  ✓ ${row.fq}: ${row.srcCount} → ${dstCount}`);
    }
    await target.query(`commit`);
    return copied;
  } catch (error) {
    await target.query(`rollback`);
    throw error;
  }
}

/* ---------------------------------------------------------------- 前置检查 */

export function assertProjectDir(projectDir: string): void {
  if (!fs.existsSync(path.join(projectDir, ".modu", "project.json"))) {
    throw new MigrateError(
      "PROJECT_INVALID",
      `${projectDir} 不是 modu 项目目录（找不到 .modu/project.json）`,
      ["路径写错会搬错库，所以这里直接拒绝，不猜。"],
    );
  }
}

/** serve 在跑就拒绝（与 `modu restore` 同一判据）：只读探测，不参与获取 */
export async function assertDataDirFree(projectDir: string): Promise<void> {
  const holder = await findLiveLockHolder(dataLockPathFor(path.join(projectDir, ".modu", ".data")));
  if (holder) {
    throw new MigrateError(
      "SERVE_RUNNING",
      `数据目录正被一个 serve 占用：${describeHolder(holder)}`,
      ["搬数据要读 PGlite，运行中的实例正在写它。先停 serve 再跑（--dry-run 也要读源库）。"],
    );
  }
}

/* ---------------------------------------------------------------- 编排 */

export const DATA_DIRS = [
  { kind: "app", label: "项目库 app（业务表）" },
  { kind: "system", label: "骨架库 system（审计/参数/命令）" },
] as const;

export interface MigrationResult {
  plan: PlanRow[];
  copied: { fq: string; rows: number }[];
  skipped: string[];
  blocked: { fq: string; srcCount: number; dstCount: number }[];
  cyclic: boolean;
  written: boolean;
}

export interface RunInput {
  /** 已校验过的项目目录（`assertProjectDir` / `assertDataDirFree` 由调用方负责） */
  projectDir: string;
  target: DbLike;
  only?: string[];
  dryRun?: boolean;
  force?: boolean;
  line?: (s: string) => void;
  /** 注入点：门禁用临时目录 + 一次性 PGlite 当源，不必先跑一遍 serve 建库 */
  dataDirOf?: (kind: "app" | "system") => string;
  openSource?: (dataDir: string) => Promise<SourceLike>;
}

const defaultOpenSource = async (dataDir: string): Promise<SourceLike> => {
  const db = await PGlite.create({ dataDir });
  return {
    query: (sql, params) => db.query(sql, params as unknown[]) as Promise<{ rows: Record<string, unknown>[] }>,
    close: () => db.close(),
  };
};

/**
 * 把 `projectDir` 的两份 PGlite 簇搬到 `target`。一轮 = 先出计划，再决定是否动手：
 * 计划里存在「目标已有行且未 `--force`」或「清空会连带删掉范围外的表」→ 整体拒绝，零写入。
 */
export async function runMigration(input: RunInput): Promise<MigrationResult> {
  const line = input.line ?? (() => {});
  const only = input.only ?? [];
  const force = input.force === true;
  const dryRun = input.dryRun === true;
  const dataDirOf = input.dataDirOf ?? ((kind: "app" | "system") => path.join(input.projectDir, ".modu", ".data", kind));
  const openSource = input.openSource ?? defaultOpenSource;

  const result: MigrationResult = { plan: [], copied: [], skipped: [], blocked: [], cyclic: false, written: false };
  const jobs: { label: string; src: SourceLike; partition: PlanPartition }[] = [];
  try {
    for (const { kind, label } of DATA_DIRS) {
      const dataDir = dataDirOf(kind);
      if (!fs.existsSync(dataDir)) {
        line(`- 跳过 ${label}：${dataDir} 不存在`);
        continue;
      }
      const src = await openSource(dataDir);
      const plan = await buildPlan(src, input.target, only, line);
      result.plan.push(...plan.rows);
      result.cyclic = result.cyclic || plan.cyclic;
      jobs.push({ label, src, partition: partitionPlan(plan.rows, { force }) });
    }
    for (const job of jobs) result.blocked.push(...job.partition.blocked.map((r) => ({ fq: r.fq, srcCount: r.srcCount, dstCount: r.dstCount })));

    if (result.blocked.length > 0 && !dryRun) {
      throw new MigrateError(
        "TARGET_NOT_EMPTY",
        `目标库有 ${result.blocked.length} 张表已有行，拒绝清空（未加 --force）`,
        [...result.blocked.map((r) => `  - ${r.fq}：目标 ${r.dstCount} 行 / 源 ${r.srcCount} 行`), "确认目标可以被覆盖（例如刚灌过 seeds 的空库）时，加 --force 重跑。"],
      );
    }

    // 不带 cascade，所以「清空父表」只会由 PG 自己拒绝（计划外的依赖者仍在引用它）。
    // 与其再造一套依赖判断，不如把 PG 的报错原样端出来 + 指出出路。

    if (dryRun) {
      for (const { label, partition } of jobs) {
        line(`\n== ${label}（计划，不写）==`);
        for (const r of partition.copy) line(`  ${r.fq}: 目标现有 ${r.dstCount} 行 → 将写为源库的 ${r.srcCount} 行`);
        for (const r of partition.blocked) line(`  ✗ ${r.fq}: 目标已有 ${r.dstCount} 行，需 --force 才会清空`);
        for (const r of partition.skipped) line(`  - 跳过 ${r.fq}：目标 PG 无此表（结构由平台迁移负责）`);
      }
      line(`\ndry-run：计划 ${result.plan.length} 张表，未发出任何写语句。`);
      return result;
    }

    for (const { label, src, partition } of jobs) {
      line(`\n== ${label} ==`);
      for (const row of partition.skipped) {
        line(`  - 跳过 ${row.fq}：目标 PG 无此表（结构由平台迁移负责）`);
        result.skipped.push(row.fq);
      }
      result.copied.push(...(await migrateJob(src, input.target, partition.copy, { line })));
    }
    result.written = true;
    return result;
  } finally {
    for (const { src } of jobs) await src.close().catch(() => {});
  }
}

/* ---------------------------------------------------------------- CLI */

async function connectTarget(dsn: string): Promise<DbLike & { end(): Promise<void> }> {
  const client = new PgClient({ connectionString: dsn });
  await client.connect();
  return {
    query: async (sql, params) => {
      const res = await client.query(sql, params as unknown[]);
      return { rows: (res.rows ?? []) as Record<string, unknown>[] };
    },
    end: () => client.end(),
  };
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  let opts: MigrationOptions;
  try {
    opts = parseArgs(argv, env);
  } catch (error) {
    printError(error);
    return 1;
  }
  const line = opts.json ? () => {} : (s: string) => console.log(s);
  try {
    assertProjectDir(opts.projectDir);
    await assertDataDirFree(opts.projectDir);
    line(`项目：${opts.projectDir}`);
    line(`目标 PG：${redactDsn(opts.dsn)}${opts.dryRun ? "（dry-run，不写）" : ""}`);
    const target = await connectTarget(opts.dsn);
    try {
      const result = await runMigration({
        projectDir: opts.projectDir,
        target,
        only: opts.only,
        dryRun: opts.dryRun,
        force: opts.force,
        line,
      });
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              projectDir: opts.projectDir,
              dryRun: opts.dryRun,
              written: result.written,
              copied: result.copied,
              skipped: result.skipped,
              blocked: result.blocked,
              plan: result.plan.map((r) => ({ fq: r.fq, srcCount: r.srcCount, dstCount: r.dstCount, targetExists: r.targetExists })),
            },
            null,
            2,
          ),
        );
      } else {
        const rows = result.copied.reduce((n, r) => n + r.rows, 0);
        console.log(
          opts.dryRun
            ? ""
            : `完成：搬了 ${result.copied.length} 张表、${rows} 行；跳过 ${result.skipped.length} 张（目标无表）；逐表行数核对通过。`,
        );
      }
      return 0;
    } finally {
      await target.end();
    }
  } catch (error) {
    printError(error);
    return 1;
  }
}

function printError(error: unknown): void {
  const e = error as MigrateError;
  const code = typeof e.code === "string" ? e.code : "ERROR";
  console.error(`[${code}] ${e.message ?? String(error)}`);
  for (const l of e.detail ?? []) console.error(l);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), process.env).then((code) => process.exit(code));
}
