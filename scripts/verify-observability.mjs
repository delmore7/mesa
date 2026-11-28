#!/usr/bin/env node
/**
 * 可观测增强门禁（O.health / L1.audit，P2）：`npm run verify:observability`
 *
 * 为什么必须单独一道门禁：`/health` 与审计查询都只能「人看着没问题」。
 * 而这两项新增能力（Prometheus 导出 / 审计导出）的失败模式全是**静默且致命**的：
 *   ① label 没转义 → 采集端 parser 被打断，整条时间线消失（而服务本身 200）；
 *   ② 数值输出 NaN/0 → 「没积压」与「查不到」被混成同一个数（告警该响时不响）；
 *   ③ route 用实际 URL → 每个用户输入都制造一个新 label（采集端内存事故）；
 *   ④ CSV 不转义/不防公式注入 → 审计导出被 Excel 打开时执行 payload；
 *   ⑤ 导出不封顶 → 一次请求把同步进程的内存交给调用方决定。
 * 这五条都不能靠 review 守住。
 *
 * 断言（4 组）：
 *   U 纯函数：renderPrometheus 的族名/格式/label 转义/空 group 省略/数值纪律（不起服务）
 *   M /metrics：content-type v0.0.4、全部族名、每行可解析、模板路由 label、不泄露凭据/URL/路径
 *   A 审计导出 jsonl：过滤生效、字段齐全、默认格式、空结果不 500、封顶 + truncated 头
 *   C 审计导出 csv：RFC4180 转义、公式注入防护、表头固定、未知 format 400
 *
 * 实现纪律：零外网——临时项目 + 随机 loopback 端口起本机 serve，只打 127.0.0.1；
 * 结束时杀子进程 + 删临时目录。截断断言用**真实 5000 行封顶**（先往临时库灌 5100 条
 * 审计，再验不过滤导出拿 5000 行 + `x-modu-truncated: 1`），不为了测试放宽上限。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
}

/**
 * 必需族（集成断言用）：`modu_outbox_oldest_pending_age_seconds` 与
 * `modu_last_error_timestamp_seconds` **不在**这里——它们按语义条件省略
 * （无积压 / 无 5xx），强制要求存在反而会把「缺指标」和「没积压」混为一谈。
 * 这两族的「存在路径」由 U 组的纯函数断言覆盖。
 */
const FAMILIES = [
  "modu_up",
  "modu_uptime_seconds",
  "modu_version_info",
  "modu_requests_total",
  "modu_request_errors_total",
  "modu_commands_total",
  "modu_schedules",
  "modu_outbox_events",
  "modu_datasource_health",
];

/** 指标数据行：`name{labels} value` / `name value`，值必须是有限数字 */
const SAMPLE_LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})? (-?\d+(?:\.\d+)?)$/;

function samplesOf(text) {
  return text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
}

// ---------------------------------------------------------------- U. renderPrometheus 纯函数

console.log("U. renderPrometheus 纯函数（不起服务）");
const { escapeLabelValue, renderPrometheus } = await import(path.join(root, "modu-server", "src", "metrics.ts"));

function baseInput(overrides = {}) {
  return {
    version: "0.1.0-obs",
    startedAt: 1_700_000_000_000,
    now: 1_700_000_061_500,
    counters: {
      requests: 7,
      errors4xx: 2,
      errors5xx: 1,
      commands: 5,
      commandsFailed: 2,
      byRoute: new Map([["GET /health", new Map([[200, 6], [500, 1]])]]),
      lastErrorAt: "2026-11-01T09:30:00.000Z",
    },
    schedules: { count: 2, ids: ["obs.a", "obs.b"], failing: ["obs.b"] },
    outbox: { pending: 3, deadLettered: 1, skippedNoConsumer: 2, oldestPendingAgeSeconds: 42 },
    datasources: [{ id: "obs-local", status: "ok" }],
    ...overrides,
  };
}

