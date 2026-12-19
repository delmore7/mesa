/**
 * `modu_rt` 运行态逻辑段迁移器（B1 / rollout-plan「B1 设计定案」）。
 *
 * A3 三分事实：rt = 流程与审批实例 / 任务 / 定时 / 分析快照 / 记忆 / 通知 / 历史 / 分享 /
 * 集成调用日志 / 幂等 / 命令实体 KV——版本化追加式迁移，owner = 平台迁移器。
 * 与 systemSchema.ts 同一纪律：版本化、每版一个事务、**只能追加不能改历史版本**；
 * 版本记录在 `modu_rt.modu_rt_meta`。
 *
 * dual 布局（缺省）：跑在骨架库上——`modu_rt` schema 与 `modu_sys_*` 同库，先立段；
 * single 布局（`MODU_STORAGE_LAYOUT=single`）：一实例三段同库（`modu_sys` 前缀表 / `modu_rt` / `modu_app`）。
 * 表搬移（outbox / 审批 / 通知… 从 public 归入 `modu_rt`）在搬移批次进行：届时**逐表追加新版本**进
 * `RT_MIGRATIONS`（create table if not exists + insert select from public 旧表），不改历史版本。
 */
import type { SqlDatabase } from "./store.ts";
import { currentRuntimeHost, validateRuntimeSchemaMigrations, type RuntimeSchemaMigration } from "./runtimeHost.ts";

/**
 * 运行态段版本化迁移（追加式；B1 搬移批次逐表入列，禁止修改历史条目）。
 *
 * v1：跨段只读视图 `modu_app.v_audit_trail`（sys 段审计 → app 段只读投影，B1 退出条件
 * 「跨 schema 只读视图生效」的演练面）+ 只读拒绝触发器。**单行 do-block**：splitStatements
 * 按「; + 换行」切分，块内语句必须同行（内部 `;` 后跟空格不触发切分），否则 do-block 会被
 * 切碎。外层 `$rt$`、函数体内层 `$fn$`，避开 dollar-quote 嵌套冲突。PG 的单表简单视图
 * 天然 auto-updatable（insert 会真写进基表！），只读语义必须由 INSTEAD 前的 before 触发器
 * 显式拒绝——「视图即只读」是错觉，触发器才是边界。
 * dual 布局下骨架库没有 modu_app schema（跨实例建不了视图）→ 条件不满足时 no-op（版本照记，
 * 视图不补建——dual 本就跨库，视图语义只对 single/同库成立）；single 布局三段同库 → 视图建成。
 */
