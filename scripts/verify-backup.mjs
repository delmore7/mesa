#!/usr/bin/env node
/**
 * 备份/恢复契约（矩阵 O.backup，P1）：`modu backup` / `modu restore`。
 *
 * 为什么必须门禁：这两个命令是**唯一**能在 dataDir 被写坏/误删后把业务数据拿回来的通道。
 * 备份错（少一个库、静默成功）和恢复错（覆盖错项目、半途失败留下坏库）都比没有更危险——
 * 「以为有备份」比「没有备份」更致命。所以断言全部围绕**失败语义**与**破坏性边界**。
 *
 *   node scripts/verify-backup.mjs
 *
 * 断言：
 *   B1 空项目：没有任何库时备份**失败并说明原因**（不产出空壳备份骗人）
 *   B2 正常备份：两个库（system/app）都进备份，清单含表名与字节数，备份文件可读
 *   B3 备份是只读操作：备份前后库目录内容不变（不启动服务、不跑迁移）
 *   B4 恢复：清空目标后从备份恢复，**数据真的回来了**（写一行再查出来）
 *   B5 破坏性边界：目标已有库且没给 --force → 拒绝，且**不动**现有数据
 *   B6 --force：先自动备份现有库再覆盖（安全网存在且可恢复）
 *   B7 坏备份文件：魔数不符/截断 → 明确失败，不静默成功
 *   B8 --dry-run：报告将要做什么，不产生任何文件
 *   B9 清单不含凭据：备份清单里不得出现 passwordHash / token / secret 字段
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const cli = path.join(root, "modu-server", "src", "cli.ts");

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}
const section = (title) => console.log(`\n=== ${title} ===`);

function run(args) {
  try {
    const out = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: "pipe", timeout: 120_000 });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const sandbox = mkdtempSync(path.join(tmpdir(), "modu-backup-"));
const project = path.join(sandbox, "proj");
mkdirSync(path.join(project, ".modu"), { recursive: true });

/** 用 PGlite 直接建库写数据（模拟「服务跑过、库里有业务数据」） */
async function seedDb(kind, table, rows) {
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = path.join(project, ".modu", ".data", kind);
  mkdirSync(dir, { recursive: true });
  const db = await PGlite.create({ dataDir: dir });
  try {
    await db.exec(`create table if not exists ${table} (id text primary key, v text)`);
    for (const [id, v] of rows) await db.query(`insert into ${table} (id, v) values ($1,$2)`, [id, v]);
  } finally {
    await db.close();
  }
}

/** 直接读库（验证恢复后数据真的在） */
async function readDb(kind, sql) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir: path.join(project, ".modu", ".data", kind) });
  try {
    const result = await db.query(sql);
    return result.rows;
  } finally {
    await db.close();
  }
}

