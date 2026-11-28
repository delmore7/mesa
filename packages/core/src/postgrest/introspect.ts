/**
 * OpenAPI(Swagger 2.0) introspection -> 平台内的表/列元数据。
 *
 * PostgREST 的 `GET /` 会按 `Accept-Profile` 返回该 schema 的 OpenAPI 描述，
 * 其中已经包含：表/视图清单、列类型、NOT NULL(required)、默认值、DEFAULT、
 * 表/列 COMMENT(description)、主键(<pk/>)、外键(<fk table=.. column=../>)，
 * 以及每个资源暴露了哪些 HTTP 方法（视图通常只有 GET）。
 *
 * 这一步是纯只读的，不产生任何 DDL/DML。
 */
import type { PostgrestClient } from "./http.ts";
import type { ColumnKind, ColumnMeta, ColumnRef, SchemaMeta, TableMeta } from "./types.ts";

interface OpenApiProperty {
  type?: string;
  format?: string;
  maxLength?: number;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  items?: { type?: string; format?: string };
}

interface OpenApiDefinition {
  description?: string;
  required?: string[];
  properties?: Record<string, OpenApiProperty>;
  type?: string;
}

export interface OpenApiSpec {
  swagger?: string;
  openapi?: string;
  info?: { title?: string; version?: string; description?: string };
  paths?: Record<string, Record<string, unknown>>;
  definitions?: Record<string, OpenApiDefinition>;
}

const WRITE_METHODS = ["post", "patch", "put", "delete"];

