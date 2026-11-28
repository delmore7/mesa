/**
 * 生长器：目录（soil）→ 应用（tree）。
 *
 * 纯函数、确定性：同一份 schema（含列顺序）必然长出同一个 AppSpec 与同一个指纹。
 * 复用 resourceStore 里既有的低码启发式（autoList/Filters/Form），不重复实现。
 */
import {
  autoFilterColumns,
  autoFormColumns,
  autoListColumns,
  createDefaultConfig,
} from "../lowcode/resourceStore.ts";
import type { SchemaMeta, TableMeta } from "../postgrest/types.ts";
import { fingerprintPage, fingerprintSchemas } from "./fingerprint.ts";
import type { AppSpec, FilterSpec, MenuSpec, PageSpec } from "./types.ts";

export interface GrowOptions {
  /** 默认数据源 id（资源标识里省略前缀时使用） */
  dataSource?: string;
  /** 只生长这些 schema（默认全部） */
  schemas?: string[];
  /** 每页行数 */
  pageSize?: number;
  /** 强制整棵树只读（种子默认只读，符合"先看后改") */
  readOnly?: boolean;
  /** 需要跳过的对象（正则字符串） */
  exclude?: string[];
  /** 生长时间戳；不传则用当前时间（不参与指纹） */
  grownAt?: string;
  /** 元数据缺少 schema 时的兜底值 */
  defaultSchema?: string;
}

/** 依据列语义推导默认筛选操作符 */
function filterOperatorFor(table: TableMeta, field: string): FilterSpec["operator"] {
  const column = table.columns.find((item) => item.name === field);
  if (!column) return "contains";
  if ((column.enumValues?.length ?? 0) > 0) return "in";
  switch (column.kind) {
    case "boolean":
      return "eq";
    case "integer":
    case "number":
      return "gte";
    case "date":
    case "datetime":
      return "between";
    case "string":
    case "text":
      return "contains";
    default:
      return "contains";
  }
}

export function growPage(table: TableMeta, options: GrowOptions = {}): PageSpec {
  const dataSource = options.dataSource ?? "default";
  // 目录快照/外部导入的元数据可能缺少 schema，这里兜底，避免长出 undefined 分组
  const schemaName = table.schema ?? options.defaultSchema ?? "public";
  const normalized: TableMeta = table.schema ? table : { ...table, schema: schemaName };
  const config = createDefaultConfig(normalized, 0);
  const resource = `${schemaName}.${table.name}`;
  const readOnly = options.readOnly ?? true;

  const columns = autoListColumns(table);
  const filters = autoFilterColumns(table).map<FilterSpec>((field) => ({
    field,
    operator: filterOperatorFor(table, field),
  }));
  const form = autoFormColumns(table);

  const notes: string[] = [];
  if (table.kind === "view") notes.push("视图：只读列表，无详情/表单");
  if (table.primaryKey.length === 0 && table.kind === "table") notes.push("无主键：不支持按 id 定位详情");
  if (table.primaryKey.length > 1) notes.push(`联合主键（${table.primaryKey.join("+")}）：详情走多列等值查询`);
  if (table.columns.some((column) => (column.enumValues?.length ?? 0) > 0)) notes.push("含 enum 列：表单/筛选自动生成下拉");
  if (table.columns.some((column) => column.foreignKey)) notes.push("含外键：列表内可跳转到引用表");

  const hasDetail = table.kind !== "view" && table.primaryKey.length > 0;
  const base: Omit<PageSpec, "fingerprint"> = {
    version: 1,
    id: `page.${schemaName}.${table.name}`,
    kind: "resource",
    title: config.label,
    group: schemaName === "public" ? "系统管理" : schemaName,
    dataSource,
    schema: table.schema,
    resource,
    layout: hasDetail ? "crud" : "list",
    primaryKey: table.primaryKey,
    readOnly,
    pageSize: options.pageSize ?? config.pageSize,
    columns,
    filters,
    form: hasDetail ? form : [],
    hidden: [],
    notes,
  };

  return { ...base, fingerprint: fingerprintPage(base) };
}

export function growApp(schemas: SchemaMeta[], options: GrowOptions = {}): AppSpec {
  const dataSource = options.dataSource ?? "default";
  const wanted = options.schemas ? new Set(options.schemas) : undefined;
  const excludes = (options.exclude ?? []).map((pattern) => new RegExp(pattern));

  const selected = schemas.filter((schema) => !wanted || wanted.has(schema.name));
  const pages: PageSpec[] = [];

  for (const schema of selected) {
    for (const table of schema.tables) {
      if (excludes.some((pattern) => pattern.test(table.name))) continue;
      pages.push(growPage(table, options));
    }
  }

  pages.sort((a, b) => a.id.localeCompare(b.id));

  const menus: MenuSpec[] = [];
  for (const page of pages) {
    const menu = menus.find((item) => item.group === page.group);
    if (menu) menu.pages.push(page.id);
    else menus.push({ group: page.group, pages: [page.id] });
  }
  menus.sort((a, b) => a.group.localeCompare(b.group, "zh-Hans-CN"));

  const notes: string[] = [];
  const views = pages.filter((page) => page.layout === "list").length;
  const noPk = pages.filter((page) => page.primaryKey.length === 0).length;
  const composite = pages.filter((page) => page.primaryKey.length > 1).length;
  if (views > 0) notes.push(`${views} 个对象是只读列表（视图或无主键）`);
  if (noPk > 0) notes.push(`${noPk} 个对象无主键`);
  if (composite > 0) notes.push(`${composite} 个对象是联合主键`);

  return {
    version: 1,
    source: {
      dataSource,
      schemas: selected.map((schema) => schema.name).sort(),
      fingerprint: fingerprintSchemas(selected, dataSource),
      grownAt: options.grownAt ?? new Date().toISOString(),
    },
    menus,
    pages,
    notes,
  };
}