{
  const text = renderPrometheus(baseInput());
  check("输出以 # HELP 开头（v0.0.4 族声明在前）", text.startsWith("# HELP modu_up "));
  check("输出以换行结尾（v0.0.4 要求最后一行 LF 结束）", text.endsWith("\n"));
  check(
    "包含全部指标族的 HELP/TYPE",
    FAMILIES.every((name) => text.includes(`# HELP ${name} `) && text.includes(`# TYPE ${name} `)),
    FAMILIES.filter((name) => !text.includes(`# TYPE ${name} `)),
  );
  const samples = samplesOf(text);
  check(
    "每个数据行都是 `name{labels} value` 且数值可 parse（无裸 NaN/Infinity）",
    samples.length > 0 && samples.every((line) => SAMPLE_LINE.test(line)),
    samples.filter((line) => !SAMPLE_LINE.test(line)).slice(0, 2),
  );
  check("modu_up 恒为 1（进程活着才有这个端点）", text.includes("modu_up 1"));
  check("uptime = (now - startedAt) / 1000（注入时钟，61.5s）", text.includes("modu_uptime_seconds 61.5"), text.split("\n").find((line) => line.startsWith("modu_uptime_seconds")));
  check("modu_version_info{version} 1", text.includes('modu_version_info{version="0.1.0-obs"} 1'));
  check("commands ok = total - failed（3 = 5 - 2）", text.includes('modu_commands_total{result="ok"} 3') && text.includes('modu_commands_total{result="failed"} 2'));
  check("errors 分 4xx/5xx 两条", text.includes('modu_request_errors_total{class="4xx"} 2') && text.includes('modu_request_errors_total{class="5xx"} 1'));
  check("schedules total/failing", text.includes('modu_schedules{state="total"} 2') && text.includes('modu_schedules{state="failing"} 1'));
  check("outbox 三态", text.includes('modu_outbox_events{state="pending"} 3') && text.includes('modu_outbox_events{state="dead_letter"} 1') && text.includes('modu_outbox_events{state="skipped_no_consumer"} 2'));
  check("outbox 最早待投递年龄", text.includes("modu_outbox_oldest_pending_age_seconds 42"));
  check("datasource health{ds,status} 1", text.includes('modu_datasource_health{ds="obs-local",status="ok"} 1'));
  check("最近一次 5xx 时刻转 Unix 秒", /^modu_last_error_timestamp_seconds \d+(\.\d+)?$/m.test(text));
}

{
  // label 转义：反斜杠 → 引号 → 换行（顺序颠倒会把 \\n 变成字面量再被吃掉）
  check('escapeLabelValue 转义顺序正确（\\\\、\\"、\\n）', escapeLabelValue('a"b\\c\nd') === 'a\\"b\\\\c\\nd', escapeLabelValue('a"b\\c\nd'));
  const weirdRoute = 'GET /weird "x" \\y\nz';
  const text = renderPrometheus(baseInput({ counters: { ...baseInput().counters, byRoute: new Map([[weirdRoute, new Map([[200, 1]])]]) } }));
  const routeLine = samplesOf(text).find((line) => line.startsWith("modu_requests_total{route="));
  check("route label 内的引号/反斜杠/换行被转义（不打断 parser）", routeLine === 'modu_requests_total{route="GET /weird \\"x\\" \\\\y\\nz",status="200"} 1', routeLine);
  check("转义后仍是单行（没有把一条样本拆成两行）", typeof routeLine === "string" && !routeLine.includes("\n"));
}

