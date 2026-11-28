/**
 * 表间关系（外键）共享工具：目标资源解析、组织表识别、批量名称映射。
 *
 * 数据交换约定：外键列的「组件选择（表单/筛选）」与「名称显示（列表单元格）」
 * 都以 `column.foreignKey` 元数据为唯一事实来源，业务页面无需写胶水代码。
 */
import { useMemo } from "react";
import { useMany, type BaseKey, type BaseRecord } from "@refinedev/core";

import { catalogStore } from "../../catalog/catalogStore.ts";
import { guessLabelColumn } from "../../catalog/catalogStore.ts";
import type { ColumnMeta, ColumnRef, TableMeta } from "../../postgrest/types.ts";

/** 组织架构表资源 id（领域组件绑定的基础表） */
export const ORG_RESOURCE = "ia_csc.region_org";

/** 解析外键指向的资源 id（优先按目录里的实际 schema 归一化） */
export function fkTargetResource(schema: string, reference: ColumnRef): string {
  const table =
    catalogStore.getTable(`${schema}.${reference.table}`) ??
    catalogStore.getTable(reference.table);
  return table ? `${table.schema}.${table.name}` : `${schema}.${reference.table}`;
}

/** 外键是否指向组织架构表（命中则表单/筛选自动升级为组织树选择） */
export function isOrgReference(schema: string, reference: ColumnRef): boolean {
  return fkTargetResource(schema, reference) === ORG_RESOURCE;
}

const MAX_FK_COLUMNS = 4;

/**
 * 批量取外键列的「目标记录显示名」映射（useMany 一次拉取，避免每行单独请求）。
 * 返回：列名 -> (原始值 -> 显示名)。最多处理前 MAX_FK_COLUMNS 个外键列。
 */
export function useFkLabelMaps(
  table: TableMeta,
  columns: string[],
  data: BaseRecord[],
): Map<string, Map<string, string>> {
  // 稳定顺序的外键列列表（hooks 顺序依赖它的长度恒定）
  const fkColumns = useMemo(
    () =>
      columns
        .map((name) => table.columns.find((column) => column.name === name))
        .filter((column): column is ColumnMeta => Boolean(column?.foreignKey))
        .slice(0, MAX_FK_COLUMNS),
    [table, columns],
  );

  const slot0 = useFkColumnLabels(fkColumns[0], table.schema, data);
  const slot1 = useFkColumnLabels(fkColumns[1], table.schema, data);
  const slot2 = useFkColumnLabels(fkColumns[2], table.schema, data);
  const slot3 = useFkColumnLabels(fkColumns[3], table.schema, data);

  return useMemo(() => {
    const maps = new Map<string, Map<string, string>>();
    for (const [index, column] of fkColumns.entries()) {
      const slot = [slot0, slot1, slot2, slot3][index];
      if (slot && slot.size > 0) maps.set(column.name, slot);
    }
    return maps;
  }, [fkColumns, slot0, slot1, slot2, slot3]);
}

/** 单个外键列的名称映射（内部 hook，槽位固定调用保证 hooks 顺序稳定） */
function useFkColumnLabels(
  column: ColumnMeta | undefined,
  schema: string,
  data: BaseRecord[],
): Map<string, string> {
  const reference = column?.foreignKey;
  const resource = reference ? fkTargetResource(schema, reference) : "__fk_disabled__";
  const targetTable = catalogStore.getTable(resource);
  const primaryKey = reference?.column ?? targetTable?.primaryKey[0] ?? "id";
  const labelColumn = targetTable ? guessLabelColumn(targetTable) : undefined;

  const ids = useMemo(() => {
    if (!column) return [];
    const seen = new Set<BaseKey>();
    for (const row of data) {
      const value = row[column.name];
      if (value !== null && value !== undefined && value !== "") seen.add(value as BaseKey);
    }
    return [...seen];
  }, [column, data]);

  const { result } = useMany<BaseRecord>({
    resource,
    ids,
    queryOptions: {
      enabled: Boolean(column) && ids.length > 0 && Boolean(labelColumn),
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    },
  });

  return useMemo(() => {
    const labels = new Map<string, string>();
    if (!labelColumn) return labels;
    for (const row of result.data ?? []) {
      const key = row[primaryKey];
      if (key === null || key === undefined) continue;
      const label = row[labelColumn.name];
      labels.set(String(key), label === null || label === undefined ? "" : String(label));
    }
    return labels;
  }, [result.data, primaryKey, labelColumn]);
}
