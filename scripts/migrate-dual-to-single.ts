/**
 * dual 双目录 → single 单实例三段 的一次性搬移（B1 / rollout-plan「B1 设计定案」）。
 * 沿 migrate-pglite-to-pg.ts 的模式：表级对账、行数核对、fail-fast；不是第二个 DDL 通道。
 *
 * 搬移顺序（顺序即安全）：
 *   1. 两个源各落一份 raw dump 到 `.modu/.backup/`（回滚手段）；
 *   2. 旧目录**先移出 `.data`**（改名到 `.modu/<kind>.bak-dual-<stamp>`）——single 根就是
 *      `.data` 本身，dual 布局下它是 system/app 的**父目录**，不清空无法放单实例库，
 *      而开着实例时清空目录 = 抽掉脚下的文件（58P01 mdopenfork，门禁踩过）；
 *   3. app 库字节级 dump → loadDataDir 落到根（业务数据保真）；
 *   4. 根上跑 openServerDb（骨架幂等）+ migrateEnterpriseSchema + migrateRtSchema
 *      （跨段只读视图 RT v1 在此建成）；
 *   5. system 逐表从改名后的路径读出写回；app 段逐表对账（字节级必须全等）；
 *   6. 任一步失败 → 目录搬回原位 + 删根上半成品（回滚 dump 保留），整体回 dual 布局。
 *
 * 安全约束：
 *   - 必须显式 `MODU_STORAGE_LAYOUT=single` 才允许搬——dual 部署的 CLI/serve 仍会打开
 *     system/app 目录，搬走数据等于让旧路径读到空库；
 *   - serve 在跑拒绝（数据目录锁探活，纪律③与 backup.ts 同源）；
 *   - 目标根已有 PG_VERSION = 已是 single 布局，拒绝重复搬。
 *
 * 门禁：`verify:storage-single` §5（真实沙箱 + 逐表对账 + 失败回滚路径）。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";

import { dataLockPathFor, describeHolder, findLiveLockHolder } from "../modu-server/src/dataLock.ts";
import { migrateEnterpriseSchema } from "../modu-server/src/enterpriseSurface.ts";
import { dataDirsOf, singleDataDirOf, storageLayoutSingle } from "../modu-server/src/backup.ts";
import { openServerDb } from "../modu-server/src/store.ts";
import { migrateRtSchema } from "../modu-server/src/rtSchema.ts";

export interface MigrateDualToSingleResult {
  ok: boolean;
  problems: string[];
  /** 逐表对账（搬移完成后返回） */
  counts: Array<{ fq: string; src: number; dst: number }>;
  /** 旧目录新位置（回滚保留；失败回滚后为空） */
  renamed: string[];
  /** 本次落盘的回滚 dump */
  backups: string[];
}

function isPgliteDir(dir: string): boolean {
  try {
    return existsSync(path.join(dir, "PG_VERSION"));
  } catch {
    return false;
  }
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

async function tableNames(db: PGlite, schema = "public"): Promise<string[]> {
  const result = await db.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = $1 and table_type = 'BASE TABLE'
      order by table_name`,
    [schema],
  );
  return result.rows.map((row) => row.table_name);
}

async function tableCount(db: PGlite, fq: string): Promise<number> {
  const result = await db.query<{ count: number }>(`select count(*)::int as count from ${fq}`);
  return Number(result.rows[0]?.count ?? 0);
}

async function copyTable(src: PGlite, dst: PGlite, table: string): Promise<{ src: number; dst: number }> {
  const cols = (await src.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = $1 order by ordinal_position`,
    [table],
  )).rows.map((row) => row.column_name);
  const srcCount = await tableCount(src, `"${table}"`);
  if (srcCount > 0) {
    const rows = await src.query<Record<string, unknown>>(`select * from "${table}"`);
    const list = cols.map((col) => `"${col}"`).join(", ");
    const placeholders = cols.map((_, index) => `$${index + 1}`).join(", ");
    const chunkSize = 200;
    for (let start = 0; start < rows.rows.length; start += chunkSize) {
      const chunk = rows.rows.slice(start, start + chunkSize);
      const values = chunk.map((row) => cols.map((col) => row[col]));
      await dst.query(
        `insert into "${table}" (${list}) values ${chunk.map(() => `(${placeholders})`).join(", ")}`,
        values.flat(),
      );
    }
  }
  const dstCount = await tableCount(dst, `"${table}"`);
  return { src: srcCount, dst: dstCount };
}

