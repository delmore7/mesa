/**
 * 系统管理骨架表（`modu_sys_*`）在**服务端**的建表与升级（N 卡 R1）。
 *
 * 为什么必须搬过来：这套 DDL 原来的唯一消费者是浏览器 `system/db.ts`（IndexedDB 里的
 * PGlite 实例）。只要数据还在浏览器，就没有「一个项目一份账号/字典」可言——换个浏览器
 * 就是空库，两个标签页同时开就是两个写者。切真 PG 的同时把它搬到 serve 启动流程，
 * 数据的归属才从「某台机器的浏览器」变成「这个应用的库」。
 *
 * 纪律与浏览器侧一致：版本化、每版一个事务、**只能追加不能改历史版本**。
 * 版本记录在 `modu_sys_meta.schema_version`，因此同一份 DDL 在两种驱动下都幂等。
 */
import { SCHEMA_MIGRATIONS } from "@modu/core/system/schema.ts";

import type { SqlDatabase } from "./store.ts";

/**
 * 按分号拆单语句（仅在驱动没有 `exec` 时兜底）。
 *
 * 两步走：先删掉**整行注释**，再按「`;` + 换行/结尾」切。
 *
 * 为什么先删注释：DDL 里注释写在两条语句之间，切完分号后注释会落进**下一条语句的开头**，
 * 若按「整个 chunk 以 `--` 开头就丢弃」处理，会连那条 create table 一起丢掉——
 * 表现是「迁移报告成功、表却没建」，而且只在 PGlite 驱动下出现（真 PG 走多语句 exec）。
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
    "select value from modu_sys_meta where key = $1",
    ["schema_version"],
  );
  const parsed = Number.parseInt(result.rows[0]?.value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 增量执行未应用的版本。返回本次实际跑过的版本号（已是最新则空数组）。
 */
export async function migrateSystemSchema(db: SqlDatabase): Promise<number[]> {
  await db.query(`
    create table if not exists modu_sys_meta (
      key text primary key,
      value text not null,
      updated_at timestamptz not null default now()
    )
  `);
  const current = await readVersion(db);
  const applied: number[] = [];
  for (const migration of [...SCHEMA_MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (migration.version <= current) continue;
    await db.transaction(async (tx) => {
      for (const statement of splitStatements(migration.sql)) {
        await tx.query(statement);
      }
      await tx.query(
        `insert into modu_sys_meta (key, value, updated_at) values ('schema_version', $1, now())
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [String(migration.version)],
      );
    });
    applied.push(migration.version);
  }
  return applied;
}

/** 当前库里的系统骨架版本（诊断/健康检查用；表不存在返回 0） */
export async function systemSchemaVersion(db: SqlDatabase): Promise<number> {
  try {
    return await readVersion(db);
  } catch {
    return 0;
  }
}
