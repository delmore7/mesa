/**
 * 结构化日志（O.logs，P1）：每行一个 JSON，带 requestId/traceId 关联字段。
 *
 * 为什么不是「console.log 加个字段就行」：文本日志的问题不是格式丑，而是**串不起来**。
 * 一次请求经过 HTTP → 命令管道 → 集成调用 → outbox，四个地方各打一行，
 * 排障时只能靠时间戳猜；机器读更是不可能。这里做三件事：
 *
 *   ① **requestId 贯穿请求**：`onRequest` 生成（或沿用调用方给的 `x-request-id`），
 *      写进响应头，并在该请求的所有日志里出现。
 *   ② **traceId 与命令管道对齐**：请求头 `x-modu-trace` 存在时沿用它，否则用 requestId。
 *      于是「HTTP 日志」与「审计表里的 traceId」是同一个值——这是能把两边 join 起来的前提。
 *   ③ **可切换形态**：`MODU_LOG_FORMAT=json|text`（缺省 json）。text 形态给本地开发用，
 *      **字段与 json 形态完全相同**，只是排版不同（避免「本地看文本、线上看 json」两套心智）。
 *
 * 不引入日志库：需要的东西（结构化、级别、脱敏、轮转边界）都很小，
 * 而多一个依赖就多一个「版本冲突 / 打包体积 / 许可证」的负担。
 *
 * 脱敏纪律（AGENTS.md §八）：只记方法/路径/状态码/耗时/请求 id，**绝不记** body、
 * 凭据、token、`authorization` 头。路径里的 query 也只记 key 数量，不记值
 * （`?token=...` 这类把凭据放 query 的写法必须不出现在日志里）。
 */

import { appendFileSync, renameSync, statSync } from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  /** 请求 id（一次 HTTP 请求一个；跨应用调用沿用调用方的 x-request-id） */
  requestId?: string;
  /** 跨系统串联 id（与审计表 modu_audit_log.trace_id 同源） */
  traceId?: string;
  /** 应用 id（多应用进程里必须能分辨是哪个应用） */
  appId?: string;
  [key: string]: unknown;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** 从环境读配置（每次读而不是模块加载时快照：门禁会改 env） */
function currentFormat(): "json" | "text" {
  return (process.env.MODU_LOG_FORMAT ?? "json") === "text" ? "text" : "json";
}
function currentLevel(): LogLevel {
  const raw = (process.env.MODU_LOG_LEVEL ?? "info").toLowerCase();
  return raw in LEVEL_ORDER ? (raw as LogLevel) : "info";
}

/** 敏感字段名：命中即整个值替换成 `[redacted]`（值本身绝不出现） */
const SENSITIVE_KEY = /^(authorization|password|passwd|secret|token|apikey|api_key|access_token|refresh_token|cookie|set-cookie|x-modu-token)$/i;

/** 递归脱敏（数组/嵌套对象都扫；深度上限防环） */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redact(inner, depth + 1);
    }
    return out;
  }
  return value;
}

/** 路径脱敏：只留 pathname + query 的 key 清单（值可能是凭据） */
export function safePath(url: string | undefined): { path: string; queryKeys: string[] } {
  if (!url) return { path: "", queryKeys: [] };
  try {
    const parsed = new URL(url, "http://localhost");
    return {
      path: parsed.pathname,
      queryKeys: [...new Set([...parsed.searchParams.keys()])].sort(),
    };
  } catch {
    return { path: String(url).split("?")[0] ?? "", queryKeys: [] };
  }
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** 派生子 logger（绑定 appId 等固定字段） */
  child(fields: LogFields): Logger;
}

/**
 * 行轮转的软上限（字节）。超过就换文件——不是为了省磁盘，是为了 `tail` 还能用。
 *
 * **每次读 env**（不在模块加载时快照）：门禁/测试会改这个值，
 * 快照会让「改了配置没生效」变成一个极难查的假象。
 */
