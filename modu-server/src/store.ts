/**
 * modu-server 的存储层（docs/requirements/server-runtime.md §4；business-logic.md §9）。
 *
 * 双驱动（P0#5）：无 `MODU_PG_DSN` → PGlite（现状：开发/单机/测试）；有 → `pg.Pool`
 * （真 PG）。两者适配同一 `SqlDatabase` 接口（query/transaction/close），**迁移 SQL 与
 * 存储层完全共用**——business-logic.md §9「换真 PG 只改 store.ts」兑现为「换一个适配器」。
 *
 * 事务语义：UnitOfWork 缓冲写操作，commit 时在真事务里统一应用（PGlite `db.transaction` /
 * PG 的 BEGIN..COMMIT on dedicated client）——与内存实现同一原子性保证。
 */
import { PGlite } from "@electric-sql/pglite";
import { assertPgliteDataDirCompatible, pgliteMemoryExtensions } from "./pgliteExt.ts";
import { mkdirSync } from "node:fs";
import { Pool } from "pg";

import { pgDateStringTypes, pgliteDateParsers } from "./sqlTypes.ts";

import type {
  CommandAuditEntry,
  DomainEvent,
  IntegrationCallLog,
} from "@modu/core/logic/types.ts";
import { VersionConflictError, type CommandStore, type SequenceRequest, type UnitOfWork } from "@modu/core/logic/command.ts";
import {
  ResourceError,
  deleteSql,
  deleteWhereSql,
  insertSql,
  normalizeValues,
  resolveTarget,
  updateSql,
  updateWhereSql,
  type TableTarget,
} from "./businessTables.ts";

// ---------------------------------------------------------------- 审计查询（P1）

/** 审计查询条件（全部可选，并列即 AND） */
export interface AuditQuery {
  /** 跨系统串联：一次请求可能级联多条命令 / 跨应用调用 */
  traceId?: string;
  runId?: string;
  command?: string;
  actor?: string;
  status?: CommandAuditEntry["status"];
  source?: CommandAuditEntry["source"];
  /** ISO 时间下界（含） */
  since?: string;
  /** ISO 时间上界（含） */
  until?: string;
  /** 单页条数（1..500，缺省 50） */
  limit?: number;
  /** 偏移（缺省 0） */
  offset?: number;
}

export interface AuditPage {
  entries: CommandAuditEntry[];
  /** 命中总数（分页必需：没有总数就只是截断） */
  total: number;
  limit: number;
  offset: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(parsed, min), max);
}

function rowToAuditEntry(row: Record<string, unknown>): CommandAuditEntry {
  return {
    runId: String(row.run_id ?? ""),
    traceId: row.trace_id === null || row.trace_id === undefined ? undefined : String(row.trace_id),
    command: String(row.command),
    actor: String(row.actor ?? ""),
    source: (row.source as CommandAuditEntry["source"]) ?? "api",
    at: String(row.at ?? ""),
    status: (row.status as CommandAuditEntry["status"]) ?? "ok",
    inputSummary: String(row.input_summary ?? ""),
    slotTimings: (row.slot_timings as CommandAuditEntry["slotTimings"]) ?? {},
    calls: (row.calls as CommandAuditEntry["calls"]) ?? [],
    decision: row.decision as CommandAuditEntry["decision"],
    error: row.error as CommandAuditEntry["error"],
    retryable: Boolean(row.retryable),
  };
}

// ---------------------------------------------------------------- 迁移（双驱动共用同一 SQL）

const MIGRATIONS: string[] = [
  `create table if not exists modu_cmd_entity (
     resource text not null,
     id text not null,
     data jsonb not null,
     version integer not null default 1,
     primary key (resource, id)
   )`,
  `create table if not exists modu_outbox (
     id text primary key,
     name text not null,
     payload jsonb,
     created_at timestamptz not null default now(),
     dispatched integer not null default 0
   )`,
  // outbox 投递语义字段（enterprise-hardening.md §5：至少一次 + 指数退避 + 死信）；
  // add column if not exists 兼容已建库
  `alter table modu_outbox add column if not exists attempts integer not null default 0`,
  `alter table modu_outbox add column if not exists last_error text`,
  `alter table modu_outbox add column if not exists next_attempt_at timestamptz`,
  `alter table modu_outbox add column if not exists dead_letter boolean not null default false`,
  `create table if not exists modu_audit_log (
     id text primary key,
     run_id text,
     trace_id text,
     command text not null,
     actor text,
     source text,
     at timestamptz,
     status text,
     input_summary text,
     slot_timings jsonb,
     calls jsonb,
     decision jsonb,
     error jsonb,
     retryable boolean
   )`,
  // P1 审计查询：traceId 串联 + 过滤/分页所需的列与索引（add column 兼容已建库）
  `alter table modu_audit_log add column if not exists trace_id text`,
  `create index if not exists idx_audit_log_at on modu_audit_log (at desc)`,
  `create index if not exists idx_audit_log_trace on modu_audit_log (trace_id)`,
  `create index if not exists idx_audit_log_command on modu_audit_log (command)`,
  `create index if not exists idx_audit_log_actor on modu_audit_log (actor)`,
  `create table if not exists modu_integration_call_log (
     id text primary key,
     command_run_id text,
     integration_id text,
     args jsonb,
     status text,
     duration_ms integer,
     response jsonb,
     at timestamptz
   )`,
  // ---- server-runtime.md 新增（P0#6 参数表 / §1 凭据 / §3 数据访问日志）----
  // 有限步审批实例（P3 v1）：steps 为 JSON 数组，顺序推进。
  `create table if not exists modu_approval_instance (
     id text primary key,
     approval_id text not null,
     title text not null,
     resource text,
     resource_id text,
     status text not null default 'pending',
     current_step integer not null default 0,
     steps jsonb not null,
     payload jsonb,
     created_by text not null,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now()
   )`,
  `create index if not exists idx_approval_instance_status on modu_approval_instance (status, created_at desc)`,
  // 模型级变更历史（P3 v1）：命令写后快照，按 resource/row_id 查询并算 diff。
  `create table if not exists modu_history (
     id text primary key,
     resource text not null,
     row_id text not null,
     action text not null,
     actor text,
     command text,
     run_id text,
     snapshot jsonb,
     created_at timestamptz not null default now()
   )`,
  `create index if not exists idx_history_row on modu_history (resource, row_id, created_at)`,
  // 站内通知（P3 v1）：modu 自有存储，按 actor 隔离。
  `create table if not exists modu_notification (
     id text primary key,
     actor text not null,
     title text not null,
     body text,
     link text,
     read boolean not null default false,
     created_at timestamptz not null default now()
   )`,
  `create index if not exists idx_notification_actor on modu_notification (actor, created_at desc)`,
  `create table if not exists modu_notification_pref (
     actor text not null,
     kind text not null,
     enabled boolean not null default true,
     updated_at timestamptz not null default now(),
     primary key (actor, kind)
   )`,
  // 记录分享链接（P6）：只存 token 哈希，明文 token 只在创建时返回一次。
  `create table if not exists modu_share_link (
     id text primary key,
     token_hash text not null unique,
     data_source text not null,
     resource text not null,
     record_id text not null,
     created_by text not null,
     created_at timestamptz not null default now(),
     expires_at timestamptz,
     revoked boolean not null default false
   )`,
  // 个人界面偏好（保存视图 v1）：modu 自有存储，绝不下发到业务数据源。
  `create table if not exists modu_pref (
     actor text not null,
     key text not null,
     value jsonb not null,
     updated_at timestamptz not null default now(),
     primary key (actor, key)
   )`,
  `create table if not exists modu_param (
     id text primary key,
     scope text not null,
     scope_key text not null default '',
     key text not null,
     value jsonb not null,
     version integer not null default 1,
     updated_at timestamptz not null default now(),
     updated_by text,
     unique (scope, scope_key, key)
   )`,
  `create table if not exists modu_data_access_log (
     id text primary key,
     at timestamptz not null default now(),
     actor text,
     action text not null,
     ds_id text not null,
     resource text not null,
     allowed boolean not null,
     status_code integer,
     scope jsonb,
     reason text
   )`,
  /*
   * 命令幂等台账（L154 引擎发现 #6）：进程内 idemIndex 在配置热重建 / 重启后清空，
   * 同 ticket 会再次执行（lab-compliance 真机实测两次建号）。台账按幂等键存首次
   * CommandResult：内存查不到时回源，命中按重放返回（结果里带 run_id 可对账）。
   * 主键 = 幂等键（命令名 + 键值 JSON 的哈希形态由执行器拼好传入），天然去重。
   */
  `create table if not exists modu_idempotency (
     idempotency_key text primary key,
     run_id text not null,
     response jsonb not null,
     created_at timestamptz not null default now()
   )`,
  // 凭据自有表（server-runtime.md §1：口令摘要绝不进项目目录/项目文件）
  `create table if not exists modu_auth_credential (
     user_id text primary key,
     password_hash text not null,
     updated_at timestamptz not null default now()
   )`,
  /*
   * 首登强制改口令（P2 接线；判定与标记数据本来就在 core 的 security/password.ts，
   * 缺的只是「谁来写这一列」）。两种写入口径不同：
   *  - 管理员重置口令 → 置 true（他知道新口令，用户必须换掉）
   *  - 用户自助改口令 → 置 false（同一个事务里清标记，故与 password_hash 同一条 update）
   * add column if not exists 兼容已建库（老库这一列不存在，默认 false 正好是「不打扰」）。
   */
  `alter table modu_auth_credential add column if not exists must_change_password boolean not null default false`,
];