function snapshotDir(dir) {
  const out = [];
  const walk = (current) => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(dir, full)}:${statSync(full).size}`);
    }
  };
  walk(dir);
  return out.sort().join("|");
}

// ---------------------------------------------------------------- B1 空项目
section("B1 空项目：没有库时拒绝备份");
{
  const empty = path.join(sandbox, "empty");
  mkdirSync(path.join(empty, ".modu"), { recursive: true });
  const result = run(["backup", "--project", empty, "--json"]);
  const parsed = JSON.parse(result.out.slice(result.out.indexOf("{")));
  check("没有任何库时备份失败（退出码非 0）", result.code !== 0, result.code);
  check("失败原因可读（提到「库」而不是空报错）", parsed.problems?.some((item) => item.includes("库")), parsed.problems);
}

// ---------------------------------------------------------------- 造数据
section("B0 造两个库（骨架库 + 项目库各一张表）");
await seedDb("system", "modu_cmd_entity", [["k1", "skeleton"]]);
await seedDb("app", "biz_rows", [["r1", "业务一"], ["r2", "业务二"]]);
check("两个库都已初始化（PG_VERSION 存在）", existsSync(path.join(project, ".modu", ".data", "system", "PG_VERSION")) && existsSync(path.join(project, ".modu", ".data", "app", "PG_VERSION")));

// ---------------------------------------------------------------- B2 正常备份
section("B2 备份：两个库都进备份，清单可读");
const beforeSnapshot = snapshotDir(path.join(project, ".modu", ".data"));
const backupResult = run(["backup", "--project", project, "--json"]);
let backupFile = "";
let manifest = undefined;
{
  check("备份成功（退出码 0）", backupResult.code === 0, backupResult.out.slice(0, 300));
  try {
    const parsed = JSON.parse(backupResult.out.slice(backupResult.out.indexOf("{")));
    backupFile = parsed.output;
    manifest = parsed.manifest;
  } catch (error) {
    check("备份结果可解析", false, String(error));
  }
  check("产出备份文件存在", typeof backupFile === "string" && existsSync(backupFile), backupFile);
  check("清单文件存在（.<name>.json）", typeof backupFile === "string" && existsSync(backupFile.replace(/\.modubak$/, ".json")));
  check("两个库都在清单里（system + app）", manifest?.databases?.length === 2 && manifest.databases.map((db) => db.kind).sort().join(",") === "app,system", manifest?.databases?.map((db) => db.kind));
  check("清单记录了表名（便于判断「这份备份含什么」）", manifest?.databases?.every((db) => Array.isArray(db.tables) && db.tables.length > 0), manifest?.databases?.map((db) => db.tables));
  check("清单记录了字节数（>0）", manifest?.databases?.every((db) => db.bytes > 0), manifest?.databases?.map((db) => db.bytes));
  check("source 是相对路径（备份可换机器恢复）", manifest?.databases?.every((db) => !path.isAbsolute(db.source)), manifest?.databases?.map((db) => db.source));
}

// ---------------------------------------------------------------- B3 只读
section("B3 备份是只读操作（不动库目录）");
{
  const afterSnapshot = snapshotDir(path.join(project, ".modu", ".data"));
  check("备份前后库目录内容完全一致", beforeSnapshot === afterSnapshot);
}

// ---------------------------------------------------------------- B4 恢复
section("B4 恢复：清空后数据真的回来");
{
  const dataDir = path.join(project, ".modu", ".data");
  rmSync(dataDir, { recursive: true, force: true });
  check("先确认库已清空", !existsSync(path.join(dataDir, "app")));
  const restored = run(["restore", "--project", project, "--from", backupFile, "--json"]);
  check("恢复成功（退出码 0）", restored.code === 0, restored.out.slice(0, 300));
  const rows = await readDb("app", "select id, v from biz_rows order by id");
  check("项目库业务行已恢复（2 行且内容一致）", rows.length === 2 && rows[0].v === "业务一" && rows[1].v === "业务二", rows);
  const skeleton = await readDb("system", "select id from modu_cmd_entity");
  check("骨架库也已恢复", skeleton.length === 1 && skeleton[0].id === "k1", skeleton);
}

// ---------------------------------------------------------------- B5 破坏性边界
section("B5 目标已有库且未 --force：拒绝且不动数据");
{
  const snapshot = snapshotDir(path.join(project, ".modu", ".data"));
  const refused = run(["restore", "--project", project, "--from", backupFile, "--json"]);
  check("拒绝覆盖（退出码非 0）", refused.code !== 0, refused.code);
  check("提示里给出 --force 这条路（不是只说「失败」）", refused.out.includes("--force"), refused.out.slice(0, 300));
  check("现有数据未被改动", snapshotDir(path.join(project, ".modu", ".data")) === snapshot);
}

// ---------------------------------------------------------------- B6 --force 安全网
section("B6 --force：先自动备份现有库再覆盖");
{
  // 先改一行，验证 --force 后确实被备份回滚到备份时点的一致性
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = path.join(project, ".modu", ".data", "app");
  const db = await PGlite.create({ dataDir: dir });
  await db.query("insert into biz_rows (id, v) values ($1,$2)", ["r3", "后加的行"]);
  await db.close();
  const forced = run(["restore", "--project", project, "--from", backupFile, "--force", "--json"]);
  check("--force 恢复成功", forced.code === 0, forced.out.slice(0, 300));
  let parsed = {};
  try {
    parsed = JSON.parse(forced.out.slice(forced.out.indexOf("{")));
  } catch {
    /* 忽略 */
  }
  check("恢复前自动备份存在（安全网）", typeof parsed.safetyBackup === "string" && existsSync(parsed.safetyBackup), parsed.safetyBackup);
  check("安全网备份文件确实有内容（>0 字节）", typeof parsed.safetyBackup === "string" && statSync(parsed.safetyBackup).size > 0, parsed.safetyBackup);
  const rows = await readDb("app", "select id from biz_rows order by id");
  check("数据回到备份时点（后加的行不在了）", rows.length === 2 && !rows.some((row) => row.id === "r3"), rows);
}

// ---------------------------------------------------------------- B7 坏备份文件
section("B7 坏备份文件：明确失败，不静默");
{
  const badMagic = path.join(sandbox, "bad-magic.modubak");
  writeFileSync(badMagic, Buffer.from("NOTABACKUPFILE-xxxx"));
  const result = run(["restore", "--project", project, "--from", badMagic, "--force", "--json"]);
  check("魔数不符 → 失败", result.code !== 0, result.code);
  check("错误说明「不是 modu 备份文件」", result.out.includes("不是 modu 备份文件"), result.out.slice(0, 300));

  const truncated = path.join(sandbox, "truncated.modubak");
  writeFileSync(truncated, readFileSync(backupFile).subarray(0, 40));
  const result2 = run(["restore", "--project", project, "--from", truncated, "--force", "--json"]);
  check("截断文件 → 失败（不产出半个库）", result2.code !== 0, result2.code);
}

// ---------------------------------------------------------------- B8 dry-run
section("B8 --dry-run：报告但不落文件");
{
  const outFile = path.join(sandbox, "dry", "x.modubak");
  const result = run(["backup", "--project", project, "--out", path.join(sandbox, "dry", "x"), "--dry-run", "--json"]);
  check("dry-run 退出码 0", result.code === 0, result.code);
  check("dry-run 不产生备份文件", !existsSync(outFile), outFile);
  const parsed = JSON.parse(result.out.slice(result.out.indexOf("{")));
  check("dry-run 报告将要写入的路径", typeof parsed.output === "string" && parsed.output.length > 0, parsed.output);
}

// ---------------------------------------------------------------- B9 无凭据
section("B9 备份清单不含凭据");
{
  const manifestText = readFileSync(backupFile.replace(/\.modubak$/, ".json"), "utf8");
  const leaked = /passwordHash|password_hash|apiKey|secret|tokenRef/i.test(manifestText);
  check("清单里没有 passwordHash/token/secret 字段", !leaked, manifestText.slice(0, 300));
}

// ---------------------------------------------------------------- B10 运行中的 serve
section("B10 serve 正在跑：恢复必须拒绝（否则把它脚下的库抽走）");
{
  const lockPath = path.join(project, ".modu", ".data.lock");
  const writeLock = (pid) => writeFileSync(lockPath, JSON.stringify({
    token: `t-${pid}`,
    pid,
    hostname: hostname(),
    startedAt: Date.now(),
    projectDir: project,
  }));

  // 活着的持有者（本进程）→ 拒绝
  writeLock(process.pid);
  const refused = run(["restore", "--project", project, "--from", backupFile, "--force", "--json"]);
  check("有活着的 serve 时恢复失败（退出码非 0）", refused.code !== 0, refused.code);
  check("提示点明「正被一个 serve 占用」", refused.out.includes("正被一个 serve 占用"), refused.out.slice(0, 400));
  check("提示给出持锁 pid", refused.out.includes(`pid ${process.pid}`), refused.out.slice(0, 400));
  const rowsAfter = await readDb("app", "select id from biz_rows");
  check("被拒绝时数据没动（还是 2 行）", rowsAfter.length === 2, rowsAfter.length);

  // 持有者已死（pid 不存在）→ 视为陈旧，恢复照常
  writeLock(999_999);
  const allowed = run(["restore", "--project", project, "--from", backupFile, "--force", "--json"]);
  check("持有者已死（陈旧锁）时恢复照常成功", allowed.code === 0, allowed.out.slice(0, 400));
  rmSync(lockPath, { force: true });
}

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n备份/恢复契约：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
