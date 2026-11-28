#!/usr/bin/env node
/**
 * 性能基线门禁（矩阵 E.perf 的自动化形态）。
 *
 *   node scripts/verify-perf.mjs            # 跑基线并对照阈值
 *   node scripts/verify-perf.mjs --json     # 机器可读（CI）
 *   node scripts/verify-perf.mjs --record   # 刷新基线文件（人工确认后用）
 *
 * 为什么需要它：`batch` 的读取上限是 **20000 行**（`logicService.ts` 的 `resolveLatest`/batchReader），
 * 这个数字此前**从未压测过**——「上限」只是代码里的一个字面量，不是被验证过的容量承诺。
 * 同样地，命令执行的固定开销（事务 + 审计 + outbox）也从来没有基线，
 * 「突然慢了 3 倍」在没有任何参照物的情况下只能靠人感觉。
 *
 * 做法（诚实优先于漂亮）：
 *   - 测的是**真实执行路径**：真 PGlite、真事务、真审计落库，不是 mock；
 *   - 阈值分两级：**硬阈值**（绝对上限，超了必挂：证明「还能用」）与
 *     **回归阈值**（相对基线的倍数，超了必挂：证明「没退化」）；
 *   - 结果写进 `platform/perf-baseline.json`（可 diff、可 review），
 *     `--record` 才会更新它——**CI 只读不写**，避免「跑一次门禁就把阈值改宽」。
 *
 * 诚实的边界（写进文档，不假装覆盖）：
 *   - 1–5 节：**单机、无并发**的执行路径开销（建库/迁移/命令固定开销/批量读写/审计查询）。
 *   - 6 节：**单机、进程内并发**。PGlite 单连接 = 请求在一条队列上排队，所以并发路的 P95
 *     随并发上涨是预期形状；数字**不含** Fastify 与网络。
 *   - 7 节：**单机、真实 serve 子进程**（Fastify + 序列化 + loopback 往返），
 *     并补上 6 节没有的两件事——命令并发（每次都真落库）与**读写混合**（写挤占读）。
 *   - 仍然没有的：真 PG / 外部上游、100 万行以上的表、多进程共享同一 dataDir（禁止项，
 *     不是上限）、真实用户数口径。超出这些 = 未验证区域，见 deployment.md。
 * 全部回答的是「同一台机器上能扛多大、有没有退化」，不是「生产环境能扛多少 QPS」。
 */
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

import { openServerDb, PgliteCommandStore, PgliteUnitOfWork } from "../modu-server/src/store.ts";

const root = path.resolve(import.meta.dirname, "..");
const jsonMode = process.argv.includes("--json");
const recordMode = process.argv.includes("--record");
const baselinePath = path.join(root, "platform", "perf-baseline.json");

const problems = [];
const results = [];
/**
 * 断言类检查（阈值触发点、错误率）单独一组：它们答的是「对没对」，
 * 塞进 results 就得编一个假 ms 数字充数，而 `perf-baseline.json` 是**耗时台账**，
 * 一个 2001ms 的「闸门触发点」会被下一个人当成实测延迟。
 */
const assertions = [];

function record(name, ms, budget, detail) {
  results.push({ name, ms: Math.round(ms * 10) / 10, budgetMs: budget, ok: ms <= budget, detail });
  // 超预算先进「耗时类」队列，不直接判红：结尾用裸 create 对照判别是代码回归还是本机 I/O 劣化（见第 9 节）
  if (ms > budget) timingProblems.push(`${name}：${ms.toFixed(1)}ms 超过预算 ${budget}ms（${detail ?? ""}）`);
}

/** 耗时类超预算：代码回归与本机 I/O 劣化都会触发，结尾用对照组判别归属 */
const timingProblems = [];
/** 环境劣化时被降级的判定（不算失败，但必须如实报告，不静默吞掉） */
const envSkipped = [];
/** 环境劣化判别结果：裸 PGlite.create 对照是否也超冷启动预算（开头+结尾各测一次，第 9 节汇总） */
let envDegraded = false;
let envControlStartMs = Number.NaN;
let envControlEndMs = Number.NaN;

function assertGate(name, ok, detail) {
  assertions.push({ name, ok, detail });
  if (!ok) problems.push(`${name}：${detail}`);
}

