/**
 * 项目库（`modu_app.*`）在 **Node 服务端** 的打开与迁移。
 *
 * 与 core 的分工：`models/db.ts`（N 卡 R2-A 删除浏览器库之后）已经是 Node 可加载的纯模块，
 * `readLiveSchema` 就用它的唯一实现（本文件不再维护逐行相同的拷贝）；这里只保留
 * 服务端独有的两件事——**连接管理**（PGlite 单写者缓存 / 真 PG 池预算）与**迁移编排**
 * （预检 + 迁移前自动备份，core 的 applyMigrationPlan 不管备份）。于是 server 也能把
 * 同一份模型 DSL 建成同一批表——页面与命令从此同源。
 *
 * 连接策略（PGlite 模式，开发态）：**一个应用一个 PGlite 实例，进程内复用**。PGlite 同一
 * dataDir 开第二个连接会互相等锁（浏览器侧已有实测记录），所以这里缓存句柄，绝不开第二次。
 *
 * 连接策略（DSN 模式，`MODU_PG_DSN`）：一个应用一个 `pg.Pool`，骨架库与项目库**共用同一
 * 个池**（同库同池 → 命令的事务可以合并回单事务，见 logicService）。`modu_app` schema 在
 * bootstrap 建好；骨架表（`modu_cmd_*` 裸表名）落该库 public schema（pg 默认
 * search_path = "$user", public），业务表一律带 schema 前缀（`"modu_app"."t"`），不依赖
 * search_path。
 */
import { PGlite } from "@electric-sql/pglite";
import { assertPgliteDataDirCompatible } from "./pgliteExt.ts";
import { Pool } from "pg";

import {
  planMigrations,
  planModelComments,
  type LiveSchema,
  type MigrationStep,
} from "@modu/core/models/migrate.ts";
import type { SqlDatabase } from "./store.ts";
import { pgDateStringTypes, pgliteDateParsers } from "./sqlTypes.ts";
import { backupBeforeMigration } from "./backup.ts";
import { MODEL_APP_SCHEMA, sanitizeIdentifier, type ModelSpec } from "@modu/core/models/types.ts";

/** PGlite 的最小接口（与 SqlDatabase 兼容，便于测试替换） */
export interface ProjectDb {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: ProjectDb) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /**
   * PGlite 专有：在**已打开**的句柄上导出数据目录。
   * 迁移前自动备份只能用这个——同一 dataDir 再开一个 PGlite 会互等锁。
   */
  dumpDataDir?: (compression?: "gzip" | "none") => Promise<Blob>;
}

/**
 * 把项目库适配成 UoW 需要的 `SqlDatabase`（store.ts 的接口）。
 *
 * 为什么需要：命令的写操作（含 modu_app.* 业务表）必须在**项目库自己的连接**上执行，
 * 而骨架表（modu_cmd_entity/modu_param/audit…）在服务端骨架库上。两者原本是两个
 * PGlite 实例，把业务表 SQL 发给骨架库只会得到 42P01（relation does not exist）。
 *
 * 事务语义：UoW 的 commit 会调 transaction，因此业务表写入与 outbox 在同一事务里。
 * 代价是「骨架表 + 业务表」不再同事务——见下方 `MixedUnitOfWork` 的说明。
 */
export function asSqlDatabase(db: ProjectDb): SqlDatabase {
  return {
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => db.query<T>(sql, params),
    transaction: <T>(fn: (tx: SqlDatabase) => Promise<T>) =>
      db.transaction((tx) =>
        fn({
          query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => tx.query<R>(sql, params),
          transaction: () => {
            throw new Error("不支持嵌套事务");
          },
          close: async () => {},
        }),
      ),
    close: async () => {},
  };
}

const cache = new Map<string, Promise<ProjectDb>>();

// ---------------------------------------------------------------- DSN 模式（真 PG）
//
// Pool 预算：可配项两个（环境变量）——
//   - `MODU_PG_POOL_MAX`：单个应用的池 max，缺省 10。理由：命令执行器里一个命令 = 一个
//     事务（串行），并发主要来自页面读与 outbox 轮询，10 已是宽裕上限；与 store.ts 历史
//     缺省一致，不引入新变量。
//   - `MODU_PG_POOL_TOTAL_MAX`：进程级 max 总量上限，缺省 20。理由：PG 缺省
//     max_connections=100（另留 3 条 superuser 保留位），一个 modu 进程封顶 20 条，给管理
//     连接、同机其它进程与多实例留 80% 余量；空闲连接 PG 侧每条约 5-10MB，20 条封顶可预估。
//     多应用场景下按「先到先得 + 剩余预算收缩」分配，超出预算直接报错（宁可拒绝启动，
//     不给 PG 压爆）。

