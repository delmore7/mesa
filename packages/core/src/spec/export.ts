/**
 * CSV 导出（P2 v1）：把当前行集渲染成 RFC4180 风格文本。
 * 防公式注入：以 = + - @ 开头的单元格前置单引号（与审计导出同一条纪律）。
 */
export function rowsToCsv(rows: unknown[], columns?: string[]): string {
  const list = rows.filter((row) => row !== null && typeof row === "object") as Array<Record<string, unknown>>;
  const fields = columns && columns.length > 0 ? columns : [...new Set(list.flatMap((row) => Object.keys(row)))];
  const escape = (value: unknown): string => {
    const raw = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    const guarded = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return /[",\n\r]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
  };
  return [fields.map(escape).join(","), ...list.map((row) => fields.map((field) => escape(row[field])).join(","))].join("\r\n");
}
