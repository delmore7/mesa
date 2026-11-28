/**
 * 一次性实测：真 PostgREST 收到 modu 那种「列(函数)」聚合形态到底回什么。
 *
 *   node scripts/eval-postgrest-upstream.mjs
 *
 * 为什么需要它（roadmap §9.7 P1-3 的最后一格）：代理现在在**转发前**拒
 * `AGGREGATE_UNSUPPORTED_UPSTREAM`，理由是「`列(函数)` 只有自有库通道解释，HTTP 上游会按列名理解它」。
 * 这句理由原先只在**回环假上游**上验过（假上游只回固定 JSON，它「怎么理解这句话」是我自己写的）。
 * 真上游的回答可能是 400，也可能是 200 加一个谁都没想到的列名——不实测，那条纪律就是猜的。
 *
 * 它**不是门禁**，所以刻意不注册进 package.json / `verify:all`：要 docker、要起容器，
 * 属于「按需重跑」那一类（同 `eval-supabase-provider.mjs`）。全部只读 GET，不写任何数据。
 *
 * 跑法：
 *   ① 缺省：脚本自己用 docker 起一次性 postgres + postgrest（**两遍**：默认配置 /
 *      打开 `db-aggregates-enabled`），灌 5 行，跑完拆容器。
 *   ② 打现成的上游：`PGRST_URL=http://127.0.0.1:3000 [MODU_EVAL_TABLE=sale] node …`
 *      —— 不建也不拆任何东西，只跑第 1、2 节（默认配置那一遍），第二遍跳过。
 *
 * 判红只用在「这句话本身有没有意义」的地方；上游回 400 还是 404 属于**观察**，
 * 一律原样打印不判红——把观察写成断言，下次上游换版本就会假红。
 */
import { spawn } from "node:child_process";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const TABLE = process.env.MODU_EVAL_TABLE ?? "sale";
const OUT = process.env.MODU_EVAL_OUT; // 给了路径就把原始响应存一份，方便往文档里贴
const PG_IMAGE = process.env.MODU_EVAL_PG_IMAGE ?? "docker.m.daocloud.io/library/postgres:16";
const API_IMAGE = process.env.MODU_EVAL_PGRST_IMAGE ?? "docker.m.daocloud.io/postgrest/postgrest:latest";

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail).slice(0, 300)}`}`);
  }
}