/** 单应用池 max 缺省（见上方说明） */
export const PG_POOL_DEFAULT_APP_MAX = 10;
/** 进程级池 max 总量缺省（见上方说明） */
export const PG_POOL_DEFAULT_TOTAL_MAX = 20;

interface PgPoolRegistration {
  pool: Pool;
  max: number;
}

/** 进程级池注册表：metrics 按应用维度暴露，预算在这里结算 */
const pgPoolRegistry = new Map<string, PgPoolRegistration>();

function positiveIntEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/** 按预算认领一个应用的池 max（先到先得；剩余预算不足时收缩，耗尽则拒绝） */
function claimPoolBudget(key: string, env: NodeJS.ProcessEnv = process.env): number {
  const perApp = positiveIntEnv(env, "MODU_PG_POOL_MAX") ?? PG_POOL_DEFAULT_APP_MAX;
  const cap = positiveIntEnv(env, "MODU_PG_POOL_TOTAL_MAX") ?? PG_POOL_DEFAULT_TOTAL_MAX;
  const allocated = [...pgPoolRegistry.values()].reduce((sum, entry) => sum + entry.max, 0);
  const remaining = cap - allocated;
  const max = Math.min(perApp, remaining);
  if (max < 1) {
    throw new Error(
      `PG 连接池预算已用尽：MODU_PG_POOL_TOTAL_MAX=${cap}，已分配 ${allocated}（${[...pgPoolRegistry.keys()].join("、")}）。` +
        `应用 ${key} 无法再开池——提高上限或减少同进程应用数。`,
    );
  }
  if (max < perApp) {
    console.warn(`[modu-server] 应用 ${key} 的 PG 池 max 从 ${perApp} 收缩到 ${max}（进程级总量上限 ${cap}）`);
  }
  return max;
}

/** DSN 模式的项目库：`pg.Pool` 之上实现同一份 ProjectDb 接口 */
export class PgProjectDb implements ProjectDb {
  readonly pool: Pool;
  private readonly key: string;
  /**
   * 打开路径注入的「已关闭」回调（见 `openProjectDb` 的逐出）。
   * 缺省不调：独立构造（测试）时没有缓存可清。
   */
  onClosed?: () => void;

  constructor(key: string, pool: Pool) {
    this.key = key;
    this.pool = pool;
  }

  query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
    return this.pool.query(sql, params as never[]).then((result) => ({ rows: result.rows as T[] }));
  }

  exec(sql: string): Promise<unknown> {
    return this.pool.query(sql);
  }

  async transaction<T>(fn: (tx: ProjectDb) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx: ProjectDb = {
        query: <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
          client.query(sql, params as never[]).then((result) => ({ rows: result.rows as R[] })),
        exec: (sql: string) => client.query(sql),
        transaction: () => {
          throw new Error("事务中不能嵌套开事务（ProjectDb.transaction）");
        },
        close: async () => {},
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* 连接已坏：ROLLBACK 失败也无妨，连接会被销毁 */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    pgPoolRegistry.delete(this.key);
    this.onClosed?.();
    await this.pool.end();
  }
}

/** 池当前态快照（metrics 用；PGlite 模式为空数组） */
export interface PgPoolSample {
  app: string;
  max: number;
  total: number;
  idle: number;
  waiting: number;
}

export function pgPoolStats(): PgPoolSample[] {
  return [...pgPoolRegistry.entries()].map(([app, entry]) => ({
    app,
    max: entry.max,
    total: entry.pool.totalCount,
    idle: entry.pool.idleCount,
    waiting: entry.pool.waitingCount,
  }));
}

/** 进程级汇总（metrics 的「总量」口径） */
export function pgPoolProcessTotals(): Omit<PgPoolSample, "app"> {
  const stats = pgPoolStats();
  return stats.reduce(
    (acc, s) => ({
      max: acc.max + s.max,
      total: acc.total + s.total,
      idle: acc.idle + s.idle,
      waiting: acc.waiting + s.waiting,
    }),
    { max: 0, total: 0, idle: 0, waiting: 0 },
  );
}

async function openProjectDbDsn(key: string, dsn: string): Promise<PgProjectDb> {
  const max = claimPoolBudget(key);
  const pool = new Pool({
    connectionString: dsn,
    max,
    // DATE 一律按日历日字符串返回（见 sqlTypes.ts：pg 默认给本地零点 Date，跨时区差一天）
    types: pgDateStringTypes(),
    // PG 不可达时启动要快点失败，不能挂死进程；空闲连接 30s 收掉（省 PG 侧内存）
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  });
  const db = new PgProjectDb(key, pool);
  pgPoolRegistry.set(key, { pool, max });
  // bootstrap：业务表统一落 modu_app schema——模型迁移假定它存在
  await db.exec(`create schema if not exists "${MODEL_APP_SCHEMA}"`);
  return db;
}

