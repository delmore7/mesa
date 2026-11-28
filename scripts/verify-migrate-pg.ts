#!/usr/bin/env node
/**
 * PGlite → 真 PG 数据搬运脚本的契约门禁。
 *
 *   node --no-warnings scripts/verify-migrate-pg.ts
 *
 * 为什么值得单独一个门禁（Claim: L8）：这个脚本此前**只活在某个人的工作目录里**——
 * 硬编码两个人的绝对路径、没入库、没断言。而它干的是「清空目标表再灌数据」，
 * 一个默认值写反就是拿客户存量数据去覆盖一个已有库。表现成的症状是
 * 「切了 MODU_PG_DSN，业务数据静默留在 PGlite 里，界面全空」，没人知道有搬数这一步。
 *
 * 断言分三组：
 *   A–D 防呆与纯函数（参数、脱敏、项目目录/serve 锁、计划与顺序）
 *   E   **端到端**：真 PGlite ↔ 真 PGlite（memory://，零外网）——
 *       truncate/insert/setval/行数核对全部真跑，FK 父子顺序、jsonb 原样、注入串落地都是实测结论
 *   F   注册纪律 + 「不许再把个人绝对路径写进源码」
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const root = new URL("..", import.meta.url).pathname;
const M = await import(`${root}scripts/migrate-pglite-to-pg.ts`);
const {
  parseArgs,
  redactDsn,
  assertProjectDir,
  assertDataDirFree,
  orderByDependency,
  truncateStatement,
  partitionPlan,
  buildPlan,
  runMigration,
  foreignKeyPairs,
  MigrateError,
  ERROR_CODES,
} = M;

let passed = 0;
let failed = 0;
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
/** 期望抛 MigrateError 且 code 匹配；返回 null 表示没抛（调用方据此判红） */
function expectCode(fn, code) {
  try {
    const value = fn();
    if (value && typeof value.then === "function") throw new Error("expectCode 只用于同步函数");
    return null;
  } catch (error) {
    return error instanceof MigrateError && error.code === code ? error : null;
  }
}
async function expectCodeAsync(promise, code) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof MigrateError && error.code === code ? error : null;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-migrate-pg-"));
const projectDir = path.join(tmp, "proj");
fs.mkdirSync(path.join(projectDir, ".modu", ".data", "app"), { recursive: true });
fs.mkdirSync(path.join(projectDir, ".modu", ".data", "system"), { recursive: true });
fs.writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ id: "verify", title: "verify" }));

console.log("PGlite → 真 PG 数据搬运（migrate:pg-data）");

/* ---------------------------------------------------------------- A. 参数防呆 */
{
  const env = { MODU_PG_DSN: "postgres://modu:哨兵口令@127.0.0.1:5432/modu" };
  const cases = [
    ["缺 --project", []],
    ["--project 相对路径", ["--project", "trend"]],
    ["未知参数（旧的位置参数写法也一样拒）", ["--from", projectDir]],
    ["--only 不是 schema.table", ["--project", projectDir, "--only", "child"]],
    ["--only 缺值", ["--project", projectDir, "--only"]],
    ["--dsn-env 非法变量名", ["--project", projectDir, "--dsn-env", "lower-case"]],
  ];
  for (const [name, argv] of cases) {
    const e = expectCode(() => parseArgs(argv, env), "USAGE");
    check(`A · ${name} → USAGE 拒`, e !== null, e?.message);
  }
  const noDsn = expectCode(() => parseArgs(["--project", projectDir], {}), "USAGE");
  check("A · 环境变量没设时点名变量名（且绝不回显值）", noDsn !== null && noDsn.message.includes("MODU_PG_DSN"), noDsn?.message);
  const otherEnv = expectCode(() => parseArgs(["--project", projectDir, "--dsn-env", "MY_TARGET_DSN"], {}), "USAGE");
  check("A · --dsn-env 换的是变量名本身", otherEnv !== null && otherEnv.message.includes("MY_TARGET_DSN"), otherEnv?.message);

  const badPath = expectCode(() => parseArgs(["--project", "trend"], { MODU_PG_DSN: "postgres://modu:哨兵口令@h/db" }), "USAGE");
  check("A · 报错文本里没有口令（相对路径这一条最常被顺手打印全串）", badPath !== null && !badPath.message.includes("哨兵口令"), badPath?.message);

  const opts = parseArgs(["--project", projectDir, "--only", "modu_app.a", "--only", "modu_app.a", "--dry-run", "--json"], env);
  check(
    "A · 正常解析：绝对路径 / --only 去重 / 开关各归位",
    opts.projectDir === projectDir && opts.only.length === 1 && opts.dryRun && opts.json && !opts.force,
    opts,
  );
  const forceOnly = parseArgs(["--project", projectDir, "--force"], env);
  check("A · --force 是唯一放行口（不设即 false）", forceOnly.force === true && opts.force === false);
}

