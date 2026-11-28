/**
 * 列表页的状态与派生逻辑（hook）：分页 / 筛选 / 排序 / URL 同步 / 列推导 / 取数。
 *
 * 抽成 hook 的原因：index.tsx 只保留编排（docs/requirements/page-layout.md 要求 index ≤ 120 行），
 * 而这一堆状态与 useMemo 是页面里最重、也最值得独立测试的部分。
 */
import { useEffect, useMemo, useState } from "react";
import { useList, type BaseRecord, type CrudFilter, type CrudSort } from "@refinedev/core";

import { catalogStore } from "../../../catalog/catalogStore.ts";
import { inferColumnsFromRows } from "../../../catalog/inferColumns.ts";
import {
  autoFilterColumns,
  autoListColumns,
  createDefaultConfig,
  resourceStore,
  useResourceConfig,
} from "../../../lowcode/resourceStore.ts";
import {
  applyHref,
  buildListHref,
  parseHash,
  readListQuery,
  useResourceBasePath,
} from "../../../router/hashRouter.tsx";
import type { ColumnMeta } from "../../../postgrest/types.ts";

export interface ListState {
  table: ReturnType<typeof catalogStore.getTable>;
  viewTable: ReturnType<typeof catalogStore.getTable>;
  config: ReturnType<typeof useResourceConfig>;
  basePath: string;
  page: number;
  size: number;
  filters: CrudFilter[];
  sorters: CrudSort[];
  visibleColumns: string[];
  filterColumns: string[];
  result: ReturnType<typeof useList<BaseRecord>>["result"];
  query: ReturnType<typeof useList<BaseRecord>>["query"];
  setPage: (page: number) => void;
  setSize: (size: number) => void;
  setFilters: (filters: CrudFilter[]) => void;
  setSorters: (sorters: CrudSort[]) => void;
}

export function useListState(resource: string): ListState {
  const table = catalogStore.getTable(resource);
  const config = useResourceConfig(resource);
  const basePath = useResourceBasePath(resource);

  // 首次进入时从 URL 还原筛选/分页状态（可分享链接）
  const initial = useMemo(() => readListQuery(parseHash(window.location.hash)), [resource]);
  const defaultPageSize = config?.pageSize ?? 20;

  const [page, setPage] = useState(initial.currentPage ?? 1);
  const [size, setSize] = useState(initial.pageSize ?? defaultPageSize);
  const [filters, setFilters] = useState<CrudFilter[]>(initial.filters);
  const [sorters, setSorters] = useState<CrudSort[]>(
    initial.sorters.length > 0
      ? initial.sorters
      : config?.defaultSortField
        ? [{ field: config.defaultSortField, order: config.defaultSortOrder ?? "desc" }]
        : [],
  );

  // 无列元数据的资源（REST 手工资源）→ 按返回数据推断列
  const [inferredColumns, setInferredColumns] = useState<ColumnMeta[]>([]);

  // 资源未被"生成"过时，自动补一份默认配置，保证任何表都能直接打开
  useEffect(() => {
    if (table && !config) {
      resourceStore.upsert(createDefaultConfig(table, resourceStore.list().length));
    }
  }, [table, config]);

  // 有元数据就用元数据；没有（REST）就用推断出来的列
  const effectiveColumns = useMemo<ColumnMeta[]>(() => {
    if (!table) return [];
    return table.columns.length > 0 ? table.columns : inferredColumns;
  }, [table, inferredColumns]);

  const visibleColumns = useMemo(() => {
    if (!table) return [];
    const withColumns = { ...table, columns: effectiveColumns };
    const base = config?.listColumns?.length ? config.listColumns : autoListColumns(withColumns);
    const hidden = new Set(config?.hiddenColumns ?? []);
    return base.filter((name) => !hidden.has(name) && effectiveColumns.some((c) => c.name === name));
  }, [table, config, effectiveColumns]);

  const selectColumns = useMemo(() => {
    if (!table) return [];
    // 无元数据时不要发 select（REST 接口未必支持字段投影）
    if (effectiveColumns.length === 0) return [];
    return [...new Set([...table.primaryKey, ...visibleColumns])];
  }, [table, visibleColumns, effectiveColumns]);

  const filterColumns = useMemo(() => {
    if (!table) return [];
    const withColumns = { ...table, columns: effectiveColumns };
    const base = config?.filterColumns?.length ? config.filterColumns : autoFilterColumns(withColumns);
    return base.filter((name) => effectiveColumns.some((c) => c.name === name));
  }, [table, config, effectiveColumns]);

  // 传给子组件的「有效表」：无元数据时用推断列，保证列渲染/筛选都能工作
  const viewTable = useMemo(
    () => (table ? { ...table, columns: effectiveColumns } : table),
    [table, effectiveColumns],
  );

  const { result, query } = useList<BaseRecord>({
    resource,
    pagination: { currentPage: page, pageSize: size, mode: "server" },
    filters,
    sorters,
    meta: selectColumns.length > 0 ? { select: selectColumns.join(",") } : {},
    queryOptions: { enabled: Boolean(table), refetchOnWindowFocus: false },
  });

  useEffect(() => {
    if (!table || table.columns.length > 0) return;
    const rows = (result?.data ?? []) as Array<Record<string, unknown>>;
    if (rows.length === 0) return;
    const inferred = inferColumnsFromRows(rows);
    setInferredColumns((prev) =>
      prev.length === inferred.length && prev.every((column, index) => column.name === inferred[index]?.name)
        ? prev
        : inferred,
    );
  }, [table, result]);

  // 状态 -> URL（replace，避免污染浏览器历史）
  useEffect(() => {
    if (!table) return;
    applyHref(buildListHref(basePath, { filters, sorters, page, size }), { replace: true });
  }, [resource, table, filters, sorters, page, size, basePath]);

  return {
    table,
    viewTable,
    config,
    basePath,
    page,
    size,
    filters,
    sorters,
    visibleColumns,
    filterColumns,
    result,
    query,
    setPage,
    setSize,
    setFilters,
    setSorters,
  };
}
