#!/usr/bin/env node
/**
 * 结构化日志契约（O.logs，P1）：`node scripts/verify-logs.mjs`
 *
 * 为什么必须门禁：日志的失败模式全是**静默**的——
 *   ① 记了 body/authorization → 凭据进日志（没人会发现，直到日志被拖走）；
 *   ② 没有 requestId → 一次请求四行日志串不起来（排障时才知道）；
 *   ③ 换了格式就不是同一个字段名 → 「本地看文本、线上看 json」两套心智，join 不了；
 *   ④ json 里混进不可序列化的值 → 一行坏日志把整个采集管道打断。
 * 这四条都不能靠 review 守，必须断言。
 *
 * 断言：
 *   L1 json 形态：每行一个合法 JSON，字段齐全（ts/level/msg/requestId/traceId）
 *   L2 text 形态：**字段与 json 完全相同**，只是排版不同
 *   L3 脱敏：authorization / password / token / cookie 等一律 `[redacted]`，值不出现
 *   L4 路径脱敏：`?token=xxx` 只记 key，不记值
 *   L5 级别过滤：MODU_LOG_LEVEL=warn 时 info 不输出
 *   L6 child logger 绑定字段生效（appId 等）
 *   L7 软轮转：超过 MODU_LOG_MAX_BYTES 后改名成 `.1`，不静默丢历史
 *   端到端：
 *   L8 真服务：响应头有 x-request-id；沿用调用方给的 x-request-id
 *   L9 真服务：/health.observability.metrics 有 uptime/requests/errors/commands/routes
 *   L10 真服务：请求日志里 requestId 与响应头一致；且**日志里不含 authorization 值**
 *   L11 外部 sink（`MODU_LOG_SINK`）：http 推送整行 JSON / file 追加不覆盖 / 端点 500 或挂死
 *       不抛错不崩 / 有界队列满丢最旧并计数 / 非法配置当未配置 / 脱敏纪律不变
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(tmpdir(), "modu-logs-"));
const PORT = 36900 + (process.pid % 200) + 100;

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probeFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

async function request(url, init) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(6000), ...init });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body, headers: response.headers };
  } catch (error) {
    return { status: 0, body: String(error), headers: new Headers() };
  }
}

const logger = await import(path.join(root, "modu-server", "src", "logger.ts"));

// ---------------------------------------------------------------- L1 json 形态
console.log("=== L1 json 形态：每行合法 JSON，字段齐全 ===");
{
  const file = path.join(sandbox, "json.log");
  process.env.MODU_LOG_FORMAT = "json";
  process.env.MODU_LOG_LEVEL = "debug";
  process.env.MODU_LOG_FILE = file;
  const log = logger.createLogger({ bindings: { app: "modu-server" }, now: () => 1_700_000_000_000 });
  log.info("hello", { requestId: "req-1", traceId: "trace-1", method: "GET", status: 200 });
  const lines = readFileSync(file, "utf8").trim().split("\n");
  check("恰好一行", lines.length === 1, lines);
  let parsed;
  try {
    parsed = JSON.parse(lines[0]);
  } catch (error) {
    check("是合法 JSON", false, String(error));
  }
  check("是合法 JSON", Boolean(parsed), lines[0]);
  check(
    "字段齐全（ts/level/msg + bindings + fields）",
    parsed?.ts === new Date(1_700_000_000_000).toISOString() &&
      parsed?.level === "info" &&
      parsed?.msg === "hello" &&
      parsed?.app === "modu-server" &&
      parsed?.requestId === "req-1" &&
      parsed?.traceId === "trace-1",
    parsed,
  );
}

// ---------------------------------------------------------------- L2 text 形态字段等价
console.log("=== L2 text 形态：字段与 json 相同 ===");
{
  const jsonFile = path.join(sandbox, "eq-json.log");
  const textFile = path.join(sandbox, "eq-text.log");
  const fields = { requestId: "req-2", traceId: "trace-2", method: "POST", status: 422, durationMs: 17 };

  process.env.MODU_LOG_FORMAT = "json";
  process.env.MODU_LOG_FILE = jsonFile;
  logger.createLogger({ bindings: { app: "x" }, now: () => 1_700_000_000_000 }).info("same", fields);

  process.env.MODU_LOG_FORMAT = "text";
  process.env.MODU_LOG_FILE = textFile;
  logger.createLogger({ bindings: { app: "x" }, now: () => 1_700_000_000_000 }).info("same", fields);

  const fromJson = JSON.parse(readFileSync(jsonFile, "utf8").trim());
  const textLine = readFileSync(textFile, "utf8").trim();
  // text 形态的每个 value 都应能在 json 记录里找到同名字段同值
  const missing = Object.entries(fields).filter(([key, value]) => fromJson[key] !== value);
  check("json 记录含全部字段", missing.length === 0, missing);
  const textHasAll = Object.entries(fields).every(([key, value]) => textLine.includes(`${key}=${value}`));
  check("text 行含全部同名字段同值", textHasAll, textLine);
  check("text 不是 JSON（确实是文本排版）", !textLine.startsWith("{"), textLine.slice(0, 80));
}

// ---------------------------------------------------------------- L3 脱敏
console.log("=== L3 脱敏：敏感字段值绝不出现 ===");
{
  const file = path.join(sandbox, "redact.log");
  process.env.MODU_LOG_FORMAT = "json";
  process.env.MODU_LOG_FILE = file;
  const log = logger.createLogger({ now: () => 1_700_000_000_000 });
  log.info("login", {
    authorization: "Bearer super-secret-token",
    password: "p@ssw0rd",
    nested: { token: "abc123", deep: { apiKey: "key-xyz" } },
    cookie: "session=zzz",
    safe: "keep-me",
  });
  const raw = readFileSync(file, "utf8");
  for (const secret of ["super-secret-token", "p@ssw0rd", "abc123", "key-xyz", "session=zzz"]) {
    check(`敏感值不出现在日志里（${secret.slice(0, 8)}…）`, !raw.includes(secret), raw.slice(0, 300));
  }
  const parsed = JSON.parse(raw.trim());
  check("敏感字段替换为 [redacted]", parsed.authorization === "[redacted]" && parsed.password === "[redacted]", parsed);
  check("嵌套对象也被脱敏", parsed.nested?.token === "[redacted]" && parsed.nested?.deep?.apiKey === "[redacted]", parsed.nested);
  check("非敏感字段原样保留", parsed.safe === "keep-me", parsed.safe);
}

// ---------------------------------------------------------------- L4 路径脱敏
console.log("=== L4 路径脱敏：query 只记 key ===");
{
  const { safePath } = logger;
  const result = safePath("/api/cmd/x?token=secret-in-query&app=trend&token=dup");
  check("pathname 保留", result.path === "/api/cmd/x", result);
  check("queryKeys 去重且排序", JSON.stringify(result.queryKeys) === JSON.stringify(["app", "token"]), result.queryKeys);
  check("query 的**值**不出现", !JSON.stringify(result).includes("secret-in-query"), result);
  const empty = safePath(undefined);
  check("无 url 时不抛错", empty.path === "" && empty.queryKeys.length === 0, empty);
}

// ---------------------------------------------------------------- L5 级别过滤
console.log("=== L5 级别过滤 ===");
{
  const file = path.join(sandbox, "level.log");
  process.env.MODU_LOG_FORMAT = "json";
  process.env.MODU_LOG_FILE = file;
  process.env.MODU_LOG_LEVEL = "warn";
  const log = logger.createLogger({ now: () => 1_700_000_000_000 });
  log.debug("should-not-appear");
  log.info("should-not-appear");
  log.warn("appears-warn");
  log.error("appears-error");
  const lines = readFileSync(file, "utf8").trim().split("\n");
  check("info/debug 被过滤（只剩 2 行）", lines.length === 2, lines);
  check("warn/error 保留", lines[0].includes("appears-warn") && lines[1].includes("appears-error"), lines);
  process.env.MODU_LOG_LEVEL = "info";
}

// ---------------------------------------------------------------- L6 child logger
console.log("=== L6 child logger 绑定字段 ===");
{
  const file = path.join(sandbox, "child.log");
  process.env.MODU_LOG_FILE = file;
  const child = logger.createLogger({ bindings: { app: "modu-server" }, now: () => 1_700_000_000_000 }).child({ appId: "trend" });
  child.info("with-app", { requestId: "r" });
  const parsed = JSON.parse(readFileSync(file, "utf8").trim());
  check("parent 字段保留", parsed.app === "modu-server", parsed);
  check("child 字段生效", parsed.appId === "trend", parsed);
}

// ---------------------------------------------------------------- L7 软轮转
console.log("=== L7 软轮转：超上限改名为 .1 ===");
{
  const file = path.join(sandbox, "rotate.log");
  process.env.MODU_LOG_FILE = file;
  process.env.MODU_LOG_MAX_BYTES = "200";
  writeFileSync(file, "x".repeat(300));
  const log = logger.createLogger({ now: () => 1_700_000_000_000 });
  log.info("after-rotate");
  check("旧内容被轮转到 .1（历史没被静默丢掉）", existsSync(`${file}.1`) && statSync(`${file}.1`).size >= 300, `${file}.1`);
  check("新日志从新文件开始（只含新行）", !readFileSync(file, "utf8").includes("xxxx"), readFileSync(file, "utf8").slice(0, 100));
  delete process.env.MODU_LOG_MAX_BYTES;
}

// ---------------------------------------------------------------- L11 外部 sink
console.log("=== L11 外部 sink：http/file 推送 + 有界队列 + 降级 ===");
{
  const received = [];
  let slowRequests = 0;
  // 假采集器：/ok → 200；/fail → 500；/slow → 不响应（验超时降级）。只绑 127.0.0.1。
  const collector = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.url.startsWith("/slow")) {
        slowRequests += 1;
        return; // 故意不回包
      }
      received.push({ path: request.url, body });
      if (request.url.startsWith("/fail")) {
        response.statusCode = 500;
        response.end("boom");
        return;
      }
      response.statusCode = 200;
      response.end("{}");
    });
  });
  await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
  const collectorBase = `http://127.0.0.1:${collector.address().port}`;
  const sinkFile = path.join(sandbox, "sink.log");

  // 本地输出写文件（保持门禁输出干净）；清掉前几段留下的 env，避免互相污染
  process.env.MODU_LOG_FILE = path.join(sandbox, "sink-local.log");
  process.env.MODU_LOG_FORMAT = "json";
  process.env.MODU_LOG_LEVEL = "info";
  for (const key of ["MODU_LOG_SINK", "MODU_LOG_SINK_QUEUE", "MODU_LOG_SINK_FLUSH_MS", "MODU_LOG_SINK_HTTP_TIMEOUT_MS"]) {
    delete process.env[key];
  }
  logger.__resetLogSinkForTest();

  try {
    // (a) http sink 收到整行 JSON + 脱敏不变
    process.env.MODU_LOG_SINK = `http:${collectorBase}/ok`;
    process.env.MODU_LOG_SINK_QUEUE = "100";
    logger.__resetLogSinkForTest();
    const log = logger.createLogger({ now: () => 1_700_000_000_000 });
    log.info("sink-info-1", { requestId: "r-sink-1", authorization: "Bearer sink-secret-value" });
    log.warn("sink-warn-1");
    await logger.flushLogSink(3000);
    const okRecords = received.filter((item) => item.path === "/ok").map((item) => JSON.parse(item.body));
    check("http sink 收到 2 条日志", okRecords.length === 2, received.map((item) => item.path));
    check("sink 收到的是整行 JSON（ts/level/msg 齐全）", okRecords.every((record) => typeof record.ts === "string" && record.level && record.msg), okRecords);
    check(
      "sink 的脱敏纪律不变（authorization 原值不出现、字段为 [redacted]）",
      !received.some((item) => item.body.includes("sink-secret-value")) && okRecords[0]?.authorization === "[redacted]",
      okRecords[0],
    );
    const statsOk = logger.logSinkStats();
    check("sink 计数 sent 正确（2 条）", statsOk?.sent === 2 && statsOk?.kind === "http", statsOk);

    // (b) 端点 500：不抛错、不阻塞、failed 可查
    received.length = 0;
    process.env.MODU_LOG_SINK = `http:${collectorBase}/fail`;
    logger.__resetLogSinkForTest();
    const log500 = logger.createLogger();
    let threw = false;
    try {
      for (let i = 0; i < 3; i += 1) log500.info(`sink-500-${i}`);
    } catch {
      threw = true;
    }
    await logger.flushLogSink(3000);
    const stats500 = logger.logSinkStats();
    check("端点 500 时日志调用不抛错（业务不受影响）", !threw);
    check("端点 500 计入 failed 且 lastError 可查", stats500?.failed === 3 && stats500?.lastError === "HTTP 500", stats500);

    // (c) 端点挂死（不回包）→ 超时降级，不抛错
    process.env.MODU_LOG_SINK = `http:${collectorBase}/slow`;
    delete process.env.MODU_LOG_SINK_QUEUE;
    process.env.MODU_LOG_SINK_HTTP_TIMEOUT_MS = "150";
    logger.__resetLogSinkForTest();
    const logSlow = logger.createLogger();
    let slowThrew = false;
    try {
      logSlow.info("sink-slow-1");
      logSlow.info("sink-slow-2");
    } catch {
      slowThrew = true;
    }
    await logger.flushLogSink(3000);
    const statsSlow = logger.logSinkStats();
    check("端点挂死不抛错、进程不崩", !slowThrew && slowRequests >= 1, { slowThrew, slowRequests });
    check("超时计入 failed（lastError=timeout）", statsSlow?.failed === 2 && statsSlow?.lastError === "timeout", statsSlow);

    // (d) 有界队列：满时丢最旧并计数
    process.env.MODU_LOG_SINK = `http:${collectorBase}/fail`;
    process.env.MODU_LOG_SINK_QUEUE = "3";
    delete process.env.MODU_LOG_SINK_HTTP_TIMEOUT_MS;
    logger.__resetLogSinkForTest();
    received.length = 0;
    const logQueue = logger.createLogger();
    // 同步连打 10 条：第 1 条被 pump 立刻取走（在飞），队列上限 3 → 第 2..7 条（6 条）被丢最旧
    for (let i = 1; i <= 10; i += 1) logQueue.info(`queue-${i}`);
    const statsQueue = logger.logSinkStats();
    check("队列被钳制在配置上限内（queued ≤ 3）", typeof statsQueue?.queued === "number" && statsQueue.queued <= 3, statsQueue);
    check("队列满丢最旧并计数（dropped = 6）", statsQueue?.dropped === 6, statsQueue);
    await logger.flushLogSink(3000);
    const sentMessages = received.map((item) => JSON.parse(item.body).msg);
    check(
      "被丢的是最旧那批（保留 queue-8/9/10，queue-5 不在；在飞的 queue-1 不丢）",
      ["queue-8", "queue-9", "queue-10"].every((msg) => sentMessages.includes(msg)) && !sentMessages.includes("queue-5") && sentMessages.includes("queue-1"),
      sentMessages,
    );

    // (e) file sink：追加写不覆盖
    writeFileSync(sinkFile, "PRE-EXISTING-LINE\n");
    delete process.env.MODU_LOG_SINK_QUEUE;
    process.env.MODU_LOG_SINK = `file:${sinkFile}`;
    logger.__resetLogSinkForTest();
    const logFile = logger.createLogger();
    logFile.info("file-sink-1");
    logFile.info("file-sink-2");
    await logger.flushLogSink(500);
    const sinkLines = readFileSync(sinkFile, "utf8").split("\n").filter(Boolean);
    check("file sink 追加写（既有内容保留、不被覆盖）", sinkLines[0] === "PRE-EXISTING-LINE", sinkLines);
    check(
      "file sink 写入 2 条合法 JSON 行",
      sinkLines.length === 3 && sinkLines.slice(1).every((line) => JSON.parse(line).msg.startsWith("file-sink")),
      sinkLines,
    );

    // (f) 非法配置：当没配，不崩
    process.env.MODU_LOG_SINK = "ftp://not-a-sink";
    logger.__resetLogSinkForTest();
    check("非法 MODU_LOG_SINK 当作未配置（配置坏不打挂进程）", logger.parseLogSinkConfig() === null);
    let invalidThrew = false;
    try {
      logger.createLogger().info("after-invalid-sink");
    } catch {
      invalidThrew = true;
    }
    check("非法 sink 配置下日志调用仍正常（无 sink 计数）", !invalidThrew && logger.logSinkStats() === null);
  } finally {
    collector.closeAllConnections?.();
    await new Promise((resolve) => collector.close(resolve));
    for (const key of ["MODU_LOG_SINK", "MODU_LOG_SINK_QUEUE", "MODU_LOG_SINK_FLUSH_MS", "MODU_LOG_SINK_HTTP_TIMEOUT_MS", "MODU_LOG_FILE"]) {
      delete process.env[key];
    }
    logger.__resetLogSinkForTest();
  }
}

// ---------------------------------------------------------------- 端到端
let child;
try {
  console.log("=== L8/L9/L10 真服务：requestId 贯穿 + metrics + 日志无凭据 ===");
  check(`端口 ${PORT} 空闲`, await probeFree(PORT), PORT);
  const project = path.join(sandbox, "proj");
  mkdirSync(path.join(project, ".modu"), { recursive: true });
  writeFileSync(path.join(project, ".modu", "project.json"), JSON.stringify({ version: 1, id: "logdemo", title: "日志演示", defaultRoute: "/" }));
  writeFileSync(path.join(project, ".modu", "models.json"), "[]");
  writeFileSync(
    path.join(project, ".modu", "commands.json"),
    JSON.stringify([{ id: "logdemo.ping", permission: "logdemo.ping", idempotentBy: ["k"], slots: {}, persist: [] }]),
  );
  for (const name of ["integrations.json", "rules.json", "schedules.json", "menus.json"]) {
    writeFileSync(path.join(project, ".modu", name), "[]");
  }
  const serverLog = path.join(sandbox, "server.log");

  child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
    cwd: root,
    env: {
      ...process.env,
      MODU_PROJECT_DIR: project,
      VITE_PORT_SERVER: String(PORT),
      MODU_AUTH_DISABLED: "1",
      MODU_LOG_FORMAT: "json",
      MODU_LOG_LEVEL: "info",
      MODU_LOG_FILE: serverLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (out += String(chunk)));

  const deadline = Date.now() + 60_000;
  let healthy;
  while (Date.now() < deadline) {
    healthy = await request(`http://127.0.0.1:${PORT}/health`);
    if (healthy.status === 200) break;
    await sleep(400);
  }
  check("服务就绪", healthy?.status === 200, out.slice(-400));

  // 默认生成 requestId
  const first = await request(`http://127.0.0.1:${PORT}/health`);
  const generated = first.headers.get("x-request-id");
  check("响应头带 x-request-id（服务端生成）", typeof generated === "string" && generated.length > 10, generated);

  // 沿用调用方的 requestId
  const given = "caller-request-id-123";
  const second = await request(`http://127.0.0.1:${PORT}/health`, { headers: { "x-request-id": given } });
  check("沿用调用方 x-request-id", second.headers.get("x-request-id") === given, second.headers.get("x-request-id"));

  // 带 authorization 的请求：日志里不应出现其值
  const secretValue = "Bearer TOP-SECRET-VALUE-XYZ";
  await request(`http://127.0.0.1:${PORT}/api/logic/audit?token=query-secret-abc`, {
    headers: { authorization: secretValue, "x-request-id": "trace-test-1" },
  });
  await request(`http://127.0.0.1:${PORT}/api/cmd/logdemo.ping`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: secretValue },
    body: JSON.stringify({ input: { k: "x" } }),
  });
  await sleep(600);

  const logText = existsSync(serverLog) ? readFileSync(serverLog, "utf8") : "";
  const logLines = logText.trim().split("\n").filter(Boolean);
  check("服务日志写到了 MODU_LOG_FILE（不是 stdout）", logLines.length > 0, { fileLines: logLines.length, stdout: out.slice(0, 200) });

  const requestLines = logLines.filter((line) => {
    try {
      return JSON.parse(line).msg === "request";
    } catch {
      return false;
    }
  });
  check("有请求日志行", requestLines.length >= 3, requestLines.length);

  const allParsed = requestLines.map((line) => JSON.parse(line));
  check("每行都有 requestId", allParsed.every((entry) => typeof entry.requestId === "string" && entry.requestId !== ""), allParsed.map((entry) => entry.requestId));
  check("每行都有 traceId（与审计同源）", allParsed.every((entry) => typeof entry.traceId === "string" && entry.traceId !== ""), allParsed.map((entry) => entry.traceId));
  check(
    "调用方给的 requestId 出现在日志里",
    allParsed.some((entry) => entry.requestId === "trace-test-1"),
    allParsed.map((entry) => entry.requestId),
  );
  check("日志含 method/path/status/durationMs", allParsed.every((entry) => entry.method && entry.path && typeof entry.status === "number" && typeof entry.durationMs === "number"), allParsed[0]);

  // L10 凭据不外泄
  check("authorization 的值不出现在日志里", !logText.includes("TOP-SECRET-VALUE-XYZ"), "泄漏！");
  check("query 的 token 值不出现在日志里", !logText.includes("query-secret-abc"), "泄漏！");
  check("日志里没有 body 内容（命令入参不外泄）", !logText.includes('"k":"x"'), "泄漏！");

  // L9 metrics
  const withMetrics = await request(`http://127.0.0.1:${PORT}/health`);
  const metrics = withMetrics.body?.observability?.metrics;
  check("/health 有 observability.metrics", Boolean(metrics), withMetrics.body?.observability);
  check("metrics.uptimeSeconds 是数字", typeof metrics?.uptimeSeconds === "number", metrics?.uptimeSeconds);
  check("metrics.requests 已计数", typeof metrics?.requests === "number" && metrics.requests > 0, metrics?.requests);
  check("metrics.errors 分 4xx/5xx", typeof metrics?.errors?.["4xx"] === "number" && typeof metrics?.errors?.["5xx"] === "number", metrics?.errors);
  check("metrics.commands 有 total/failed", typeof metrics?.commands?.total === "number" && typeof metrics?.commands?.failed === "number", metrics?.commands);
  check("metrics.routes 列出了路由（含状态码分布）", Array.isArray(metrics?.routes) && metrics.routes.length > 0 && typeof metrics.routes[0].route === "string", metrics?.routes?.slice(0, 2));
  check(
    "metrics.lastErrorAt 为 null 或 ISO（无 5xx 时为 null）",
    metrics?.lastErrorAt === null || /^\d{4}-\d{2}-\d{2}T/.test(String(metrics?.lastErrorAt)),
    metrics?.lastErrorAt,
  );
} catch (error) {
  check(`未捕获异常：${error instanceof Error ? error.message : String(error)}`, false, String(error?.stack ?? "").slice(0, 400));
} finally {
  if (child && !child.killed) child.kill("SIGKILL");
  delete process.env.MODU_LOG_FILE;
  delete process.env.MODU_LOG_FORMAT;
  delete process.env.MODU_LOG_LEVEL;
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n结构化日志契约：${passed} 项通过、${failed} 项失败`);
if (failed > 0) {
  console.log(failures.map((name) => `  - ${name}`).join("\n"));
  process.exitCode = 1;
}