/* ---------------------------------------------------------------- B. DSN 脱敏 */
{
  const dsn = "postgres://modu_ro:s3cr3t@127.0.0.1:5432/modu_trend";
  const out = redactDsn(dsn);
  check("B · 口令打星、用户名留着（排障要看是谁连的）", out.includes("modu_ro:***@") && !out.includes("s3cr3t"), out);
  check("B · 无口令的连接串不被破坏", redactDsn("postgres://127.0.0.1:5432/db") === "postgres://127.0.0.1:5432/db");
  check("B · 库名/端口/用户段都还在（脱敏不能顺手吞掉连接信息）", /modu_ro:\*\*\*@127\.0\.0\.1:5432\/modu_trend/.test(out), out);
}

/* ---------------------------------------------------------------- C. 前置检查 */
{
  const bare = path.join(tmp, "not-a-project");
  fs.mkdirSync(path.join(bare, ".modu"), { recursive: true });
  check("C · 没有 .modu/project.json 的目录直接拒（路径写错=搬错库）", expectCode(() => assertProjectDir(bare), "PROJECT_INVALID") !== null);
  check("C · 真项目目录放行", (() => { try { assertProjectDir(projectDir); return true; } catch { return false; } })());

  const lockPath = `${path.resolve(path.join(projectDir, ".modu", ".data"))}.lock`;
  const writeLock = (pid) =>
    fs.writeFileSync(lockPath, JSON.stringify({ token: "t-1", pid, hostname: os.hostname(), startedAt: Date.now(), projectDir }));
  writeLock(process.pid);
  const held = await expectCodeAsync(assertDataDirFree(projectDir), "SERVE_RUNNING");
  check("C · serve 还占着数据目录 → 拒绝（与 modu restore 同一把锁）", held !== null, held?.message);
  check("C · 拒绝时说得出是谁占的（pid 进报错，不是只说「被占用」）", held !== null && String(held.message).includes(`pid ${process.pid}`), held?.message);
  writeLock(2_147_483_000);
  const stale = await expectCodeAsync(assertDataDirFree(projectDir), "SERVE_RUNNING");
  check("C · 陈旧锁（pid 不存在）放行，不必先删锁文件", stale === null);
  fs.rmSync(lockPath);
  check("C · 没有锁文件 = 没人写这份库，放行", (await expectCodeAsync(assertDataDirFree(projectDir), "SERVE_RUNNING")) === null);
}

