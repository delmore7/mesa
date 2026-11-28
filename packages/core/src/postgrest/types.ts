/**
 * PostgREST 元数据模型。
 *
 * 全部来自 `GET /`（OpenAPI/Swagger 2.0）的 introspection 结果，
 * 不做任何 DDL/DML，纯只读。
 */

/** UI 渲染用的字段语义类型 */
export type ColumnKind =
  | "string"
  | "text"
  | "integer"
  | "number"
  | "boolean"
  | "date"
  | "time"
  | "datetime"
  | "json"
  | "array"
  | "uuid"
  | "binary"
  | "unknown";

export interface ColumnRef {
  /** 目标 schema 未知时（PostgREST 不返回）为 undefined，即当前 schema */
  schema?: string;
  table: string;
  column: string;
}

export interface ColumnMeta {
  name: string;
  /** OpenAPI `format`，等价于 PG 类型名，如 `character varying` / `timestamptz` / `jsonb` */
  pgType: string;
  /** OpenAPI `type`: string | integer | number | boolean | array */
  jsonType: string;
  kind: ColumnKind;
  /** 服务端 `required` 数组中的字段（NOT NULL 且无默认值时才是真必填） */
  required: boolean;
  hasDefault: boolean;
  defaultValue?: string;
  primaryKey: boolean;
  foreignKey?: ColumnRef;
  maxLength?: number;
  /** 表/列注释（PG COMMENT） */
  description?: string;
  /** 项目模型声明的字段标签（人工 overlay / 模型 DSL） */
  label?: string;
  /** 项目模型声明的字段 UI 提示（widget/placeholder/format/width） */
  ui?: Record<string, unknown>;
  /** 读时计算列（模型 computed；库中无此物理列） */
  computed?: boolean;
  /** 是否数组类型（PG `text[]`、`_int4` 等） */
  isArray: boolean;
  /**
   * PG enum 的候选值。
   * PostgREST 的 OpenAPI 会为 enum 列输出 `enum: [...]`，可直接生成下拉框。
   */
  enumValues?: string[];
  /** 采样得到的候选值（低码下拉框用，可选） */
  samples?: string[];
}

export interface TableMeta {
  /** 归属数据源 id；缺省视为默认数据源（向后兼容） */
  dataSource?: string;
  /** 直接指定资源 id（REST 这类没有 schema.table 形态的资源用） */
  resourceId?: string;
  schema: string;
  name: string;
  kind: "table" | "view";
  /**
   * 服务端是否暴露写方法（POST/PATCH/DELETE）。
   * PostgREST 只给可写表暴露写方法，视图通常只有 GET。
   */
  writable: boolean;
  primaryKey: string[];
  columns: ColumnMeta[];
  /** PG COMMENT */
  description?: string;
  /** 行数（精确计数，按需拉取，可能为 undefined） */
  rowCount?: number;
}

export interface SchemaMeta {
  name: string;
  tables: TableMeta[];
  loadedAt: number;
}

export interface CatalogSnapshot {
  schemas: SchemaMeta[];
}

export function isTableMeta(value: unknown): value is TableMeta {
  return (
    typeof value === "object" &&
    value !== null &&
    "columns" in value &&
    "primaryKey" in value
  );
}