// ---------------------------------------------------------------- 双驱动适配

/** PGlite 与 pg.Pool 的最小公共面（UoW 只用这些） */
export interface SqlDatabase {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class PGliteAdapter implements SqlDatabase {
  // Node 24 直跑 TS 只接受可擦除语法——参数属性会语法崩溃（AGENTS.md §2.2 同类坑），用显式字段
  private readonly db: PGlite;

  constructor(db: PGlite) {
    this.db = db;
  }
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
    return this.db.query<T>(sql, params);
  }
  async transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => fn(new PGliteAdapter(tx as unknown as PGlite)));
  }
  async close(): Promise<void> {
    await this.db.close();
  }
}

class PgNodeAdapter implements SqlDatabase {
  private readonly pool: Pool;
  /** false = 池由别人持有（DSN 模式：projectDb 的共享池），close 是 noop */
  private readonly ownsPool: boolean;

  constructor(pool: Pool, ownsPool = true) {
    this.pool = pool;
    this.ownsPool = ownsPool;
  }
  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
    const result = await this.pool.query(sql, params);
    return { rows: result.rows as T[] };
  }
  /** 专用 client 上 BEGIN..COMMIT/ROLLBACK（pg.Pool 无事务回调，手工管理） */
  async transaction<T>(fn: (tx: SqlDatabase) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx: SqlDatabase = {
        query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const result = await client.query(sql, params);
          return { rows: result.rows as R[] };
        },
        transaction: async () => {
          throw new Error("事务内不允许嵌套事务");
        },
        close: async () => {},
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async close(): Promise<void> {
    if (!this.ownsPool) return;
    await this.pool.end();
  }
}

export interface ServerDbOptions {
  /** PGlite 数据目录；缺省内存库（:memory:） */
  dataDir?: string;
  /** 真 PG DSN（server-runtime.md §4）；设置时走 pg.Pool，SQL 与迁移完全共用 */
  dsn?: string;
  /**
   * B1 single 布局：调用方已开好的共享 PGlite 实例（一实例三段逻辑 schema）。
   * 给出时忽略 dataDir/dsn，适配器只包一层；实例生命周期归调用方（logicService 装配段）。
   */
  pglite?: PGlite;
  /**
   * true = **不回落** `MODU_PG_DSN`（显式用本地 dataDir）。
   * IAM db 数据源在「dsnRef 缺省 = 本地骨架库」时必须这样：否则环境里恰好导出了
   * `MODU_PG_DSN` 就会把 CLI/工具悄悄连到另一个库，读写的不是 serve 那一份授权。
   */
  ignoreEnvDsn?: boolean;
}

/**
 * 打开骨架库（裸表名 `modu_cmd_*`/`modu_sys_*`/`modu_outbox`…，落驱动库的 public schema）。
 *
 * `sharedPool`（DSN 模式）：骨架库与项目库同库同池——logicService 先用 projectDb.ts 的预算
 * 建 `pg.Pool`，再传进来；此时适配器不拥有池（close 是 noop，池的生命周期归 projectDb），
 * 迁移照常在这份连接上跑。
 */
export async function openServerDb(options: ServerDbOptions = {}, sharedPool?: Pool): Promise<SqlDatabase> {
  const db = await openRawDb(options, sharedPool);
  for (const sql of MIGRATIONS) {
    await db.query(sql);
  }
  return db;
}

/**
 * 只开连接、**不跑骨架迁移**的库句柄（IAM db 数据源专用，docs/requirements/iam-dual-source.md §3）。
 *
 * 为什么单开一个入口：`modu_iam_state` 是 IAM 自己的表，DSN 指向的外部库不该被
 * 顺手塞进 `modu_cmd_*` 一整族骨架表。语义与 `openServerDb` 的适配器选择完全一致
 * （PGlite / pg.Pool 双驱动），差别只在「不跑 MIGRATIONS」。
 */