/* ---------------------------------------------------------------- D. 计划（纯函数） */
{
  const row = (fq, srcCount = 0, dstCount = 0, targetExists = true) => ({
    fq,
    schema: fq.split(".")[0],
    table: fq.split(".")[1],
    cols: [{ name: "id", dataType: "integer" }],
    srcCount,
    dstCount,
    targetExists,
  });
  const { ordered, cyclic } = orderByDependency([row("modu_app.child"), row("modu_app.parent")], [
    { parent: "modu_app.parent", child: "modu_app.child" },
  ]);
  check("D · 父表排在子表前面（插入顺序要求）", ordered[0].fq === "modu_app.parent" && cyclic === false, ordered.map((r) => r.fq));
  const cycle = orderByDependency([row("a.b"), row("c.d")], [
    { parent: "a.b", child: "c.d" },
    { parent: "c.d", child: "a.b" },
  ]);
  check("D · 外键成环：不丢表、如实标 cyclic（不假装排好了）", cycle.ordered.length === 2 && cycle.cyclic === true, cycle);
  check("D · 环外还要求同层按字典序（可复现的排序，不靠 Map 遍历顺序）", orderByDependency([row("s.b"), row("s.a")], []).ordered.map((r) => r.fq).join() === "s.a,s.b");

  const sql = truncateStatement([row("modu_app.parent"), row("modu_app.child")]);
  check("D · 互相引用的表用**同一条** truncate 清（分开清会撞外键）", /"modu_app"\."parent", "modu_app"\."child"/.test(sql), sql);
  check("D · 绝不带 cascade（cascade 会连带清空计划外的表 = 静默丢数据）", !/cascade/i.test(sql), sql);

  const p = partitionPlan([row("s.gone", 5, 0, false), row("s.full", 5, 3), row("s.empty", 5, 0)], { force: false });
  check("D · 目标无表 → 跳过（不是建表，也不报错）", p.skipped.map((r) => r.fq).join() === "s.gone", p.skipped);
  check("D · 目标非空且未 --force → blocked", p.blocked.map((r) => r.fq).join() === "s.full", p.blocked);
  check("D · 空表照常搬", p.copy.map((r) => r.fq).join() === "s.empty", p.copy);
  const forced = partitionPlan([row("s.full", 5, 3)], { force: true });
  check("D · --force 才把非空表放进 copy", forced.copy.length === 1 && forced.blocked.length === 0, forced);
}