{
  // 空 group / 降级语义：宁可缺指标，也不输出 NaN 或空标签
  const noOutbox = renderPrometheus(baseInput({ outbox: null }));
  check("outbox 查询失败（null）→ 整族省略，不输出 NaN", !noOutbox.includes("modu_outbox_events") && !noOutbox.includes("modu_outbox_oldest_pending_age_seconds") && !noOutbox.includes("NaN"));
  const noAge = renderPrometheus(baseInput({ outbox: { pending: 0, deadLettered: 0, skippedNoConsumer: 0, oldestPendingAgeSeconds: null } }));
  check("无积压（age=null）→ 事件族在、年龄指标省略", noAge.includes('modu_outbox_events{state="pending"} 0') && !noAge.includes("modu_outbox_oldest_pending_age_seconds"));
  const noRoutes = renderPrometheus(baseInput({ counters: { ...baseInput().counters, byRoute: new Map() } }));
  check("没有请求的路由 → 不输出只有族声明的空 group", !noRoutes.includes("# TYPE modu_requests_total"));
  const noError = renderPrometheus(baseInput({ counters: { ...baseInput().counters, lastErrorAt: null } }));
  check("无 5xx（lastErrorAt=null）→ 不输出 1970 年时间戳", !noError.includes("modu_last_error_timestamp_seconds"));
  const nanInput = renderPrometheus(baseInput({ outbox: { pending: Number.NaN, deadLettered: 0, skippedNoConsumer: 0, oldestPendingAgeSeconds: null } }));
  check("非有限值样本被丢弃（不出 NaN 行）", !nanInput.includes("NaN"));
}

{
  /*
   * 池指标（N 卡 R1.5）。三条纪律，缺一条这个指标就白做：
   *   ① PGlite 模式没有池 → 整族省略，不能输出「池是 0」；
   *   ② 空闲态（全是 0）**必须输出**——0 是真实数值，与「没有池」是两件事；
   *   ③ waiting 是数值不是布尔：偶尔 > 0 是瞬时并发，持续 > 0 才是池太小。
   */
  const pooled = renderPrometheus(baseInput({
    pools: [{ app: "trend", max: 10, total: 4, idle: 3, waiting: 0 }],
  }));
  check("有池时输出族声明", pooled.includes("# TYPE modu_pg_pool_connections gauge"));
  check(
    "一个应用四个 state 全部输出（含 idle=0 也要在）",
    pooled.includes('modu_pg_pool_connections{app="trend",state="total"} 4') &&
      pooled.includes('modu_pg_pool_connections{app="trend",state="idle"} 3') &&
      pooled.includes('modu_pg_pool_connections{app="trend",state="waiting"} 0') &&
      pooled.includes('modu_pg_pool_connections{app="trend",state="max"} 10'),
  );

  const idlePool = renderPrometheus(baseInput({ pools: [{ app: "shop", max: 10, total: 0, idle: 0, waiting: 0 }] }));
  check("全 0 的池仍然输出（0 是真实数值，不是缺数据）", idlePool.includes('modu_pg_pool_connections{app="shop",state="total"} 0'));

  const noPool = renderPrometheus(baseInput({ pools: [] }));
  check("PGlite 模式（pools 为空）→ 整族省略", !noPool.includes("modu_pg_pool_connections"));

  const twoPools = renderPrometheus(baseInput({
    pools: [
      { app: "zeta", max: 10, total: 1, idle: 1, waiting: 0 },
      { app: "alpha", max: 10, total: 2, idle: 0, waiting: 5 },
    ],
  }));
  const poolLines = samplesOf(twoPools).filter((line) => line.startsWith("modu_pg_pool_connections"));
  check("多应用按 app 名稳定排序（不随登记顺序抖动）", poolLines[0]?.includes('app="alpha"') === true && poolLines.at(-1)?.includes('app="zeta"') === true, poolLines.slice(0, 2));
  check("waiting 保留数值（5 不是 1）", twoPools.includes('modu_pg_pool_connections{app="alpha",state="waiting"} 5'));
}

// ---------------------------------------------------------------- 起本机 serve（临时项目 + 随机端口）

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-observability-"));
const projectDir = path.join(tmp, "proj");
const systemDataDir = path.join(projectDir, ".modu", ".data", "system");
mkdirSync(systemDataDir, { recursive: true });

writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "obs-proj", title: "可观测测试" }));
writeFileSync(path.join(projectDir, ".modu", "models.json"), "[]");
// 一个最小命令：只为了造出真实审计行（无集成调用、零出网）
writeFileSync(
  path.join(projectDir, ".modu", "commands.json"),
  JSON.stringify([{ id: "obs.ping", permission: "obs.ping", idempotentBy: ["k"], slots: {}, persist: [] }]),
);
for (const name of ["integrations.json", "rules.json", "machines.json", "schedules.json"]) {
  writeFileSync(path.join(projectDir, ".modu", name), "[]");
}
// 本地 mock 数据源：/metrics 的 datasource 族有真 label 可断言（不探测远端，零外网）
writeFileSync(path.join(projectDir, ".modu", "datasources.json"), JSON.stringify([{ id: "obs-local", kind: "mock" }]));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/**
 * 灌 5100 条审计：为了**真实**验证「导出封顶 5000 行」。
 *
 * 直接调命令 5100 次会慢到不可接受；这里用临时项目自己的骨架库做夹具批量插入
 * （只写测试用临时目录，不触碰任何真实库）。插入后关库，serve 再以同一 dataDir 打开。
 */
async function seedAuditRows() {
  const { CommandService } = await import(path.join(root, "modu-server", "src", "logicService.ts"));
  const service = await CommandService.create({ projectDir, dataDir: systemDataDir });
  /*
   * 夹具补齐 `delivery_status` 列：这列由 OutboxWorker 自己补（`prepare()`），
   * 而 worker 只在首次 tick / 配了消费者时才跑——新库启动的头几十秒里 /health 的
   * outbox 会因缺列降级成 null（这是刻意允许的降级，不是本门禁要测的东西）。
   * 这里先补上，让 /metrics 的 outbox 族有一条**确定的非 null** 路径可断言。
   */
  await service.store.db.query("alter table modu_outbox add column if not exists delivery_status text");
  const at = new Date().toISOString();
  const CHUNK = 250;
  for (let base = 0; base < 5100; base += CHUNK) {
    const placeholders = [];
    const params = [];
    for (let index = 0; index < CHUNK; index += 1) {
      const serial = base + index;
      const offset = index * 6;
      placeholders.push(`($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4},$${offset + 5},$${offset + 6})`);
      params.push(`seed-${serial}`, `seed-${serial}`, "seed.bulk", at, "ok", "seeder");
    }
    await service.store.db.query(
      `insert into modu_audit_log (id, run_id, command, at, status, actor) values ${placeholders.join(",")} on conflict (id) do nothing`,
      params,
    );
  }
  await service.close();
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let child;
const logs = [];

async function request(pathname, init) {
  const response = await fetch(`${base}${pathname}`, { signal: AbortSignal.timeout(15_000), ...init });
  const text = await response.text();
  return { status: response.status, body: text, headers: response.headers };
}

async function waitReady() {
  // 冷启动预算与 verify-server 同口径：PGlite 单个 create 实测可达 30s，一个应用要建两个
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return await response.json();
    } catch {
      /* 尚未就绪 */
    }
    if (logs.join("").includes("启动失败")) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`serve 启动超时：\n${logs.join("").slice(-2000)}`);
}

