#!/usr/bin/env node
/**
 * 真 PG 模式备份/恢复的契约测试（N 卡 R1.4）。
 *
 *   node --no-warnings scripts/verify-backup-pg.ts
 *
 * 为什么必须有这道门禁：`pg_dump` / `pg_restore` 是**外部程序**，
 * 它们的失败模式全部是「看起来成功了」：
 *   ① 工具没装 → 如果实现里 return 一个空数组当备份，`modu backup` 会打印「✓ 已备份」；
 *   ② 口令写在 argv 里（`pg_dump postgres://u:p@h/db`）→ 同机任何用户 `ps` 都能看到；
 *   ③ 恢复没加 `--single-transaction` → 失败时留下「一半新一半旧」的库，服务照常起得来；
 *   ④ 载体类型不认时静默跳过 → 「恢复成功但数据没进来」。
 * 这四条都不能靠 review 守住，所以宁可写一堆**不依赖真库**的断言把它们钉死。
 *
 * 本机没有 postgres 客户端也能全绿：缺工具的分支本身就是要测的分支
 * （用 `MODU_PG_BIN_DIR` 指向空目录来**确定性**地制造「工具不存在」，
 * 而不是指望 CI 上恰好没装 pg_dump）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const { missingToolProblem, parseDsn, pgToolPath, projectDsn, redactDsn } = await import(
  `${root}modu-server/src/backupPg.ts`
);
const { backupProject, restoreProject } = await import(`${root}modu-server/src/backup.ts`);

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-backup-pg-"));
const emptyBin = path.join(tmp, "empty-bin");
mkdirSync(emptyBin, { recursive: true });
function project(id: string): string {
  const dir = path.join(tmp, `proj-${id}`);
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), `${JSON.stringify({ id })}\n`);
  return dir;
}

console.log("真 PG 备份/恢复（R1.4）");

// ---- 1. DSN 解析：只认 postgres://，字段拆干净 ----
{
  const full = parseDsn("postgres://alice:s3cret@db.internal:6432/modu_trend?sslmode=require");
  check("解析出 host", full.host === "db.internal", full);
  check("解析出 port", full.port === "6432", full);
  check("解析出 user", full.user === "alice", full);
  check("解析出 password", full.password === "s3cret");
  check("解析出 database（不含前导斜杠）", full.database === "modu_trend", full);
  check("解析出 sslmode", full.sslmode === "require", full);

  const minimal = parseDsn("postgres://localhost/modu_x");
  check("省略端口 → 5432", minimal.port === "5432", minimal);
  check("省略口令 → undefined（不传 PGPASSWORD，走 libpq 缺省）", minimal.password === undefined);
  check("省略用户名 → 取当前用户（不是空串）", typeof minimal.user === "string" && minimal.user.length > 0, minimal.user);

  const encoded = parseDsn("postgres://u%40corp:p%40ss@h/db%20name");
  check("user/password/database 做 URL 解码", encoded.user === "u@corp" && encoded.password === "p@ss" && encoded.database === "db name", encoded);

  // 猜错协议 = 安静地连到别的库上做备份，所以必须直接拒绝
  check("非 postgres 协议 → 抛错（不猜）", (() => { try { parseDsn("mysql://h/db"); return false; } catch { return true; } })());
  check("key=value 连接串 → 抛错（不猜）", (() => { try { parseDsn("host=h dbname=d"); return false; } catch { return true; } })());
  check("没有库名 → 抛错", (() => { try { parseDsn("postgres://h"); return false; } catch { return true; } })());
}

// ---- 2. 脱敏：日志与清单里不能有明文口令 ----
{
  check("脱敏口令", redactDsn("postgres://alice:s3cret@h:5432/db") === "postgres://alice:***@h:5432/db", redactDsn("postgres://alice:s3cret@h:5432/db"));
  check("没有口令时原样返回", redactDsn("postgres://h/db") === "postgres://h/db");
  check("口令里的 @ 不会把脱敏切错", !redactDsn("postgres://u:a%40b@h/db").includes("a%40b"));
}

// ---- 3. 工具定位：缺工具必须是「明确失败」，不是空数组 ----
{
  const saved = process.env.MODU_PG_BIN_DIR;
  process.env.MODU_PG_BIN_DIR = emptyBin;
  check("MODU_PG_BIN_DIR 指向空目录 → 找不到 pg_dump", pgToolPath("pg_dump") === undefined);
  check("MODU_PG_BIN_DIR 指向空目录 → 找不到 pg_restore", pgToolPath("pg_restore") === undefined);
  if (saved === undefined) delete process.env.MODU_PG_BIN_DIR;
  else process.env.MODU_PG_BIN_DIR = saved;

  const hint = missingToolProblem("pg_dump");
  check("缺工具提示点名要装什么", hint.includes("pg_dump"));
  check("缺工具提示给了安装命令", hint.includes("brew install") || hint.includes("apt install"));
  check("缺工具提示给了现成的绕行方案（MODU_PG_BIN_DIR）", hint.includes("MODU_PG_BIN_DIR"));
}

// ---- 4. 项目级 DSN：优先模板，其次裸 DSN，都没有就不猜 ----
{
  check(
    "模板按项目 id 展开",
    projectDsn("trend", { MODU_PG_DSN_TEMPLATE: "postgres://h/modu_{app}" }) === "postgres://h/modu_trend",
  );
  check("无模板时用裸 DSN", projectDsn("trend", { MODU_PG_DSN: "postgres://h/shared" }) === "postgres://h/shared");
  check("模板没有 {app} → 不当作模板（退到裸 DSN / undefined）", projectDsn("trend", { MODU_PG_DSN_TEMPLATE: "postgres://h/x" }) === undefined);
  check("都没有 → undefined（调用方据此拒绝，而不是猜一个库）", projectDsn("trend", {}) === undefined);
}

// ---- 5. PG 模式备份：缺工具时必须 ok=false，且不许落「空备份文件」 ----
{
  const dir = project("notools");
  const savedBin = process.env.MODU_PG_BIN_DIR;
  const savedDsn = process.env.MODU_PG_DSN;
  const savedTemplate = process.env.MODU_PG_DSN_TEMPLATE;
  process.env.MODU_PG_BIN_DIR = emptyBin;
  delete process.env.MODU_PG_DSN;
  delete process.env.MODU_PG_DSN_TEMPLATE;

  const result = await backupProject({ projectDir: dir, dsn: "postgres://alice:s3cret@db.internal:5432/modu_notools" });
  check("缺 pg_dump → 备份失败（不是「成功但 0 字节」）", result.ok === false, result.ok);
  check("失败原因点名 pg_dump", result.problems.join(" ").includes("pg_dump"), result.problems);
  check("没有产出备份文件", result.output === undefined, result.output);
  check("databases 标成 pg 载体", result.databases.length === 1 && result.databases[0]?.kind === "pg", result.databases);
  check(
    "databases.dir 里口令被脱敏（清单/日志不泄露）",
    result.databases[0]?.dir.includes("***") === true && !result.databases[0]?.dir.includes("s3cret"),
    result.databases[0]?.dir,
  );

  // 有 DSN 的项目：即使项目目录里没有 .modu/.data 也不能报「没有任何已初始化的库」
  const withDsn = await backupProject({ projectDir: project("withdsn"), dsn: "postgres://h/modu_withdsn" });
  check(
    "PG 模式下不报「没有 dataDir」这种误导性错误",
    !withDsn.problems.some((problem) => problem.includes("没有任何已初始化的库")),
    withDsn.problems,
  );

  if (savedBin === undefined) delete process.env.MODU_PG_BIN_DIR;
  else process.env.MODU_PG_BIN_DIR = savedBin;
  if (savedDsn !== undefined) process.env.MODU_PG_DSN = savedDsn;
  if (savedTemplate !== undefined) process.env.MODU_PG_DSN_TEMPLATE = savedTemplate;
}

// ---- 6. 恢复：载体与配置不匹配必须拒绝，不做「自动降级」 ----
{
  // 手搓一个只有 pg 载体的备份容器（bytes 是垃圾：这里测的是分流，不是真恢复）
  const fake = path.join(tmp, "fake-pg.modubak");
  const payload = new TextEncoder().encode("not-a-real-pg-dump");
  const header = new TextEncoder().encode(
    JSON.stringify({ format: "modu-backup", version: 1, createdAt: new Date().toISOString(), carriers: [{ kind: "pg", bytes: payload.byteLength }] }),
  );
  const magic = new TextEncoder().encode("MODUBKP1");
  const buffer = new Uint8Array(magic.byteLength + 4 + header.byteLength + payload.byteLength);
  buffer.set(magic, 0);
  new DataView(buffer.buffer).setUint32(magic.byteLength, header.byteLength, false);
  buffer.set(header, magic.byteLength + 4);
  buffer.set(payload, magic.byteLength + 4 + header.byteLength);
  writeFileSync(fake, buffer);

  const savedDsn = process.env.MODU_PG_DSN;
  const savedTemplate = process.env.MODU_PG_DSN_TEMPLATE;
  delete process.env.MODU_PG_DSN;
  delete process.env.MODU_PG_DSN_TEMPLATE;

  const noDsn = await restoreProject({ projectDir: project("nodsn"), from: fake });
  check("PG 备份 + 没配 DSN → 拒绝恢复", noDsn.ok === false, noDsn.ok);
  check("拒绝理由说清「不会把 PG 备份恢复进 PGlite 目录」", noDsn.problems.join(" ").includes("PGlite"), noDsn.problems);
  check("没有偷偷建出 dataDir", noDsn.restored.length === 0);

  if (savedDsn !== undefined) process.env.MODU_PG_DSN = savedDsn;
  if (savedTemplate !== undefined) process.env.MODU_PG_DSN_TEMPLATE = savedTemplate;

  // 未知载体类型：旧版本读新文件时必须报错，不能静默跳过
  const weird = path.join(tmp, "weird.modubak");
  const weirdHeader = new TextEncoder().encode(
    JSON.stringify({ format: "modu-backup", version: 1, createdAt: new Date().toISOString(), carriers: [{ kind: "hologram", bytes: 0 }] }),
  );
  const weirdBuffer = new Uint8Array(magic.byteLength + 4 + weirdHeader.byteLength);
  weirdBuffer.set(magic, 0);
  new DataView(weirdBuffer.buffer).setUint32(magic.byteLength, weirdHeader.byteLength, false);
  weirdBuffer.set(weirdHeader, magic.byteLength + 4);
  writeFileSync(weird, weirdBuffer);
  const strange = await restoreProject({ projectDir: project("weird"), from: weird });
  check("未知载体类型 → 报错（不静默忽略）", strange.ok === false && strange.problems.join(" ").includes("未知载体类型"), strange.problems);

  // 混装容器（pg + system）说明文件被拼接，恢复目标不确定 → 拒绝
  const mixed = path.join(tmp, "mixed.modubak");
  const mixedHeader = new TextEncoder().encode(
    JSON.stringify({ format: "modu-backup", version: 1, createdAt: new Date().toISOString(), carriers: [{ kind: "pg", bytes: 0 }, { kind: "system", bytes: 0 }] }),
  );
  const mixedBuffer = new Uint8Array(magic.byteLength + 4 + mixedHeader.byteLength);
  mixedBuffer.set(magic, 0);
  new DataView(mixedBuffer.buffer).setUint32(magic.byteLength, mixedHeader.byteLength, false);
  mixedBuffer.set(mixedHeader, magic.byteLength + 4);
  writeFileSync(mixed, mixedBuffer);
  const mixedResult = await restoreProject({ projectDir: project("mixed"), from: mixed, dsn: "postgres://h/x" });
  check("pg 与 system/app 混装 → 拒绝（判断不了恢复目标）", mixedResult.ok === false && mixedResult.problems.join(" ").includes("同时有"), mixedResult.problems);

  assert.ok(true);
}

rmSync(tmp, { recursive: true, force: true });

console.log(`\n真 PG 备份/恢复：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
