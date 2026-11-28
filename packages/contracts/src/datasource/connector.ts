/**
 * Pro connector manifest v1 (`.modu/connectors/<id>.json`).
 * Base validates the shape and keeps the convention; MESA Pro ships/executes connectors.
 */
export interface DatasourceConnectorManifest {
  version: 1;
  id: string;
  kind: string;
  title: string;
  /** license plugin id, e.g. datasource.opcua */
  plugin: string;
  description?: string;
  config?: Record<string, unknown>;
}

const ID = /^[a-z][a-z0-9_.-]*$/;
const KIND = /^[a-z][a-z0-9_-]*$/;

export function validateConnectorManifest(input: unknown): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["connector 必须是对象"];
  const item = input as Partial<DatasourceConnectorManifest>;
  if (item.version !== 1) errors.push("version 必须是 1");
  if (typeof item.id !== "string" || !ID.test(item.id)) errors.push("id 非法");
  if (typeof item.kind !== "string" || !KIND.test(item.kind)) errors.push("kind 非法");
  if (typeof item.title !== "string" || item.title.trim() === "") errors.push("title 必填");
  if (typeof item.plugin !== "string" || !item.plugin.startsWith("datasource.")) errors.push("plugin 必须是 datasource.<kind>");
  if (item.plugin !== undefined && item.kind !== undefined && item.plugin !== `datasource.${item.kind}`) errors.push("plugin 必须与 kind 匹配");
  if (item.config !== undefined && (!item.config || typeof item.config !== "object" || Array.isArray(item.config))) errors.push("config 必须是对象");
  return errors;
}

export function parseConnectorFile(raw: unknown): { connector?: DatasourceConnectorManifest; errors: string[] } {
  const errors = validateConnectorManifest(raw);
  return errors.length === 0 ? { connector: raw as DatasourceConnectorManifest, errors } : { errors };
}