try {
  console.log("准备临时库（灌 5100 条审计用于截断断言）");
  await seedAuditRows();

  child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_PROJECT_DIR: projectDir,
      VITE_PORT_SERVER: String(port),
      MODU_AUTH_DISABLED: "1",
      MODU_LOG_LEVEL: "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));

  await waitReady();

  // 先造三条真实命令审计（含外部可控的 actor：逗号/引号、公式前缀）
  const SECRET_TOKEN = "Bearer TOP-SECRET-OBSERVABILITY-VALUE";
  async function ping(actor, trace, key) {
    const headers = { "content-type": "application/json", "x-modu-actor": actor, authorization: SECRET_TOKEN };
    if (trace) headers["x-modu-trace"] = trace;
    // k 取不同值：idempotentBy=["k"]，同键第二次会被执行器按「重放」短路，审计语义就不是 ok
    return request("/api/cmd/obs.ping", { method: "POST", headers, body: JSON.stringify({ input: { k: key } }) });
  }
  const pingOk = await ping("=1+1", "obs-trace-formula", "k1");
  check("造审计行：命令执行成功（obs.ping → 200）", pingOk.status === 200, pingOk.body.slice(0, 200));
  await ping('evil,actor"quote', null, "k2");
  await ping("plain-actor", "obs-trace-plain", "k3");
  // 一条未命中路由 + 一条带 query 的审计查询：验证 /metrics 的 route label 不落实际 URL
  await request("/no-such-route-xyz?token=hidden-query-value", { headers: { authorization: SECRET_TOKEN } });
  await request(`/api/datasources/health?refresh=1`, { headers: { authorization: SECRET_TOKEN } });

  // ---------------------------------------------------------------- M. /metrics
  console.log("M. /metrics（Prometheus text exposition v0.0.4）");
  const metrics = await request("/metrics", { headers: { authorization: SECRET_TOKEN } });
  const metricsText = metrics.body;
  check("/metrics → 200", metrics.status === 200, metrics.status);
  check(
    "/metrics content-type 声明 v0.0.4（采集端按版本解析）",
    String(metrics.headers.get("content-type") ?? "").includes("text/plain; version=0.0.4"),
    metrics.headers.get("content-type"),
  );
  check(
    "/metrics 含全部指标族",
    FAMILIES.every((name) => metricsText.includes(`# TYPE ${name} `)),
    FAMILIES.filter((name) => !metricsText.includes(`# TYPE ${name} `)),
  );
  const metricSamples = samplesOf(metricsText);
  check(
    "/metrics 每个数据行可解析（name{labels} number）",
    metricSamples.length > 0 && metricSamples.every((line) => SAMPLE_LINE.test(line)),
    metricSamples.filter((line) => !SAMPLE_LINE.test(line)).slice(0, 2),
  );
  check("/metrics 无 NaN/Infinity", !/NaN|Infinity/.test(metricsText));
  check("/metrics 的 up/uptime 是真实运行态", metricsText.includes("modu_up 1") && /^modu_uptime_seconds \d+(\.\d+)?$/m.test(metricsText));
  check(
    "route label 用模板路径（POST /api/cmd/:command），不是实际 URL",
    metricsText.includes('route="POST /api/cmd/:command"') && !metricsText.includes("route=\"POST /api/cmd/obs.ping\""),
    metricSamples.filter((line) => line.includes("modu_requests_total")).slice(0, 4),
  );
  check(
    "未命中路由统一记 unmatched（调用方无法制造新 label）",
    metricsText.includes('route="GET unmatched"') && !metricsText.includes("no-such-route-xyz"),
    metricSamples.filter((line) => line.includes("unmatched")),
  );
  check(
    "datasource 族带 id + 健康态（探测后 ok）",
    metricsText.includes('modu_datasource_health{ds="obs-local",status="ok"} 1'),
    metricSamples.filter((line) => line.startsWith("modu_datasource_health")),
  );
  const leakPatterns = ["TOP-SECRET-OBSERVABILITY-VALUE", "authorization", "Bearer", "http://", "https://", ".modu/", "/Users/", "hidden-query-value"];
  check(
    "/metrics 不泄露凭据/query 值/上游 URL/绝对路径",
    leakPatterns.every((pattern) => !metricsText.includes(pattern)),
    leakPatterns.filter((pattern) => metricsText.includes(pattern)),
  );
  check("/metrics 的 outbox 族来自真实库（0/0/0，不省略）", metricsText.includes('modu_outbox_events{state="pending"} 0') && !metricsText.includes("NaN"));
  check(
    "无积压 → 最早待投递年龄整条省略（不输出 0 冒充「刚好没堵」）",
    !metricsText.includes("modu_outbox_oldest_pending_age_seconds"),
    metricSamples.filter((line) => line.startsWith("modu_outbox")),
  );

  // ---------------------------------------------------------------- A. 审计导出 jsonl
  console.log("A. /api/logic/audit/export（jsonl）");
  const ndjsonType = "application/x-ndjson";
  const empty = await request("/api/logic/audit/export?format=jsonl&actor=__nobody__");
  check("空结果导出 → 200（不是 500）", empty.status === 200, empty.status);
  check("空结果 jsonl → 空体（没有半行 JSON）", empty.body.trim() === "", empty.body.slice(0, 80));
  check("空结果导出行数头为 0", empty.headers.get("x-modu-export-rows") === "0", empty.headers.get("x-modu-export-rows"));

  const byTrace = await request("/api/logic/audit/export?format=jsonl&traceId=obs-trace-formula");
  check("jsonl 按 traceId 过滤 → 命中 1 条", byTrace.status === 200 && byTrace.body.trim().split("\n").length === 1, byTrace.body.slice(0, 300));
  check("jsonl content-type 是 ndjson", String(byTrace.headers.get("content-type") ?? "").includes(ndjsonType), byTrace.headers.get("content-type"));
  check(
    "jsonl 下载头（attachment + 文件名 .jsonl）",
    /attachment; filename="modu-audit-[\w-]+\.jsonl"/.test(String(byTrace.headers.get("content-disposition") ?? "")),
    byTrace.headers.get("content-disposition"),
  );
  let traceRow;
  try {
    traceRow = JSON.parse(byTrace.body.trim());
  } catch {
    traceRow = null;
  }
  check("jsonl 每行是合法 JSON", Boolean(traceRow), byTrace.body.slice(0, 200));
  const EXPORT_FIELDS = ["runId", "traceId", "command", "actor", "source", "status", "at", "durationMs", "error"];
  check(
    "jsonl 字段齐全（runId/traceId/command/actor/source/status/at/durationMs/error）",
    traceRow !== null && EXPORT_FIELDS.every((field) => field in traceRow),
    traceRow === null ? null : Object.keys(traceRow),
  );
  check(
    "jsonl 内容与筛选一致（traceId/actor/command/status）",
    traceRow?.traceId === "obs-trace-formula" && traceRow?.actor === "=1+1" && traceRow?.command === "obs.ping" && traceRow?.status === "ok",
    traceRow,
  );
  check("jsonl 不导出 inputSummary/calls（防止入口径泄漏凭据/大字段）", !byTrace.body.includes("inputSummary") && !byTrace.body.includes("calls"));

  const byActor = await request(`/api/logic/audit/export?format=jsonl&actor=${encodeURIComponent('evil,actor"quote')}`);
  check("jsonl 按 actor 过滤（含逗号/引号的 actor 也能精确命中）", byActor.status === 200 && byActor.body.trim().split("\n").length === 1 && byActor.body.includes('evil,actor\\"quote'), byActor.body.slice(0, 240));

  const defaultFormat = await request("/api/logic/audit/export?command=obs.ping");
  check("format 缺省 = jsonl", String(defaultFormat.headers.get("content-type") ?? "").includes(ndjsonType), defaultFormat.headers.get("content-type"));
  const blankFormat = await request("/api/logic/audit/export?format=&command=obs.ping");
  check("format= 空串也按缺省 jsonl（手写命令的空参数不 400）", blankFormat.status === 200 && String(blankFormat.headers.get("content-type") ?? "").includes(ndjsonType), blankFormat.status);
  const pingLines = defaultFormat.body.trim().split("\n").filter(Boolean);
  check("jsonl 按 command 过滤 → 3 条真实审计", pingLines.length === 3, pingLines.length);
  check("jsonl 每条都各自合法 JSON", pingLines.every((line) => { try { JSON.parse(line); return true; } catch { return false; } }));

  // ---------------------------------------------------------------- C. 审计导出 csv
  console.log("C. /api/logic/audit/export（csv：RFC4180 + 防公式注入）");
  const csv = await request("/api/logic/audit/export?format=csv&command=obs.ping");
  const csvText = csv.body;
  const csvLines = csvText.split("\r\n").filter((line) => line !== "");
  check("csv → 200 且 content-type 是 text/csv", csv.status === 200 && String(csv.headers.get("content-type") ?? "").includes("text/csv"), csv.headers.get("content-type"));
  check("csv 下载头（attachment + 文件名 .csv）", /attachment; filename="modu-audit-[\w-]+\.csv"/.test(String(csv.headers.get("content-disposition") ?? "")), csv.headers.get("content-disposition"));
  check("csv 表头固定（runId,traceId,command,actor,source,status,at,durationMs,error）", csvLines[0] === "runId,traceId,command,actor,source,status,at,durationMs,error", csvLines[0]);
  check("csv 行数 = 表头 + 3 条审计（CRLF 行结束）", csvLines.length === 4 && csvText.includes("\r\n"), csvLines.length);
  check("公式注入防护：=1+1 被前置 '（Excel 不会执行）", csvText.includes("'=1+1"), csvLines);
  check(
    "RFC4180 转义：含逗号的 actor 整字段加引号、内部引号翻倍",
    csvText.includes('"evil,actor""quote"'),
    csvLines.filter((line) => line.includes("evil")),
  );

  const csvEmpty = await request("/api/logic/audit/export?format=csv&actor=__nobody__");
  check("csv 空结果 → 仅表头（不是 500、不是空体）", csvEmpty.status === 200 && csvEmpty.body.split("\r\n").filter(Boolean).length === 1 && csvEmpty.body.startsWith("runId,"), csvEmpty.body.slice(0, 120));

  const badFormat = await request("/api/logic/audit/export?format=xml");
  let badBody = null;
  try {
    badBody = JSON.parse(badFormat.body);
  } catch {
    badBody = null;
  }
  check("未知 format → 400（结构化错误）", badFormat.status === 400 && badBody?.error?.code === "EXPORT_FORMAT_UNSUPPORTED", { status: badFormat.status, body: badFormat.body.slice(0, 200) });

  // ---------------------------------------------------------------- 封顶 / truncated
  console.log("T. 导出封顶 5000 行 + truncated 语义");
  const capped = await request("/api/logic/audit/export?format=jsonl");
  const cappedLines = capped.body.trim().split("\n").filter(Boolean);
  check("默认导出在命中超 5000 时截断到 5000 行", capped.status === 200 && cappedLines.length === 5000, cappedLines.length);
  check("truncated 头上报 x-modu-truncated: 1", capped.headers.get("x-modu-truncated") === "1", capped.headers.get("x-modu-truncated"));
  check("x-modu-export-rows = 5000（本次导出行数）", capped.headers.get("x-modu-export-rows") === "5000", capped.headers.get("x-modu-export-rows"));
  check("x-modu-total ≥ 5100（真实命中数，用于判断漏了多少）", Number(capped.headers.get("x-modu-total") ?? 0) >= 5100, capped.headers.get("x-modu-total"));
  check("截断行的首尾都是合法 JSON（不是截断半个对象）", (() => { try { JSON.parse(cappedLines[0]); JSON.parse(cappedLines[cappedLines.length - 1]); return true; } catch { return false; } })(), cappedLines[0]?.slice(0, 120));
  const notTruncated = await request("/api/logic/audit/export?format=jsonl&command=obs.ping");
  check("未超限导出 → x-modu-truncated: 0（不误报截断）", notTruncated.headers.get("x-modu-truncated") === "0", notTruncated.headers.get("x-modu-truncated"));
} catch (error) {
  check(`未捕获异常：${error instanceof Error ? error.message : String(error)}`, false, String(error?.stack ?? "").slice(0, 500));
} finally {
  if (child) {
    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", resolve);
    });
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  }
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n可观测增强门禁：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