const FK_PATTERN = /Foreign Key to `([^`]+)`\.<fk table='([^']+)' column='([^']+)'\/>/;

const KIND_BY_FORMAT: Record<string, ColumnKind> = {
  boolean: "boolean",
  bool: "boolean",
  smallint: "integer",
  integer: "integer",
  bigint: "integer",
  int2: "integer",
  int4: "integer",
  int8: "integer",
  serial: "integer",
  bigserial: "integer",
  numeric: "number",
  decimal: "number",
  real: "number",
  "double precision": "number",
  float4: "number",
  float8: "number",
  money: "number",
  date: "date",
  "time without time zone": "time",
  "time with time zone": "time",
  timetz: "time",
  time: "time",
  "timestamp without time zone": "datetime",
  "timestamp with time zone": "datetime",
  timestamp: "datetime",
  timestamptz: "datetime",
  json: "json",
  jsonb: "json",
  uuid: "uuid",
  bytea: "binary",
  text: "text",
  citext: "text",
  ARRAY: "array",
};

export function inferKind(property: OpenApiProperty): ColumnKind {
  if (property.type === "array") return "array";
  if (property.type === "boolean") return "boolean";
  if (property.type === "integer") return "integer";
  if (property.type === "number") return "number";
  const format = (property.format ?? "").toLowerCase();
  if (format.startsWith("_")) return "array";
  if (format.endsWith("[]")) return "array";
  const mapped = KIND_BY_FORMAT[format];
  if (mapped) return mapped;
  if (property.type === "string") {
    if (property.maxLength === undefined || property.maxLength > 500) return "text";
    return "string";
  }
  return "unknown";
}

export function parseForeignKey(description: string | undefined): ColumnRef | undefined {
  if (!description) return undefined;
  const match = FK_PATTERN.exec(description);
  if (!match) return undefined;
  return { table: match[2]!, column: match[3]! };
}

export function toColumnMeta(name: string, property: OpenApiProperty, required: boolean): ColumnMeta {
  const description = property.description;
  const foreignKey = parseForeignKey(description);
  const cleanedDescription = description
    ? description
        .replace(/Note:\s*/g, "")
        .replace(/This is a Primary Key\.<pk\/>/g, "")
        .replace(FK_PATTERN, "")
        .trim()
    : undefined;

  return {
    name,
    pgType: property.format ?? property.type ?? "unknown",
    jsonType: property.type ?? "unknown",
    kind: inferKind(property),
    required,
    hasDefault: property.default !== undefined,
    defaultValue:
      property.default === undefined ? undefined : JSON.stringify(property.default),
    primaryKey: Boolean(description?.includes("Primary Key")),
    foreignKey,
    maxLength: property.maxLength,
    description: cleanedDescription && cleanedDescription.length > 0 ? cleanedDescription : undefined,
    isArray:
      property.type === "array" ||
      (property.format ?? "").startsWith("_") ||
      (property.format ?? "").endsWith("[]"),
    enumValues: Array.isArray(property.enum)
      ? property.enum.map((item) => String(item))
      : undefined,
  };
}

function isView(pathItem: Record<string, unknown> | undefined): boolean {
  if (!pathItem) return true;
  return !WRITE_METHODS.some((method) => method in pathItem);
}

export function specToSchemaMeta(schema: string, spec: OpenApiSpec): SchemaMeta {
  const definitions = spec.definitions ?? {};
  const paths = spec.paths ?? {};
  const tables: TableMeta[] = [];

  for (const [name, definition] of Object.entries(definitions)) {
    const properties = definition.properties ?? {};
    const requiredList = new Set(definition.required ?? []);
    const columns = Object.entries(properties)
      .map(([columnName, property]) => toColumnMeta(columnName, property, requiredList.has(columnName)))
      // PostgREST 的 definitions 顺序是按列创建顺序来的，保持原样即可
      .sort((a, b) => {
        if (a.primaryKey !== b.primaryKey) return a.primaryKey ? -1 : 1;
        return 0;
      });

    const writable = !isView(paths[`/${name}`]);
    tables.push({
      schema,
      name,
      kind: writable ? "table" : "view",
      writable,
      primaryKey: columns.filter((column) => column.primaryKey).map((column) => column.name),
      columns,
      description: definition.description?.trim() || undefined,
    });
  }

  tables.sort((a, b) => a.name.localeCompare(b.name));
  return { name: schema, tables, loadedAt: Date.now() };
}

/** 拉取某个 schema 的 OpenAPI 描述 */
export async function fetchOpenApiSpec(
  client: PostgrestClient,
  schema: string,
): Promise<OpenApiSpec> {
  const result = await client.get<OpenApiSpec>("", {
    schema,
    accept: "application/openapi+json",
  });
  if (!result.data || typeof result.data !== "object") {
    throw new Error(`schema「${schema}」未返回 OpenAPI 描述，可能未被 PostgREST 暴露`);
  }
  return result.data;
}

export async function introspectSchema(
  client: PostgrestClient,
  schema: string,
): Promise<SchemaMeta> {
  const spec = await fetchOpenApiSpec(client, schema);
  const meta = specToSchemaMeta(schema, spec);
  if (meta.tables.length === 0) {
    throw new Error(
      `schema「${schema}」没有任何可访问的表/视图（可能未加入 db-schemas 或缺少权限）`,
    );
  }
  return meta;
}

/** 精确行数：limit=0 + Prefer: count=exact，不传输任何行 */
export async function countRows(
  client: PostgrestClient,
  resourcePath: string,
  schema: string,
): Promise<number | null> {
  const result = await client.get<unknown[]>(resourcePath, {
    schema,
    query: [{ key: "select", value: "*" }, { key: "limit", value: "0" }],
    prefer: ["count=exact"],
  });
  return result.total;
}

/** 行数估算：count=planned，读取 pg_class.reltuples，大表也不会慢 */
export async function estimateRows(
  client: PostgrestClient,
  resourcePath: string,
  schema: string,
): Promise<number | null> {
  const result = await client.get<unknown[]>(resourcePath, {
    schema,
    query: [{ key: "select", value: "*" }, { key: "limit", value: "0" }],
    prefer: ["count=planned"],
  });
  return result.total;
}

const MAX_SAMPLE_ROWS = 1000;
const SAMPLE_DISTINCT_LIMIT = 50;

/**
 * 采样一列的去重值，用于低码表单自动生成下拉选项。
 * 只读取前 1000 行，去重后 <=50 个不同值才认为可以当枚举用。
 */
export async function sampleColumnValues(
  client: PostgrestClient,
  input: { resourcePath: string; schema: string; column: string; limit?: number },
): Promise<string[]> {
  const result = await client.get<Array<Record<string, unknown>>>(input.resourcePath, {
    schema: input.schema,
    query: [
      { key: "select", value: input.column },
      { key: `${input.column}`, value: "not.is.null" },
      { key: "limit", value: String(input.limit ?? MAX_SAMPLE_ROWS) },
    ],
  });

  const unique = new Set<string>();
  for (const row of result.data ?? []) {
    const value = row[input.column];
    if (value === null || value === undefined) continue;
    unique.add(typeof value === "object" ? JSON.stringify(value) : String(value));
    if (unique.size > SAMPLE_DISTINCT_LIMIT) break;
  }
  if (unique.size === 0 || unique.size > SAMPLE_DISTINCT_LIMIT) return [];
  return [...unique].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
}