/** DSN 模式打开的判断（logicService 用来拿共享池） */
export function isPgProjectDb(db: ProjectDb): db is PgProjectDb {
  return db instanceof PgProjectDb;
}

export interface OpenProjectDbOptions {
  /** 真 PG 连接串（`MODU_PG_DSN`）：给出时忽略 dataDir，项目库落 PG */
  dsn?: string;
  /**
   * B1 single 布局：调用方已开好的共享 PGlite 实例（一实例三段逻辑 schema，与骨架库同实例）。
   * 包装层 close 只逐出缓存、**不关底层实例**（生命周期归骨架适配器，关服序 db.close → projectDb.close）。
   */
  pglite?: PGlite;
}

/**
 * 打开（并缓存）一个应用的项目库。
 *
 * `dataDir` 用**文件路径**（不是 `idb://`）：服务端要的是磁盘持久化，重启不丢。
 * DSN 模式下 `dataDir` 不参与（真 PG 的持久化在库那边），缓存逻辑两种模式同一份。
 *
 * **关一条就逐出缓存那一条**（v2.11 ② 配置热重载踩到的）：缓存的语义是「同 dataDir 绝不开
 * 第二个连接」，但重载是「关掉旧的 → 再起新的」。逐出缺失时，第二次 `openProjectDb` 命中的是
 * **已经 close 的那个实例**，症状是 `PGlite is closed`（PGlite 模式）或「池已结束」（DSN 模式），
 * 而重载路径先关后起、无法回滚——于是这个应用永久 500/503。逐出按引用比对，
 * 只删自己那一条：迟到的 close 不能把别人刚起好的实例从缓存里抹掉。
 */
export function openProjectDb(key: string, dataDir: string, options: OpenProjectDbOptions = {}): Promise<ProjectDb> {
  const existing = cache.get(key);
  if (existing) return existing;
  let opened: Promise<ProjectDb>;
  const evict = (): void => {
    if (opened && cache.get(key) === opened) cache.delete(key);
  };
  const promise = options.dsn
    ? openProjectDbDsn(key, options.dsn).then((db) => {
        db.onClosed = evict;
        return db;
      })
    : options.pglite
      ? (async (): Promise<ProjectDb> => {
          const db = options.pglite!;
          await db.waitReady;
          return {
            query: (sql, params) => db.query(sql, params),
            exec: (sql) => db.exec(sql),
            transaction: (fn) => db.transaction((tx) => fn({
              query: (sql: string, params?: unknown[]) => tx.query(sql, params),
              exec: (sql: string) => tx.exec(sql),
              transaction: () => {
                throw new Error("不支持嵌套事务");
              },
              close: async () => {},
            })),
            dumpDataDir: (compression) => db.dumpDataDir(compression) as Promise<Blob>,
            // 共享实例：逐出缓存但不关底层（骨架适配器拥有实例生命周期）
            close: async () => {
              evict();
            },
          } satisfies ProjectDb;
        })()
    : (async (): Promise<ProjectDb> => {
      assertPgliteDataDirCompatible(dataDir);
      const db = await PGlite.create({ dataDir, parsers: pgliteDateParsers });
      await db.waitReady;
      return {
        query: (sql, params) => db.query(sql, params),
        exec: (sql) => db.exec(sql),
        transaction: (fn) => db.transaction((tx) => fn({
          query: (sql: string, params?: unknown[]) => tx.query(sql, params),
          exec: (sql: string) => tx.exec(sql),
          transaction: () => {
            throw new Error("不支持嵌套事务");
          },
          close: async () => {},
        })),
        // 迁移前备份：导出**当前已打开**实例的数据目录（不二次打开，避免锁冲突）
        dumpDataDir: (compression) => db.dumpDataDir(compression) as Promise<Blob>,
        close: async () => {
          evict();
          await db.close();
        },
      } satisfies ProjectDb;
    })();
  opened = promise;
  cache.set(key, promise);
  // 打开失败不缓存：下次调用可重试（典型：数据目录权限 / PG 不可达）
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key);
  });
  return promise;
}

/** 关闭并清缓存（测试/切换项目用） */
export async function closeProjectDb(key: string): Promise<void> {
  const entry = cache.get(key);
  cache.delete(key);
  if (!entry) return;
  try {
    await (await entry).close();
  } catch {
    /* 打不开就没什么可关的 */
  }
}

