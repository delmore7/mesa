/**
 * 从一行数据推断列元数据。
 *
 * 用途：REST 这类**没有 introspection** 的数据源，列信息只能在拿到数据后推断
 * （查询面板、通用列表页都靠它渲染动态列）。
 */
import type { ColumnMeta } from "../postgrest/types.ts";

function kindOf(value: unknown): ColumnMeta["kind"] {
  if (value === null || value === undefined) return "unknown";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (Array.isArray(value)) return "json";
  if (typeof value === "object") return "json";
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return "datetime";
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return "date";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return "string";
    return "string";
  }
  return "unknown";
}

export function inferColumnMeta(name: string, value: unknown): ColumnMeta {
  const kind = kindOf(value);
  return {
    name,
    pgType: kind === "integer" || kind === "number" ? "numeric" : kind === "boolean" ? "boolean" : "text",
    jsonType: kind === "integer" || kind === "number" ? "number" : kind === "boolean" ? "boolean" : "string",
    kind,
    required: false,
    hasDefault: false,
    primaryKey: name === "id",
    isArray: Array.isArray(value),
    description: "（按返回数据动态推断）",
  };
}

/** 从若干行推断列（取并集，保持首次出现的顺序） */
export function inferColumnsFromRows(rows: Array<Record<string, unknown>>, limit = 8): ColumnMeta[] {
  const seen = new Map<string, ColumnMeta>();
  for (const row of rows.slice(0, limit)) {
    if (!row || typeof row !== "object") continue;
    for (const [key, value] of Object.entries(row)) {
      const existing = seen.get(key);
      // 已经推过的列，若先前是 unknown 而这次有值，则升级类型
      if (!existing || (existing.kind === "unknown" && kindOf(value) !== "unknown")) {
        seen.set(key, inferColumnMeta(key, value));
      }
    }
  }
  return [...seen.values()];
}
