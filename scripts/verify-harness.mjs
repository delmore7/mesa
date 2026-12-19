#!/usr/bin/env node
/**
 * Harness 契约门禁（B4 / harness.md §6）：`node scripts/verify-harness.mjs`
 *
 * 零网络（临时沙箱 + 仓库内 CLI）。断言：
 *  1. 记忆闭环：append（project/user/task 三 scope）→ list 过滤 → export JSONL 往返；
 *     rt 表落库（modu_rt.modu_memory）；admin.jsonl 有 memory.append 审计行；
 *     非法 scope / key → 拒写（fail-closed）；
 *  2. 评测任务集：eval/tasks/*.json 全部任务 check 绿（同一任务集过同一道门）；
 *  3. 工具面：modu catalog --json 可解析且条目 > 0（H1 已有面）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "modu-server", "src", "cli.ts");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-harness-"));
const project = path.join(sandbox, "proj");
const modu = path.join(project, ".modu");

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
function run(args) {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", cli, ...args, "--project", project], { encoding: "utf8", timeout: 180_000 });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}
function readJson(out) {
  try {
    const start = out.indexOf("{");
    return start >= 0 ? JSON.parse(out.slice(start)) : JSON.parse(out);
  } catch {
    return undefined;
  }
}
function write(rel, value) {
  const target = path.join(modu, rel);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

try {
  write("project.json", { version: 1, id: "harness-proj", title: "Harness 自检", defaultRoute: "/" });
  write("commands.json", "[]");
  for (const file of ["integrations.json", "rules.json", "schedules.json", "menus.json"]) write(file, "[]");
  write("models.json", [
    { version: 1, id: "note", table: "note", title: "便签", columns: [{ name: "body", type: "string" }] },
  ]);

  console.log("=== 1. 记忆闭环（rt 段追加式日志）===");
  const appended = [];
  for (const scope of ["project", "user", "task"]) {
    const result = run(["memory", "append", "--scope", scope, "--key", `probe.${scope}`, "--value", JSON.stringify({ scope, ok: true }), "--json"]);
    const body = readJson(result.out);
    appended.push(body?.ok === true && typeof body.id === "string");
  }
  check("append：三 scope 各一条（project/user/task）", appended.every(Boolean), appended);

  const listed = readJson(run(["memory", "list", "--json"]).out);
  check("list：返回 3 条（rt 表落库）", listed?.ok === true && listed.count === 3, listed?.count);
  const filtered = readJson(run(["memory", "list", "--scope", "user", "--json"]).out);
  check("list：--scope 过滤生效", filtered?.ok === true && filtered.count === 1 && filtered.entries[0].key === "probe.user", filtered);
  const exported = run(["memory", "export"]);
  const lines = exported.out.split("\n").filter((line) => line.trim() !== "");
  check("export：JSONL 往返（行数 = 3、内容可解析）", exported.code === 0 && lines.length === 3 && lines.every((line) => JSON.parse(line).id), lines.length);
  const outFile = path.join(sandbox, "memory-export.jsonl");
  const exportedFile = run(["memory", "export", "--out", outFile]);
  check("export --out：落文件", exportedFile.code === 0 && existsSync(outFile) && readFileSync(outFile, "utf8").split("\n").filter(Boolean).length === 3, exportedFile.out.slice(-120));

  const auditFile = path.join(modu, "audit", "admin.jsonl");
  const auditLines = existsSync(auditFile) ? readFileSync(auditFile, "utf8").split("\n").filter((line) => line.includes("memory.append")) : [];
  check("审计：每次 append 落 admin.jsonl（memory.append）", auditLines.length === 3, auditLines.length);

  const badScope = run(["memory", "append", "--scope", "ghost", "--key", "x.y", "--value", "{}", "--json"]);
  const badKey = run(["memory", "append", "--scope", "project", "--key", "Bad Key!", "--value", "{}", "--json"]);
  check("fail-closed：非法 scope / key 拒写（退出码 2）", badScope.code === 2 && badKey.code === 2, { badScope: badScope.code, badKey: badKey.code });

  console.log("=== 1b. 全文检索（B4.1 / memory-search.md §5）===");
  const searchKey = "probe.search";
  run(["memory", "append", "--scope", "project", "--key", searchKey, "--value", JSON.stringify({ text: "业务日一律 YYYY-MM-DD 字符串" }), "--json"]);
  const hitLong = readJson(run(["memory", "list", "--query", "业务日", "--json"]).out);
  check("search：3 字中文子串命中", hitLong?.ok === true && hitLong.count === 1 && hitLong.entries[0].key === searchKey, hitLong?.count);
  const hitShort = readJson(run(["memory", "list", "--query", "业务", "--json"]).out);
  check("search：2 字中文（顺序扫描回退）命中", hitShort?.ok === true && hitShort.count === 1, hitShort?.count);
  const wildcard = readJson(run(["memory", "list", "--query", "%", "--json"]).out);
  check("search：% 字面量转义（不误匹配）", wildcard?.ok === true && wildcard.count === 0, wildcard?.count);
  const emptyQuery = run(["memory", "list", "--query", "", "--json"]);
  check("search：空 --query 拒用（退出码 2）", emptyQuery.code === 2, emptyQuery.code);
  try {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
    const { vector } = await import("@electric-sql/pglite-pgvector");
    const memDb = await PGlite.create({ dataDir: path.join(modu, ".data", "system"), extensions: { pg_trgm, vector } });
    try {
      const vecTable = await memDb.query("select to_regclass('modu_rt.modu_memory_vec') as name");
      const vecExt = await memDb.query("select extname from pg_extension where extname = 'vector'");
      check("B4.2：PGlite pgvector 扩展加载且 modu_memory_vec 侧表存在", Boolean(vecTable.rows[0]?.name) && vecExt.rows.length === 1, { table: vecTable.rows[0]?.name, ext: vecExt.rows[0]?.extname });
      // 3 行数据时规划器选 Seq Scan 是合理的（v13 加列后 estimate 又变了）；
      // 这里断言的是「索引可用于该谓词」，与 verify:memory-pg 同口径：关 seqscan 再看计划。
      await memDb.query("set enable_seqscan = off");
      const plan = await memDb.query(
        "explain select id from modu_rt.modu_memory where (key || ' ' || value::text) ilike $1",
        ["%业务日%"],
      );
      const text = plan.rows.map((row) => Object.values(row)[0]).join(" | ");
      check("search：EXPLAIN 走 modu_memory_trgm_idx", text.includes("modu_memory_trgm_idx"), text.slice(0, 160));
    } finally {
      await memDb.close();
    }
  } catch (error) {
    check("search：EXPLAIN 走 modu_memory_trgm_idx", false, String(error).slice(0, 160));
  }

  console.log("=== 2. 评测任务集（同一任务集过同一道门）===");
  const evalRun = spawnSync(process.execPath, [path.join(root, "scripts", "eval-run.mjs"), "--json"], { encoding: "utf8", timeout: 600_000 });
  let evalBody;
  try {
    evalBody = JSON.parse(evalRun.stdout);
  } catch {
    evalBody = undefined;
  }
  check("评测任务集全绿（eval/tasks/*.json）", evalRun.status === 0 && evalBody?.ok === true && evalBody.passed === evalBody.total && evalBody.total >= 3, evalBody ?? evalRun.stderr.slice(-300));

  console.log("=== 3. 工具面（H1 已有面）===");
  const catalog = run(["catalog", "--json"]);
  const catalogBody = readJson(catalog.out);
  const catalogCount = Array.isArray(catalogBody) ? catalogBody.length : Object.keys(catalogBody ?? {}).length;
  check("modu catalog --json 可解析且条目 > 0", catalog.code === 0 && catalogCount > 0, catalogCount);
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} Harness 契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
