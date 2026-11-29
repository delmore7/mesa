#!/usr/bin/env node
/**
 * B1 存储逻辑化 single 布局门禁：`node scripts/verify-storage-single.mjs`
 *
 * `MODU_STORAGE_LAYOUT=single` = 一个 PGlite 实例、三段逻辑 schema
 * （`modu_sys` 前缀表 / `modu_rt` / `modu_app`）同库（rollout-plan「B1 设计定案」）。
 * 零外网（本机回环 + 临时沙箱）。断言：
 *  1. single 布局 serve 就绪，**不再创建 system/app 两级子目录**（目录形状 = 单实例）
 *  2. 命令写入 `modu_app.*` 真表（业务行为与 dual 布局一致）
 *  3. 同一实例三段并存：`modu_rt.modu_rt_meta`（rt 段 meta）+ `modu_cmd_entity`（sys 前缀表）+ `modu_app.ping`（app 段）
 *  4. dual 缺省布局不受影响：verify:multi-app §6 继续钉死「骨架库与项目库分离」
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-storage-single-"));
const PORT = 36500 + (process.pid % 200) + 500;

let passed = 0;
let failed = 0;
const failures = [];
let exitCode = 0;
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probeFree(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
    socket.setTimeout(800, () => {
      socket.destroy();
      resolve(true);
    });
  });
}

async function getJson(url, options = {}) {
  try {
    const response = await fetch(url, options);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

async function query(dataDir, sql) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create({ dataDir });
  try {
    return await db.query(sql);
  } finally {
    await db.close();
  }
}

/** CLI 的 --json 输出前面可能带 [modu-server] 日志行（openServerDb 升级日志）；从第一个 `{"ok"` 起截取 */
function parseTailJson(text) {
  const match = String(text).match(/\{\s*"ok"/);
  if (!match) return undefined;
  try {
    return JSON.parse(String(text).slice(match.index));
  } catch {
    return undefined;
  }
}

const appDir = path.join(sandbox, "single-a");
try {
  const modu = path.join(appDir, ".modu");
  mkdirSync(modu, { recursive: true });
  writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: "single-a", title: "single 布局自检", defaultRoute: "/" }));
  writeFileSync(
    path.join(modu, "models.json"),
    JSON.stringify([
      {
        version: 1,
        id: "ping",
        table: "ping",
        title: "心跳",
        columns: [
          { name: "tag", type: "string" },
          { name: "payload", type: "json" },
          { name: "ok", type: "boolean" },
        ],
      },
    ]),
  );
  writeFileSync(
    path.join(modu, "commands.json"),
    JSON.stringify([
      {
        id: "single-a.ping",
        permission: null,
        idempotentBy: ["tag"],
        slots: { decide: [{ expr: '"auto"', into: "decision" }] },
        persist: [{ kind: "insert", resource: "modu_app.ping", values: { tag: "$input.tag", payload: "$decision", ok: true } }],
      },
    ]),
  );
  for (const file of ["integrations.json", "rules.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(modu, file), "[]");
  }

  console.log("=== 1. single 布局 serve ===");
  check(`端口 ${PORT} 空闲`, await probeFree(PORT), PORT);
  const dataRoot = path.join(modu, ".data");
  writeFileSync(path.join(sandbox, "apps.json"), JSON.stringify({ apps: [{ app: "single-a", dir: appDir }] }, null, 2));
  let child = spawn(
    process.execPath,
    ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"],
    {
      cwd: root,
      env: {
        ...process.env,
        MODU_STORAGE_LAYOUT: "single",
        MODU_APPS_FILE: path.join(sandbox, "apps.json"),
        VITE_PORT_SERVER: String(PORT),
        MODU_AUTH_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));
  const deadline = Date.now() + 120_000;
  let healthy;
  while (Date.now() < deadline) {
    healthy = await getJson(`http://127.0.0.1:${PORT}/health`);
    if (healthy.status === 200) break;
    await sleep(400);
  }
  check("single 布局 serve 就绪", healthy?.status === 200, log.slice(-500));
  check("不再创建 system/app 两级子目录（目录形状 = 单实例）", existsSync(dataRoot) && !existsSync(path.join(dataRoot, "system")) && !existsSync(path.join(dataRoot, "app")), dataRoot);

  console.log("=== 2. 命令写入 modu_app.*（业务行为与 dual 一致）===");
  const write = await getJson(`http://127.0.0.1:${PORT}/api/app/single-a/cmd/single-a.ping`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-modu-actor": "verify" },
    body: JSON.stringify({ input: { tag: "tag-single" } }),
  });
  check("命令写入成功", write.body?.ok === true, write.body);

  console.log("=== 3. 同一实例三段并存（停服直查）===");
  child.kill("SIGTERM");
  await sleep(2500);
  const rows = await query(dataRoot, "select tag, payload, ok from modu_app.ping order by tag");
  check("app 段：modu_app.ping 落真表", rows.rows.length === 1 && rows.rows[0].tag === "tag-single", rows.rows);
  const rt = await query(dataRoot, "select count(*)::int as count from modu_rt.modu_rt_meta");
  check("rt 段：modu_rt.modu_rt_meta 已立段（同库可查；版本行随搬移批次入列）", rt.rows.length === 1, rt.rows);
  const sys = await query(dataRoot, "select count(*)::int as count from modu_cmd_entity");
  check("sys 段：modu_cmd_entity（sys 前缀表）同库存在", Number(sys.rows[0]?.count ?? 0) >= 0 && sys.rows.length === 1, sys.rows);
  const auditView = await query(dataRoot, "select count(*)::int as count from modu_app.v_audit_trail");
  check("跨段只读视图：modu_app.v_audit_trail 已建成可查（B1 退出条件）", auditView.rows.length === 1 && Number(auditView.rows[0].count) >= 1, auditView.rows);
  let viewWrite = "insert-actually-succeeded";
  try {
    await query(dataRoot, "insert into modu_app.v_audit_trail (id, command) values ('x', 'y')");
  } catch (error) {
    viewWrite = String(error.message ?? error).slice(0, 120);
  }
  check("跨段视图只读（insert 被拒）", viewWrite !== "insert-actually-succeeded", viewWrite);

  console.log("=== 4. 备份/恢复演练（single 整库单载体，B1 退出条件）===");
  const backupRun = spawnSync(
    process.execPath,
    ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "backup", "--project", appDir, "--out", path.join(sandbox, "single-bak"), "--json"],
    { cwd: root, env: { ...process.env, MODU_STORAGE_LAYOUT: "single" }, encoding: "utf8", timeout: 120_000 },
  );
  let backup;
  backup = parseTailJson(backupRun.stdout);
  if (!backup) backup = { ok: false, problems: String(backupRun.stderr).slice(-200) };
  check(
    "single 布局整库备份：单载体 kind=single、source=.modu/.data",
    backup.ok === true && backup.manifest?.databases?.length === 1 && backup.manifest.databases[0].kind === "single" && backup.manifest.databases[0].source === ".modu/.data",
    backup.manifest?.databases ?? backup,
  );
  const restoreRun = spawnSync(
    process.execPath,
    ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "restore", "--project", appDir, "--from", backup.output, "--force", "--json"],
    { cwd: root, env: { ...process.env, MODU_STORAGE_LAYOUT: "single" }, encoding: "utf8", timeout: 180_000 },
  );
  let restore;
  try {
    restore = JSON.parse(restoreRun.stdout || "{}");
  } catch {
    restore = { ok: false, problems: String(restoreRun.stderr).slice(-200) };
  }
  check("整库恢复（--force 覆盖）成功且载体回指 single", restore.ok === true && restore.restored?.[0]?.kind === "single", restore);
  const rowsAfter = await query(dataRoot, "select tag from modu_app.ping order by tag");
  check("恢复后数据完整（modu_app.ping 行还在）", rowsAfter.rows.length === 1 && rowsAfter.rows[0].tag === "tag-single", rowsAfter.rows);

  console.log("=== 5. 搬移演练：dual 双目录 → single 三段（migrate-dual-to-single）===");
  const dualDir = path.join(sandbox, "dual-a");
  const dualModu = path.join(dualDir, ".modu");
  mkdirSync(dualModu, { recursive: true });
  writeFileSync(path.join(dualModu, "project.json"), JSON.stringify({ version: 1, id: "dual-a", title: "搬移演练", defaultRoute: "/" }));
  const sysDir = path.join(dualModu, ".data", "system");
  const dualAppDir = path.join(dualModu, ".data", "app");
  // 造 dual 源：system 骨架表（MIGRATIONS 幂等建）+ 一条审计行；app 库一张业务表一行
  {
    const { openServerDb } = await import(path.join(root, "modu-server", "src", "store.ts"));
    const dualServerDb = await openServerDb({ dataDir: sysDir });
    await dualServerDb.query("insert into modu_audit_log (id, command, status) values ('probe-1', 'dual.probe', 'ok')");
    await dualServerDb.close();
  }
  {
    const { PGlite } = await import("@electric-sql/pglite");
    const dualAppDb = await PGlite.create({ dataDir: dualAppDir });
    await dualAppDb.query("create schema if not exists modu_app");
    await dualAppDb.query("create table if not exists modu_app.ledger (id text primary key, amount int)");
    await dualAppDb.query("insert into modu_app.ledger values ('l-1', 7)");
    await dualAppDb.close();
  }
  // 布局闸门：dual 部署没设 single env → 拒绝搬（防旧路径读到空库）
  const dualDenied = spawnSync(
    process.execPath,
    ["--no-warnings", path.join(root, "scripts", "migrate-dual-to-single.ts"), "--project", dualDir, "--json"],
    { cwd: root, encoding: "utf8", timeout: 120_000 },
  );
  check("搬移布局闸门：未设 MODU_STORAGE_LAYOUT=single → 拒绝", dualDenied.status !== 0, `${dualDenied.stdout}${dualDenied.stderr}`.slice(-200));
  const migrated = spawnSync(
    process.execPath,
    ["--no-warnings", path.join(root, "scripts", "migrate-dual-to-single.ts"), "--project", dualDir, "--json"],
    { cwd: root, env: { ...process.env, MODU_STORAGE_LAYOUT: "single" }, encoding: "utf8", timeout: 180_000 },
  );
  let migrateResult;
  migrateResult = parseTailJson(migrated.stdout);
  if (!migrateResult) migrateResult = { ok: false, problems: String(migrated.stderr).slice(-400) };
  check(
    "搬移成功（逐表行数对账通过）",
    migrateResult.ok === true && (migrateResult.counts ?? []).some((row) => row.fq.startsWith("modu_app.")),
    { status: migrated.status, stderr: String(migrated.stderr).slice(-400), result: migrateResult },
  );
  check("旧目录改名保留且移出 .data（回滚期不删）", !existsSync(sysDir) && !existsSync(dualAppDir) && (migrateResult.renamed?.length ?? 0) === 2, migrateResult.renamed);
  const migratedAudit = await query(path.join(dualModu, ".data"), "select status from modu_audit_log where id = 'probe-1'");
  check("sys 段数据在位（搬移后根库 modu_audit_log）", migratedAudit.rows.length === 1 && migratedAudit.rows[0].status === "ok", migratedAudit.rows);
  const migratedLedger = await query(path.join(dualModu, ".data"), "select amount from modu_app.ledger where id = 'l-1'");
  check("app 段数据在位（字节级搬移 modu_app.ledger）", migratedLedger.rows.length === 1 && Number(migratedLedger.rows[0].amount) === 7, migratedLedger.rows);
  const migratedView = await query(path.join(dualModu, ".data"), "select count(*)::int as count from modu_app.v_audit_trail");
  check("搬移后跨段视图已建（RT v1 条件满足）", migratedView.rows.length === 1, migratedView.rows);
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

const total = passed + failed;
console.log("\n" + "─".repeat(60));
if (failed === 0) {
  console.log(`✓ 存储布局（single）契约：${total} 项全部通过`);
} else {
  console.log(`✗ 存储布局（single）契约：${passed}/${total} 通过，失败：${failures.join("、")}`);
  exitCode = 1;
}
process.exit(exitCode);
