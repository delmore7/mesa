/**
 * mock 数据源的 refine DataProvider（内存实现）。
 *
 * v2.3 起：mock 是运行时写门禁白名单里**唯一**可写的数据源（铁律 2 v2.3 修订）——
 * create/update/deleteOne 直接改内存行（会话级，刷新即还原），不产生任何网络请求。
 * 真实数据源不受此影响：它们的写动作在运行时第 0 层门禁就被拒绝，三层网络拦截原样保留。
 */
import type {
  CrudFilter,
  DataProvider,
  GetListParams,
  GetManyParams,
  GetOneParams,
} from "@refinedev/core";

import { ReadOnlyViolationError } from "../../postgrest/http.ts";
import { mockRows, MOCK_TABLES } from "./tables.ts";

/**
 * 解析资源 id → `{ schema, table }`。
 * 这里本地实现（而不是 import registry）是为了避免 registry ↔ provider 的循环依赖。
 * 支持 `demo.orders` 与限定形式 `demo:demo.orders`。
 */
function resolveMockTable(resourceId: string): { schema: string; table: string; primaryKey: string } {
  const body = resourceId.includes(":") ? resourceId.slice(resourceId.indexOf(":") + 1) : resourceId;
  const [schema, table] = body.split(".");
  const meta = MOCK_TABLES.find((item) => item.schema === schema && item.name === table);
  return {
    schema: schema ?? "demo",
    table: table ?? body,
    primaryKey: meta?.primaryKey ?? "id",
  };
}

function matches(row: Record<string, unknown>, filter: CrudFilter): boolean {
  if (!("field" in filter) || !filter.field) return true;
  const value = row[filter.field];
  const expected = filter.value;
  const text = value === null || value === undefined ? "" : String(value);

  switch (filter.operator) {
    case "eq":
      return value === expected || text === String(expected);
    case "ne":
      return text !== String(expected);
    case "gt":
      return Number(value) > Number(expected);
    case "gte":
      return Number(value) >= Number(expected);
    case "lt":
      return Number(value) < Number(expected);
    case "lte":
      return Number(value) <= Number(expected);
    case "in":
      return Array.isArray(expected) && expected.map(String).includes(text);
    case "nin":
      return Array.isArray(expected) && !expected.map(String).includes(text);
    case "contains":
      return text.toLowerCase().includes(String(expected).toLowerCase());
    case "containss":
      return text.includes(String(expected));
    case "startswith":
      return text.toLowerCase().startsWith(String(expected).toLowerCase());
    case "endswith":
      return text.toLowerCase().endsWith(String(expected).toLowerCase());
    case "null":
      return value === null || value === undefined;
    case "nnull":
      return value !== null && value !== undefined;
    case "between": {
      if (!Array.isArray(expected) || expected.length !== 2) return true;
      const numeric = Number(value);
      return numeric >= Number(expected[0]) && numeric <= Number(expected[1]);
    }
    default:
      return true;
  }
}

function applyFilters(rows: Array<Record<string, unknown>>, filters?: CrudFilter[]): Array<Record<string, unknown>> {
  let result = rows;
  for (const filter of filters ?? []) {
    if ("field" in filter) {
      result = result.filter((row) => matches(row, filter));
      continue;
    }
    if (filter.operator === "and") {
      // AND：逐个条件串联过滤
      for (const child of filter.value) result = applyFilters(result, [child]);
      continue;
    }
    // OR：任一子条件命中
    const hit = new Set(
      filter.value.flatMap((child) => applyFilters(rows, [child])).map((row) => JSON.stringify(row)),
    );
    result = result.filter((row) => hit.has(JSON.stringify(row)));
  }
  return result;
}

export function createMockDataProvider(dataSourceId: string): DataProvider {
  const guard = (action: string): never => {
    throw new ReadOnlyViolationError(`${action}（mock 数据源 ${dataSourceId} 不支持该批量写操作）`);
  };

  /** 找到内存表并返回可变的行数组（mockRows 返回同一引用，改它即改"库"） */
  const mutableRows = (resourceId: string): { rows: Array<Record<string, unknown>>; primaryKey: string } => {
    const { schema, table, primaryKey } = resolveMockTable(resourceId);
    const rows = mockRows(schema, table);
    if (!rows) throw new Error(`mock 数据源没有资源 ${resourceId}`);
    return { rows, primaryKey };
  };

  const nextId = (rows: Array<Record<string, unknown>>, primaryKey: string): number => {
    const numeric = rows.map((row) => Number(row[primaryKey])).filter((value) => Number.isFinite(value));
    return (numeric.length > 0 ? Math.max(...numeric) : 0) + 1;
  };

  return {
    getApiUrl: () => `mock://${dataSourceId}`,

    async getList<TData>(params: GetListParams) {
      const { schema, table } = resolveMockTable(params.resource);
      const rows = mockRows(schema, table) ?? [];
      const filtered = applyFilters(rows, params.filters);

      const sorted = [...filtered];
      for (const sorter of [...(params.sorters ?? [])].reverse()) {
        sorted.sort((a, b) => {
          const left = a[sorter.field];
          const right = b[sorter.field];
          const result = typeof left === "number" && typeof right === "number"
            ? left - right
            : String(left ?? "").localeCompare(String(right ?? ""), "zh-Hans-CN");
          return sorter.order === "desc" ? -result : result;
        });
      }

      const page = params.pagination?.currentPage ?? 1;
      const size = params.pagination?.pageSize ?? 20;
      const mode = params.pagination?.mode ?? "server";
      const data = mode === "server" ? sorted.slice((page - 1) * size, page * size) : sorted;
      return { data: data as TData[], total: filtered.length };
    },

    async getOne<TData>(params: GetOneParams) {
      const { schema, table, primaryKey } = resolveMockTable(params.resource);
      const rows = mockRows(schema, table) ?? [];
      const found = rows.find((row) => String(row[primaryKey]) === String(params.id));
      return { data: found as TData };
    },

    async getMany<TData>(params: GetManyParams) {
      const { schema, table, primaryKey } = resolveMockTable(params.resource);
      const rows = mockRows(schema, table) ?? [];
      const data = rows.filter((row) => params.ids.map(String).includes(String(row[primaryKey])));
      return { data: data as TData[] };
    },

    async create<TVariables extends Record<string, unknown>, TData>(params: { resource: string; variables: TVariables }) {
      const { rows, primaryKey } = mutableRows(params.resource);
      const record = { ...params.variables, [primaryKey]: nextId(rows, primaryKey) } as Record<string, unknown>;
      rows.push(record);
      return { data: record as TData };
    },

    async update<TVariables extends Record<string, unknown>, TData>(params: { resource: string; id: string; variables: TVariables }) {
      const { rows, primaryKey } = mutableRows(params.resource);
      const found = rows.find((row) => String(row[primaryKey]) === String(params.id));
      if (!found) throw new Error(`mock ${params.resource} 不存在 id=${params.id}`);
      Object.assign(found, params.variables);
      return { data: found as TData };
    },

    async deleteOne<TData>(params: { resource: string; id: string }) {
      const { rows, primaryKey } = mutableRows(params.resource);
      const index = rows.findIndex((row) => String(row[primaryKey]) === String(params.id));
      if (index < 0) throw new Error(`mock ${params.resource} 不存在 id=${params.id}`);
      const [removed] = rows.splice(index, 1);
      return { data: removed as TData };
    },

    createMany: () => guard("createMany"),
    updateMany: () => guard("updateMany"),
    deleteMany: () => guard("deleteMany"),
  } as DataProvider;
}
