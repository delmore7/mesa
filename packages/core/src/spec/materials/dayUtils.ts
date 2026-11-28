/**
 * 日期小工具（board / burndown 共用）：解析、格式化与按天运算。
 *
 * 为什么抽出来：Kanban/Gantt/燃尽图都要「字符串日期 → Date → YYYY-MM-DD」这套口径，
 * 复制三份的结果是改一处漏两处（区间边界、时区处理最容易漏）。
 */

/** 日期解析：接受 YYYY-MM-DD 或 ISO；非法返回 null（画成断点，不猜今天） */
export function parseDay(value: unknown): Date | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const parsed = value instanceof Date ? value : new Date(value.length === 10 ? `${value}T00:00:00` : value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function dayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function diffDays(from: Date, to: Date): number {
  const unit = 24 * 60 * 60 * 1000;
  return Math.round((to.getTime() - from.getTime()) / unit);
}