export const RT_MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `do $rt$ begin if to_regclass('public.modu_audit_log') is not null and exists (select 1 from information_schema.schemata where schema_name = 'modu_app') then execute 'create or replace view modu_app.v_audit_trail as select id, at, command, actor, status, trace_id, input_summary from modu_audit_log'; execute 'create or replace function modu_rt.reject_view_write() returns trigger language plpgsql as $fn$ begin raise exception ''跨段只读视图（B1 段白名单）：% 不可写'', tg_table_name; end $fn$'; execute 'drop trigger if exists v_audit_trail_readonly on modu_app.v_audit_trail'; execute 'create trigger v_audit_trail_readonly instead of insert or update or delete on modu_app.v_audit_trail for each row execute function modu_rt.reject_view_write()'; end if; end $rt$`,
  },
  {
    version: 11,
    // N8g：集成死信重投
    sql: `create table if not exists modu_rt.wf_dead_letters (
      id text primary key,
      instance_id text not null,
      node_id text not null,
      integration text not null,
      attempts int not null default 1,
      status text not null default 'pending',
      created_at timestamptz not null default now()
    );
    create index if not exists wf_dead_letters_status_idx on modu_rt.wf_dead_letters (status, created_at)`,
  },
  {
    version: 10,
    // N8e：嵌套并行的父分支链
    sql: `alter table modu_rt.wf_active_nodes add column if not exists ancestors jsonb not null default '[]'::jsonb`,
  },
  {
    version: 9,
    // N8d：定时触发状态（每个定义×触发一次窗口一次）
    sql: `create table if not exists modu_rt.wf_trigger_state (
      definition_key text not null,
      trigger_id text not null,
      last_fired_at timestamptz not null,
      primary key (definition_key, trigger_id)
    )`,
  },
  {
    version: 8,
    // N7：终态实例归档（镜像表 + 迁移）
    sql: `create table if not exists modu_rt.wf_instances_archive (like modu_rt.wf_instances including defaults);
    create table if not exists modu_rt.wf_tasks_archive (like modu_rt.wf_tasks including defaults);
    create table if not exists modu_rt.wf_events_archive (like modu_rt.wf_events including defaults);
    create index if not exists wf_instances_archive_created_idx on modu_rt.wf_instances_archive (created_at)`,
  },
  {
    version: 7,
    // N4c：子流程（父/子实例）
    sql: `alter table modu_rt.wf_instances add column if not exists parent_instance_id text;
    alter table modu_rt.wf_instances add column if not exists parent_node_id text;
    alter table modu_rt.wf_instances add column if not exists parent_branch_id text`,
  },
  {
    version: 6,
    // N5：审批超时（定时器）
    sql: `alter table modu_rt.wf_tasks add column if not exists deadline_at timestamptz;
    create index if not exists wf_tasks_deadline_idx on modu_rt.wf_tasks (status, deadline_at)`,
  },
  {
    version: 5,
    // N4b：多活跃节点（并行分支 / 消息等待）
    sql: `alter table modu_rt.wf_tasks add column if not exists branch_id text;
    create table if not exists modu_rt.wf_active_nodes (
      id text primary key,
      instance_id text not null,
      node_id text not null,
      branch_id text not null,
      parent_branch_id text,
      siblings int not null default 1,
      status text not null default 'active',
      payload jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );
    create index if not exists wf_active_nodes_instance_idx on modu_rt.wf_active_nodes (instance_id, status);`,
  },
  {
    version: 4,
    // N4：回退轮次 + 顺序会签索引
    sql: `alter table modu_rt.wf_instances add column if not exists round int not null default 1;
    alter table modu_rt.wf_tasks add column if not exists sequence_index int not null default 0`,
  },
  {
    version: 3,
    // N1 原生工作流运行时（workflow-native.md）：引擎语义落 rt 段，零外部依赖
    sql: `create table if not exists modu_rt.wf_definitions (
      key text not null,
      version text not null,
      status text not null default 'published',
      definition jsonb not null,
      created_at timestamptz not null default now(),
      primary key (key, version)
    );
    create table if not exists modu_rt.wf_instances (
      id text primary key,
      definition_key text not null,
      definition_version text not null,
      business_key text not null,
      status text not null,
      data jsonb not null default '{}'::jsonb,
      current_node text,
      initiator text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists wf_instances_business_key_idx on modu_rt.wf_instances (definition_key, business_key);
    create table if not exists modu_rt.wf_tasks (
      id text primary key,
      instance_id text not null,
      node_id text not null,
      name text not null,
      assignee text not null,
      status text not null default 'pending',
      decided_by text,
      decided_at timestamptz,
      comment text,
      created_at timestamptz not null default now()
    );
    create index if not exists wf_tasks_instance_idx on modu_rt.wf_tasks (instance_id, status);
    create table if not exists modu_rt.wf_events (
      id bigserial primary key,
      instance_id text not null,
      type text not null,
      payload jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );
    create index if not exists wf_events_instance_idx on modu_rt.wf_events (instance_id)`,
  },
  {
    version: 2,
    // B4 Harness：记忆载体（rt 段第一个真实表）——只追加日志，导出/审计走 CLI
    sql: `create table if not exists modu_rt.modu_memory (
      id text primary key,
      created_at timestamptz not null default now(),
      scope text not null,
      key text not null,
      value jsonb,
      source text,
      actor text
    )`,
  },
  {
    version: 12,
    // B4.1 记忆检索（契约 docs/requirements/memory-search.md §3.3）：pg_trgm 表达式 GIN。
    // 单行 do-block：splitStatements 按「; + 换行」切分，块内语句不得跨行。
    // 扩展不可用（真 PG 无权限 / PGlite 未注册 contrib）→ notice 跳过索引；查询降级顺序扫描，语义不变。
    sql: `do $rt$ begin begin create extension if not exists pg_trgm; create index if not exists modu_memory_trgm_idx on modu_rt.modu_memory using gin ((key || ' ' || value::text) gin_trgm_ops); exception when others then raise notice 'pg_trgm unavailable: memory search falls back to seq scan'; end; end $rt$`,
  },
  {
    version: 13,
    // 一库多应用（harness.md §2 纪律，2026-12-08 定案）：project_id 应用标签，旧行统一落 'legacy'
    // —— 它们不参与任何真实项目视图，避免「分库前的记忆」被某个应用误认为自己的。
    sql: `alter table modu_rt.modu_memory add column if not exists project_id text not null default 'legacy'`,
  },
  {
    version: 14,
    // 标签过滤 + 时间倒序的复合索引：列表/导出都按 (project_id, created_at desc) 走。
    sql: `create index if not exists modu_memory_project_idx on modu_rt.modu_memory (project_id, created_at desc)`,
  },
  {
    version: 15,
    // B4.2 记忆语义检索：pgvector 派生侧表（主表/导出/审计不动）。vector 不绑维度，按 model+dim 过滤；
    // pgvector 不可用（PGlite 0.5.13 / 未安装扩展的 PG）→ notice 跳过，调用方降级词法。
    sql: `do $rt$ begin begin create extension if not exists vector; execute 'create table if not exists modu_rt.modu_memory_vec (memory_id text not null references modu_rt.modu_memory(id) on delete cascade, model text not null, dim int not null, content_hash text not null, embedding vector not null, updated_at timestamptz not null default now(), primary key (memory_id, model))'; execute 'create index if not exists modu_memory_vec_model_idx on modu_rt.modu_memory_vec (model, dim)'; exception when others then raise notice 'pgvector unavailable: semantic memory search disabled'; end; end $rt$`,
  },
];