function maxLogBytes(): number {
  const raw = Number(process.env.MODU_LOG_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 32 * 1024 * 1024;
}

/**
 * 建一个 logger。
 *
 * 输出目标：`MODU_LOG_FILE` 给出时写该文件（**append，不做跨进程锁**——
 * 多进程写同一文件会交错，这不是日志库能解决的问题，运维应让每个进程写自己的文件）；
 * 否则写 stdout（错误级别写 stderr，便于 `2>` 分流）。
 */
export function createLogger(options: { bindings?: LogFields; now?: () => number } = {}): Logger {
  const now = options.now ?? (() => Date.now());
  const bindings: LogFields = options.bindings ?? {};

  const emit = (level: LogLevel, message: string, fields: LogFields = {}): void => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[currentLevel()]) return;
    const merged = { ...bindings, ...fields };
    const record = {
      ts: new Date(now()).toISOString(),
      level,
      msg: message,
      ...(redact(merged) as Record<string, unknown>),
    };
    const line =
      currentFormat() === "text"
        ? `[${record.ts}] ${level.toUpperCase().padEnd(5)} ${message}` +
          Object.entries(merged)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => ` ${key}=${typeof value === "string" ? value : JSON.stringify(redact(value))}`)
            .join("")
        : JSON.stringify(record);

    // 外部 sink（可选，O.logs P2）：复制一份**已脱敏**的结构化记录给采集器。
    // 纪律：这是**附加**通道——本地 stdout/文件输出照旧；sink 挂掉不影响业务（见下方 pump）。
    pushToActiveSink(record);

    const file = process.env.MODU_LOG_FILE;
    if (file) {
      appendLine(file, `${line}\n`);
      return;
    }
    if (level === "error" || level === "warn") console.error(line);
    else console.log(line);
  };

  const logger: Logger = {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
    child: (fields) => createLogger({ bindings: { ...bindings, ...fields }, now }),
  };
  return logger;
}

/**
 * 写文件：同步 append。
 *
 * 为什么同步：日志被异步队列吞掉时，「进程崩了但最后一条日志没落盘」正是最需要它的时候。
 * 量是每请求一行级别，代价可接受。
 */
function appendLine(file: string, line: string): void {
  try {
    rotateIfNeeded(file);
    appendFileSync(file, line, "utf8");
  } catch {
    /* 日志写失败不能影响业务（磁盘满/无权限时应降级，而不是把服务打挂） */
  }
}

/**
 * 软轮转：超过 `MODU_LOG_MAX_BYTES` 就把当前文件改名成 `.1`（**保留一份**），再开新文件。
 *
 * 为什么是「保留一份」而不是按天/按大小滚 N 份：日志的完整归档是运维的事
 * （logrotate / 采集器），进程内只负责**别让单个文件无限长到 `tail` 都卡死**。
 * 轮转时改名而不是截断：截断会静默丢掉整个历史窗口，改名至少留下上一段。
 */
function rotateIfNeeded(file: string): void {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return; // 文件不存在 = 首次写
  }
  if (size <= maxLogBytes()) return;
  try {
    renameSync(file, `${file}.1`);
  } catch {
    // 改名失败（比如 .1 被占用）时退化为继续追加：宁可文件大，不能丢日志
  }
}

/** requestId 生成（优先沿用调用方的，便于跨应用/跨网关串联） */
export function requestIdOf(headers: Record<string, unknown>, fallback: () => string): string {
  const given = headers["x-request-id"];
  if (typeof given === "string" && given.trim() !== "") return given.trim();
  return fallback();
}

/** traceId：与命令审计同源（优先 x-modu-trace，否则用 requestId） */
export function traceIdOf(headers: Record<string, unknown>, requestId: string): string {
  const trace = headers["x-modu-trace"];
  return typeof trace === "string" && trace.trim() !== "" ? trace.trim() : requestId;
}