export async function openRawDb(options: ServerDbOptions = {}, sharedPool?: Pool): Promise<SqlDatabase> {
  // B1 single 布局：共享 PGlite 实例优先（一实例三段），适配器只包一层、不拥有实例
  if (options.pglite) return new PGliteAdapter(options.pglite);
  // DSN 判定与 openServerDb 同序：显式 options.dsn 优先，其次环境变量，否则 PGlite；
  // ignoreEnvDsn 显式关掉环境回落（IAM 本地 dataDir 形态靠它保证「读写的就是本地那份」）
  const dsn = options.dsn ?? (options.ignoreEnvDsn ? undefined : process.env.MODU_PG_DSN);
  if (!sharedPool && !dsn && options.dataDir) {
    // PGlite 只建最末一级目录，父目录（`.modu/.data`）不存在会 ENOENT（与 apps.ts 的既有注记同源）
    mkdirSync(options.dataDir, { recursive: true });
  }
  if (!sharedPool && !dsn) assertPgliteDataDirCompatible(options.dataDir);
  return sharedPool
    ? new PgNodeAdapter(sharedPool, false)
    : dsn
      ? new PgNodeAdapter(new Pool({ connectionString: dsn, max: 10, types: pgDateStringTypes() }))
      : new PGliteAdapter(await PGlite.create({ dataDir: options.dataDir, parsers: pgliteDateParsers, extensions: pgliteMemoryExtensions() }));
}

// ---------------------------------------------------------------- 存取

export class PgliteCommandStore implements CommandStore {
  private readonly db: SqlDatabase;
  /**
   * 业务表（modu_app.*）索引与所在库。
   *
   * 为什么 store 也要知道：命令的 `from` 步骤（beforeLoad 受控读 / validate 跨行约束）
   * 走的是 store.load/query。如果这里只认 modu_cmd_entity，那么「读授权单」「读监测名单」
   * 这类 **先读真表再决定** 的流程永远读到空——表现为闸门/授权静默失效。
   * 由 `attachProject()` 在模型迁移后接上（构造时表还没建出来）。
   */
  private tables: Map<string, TableTarget> | undefined;
  private projectDb: SqlDatabase | undefined;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  /** 接上项目库（模型迁移完成后调用一次） */
  attachProject(tables: Map<string, TableTarget>, projectDb: SqlDatabase): void {
    this.tables = tables;
    this.projectDb = projectDb;
  }

  /**
   * 该 resource 是否读真实业务表（B1 段路由）：只有 app 段（`modu_app.*`）进业务表路由；
   * sys（`modu_sys_*` / public 管理面）与 rt（`modu_rt` 段）资源走骨架侧路径——它们不是
   * 数据代理/命令 from 的业务读面，段边界由 pgliteQuery.parseResource 白名单显式守卫。
   */
  private realTableOf(resource: string): TableTarget | undefined {
    if (!this.tables || !this.projectDb || !resource.startsWith("modu_app.")) return undefined;
    return resolveTarget(this.tables, resource);
  }

  async load(resource: string, id: string): Promise<Record<string, unknown> | undefined> {
    const target = this.realTableOf(resource);
    if (target) {
      const result = await (this.projectDb as SqlDatabase).query<Record<string, unknown>>(
        `select * from "${target.schema}"."${target.table}" where id = $1`,
        [id],
      );
      return result.rows[0];
    }
    const result = await this.db.query<{ data: Record<string, unknown>; version: number }>(
      "select data, version from modu_cmd_entity where resource = $1 and id = $2",
      [resource, id],
    );
    const row = result.rows[0];
    // version 合并进行数据：beforeLoad 受控读可把它带进绑定（ifVersion: "$entity.version"）
    return row === undefined ? undefined : { ...row.data, version: row.version };
  }

  async query(resource: string, filter: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const keys = Object.keys(filter);
    if (keys.length === 0) return [];

    const target = this.realTableOf(resource);
    if (target) {
      // 真表：等值过滤（与内存实现的语义一致：filter 全部 AND）
      const clauses = keys.map((key, index) => `"${key}" = $${index + 1}`);
      const params = keys.map((key) => filter[key] ?? null);
      const result = await (this.projectDb as SqlDatabase).query<Record<string, unknown>>(
        `select * from "${target.schema}"."${target.table}" where ${clauses.join(" and ")}`,
        params,
      );
      return result.rows;
    }

    const conditions = keys.map((_, index) => `data->>$${index + 2} = $${index + 2 + keys.length}`);
    const values = [...keys, ...keys.map((key) => String(filter[key]))];
    const result = await this.db.query<{ data: Record<string, unknown>; version: number }>(
      `select data, version from modu_cmd_entity where resource = $1 and ${conditions.join(" and ")}`,
      [resource, ...values],
    );
    return result.rows.map((row) => ({ ...row.data, version: row.version }));
  }

