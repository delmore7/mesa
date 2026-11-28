#!/usr/bin/env node
/**
 * DSN 模式（真 PG）事务与备份门禁（P2 布局无关部分）：
 *
 *   MODU_PG_DSN=postgres://… node scripts/verify-pg-tx.mjs   # 或 npm run verify:pg
 *
 * 为什么必须门禁：multi-app-and-real-tables-evaluation.md §3.6 的验收条件是「上真 PG
 * 后合并回单事务」。双库形态（PGlite）靠两段式提交 + 顺序约定撑着，合并回单事务一旦
 * 接错（比如 projectDb 仍传给 UoW → 又走了 commitSplit），失败模式是**静默的**：平时
 * 一切正常，persist 中途失败时业务数据落库、台账/outbox 消失——恰好是最难发现的那种
 * 数据不一致。备份切 pg_dump 同理：错误只在「恢复那一刻」爆炸。
 *
 * 断言（五组）：
 *   S 落点与 search_path：骨架裸表落 public（pg 缺省 search_path），业务表落 modu_app
 *   T 命令级单事务：persist 中途失败（两条业务 insert 同主键）→ 业务表回滚；
 *     audit 无 ok 记录（审计语义：失败留痕，failed 记录在事务外独立落盘——见 T4）
 *   X UoW 级单事务（失败注入在 outbox 触发器）：业务行/骨架行已写后 outbox 写失败 →
 *     三类写入全部回滚（业务表 modu_app.*、骨架表 modu_cmd_entity、modu_outbox）
 *   O outbox 双实例认领（v2.11 ④，PGlite 模拟不了行级锁所以住在 DSN 门禁里）：
 *     postgres 方言两个 worker 并发 tick → 每事件恰投一次（for update skip locked）；
 *     反向断言：pglite 方言同场景每事件投 2 次（无库层防线，单实例假设的实证）；
 *     租约语义：过期 delivering 行可重认领、未到期不可被抢
 *   P 池预算：MODU_PG_POOL_MAX/MODU_PG_POOL_TOTAL_MAX 生效；第二应用按剩余预算收缩；
 *     第三应用拒绝启动而不是压爆 PG
 *   B 备份 DSN 模式：pg_dump 整库 → 清库 → pg_restore 数据回来；无 --force 拒绝覆盖；
 *     清单不含凭据。主机缺 pg_dump/pg_restore 时该组 SKIP（不失败）
 *
 * 环境要求：MODU_PG_DSN 指向真 PG（测试自建隔离库 modu_verify_pg_tx，跑完即删，
 * 不碰 DSN 指向的库里的数据）。未配置 → SKIP（DSN 是选配能力，PGlite 路径由
 * verify:server / verify:backup 覆盖）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uuid = () => crypto.randomUUID(); // 业务表主键是 uuid 列（模型引擎约定），探针 id 也要是 uuid

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

const rawDsn = process.env.MODU_PG_DSN || process.argv[2];
if (!rawDsn) {
  console.log("SKIP（未配置 MODU_PG_DSN：DSN 是选配能力，本门禁只在真 PG 上有意义）");
  process.exit(0);
}

// 自建隔离库：测试从不写 DSN 指向的库（只 drop/create 同实例上的 modu_verify_pg_tx）
if (!/^postgres(?:ql)?:\/\//.test(rawDsn)) {
  console.log("SKIP（MODU_PG_DSN 需 URL 形式以便自建隔离库）");
  process.exit(0);
}
const TEST_DB = "modu_verify_pg_tx";
const base = new URL(rawDsn);
const testDsn = new URL(base.toString());
testDsn.pathname = `/${TEST_DB}`;

process.env.MODU_PG_DSN = testDsn.toString(); // 备份/恢复函数从进程环境读
process.env.MODU_PG_POOL_MAX = "3"; // 池预算断言用（P 组）
process.env.MODU_PG_POOL_TOTAL_MAX = "4";

const pg = (await import("pg")).default;

async function withAdmin(fn) {
  const pool = new pg.Pool({ connectionString: base.toString(), max: 1 });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

console.log(`DSN 模式事务门禁：目标 ${testDsn.host}${testDsn.pathname}`);

// ---------------------------------------------------------------- 隔离库
await withAdmin(async (pool) => {
  try {
    await pool.query(`drop database if exists ${TEST_DB} with (force)`);
  } catch {
    await pool.query(`drop database if exists ${TEST_DB}`);
  }
  await pool.query(`create database ${TEST_DB}`);
});

// ---------------------------------------------------------------- 测试项目
const projectDir = mkdtempSync(path.join(os.tmpdir(), "modu-pg-tx-"));
const moduDir = path.join(projectDir, ".modu");
mkdirSync(moduDir, { recursive: true });
const models = [
  {
    version: 1,
    id: "tx_probe",
    table: "tx_probe",
    title: "事务探针",
    columns: [{ name: "name", type: "text" }],
  },
];
writeFileSync(path.join(moduDir, "models.json"), JSON.stringify(models));

const commands = [
  {
    id: "tx.ok",
    idempotentBy: ["id"],
    slots: {},
    persist: [
      { kind: "insert", resource: "modu_app.tx_probe", values: { id: "$input.id", name: "$input.name" } },
    ],
    note: "控制组：单条业务 insert，落业务表 + audit ok",
  },
  {
    id: "tx.midfail",
    idempotentBy: ["id"],
    slots: {},
    persist: [
      { kind: "insert", resource: "modu_app.tx_probe", values: { id: "$input.id", name: "$input.name" } },
      { kind: "insert", resource: "modu_app.tx_probe", values: { id: "$input.id2", name: "$input.name" } },
    ],
    note: "失败注入：两条 insert 同主键（id === id2）→ commit 在第二条上撞唯一键",
  },
];
writeFileSync(path.join(moduDir, "commands.json"), JSON.stringify(commands));

// ---------------------------------------------------------------- 起服务（DSN 模式）
const logicServicePath = path.join(root, "modu-server", "src", "logicService.ts");
const { CommandService } = await import(logicServicePath);
const { buildTableIndex } = await import(path.join(root, "modu-server", "src", "businessTables.ts"));
const { pgPoolStats, pgPoolProcessTotals } = await import(path.join(root, "modu-server", "src", "projectDb.ts"));

const serviceA = await CommandService.create({ appId: "pg-tx", projectDir, dsn: testDsn.toString(), env: {} });
const query = (sql, params) => serviceA.db.query(sql, params);

try {
  // ---------------------------------------------------------------- S 落点与 search_path
  section("S 落点与 search_path（裸表 → public；业务表 → modu_app）");
  const searchPath = await query("show search_path");
  check("S1 pg 缺省 search_path 含 public", /(^|,\s*)public(\s*,|$)/.test(String(searchPath.rows[0]?.search_path ?? "")), searchPath.rows[0]);
  const skeletonSchema = await query(
    "select schemaname from pg_tables where tablename = 'modu_cmd_entity'",
  );
  check("S2 骨架裸表 modu_cmd_entity 落 public", skeletonSchema.rows[0]?.schemaname === "public", skeletonSchema.rows[0]);
  const bizSchema = await query(
    "select schemaname from pg_tables where tablename = 'tx_probe'",
  );
  check("S3 业务表 tx_probe 落 modu_app", bizSchema.rows[0]?.schemaname === "modu_app", bizSchema.rows[0]);

  // ---------------------------------------------------------------- T 命令级单事务
  section("T 命令级单事务：persist 中途失败 → 业务表回滚、audit 无 ok、outbox 无行");
  const probeOk = uuid();
  const probeMid = uuid();
  const probeUow = uuid();
  const sentinel = uuid();
  const control = await serviceA.invoke("tx.ok", { id: probeOk, name: "control" });
  check("T0 控制组 tx.ok 成功", control.ok === true, control);

  const midfail = await serviceA.invoke("tx.midfail", { id: probeMid, id2: probeMid, name: "boom" });
  check("T1 tx.midfail 返回失败", midfail.ok === false, midfail);

  const bizRows = await query("select id from modu_app.tx_probe order by id");
  check(
    "T2 业务表无 probe-mid 行（第一条 insert 也回滚了——单事务证据）",
    bizRows.rows.length === 1 && bizRows.rows[0].id === probeOk,
    bizRows.rows,
  );

  const auditMidfail = await query(
    "select status from modu_audit_log where command = 'tx.midfail'",
  );
  const okRows = auditMidfail.rows.filter((row) => row.status === "ok");
  check("T3 audit 无 ok 记录（事务回滚后审计不宣称成功）", okRows.length === 0, auditMidfail.rows);

  const failedRows = auditMidfail.rows.filter((row) => row.status === "failed");
  check(
    "T4 audit 恰一条 failed 记录（设计语义：失败留痕，在命令事务外独立落盘）",
    failedRows.length === 1,
    auditMidfail.rows,
  );

  const outboxCount = await query("select count(*)::int as n from modu_outbox");
  check("T5 outbox 无行", outboxCount.rows[0].n === 0, outboxCount.rows[0]);

  // ---------------------------------------------------------------- X UoW 级单事务（outbox 注入）
  section("X UoW 级单事务：业务行/骨架行已写后 outbox 写失败 → 三者同时回滚");
  // 失败注入点：modu_outbox 的 BEFORE INSERT 触发器。commit 顺序是「业务表 → 骨架表 →
  // outbox」，触发器保证前两类**已经写进事务里**之后才炸——回滚才是真的回滚，而不是
  // 「根本没写到」。
  await query(`
    create or replace function modu_verify_block() returns trigger as $fn$
    begin
      if new.name = 'probe.outbox.rollback' then
        raise exception '注入失败：modu_outbox 触发器拒写（probe.outbox.rollback）';
      end if;
      return new;
    end
    $fn$ language plpgsql`);
  await query(
    "create trigger modu_verify_outbox_block before insert on modu_outbox for each row execute function modu_verify_block()",
  );

  const { PgliteUnitOfWork } = await import(path.join(root, "modu-server", "src", "store.ts"));
  const tables = buildTableIndex(models);
  const uow = new PgliteUnitOfWork(serviceA.db, serviceA.store, tables, undefined); // DSN 单事务形态
  await uow.insert("modu_app.tx_probe", { id: probeUow, name: "uow" }); // 业务表写
  await uow.insert("skeleton_probe", { note: "uow-skeleton" }); // 骨架表写（modu_cmd_entity）
  await uow.enqueue([{ id: "evt-1", name: "probe.outbox.rollback", payload: { probe: true } }]);
  let commitError = null;
  try {
    await uow.commit();
  } catch (error) {
    commitError = error;
  }
  check("X1 commit 在 outbox 写入点失败（注入生效）", commitError !== null, String(commitError));

  const uowBiz = await query("select id from modu_app.tx_probe where id = $1", [probeUow]);
  check("X2 业务行回滚（probe-uow 不在）", uowBiz.rows.length === 0, uowBiz.rows);

  const uowSkeleton = await query(
    "select id from modu_cmd_entity where resource = 'skeleton_probe'",
  );
  check("X3 骨架行回滚（skeleton_probe 不在 modu_cmd_entity）", uowSkeleton.rows.length === 0, uowSkeleton.rows);

  const uowOutbox = await query("select count(*)::int as n from modu_outbox");
  check("X4 outbox 回滚（无行）", uowOutbox.rows[0].n === 0, uowOutbox.rows[0]);

  await query("drop trigger modu_verify_outbox_block on modu_outbox");
  await query("drop function modu_verify_block()");

  // ---------------------------------------------------------------- O outbox 双实例认领（v2.11 ④）
  // SKIP LOCKED 是 DSN 生产态的库层双投防线，PGlite 模拟不了行级锁——只有真 PG 能测。
  // 反向断言（O4）故意用 pglite 方言展示「同场景会双投」：既证明 O2 的判定不空转，
  // 也钉住「pglite 方言没有库层防线、必须配调度单活锁」这个文档口径。
  section("O outbox 双实例认领（postgres 方言 for update skip locked）");
  const { OutboxWorker } = await import(path.join(root, "modu-server", "src", "runtime.ts"));
  const OUT_INTEGRATIONS = [
    { id: "verify-notify", kind: "http", method: "POST", endpoint: "http://127.0.0.1:1/never-called", effect: "write", events: ["probe.outbox.claim"] },
  ];
  let deliveries = [];
  const insertClaimEvent = (id) => query("insert into modu_outbox (id, name, payload, attempts) values ($1, 'probe.outbox.claim', '{}', 0)", [id]);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const recordDeliveries = (tag) => async (_integration, event) => {
    deliveries.push({ id: event.id, tag });
    await sleep(30); // 拉长投递窗口，让两个 worker 的认领真重叠
    return { ok: true };
  };
  const outboxCountFor = (id) => query("select dispatched, delivery_status from modu_outbox where id = $1", [id]);

  for (const id of ["o-1", "o-2", "o-3", "o-4"]) await insertClaimEvent(id);
  const workerPgA = new OutboxWorker({ db: serviceA.db, integrations: OUT_INTEGRATIONS, deliverFn: recordDeliveries("A"), dialect: "postgres" });
  const workerPgB = new OutboxWorker({ db: serviceA.db, integrations: OUT_INTEGRATIONS, deliverFn: recordDeliveries("B"), dialect: "postgres" });
  const [tickA, tickB] = await Promise.all([workerPgA.tick(), workerPgB.tick()]);
  check(
    "O1 postgres 双实例并发认领：合计投出全部 4 条",
    tickA.delivered + tickB.delivered === 4,
    { a: tickA, b: tickB },
  );
  const byId = {};
  for (const d of deliveries) byId[d.id] = (byId[d.id] ?? 0) + 1;
  check(
    "O2 每个事件恰被投递一次（skip locked 拦住双投——库层防线，不靠进程约定）",
    Object.keys(byId).length === 4 && Object.values(byId).every((n) => n === 1),
    byId,
  );
  const deliveredRows = await query("select count(*)::int as n from modu_outbox where id like 'o-%' and dispatched = 1");
  check("O3 落库 dispatched=1 恰 4 行", deliveredRows.rows[0].n === 4, deliveredRows.rows[0]);

  // 反向断言：pglite 方言是纯 SELECT 认领，无行锁——两个实例会双投。
  deliveries = [];
  await query("update modu_outbox set dispatched = 0, delivery_status = 'pending', next_attempt_at = null where id like 'o-%'");
  const workerLiteA = new OutboxWorker({ db: serviceA.db, integrations: OUT_INTEGRATIONS, deliverFn: recordDeliveries("A"), dialect: "pglite" });
  const workerLiteB = new OutboxWorker({ db: serviceA.db, integrations: OUT_INTEGRATIONS, deliverFn: recordDeliveries("B"), dialect: "pglite" });
  await Promise.all([workerLiteA.tick(), workerLiteB.tick()]);
  const liteById = {};
  for (const d of deliveries) liteById[d.id] = (liteById[d.id] ?? 0) + 1;
  check(
    "O4 反向：pglite 方言同场景每个事件被投 2 次（无库层防线——单实例假设的实证，也证明本组判定不空转）",
    Object.keys(liteById).length === 4 && Object.values(liteById).every((n) => n === 2),
    liteById,
  );

  // 租约语义：崩溃残留的 delivering 行，租约到期可被重认领；未到期不可被抢。
  deliveries = [];
  await query("delete from modu_outbox where id like 'o-%'");
  await query(
    "insert into modu_outbox (id, name, payload, attempts, delivery_status, next_attempt_at) values ('o-lease-expired', 'probe.outbox.claim', '{}', 0, 'delivering', now() - interval '1 second')",
  );
  await query(
    "insert into modu_outbox (id, name, payload, attempts, delivery_status, next_attempt_at) values ('o-lease-held', 'probe.outbox.claim', '{}', 0, 'delivering', now() + interval '2 minutes')",
  );
  const workerLease = new OutboxWorker({ db: serviceA.db, integrations: OUT_INTEGRATIONS, deliverFn: recordDeliveries("L"), dialect: "postgres" });
  const leaseTick = await workerLease.tick();
  const expiredRow = await outboxCountFor("o-lease-expired");
  check(
    "O5 租约过期的 delivering 行被重认领并投出",
    expiredRow.rows[0]?.dispatched === 1 && deliveries.some((d) => d.id === "o-lease-expired"),
    { row: expiredRow.rows[0], deliveries, tick: leaseTick },
  );
  const heldRow = await outboxCountFor("o-lease-held");
  check(
    "O6 租约未到期的 delivering 行不被抢占（不双投在途事件）",
    heldRow.rows[0]?.delivery_status === "delivering" && heldRow.rows[0]?.dispatched === 0 && !deliveries.some((d) => d.id === "o-lease-held"),
    { row: heldRow.rows[0], deliveries },
  );
  await query("delete from modu_outbox where id like 'o-%'");

  // ---------------------------------------------------------------- P 池预算
  section("P 池预算（MODU_PG_POOL_MAX=3 / MODU_PG_POOL_TOTAL_MAX=4）");
  const statsA = pgPoolStats().find((entry) => entry.app === "pg-tx");
  check("P1 应用 pg-tx 的池 max=3（每应用上限生效）", statsA?.max === 3, statsA);

  const serviceB = await CommandService.create({ appId: "pg-tx-2", projectDir, dsn: testDsn.toString(), env: {} });
  try {
    const statsB = pgPoolStats().find((entry) => entry.app === "pg-tx-2");
    check("P2 第二应用按剩余预算收缩（4-3=1）", statsB?.max === 1, statsB);

    let budgetError = null;
    try {
      await CommandService.create({ appId: "pg-tx-3", projectDir, dsn: testDsn.toString(), env: {} });
    } catch (error) {
      budgetError = error;
    }
    check("P3 第三应用拒绝启动（预算用尽报错，不静默压爆 PG）", budgetError !== null && /预算/.test(String(budgetError?.message)), String(budgetError?.message ?? budgetError));

    const totals = pgPoolProcessTotals();
    check("P4 进程级汇总 max=4（= 总量上限，未超发）", totals.max === 4, totals);
  } finally {
    await serviceB.close();
  }

  // ---------------------------------------------------------------- B 备份/恢复（DSN 模式）
  section("B 备份/恢复（pg_dump / pg_restore；主机缺工具时 SKIP）");
  const pgTool = (name) => spawnSync(name, ["--version"], { encoding: "utf8" });
  const hasDump = pgTool("pg_dump").status === 0;
  const hasRestore = pgTool("pg_restore").status === 0;
  if (!hasDump || !hasRestore) {
    skipped += 2;
    console.log(`  - SKIP：主机缺 pg_dump/pg_restore（B1-B6 未跑；生产部署要求安装 PostgreSQL 客户端）`);
  } else {
    const { backupProject, restoreProject } = await import(path.join(root, "modu-server", "src", "backup.ts"));
    // 哨兵行：备份后再删掉，恢复后必须回来
    await query("insert into modu_app.tx_probe (id, name) values ($1, 'pre-backup')", [sentinel]);

    const outBase = path.join(moduDir, ".backup", "verify-pg");
    const backup = await backupProject({ projectDir, out: outBase });
    check("B1 pg_dump 备份成功", backup.ok === true, backup.problems);
    const dumpFile = `${outBase}.pgdump`;
    const manifestFile = `${outBase}.json`;
    check("B2 备份文件与清单存在", existsSync(dumpFile) && existsSync(manifestFile));
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    check(
      "B3 清单含 pg 库与表名（含 modu_app.tx_probe）",
      manifest.databases?.[0]?.kind === "pg" && manifest.databases[0].tables?.includes("modu_app.tx_probe"),
      manifest.databases,
    );
    check("B4 清单不含凭据", !/password|:.*@/.test(readFileSync(manifestFile, "utf8")), manifest.databases?.[0]?.source);

    const refuse = await restoreProject({ projectDir, from: dumpFile }); // 不给 --force
    check("B5 目标有数据且无 --force → 拒绝", refuse.ok === false && /--force/.test((refuse.problems ?? []).join(" ")), refuse.problems);

    await query("delete from modu_app.tx_probe where id = $1", [sentinel]); // 破坏现场
    const restore = await restoreProject({ projectDir, from: dumpFile, force: true });
    check("B6 pg_restore --force 成功（含安全网自动备份）", restore.ok === true && restore.safetyBackup !== undefined, restore.problems);
    const sentinelRow = await query("select name from modu_app.tx_probe where id = $1", [sentinel]);
    check("B7 数据真的回来了（sentinel 行恢复）", sentinelRow.rows.length === 1 && sentinelRow.rows[0].name === "pre-backup", sentinelRow.rows);
  }
} finally {
  try {
    await serviceA.close();
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
    try {
      await withAdmin((pool) => pool.query(`drop database if exists ${TEST_DB} with (force)`));
    } catch {
      /* 清理失败不影响结果 */
    }
  }
}

console.log(`\nDSN 事务门禁：${passed} 通过 / ${failed} 失败${skipped ? ` / ${skipped} 跳过` : ""}`);
if (failed > 0) {
  console.log(`失败项：${failures.join("、")}`);
  process.exit(1);
}