export async function migrateDualToSingle(
  projectDir: string,
  options: { dryRun?: boolean } = {},
): Promise<MigrateDualToSingleResult> {
  const problems: string[] = [];
  const counts: MigrateDualToSingleResult["counts"] = [];
  const renamed: string[] = [];
  const backups: string[] = [];
  const root = path.resolve(projectDir);

  if (!existsSync(path.join(root, ".modu"))) {
    return { ok: false, problems: [`不是项目目录（缺 ${path.join(root, ".modu")}）`], counts, renamed, backups };
  }
  // 布局闸门：dual 部署上搬走数据 = 旧路径读到空库（见文件头约束）
  if (!storageLayoutSingle()) {
    problems.push("搬移必须显式 MODU_STORAGE_LAYOUT=single：dual 布局的 CLI/serve 仍会打开 system/app 目录，搬走数据等于让旧路径读到空库。");
  }
  const lockPath = dataLockPathFor(singleDataDirOf(root));
  const liveHolder = await findLiveLockHolder(lockPath);
  if (liveHolder) {
    problems.push(`数据目录正被一个 serve 占用：${describeHolder(liveHolder)}（先停服再搬）。`);
  }
  const dirs = dataDirsOf(root);
  const missing = dirs.filter((entry) => !isPgliteDir(entry.dir));
  if (missing.length > 0) {
    problems.push(`源库不完整（${missing.map((entry) => `${entry.kind}: ${entry.dir}`).join("、")}）——dual 布局要先有两个已初始化的库。`);
  }
  const targetDir = singleDataDirOf(root);
  if (isPgliteDir(targetDir)) {
    problems.push("目标根目录已是 single 布局（有 PG_VERSION）——不需要（也不能）重复搬移。");
  }
  if (problems.length > 0 || options.dryRun) {
    return { ok: problems.length === 0, problems, counts, renamed, backups };
  }

  // 1) 回滚 dump：两个源各一份（loadDataDir 可直接恢复）
  mkdirSync(path.join(root, ".modu", ".backup"), { recursive: true });
  const dumps = new Map<string, Blob>();
  for (const entry of dirs) {
    const db = await PGlite.create({ dataDir: entry.dir });
    try {
      const dump = await db.dumpDataDir("gzip");
      dumps.set(entry.kind, dump);
    } finally {
      await db.close();
    }
    const file = path.join(root, ".modu", ".backup", `pre-single-${entry.kind}-${stamp()}.pglitedump`);
    writeFileSync(file, Buffer.from(await dumps.get(entry.kind)!.arrayBuffer()));
    backups.push(file);
  }

  // 2) 旧目录移出 .data（失败路径搬回原位；成功后保留在 .modu/ 层，回滚期不删）
  const moved: Array<{ from: string; to: string }> = [];
  for (const entry of dirs) {
    const to = path.join(path.dirname(path.dirname(entry.dir)), `${path.basename(entry.dir)}.bak-dual-${stamp()}`);
    renameSync(entry.dir, to);
    moved.push({ from: entry.dir, to });
  }

  try {
    // 3) app 库字节级落到根（root 已清空；业务数据保真）
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    const targetDb = await PGlite.create({ dataDir: targetDir, loadDataDir: new Blob([await dumps.get("app")!.arrayBuffer()]) });
    await targetDb.close();

    // 4) 骨架幂等建成 + 企业 seam + rt 段（跨段只读视图 RT v1 在此建成）
    const serverDb = await openServerDb({ dataDir: targetDir });
    try {
      await migrateEnterpriseSchema(serverDb);
      await migrateRtSchema(serverDb);

      // 5) system 逐表从改名后的路径读出写回
      const systemPath = moved.find((move) => move.from === dirs.find((entry) => entry.kind === "system")!.dir)!.to;
      const systemDb = await PGlite.create({ dataDir: systemPath });
      try {
        const systemTables = await tableNames(systemDb);
        for (const table of systemTables) {
          const result = await copyTable(systemDb, serverDb, table);
          if (result.src !== result.dst) problems.push(`行数对账不符：public.${table} 源 ${result.src} / 目标 ${result.dst}`);
          counts.push({ fq: `public.${table}`, src: result.src, dst: result.dst });
        }
      } finally {
        await systemDb.close();
      }

      // 6) app 段对账（字节级搬移：必须与源全等）
      const appPath = moved.find((move) => move.from === dirs.find((entry) => entry.kind === "app")!.dir)!.to;
      const appDb = await PGlite.create({ dataDir: appPath });
      try {
        const appTables = await tableNames(appDb, "modu_app");
        for (const table of appTables) {
          const srcCount = await tableCount(appDb, `"modu_app"."${table}"`);
          const dstCount = Number(
            (await serverDb.query<{ count: number }>(`select count(*)::int as count from "modu_app"."${table}"`)).rows[0]?.count ?? 0,
          );
          if (srcCount !== dstCount) problems.push(`行数对账不符：modu_app.${table} 源 ${srcCount} / 目标 ${dstCount}`);
          counts.push({ fq: `modu_app.${table}`, src: srcCount, dst: dstCount });
        }
      } finally {
        await appDb.close();
      }
    } finally {
      await serverDb.close();
    }
  } catch (error) {
    // 回滚：目录搬回原位，根上的半成品删除（回滚 dump 保留）
    for (const move of moved) {
      if (!existsSync(move.from)) renameSync(move.to, move.from);
    }
    rmSync(targetDir, { recursive: true, force: true });
    problems.push(`搬移失败已回滚到 dual 布局：${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, problems, counts, renamed: [], backups };
  }

  if (problems.length > 0) {
    // 对账不符：整体回滚到 dual 布局（回滚 dump 保留）
    for (const move of moved) {
      if (!existsSync(move.from)) renameSync(move.to, move.from);
    }
    rmSync(targetDir, { recursive: true, force: true });
    problems.push("行数对账不符，已回滚到 dual 布局（回滚 dump 保留）");
    return { ok: false, problems, counts, renamed: [], backups };
  }

  renamed.push(...moved.map((move) => move.to));
  return { ok: true, problems, counts, renamed, backups };
}

/* ---------------------------------------------------------------- CLI */

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const projectFlag = argv.indexOf("--project");
  const projectDir = projectFlag >= 0 ? argv[projectFlag + 1] : undefined;
  const dryRun = argv.includes("--dry-run");
  const json = argv.includes("--json");
  if (!projectDir) {
    console.error("用法：node scripts/migrate-dual-to-single.ts --project <目录> [--dry-run] [--json]（须 MODU_STORAGE_LAYOUT=single）");
    return 2;
  }
  const result = await migrateDualToSingle(path.resolve(projectDir), { dryRun });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    console.error("✗ 搬移失败（已回滚到 dual 布局）：");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    return 1;
  }
  if (dryRun) console.log("[dry-run] 前置检查通过，加 --json 看将搬移的内容");
  console.log(`✓ dual → single 搬移完成${dryRun ? "（dry-run）" : ""}`);
  for (const row of result.counts) console.log(`  ${row.fq}  源 ${row.src} → 目标 ${row.dst}`);
  for (const file of result.backups) console.log(`  回滚 dump：${file}`);
  for (const dir of result.renamed) console.log(`  旧目录保留：${dir}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