  /** 审批实例（P3 v1） */
  async createApproval(input: { approvalId: string; title: string; resource?: string; resourceId?: string; steps: unknown[]; payload?: unknown; createdBy: string }): Promise<{ id: string }> {
    const id = globalThis.crypto.randomUUID();
    await this.db.query(
      `insert into modu_approval_instance (id, approval_id, title, resource, resource_id, steps, payload, created_by)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
      [id, input.approvalId, input.title, input.resource ?? null, input.resourceId ?? null, JSON.stringify(input.steps), JSON.stringify(input.payload ?? null), input.createdBy],
    );
    return { id };
  }

  async getApproval(id: string): Promise<Record<string, unknown> | undefined> {
    const result = await this.db.query<Record<string, unknown>>("select * from modu_approval_instance where id = $1", [id]);
    return result.rows[0];
  }

  async listApprovals(limit = 100): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query<Record<string, unknown>>(
      "select * from modu_approval_instance order by created_at desc limit $1",
      [Math.min(Math.max(limit, 1), 200)],
    );
    return result.rows;
  }

  /** 同一定义 + 同一资源进行中的审批实例（approval G2 去重用；没有则返回 undefined） */
  async findActiveApproval(approvalId: string, resourceId: string): Promise<Record<string, unknown> | undefined> {
    if (!resourceId) return undefined;
    const result = await this.db.query<Record<string, unknown>>(
      "select * from modu_approval_instance where approval_id = $1 and resource_id = $2 and status = 'pending' order by created_at desc limit 1",
      [approvalId, resourceId],
    );
    return result.rows[0];
  }

  /** CAS：只有仍停在 expectedStep 且 pending 时推进；返回 false = 并发已被别人改过 */
  async updateApprovalIfPending(id: string, expectedStep: number, patch: { status?: string; currentStep?: number; steps?: unknown[] }): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `update modu_approval_instance
          set status = coalesce($3, status),
              current_step = coalesce($4, current_step),
              steps = coalesce($5::jsonb, steps),
              updated_at = now()
        where id = $1 and status = 'pending' and current_step = $2
        returning id`,
      [id, expectedStep, patch.status ?? null, patch.currentStep ?? null, patch.steps !== undefined ? JSON.stringify(patch.steps) : null],
    );
    return result.rows.length > 0;
  }

  async updateApproval(id: string, patch: { status?: string; currentStep?: number; steps?: unknown[] }): Promise<void> {
    const sets: string[] = ["updated_at = now()"];
    const params: unknown[] = [id];
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.currentStep !== undefined) {
      params.push(patch.currentStep);
      sets.push(`current_step = $${params.length}`);
    }
    if (patch.steps !== undefined) {
      params.push(JSON.stringify(patch.steps));
      sets.push(`steps = $${params.length}::jsonb`);
    }
    await this.db.query(`update modu_approval_instance set ${sets.join(", ")} where id = $1`, params);
  }

  /** 进程内事件（P3 审批回调）：与命令事件共用 outbox 的重试/死信语义 */
  async enqueueOutbox(events: Array<{ name: string; payload?: unknown }>): Promise<void> {
    for (const event of events) {
      await this.db.query(
        "insert into modu_outbox (id, name, payload) values ($1, $2, $3::jsonb)",
        [globalThis.crypto.randomUUID(), event.name, JSON.stringify(event.payload ?? null)],
      );
    }
  }

  /** 写一条变更历史（命令提交后调用；snapshot 是写后行） */
  async writeHistory(input: { resource: string; rowId: string; action: string; actor: string; command: string; runId: string; snapshot: unknown }): Promise<void> {
    await this.db.query(
      `insert into modu_history (id, resource, row_id, action, actor, command, run_id, snapshot)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [globalThis.crypto.randomUUID(), input.resource, input.rowId, input.action, input.actor, input.command, input.runId, JSON.stringify(input.snapshot ?? null)],
    );
  }

