/** 六面共用的「状态 → 颜色」映射（分头写会出现同一状态两种颜色） */
export function statusColor(status: string): string {
  if (status === "ok") return "green";
  if (status === "warn") return "orange";
  return "red";
}