function sh(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

/** 发一条 GET，把**原始**状态、关键响应头与响应体留着并打印 */
async function probe(baseUrl, label, query, headers = {}) {
  const url = `${baseUrl}/${TABLE}?${query}`;
  const response = await fetch(url, { headers });
  const text = await response.text();
  const record = {
    label,
    query,
    headers: Object.keys(headers).length ? headers : undefined,
    status: response.status,
    contentRange: response.headers.get("content-range"),
    body: text,
  };
  results.push(record);
  console.log(`\n  [${response.status}] ${label}\n      GET ${url}${Object.keys(headers).length ? `  (${JSON.stringify(headers)})` : ""}\n      ${text.replace(/\s+/g, " ").slice(0, 300)}`);
  if (record.contentRange) console.log(`      content-range: ${record.contentRange}`);
  return record;
}

/** 起一个 postgrest 实例（extraEnv 决定这一遍是什么配置）；返回 { baseUrl, version, stop } */
async function startPostgrest({ network, name, pgName, extraEnv }) {
  const hostPort = await freePort();
  const started = await sh("docker", [
    "run", "-d", "--name", name, "--network", network,
    "-p", `127.0.0.1:${hostPort}:3000`,
    "-e", `PGRST_DB_URI=postgres://eval:eval@${pgName}:5432/eval`,
    "-e", "PGRST_DB_SCHEMA=public",
    "-e", "PGRST_DB_ANON_ROLE=eval",
    ...extraEnv.flatMap((item) => ["-e", item]),
    API_IMAGE,
  ]);
  if (started.code !== 0) throw new Error(`postgrest 容器起不来：${started.stderr.slice(0, 300)}`);
  const baseUrl = `http://127.0.0.1:${hostPort}`;
  let version = null;
  for (let i = 0; i < 60 && !version; i += 1) {
    // 版本号只在 `Server: postgrest/14.16` 这个响应头里；OpenAPI 根文档没有这个字段
    version = (await fetch(baseUrl).then((r) => r.headers.get("server")).catch(() => null))?.match(/postgrest\/([\d.]+)/i)?.[1] ?? null;
    if (!version) await sleep(1000);
  }
  const logs = (await sh("docker", ["logs", "--tail", "6", name])).stdout + (await sh("docker", ["logs", "--tail", "6", name])).stderr;
  return { baseUrl, version, logs, stop: () => sh("docker", ["rm", "-f", "-v", name]) };
}

try {
  const external = process.env.PGRST_URL;
  let baseUrl;
  let api;
  let pg;
  const names = [];

  if (external) {
    baseUrl = external.replace(/\/+$/, "");
    console.log(`=== 0. 打现成的上游：${baseUrl}（不建容器）===`);
  } else {
    console.log("=== 0. 起一次性上游（docker，跑完即拆）===");
    const tag = randomBytes(3).toString("hex");
    const network = `modu-pgrst-eval-${tag}`;
    const pgName = `${network}-pg`;
    const netRes = await sh("docker", ["network", "create", network]);
    check("docker 网络已建", netRes.code === 0, netRes.stderr.slice(0, 200));
    names.push(network);
    pg = await sh("docker", [
      "run", "-d", "--name", pgName, "--network", network,
      "-e", "POSTGRES_DB=eval", "-e", "POSTGRES_USER=eval", "-e", "POSTGRES_PASSWORD=eval",
      PG_IMAGE,
    ]);
    check("postgres 容器已起", pg.code === 0, pg.stderr.slice(0, 300));
    names.push(pgName);
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      ready = (await sh("docker", ["exec", pgName, "pg_isready", "-U", "eval", "-d", "eval"])).code === 0;
      if (!ready) await sleep(1000);
    }
    check("postgres 就绪（pg_isready）", ready);
    const seedSql = `
      drop table if exists ${TABLE};
      create table ${TABLE}(id integer primary key, region text not null, amount numeric);
      insert into ${TABLE}(id, region, amount) values
        (1,'east',10.5),(2,'west',20.5),(3,'east',100),(4,'north',0),(5,'south',null);
      grant select on ${TABLE} to public;`;
    const seed = await sh("docker", ["exec", pgName, "psql", "-U", "eval", "-d", "eval", "-c", seedSql]);
    check(`${TABLE} 已建表并灌入 5 行（含一行 amount 为 null，合计 131）`, seed.code === 0, seed.stderr.slice(0, 300));
    api = await startPostgrest({ network, name: `${network}-api-default`, pgName, extraEnv: [] });
    check("postgrest（默认配置）就绪", Boolean(api.version), { logs: api.logs.slice(0, 400) });
    baseUrl = api.baseUrl;
    names.push(`${network}-api-default`);
  }

  console.log(`\n目标上游：${baseUrl}${api?.version ? `（PostgREST ${api.version}）` : ""}`);

  console.log("\n=== 1. 基线：表在、列名按上游自己的写法读得到（后面的失败才不是「表不存在」）===");
  const plain = await probe(baseUrl, "普通列投影", "select=id,region,amount&limit=3");
  let rows = [];
  try {
    rows = JSON.parse(plain.body);
  } catch {
    /* 不是 JSON 就是上游的报错原文，下面那条会红 */
  }
  check("基线 200 且回 3 行", plain.status === 200 && Array.isArray(rows) && rows.length === 3, {
    status: plain.status,
    body: plain.body.slice(0, 120),
  });

  console.log("\n=== 2. modu 自有库那套形态原样发过去会怎样（P1-3 修前的透传就是这句）===");
  const paren = await probe(baseUrl, "列(函数)：`amount(sum)`", "select=amount(sum)&limit=1");
  check(
    "`amount(sum)` 被上游读成**关系展开**（embed），不是合计：回 4xx 且说的是「找不到 relationship」",
    paren.status >= 400 && /relationship/i.test(paren.body),
    { status: paren.status, body: paren.body.slice(0, 200) },
  );
  await probe(baseUrl, "分组 + 聚合：`region(group),amount(sum)`", "select=region(group),amount(sum)&group=region");
  await probe(baseUrl, "点号写法的顶层聚合：`amount.sum()`", "select=amount.sum()");
  const dotDefault = results[results.length - 1];
  check("`amount.sum()`（上游自己的语法）在**默认配置**下被拒：顶层聚合默认不开", dotDefault.status >= 400, {
    status: dotDefault.status,
    body: dotDefault.body.slice(0, 160),
  });

  console.log("\n=== 3. 另外两条「代理先拒」的纪律在上游身上长什么样（只观察，不判红）===");
  await probe(baseUrl, "游标 `cursor=`", "select=id&cursor=id.asc.5&limit=2");
  await probe(baseUrl, "排序点名一列 `order=amount.desc`", "select=id,amount&order=amount.desc");
  await probe(baseUrl, "`Prefer: count=exact` + limit=1", "select=id&limit=1", { Prefer: "count=exact" });
  const exact = results[results.length - 1];
  check("`Prefer: count=exact` 换回真实总数（modu 入站是 `?count=` 控制键，转发时换成这个头）", /\/\d+$/.test(exact.contentRange ?? ""), {
    contentRange: exact.contentRange,
  });
  await probe(baseUrl, "`Prefer: count=planned`", "select=id&limit=1", { Prefer: "count=planned" });
  await probe(baseUrl, "`Prefer: count=estimated`", "select=id&limit=1", { Prefer: "count=estimated" });
  await probe(baseUrl, "不带 Prefer", "select=id&limit=1");

  if (api) {
    console.log("\n=== 4. 打开上游的顶层聚合开关再问一遍（`db-aggregates-enabled`）===");
    await api.stop();
    const enabled = await startPostgrest({
      network: names[0],
      name: `${names[0].replace(/-pg$/, "")}-api-aggs`,
      pgName: names[1],
      extraEnv: ["PGRST_DB_AGGREGATES_ENABLED=true"],
    });
    check("postgrest（已开聚合开关）就绪", Boolean(enabled.version), { logs: enabled.logs.slice(0, 400) });
    names.push(`${names[0].replace(/-pg$/, "")}-api-aggs`);
    const dotOn = await probe(enabled.baseUrl, "同样这句 `amount.sum()`", "select=amount.sum()");
    check("开关一开，上游就回**一个数**（说明「上游不做聚合」这句理由本身不成立，成立的是形态与列名）", dotOn.status === 200, {
      status: dotOn.status,
      body: dotOn.body.slice(0, 160),
    });
    const shaped = await probe(enabled.baseUrl, "分组形态 `region,amount.sum()`", "select=region,amount.sum()");
    console.log(`      ↑ 结果列叫 ${/sum/.test(shaped.body) ? "`sum`（不是自有库通道的 `amount_sum`）" : "…"}：就算转发，也要改列名口径`);
    await probe(enabled.baseUrl, "modu 的形态 `amount(sum)` 在开了开关的上游", "select=amount(sum)&limit=1");
    await enabled.stop();
  } else {
    console.log("\n=== 4. 跳过（第 4 节要自己起容器才能改上游配置）===");
  }

  console.log(`\n=== 5. 结论 ===`);
  console.log(`  判红项：${passed} 通过 / ${failed} 失败；观察项已逐条原样打印。`);
  if (OUT) {
    writeFileSync(OUT, JSON.stringify({ baseUrl, postgrestVersion: api?.version ?? null, results }, null, 2));
    console.log(`  原始响应已写 ${OUT}`);
  }
  for (const name of names) await sh("docker", ["rm", "-f", "-v", name]).catch(() => undefined);
  if (!external && names[0]) await sh("docker", ["network", "rm", names[0]]).catch(() => undefined);
  console.log(`\n  已拆：${names.join(", ")}`);
} catch (error) {
  failed += 1;
  console.log(`  ✗ 执行中断：${error instanceof Error ? error.message : error}`);
}
process.exit(failed === 0 ? 0 : 1);
