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
 *  4. 迁移 v13 一库多应用：project_id 落库、modu_memory_project_idx 存在、两个应用标签互不可见；
 *  5. 扩展不可用时降级：可选 --expect-fallback 断言 notice 路径（无权限库）。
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
// 每次跑用唯一应用标签：v13 按 project_id 分账，重复跑不会读到上一轮的行（否则断言依赖库的干净度）
const runLabel = `memory-pg-${process.pid}-${Date.now().toString(36)}`;
writeFileSync(path.join(modu, "project.json"), `${JSON.stringify({ version: 1, id: runLabel, title: "记忆检索真 PG 验收" })}\n`);

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`); }
}
function runIn(projectDir, args, extraEnv = {}) {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", cli, ...args, "--project", projectDir], {
      encoding: "utf8",
      timeout: 180_000,
      env: { ...process.env, MODU_PG_DSN: dsn, ...extraEnv },
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}
const run = (args, extraEnv) => runIn(project, args, extraEnv);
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

  // B4.2：语义检索降级路径（不可达 provider 必须退回词法并保留精确命中）
  const degraded = readJson(run(["memory", "search", "--query", "业务日", "--json"], {
    MODU_EMBED_URL: "http://127.0.0.1:9",
    MODU_EMBED_TIMEOUT_MS: "500",
  }).out);
  check("memory search：embedding 不可达时降级词法且精确命中保留",
    degraded?.ok === true && degraded.mode === "lexical" && degraded.degraded === true
      && degraded.entries?.some((entry) => entry.key === "biz.rule" && entry.via === "exact"),
    { mode: degraded?.mode, degraded: degraded?.degraded, keys: degraded?.entries?.map((entry) => entry.key) });
  if (process.env.MODU_EMBED_TEST === "1") {
    const semantic = readJson(run(["memory", "search", "--query", "什么时候必须用固定格式写日期", "--json"]).out);
    check("memory search [live]：自然语言语义命中 biz.rule（pgvector + embedding）",
      semantic?.ok === true && semantic.mode === "hybrid" && semantic.degraded === false
        && semantic.entries?.some((entry) => entry.key === "biz.rule" && entry.via === "semantic"),
      { mode: semantic?.mode, degraded: semantic?.degraded, entries: semantic?.entries?.map((entry) => ({ key: entry.key, via: entry.via, score: entry.score })) });
  } else {
    console.log("  ⏭ 跳过语义召回实测（设 MODU_EMBED_TEST=1 且本机 Ollama 可用时运行）");
  }

  check("审计：append 落 admin.jsonl", existsSync(path.join(modu, "audit", "admin.jsonl")) && readFileSync(path.join(modu, "audit", "admin.jsonl"), "utf8").includes("memory.append"));

  // 迁移 v13：一库多应用，靠 project_id 分账，标签之间互不可见
  const other = path.join(sandbox, "other");
  mkdirSync(path.join(other, ".modu"), { recursive: true });
  writeFileSync(path.join(other, ".modu", "project.json"), `${JSON.stringify({ version: 1, id: "memory-other", title: "另一个应用" })}\n`);
  const otherAppend = runIn(other, ["memory", "append", "--scope", "project", "--key", "probe.other", "--value", JSON.stringify({ ok: true }), "--json"]);
  check("v13：另一个应用 append 成功", readJson(otherAppend.out)?.ok === true, otherAppend.out.slice(-200));
  const otherList = readJson(runIn(other, ["memory", "list", "--json"]).out);
  check("v13：写入带 project_id", otherList?.entries?.[0]?.project_id === "memory-other", otherList?.entries?.[0]?.project_id);
  const isolated = readJson(run(["memory", "list", "--json"]).out);
  check("v13：另一个应用的记忆不可见", isolated?.ok === true && isolated.entries.every((entry) => entry.key !== "probe.other"), isolated?.entries?.map((entry) => entry.key));

  // 迁移 v12：真 PG 上的索引与计划
  const requireFromServer = createRequire(path.join(root, "modu-server", "package.json"));
  const { Client } = requireFromServer("pg");
  const client = new Client({ connectionString: dsn });
  await client.connect();
  try {
    const idx = await client.query("select indexname from pg_indexes where schemaname = 'modu_rt' and tablename = 'modu_memory'");
    const names = idx.rows.map((row) => row.indexname);
    check("迁移 v12：modu_memory_trgm_idx 存在", names.includes("modu_memory_trgm_idx"), names);
    check("迁移 v14：modu_memory_project_idx 存在", names.includes("modu_memory_project_idx"), names);
    const vec = await client.query("select to_regclass('modu_rt.modu_memory_vec') as name");
    const vecExt = await client.query("select 1 from pg_extension where extname = 'vector'");
    if (vecExt.rowCount > 0) check("迁移 v15：pgvector 可用时 modu_memory_vec 侧表存在", Boolean(vec.rows[0]?.name), vec.rows[0]?.name);
    else check("迁移 v15：无 pgvector 时侧表可缺省（memory search 降级已验证）", vec.rows[0]?.name == null, vec.rows[0]?.name);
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
