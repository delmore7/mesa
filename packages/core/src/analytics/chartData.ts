/**
 * 指标查询结果 → Chart 物料的输入形状（纯函数，Node 可加载）。
 *
 * 服务端 `/api/analytics/query` 返回 `{ columns, rows }`：维度列在前、度量固定叫 `value`。
 * Chart 的 xField 缺省取第一个维度列；没有维度（整表聚合）时退回 `value`。
 * 抽取成纯函数只为一件事：xField 的缺省规则与「value 固定列名」由门禁钉住，不在物料里各写一份。
 */
export interface MetricChartResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

export function metricChartShape(
  result: MetricChartResult,
  xField?: string,
): { xField: string; rows: Array<Record<string, unknown>> } {
  const explicit = typeof xField === "string" && xField.trim() !== "" ? xField : undefined;
  const firstDimension = result.columns.find((column) => column !== "value");
  return { xField: explicit ?? firstDimension ?? "value", rows: result.rows };
}

/** `.modu/charts.json` 里的 ChartSpec 引用（分析端点 /api/analytics/metrics 的 charts 数组形状）。 */
export interface ChartSpecRef {
  id: string;
  metric: string;
  chart: string;
  x: string;
  title?: string;
}

/** 从可见图表清单中按 id 找 ChartSpec；形状不完整/不存在返回 undefined。 */
export function findChartSpec(charts: unknown, id: string): ChartSpecRef | undefined {
  if (!Array.isArray(charts)) return undefined;
  const found = charts.find((item) => item && typeof item === "object" && (item as { id?: unknown }).id === id) as
    | Record<string, unknown>
    | undefined;
  if (!found) return undefined;
  if (typeof found.metric !== "string" || typeof found.chart !== "string" || typeof found.x !== "string") return undefined;
  return {
    id,
    metric: found.metric,
    chart: found.chart,
    x: found.x,
    ...(typeof found.title === "string" ? { title: found.title } : {}),
  };
}
