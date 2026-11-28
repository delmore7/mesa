/** DataTable 表尾汇总（P2 v1）：纯函数，客户端当前行集口径。 */
export type SummaryAgg = "sum" | "count" | "avg" | "min" | "max";

export function aggregateRows(rows: Array<Record<string, unknown>>, field: string, agg: SummaryAgg): number {
  if (agg === "count") return rows.length;
  const numbers = rows.map((row) => Number(row[field])).filter((value) => Number.isFinite(value));
  if (numbers.length === 0) return 0;
  if (agg === "avg") return numbers.reduce((a, b) => a + b, 0) / numbers.length;
  if (agg === "min") return Math.min(...numbers);
  if (agg === "max") return Math.max(...numbers);
  return numbers.reduce((a, b) => a + b, 0);
}