/* ---------------------------------------------------------------- E. 端到端（真 PGlite ↔ 真 PGlite） */
{
  const srcApp = await PGlite.create();
  // 注入串走绑定参数（拿 SQL 字面量拼它，第一次跑就真把自己的夹具表 drop 掉了——试过一次）
  const INJECT = "'); drop table modu_app.child; --";
  await srcApp.exec(`
    create schema modu_app;
    create table modu_app.parent (id serial primary key, name text not null);
    create table modu_app.child (id serial primary key, parent_id integer references modu_app.parent(id), payload jsonb);
    create table modu_app.orphan (id text primary key);
  `);
  await srcApp.query(`insert into modu_app.parent (id, name) values (1, '第一单'), (2, $1)`, [INJECT]);
  await srcApp.exec(`
    insert into modu_app.child (id, parent_id, payload) values (10, 1, '{"kind":"入库","qty":3}'), (11, 2, '{"kind":"出库","qty":1}');
    select setval('modu_app.parent_id_seq', 2, true);
  `);
  const srcSystem = await PGlite.create();
  await srcSystem.exec(`
    create table modu_audit_log (id text primary key, trace_id text);
    insert into modu_audit_log values ('a-1', 't-1'), ('a-2', 't-2');
  `);

  const openSource = async (dataDir) => {
    const db = dataDir.endsWith("app") ? srcApp : srcSystem;
    return { query: (sql, params) => db.query(sql, params), close: async () => {} };
  };
  const dataDirOf = (kind) => path.join(projectDir, ".modu", ".data", kind);

  const WRITE_SQL = /^(begin|truncate|insert|update|delete|commit|rollback)\b/i;
  /** 记录型目标包装：断言「发过哪些语句」与「一条都没发」都得靠它 */
  const record = (db) => {
    const statements = [];
    return {
      statements,
      async query(sql, params) {
        statements.push(String(sql).replace(/\s+/g, " ").trim().slice(0, 120));
        return db.query(sql, params);
      },
    };
  };
  const writes = (statements) => statements.filter((s) => WRITE_SQL.test(s) || /setval\(/i.test(s));

  // 目标：同结构空库
  const makeTarget = async () => {
    const db = await PGlite.create();
    await db.exec(`
      create schema modu_app;
      create table modu_app.parent (id serial primary key, name text not null);
      create table modu_app.child (id serial primary key, parent_id integer references modu_app.parent(id), payload jsonb);
      create table modu_app.orphan (id text primary key);
      create table modu_audit_log (id text primary key, trace_id text);
    `);
    return db;
  };

  const target = await makeTarget();
  const rec = record(target);
  const result = await runMigration({ projectDir, target: rec, dataDirOf, openSource, line: () => {} });
  check(
    "E · 端到端搬完：四张表（app 三张 + system 一张）逐表行数核对通过",
    result.written && result.copied.length === 4 && result.copied.every((c) => c.rows >= 0),
    result.copied,
  );
  const parentRows = await target.query(`select id, name from modu_app.parent order by id`);
  check("E · 父子表都落了地，且没撞外键（顺序错的话 PG 直接拒）", parentRows.rows.length === 2, parentRows.rows);
  const inj = await target.query(`select name from modu_app.parent where id = 2`);
  check(
    "E · 含 `\'); drop table …` 的行值原样落库、表还在（值走占位符，绝不拼 SQL）",
    inj.rows[0]?.name === INJECT && (await target.query(`select count(*)::text as n from modu_app.child`)).rows[0].n === "2",
    inj.rows,
  );
  const payload = await target.query(`select payload->>'kind' as kind, (payload->>'qty')::int as qty from modu_app.child order by id`);
  check("E · jsonb 原样落库（入库/出库 + 数量，不是 [object Object]）", payload.rows[0]?.kind === "入库" && payload.rows[0]?.qty === 3, payload.rows);
  const seqAfter = await target.query(`insert into modu_app.parent (name) values ('搬完自己加的') returning id`);
  check("E · 自增序列续到 max+1（搬进来的 id 撞到新行的先序不存在）", Number(seqAfter.rows[0]?.id) === 3, seqAfter.rows);
  const auditRows = await target.query(`select count(*)::text as n from modu_audit_log`);
  check("E · 骨架库 system 也在同一轮里搬走（不是只搬业务表）", auditRows.rows[0]?.n === "2", auditRows.rows);
  check("E · 语句顺序：begin → truncate → insert → setval → commit", (() => {
    const kinds = rec.statements.filter((s) => /^(begin|truncate|insert|commit|rollback)/i.test(s));
    return /begin/.test(kinds[0] ?? "") && /truncate/.test(kinds[1] ?? "") && /insert/.test(kinds[2] ?? "") && /commit/.test(kinds[kinds.length - 1] ?? "");
  })(), rec.statements.slice(0, 6));

  // 目标缺表 → 跳过
  {
    const t2 = await makeTarget();
    await t2.exec(`drop table modu_app.orphan`);
    const lines = [];
    const r2 = await runMigration({ projectDir, target: t2, dataDirOf, openSource, line: (s) => lines.push(s) });
    const skipped = await t2.query(`select 1 from information_schema.tables where table_schema='modu_app' and table_name='orphan'`);
    check("E · 目标 PG 没有的表跳过并如实打印（脚本不建表：结构归平台迁移）", r2.skipped.join() === "modu_app.orphan" && skipped.rows.length === 0 && lines.some((l) => l.includes("跳过 modu_app.orphan")), { skipped: r2.skipped, lines: lines.filter((l) => l.includes("跳过")) });
    await t2.close();
  }

  // 目标已有数据：缺省拒绝
  {
    const t3 = await makeTarget();
    await t3.exec(`insert into modu_app.parent (id, name) values (99, '目标库原有的一行')`);
    const rec3 = record(t3);
    const err = await expectCodeAsync(
      runMigration({ projectDir, target: rec3, dataDirOf, openSource, line: () => {} }),
      "TARGET_NOT_EMPTY",
    );
    check("E · 目标库非空且没 --force → 整体拒绝（这是默认，不是提示）", err !== null, err?.message);
    check("E · 拒绝时报出「几张」并在逐行明细里点名表与行数（可操作，不是「配置错误」）", err !== null && /有 1 张表已有行/.test(err.message) && err.detail.some((l) => l.includes("modu_app.parent") && l.includes("目标 1 行") && l.includes("源 2 行")), { message: err?.message, detail: err?.detail });
    check("E · 拒绝发生在**任何写之前**（一条 begin/truncate 都没发）", writes(rec3.statements).length === 0, rec3.statements);
    const keep = await t3.query(`select name from modu_app.parent where id = 99`);
    check("E · 被拒之后目标库保持原样（源数据一行没进去）", keep.rows.length === 1 && (await t3.query(`select count(*)::text as n from modu_app.child`)).rows[0].n === "0", keep.rows);

    // dry-run：出计划、零写
    const rec4 = record(t3);
    const lines = [];
    const r4 = await runMigration({ projectDir, target: rec4, dataDirOf, openSource, dryRun: true, line: (s) => lines.push(s) });
    check("E · --dry-run 零写入（只读探测，写语句一条不发）", r4.written === false && writes(rec4.statements).length === 0, rec4.statements);
    check("E · --dry-run 把「需要 --force」说在计划里，而不是让人空跑一次才知道", lines.some((l) => l.includes("需 --force")), lines);

    // --force：源覆盖目标
    const rec5 = record(t3);
    const r5 = await runMigration({ projectDir, target: rec5, dataDirOf, openSource, force: true, line: () => {} });
    const gone = await t3.query(`select count(*)::text as n from modu_app.parent where id = 99`);
    const total = await t3.query(`select count(*)::text as n from modu_app.parent`);
    check("E · --force 才清空覆盖：目标原有的行消失、终态等于源库（重跑幂等）", r5.written && gone.rows[0].n === "0" && total.rows[0].n === "2", { gone: gone.rows, total: total.rows });
    await t3.close();
  }

  // 行数核对不符 → 整轮回滚，绝不提交
  {
    const t6 = await makeTarget();
    await t6.exec(`insert into modu_app.parent (id, name) values (99, '不该被冲掉的一行')`);
    const liar = {
      // 假装 insert 写成功、其实一行没落：唯一能造出「提交了才发现行数不对」的手段
      async query(sql, params) {
        if (/^insert into/i.test(String(sql))) return { rows: [] };
        return t6.query(sql, params);
      },
    };
    const err = await expectCodeAsync(
      runMigration({ projectDir, target: liar, dataDirOf, openSource, force: true, line: () => {} }),
      "ROW_COUNT_MISMATCH",
    );
    check("E · 行数不符即 ROW_COUNT_MISMATCH（不是打一行警告继续走）", err !== null, err?.message);
    check("E · 报错说清是哪张表 + 源/目标各自行数", err !== null && err.message.includes("modu_app.parent") && /\d+ \/ 目标 \d+/.test(err.message), err?.message);
    const still = await t6.query(`select count(*)::text as n from modu_app.parent`);
    check("E · 核对在**提交前**：不符则整轮回滚，目标库一行没动（半搬的库比空库危险）", still.rows[0]?.n === "1", still.rows);
    await t6.close();
  }

  // 一个 dataDir 缺失：跳过而不是炸
  {
    const onlyApp = (kind) => (kind === "app" ? dataDirOf("app") : path.join(tmp, "不存在"));
    const lines = [];
    const t7 = await makeTarget();
    const r7 = await runMigration({ projectDir, target: t7, dataDirOf: onlyApp, openSource, line: (s) => lines.push(s) });
    check("E · 只有一份 dataDir 的项目也能搬（缺的那份如实跳过）", r7.written && r7.copied.length === 3 && lines.some((l) => l.includes("骨架库 system")), { copied: r7.copied.length, lines });
    await t7.close();
  }

  // --only 指向源库没有的表
  {
    const t8 = await makeTarget();
    const err = await expectCodeAsync(
      runMigration({ projectDir, target: t8, dataDirOf, openSource, only: ["modu_app.nope"], line: () => {} }),
      "TABLE_NOT_IN_SOURCE",
    );
    check("E · --only 写错表名：拒绝并列出可搬的表（不是静默搬 0 张）", err !== null && err.detail.some((l) => l.includes("modu_app.parent")), err?.detail);
    await t8.close();
  }

  // FK 对查询真的能从目标库读出来（排序的数据来源）
  {
    const t9 = await makeTarget();
    const pairs = await foreignKeyPairs(t9);
    check("E · 外键依赖从目标库 pg_constraint 读（父子顺序不是猜的）", pairs.some((p) => p.parent === "modu_app.parent" && p.child === "modu_app.child"), pairs);
    await t9.close();
  }

  await srcApp.close();
  await srcSystem.close();
  await target.close();
}

/* ---------------------------------------------------------------- F. 注册纪律 */
{
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  check("F · npm run migrate:pg-data 指向本脚本", (pkg.scripts?.["migrate:pg-data"] ?? "").includes("scripts/migrate-pglite-to-pg.ts"), pkg.scripts?.["migrate:pg-data"]);
  check("F · 门禁已注册（verify:migrate-pg）", (pkg.scripts?.["verify:migrate-pg"] ?? "").includes("scripts/verify-migrate-pg.ts"), pkg.scripts?.["verify:migrate-pg"]);
  // verify:all 有两种形态：旧的 `npm run a && npm run b` 长串，与收集式脚本（清单在 SEQ 里）。
  // 只抽 SEQ 字面量：同文件的 EXCLUDED 是刻意不进全量的门禁，一起扫进来这条断言就失去意义。
  const seqSrc = fs.readFileSync(path.join(root, "scripts/verify-all.mjs"), "utf8");
  const seqStart = seqSrc.indexOf("const SEQ = [");
  const seqEnd = seqStart >= 0 ? seqSrc.indexOf("];", seqStart) : -1;
  const inSeq = seqEnd > seqStart && seqSrc.slice(seqStart, seqEnd).includes('"verify:migrate-pg"');
  check("F · 进了 verify:all 链（否则改了也没人在 CI 前跑到）", (pkg.scripts?.["verify:all"] ?? "").includes("verify:migrate-pg") || inSeq);
  const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
  check("F · AGENTS §七 有 verify:migrate-pg 这一行（新增门禁先登记再落地）", agents.includes("verify:migrate-pg"));
  const deploy = fs.readFileSync(path.join(root, "docs/requirements/deployment.md"), "utf8");
  check("F · deployment.md 写了命令入口（部署手册里没有=等于没有）", deploy.includes("migrate:pg-data") && deploy.includes("verify:migrate-pg"));

  const src = fs.readFileSync(path.join(root, "scripts/migrate-pglite-to-pg.ts"), "utf8");
  check("F · 源码里没有个人绝对路径（本条就是收编的原始缺陷：/Users/<某人>）", !/["'`]\/Users\//.test(src), src.match(/["'`]\/Users\/[^"'`]+/g));
  check("F · DSN 不从 argv 取（只认环境变量：命令行会进 shell 历史与 ps）", !/argv\[\d\][^\n]*dsn/i.test(src) && src.includes("MODU_PG_DSN"));
  check("F · 错误码表就是文档里那六个（加码要同步改文档与门禁）", ERROR_CODES.length === 6, ERROR_CODES);
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log("\n────────────────────────────────────────────────────────────");
if (failed === 0) {
  console.log(`✓ PGlite→真 PG 数据搬运：${passed} 项全部通过`);
  process.exit(0);
}
console.log(`✗ PGlite→真 PG 数据搬运：${passed} 通过 / ${failed} 失败：${failures.join("；")}`);
process.exit(1);