/**
 * 按分号拆单语句（仅在驱动没有多语句 `exec` 时兜底）。与 systemSchema.ts 同款：
 * 先删整行注释再切，防注释落进下一条语句开头（PGlite 下会「迁移成功表没建」）。
 */
function splitStatements(sql: string): string[] {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(/;[ \t]*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function readVersion(db: SqlDatabase): Promise<number> {
  const result = await db.query<{ value: string }>(
    "select value from modu_rt.modu_rt_meta where key = $1",
    ["schema_version"],
  );
  const parsed = Number.parseInt(result.rows[0]?.value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function readMetaValue(db: SqlDatabase, key: string): Promise<string | undefined> {
  const result = await db.query<{ value: string }>("select value from modu_rt.modu_rt_meta where key = $1", [key]);
  return result.rows[0]?.value;
}

/**
 * F2-5 foundation：执行宿主声明的 rt schema 贡献（命名空间 + 追加式版本）。
 *
 * 与 base 迁移同一纪律：每版一个事务、只能追加、版本记在 `schema_version:<namespace>`；
 * 形状非法直接抛（fail-closed，坏迁移不能让服务带着半套表起来）。返回本次应用的
 * `<namespace>@<version>` 列表（诊断用）。
 */
async function migrateHostSchemas(db: SqlDatabase, migrations: RuntimeSchemaMigration[]): Promise<string[]> {
  const problems = validateRuntimeSchemaMigrations(migrations);
  if (problems.length > 0) throw new Error(`运行时宿主 schema 贡献非法：${problems.join("；")}`);
  const byNamespace = new Map<string, RuntimeSchemaMigration[]>();
  for (const migration of migrations) {
    const list = byNamespace.get(migration.namespace) ?? [];
    list.push(migration);
    byNamespace.set(migration.namespace, list);
  }
  const applied: string[] = [];
  for (const [namespace, list] of byNamespace) {
    const key = `schema_version:${namespace}`;
    const parsed = Number.parseInt((await readMetaValue(db, key)) ?? "", 10);
    let current = Number.isFinite(parsed) ? parsed : 0;
    for (const migration of [...list].sort((a, b) => a.version - b.version)) {
      if (migration.version <= current) continue;
      await db.transaction(async (tx) => {
        for (const statement of splitStatements(migration.sql)) {
          await tx.query(statement);
        }
        await tx.query(
          `insert into modu_rt.modu_rt_meta (key, value, updated_at) values ($1, $2, now())
           on conflict (key) do update set value = excluded.value, updated_at = now()`,
          [key, String(migration.version)],
        );
      });
      current = migration.version;
      applied.push(`${namespace}@${migration.version}`);
    }
  }
  return applied;
}

/** 建段 + 增量执行未应用版本。返回本次实际跑过的版本号（已是最新则空数组）。 */
export async function migrateRtSchema(db: SqlDatabase): Promise<number[]> {
  await db.query("create schema if not exists modu_rt");
  await db.query(`
    create table if not exists modu_rt.modu_rt_meta (
      key text primary key,
      value text not null,
      updated_at timestamptz not null default now()
    )
  `);
  const current = await readVersion(db);
  const applied: number[] = [];
  for (const migration of [...RT_MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue;
    await db.transaction(async (tx) => {
      for (const statement of splitStatements(migration.sql)) {
        await tx.query(statement);
      }
      await tx.query(
        `insert into modu_rt.modu_rt_meta (key, value, updated_at) values ('schema_version', $1, now())
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [String(migration.version)],
      );
    });
    applied.push(migration.version);
  }
  const host = currentRuntimeHost();
  if (host?.schema?.migrations?.length) {
    const hostApplied = await migrateHostSchemas(db, host.schema.migrations);
    if (hostApplied.length > 0) console.log(`[modu-server] 运行时宿主 schema 迁移：${hostApplied.join("、")}`);
  }
  return applied;
}

/** 当前库里的运行态段版本（诊断/健康检查用；段不存在返回 0） */
export async function rtSchemaVersion(db: SqlDatabase): Promise<number> {
  try {
    return await readVersion(db);
  } catch {
    return 0;
  }
}