function section(title) {
  if (!jsonMode) console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------- 基线文件
let baseline = { version: 1, recordedAt: null, environment: null, metrics: {} };
if (recordMode === false) {
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch {
    problems.push(`基线文件缺 ${path.relative(root, baselinePath)}：先跑一次 \`node scripts/verify-perf.mjs --record\``);
  }
}

/**
 * 预算规则：**硬阈值**（容量承诺）+ **回归阈值**（相对基线的容忍倍数）。
 * 回归倍数给 2.5x：CI 机器噪声（CPU 共享、GC、磁盘）不该让门禁变红，
 * 但「慢了一倍以上」一定是代码问题，值得人看一眼。
 *
 * 倍数对**小指标**不成立：基线 0.2ms 的 2.5x 是 0.5ms，而定时器本身的抖动就有 0.3ms
 * ——那不是阈值，是随机数。所以再加一条绝对余量：`基线 + 25ms`，两者取宽。
 * 于是 741ms 的冷启动仍按 2.5x 管，3.5ms 的计数增量按 28.5ms 管：
 * 既能抓住「慢了一个数量级」，也不会被噪声判红。
 */
const REGRESSION_FACTOR = 2.5;
const REGRESSION_SLACK_MS = 25;
function budgetOf(metric) {
  const base = baseline.metrics?.[metric]?.ms;
  if (typeof base !== "number" || base <= 0) return undefined;
  return Math.max(base * REGRESSION_FACTOR, base + REGRESSION_SLACK_MS);
}

const tmp = mkdtempSync(path.join(tmpdir(), "modu-perf-"));
const dataDir = path.join(tmp, "db");
mkdirSync(dataDir, { recursive: true });

/**
 * 环境对照（第一次，开头）：与第 9 节的结尾对照构成「两个窗口」。
 * 为什么测两次：本机 I/O 劣化是**分钟级抖动**——冷启动在开头测，可能正处抖动窗口
 * （实测 27s），而结尾对照时已恢复（<1s），只测结尾会让判别失效、冷启动被误判成代码回归。
 * 开头这次会预热 wasm（让第 1 节的冷启动实测偏快），偏置方向是「宁可降级不误杀」，
 * 与「对照慢 = 环境」的保守语义一致。
 */
{
  const controlDir = path.join(tmpdir(), `modu-perf-control-start-${process.pid}`);
  const controlT0 = performance.now();
  const controlDb = await PGlite.create(controlDir);
  envControlStartMs = performance.now() - controlT0;
  await controlDb.close();
  rmSync(controlDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 1. 启动 / 迁移
section("1. 启动与迁移（冷启动一次建库 + 全部迁移 SQL）");
const t0 = performance.now();
// 走生产的 openServerDb（含全部迁移 SQL）——测的必须是真实启动路径，不是裸 PGlite
const dbAdapter = await openServerDb({ dataDir });
const openMs = performance.now() - t0;
const db = {
  query: (sql, params) => dbAdapter.query(sql, params),
  close: () => dbAdapter.close(),
};

const t1 = performance.now();
const store = new PgliteCommandStore(dbAdapter);
await store.listAudit(1);
const migrateMs = performance.now() - t1;

record("冷启动（PGlite 初始化）", openMs, 3000, "建库 + wasm 就绪");
record("迁移（全部 create table / create index）", migrateMs, 3000, "含审计/outbox/参数表");

// ---------------------------------------------------------------- 2. 单命令固定开销
section("2. 单命令固定开销（事务 + 审计 + outbox 各 200 次）");
{
  const ROUNDS = 200;
  const t = performance.now();
  for (let index = 0; index < ROUNDS; index += 1) {
    const uow = new PgliteUnitOfWork(dbAdapter, store);
    await uow.insert("modu_cmd_entity", { resource: "perf_probe", id: `p-${index}`, data: { i: index } });
    await uow.enqueue([{ name: "perf.probe", payload: { i: index } }]);
    await uow.commit();
  }
  const perCommand = (performance.now() - t) / ROUNDS;
  record("单命令写入（事务 + outbox，P50 近似）", perCommand, 40, `${ROUNDS} 次取均值`);
}

// ---------------------------------------------------------------- 3. 写入吞吐
section("3. 批量写入吞吐（1000 行，单事务）");
{
  const ROWS = 1000;
  const t = performance.now();
  const uow = new PgliteUnitOfWork(dbAdapter, store);
  for (let index = 0; index < ROWS; index += 1) {
    await uow.insert("modu_cmd_entity", { resource: "perf_bulk", id: `b-${index}`, data: { i: index } });
  }
  await uow.commit();
  const total = performance.now() - t;
  record("批量写入 1000 行（单事务）", total, 8000, `${(ROWS / (total / 1000)).toFixed(0)} 行/秒`);
}

// ---------------------------------------------------------------- 4. 读取上限（20000 行）
section("4. batch 读取上限 20000 行（真实查询，非 mock）");
{
  const BATCH_LIMIT = 20000;
  // 建一张真表并灌数据：batch 读的就是这张表
  await db.query(`create table if not exists perf_rows (id text primary key, k text, seq integer)`);
  const INSERT_CHUNK = 1000;
  const tSeed = performance.now();
  for (let start = 0; start < BATCH_LIMIT; start += INSERT_CHUNK) {
    const values = [];
    const params = [];
    for (let index = start; index < Math.min(start + INSERT_CHUNK, BATCH_LIMIT); index += 1) {
      const base = params.length;
      values.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
      params.push(`r-${index}`, `k-${index % 100}`, index);
    }
    await db.query(`insert into perf_rows (id, k, seq) values ${values.join(",")}`, params);
  }
  const seedMs = performance.now() - tSeed;
  if (!jsonMode) console.log(`  （灌数耗时 ${seedMs.toFixed(0)}ms，不计入断言）`);

  const t = performance.now();
  const read = await db.query(`select * from perf_rows limit ${BATCH_LIMIT}`);
  const readMs = performance.now() - t;
  if (read.rows.length !== BATCH_LIMIT) problems.push(`batch 上限读取只拿到 ${read.rows.length} 行（应为 ${BATCH_LIMIT}）`);
  record(`读取 ${BATCH_LIMIT} 行（batch 上限）`, readMs, 3000, `${read.rows.length} 行返回`);

  // 带过滤的读取（batch 的真实形态：filter + limit）
  const t2 = performance.now();
  const filtered = await db.query(`select * from perf_rows where k = $1 limit ${BATCH_LIMIT}`, ["k-7"]);
  const filteredMs = performance.now() - t2;
  record("读取 20000 行 + 等值过滤", filteredMs, 3000, `${filtered.rows.length} 行命中`);
}

// ---------------------------------------------------------------- 5. 审计查询（分页在总量下）
section("5. 审计查询（含 2000 条审计时的过滤/分页）");
{
  const AUDITS = 2000;
  const tSeed = performance.now();
  for (let start = 0; start < AUDITS; start += 200) {
    const values = [];
    const params = [];
    for (let index = start; index < Math.min(start + 200, AUDITS); index += 1) {
      const base = params.length;
      values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`);
      params.push(`a-${index}`, `a-${index}`, `t-${index % 10}`, "perf.cmd", "u-op", "api", "ok");
    }
    await db.query(
      `insert into modu_audit_log (id, run_id, trace_id, command, actor, source, status) values ${values.join(",")}`,
      params,
    );
  }
  const seedMs = performance.now() - tSeed;
  if (!jsonMode) console.log(`  （灌审计 ${AUDITS} 条耗时 ${seedMs.toFixed(0)}ms，不计入断言）`);

  const t = performance.now();
  const page = await store.queryAudit({ traceId: "t-7", limit: 50 });
  const byTraceMs = performance.now() - t;
  if (page.total === 0) problems.push("审计查询：按 traceId 查不到任何记录（索引或写入有问题）");
  record("审计按 traceId 查（2000 条总量）", byTraceMs, 500, `total=${page.total}`);

  const t2 = performance.now();
  const all = await store.queryAudit({ limit: 50, offset: 1000 });
  const pageMs = performance.now() - t2;
  record("审计分页（offset 1000 + total 计数）", pageMs, 800, `total=${all.total}`);
}

// ---------------------------------------------------------------- 6. 容量口径（真实读路径，任务 J）
/**
 * 上面 1–5 测的是「内核自己跑得快不快」；这一节测的是**平台对外承诺的容量口径**：
 * 走完整的 `DataProxy.read`（授权 → 数据范围 → SQL → 字段策略 → 访问留痕），
 * 10 万行真表、4 个 embed 目标、聚合下推、`count=` 控制键。
 *
 * 为什么这一节在进程内测（不起 serve 进程）：PGlite 是**单写者单连接**，瓶颈就在排队，
 * HTTP 层只是给同一条队列再套一层壳。测排队本身才回答「一个项目目录能扛几路」。
 * 因此这里的数字**不含** Fastify/网络开销——那部分由第 7 节用真实 serve 子进程量出来，
 * 两节同名的指标相减就是传输层的钱（写进文档时口径要一起写清）。
 */
section("6. 容量口径（10 万行项目库：并发读 / embed / 聚合 / 计数）");
{
  const { mkdirSync: mk, writeFileSync: wf } = await import("node:fs");
  const benchDir = path.join(tmp, "bench");
  mk(path.join(benchDir, ".modu"), { recursive: true });

  const EMBED_TARGETS = ["department", "office", "team", "tag"];
  const models = [
    {
      version: 1,
      id: "perf_row",
      table: "perf_row",
      title: "容量压测主表",
      columns: [
        { name: "seq", type: "integer", required: true },
        { name: "k", type: "text", required: true },
        { name: "amount", type: "decimal", precision: 12, scale: 2 },
        ...EMBED_TARGETS.map((t) => ({ name: `${t}_id`, type: "uuid" })),
        { name: "org_id", type: "text" },
      ],
      relations: EMBED_TARGETS.map((t) => ({ column: `${t}_id`, references: { model: t, column: "id" } })),
    },
    ...EMBED_TARGETS.map((t) => ({
      version: 1,
      id: t,
      table: t,
      title: t,
      columns: [
        { name: "name", type: "text", required: true },
        { name: "note", type: "text" },
        { name: "org_id", type: "text" },
      ],
    })),
  ];
  wf(path.join(benchDir, ".modu/models.json"), JSON.stringify(models, null, 2));
  wf(
    path.join(benchDir, ".modu/iam.json"),
    JSON.stringify(
      {
        version: 1,
        users: [{ id: "u-perf", username: "perf", nickname: "容量", status: "active", orgId: "o-a", createdAt: 0, updatedAt: 0 }],
        orgs: [
          { id: "o-root", parentId: null, code: "root", name: "集团", orgType: "company", path: "/root/", status: "active", sort: 1 },
          { id: "o-a", parentId: "o-root", code: "a", name: "组织A", orgType: "company", path: "/root/a/", status: "active", sort: 2 },
        ],
        roles: [{ id: "r-perf", code: "perf", name: "容量", isBuiltin: false, isProtected: false }],
        userRoles: [{ userId: "u-perf", roleId: "r-perf" }],
        rolePermissions: ["perf_row", ...EMBED_TARGETS].map((t) => ({
          roleId: "r-perf",
          permissionCode: `modu.resource.modu_app.${t}.read`,
          dataScope: "tenant",
        })),
      },
      null,
      2,
    ),
  );
  wf(path.join(benchDir, ".modu/datasources.json"), JSON.stringify([{ id: "proj", kind: "pglite", label: "项目库" }]));
  wf(path.join(benchDir, ".modu/commands.json"), JSON.stringify([]));

  // 读路径会跑 MBEL（策略/条件求值），先把内核准备好，否则首个请求的时间全花在装 wasm 上
  const coreSrc = path.join(root, "packages/core/src");
  const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
  kernel.setWasmBytesLoader(() => readFileSync(path.join(coreSrc, "mbel/vendor/mbel-0.5.0.wasm")));
  await (await import(`${coreSrc}/mbel/bridge.ts`)).ensureMbel();

  const { CommandService } = await import(path.join(root, "modu-server/src/logicService.ts"));
  const bench = await CommandService.create({ projectDir: benchDir, jwtSecret: "perf-capacity", env: { ...process.env } });
  const benchDb = bench.projectDb;
  if (!benchDb) throw new Error("容量口径测不起来：项目库没打开（models.json 未生效）");

  const ROWS = 100_000;
  const tSeed = performance.now();
  for (const t of EMBED_TARGETS) {
    await benchDb.query(
      `insert into modu_app.${t} (id, name, note, org_id)
       select md5(('${t}' || g)::text)::uuid, '${t}-' || g, 'n' || (g % 7), 'o-a'
       from generate_series(0, 99) as g`,
    );
  }
  await benchDb.query(`
    insert into modu_app.perf_row (seq, k, amount, ${EMBED_TARGETS.map((t) => `${t}_id`).join(", ")}, org_id)
    select s, 'g-' || (s % 100), ((s % 977) * 1.5)::numeric(12,2),
           ${EMBED_TARGETS.map((t) => `md5(('${t}' || (s % 100))::text)::uuid`).join(", ")},
           'o-a'
    from generate_series(1, ${ROWS}) as s`);
  if (!jsonMode) console.log(`  （灌 ${ROWS} 行 + 4×100 目标耗时 ${Math.round(performance.now() - tSeed)}ms，不计入断言）`);

  const readOne = (params) => bench.proxy.read("u-perf", "proj", "modu_app.perf_row", new URLSearchParams(params));
  const percentile = (list, p) => {
    const sorted = [...list].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))] ?? Number.NaN;
  };

  /**
   * 并发读：N 路各自跑 R 次，量**每个请求的**耗时分布。
   * PGlite 单连接 = 请求在队列上排队，所以 P95 随并发线性上涨是**预期形状**；
   * 出错率必须为 0——单写者假设下「并发一高就报错」等于承诺失效。
   */
  async function concurrency(name, params, level, rounds, budgetMs) {
    const times = [];
    let errors = 0;
    const runWorker = async () => {
      for (let i = 0; i < rounds; i += 1) {
        const t = performance.now();
        try {
          const res = await readOne(params);
          if (Array.isArray(res.rows)) times.push(performance.now() - t);
          else errors += 1;
        } catch {
          errors += 1;
        }
      }
    };
    const wall = performance.now();
    await Promise.all(Array.from({ length: level }, runWorker));
    const wallMs = performance.now() - wall;
    const total = times.length + errors;
    const p50 = percentile(times, 50);
    const p95 = percentile(times, 95);
    if (errors > 0) assertGate(`${name} 并发 ${level} 路错误率`, false, `${errors}/${total} 次失败（单写者队列不该丢请求）`);
    else assertGate(`${name} 并发 ${level} 路错误率`, true, `0/${total} 次失败`);
    record(`${name} 并发 ${level} 路 P95`, p95, budgetMs, `P50=${p50.toFixed(1)}ms 共 ${total} 次 错误率 ${((errors / total) * 100).toFixed(1)}% 吞吐 ${(total / (wallMs / 1000)).toFixed(0)}req/s`);
    return { p50, p95 };
  }

  const LIST = { select: "seq,k,amount", limit: "50" };
  /*
   * 第 7 节（HTTP 层）要拿这两条进程内数字当对照——「传输层值多少钱」只能这么算，
   * 所以它们在块级变量里留一份，不留就得把第 6 节的结构摊平。
   */
  let plainLaneP50 = Number.NaN;
  let embedLaneP50 = Number.NaN;
  for (const [level, budget] of [[1, 200], [5, 400], [20, 800], [50, 1500]]) {
    await concurrency("并发读（50 行列表）", LIST, level, level === 1 ? 20 : 10, budget);
  }

  // embed：主表 2000 行（= 闸门上限）× 4 个关联目标
  const embedSelect = `seq,k,${EMBED_TARGETS.map((t) => `${t}(name,note)`).join(",")}`;
  {
    const times = [];
    let shape;
    let shapeOk = true;
    for (let i = 0; i < 5; i += 1) {
      const t = performance.now();
      const res = await readOne({ select: embedSelect, limit: "2000" });
      times.push(performance.now() - t);
      shape = `行数 ${res.rows.length}，首个关系 ${JSON.stringify(res.rows[0]?.[EMBED_TARGETS[0]])}`;
      if (res.rows.length !== 2000 || !res.rows[0][EMBED_TARGETS[0]]) shapeOk = false;
    }
    assertGate("embed 2000 行 × 4 目标返回形态", shapeOk, shape);
    embedLaneP50 = percentile(times, 50);
    record("embed 2000 行 + 4 个目标 P95", percentile(times, 95), 2000, `P50=${percentile(times, 50).toFixed(1)}ms（每行 4 次关系展开，全部在服务端拼回）`);
  }

  /*
   * 授权判定次数与行数无关（v2.11 ② 热生效的读代价防线）。
   * 为什么要有这一条而不是只靠时间阈值：改前一次 2000 行 embed 读，字段裁剪按
   * 「每行每列」各取一次当前快照（每次快照 = 一次文件 stat），读代价是 O(行×列)——
   * 时间阈值只说得出「慢了 30ms」，说不出「慢在判定次数随行数放大」，于是同一件事
   * 会在每次加列/加行时重新发生。这里直接数快照读取次数：10 行与 2000 行必须**同阶**。
   */
  {
    const loader = bench.authorizer.iam;
    const innerCurrent = loader.current.bind(loader);
    let snapReads = 0;
    loader.current = () => {
      snapReads += 1;
      return innerCurrent();
    };
    await readOne({ select: embedSelect, limit: "10" });
    const at10 = snapReads;
    snapReads = 0;
    await readOne({ select: embedSelect, limit: "2000" });
    const at2000 = snapReads;
    loader.current = innerCurrent;
    assertGate(
      "字段裁剪的快照读取次数不随行数增长（每请求一次解析，v2.11 ②）",
      at10 > 0 && at2000 <= at10 * 2 + 2,
      `limit=10 → ${at10} 次，limit=2000 → ${at2000} 次（200 倍行数，判定次数须同阶）`,
    );
  }

  /*
   * D 的闸门实测触发点：`EMBED_TOO_MANY_ROWS` 卡在**主表返回行数 > 2000**。
   * 这一条把「5000 行 + embed」这种问法直接判死：不是慢，是**设计拒答**，
   * 容量文档里必须写清上限，而不是给人一个测不出来的指标。
   */
  {
    const flip = async (limit) => {
      try {
        await readOne({ select: embedSelect, limit: String(limit) });
        return "通过";
      } catch (error) {
        return (error instanceof Error ? error.message : String(error)).includes("EMBED_TOO_MANY_ROWS") ? "拒绝" : String(error);
      }
    };
    const at2000 = await flip(2000);
    const at2001 = await flip(2001);
    const at5000 = await flip(5000);
    assertGate(
      "embed 行数闸门触发点",
      at2000 === "通过" && at2001 === "拒绝" && at5000 === "拒绝",
      `2000=${at2000} / 2001=${at2001} / 5000=${at5000}（期望 2000 行通过、2001 行起 EMBED_TOO_MANY_ROWS；>2000 的 embed 不是慢，是拒答）`,
    );
  }

  // 聚合下推：10 万行 group by + sum（F/G 的成果）
  {
    const t = performance.now();
    const grouped = await readOne({ select: "k(group),amount(sum),amount(count)", group: "k", limit: "100" });
    const groupMs = performance.now() - t;
    assertGate(
      "10 万行分组聚合结果",
      grouped.rows.length === 100 && grouped.rows[0].amount_sum !== undefined,
      `组数 ${grouped.rows.length}，首行 ${JSON.stringify(grouped.rows[0])}`,
    );
    record("10 万行 group by + sum（100 组）", groupMs, 5000, `服务端分组，回 100 行；decimal 仍是字符串（${String(grouped.rows[0].amount_sum)}）`);

    const t2 = performance.now();
    const whole = await readOne({ select: "amount(sum),amount(count)" });
    record("10 万行全表 sum + count", performance.now() - t2, 5000, `合计 ${String(whole.rows[0].amount_sum)} / ${whole.rows[0].amount_count} 行`);
  }

  /*
   * `count=exact` 的代价决定「真实总数能不能默认开」。
   * 对照组是同一请求不带计数口径；差值就是每次翻页多付的钱。
   * estimated/planned 走 pg_class.reltuples：刚灌完数没 analyze 时**给不出数**，
   * 回 `*` 是诚实，不是失败——但默认开就必须接受这个星号。
   */
  {
    const timeOf = async (params, rounds) => {
      const times = [];
      let range;
      let rows;
      for (let i = 0; i < rounds; i += 1) {
        const t = performance.now();
        const res = await readOne(params);
        times.push(performance.now() - t);
        range = res.contentRange;
        rows = res.rows;
      }
      return { p50: percentile(times, 50), range, rows };
    };
    const plain = await timeOf(LIST, 5);
    plainLaneP50 = plain.p50;
    const exact = await timeOf({ ...LIST, count: "exact" }, 5);
    const estimated = await timeOf({ ...LIST, count: "estimated" }, 5);
    const delta = exact.p50 - plain.p50;
    assertGate("count=exact 回真实总数", exact.range !== undefined && exact.range.includes(`/${ROWS}`), `content-range=${String(exact.range)}`);
    record("count=exact 相对不计数的增量", delta, 1000, `不计数 P50=${plain.p50.toFixed(2)}ms → exact P50=${exact.p50.toFixed(2)}ms（${ROWS} 行表）`);
    record("count=estimated 相对不计数的增量", estimated.p50 - plain.p50, 1000, `估算口径 ${ROWS} 行表 P50=${estimated.p50.toFixed(2)}ms；未 analyze 时总数位是星号：${String(estimated.range)}`);

    const deep = await timeOf({ ...LIST, offset: String(ROWS / 2), count: "exact" }, 3);
    record("翻页到中点 + 真实总数（offset 50000）", deep.p50, 3000, `offset 是**全表扫**的钱，不是计数的钱：P50=${deep.p50.toFixed(1)}ms（同页不计数 ${plain.p50.toFixed(1)}ms）`);

    /*
     * 键集分页的钱应该与深度无关——但这句结论不能靠嘴说，要在**同一个位置**上比：
     * 让 offset 读到第 50000 行之后的那一页，再由它吐出游标，用游标读「再下一页」，
     * 和 offset 版再下一页（第 50050 行）对照。两笔钱买的是同一批行。
     *
     * select 里必须带上全部排序列（这里是 seq 与兜底的 id）：没带的话服务端**发不出游标**
     * ——那是 K13 断言过的诚实行为，不是本页能省略的脚注。
     */
    const DEEP = { select: "id,seq,k,amount", limit: "50", order: "seq:asc" };
    const at = await readOne({ ...DEEP, offset: String(ROWS / 2) });
    const hop = typeof at.nextCursor === "string" ? at.nextCursor : null;
    assertGate("深度 5 万处的页也能吐出可用的游标", hop !== null, { cursor: String(hop)?.slice(0, 16) });
    if (hop !== null) {
      const offsetNext = await timeOf({ ...DEEP, offset: String(ROWS / 2 + 50) }, 3);
      const cursorNext = await timeOf({ ...DEEP, cursor: hop }, 5);
      const sameRows = (offsetNext.rows ?? []).map((row) => row.seq).join() === (cursorNext.rows ?? []).map((row) => row.seq).join();
      assertGate("游标下一页与 offset 下一页是同一批行（两条路必须同数据，否则对比无意义）", sameRows, { offset: (offsetNext.rows ?? []).slice(0, 2).map((row) => row.seq), cursor: (cursorNext.rows ?? []).slice(0, 2).map((row) => row.seq) });
      record("同一深度的下一页：游标（对照 offset 50050）", cursorNext.p50, 3000, `offset 版 P50=${offsetNext.p50.toFixed(1)}ms（先扫掉前 50050 行再丢掉）↔ 游标版 P50=${cursorNext.p50.toFixed(1)}ms（只读这一页）`);
    }
  }

  await bench.close();

  /*
   * ---------------------------------------------------------------- 7. HTTP 层与混合负载
   *
   * 第 6 节的数字全部止步于 `DataProxy.read()`：不含 Fastify、不含 JSON 序列化、不含 socket 往返，
   * 而且**只测过读**。部署时用户打的是 `/api/data` 与 `/api/cmd/<id>`，写还要和读抢同一条
   * PGlite 队列。这一节把同一个库交给真实 serve 子进程，量的是部署形态的钱：
   * 与第 6 节同名指标的差值 = 传输层的成本；读写混合的读数 = 单写者队列的排队代价。
   *
   * 口径仍是「一台机器、一个进程、loopback」：外网 RTT、TLS、多进程共享 dataDir 不在这里
   * （后者是禁止项，不是上限，见 deployment.md「单写者假设」）。
   */
  section("7. HTTP 层与混合负载（真实 serve：Fastify + 序列化 + 往返 + 读写抢同一条队列）");
  {
    const { writeFileSync: wfHttp, existsSync } = await import("node:fs");
    const { spawn, spawnSync } = await import("node:child_process");
    const net = (await import("node:net")).default;

    // serve 需要项目身份与其余配置件；命令通道要一条真写库的命令（读写混合与命令并发都靠它）
    wfHttp(path.join(benchDir, ".modu/project.json"), JSON.stringify({ version: 1, id: "perf-cap", title: "容量压测" }));
    for (const name of ["integrations.json", "rules.json", "machines.json", "schedules.json"]) {
      if (!existsSync(path.join(benchDir, ".modu", name))) wfHttp(path.join(benchDir, ".modu", name), "[]");
    }
    /*
     * 命令权限不是逃生口：`MODU_AUTH_DISABLED=1` 只免登录，不免授权（否则「权限模型」这一层
     * 就永远压不到真实路径）。所以这里显式把 `perf.write` 授给压测角色。
     */
    {
      const iam = JSON.parse(readFileSync(path.join(benchDir, ".modu/iam.json"), "utf8"));
      iam.rolePermissions.push({ roleId: "r-perf", permissionCode: "perf.write", dataScope: "tenant" });
      wfHttp(path.join(benchDir, ".modu/iam.json"), JSON.stringify(iam, null, 2));
    }
    wfHttp(
      path.join(benchDir, ".modu/commands.json"),
      JSON.stringify([
        {
          id: "perf.write",
          permission: "perf.write",
          idempotentBy: ["k"],
          slots: {},
          persist: [{ kind: "insert", resource: "modu_app.perf_row", values: { seq: "$input.seq", k: "$input.k", org_id: "o-a" } }],
        },
      ]),
    );

    const port = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
      probe.on("error", reject);
    });
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server/src/cli.ts"), "serve"], {
      cwd: root,
      env: {
        ...process.env,
        MODU_PROJECT_DIR: benchDir,
        VITE_PORT_SERVER: String(port),
        MODU_AUTH_DISABLED: "1",
        MODU_DEV_ACTOR: "u-perf",
        MODU_LOG_LEVEL: "error",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childLogs = [];
    child.stdout.on("data", (chunk) => childLogs.push(String(chunk)));
    child.stderr.on("data", (chunk) => childLogs.push(String(chunk)));

    /**
     * RSS 取数走 serve 自己的 `/health.observability.metrics.rssBytes`（服务端自报）。
     * 为什么不 `ps -o rss=`：沙箱/加固环境对外部进程探测经常直接拒绝（实测报
     * operation not permitted），拿不到就 NaN，门禁假红；自报零依赖、跨平台一致。
     */
    const rssOf = async () => {
      try {
        const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) });
        const body = await response.json();
        const bytes = body?.observability?.metrics?.rssBytes;
        return Number.isFinite(bytes) && bytes > 0 ? bytes / (1024 * 1024) : Number.NaN;
      } catch {
        return Number.NaN;
      }
    };

    try {
      const deadline = Date.now() + 90_000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          ready = (await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) })).ok;
          if (ready) break;
        } catch {
          /* 尚未就绪 */
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assertGate("serve 子进程接管同一个 dataDir（第 6 节的 10 万行还在）", ready, childLogs.join("").slice(-300));
      if (!ready) throw new Error("serve 未就绪，跳过 HTTP 层口径");

      const DATA = "/api/data/proj/modu_app.perf_row";
      async function request(url, init) {
        const t = performance.now();
        const response = await fetch(`${base}${url}`, { ...init, signal: AbortSignal.timeout(30_000) });
        const text = await response.text();
        return { ms: performance.now() - t, status: response.status, text, bytes: text.length, headers: response.headers };
      }
      const readUrl = (params) => `${DATA}?${new URLSearchParams(params).toString()}`;

      /*
       * 传输层的钱 = 同一件事在 HTTP 上贵多少。对照基准取第 6 节进程内那条同名指标，
       * 所以这里的数字必须**大于**进程内那条才算自洽（小于 = 有一侧没在测同一件事）。
       */
      const httpOf = async (params, rounds) => {
        const times = [];
        let bytes = 0;
        for (let i = 0; i < rounds; i += 1) {
          const res = await request(readUrl(params));
          if (res.status !== 200) throw new Error(`HTTP ${res.status}：${res.text.slice(0, 120)}`);
          times.push(res.ms);
          bytes = res.bytes;
        }
        return { p50: percentile(times, 50), p95: percentile(times, 95), bytes };
      };

      const one = await httpOf(LIST, 30);
      record("HTTP 单路：列表 50 行 P95", one.p95, 600, `P50=${one.p50.toFixed(2)}ms（进程内同请求 P50=${plainLaneP50.toFixed(2)}ms）响应体 ${(one.bytes / 1024).toFixed(1)}KB`);

      async function lane(name, url, level, rounds, budgetMs, init) {
        const times = [];
        let errors = 0;
        const worker = async () => {
          for (let i = 0; i < rounds; i += 1) {
            try {
              const res = await request(url, init);
              if (res.status >= 400) errors += 1;
              else times.push(res.ms);
            } catch {
              errors += 1;
            }
          }
        };
        const wall = performance.now();
        await Promise.all(Array.from({ length: level }, worker));
        const wallMs = performance.now() - wall;
        const total = times.length + errors;
        assertGate(`${name} 并发 ${level} 路错误率`, errors === 0, `${errors}/${total} 次失败（HTTP 层排队不该丢请求）`);
        record(`${name} 并发 ${level} 路 P95`, percentile(times, 95), budgetMs, `P50=${percentile(times, 50).toFixed(1)}ms 共 ${total} 次 吞吐 ${(total / (wallMs / 1000)).toFixed(0)}req/s`);
        return { p50: percentile(times, 50), p95: percentile(times, 95) };
      }

      await lane("HTTP 读（50 行列表）", readUrl(LIST), 20, 10, 1200);
      await lane("HTTP 读（50 行列表）", readUrl(LIST), 50, 10, 2500);

      const embedHttp = await httpOf({ select: embedSelect, limit: "2000" }, 3);
      record("HTTP embed 2000 行 + 4 个目标 P95", embedHttp.p95, 4000, `P50=${embedHttp.p50.toFixed(1)}ms（进程内同请求 P50=${embedLaneP50.toFixed(1)}ms）响应体 ${(embedHttp.bytes / 1024).toFixed(0)}KB——关系展开在服务端算完，序列化在 HTTP 这层付钱`);

      const countHttp = await httpOf({ ...LIST, count: "exact" }, 10);
      record("HTTP count=exact P95", countHttp.p95, 1200, `P50=${countHttp.p50.toFixed(1)}ms；头里的总数仍是真数出来的那串`);

      /*
       * 命令通道：每次都带唯一幂等键（同键 = 重放，测的就不是执行而是缓存）。
       * 断言「跑成功」不够，要断言**每一行都落库**：单写者队列下丢一次写是最贵的失败。
       */
      const CMD_WRITE = (key, seq) => ({
        method: "POST",
        headers: { "content-type": "application/json", "x-modu-actor": "u-perf" },
        body: JSON.stringify({ input: { k: key, seq } }),
      });
      const probeKey = `perf-cmd-${Date.now()}`;
      const firstCmd = await request("/api/cmd/perf.write", CMD_WRITE(`${probeKey}-0`, 1));
      assertGate("命令通道在 HTTP 上可跑（200 + 一条真插）", firstCmd.status === 200, `${firstCmd.status} ${firstCmd.text.slice(0, 160)}`);

      {
        const times = [];
        let errors = 0;
        const worker = async (offset) => {
          for (let i = 0; i < 10; i += 1) {
            const key = `${probeKey}-w${offset}-${i}`;
            try {
              const res = await request("/api/cmd/perf.write", CMD_WRITE(key, i));
              if (res.status >= 400) errors += 1;
              else times.push(res.ms);
            } catch {
              errors += 1;
            }
          }
        };
        const wall = performance.now();
        await Promise.all(Array.from({ length: 20 }, (_unused, offset) => worker(offset)));
        const wallMs = performance.now() - wall;
        const total = times.length + errors;
        assertGate("命令并发 200 次（20 路 × 10 次）零失败", errors === 0, `${errors}/${total} 次失败`);
        record("HTTP 命令并发 20 路真执行 P95", percentile(times, 95), 3000, `P50=${percentile(times, 50).toFixed(1)}ms 共 ${total} 次 吞吐 ${(total / (wallMs / 1000)).toFixed(0)}req/s（每次含事务 + 审计 + 一行真插）`);
        const counted = await request(`${DATA}?select=id&count=exact&k=${encodeURIComponent(`like.${probeKey}-w%`)}`);
        const landedTotal = Number((counted.headers.get("content-range") ?? "").split("/")[1]);
        assertGate("每一次并发命令都真的落了库：20 路 × 10 次 = 200 行（丢一次写就是丢一次账）", landedTotal === 200, { total: landedTotal, range: counted.headers.get("content-range") });
      }

      /*
       * 读写混合：单写者队列最容易被问的就是「有人在写，我的读还快不快」。
       * 5 路写持续灌，同时量读 P95，与第 6 节同并发的纯读对照。
       */
      {
        const stop = { flag: false };
        const writers = Array.from({ length: 5 }, (_unused, offset) =>
          (async () => {
            let i = 0;
            while (!stop.flag && i < 40) {
              i += 1;
              const key = `${probeKey}-mix${offset}-${i}`;
              await request("/api/cmd/perf.write", CMD_WRITE(key, i)).catch(() => undefined);
            }
            stop.flag = true;
          })(),
        );
        const readTimes = [];
        let readErrors = 0;
        const reader = async () => {
          for (let i = 0; i < 40; i += 1) {
            try {
              const res = await request(readUrl(LIST));
              if (res.status >= 400) readErrors += 1;
              else readTimes.push(res.ms);
            } catch {
              readErrors += 1;
            }
          }
        };
        const wall = performance.now();
        await Promise.all([...writers, ...Array.from({ length: 20 }, reader)]);
        const wallMs = performance.now() - wall;
        assertGate("读写混合时读零失败（写挤占队列，但不丢请求）", readErrors === 0, `${readErrors} 次读失败`);
        record("读写混合：20 路读在 5 路写下的 P95", percentile(readTimes, 95), 4000, `P50=${percentile(readTimes, 50).toFixed(1)}ms 纯读 20 路对照见上一条；写 ${(80 / (wallMs / 1000)).toFixed(0)}req/s 同时进来`);
      }

      /*
       * 长跑（泄漏嗅探，不是内存上限）：一批固定请求之后 serve 的 RSS 增量。
       * 断言写「这一批涨多少 MB」的宽松上界：真有泄漏（每请求留一个对象）会越界，
       * GC 的正常抖动不会。RSS 是 MB，不该混进以毫秒计的 `perf-baseline.json` 台账，
       * 所以这一条只出断言、不出指标。
       */
      {
        const before = await rssOf();
        let pumped = 0;
        for (let batch = 0; batch < 20; batch += 1) {
          await Promise.all(Array.from({ length: 25 }, () => request(readUrl(LIST)))).then((rs) => {
            pumped += rs.filter((res) => res.status === 200).length;
          });
        }
        const after = await rssOf();
        const grew = after - before;
        assertGate(
          `长跑 ${pumped} 次请求后 RSS 增长有界（泄漏嗅探，不是内存承诺）`,
          Number.isFinite(after) && grew < 90,
          `RSS ${before.toFixed(0)}MB → ${after.toFixed(0)}MB（${grew >= 0 ? "+" : ""}${grew.toFixed(1)}MB / ${pumped} 次）`,
        );
      }
    } catch (error) {
      assertGate("HTTP 层口径可跑", false, error instanceof Error ? error.message : String(error));
    } finally {
      child.kill("SIGTERM");
      await Promise.race([new Promise((resolve) => child.once("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 5000))]);
    }
  }
}

// ---------------------------------------------------------------- 8. 对照基线（回归检测）
section("8. 对照基线（回归检测）");
{
  // 快照一份再遍历：把结果 push 回 results 会让循环把「对照结果」也拿去对照（自我递归）
  const measured = results.slice();
  for (const result of measured) {
    const key = metricKey(result.name);
    const budget = budgetOf(key);
    if (budget === undefined) continue;
    const ok = result.ms <= budget;
    results.push({
      name: `${result.name} ↔ 基线`,
      ms: result.ms,
      budgetMs: Math.round(budget * 10) / 10,
      ok,
      detail: `基线 ${baseline.metrics[key].ms}ms → ${budget >= baseline.metrics[key].ms * REGRESSION_FACTOR ? `× ${REGRESSION_FACTOR}` : `+${REGRESSION_SLACK_MS}ms 绝对余量（基线太小，倍数无效）`}`,
    });
    if (!ok) timingProblems.push(`${key} 回归：${result.ms.toFixed(1)}ms > 预算 ${budget.toFixed(1)}ms（基线 ${baseline.metrics[key].ms}ms）`);
  }
}

/** 指标 key：名字里的空格/括号不适合做 JSON key，统一 slug 化 */
function metricKey(name) {
  return name
    .replace(/↔ 基线$/, "")
    .trim()
    .replace(/[\s（）()、，,+/]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

await db.close();
rmSync(tmp, { recursive: true, force: true });

// ---------------------------------------------------------------- 输出 / 记录
const metrics = {};
for (const result of results) {
  if (result.name.endsWith("↔ 基线")) continue;
  metrics[metricKey(result.name)] = { ms: result.ms, detail: result.detail };
}

// ---------------------------------------------------------------- 9. 环境劣化判别（裸 PGlite.create 对照）
section("9. 环境劣化判别（裸 PGlite.create 对照）");
{
  const controlDir = path.join(tmpdir(), `modu-perf-control-${process.pid}`);
  const controlT0 = performance.now();
  const controlDb = await PGlite.create(controlDir);
  envControlEndMs = performance.now() - controlT0;
  await controlDb.close();
  rmSync(controlDir, { recursive: true, force: true });
  /*
   * 判别原则：**代码回归只会拖慢服务自己的路径，不会拖慢一次性的裸建库**。
   * 对照在**开头与结尾各测一次**（本机 I/O 劣化是分钟级抖动，只测一个窗口会漏判），
   * 任一次超冷启动预算（3000ms，与第 1 节同口径）= 本机 I/O 劣化，此时绝对耗时类
   * 判定（timingProblems）降级为「环境未达标」，不算代码失败——但逐条如实打印，
   * 不静默吞掉。两次对照都不慢而服务慢 → 照常判回归。
   */
  const worst = Math.max(envControlStartMs, envControlEndMs);
  envDegraded = worst > 3000;
  if (!jsonMode) {
    console.log(
      `  对照 create：开头 ${envControlStartMs.toFixed(0)}ms / 结尾 ${envControlEndMs.toFixed(0)}ms` +
      `（阈值 3000ms，取最差）→ ${envDegraded ? "环境劣化，耗时类判定降级" : "环境正常，判定有效"}`,
    );
  }
}

if (envDegraded && recordMode) {
  problems.push(
    `本机 I/O 劣化（对照 create 最差 ${Math.max(envControlStartMs, envControlEndMs).toFixed(0)}ms > 3000ms）：禁止刷新基线——` +
    "把劣化数字写进 perf-baseline.json 等于给未来所有回归放水。等环境恢复后再 --record。",
  );
} else {
  if (envDegraded) {
    for (const problem of timingProblems) envSkipped.push(`${problem}〔环境劣化，不判代码回归〕`);
  } else {
    problems.push(...timingProblems);
  }
  if (recordMode) {
    const next = {
      version: 1,
      recordedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        // CPU 型号影响很大：换机器必须重新 record（否则基线无意义）
        cpu: (await import("node:os")).cpus()[0]?.model ?? "unknown",
        note:
          "单机 PGlite。1–5 节无并发；6 节是**进程内并发**（PGlite 单连接 = 请求排队，不含 Fastify 与网络）。" +
          "回答「同一台机器能扛多大、有没有退化」，不是生产 QPS。",
      },
      regressionFactor: REGRESSION_FACTOR,
      regressionSlackMs: REGRESSION_SLACK_MS,
      metrics,
    };
    mkdirSync(path.dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    if (!jsonMode) console.log(`\n✓ 已记录基线 → ${path.relative(root, baselinePath)}（${Object.keys(metrics).length} 项指标）`);
  }
}

if (jsonMode) {
  console.log(JSON.stringify({ recorded: recordMode, results, assertions, problems, envSkipped }, null, 2));
} else {
  console.log("\n指标：");
  for (const result of results) {
    const mark = result.ok ? "✓" : "✗";
    console.log(`  ${mark} ${result.name.padEnd(40)} ${String(result.ms).padStart(8)}ms   预算 ${String(Math.round(result.budgetMs)).padStart(6)}ms   ${result.detail ?? ""}`);
  }
  if (assertions.length > 0) {
    console.log("\n断言（不计时）：");
    for (const item of assertions) {
      const detail = typeof item.detail === "string" ? item.detail : JSON.stringify(item.detail);
      console.log(`  ${item.ok ? "✓" : "✗"} ${item.name.padEnd(40)} ${detail}`);
    }
  }
  if (envSkipped.length > 0) {
    console.log(`\n⚠️ 环境劣化降级 ${envSkipped.length} 处（不判代码回归，但如实报告）：`);
    for (const item of envSkipped) console.log(`  - ${item}`);
  }
  if (problems.length === 0) {
    console.log(`\n✓ 性能基线达标（${results.length} 项指标 + ${assertions.length} 项断言，硬阈值 + ${REGRESSION_FACTOR}x 回归容忍）`);
  } else {
    console.log(`\n✗ 性能不达标 ${problems.length} 处：`);
    for (const problem of problems) console.log(`  - ${problem}`);
  }
}
process.exitCode = problems.length > 0 ? 1 : 0;