/** 读 modu_app 的活结构：唯一实现搬进 core（`readLiveSchema`，收最小 `query` 接口），
 *  这里只转出口——此前本地那份 108 行拷贝与 core 逐行相同，是「两边各写一份」警示条款的活例。 */
import { readLiveSchema } from "@modu/core/models/db.ts";
export { readLiveSchema };

export interface MigrateProjectTablesOptions {
  /** 项目根：给出时才做「迁移前自动备份」（落在 `<项目>/.modu/.backup/`） */
  projectDir?: string;
  /** 真 PG 模式下的 DSN（pg_dump 需要）；PGlite 模式用已打开的句柄导出 */
  dsn?: string;
  /** 缺省开启；测试或一次性迁移可显式关闭 */
  backup?: boolean;
}

export interface MigrateProjectTablesResult {
  applied: number;
  /** 同步的 COMMENT 条数（注释是文档元数据，不算进 applied，也不触发迁移前备份） */
  comments: number;
  manual: string[];
  warnings: string[];
  /** 迁移前自动备份的文件（有结构变更且库非空时才生成） */
  backup?: string;
  /** 备份失败导致本次结构变更未执行（服务继续用旧结构，不阻塞启动） */
  blocked?: string;
}

/**
 * 对项目库应用模型迁移（幂等：只跑 safe 步骤）。
 *
 * 相对旧实现的三条安全补强（存量业务库）：
 *  ① **预检**：枚举约束 / 唯一索引先查存量脏数据，命中就降级为 manual——旧实现会在
 *    启动期直接执行并整条失败，等于停服；
 *  ② **迁移前自动备份**：库非空且确实有结构变更时先导出（PGlite 用已打开句柄 dump，
 *    DSN 用 pg_dump）；备份失败则不执行本次变更（宁可保留旧结构，也不在无备份时改库）；
 *  ③ 预检与备份都只影响本次，**不阻塞启动**：服务继续用旧结构跑，调用方打印 warnings。
 *
 * 空库（首次建表）没有可丢的数据，不备份——避免每次初始化都落一份空备份。
 */
