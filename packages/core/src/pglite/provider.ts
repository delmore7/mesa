/**
 * 项目自有库（PGlite）的 refine DataProvider（铁律 2 v2.5：自有库可写）。
 *
 * 安全边界（违反任一条即拒绝）：
 *  - 只服务 `modu_app` schema 下的表，且表必须由模型 spec 声明（modelTableOf 找不到即拒）；
 *  - 标识符全部来自 spec 白名单（sanitizeIdentifier），值一律走 $n 参数绑定（零字符串拼接）；
 *  - 读写都在浏览器内执行，不出网（三条不可妥协断言第 1 条）。
 */
import type {
  CrudFilter,
  CrudSort,
  DataProvider,
  GetListParams,
  GetManyParams,
  GetOneParams,
} from "@refinedev/core";

import { modelStore } from "../models/store.ts";
import { openProjectDatabase, modelTableOf } from "../models/db.ts";
import { ensureModelRuntime } from "../models/runtime.ts";
import {
  MODEL_APP_SCHEMA,
  sanitizeIdentifier,
  type ModelColumn,
  type ModelSpec,
} from "../models/types.ts";
import type { SystemDatabase } from "../system/database.ts";

class SqlError extends Error {}

function quoteIdent(name: string): string {
  const clean = sanitizeIdentifier(name);
  if (!clean) throw new SqlError(`非法标识符：${name}`);
  return `"${clean}"`;
}

function tableSql(table: string): string {
  return `${quoteIdent(MODEL_APP_SCHEMA)}.${quoteIdent(table)}`;
}

function columnValue(column: ModelColumn | undefined, value: unknown): unknown {
  if (value === undefined) return null;
  if (column?.type === "json" && value !== null && typeof value === "object") {
    return JSON.stringify(value);
  }
  return value;
}

/** refine 过滤 → 参数化 WHERE（and/or 组递归；操作符白名单） */
function whereOf(
  filters: CrudFilter[] | undefined,
  columns: ModelSpec["columns"],
  values: unknown[],
): BoundSql {
  const bind = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const columnOf = (name: string): ModelColumn | undefined => columns.find((item) => item.name === name);

  const build = (filter: CrudFilter): string => {
    if ("field" in filter && filter.field) {
      const column = columnOf(filter.field);
      if (!column) throw new SqlError(`过滤引用了模型未声明的列 "${filter.field}"`);
      const field = quoteIdent(filter.field);
      const operator = filter.operator;
      switch (operator) {
        case "eq":
          return filter.value === null ? `${field} is null` : `${field} = ${bind(columnValue(column, filter.value))}`;
        case "ne":
          return filter.value === null ? `${field} is not null` : `${field} <> ${bind(columnValue(column, filter.value))}`;
        case "gt":
        case "gte":
        case "lt":
        case "lte":
          return `${field} ${operator} ${bind(columnValue(column, filter.value))}`;
        case "in":
        case "nin": {
          const list = Array.isArray(filter.value) ? filter.value : [];
          if (list.length === 0) return operator === "in" ? "false" : "true";
          const placeholders = list.map((item) => bind(columnValue(column, item))).join(", ");
          return `${field} ${operator === "in" ? "in" : "not in"} (${placeholders})`;
        }
        case "contains":
          return `${field} ilike ${bind(`%${String(filter.value ?? "")}%`)}`;
        case "containss":
          return `${field} like ${bind(`%${String(filter.value ?? "")}%`)}`;
        case "startswith":
          return `${field} ilike ${bind(`${String(filter.value ?? "")}%`)}`;
        case "endswith":
          return `${field} ilike ${bind(`%${String(filter.value ?? "")}`)}`;
        case "null":
          return `${field} is null`;
        case "nnull":
          return `${field} is not null`;
        case "between": {
          const range = Array.isArray(filter.value) ? filter.value : [];
          if (range.length !== 2) return "true";
          return `${field} between ${bind(columnValue(column, range[0]))} and ${bind(columnValue(column, range[1]))}`;
        }
        default:
          return "true";
      }
    }
    if (filter.operator === "or") {
      const children = (filter.value as CrudFilter[]).map(build);
      return children.length > 0 ? `(${children.join(" or ")})` : "true";
    }
    const children = (filter.value as CrudFilter[]).map(build);
    return children.length > 0 ? `(${children.join(" and ")})` : "true";
  };

  if (!filters || filters.length === 0) return { text: "", values };
  const parts = filters.map(build);
  return { text: ` where ${parts.join(" and ")}`, values };
}

