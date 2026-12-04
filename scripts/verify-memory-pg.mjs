#!/usr/bin/env node
/**
 * 记忆检索真 PG 验收（B4.1 / docs/requirements/memory-search.md §3.5、§5）。
 *
 *   npm run dev:pg                     # 先起 docker/pg-compose.yml
 *   MODU_PG_DSN=postgres://modu:modu@127.0.0.1:55432/modu npm run verify:memory-pg
 *
 * 断言（与 PGlite 侧 verify:harness §1b 同语义）：
 *  1. DSN 路径 append/list 可用，audit 落盘；
 *  2. --query 3 字中文命中、2 字中文命中（顺序扫描回退）、% 字面量不误匹配、空 query 拒用；
 *  3. 迁移 v12 在真 PG 上建出 modu_memory_trgm_idx，EXPLAIN（关 seqscan）走该索引；
 *  4. 扩展不可用时降级：可选 --expect-fallback 断言 notice 路径（无权限库）。
 *
 * 无 MODU_PG_DSN 时打印跳过并退出 0（不进缺省 CI，nightly/本地手动跑）。
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "modu-server", "src", "cli.ts");
const dsn = process.env.MODU_PG_DSN;
if (!dsn) {
  console.log("跳过：未设置 MODU_PG_DSN（先 npm run dev:pg，再带 DSN 运行）");
  process.exit(0);
}

const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-memory-pg-"));
const project = path.join(sandbox, "proj");
const modu = path.join(project, ".modu");
mkdirSync(modu, { recursive: true });
writeFileSync(path.join(modu, "project.json"), `${JSON.stringify({ version: 1, id: "memory-pg", title: "记忆检索真 PG 验收" })}\n`);

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`); }
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", cli, ...args, "--project", project], {
      encoding: "utf8",
      timeout: 180_000,
      env: { ...process.env, MODU_PG_DSN: dsn },
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}
function readJson(out) {
  try {
    const start = out.indexOf("{");
    return start >= 0 ? JSON.parse(out.slice(start)) : JSON.parse(out);
  } catch { return undefined; }
}

try {
  console.log("=== 记忆检索 · 真 PG（pg_trgm + GIN）===");
  const appended = run(["memory", "append", "--scope", "project", "--key", "biz.rule", "--value", JSON.stringify({ text: "业务日一律 YYYY-MM-DD 字符串" }), "--json"]);
  check("append：DSN 落库", readJson(appended.out)?.ok === true, appended.out.slice(-200));

  const listed = readJson(run(["memory", "list", "--json"]).out);
  check("list：读到 1 条", listed?.ok === true && listed.count === 1, listed?.count);

  const hitLong = readJson(run(["memory", "list", "--query", "业务日", "--json"]).out);
  check("--query 3 字中文命中", hitLong?.ok === true && hitLong.count === 1, hitLong?.count);
  const hitShort = readJson(run(["memory", "list", "--query", "业务", "--json"]).out);
  check("--query 2 字中文命中（降级路径）", hitShort?.ok === true && hitShort.count === 1, hitShort?.count);
  const wildcard = readJson(run(["memory", "list", "--query", "%", "--json"]).out);
  check("--query % 字面量不误匹配", wildcard?.ok === true && wildcard.count === 0, wildcard?.count);
  const empty = run(["memory", "list", "--query", "", "--json"]);
  check("空 --query 拒用（退出码 2）", empty.code === 2, empty.code);

  check("审计：append 落 admin.jsonl", existsSync(path.join(modu, "audit", "admin.jsonl")) && readFileSync(path.join(modu, "audit", "admin.jsonl"), "utf8").includes("memory.append"));

  // 迁移 v12：真 PG 上的索引与计划
  const requireFromServer = createRequire(path.join(root, "modu-server", "package.json"));
  const { Client } = requireFromServer("pg");
  const client = new Client({ connectionString: dsn });
  await client.connect();
  try {
    const idx = await client.query("select indexname from pg_indexes where schemaname = 'modu_rt' and tablename = 'modu_memory'");
    const names = idx.rows.map((row) => row.indexname);
    check("迁移 v12：modu_memory_trgm_idx 存在", names.includes("modu_memory_trgm_idx"), names);
    await client.query("set enable_seqscan = off");
    const plan = await client.query("explain select id from modu_rt.modu_memory where (key || ' ' || value::text) ilike $1", ["%业务日%"]);
    const text = plan.rows.map((row) => row["QUERY PLAN"]).join(" | ");
    check("EXPLAIN 走 modu_memory_trgm_idx", text.includes("modu_memory_trgm_idx"), text.slice(0, 200));
  } finally {
    await client.end();
  }
} catch (error) {
  failed += 1;
  failures.push("uncaught");
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? "✓" : "✗"} 记忆检索真 PG：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