export async function migrateProjectTables(
  db: ProjectDb,
  models: ModelSpec[],
  options: MigrateProjectTablesOptions = {},
): Promise<MigrateProjectTablesResult> {
  const live = await readLiveSchema(db);
  const plan = planMigrations(models, live);
  const warnings = [...plan.warnings];
  const manual = plan.manual.map((step) => step.sql);
  // 说明同步失败只降级为 warning：注释是文档元数据，不该阻塞启动或结构迁移
  const syncComments = async (): Promise<number> => {
    try {
      return await applyModelComments(db, models);
    } catch (error) {
      warnings.push(`表/字段说明同步失败（结构不受影响，注释暂未更新）：${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  };

  // ① 预检：先决定哪些 safe 步骤真的能执行（脏数据降级为 manual，不执行）
  const executable: MigrationStep[] = [];
  for (const step of plan.steps) {
    if (step.safety !== "safe") continue;
    const problem = await preflightProblem(db, step, live);
    if (problem) {
      manual.push(`${step.sql}  -- 跳过：${problem}`);
      warnings.push(`迁移预检未通过，已降级为人工处理（${step.model}）：${problem}`);
      continue;
    }
    executable.push(step);
  }
  if (executable.length === 0) {
    return { applied: 0, comments: await syncComments(), manual, warnings };
  }

  // ② 存量数据上做结构变更前自动备份
  let backup: string | undefined;
  if (options.projectDir && options.backup !== false && process.env.MODU_MIGRATE_BACKUP !== "off") {
    if (await hasBusinessRows(db, models, live)) {
      const result = await backupBeforeMigration({
        projectDir: options.projectDir,
        dsn: options.dsn,
        dumpDataDir: db.dumpDataDir,
        tables: models
          .filter((model) => live.tables.has(model.table))
          .map((model) => `${MODEL_APP_SCHEMA}.${model.table}`),
      });
      if (!result.ok) {
        const blocked = result.problem ?? "未知原因";
        warnings.push(
          `迁移前自动备份失败，本次未执行 ${executable.length} 条结构变更：${blocked}。` +
            `修好备份能力后重启，或停 serve 后手工执行 modu model migrate --project <目录>。`,
        );
        return { applied: 0, comments: 0, manual, warnings, blocked };
      }
      backup = result.output;
    }
  }

  let applied = 0;
  // DSN（真 PG）用低锁替代语句；PGlite 单写者继续用单条原子语句
  const usePgSql = isPgProjectDb(db);
  for (const step of executable) {
    const statements = usePgSql && step.pgSql ? step.pgSql : [step.sql];
    try {
      for (const sql of statements) await db.exec(sql);
      applied += 1;
    } catch (error) {
      // 预检过了但执行仍失败（并发写入 / 权限等）：单条 ALTER 是原子的，
      // 跳过它继续跑其它步骤，比让 serve 在启动期整条抛错更安全。
      const reason = error instanceof Error ? error.message : String(error);
      manual.push(`${step.sql}  -- 执行失败：${reason}`);
      warnings.push(`迁移步骤执行失败，已跳过（${step.model}）：${reason}`);
    }
  }
  return { applied, comments: await syncComments(), manual, warnings, backup };
}

/**
 * 表/字段说明 → COMMENT（迁移后重新读一次活库：新表/新列必须进快照）。
 * 与结构迁移分开：注释不改结构、不需要备份，失败由调用方决定是否阻塞。
 */
async function applyModelComments(db: ProjectDb, models: ModelSpec[]): Promise<number> {
  const live = await readLiveSchema(db);
  const statements = planModelComments(models, live);
  for (const statement of statements) await db.query(statement.sql);
  return statements.length;
}

/** 只查「模型表里有没有数据」——空库/新表没有可丢的东西，不需要备份 */
async function hasBusinessRows(db: ProjectDb, models: ModelSpec[], live: LiveSchema): Promise<boolean> {
  for (const model of models) {
    if (!live.tables.has(model.table)) continue;
    try {
      const result = await db.query(`select 1 as one from "${MODEL_APP_SCHEMA}"."${model.table}" limit 1`);
      if (result.rows.length > 0) return true;
    } catch {
      // 表刚被并行改掉：按空表处理，后续步骤会自己报错
    }
  }
  return false;
}

/**
 * 预检 safe 步骤的存量前置条件。
 *
 * 返回 `undefined` = 可以执行；返回字符串 = 降级原因（进 manual，不阻塞启动）。
 * 查询本身失败也降级（例如表不存在），因为「执行这条 DDL」只会更糟。
 */
async function preflightProblem(db: ProjectDb, step: MigrationStep, live: LiveSchema): Promise<string | undefined> {
  const check = step.preflight;
  if (!check) return undefined;
  /*
   * 本轮迁移才建的表：存量数据不存在，预检没有意义。
   * 不跳过的话，首次建库会把枚举约束/唯一索引预检判成「查询失败」→ 降级 manual，
   * 表现为「第一次启动表建了但约束没建，第二次启动才补上」。
   */
  if (!live.tables.has(check.table)) return undefined;
  try {
    if (check.kind === "enum") {
      const literals = check.values.map((value) => `'${value.replace(/'/g, "''")}'`).join(", ");
      const result = await db.query<{ count: string }>(
        `select count(*)::text as count from "${MODEL_APP_SCHEMA}"."${check.table}" ` +
          `where "${check.column}" is not null and "${check.column}" not in (${literals})`,
      );
      const count = Number(result.rows[0]?.count ?? 0);
      return count > 0
        ? `列 "${check.column}" 有 ${count} 行不在枚举值 [${check.values.join(" / ")}] 内；` +
            `加约束会失败，先清洗存量数据或把该值加进 enumValues`
        : undefined;
    }
    // PG 唯一索引默认 NULLS DISTINCT：只有「所有列都非空且完全相同」才算冲突
    const nonNull = check.columns.map((column) => `"${column}" is not null`).join(" and ");
    const cols = check.columns.map((column) => `"${column}"`).join(", ");
    const result = await db.query<{ count: string }>(
      `select count(*)::text as count from (` +
        `select 1 from "${MODEL_APP_SCHEMA}"."${check.table}" where ${nonNull} ` +
        `group by ${cols} having count(*) > 1) duplicated`,
    );
    const count = Number(result.rows[0]?.count ?? 0);
    return count > 0
      ? `唯一索引 (${check.columns.join(", ")}) 命中 ${count} 组重复值；先清洗重复数据再重跑迁移`
      : undefined;
  } catch (error) {
    return `预检查询失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/** 校验模型里的表名/列名是否都安全（写表前的最后一道白名单） */
export function assertModelIdentifiers(models: ModelSpec[]): string[] {
  const problems: string[] = [];
  for (const model of models) {
    if (!sanitizeIdentifier(model.table)) problems.push(`模型 ${model.id} 的表名不安全：${model.table}`);
    for (const column of model.columns) {
      if (!sanitizeIdentifier(column.name)) problems.push(`模型 ${model.id} 的列名不安全：${column.name}`);
    }
  }
  return problems;
}