export function newId(): string {
  return globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// ---------------------------------------------------------------- 外部日志 sink（O.logs，P2 收口）

/**
 * 日志外部 sink：把结构化日志**再送一份**给采集器（Loki/ELK/自研收集端等）。
 *
 * 为什么需要：矩阵 §4 的 O.logs 边界原话是「集中采集/归档/检索是外部采集器的事」。
 * 但「是采集器的事」不等于「进程什么都不用做」：采集器得能拿到日志。没有 sink 时
 * 只能靠 stdout 重定向 + 文件采集（运维各自发明），本文件把**推送**这一半补上。
 *
 * 配置（`MODU_LOG_SINK`）：
 *   - `http:<url>`（或直接写 `http(s)://…`）：每条日志 `POST <url>`，body = **整行 JSON**
 *     （就是 stdout json 形态那条记录，不再包一层 `{line,ts}`——采集端少解一层）；
 *   - `file:<path>`：追加写（**不覆盖**，与 `MODU_LOG_FILE` 相同的追加语义）；
 *   - 两者都给时 **http 优先**（显式推送比落本机文件更接近「集中采集」）。
 *
 * 三条不可妥协的语义（都有门禁断言）：
 *   ① **绝不阻塞业务**：`push` 只做「入队 + 触发后台 pump」，不 await 网络；
 *   ② **绝不抛错到业务**：任何 sink 异常都在 pump 内部吞掉并计数，日志调用永远正常返回；
 *   ③ **有界队列**：`MODU_LOG_SINK_QUEUE`（缺省 1000）满时丢**最旧**并计数——
 *      丢最旧而不是丢最新：排障要看的是「现在在发生什么」，最新一条不能丢。
 *
 * 发送失败不重试：一个坏端点 + 重试 = 永远发不完的队列（还会把有界队列变成永久滞后）。
 * 失败条数与最近错误在 `logSinkStats()` 里可查，交给 /metrics / 运维告警去发现。
 *
 * 脱敏：sink 收到的是**已经过 `redact()` 的记录对象**，因此 authorization/token/body
 * 的既有纪律在外部通道上同样成立（不是「只对 stdout 脱敏」）。
 */

export type LogSinkKind = "http" | "file";

export interface LogSinkStats {
  kind: LogSinkKind | null;
  /** 队列里还没发出去的条数 */
  queued: number;
  sent: number;
  failed: number;
  /** 队列满时丢掉的**最旧**条数 */
  dropped: number;
  /** 最近一次发送失败的简述（只含 HTTP 状态/超时/不可达，不含日志内容与凭据） */
  lastError: string | null;
}

export interface LogSinkConfig {
  kind: LogSinkKind;
  /** http sink 的目标地址（kind=http 时必填） */
  url?: string;
  /** file sink 的目标文件（kind=file 时必填） */
  file?: string;
  /** 有界队列长度（缺省 1000） */
  queueSize?: number;
  /** 单次 POST 超时（缺省 5000ms；没有超时的话一个挂死的端点会永久占住 pump） */
  httpTimeoutMs?: number;
  /** flush 最多等多久（缺省 2000ms） */
  flushMs?: number;
}

export interface LogSink {
  readonly kind: LogSinkKind;
  /** 入队（同步、常数代价；不等网络、不抛错） */
  push(record: Record<string, unknown>): void;
  /** 等待队列发完，最多等 timeoutMs（缺省 flushMs）；超时不抛错（剩余条目留待下次） */
  flush(timeoutMs?: number): Promise<void>;
  stats(): LogSinkStats;
}

/** 非负整数 env（空/非法 → 缺省） */
function sinkInt(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
}

/** `http:<url>` 与裸 URL 两种写法 → url；都不是就 null（与 secretStore 的同名解析口径一致） */
function parseSinkUrl(raw: string): string | null {
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) return raw;
  if (lower.startsWith("http:")) {
    const rest = raw.slice("http:".length).trim();
    if (/^https?:\/\//i.test(rest)) return rest;
  }
  return null;
}

/** 从 env 读 sink 配置（每次读：门禁/运维会改 env；配置坏 → 当没配，绝不打挂进程） */
export function parseLogSinkConfig(env: NodeJS.ProcessEnv = process.env): LogSinkConfig | null {
  const raw = (env.MODU_LOG_SINK ?? "").trim();
  if (raw === "") return null;
  const common = {
    queueSize: sinkInt(env.MODU_LOG_SINK_QUEUE, 1000, 1),
    httpTimeoutMs: sinkInt(env.MODU_LOG_SINK_HTTP_TIMEOUT_MS, 5000, 1),
    flushMs: sinkInt(env.MODU_LOG_SINK_FLUSH_MS, 2000, 1),
  };
  if (raw.toLowerCase().startsWith("file:")) {
    const file = raw.slice("file:".length).trim();
    return file === "" ? null : { kind: "file", file, ...common };
  }
  const url = parseSinkUrl(raw);
  return url === null ? null : { kind: "http", url, ...common };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

/** 建一个 sink（导出便于单测；运行时由 `activeSink()` 按 env 管理单例） */
export function createLogSink(config: LogSinkConfig, options: { fetchImpl?: typeof fetch } = {}): LogSink {
  const state = { sent: 0, failed: 0, dropped: 0, lastError: null as string | null };
  const flushMs = config.flushMs ?? 2000;

  if (config.kind === "file") {
    const file = config.file ?? "";
    return {
      kind: "file",
      push: (record) => {
        try {
          appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
          state.sent += 1;
        } catch {
          // 磁盘满/无权限：计数，不影响业务（与 MODU_LOG_FILE 的降级纪律一致）
          state.failed += 1;
          state.lastError = "file-append-failed";
        }
      },
      flush: async () => undefined,
      stats: () => ({ kind: "file", queued: 0, sent: state.sent, failed: state.failed, dropped: 0, lastError: state.lastError }),
    };
  }

  const queueSize = config.queueSize ?? 1000;
  const url = config.url ?? "";
  const httpTimeoutMs = config.httpTimeoutMs ?? 5000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const queue: string[] = [];
  let pumping = false;
  let drain: Promise<void> = Promise.resolve();

  const send = async (line: string): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: line,
        signal: controller.signal,
      });
      // 读掉 body 释放连接；内容不重要（采集端回什么都行，2xx 即算送达）
      await response.arrayBuffer().catch(() => undefined);
      if (response.ok) state.sent += 1;
      else {
        state.failed += 1;
        state.lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      state.failed += 1;
      state.lastError = error instanceof Error && error.name === "AbortError" ? "timeout" : "unreachable";
    } finally {
      clearTimeout(timer);
    }
  };

  /** 后台串行发送（一次一条：有界队列 + 单连接，稳定且不会把采集端打爆） */
  const startDrain = (): Promise<void> => {
    if (pumping) return drain;
    pumping = true;
    drain = (async () => {
      try {
        while (queue.length > 0) {
          const line = queue.shift();
          if (line === undefined) break;
          await send(line);
        }
      } finally {
        pumping = false;
      }
    })();
    return drain;
  };

  return {
    kind: "http",
    push: (record) => {
      const line = JSON.stringify(record);
      if (queue.length >= queueSize) {
        queue.shift(); // 丢最旧：最新一条是「现在在发生什么」，不能丢
        state.dropped += 1;
      }
      queue.push(line);
      void startDrain(); // 关键：不 await——日志调用不能因为采集器慢而阻塞业务
    },
    flush: async (timeoutMs = flushMs) => {
      if (queue.length === 0 && !pumping) return;
      await Promise.race([startDrain(), sleep(timeoutMs)]);
    },
    stats: () => ({ kind: "http", queued: queue.length, sent: state.sent, failed: state.failed, dropped: state.dropped, lastError: state.lastError }),
  };
}

