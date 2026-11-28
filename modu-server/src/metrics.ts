/**
 * Prometheus 文本暴露（O.health，P2 可观测增强）——**纯函数，不碰 IO**。
 *
 * 为什么单开一个文件而不是直接写在 `/metrics` 路由里：
 *   1. 文本 exposition 的失败模式全是「看起来对」——label 没转义、数值是 NaN、
 *      空 group 输出了一行空标签、末尾少换行。这些只能靠**可单测的纯函数**守住；
 *   2. 路由层要处理服务句柄/数据库降级，混在一起会让「日志/指标格式」这些纯契约
 *      变成只能起真服务才能测。
 *
 * 契约（Prometheus text exposition format v0.0.4）：
 *   - 每个指标族先 `# HELP` 再 `# TYPE`，随后若干 `<name>{<labels>} <number>`；
 *   - label 值必须转义 `\`、`"`、换行（顺序：先反斜杠，再引号，再换行）——
 *     否则一个带引号的 route 就能把整个采集端的 parser 打断；
 *   - 空 group（没有样本的族）**整族不输出**，不输出只有 `# HELP` 的空族，
 *     更不输出 `NaN`/`null`（采集端会把 NaN 当成真实数值，比缺指标更糟）；
 *   - 输出以换行结尾（v0.0.4 要求最后一行以 LF 结束）。
 *
 * 边界（与矩阵 §4 口径一致）：这里只有**当前态**。历史曲线/告警规则/长期存储
 * 交给外部 Prometheus（或别的采集器）；本文件不做聚合、不做窗口、不落盘。
 */

/** 数据源健康态（与 dataProxy.ts 的 DataSourceHealth.status 同域） */
export type DatasourceHealthStatus = "ok" | "degraded" | "down" | "unknown";

/** outbox 当前态（null = 查询失败/不适用：整族省略，绝不输出 NaN） */
export interface OutboxMetrics {
  pending: number;
  deadLettered: number;
  skippedNoConsumer: number;
  /** 最早一条待投递事件的年龄（秒）；无积压为 null（此时该指标省略） */
  oldestPendingAgeSeconds: number | null;
}

export interface ScheduleMetrics {
  count: number;
  ids: string[];
  failing: string[];
}

export interface DatasourceMetric {
  id: string;
  status: DatasourceHealthStatus | string;
}

/**
 * PG 连接池当前态（DSN 模式；PGlite 模式为空数组 → 整族省略）。
 * 与 projectDb.ts 的 PgPoolSample 同形——池的注册表在那一侧。
 */
export interface PgPoolMetric {
  app: string;
  /** 池的 max（预算认领结果，可能小于 MODU_PG_POOL_MAX） */
  max: number;
  total: number;
  idle: number;
  /** 正在等连接的取用方（>0 = 池已饱和，该应用该扩 max 或加进程） */
  waiting: number;
}

/** 请求级计数（与 /health.observability.metrics 同源，不做二次统计） */
export interface CounterMetrics {
  requests: number;
  errors4xx: number;
  errors5xx: number;
  commands: number;
  commandsFailed: number;
  /**
   * Map<"METHOD 模板路径", Map<HTTP 状态码, 次数>>。
   *
   * **键必须是 Fastify 的模板路由**（`/api/cmd/:command`），不是实际 URL：
   * 实际路径会被用户输入撑成无界 label（`/api/cmd/foo`、`/api/cmd/bar`…），
   * 那是采集端内存事故的标准配方。未命中路由统一记 `unmatched` 常量。
   */
  byRoute: Map<string, Map<number, number>>;
  lastErrorAt: string | null;
}

export interface PrometheusInput {
  /** 服务版本（`modu_version_info{version=…}`；不得含构建路径/主机名） */
  version: string;
  /** 进程启动时刻（epoch ms） */
  startedAt: number;
  /** 时钟注入（单测确定性；缺省 Date.now()） */
  now?: number;
  counters: CounterMetrics;
  schedules: ScheduleMetrics;
  outbox: OutboxMetrics | null;
  datasources: DatasourceMetric[];
  /** PG 连接池当前态（DSN 模式；缺省空数组 = 整族省略） */
  pools?: PgPoolMetric[];
}

