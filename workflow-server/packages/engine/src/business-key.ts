import type { BusinessKeyRule } from "./types";

export interface BusinessKeyParts {
  /** 完整编号，如 EXP-20261028-0001 */
  value: string;
  /** 计数器的 period 键，用于流水号重置 */
  period: string;
  /** 流水号数值（从 1 开始） */
  sequence: number;
}

const DATE_FORMAT_PATTERN: Record<NonNullable<BusinessKeyRule["dateFormat"]>, string> = {
  none: "",
  YYYY: "yyyy",
  YYYYMM: "yyyyMM",
  YYYYMMDD: "yyyyMMdd",
};

const RESET_TO_DATE_FORMAT: Record<NonNullable<BusinessKeyRule["sequenceReset"]>, string> = {
  never: "",
  daily: "yyyyMMdd",
  monthly: "yyyyMM",
  yearly: "yyyy",
};

/**
 * 把 Date 格式化成指定 pattern（仅支持 yyyy/MM/dd 子集）。
 */
export function formatDate(date: Date, pattern: string): string {
  if (!pattern) return "";
  const yyyy = String(date.getFullYear());
  const MM = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return pattern
    .replace(/yyyy/g, yyyy)
    .replace(/MM/g, MM)
    .replace(/dd/g, dd);
}

/**
 * 根据规则和当前流水号生成业务编号。
 * sequence 从 1 开始。
 */
export function buildBusinessKey(
  rule: BusinessKeyRule,
  sequence: number,
  now: Date = new Date(),
): BusinessKeyParts {
  const separator = rule.separator ?? "-";
  const dateFormat = rule.dateFormat ?? "YYYYMMDD";
  const sequenceLength = rule.sequenceLength ?? 4;
  const reset = rule.sequenceReset ?? "never";

  const dateStr = formatDate(now, DATE_FORMAT_PATTERN[dateFormat]);
  const seqStr = String(sequence).padStart(sequenceLength, "0");

  const parts: string[] = [];
  if (rule.prefix) parts.push(rule.prefix);
  if (dateStr) parts.push(dateStr);
  parts.push(seqStr);

  const value = parts.join(separator);

  // period 由 dateFormat 决定（与 sequenceReset 解耦，period 用日期段本身）
  // 当 sequenceReset=never 时 period 固定为 "all"
  const period = reset === "never" ? "all" : formatDate(now, RESET_TO_DATE_FORMAT[reset]);

  return { value, period, sequence };
}

/**
 * 校验规则的 dateFormat 与 sequenceReset 是否匹配。
 * 不匹配时返回问题描述，否则返回 null。
 */
export function validateBusinessKeyRule(rule: BusinessKeyRule): string | null {
  if (!rule.enabled) return null;
  const reset = rule.sequenceReset ?? "never";
  const dateFormat = rule.dateFormat ?? "YYYYMMDD";
  if (reset === "never") return null;
  const required: Record<string, string> = {
    daily: "YYYYMMDD",
    monthly: "YYYYMM",
    yearly: "YYYY",
  };
  if (dateFormat !== required[reset]) {
    return `流水号重置周期为 ${reset} 时，日期格式必须为 ${required[reset]}`;
  }
  return null;
}
