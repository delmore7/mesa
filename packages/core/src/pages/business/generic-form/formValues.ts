/**
 * 表单值的水合与提交（纯函数，无 React）。
 */
import dayjs from "dayjs";

import { prettyJson } from "../../../components/format.ts";
import type { TableMeta } from "../../../postgrest/types.ts";

/** 把远端记录转成 antd Form 可用的初值（日期转 dayjs，json 转文本） */
export function hydrateFormValues(
  table: TableMeta,
  columns: string[],
  record: Record<string, unknown>,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const name of columns) {
    const column = table.columns.find((item) => item.name === name);
    const value = record[name];
    if (value === null || value === undefined) continue;
    if (column?.kind === "date" || column?.kind === "datetime") {
      values[name] = dayjs(value as string);
      continue;
    }
    if (column?.kind === "json") {
      values[name] = typeof value === "string" ? value : prettyJson(value);
      continue;
    }
    values[name] = value;
  }
  return values;
}

/** 从创建结果里拼出主键值（用于跳转到详情页） */
export function recordKeyOf(table: TableMeta, created: Record<string, unknown>): string {
  return table.primaryKey.map((field) => created[field]).join("|");
}
