/**
 * 结构指纹：不依赖 crypto，浏览器与 Node 结果一致（FNV-1a 32bit）。
 * 用途：判断"种子是否需要再长一轮"、以及页面级漂移检测。
 */
import type { SchemaMeta } from "../postgrest/types.ts";
import type { PageSpec } from "./types.ts";

export function hashText(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 只取"影响生成结果"的结构信息，顺序稳定 */
export function fingerprintSchemas(schemas: SchemaMeta[], dataSource: string): string {
  const shape = {
    dataSource,
    schemas: [...schemas]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((schema) => ({
        name: schema.name,
        tables: [...schema.tables]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((table) => ({
            name: table.name,
            kind: table.kind,
            writable: table.writable,
            primaryKey: table.primaryKey,
            columns: table.columns.map((column) => ({
              name: column.name,
              type: column.pgType,
              kind: column.kind,
              pk: column.primaryKey,
              fk: column.foreignKey ? `${column.foreignKey.table}.${column.foreignKey.column}` : null,
              enum: column.enumValues ?? null,
              required: column.required && !column.hasDefault,
            })),
          })),
      })),
  };
  return hashText(JSON.stringify(shape));
}

export function fingerprintPage(page: Omit<PageSpec, "fingerprint">): string {
  return hashText(
    JSON.stringify({
      id: page.id,
      layout: page.layout,
      readOnly: page.readOnly,
      pageSize: page.pageSize,
      columns: page.columns,
      filters: page.filters,
      form: page.form,
      hidden: page.hidden,
      primaryKey: page.primaryKey,
    }),
  );
}
