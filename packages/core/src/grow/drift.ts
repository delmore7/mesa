/**
 * 漂移检测：数据源变了，树该不该再长一轮？
 *
 * 这是"接上数据就生长"的关键闭环：schema 新增表/列 → 产出可审阅的增量，
 * 而不是静默重生成（那会冲掉人工修剪）。
 */
import type { SchemaMeta } from "../postgrest/types.ts";
import { fingerprintSchemas } from "./fingerprint.ts";
import type { AppSpec, PageSpec } from "./types.ts";

export interface ColumnChange {
  table: string;
  column: string;
  from: string;
  to: string;
}

export interface DriftReport {
  dataSource: string;
  previousFingerprint: string;
  currentFingerprint: string;
  changed: boolean;
  addedSchemas: string[];
  removedSchemas: string[];
  addedTables: string[];
  removedTables: string[];
  addedColumns: ColumnChange[];
  removedColumns: ColumnChange[];
  changedColumns: ColumnChange[];
  /** 需要新增的页面（按 PageSpec.id） */
  addedPages: string[];
  /** 需要重新生长的页面（结构指纹变了） */
  regrownPages: string[];
  /** 数据源里已消失、应标记为失效的页面 */
  stalePages: string[];
}

function tableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

function columnTypeKey(table: SchemaMeta["tables"][number], name: string): string {
  const column = table.columns.find((item) => item.name === name);
  if (!column) return "";
  return [
    column.pgType,
    column.kind,
    column.primaryKey ? "pk" : "",
    column.foreignKey ? `fk:${column.foreignKey.table}.${column.foreignKey.column}` : "",
    column.enumValues ? `enum:${column.enumValues.join("|")}` : "",
    column.required && !column.hasDefault ? "required" : "",
  ]
    .filter(Boolean)
    .join(",");
}

export function diffSchemas(
  previous: SchemaMeta[],
  current: SchemaMeta[],
  dataSource = "default",
  previousApp?: AppSpec,
  currentApp?: AppSpec,
): DriftReport {
  const report: DriftReport = {
    dataSource,
    previousFingerprint: fingerprintSchemas(previous, dataSource),
    currentFingerprint: fingerprintSchemas(current, dataSource),
    changed: false,
    addedSchemas: [],
    removedSchemas: [],
    addedTables: [],
    removedTables: [],
    addedColumns: [],
    removedColumns: [],
    changedColumns: [],
    addedPages: [],
    regrownPages: [],
    stalePages: [],
  };

  const prevSchemas = new Map(previous.map((schema) => [schema.name, schema]));
  const currSchemas = new Map(current.map((schema) => [schema.name, schema]));

  for (const name of currSchemas.keys()) if (!prevSchemas.has(name)) report.addedSchemas.push(name);
  for (const name of prevSchemas.keys()) if (!currSchemas.has(name)) report.removedSchemas.push(name);

  for (const [schemaName, schema] of currSchemas) {
    const before = prevSchemas.get(schemaName);
    if (!before) continue;
    const prevTables = new Map(before.tables.map((table) => [table.name, table]));
    const currTables = new Map(schema.tables.map((table) => [table.name, table]));

    for (const [tableName, table] of currTables) {
      const key = tableKey(schemaName, tableName);
      const prevTable = prevTables.get(tableName);
      if (!prevTable) {
        report.addedTables.push(key);
        continue;
      }
      const prevColumns = new Map(prevTable.columns.map((column) => [column.name, column]));
      for (const column of table.columns) {
        const prevColumn = prevColumns.get(column.name);
        if (!prevColumn) {
          report.addedColumns.push({ table: key, column: column.name, from: "", to: column.pgType });
          continue;
        }
        const from = columnTypeKey(prevTable, column.name);
        const to = columnTypeKey(table, column.name);
        if (from !== to) report.changedColumns.push({ table: key, column: column.name, from, to });
      }
      const currNames = new Set(table.columns.map((column) => column.name));
      for (const column of prevTable.columns) {
        if (!currNames.has(column.name)) {
          report.removedColumns.push({ table: key, column: column.name, from: column.pgType, to: "" });
        }
      }
    }

    for (const tableName of prevTables.keys()) {
      if (!currTables.has(tableName)) report.removedTables.push(tableKey(schemaName, tableName));
    }
  }

  if (previousApp && currentApp) {
    const prevPages = new Map(previousApp.pages.map((page) => [page.id, page]));
    const currPages = new Map(currentApp.pages.map((page) => [page.id, page]));
    for (const [id, page] of currPages) {
      const before = prevPages.get(id);
      if (!before) report.addedPages.push(id);
      else if (before.fingerprint !== page.fingerprint) report.regrownPages.push(id);
    }
    for (const id of prevPages.keys()) if (!currPages.has(id)) report.stalePages.push(id);
  }

  report.addedSchemas.sort();
  report.removedSchemas.sort();
  report.addedTables.sort();
  report.removedTables.sort();
  report.addedPages.sort();
  report.regrownPages.sort();
  report.stalePages.sort();

  report.changed =
    report.previousFingerprint !== report.currentFingerprint ||
    report.addedPages.length > 0 ||
    report.regrownPages.length > 0 ||
    report.stalePages.length > 0;

  return report;
}

export function formatDrift(report: DriftReport): string {
  const lines: string[] = [];
  if (!report.changed) return "无变化：数据源结构与上次生长一致，无需再长一轮。";
  lines.push(`数据源结构变化：${report.previousFingerprint} → ${report.currentFingerprint}`);
  const push = (label: string, items: string[]): void => {
    if (items.length > 0) lines.push(`  ${label}（${items.length}）：${items.slice(0, 8).join(", ")}${items.length > 8 ? " …" : ""}`);
  };
  push("新增 schema", report.addedSchemas);
  push("移除 schema", report.removedSchemas);
  push("新增表", report.addedTables);
  push("移除表", report.removedTables);
  push("新增列", report.addedColumns.map((item) => `${item.table}.${item.column}`));
  push("移除列", report.removedColumns.map((item) => `${item.table}.${item.column}`));
  push("类型/约束变化", report.changedColumns.map((item) => `${item.table}.${item.column}(${item.from}→${item.to})`));
  push("需新增页面", report.addedPages);
  push("需重新生长", report.regrownPages);
  push("已失效页面", report.stalePages);
  return lines.join("\n");
}

/** 页面级差异：返回"人工修剪过的字段"，用于判断再生长是否安全 */
export function overrideFields(page: PageSpec, grown: PageSpec): string[] {
  const fields: Array<keyof PageSpec> = [
    "title",
    "group",
    "pageSize",
    "columns",
    "filters",
    "form",
    "hidden",
    "readOnly",
  ];
  return fields.filter(
    (field) => JSON.stringify(page[field]) !== JSON.stringify(grown[field]),
  ) as string[];
}