  async createShareLink(input: { tokenHash: string; dataSource: string; resource: string; recordId: string; createdBy: string; expiresAt?: string }): Promise<{ id: string; createdAt: string }> {
    const id = globalThis.crypto.randomUUID();
    await this.db.query(
      `insert into modu_share_link (id, token_hash, data_source, resource, record_id, created_by, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, input.tokenHash, input.dataSource, input.resource, input.recordId, input.createdBy, input.expiresAt ?? null],
    );
    return { id, createdAt: new Date().toISOString() };
  }

  async findShareLink(tokenHash: string): Promise<Record<string, unknown> | undefined> {
    const result = await this.db.query<Record<string, unknown>>(
      "select id, data_source, resource, record_id, created_by, created_at, expires_at, revoked from modu_share_link where token_hash = $1",
      [tokenHash],
    );
    return result.rows[0];
  }

  async revokeShareLink(id: string, actor: string): Promise<boolean> {
    const result = await this.db.query(
      "update modu_share_link set revoked = true where id = $1 and created_by = $2 and revoked = false",
      [id, actor],
    );
    return (result as unknown as { rowCount?: number }).rowCount !== 0;
  }

  /** 导出历史（归档用）：截止时间之前，按时间升序，最多 10000 行。 */
  async exportHistory(before: string, limit = 10_000): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query<Record<string, unknown>>(
      "select id, resource, row_id, action, actor, command, run_id, snapshot, created_at from modu_history where created_at < $1 order by created_at asc limit $2",
      [before, Math.min(Math.max(limit, 1), 10_000)],
    );
    return result.rows;
  }

  /** 清理截止时间之前的历史（保留期）；返回删除行数。 */
  async pruneHistory(before: string): Promise<number> {
    const result = await this.db.query("delete from modu_history where created_at < $1", [before]);
    return (result as unknown as { rowCount?: number }).rowCount ?? 0;
  }

  async listHistory(resource: string, rowId: string, limit = 100): Promise<Array<Record<string, unknown>>> {
    const result = await this.db.query<Record<string, unknown>>(
      "select id, resource, row_id, action, actor, command, run_id, snapshot, created_at from modu_history where resource = $1 and row_id = $2 order by created_at asc limit $3",
      [resource, rowId, Math.min(Math.max(limit, 1), 500)],
    );
    return result.rows;
  }

  /** 写一条站内通知（P3 v1） */
  async notificationPrefs(actor: string): Promise<Record<string, boolean>> {
    const result = await this.db.query<{ kind: string; enabled: boolean }>("select kind, enabled from modu_notification_pref where actor = $1", [actor]);
    return Object.fromEntries(result.rows.map((row) => [row.kind, row.enabled]));
  }

  async setNotificationPref(actor: string, kind: string, enabled: boolean): Promise<void> {
    await this.db.query(
      `insert into modu_notification_pref (actor, kind, enabled, updated_at) values ($1, $2, $3, now())
       on conflict (actor, kind) do update set enabled = excluded.enabled, updated_at = now()`,
      [actor, kind, enabled],
    );
  }

  async createNotification(input: { actor: string; title: string; body?: string; link?: string; kind?: string }): Promise<{ id: string; createdAt: string; skipped?: boolean }> {
    if (input.kind) {
      const prefs = await this.notificationPrefs(input.actor);
      if (prefs[input.kind] === false) return { id: "", createdAt: new Date().toISOString(), skipped: true };
    }
    const id = globalThis.crypto.randomUUID();
    await this.db.query(
      `insert into modu_notification (id, actor, title, body, link)
       values ($1, $2, $3, $4, $5)`,
      [id, input.actor, input.title, input.body ?? null, input.link ?? null],
    );
    return { id, createdAt: new Date().toISOString() };
  }

  async listNotifications(actor: string, options: { unreadOnly?: boolean; limit?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const result = await this.db.query<Record<string, unknown>>(
      `select id, actor, title, body, link, read, created_at
       from modu_notification where actor = $1${options.unreadOnly ? " and read = false" : ""}
       order by created_at desc limit $2`,
      [actor, limit],
    );
    return result.rows;
  }

  async unreadNotificationCount(actor: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      "select count(*)::text as count from modu_notification where actor = $1 and read = false",
      [actor],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async markNotificationRead(actor: string, id: string): Promise<boolean> {
    const result = await this.db.query("update modu_notification set read = true where actor = $1 and id = $2", [actor, id]);
    return (result as unknown as { rowCount?: number }).rowCount !== 0;
  }

  async markAllNotificationsRead(actor: string): Promise<void> {
    await this.db.query("update modu_notification set read = true where actor = $1 and read = false", [actor]);
  }

  /** 读个人界面偏好（actor + key；不存在返回 undefined） */
  async loadPref(actor: string, key: string): Promise<unknown | undefined> {
    const result = await this.db.query<{ value: unknown }>(
      "select value from modu_pref where actor = $1 and key = $2",
      [actor, key],
    );
    return result.rows[0]?.value;
  }

  /** 写个人界面偏好（同 actor+key 覆盖） */
  async savePref(actor: string, key: string, value: unknown): Promise<void> {
    await this.db.query(
      `insert into modu_pref (actor, key, value, updated_at)
       values ($1, $2, $3::jsonb, now())
       on conflict (actor, key) do update set value = excluded.value, updated_at = now()`,
      [actor, key, JSON.stringify(value ?? null)],
    );
  }

  async nextId(resource: string): Promise<string> {
    // 递增序（PGlite 单进程内自增；真 PG 换 sequence/编号服务）
    const result = await this.db.query<{ count: string }>(
      "select count(*)::text as count from modu_cmd_entity where resource = $1",
      [resource],
    );
    return `${resource}-${Number(result.rows[0]?.count ?? 0) + 1}`;
  }

  /**
   * 命令幂等台账（L154 引擎发现 #6）：进程内 idemIndex 的持久化后端。
   * get 未命中返回 undefined（当没命中处理——fail-open 到执行，业务侧由唯一约束兜底）；
   * set 用 on conflict do update（同键重放覆盖为首次结果——重放结果是幂等的）。
   * 行增长随业务写入线性增长，清理归 history prune 通道（follow-up 登记）。
   */
  async getIdempotency(key: string): Promise<Record<string, unknown> | undefined> {
    const result = await this.db.query<{ response: Record<string, unknown> }>(
      "select response from modu_idempotency where idempotency_key = $1",
      [key],
    );
    return result.rows[0]?.response;
  }

  async setIdempotency(key: string, response: Record<string, unknown>, runId: string): Promise<void> {
    await this.db.query(
      `insert into modu_idempotency (idempotency_key, run_id, response)
       values ($1, $2, $3::jsonb)
       on conflict (idempotency_key) do update set response = excluded.response, run_id = excluded.run_id`,
      [key, runId, JSON.stringify(response)],
    );
  }

  /** 命令执行后的审计落库（在事务外——审计是「发生了什么」的记录，不是业务数据） */
  async writeAudit(entry: CommandAuditEntry): Promise<void> {
    /*
     * 一次执行可能有**两条**审计：事务内的 ok + afterCommit 失败追加的 failed
     * （command.ts：「提交后失败不回滚，落失败审计并可重试」）。
     * 主键不能直接用 runId——那样第二条会被 `on conflict do nothing` **静默吞掉**，
     * 结果就是「提交后的副作用（打印/投递）失败永远查不到，命令还报成功」。
     * 因此主键 = runId + 状态：同一 run 的不同结局各留一条，重试同状态仍幂等。
     */
    await this.db.query(
      `insert into modu_audit_log
         (id, run_id, trace_id, command, actor, source, at, status, input_summary, slot_timings, calls, decision, error, retryable)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       on conflict (id) do nothing`,
      [
        `${entry.runId}:${entry.status}`,
        entry.runId,
        entry.traceId ?? null,
        entry.command,
        entry.actor,
        entry.source,
        entry.at,
        entry.status,
        entry.inputSummary,
        JSON.stringify(entry.slotTimings),
        JSON.stringify(entry.calls),
        entry.decision ? JSON.stringify(entry.decision) : null,
        entry.error ? JSON.stringify(entry.error) : null,
        entry.retryable ?? false,
      ],
    );
  }

  /** 调用快照落库（§3.4.10 决策六：回放与对账的唯一证据） */
  async writeCallLogs(runId: string, calls: IntegrationCallLog[]): Promise<void> {
    for (const call of calls) {
      await this.db.query(
        `insert into modu_integration_call_log
           (id, command_run_id, integration_id, args, status, duration_ms, response, at)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (id) do nothing`,
        [call.id, runId, call.integrationId, JSON.stringify(call.args), call.status, call.durationMs, JSON.stringify(call.response), call.at],
      );
    }
  }

  /**
   * 审计查询（P1）：过滤 + 分页 + 按 traceId 串联。
   *
   * 为什么不是「再来个 list(limit)」：limit 只能「看最近的」，排障要的是
   * 「把某个 traceId 经过的全部命令按时间串起来」以及「某人在某段时间失败的命令」。
   * 因此查询条件**并列可选**，且返回总数——分页没有总数就只是截断。
   */
  async queryAudit(options: AuditQuery = {}): Promise<AuditPage> {
    const limit = clampInt(options.limit, 50, 1, 500);
    const offset = clampInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown): void => {
      params.push(value);
      where.push(sql.replace("$?", `$${params.length}`));
    };
    if (options.traceId) add("trace_id = $?", options.traceId);
    if (options.runId) add("run_id = $?", options.runId);
    if (options.command) add("command = $?", options.command);
    if (options.actor) add("actor = $?", options.actor);
    if (options.status) add("status = $?", options.status);
    if (options.source) add("source = $?", options.source);
    if (options.since) add("at >= $?", options.since);
    if (options.until) add("at <= $?", options.until);
    const clause = where.length > 0 ? ` where ${where.join(" and ")}` : "";
    const countResult = await this.db.query<{ count: string }>(
      `select count(*)::text as count from modu_audit_log${clause}`,
      params,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);
    const result = await this.db.query<Record<string, unknown>>(
      `select * from modu_audit_log${clause} order by at desc, id desc limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { entries: result.rows.map(rowToAuditEntry), total, limit, offset };
  }

  async listAudit(limit = 50): Promise<CommandAuditEntry[]> {
    return (await this.queryAudit({ limit })).entries;
  }

  async listOutbox(limit = 50): Promise<DomainEvent[]> {
    const result = await this.db.query<Record<string, unknown>>(
      "select * from modu_outbox where dispatched = 0 order by created_at desc limit $1",
      [limit],
    );
    return result.rows.map((row) => ({ name: String(row.name), payload: row.payload as Record<string, unknown> }));
  }

  // ---- 数据访问日志（server-runtime.md §3：代理读写的审计）----

  async writeDataAccessLog(entry: {
    actor?: string;
    action: string;
    dsId: string;
    resource: string;
    allowed: boolean;
    statusCode?: number;
    scope?: unknown;
    reason?: string;
  }): Promise<void> {
    await this.db.query(
      `insert into modu_data_access_log (id, actor, action, ds_id, resource, allowed, status_code, scope, reason)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [crypto.randomUUID(), entry.actor ?? null, entry.action, entry.dsId, entry.resource, entry.allowed, entry.statusCode ?? null, entry.scope ? JSON.stringify(entry.scope) : null, entry.reason ?? null],
    );
  }

  async listDataAccessLog(limit = 50): Promise<unknown[]> {
    const result = await this.db.query("select * from modu_data_access_log order by at desc limit $1", [limit]);
    return result.rows;
  }
}

/** 事务：缓冲写操作，commit 时在真事务里统一应用（失败自动回滚） */
export class PgliteUnitOfWork implements UnitOfWork {
  private readonly ops: Array<{ kind: "insert" | "update" | "delete" | "deleteWhere" | "updateWhere"; resource: string; id?: string; values?: Record<string, unknown>; filter?: Record<string, unknown>; expectedVersion?: number }> = [];
  private readonly events: DomainEvent[] = [];
  private finished = false;

  private readonly db: SqlDatabase;
  private readonly store: PgliteCommandStore;
  /**
   * 已建模业务表的索引（`modu_app.<table>` → 列集合）。给出时，命中索引的 resource
   * **写真实业务表**；未命中（modu_cmd_entity/modu_param 等骨架资源）继续走通用表。
   * 不给 = 全部走通用表（老行为，浏览器/测试路径不受影响）。
   */
  private readonly tables: Map<string, TableTarget> | undefined;
  /**
   * 业务表（modu_app.*）所在的库。缺省 = 骨架库本身（单库形态，测试用）。
   * 多库形态下：业务表走 projectDb，骨架表（audit/param/outbox）仍走骨架库。
   */
  private readonly projectDb: SqlDatabase | undefined;

  constructor(db: SqlDatabase, store: PgliteCommandStore, tables?: Map<string, TableTarget>, projectDb?: SqlDatabase) {
    this.db = db;
    this.store = store;
    this.tables = tables;
    this.projectDb = projectDb;
  }

  /**
   * 该 resource 是否写真实业务表（B1 段路由）：app 段（`modu_app.*`）进业务表；
   * sys/rt 段资源（`modu_rt.*` 等）不是 persist 合法目标面——落骨架 `modu_cmd_entity`
   * 的既有路径保持不变，段边界显式化见 realTableOf 注记与 parseResource 白名单。
   */
  private targetOf(resource: string): TableTarget | undefined {
    if (!this.tables) return undefined;
    // modu_app.<table> 未建模要显式报错（不回落骨架表）；模型 id 是别名（buildTableIndex 已收录）
    if (resource.startsWith("modu_app.")) return resolveTarget(this.tables, resource);
    return this.tables.get(resource);
  }

  async begin(): Promise<void> {}

  /**
   * 同一条命令里对**同一骨架资源**多次 insert 时，`nextId`（count+1）会算出同一个号——
   * 两行在 commit 时撞成 upsert。这里按 UoW 内已分配的号递增，保证一次事务内唯一；
   * 业务表用 uuid，不走这条。
   */
  private readonly skeletonIds = new Map<string, number>();
  private async allocateSkeletonId(resource: string): Promise<string> {
    const probe = Number((await this.store.nextId(resource)).split("-").pop());
    const next = Math.max(Number.isFinite(probe) ? probe : 1, (this.skeletonIds.get(resource) ?? 0) + 1);
    this.skeletonIds.set(resource, next);
    return `${resource}-${next}`;
  }

  async insert(resource: string, values: Record<string, unknown>): Promise<{ id: string }> {
    /*
     * 主键在**调用时**生成（不是 commit 时）：`insert` 步骤的 `into` 要把它交给后续
     * `insertMany` 当子行外键。业务表用 uuid（与 commit 里原来那套一致），骨架资源沿用递增编号。
     */
    const id = String(
      values.id ?? (this.targetOf(resource) ? crypto.randomUUID() : await this.allocateSkeletonId(resource)),
    );
    this.ops.push({ kind: "insert", resource, id, values });
    return { id };
  }

  async update(resource: string, id: string, values: Record<string, unknown>, expectedVersion?: number): Promise<void> {
    this.ops.push({ kind: "update", resource, id, values, expectedVersion });
  }

  async delete(resource: string, id: string): Promise<void> {
    this.ops.push({ kind: "delete", resource, id });
  }

  /** 按等值条件删除（batch.reset）；@latest 由调用方先解析成具体值 */
  async deleteWhere(resource: string, filter: Record<string, unknown>): Promise<void> {
    this.ops.push({ kind: "deleteWhere", resource, filter });
  }

  /**
   * 按业务键更新（persist.update 的 `where` 形态）。
   *
   * 命中行数在 commit 时才知道（写操作是缓冲的），所以这里返回 0 只是占位；
   * 「0 行」的判定放在 commit：`update ... returning id` 拿不到行就抛
   * `STEP_UPDATE_NO_MATCH`，整条命令回滚。缓冲 + 延迟判定换来的是
   * 「业务表与骨架表同一个事务」，比提前查一次（多一次往返、且与写不同快照）更可靠。
   */
  async updateWhere(resource: string, filter: Record<string, unknown>, values: Record<string, unknown>): Promise<number> {
    this.ops.push({ kind: "updateWhere", resource, filter, values });
    return 0;
  }

  async enqueue(events: DomainEvent[]): Promise<void> {
    this.events.push(...events);
  }

  /**
   * 原子发号（`persist` 的 `kind:"sequence"`）。
   *
   * 一条语句做完全部事：没有则建（`last_value = start`）、有则在旧值上 +1、`returning`
   * 回读新值。并发裁决交给数据库——PG 对 `ON CONFLICT DO UPDATE` 命中的那行持行锁，
   * 第二个事务会阻塞到第一个提交后再读新值，因此两个请求拿到的是**相邻但不同**的号。
   * 这正是「不能用 read → compute → write 三段拼」的原因：三段之间没有任何锁。
   *
   * 为什么不经 `this.ops` 缓冲：发号结果是后续 persist 步骤的入参（要写进单据号列），
   * 必须在 `commit()` 之前就有值。代价是它落在业务事务之外、**不可回滚**——命令后续
   * 失败时该号已消耗（跳号）。这是编号系统必须接受的取舍：跳号无人受损，重号两张单据
   * 争一个编号。原型口径「已占用号码（含作废单据）永不复用」也正是这个意思。
   */
  async allocateSequence(request: SequenceRequest): Promise<number> {
    const target = this.targetOf(request.resource);
    if (!target) {
      throw new ResourceError(
        "SEQUENCE_RESOURCE_NOT_MODELED",
        `发号计数器 ${request.resource} 不是已建模的业务表——先在 .modu/models.json 声明（含唯一键列 ${request.keyColumn}）`,
      );
    }
    if (!target.columns.has(request.keyColumn)) {
      throw new ResourceError("SEQUENCE_COLUMN_MISSING", `${request.resource} 没有 ${request.keyColumn} 列（发号键列）`);
    }
    if (!target.columns.has(request.valueColumn)) {
      throw new ResourceError("SEQUENCE_COLUMN_MISSING", `${request.resource} 没有 ${request.valueColumn} 列（发号值列）`);
    }
    const relation = `"${target.schema}"."${target.table}"`;
    const key = `"${request.keyColumn}"`;
    const value = `"${request.valueColumn}"`;
    const start = Number.isFinite(request.start) ? Math.trunc(request.start) : 1;
    /*
     * 唯一约束是这个方案的**前提**：`on conflict (counter_key)` 依赖它。模型里
     * counter_key 没有 unique 时 PG 会直接报「no unique or exclusion constraint」，
     * 而不是悄悄退化成两个桶——错误暴露在建表期，不必等到并发跑出重号才发现。
     */
    const result = await (this.projectDb ?? this.db).query<{ value: unknown }>(
      `insert into ${relation} ("id", ${key}, ${value})
       values ($1, $2, $3)
       on conflict (${key}) do update set ${value} = ${relation}.${value} + 1
       returning ${value} as value`,
      [crypto.randomUUID(), request.key, start],
    );
    const raw = result.rows[0]?.value;
    const seq = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(seq)) {
      throw new Error(`发号回读失败：${request.resource} key=${request.key} 返回 ${String(raw)}`);
    }
    return seq;
  }

  /**
   * 提交：**先业务表、再骨架表**。
   *
   * 单库形态（projectDb 缺省）：一切在 this.db 的同一个事务里（老行为，原子性最强）。
   * 双库形态（projectDb 给出）：PGlite 之间没有跨库事务，只能分两段提交，且把业务表放在
   * 前面——业务表失败则骨架表（审计/台账）不写，避免「台账说有、数据没落」；反过来
   * 骨架表失败时业务数据已落，通过抛错让人看见（审计失败应当暴露，不该吞）。
   */
  async commit(): Promise<void> {
    if (this.finished) throw new Error("事务已结束（一次命令一个事务）");
    this.finished = true;
    if (this.projectDb) {
      await this.commitSplit();
      return;
    }
    await this.db.transaction(async (tx) => {
      for (const op of this.ops) {
        const target = this.targetOf(op.resource);
        if (op.kind === "insert") {
          const id = String(op.id ?? op.values?.id ?? crypto.randomUUID());
          if (target) {
            const record = normalizeValues(target, op.values ?? {});
            const { sql, params } = insertSql(target, record, id);
            await tx.query(sql, params);
            continue;
          }
          await tx.query(
            `insert into modu_cmd_entity (resource, id, data, version)
             values ($1, $2, $3::jsonb, 1)
             on conflict (resource, id) do update set data = $3::jsonb, version = modu_cmd_entity.version + 1`,
            [op.resource, id, JSON.stringify({ id, ...op.values })],
          );
          continue;
        }
        if (target) {
          if (op.kind === "deleteWhere") {
            const { sql, params } = deleteWhereSql(target, op.filter ?? {});
            await tx.query(sql, params);
            continue;
          }
          if (op.kind === "updateWhere") {
            const { sql, params } = updateWhereSql(target, op.filter ?? {}, op.values ?? {});
            const result = await tx.query<{ id: string }>(`${sql} returning id`, params);
            // 0 行 = 条件没命中：失败闭合，不让「以为改了其实没改」悄悄落地
            if (result.rows.length === 0) {
              throw { code: "STEP_UPDATE_NO_MATCH", message: `${op.resource} 按 ${JSON.stringify(op.filter)} 没有命中任何行` };
            }
            continue;
          }
          if (op.kind === "update") {
            const record = normalizeValues(target, op.values ?? {});
            const { sql, params } = updateSql(target, String(op.id), record);
            const result = await tx.query<{ id: string }>(`${sql} returning id`, params);
            if (result.rows.length === 0) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
          } else {
            const { sql, params } = deleteSql(target, String(op.id));
            await tx.query(sql, params);
          }
          continue;
        }
        if (op.kind === "deleteWhere") {
          const entries = Object.entries(op.filter ?? {});
          if (entries.length === 0) throw new Error("deleteWhere 需要至少一个过滤条件");
          const conditions = entries.map((_, index) => `data->>$${index + 2} = $${index + 2 + entries.length}`);
          await tx.query(
            `delete from modu_cmd_entity where resource = $1 and ${conditions.join(" and ")}`,
            [op.resource, ...entries.map(([key]) => key), ...entries.map(([, value]) => String(value))],
          );
          continue;
        }
        if (op.kind === "updateWhere") {
          // 骨架资源（modu_cmd_entity）也按业务键改：条件走 data->> 等值比较
          const entries = Object.entries(op.filter ?? {});
          if (entries.length === 0) throw new Error("updateWhere 需要至少一个过滤条件");
          const conds = entries.map((_, index) => `data->>$${index + 3} = $${index + 3 + entries.length}`);
          const result = await tx.query<{ id: string }>(
            `update modu_cmd_entity
               set data = data || $2::jsonb, version = version + 1
             where resource = $1 and ${conds.join(" and ")}
             returning id`,
            [
              op.resource,
              JSON.stringify(op.values ?? {}),
              ...entries.map(([key]) => key),
              ...entries.map(([, value]) => String(value)),
            ],
          );
          if (result.rows.length === 0) {
            throw { code: "STEP_UPDATE_NO_MATCH", message: `${op.resource} 按 ${JSON.stringify(op.filter)} 没有命中任何行` };
          }
          continue;
        }
        if (op.kind === "update") {
          // 乐观锁 CAS（enterprise-hardening.md §2）：expectedVersion 给出 → where version = $n；
          // 0 行时区分「不存在」与「版本冲突」——冲突是可读业务错误（VERSION_CONFLICT），不是异常
          const cas = op.expectedVersion !== undefined;
          const result = await tx.query<{ id: string }>(
            `update modu_cmd_entity
               set data = data || $3::jsonb, version = version + 1
             where resource = $1 and id = $2${cas ? " and version = $4" : ""}
             returning id`,
            cas
              ? [op.resource, String(op.id), JSON.stringify(op.values ?? {}), op.expectedVersion]
              : [op.resource, String(op.id), JSON.stringify(op.values ?? {})],
          );
          if (result.rows.length === 0) {
            if (!cas) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
            const current = await tx.query<{ version: number }>(
              "select version from modu_cmd_entity where resource = $1 and id = $2",
              [op.resource, String(op.id)],
            );
            if (current.rows.length === 0) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
            throw new VersionConflictError(
              op.resource,
              String(op.id),
              op.expectedVersion as number,
              Number(current.rows[0]!.version),
            );
          }
        } else {
          await tx.query("delete from modu_cmd_entity where resource = $1 and id = $2", [op.resource, String(op.id)]);
        }
      }
      for (const event of this.events) {
        await tx.query(
          "insert into modu_outbox (id, name, payload) values ($1, $2, $3::jsonb)",
          [crypto.randomUUID(), event.name, JSON.stringify(event.payload ?? {})],
        );
      }
    });
  }

  /** 双库提交：业务表一段、骨架表一段 */
  private async commitSplit(): Promise<void> {
    const business = this.ops.filter((op) => this.targetOf(op.resource) !== undefined);
    const skeleton = this.ops.filter((op) => this.targetOf(op.resource) === undefined);

    // ① 业务表（项目库）
    if (business.length > 0) {
      await (this.projectDb as SqlDatabase).transaction(async (tx) => {
        for (const op of business) {
          const target = this.targetOf(op.resource) as TableTarget;
          if (op.kind === "insert") {
            const id = String(op.id ?? op.values?.id ?? crypto.randomUUID());
            const { sql, params } = insertSql(target, normalizeValues(target, op.values ?? {}), id);
            await tx.query(sql, params);
            continue;
          }
          if (op.kind === "deleteWhere") {
            const { sql, params } = deleteWhereSql(target, op.filter ?? {});
            await tx.query(sql, params);
            continue;
          }
          if (op.kind === "updateWhere") {
            const { sql, params } = updateWhereSql(target, op.filter ?? {}, op.values ?? {});
            const result = await tx.query<{ id: string }>(`${sql} returning id`, params);
            if (result.rows.length === 0) {
              throw { code: "STEP_UPDATE_NO_MATCH", message: `${op.resource} 按 ${JSON.stringify(op.filter)} 没有命中任何行` };
            }
            continue;
          }
          if (op.kind === "update") {
            const { sql, params } = updateSql(target, String(op.id), normalizeValues(target, op.values ?? {}));
            const result = await tx.query<{ id: string }>(`${sql} returning id`, params);
            if (result.rows.length === 0) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
            continue;
          }
          const { sql, params } = deleteSql(target, String(op.id));
          await tx.query(sql, params);
        }
      });
    }

    // ② 骨架表（服务端库）
    if (skeleton.length > 0 || this.events.length > 0) {
      await this.db.transaction(async (tx) => {
        for (const op of skeleton) {
          if (op.kind === "insert") {
            const id = String(op.id ?? op.values?.id ?? crypto.randomUUID());
            await tx.query(
              `insert into modu_cmd_entity (resource, id, data, version)
               values ($1, $2, $3::jsonb, 1)
               on conflict (resource, id) do update set data = $3::jsonb, version = modu_cmd_entity.version + 1`,
              [op.resource, id, JSON.stringify({ id, ...op.values })],
            );
          } else if (op.kind === "update") {
            // 乐观锁 CAS 与单事务路径（上方 commit 主分支）**同一语义**：expectedVersion 给出
            // → where version = $n，0 行时区分「不存在」与「版本冲突」（VERSION_CONFLICT）。
            // 此前 split 分支丢掉了 expectedVersion——同一命令在单库形态强制 CAS、双库形态
            // 静默忽略，这正是 verify-pg-tx 头注释说的「接错合并形态，失败模式是静默的」。
            const cas = op.expectedVersion !== undefined;
            const result = await tx.query<{ id: string }>(
              `update modu_cmd_entity
                 set data = data || $3::jsonb, version = version + 1
               where resource = $1 and id = $2${cas ? " and version = $4" : ""}
               returning id`,
              cas
                ? [op.resource, String(op.id), JSON.stringify(op.values ?? {}), op.expectedVersion]
                : [op.resource, String(op.id), JSON.stringify(op.values ?? {})],
            );
            if (result.rows.length === 0) {
              if (!cas) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
              const current = await tx.query<{ version: number }>(
                "select version from modu_cmd_entity where resource = $1 and id = $2",
                [op.resource, String(op.id)],
              );
              if (current.rows.length === 0) throw new Error(`更新目标不存在：${op.resource}#${op.id}`);
              throw new VersionConflictError(
                op.resource,
                String(op.id),
                op.expectedVersion as number,
                Number(current.rows[0]!.version),
              );
            }
          } else if (op.kind === "deleteWhere") {
            // 与单事务路径（commit 主分支）同一语义：至少一个条件；按 data->> 等值删
            const entries = Object.entries(op.filter ?? {});
            if (entries.length === 0) throw new Error("deleteWhere 需要至少一个过滤条件");
            const conditions = entries.map((_, index) => `data->>$${index + 2} = $${index + 2 + entries.length}`);
            await tx.query(
              `delete from modu_cmd_entity where resource = $1 and ${conditions.join(" and ")}`,
              [op.resource, ...entries.map(([key]) => key), ...entries.map(([, value]) => String(value))],
            );
          } else if (op.kind === "updateWhere") {
            // 与单事务路径同一语义：0 行命中 = STEP_UPDATE_NO_MATCH（失败闭合）。
            // ⚠️ 此前 split 分支没有这两个 kind 的处理——updateWhere 会掉进下面的
            // 「按 id 删除」分支被静默吞掉（多库/DSN 形态的业务键更新 = 数据丢失 +
            // 假成功），store/UoW conformance 对拍抓出来的正是这条。
            const entries = Object.entries(op.filter ?? {});
            if (entries.length === 0) throw new Error("updateWhere 需要至少一个过滤条件");
            const conds = entries.map((_, index) => `data->>$${index + 3} = $${index + 3 + entries.length}`);
            const result = await tx.query<{ id: string }>(
              `update modu_cmd_entity
                 set data = data || $2::jsonb, version = version + 1
               where resource = $1 and ${conds.join(" and ")}
               returning id`,
              [
                op.resource,
                JSON.stringify(op.values ?? {}),
                ...entries.map(([key]) => key),
                ...entries.map(([, value]) => String(value)),
              ],
            );
            if (result.rows.length === 0) {
              throw { code: "STEP_UPDATE_NO_MATCH", message: `${op.resource} 按 ${JSON.stringify(op.filter)} 没有命中任何行` };
            }
          } else {
            await tx.query("delete from modu_cmd_entity where resource = $1 and id = $2", [op.resource, String(op.id)]);
          }
        }
        for (const event of this.events) {
          await tx.query("insert into modu_outbox (id, name, payload) values ($1, $2, $3::jsonb)", [
            crypto.randomUUID(),
            event.name,
            JSON.stringify(event.payload ?? {}),
          ]);
        }
      });
    }
  }

  async rollback(): Promise<void> {
    this.finished = true; // 缓冲直接丢弃
  }
}