/** Prometheus label 值转义：`\` → `\\`、`"` → `\"`、换行 → `\n`（顺序不可颠倒） */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

interface Sample {
  labels?: Array<[string, string]>;
  value: number;
}

/**
 * 一个指标族的文本块。
 *
 * 数值纪律：非有限值（NaN/Infinity）**丢弃而不是输出**——`modu_x NaN` 会让
 * 「服务在报错」变成「指标本身坏了」，两件事必须分开；缺指标至少能被 absent() 发现。
 */
function family(name: string, help: string, type: "gauge" | "counter", samples: Sample[]): string {
  const usable = samples.filter((sample) => Number.isFinite(sample.value));
  if (usable.length === 0) return "";
  const lines = [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} ${type}`,
    ...usable.map((sample) => {
      const labels = sample.labels && sample.labels.length > 0
        ? `{${sample.labels.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(",")}}`
        : "";
      return `${name}${labels} ${sample.value}`;
    }),
  ];
  return `${lines.join("\n")}\n`;
}

/** 秒级浮点（保留 3 位，避免 `1.0000000000000002` 这种抖动进指标） */
function seconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * 渲染整份 `/metrics` 响应体。
 *
 * 输出顺序固定（up → uptime → version → requests → errors → commands →
 * schedules → outbox → last_error → datasource → pg_pool）：指标顺序不影响语义，
 * 但固定顺序让 diff 与门禁断言可读——排障时不该在几十行里找「那条在不在」。
 */
export function renderPrometheus(input: PrometheusInput): string {
  const now = input.now ?? Date.now();
  const uptime = seconds(Math.max(0, now - input.startedAt) / 1000);
  const commandsOk = Math.max(0, input.counters.commands - input.counters.commandsFailed);

  const routeSamples: Sample[] = [];
  for (const [route, bucket] of input.counters.byRoute) {
    for (const [status, count] of bucket) {
      routeSamples.push({ labels: [["route", route], ["status", String(status)]], value: count });
    }
  }
  // 稳定排序：route → status（数字序）。Map 的插入顺序来自真实流量，不可复现。
  routeSamples.sort((left, right) => {
    const routeLeft = left.labels?.[0]?.[1] ?? "";
    const routeRight = right.labels?.[0]?.[1] ?? "";
    if (routeLeft !== routeRight) return routeLeft < routeRight ? -1 : 1;
    return Number(left.labels?.[1]?.[1] ?? 0) - Number(right.labels?.[1]?.[1] ?? 0);
  });

  const datasourceSamples: Sample[] = input.datasources
    .map((source) => ({
      labels: [["ds", source.id], ["status", source.status]] as Array<[string, string]>,
      value: 1,
    }))
    .sort((left, right) => {
      const leftId = left.labels?.[0]?.[1] ?? "";
      const rightId = right.labels?.[0]?.[1] ?? "";
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    });

  const outbox = input.outbox;
  const lastErrorMs = input.counters.lastErrorAt === null ? Number.NaN : new Date(input.counters.lastErrorAt).getTime();

  /*
   * PG 连接池（DSN 模式）：按应用暴露当前态与使用率，进程级汇总量也要——
   * 「哪个应用把池吃满」与「这个进程整体离预算多远」是两个不同的排障问题。
   * 使用率 = 在用/max（idle 不算在用；max=0 不可能——认领预算时 max>=1 才放行）。
   */
  const pools = [...(input.pools ?? [])].sort((left, right) => (left.app < right.app ? -1 : left.app > right.app ? 1 : 0));
  const poolTotals = pools.reduce(
    (acc, pool) => ({
      max: acc.max + pool.max,
      total: acc.total + pool.total,
      idle: acc.idle + pool.idle,
      waiting: acc.waiting + pool.waiting,
    }),
    { max: 0, total: 0, idle: 0, waiting: 0 },
  );

  const blocks = [
    family("modu_up", "服务进程存活（1 = up）", "gauge", [{ value: 1 }]),
    family("modu_uptime_seconds", "进程运行时长（秒）", "gauge", [{ value: uptime }]),
    family("modu_version_info", "服务版本（value 恒为 1）", "gauge", [
      { labels: [["version", input.version]], value: 1 },
    ]),
    family("modu_requests_total", "HTTP 请求总数（route 为模板路径，非实际 URL）", "counter", routeSamples),
    family("modu_request_errors_total", "HTTP 错误响应总数（class=4xx/5xx）", "counter", [
      { labels: [["class", "4xx"]], value: input.counters.errors4xx },
      { labels: [["class", "5xx"]], value: input.counters.errors5xx },
    ]),
    family("modu_commands_total", "命令执行总数（result=ok/failed）", "counter", [
      { labels: [["result", "ok"]], value: commandsOk },
      { labels: [["result", "failed"]], value: input.counters.commandsFailed },
    ]),
    family("modu_schedules", "调度条数（state=total/failing；failing 含停摆与连续失败）", "gauge", [
      { labels: [["state", "total"]], value: input.schedules.count },
      { labels: [["state", "failing"]], value: input.schedules.failing.length },
    ]),
    // outbox 查询失败（null）时整族省略：宁可缺指标，也不要把「查不到」写成 0/Nan
    outbox === null
      ? ""
      : family("modu_outbox_events", "outbox 事件当前态（state=pending/dead_letter/skipped_no_consumer）", "gauge", [
          { labels: [["state", "pending"]], value: outbox.pending },
          { labels: [["state", "dead_letter"]], value: outbox.deadLettered },
          { labels: [["state", "skipped_no_consumer"]], value: outbox.skippedNoConsumer },
        ]),
    outbox === null || outbox.oldestPendingAgeSeconds === null
      ? ""
      : family("modu_outbox_oldest_pending_age_seconds", "最早一条待投递事件的年龄（秒）", "gauge", [
          { value: outbox.oldestPendingAgeSeconds },
        ]),
    // 最近一次 5xx 的 Unix 时刻：null 时省略（0 会被误读成 1970 年）
    family("modu_last_error_timestamp_seconds", "最近一次 5xx 的 Unix 时刻（秒；无 5xx 时省略）", "gauge", [
      { value: Number.isFinite(lastErrorMs) ? seconds(lastErrorMs / 1000) : Number.NaN },
    ]),
    family("modu_datasource_health", "数据源健康（status=ok/degraded/down/unknown；value 恒为 1）", "gauge", datasourceSamples),
    // PG 池（DSN 模式）：无池（PGlite）时整族省略
    pools.length === 0
      ? ""
      : family("modu_pg_pool_connections", "PG 连接池当前态（state=total/idle/waiting/max；按 app 分维度）", "gauge", pools.flatMap((pool) => [
          { labels: [["app", pool.app], ["state", "total"]], value: pool.total },
          { labels: [["app", pool.app], ["state", "idle"]], value: pool.idle },
          { labels: [["app", pool.app], ["state", "waiting"]], value: pool.waiting },
          { labels: [["app", pool.app], ["state", "max"]], value: pool.max },
        ])),
    pools.length === 0
      ? ""
      : family("modu_pg_pool_utilization_ratio", "PG 连接池使用率 = (total-idle)/max（按 app）", "gauge", pools.map((pool) => ({
          labels: [["app", pool.app]],
          value: seconds((pool.total - pool.idle) / pool.max),
        }))),
    pools.length === 0
      ? ""
      : family("modu_pg_pool_process_connections", "进程级 PG 连接池汇总（state=total/idle/waiting/max）", "gauge", [
          { labels: [["state", "total"]], value: poolTotals.total },
          { labels: [["state", "idle"]], value: poolTotals.idle },
          { labels: [["state", "waiting"]], value: poolTotals.waiting },
          { labels: [["state", "max"]], value: poolTotals.max },
        ]),
    pools.length === 0 || poolTotals.max === 0
      ? ""
      : family("modu_pg_pool_process_utilization_ratio", "进程级 PG 连接池使用率 = Σ(total-idle)/Σmax", "gauge", [
          { value: seconds((poolTotals.total - poolTotals.idle) / poolTotals.max) },
        ]),
  ].filter((block) => block !== "");

  return blocks.join("");
}