/** 生效 sink 单例（配置变化时换新实例：以最新配置为准，旧队列未发完的条数丢弃） */
let currentSink: { key: string; sink: LogSink } | null = null;

function sinkKeyOf(config: LogSinkConfig | null): string {
  if (!config) return "";
  return [config.kind, config.url ?? "", config.file ?? "", config.queueSize ?? "", config.httpTimeoutMs ?? ""].join("\u0001");
}

/** 取当前 env 对应的 sink（无配置 → null）。公开仅用于门禁断言，业务侧请用 logger。 */
export function activeLogSink(): LogSink | null {
  const config = parseLogSinkConfig();
  if (!config) {
    currentSink = null;
    return null;
  }
  const key = sinkKeyOf(config);
  if (currentSink && currentSink.key === key) return currentSink.sink;
  currentSink = { key, sink: createLogSink(config) };
  return currentSink.sink;
}

function pushToActiveSink(record: Record<string, unknown>): void {
  try {
    activeLogSink()?.push(record);
  } catch {
    /* sink 的任何异常都不允许影响业务日志（这是与「日志不能拖垮服务」同一条纪律） */
  }
}

/** 等待外部 sink 发完（close/测试用）；无 sink 时立即返回，最多等 timeoutMs */
export async function flushLogSink(timeoutMs?: number): Promise<void> {
  const sink = activeLogSink();
  if (!sink) return;
  await sink.flush(timeoutMs);
}

/** 当前 sink 计数（无 sink → null）；门禁与运维排障用 */
export function logSinkStats(): LogSinkStats | null {
  const sink = activeLogSink();
  return sink ? sink.stats() : null;
}

/** 测试专用：丢弃当前 sink 单例（不读 env、不影响已入队条目的语义——队列随实例一起丢弃） */
export function __resetLogSinkForTest(): void {
  currentSink = null;
}