function orderOf(sorters: CrudSort[] | undefined, columns: ModelSpec["columns"]): string {
  if (!sorters || sorters.length === 0) return ` order by ${quoteIdent("id")}`;
  const parts = sorters.map((sorter) => {
    if (!columns.some((column) => column.name === sorter.field)) {
      throw new SqlError(`排序引用了模型未声明的列 "${sorter.field}"`);
    }
    return `${quoteIdent(sorter.field)} ${sorter.order === "desc" ? "desc" : "asc"}`;
  });
  return ` order by ${parts.join(", ")}`;
}

interface BoundSql {
  text: string;
  values: unknown[];
}

export function createPgliteDataProvider(): DataProvider {
  const withDb = async <T>(fn: (db: SystemDatabase) => Promise<T>): Promise<T> => {
    // 启动期自动迁移（workbench 侧 ensureModelRuntime）未完成前先等它：
    // 首个 CRUD 撞上「表还没建」的 relation does not exist，用户只看到页面报错。
    // studio 手动迁移场景下这里是已完成态（ensureModelRuntime 幂等，已 ready 立即返回）。
    await ensureModelRuntime();
    const db = await openProjectDatabase();
    return fn(db);
  };

  const resolveTable = (resource: string): { table: string; columns: ModelSpec["columns"] } => {
    const found = modelTableOf(modelStore.list(), resource);
    if (!found) {
      throw new Error(`项目自有库没有模型资源 ${resource}（先在「项目模型」里声明并迁移）`);
    }
    return found;
  };

  return {
    getApiUrl: () => `pglite://modu_app`,

    async getList<TData>(params: GetListParams) {
      return withDb(async (db) => {
        const { table, columns } = resolveTable(params.resource);
        const values: unknown[] = [];
        const where = whereOf(params.filters, columns, values);
        const order = orderOf(params.sorters, columns);
        const page = params.pagination?.currentPage ?? 1;
        const size = params.pagination?.pageSize ?? 20;
        const mode = params.pagination?.mode ?? "server";
        const limit =
          mode === "server"
            ? ` limit ${Math.max(1, Math.min(Number(size) || 20, 1000))} offset ${Math.max(0, (page - 1) * size)}`
            : "";

        const rows = await db.query<Record<string, unknown>>(
          `select * from ${tableSql(table)}${where.text}${order}${limit}`,
          where.values,
        );
        const counted = await db.query<{ total: string }>(
          `select count(*)::text as total from ${tableSql(table)}${where.text}`,
          where.values,
        );
        const total = Number.parseInt(counted.rows[0]?.total ?? "0", 10);
        return { data: rows.rows as TData[], total: Number.isFinite(total) ? total : rows.rows.length };
      });
    },

    async getOne<TData>(params: GetOneParams) {
      return withDb(async (db) => {
        const { table } = resolveTable(params.resource);
        const found = await db.query<Record<string, unknown>>(
          `select * from ${tableSql(table)} where ${quoteIdent("id")} = $1 limit 1`,
          [params.id],
        );
        return { data: (found.rows[0] ?? undefined) as TData | undefined };
      });
    },

    async getMany<TData>(params: GetManyParams) {
      return withDb(async (db) => {
        const { table } = resolveTable(params.resource);
        const ids = params.ids.map(String);
        if (ids.length === 0) return { data: [] as TData[] };
        const placeholders = ids.map((_, index) => `$${index + 1}`).join(", ");
        const rows = await db.query<Record<string, unknown>>(
          `select * from ${tableSql(table)} where ${quoteIdent("id")} in (${placeholders})`,
          ids,
        );
        return { data: rows.rows as TData[] };
      });
    },

    async create<TVariables extends Record<string, unknown>, TData>(params: {
      resource: string;
      variables: TVariables;
    }) {
      return withDb(async (db) => {
        const { table, columns } = resolveTable(params.resource);
        const entries = Object.entries(params.variables).filter(([name]) =>
          columns.some((column) => column.name === name),
        );
        if (entries.length === 0) throw new SqlError("create 的 variables 没有可写列");
        const names = entries.map(([name]) => quoteIdent(name)).join(", ");
        const placeholders = entries.map((_, index) => `$${index + 1}`).join(", ");
        const values = entries.map(([name, value]) =>
          columnValue(columns.find((column) => column.name === name), value),
        );
        const rows = await db.query<Record<string, unknown>>(
          `insert into ${tableSql(table)} (${names}) values (${placeholders}) returning *`,
          values,
        );
        return { data: rows.rows[0] as TData };
      });
    },

    async createMany<TVariables extends Record<string, unknown>, TData>(params: {
      resource: string;
      variables: TVariables[];
    }) {
      const data: TData[] = [];
      for (const variables of params.variables) {
        const created = (await (this as DataProvider).create({ resource: params.resource, variables })) as {
          data: TData;
        };
        data.push(created.data);
      }
      return { data };
    },

    async update<TVariables extends Record<string, unknown>, TData>(params: {
      resource: string;
      id: string;
      variables: TVariables;
    }) {
      return withDb(async (db) => {
        const { table, columns } = resolveTable(params.resource);
        const entries = Object.entries(params.variables).filter(
          ([name, value]) => name !== "id" && columns.some((column) => column.name === name) && value !== undefined,
        );
        if (entries.length === 0) throw new SqlError("update 的 variables 没有可写列");
        const values: unknown[] = [params.id];
        const assignments = entries.map(([name, value]) => {
          values.push(columnValue(columns.find((column) => column.name === name), value));
          return `${quoteIdent(name)} = $${values.length}`;
        });
        const rows = await db.query<Record<string, unknown>>(
          `update ${tableSql(table)} set ${assignments.join(", ")} where ${quoteIdent("id")} = $1 returning *`,
          values,
        );
        if (!rows.rows[0]) throw new Error(`pglite ${params.resource} 不存在 id=${params.id}`);
        return { data: rows.rows[0] as TData };
      });
    },

    async updateMany<TVariables extends Record<string, unknown>, TData>(params: {
      resource: string;
      ids: string[];
      variables: TVariables;
    }) {
      const data: TData[] = [];
      for (const id of params.ids) {
        const updated = (await (this as DataProvider).update({
          resource: params.resource,
          id,
          variables: params.variables,
        })) as { data: TData };
        data.push(updated.data);
      }
      return { data };
    },

    async deleteOne<TData>(params: { resource: string; id: string }) {
      return withDb(async (db) => {
        const { table } = resolveTable(params.resource);
        const rows = await db.query<Record<string, unknown>>(
          `delete from ${tableSql(table)} where ${quoteIdent("id")} = $1 returning *`,
          [params.id],
        );
        if (!rows.rows[0]) throw new Error(`pglite ${params.resource} 不存在 id=${params.id}`);
        return { data: rows.rows[0] as TData };
      });
    },

    async deleteMany<TData>(params: { resource: string; ids: string[] }) {
      const data: TData[] = [];
      for (const id of params.ids) {
        const deleted = (await (this as DataProvider).deleteOne({ resource: params.resource, id })) as {
          data: TData;
        };
        data.push(deleted.data);
      }
      return { data };
    },
  } as DataProvider;
}
