#!/usr/bin/env node
/**
 * 从 contracts/openapi.yaml 生成 packages/sdk —— 与契约版本绑定的 TypeScript
 * 客户端（boundary.md 承诺的 generated client）。重新生成：npm run gen:sdk。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const specPath = join(root, "contracts/openapi.yaml");
const outDir = join(root, "packages/sdk/src");

const spec = YAML.parse(await readFile(specPath, "utf8"));
const version = spec.info?.version ?? "0.0.0";

function refName(ref) {
  const parts = String(ref).split("/");
  return parts[parts.length - 1];
}

/** JSON Schema → TS 类型（覆盖契约用到的子集：object/array/enum/ref/oneOf/allOf）。 */
function schemaToType(schema, indent = 0) {
  if (!schema || typeof schema !== "object") return "unknown";
  if (schema.$ref) return schemaTypeNames.get(refName(schema.$ref)) ?? "unknown";
  if (Array.isArray(schema.oneOf ?? schema.anyOf)) {
    const list = schema.oneOf ?? schema.anyOf;
    return list.map((item) => `(${schemaToType(item, indent)})`).join(" | ");
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.map((item) => schemaToType(item, indent)).join(" & ");
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  switch (schema.type) {
    case "string":
      return schema.format === "date-time" ? "string" : "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array": {
      const item = schemaToType(schema.items, indent);
      return Array.isArray(schema.items) ? "unknown[]" : `${item}[]`;
    }
    case "object": {
      const pad = "  ".repeat(indent + 1);
      const close = "  ".repeat(indent);
      const required = new Set(schema.required ?? []);
      const entries = Object.entries(schema.properties ?? {}).map(([key, child]) => {
        const optional = required.has(key) ? "" : "?";
        const childType = schemaToType(child, indent + 1);
        const nullable = child && (child.type === "null" || (Array.isArray(child.type) && child.type.includes("null"))) ? " | null" : "";
        return `${pad}${JSON.stringify(key)}${optional}: ${childType}${nullable};`;
      });
      if (schema.additionalProperties === true || schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const valueType = schema.additionalProperties === true
          ? "unknown"
          : schemaToType(schema.additionalProperties, indent + 1);
        entries.push(`${pad}[key: string]: ${valueType};`);
      }
      if (entries.length === 0) return "Record<string, unknown>";
      return `{\n${entries.join("\n")}\n${close}}`;
    }
    case "null":
      return "null";
    default:
      return "unknown";
  }
}

const schemas = spec.components?.schemas ?? {};
const schemaTypeNames = new Map(Object.keys(schemas).map((name) => [name, toTypeName(name)]));
function toTypeName(name) {
  return name.replace(/[^A-Za-z0-9]/g, "");
}

const typeBlocks = Object.entries(schemas)
  .map(([name, schema]) => {
    if (schema.allOf && schema.allOf.every((part) => part.$ref || part.type === "object")) {
      // allOf 组合直接交叉
      return `export type ${toTypeName(name)} = ${schema.allOf
        .map((part) => schemaToType(part))
        .join(" & ")};`;
    }
    const isEnumOnly = Array.isArray(schema.enum) && !schema.properties;
    const keyword = isEnumOnly || schema.type !== "object" ? "export type" : "export interface";
    if (keyword === "export type") {
      return `export type ${toTypeName(name)} = ${schemaToType(schema)};`;
    }
    const body = schemaToType(schema, 0);
    return `export interface ${toTypeName(name)} ${body}`;
  })
  .join("\n\n");

const parameterName = (param) =>
  param.name.replace(/[^A-Za-z0-9]/g, "");

function camelCase(text) {
  const parts = String(text).split(/[^A-Za-z0-9]+/).filter(Boolean);
  return parts
    .map((part, index) => {
      if (index === 0) return part.charAt(0).toLowerCase() + part.slice(1);
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("");
}

const operations = [];
for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
  for (const [method, op] of Object.entries(pathItem)) {
    if (!op?.operationId) continue;
    const paramsIn = [...(pathItem.parameters ?? []), ...(op.parameters ?? [])];
    const pathParams = paramsIn.filter((p) => p.in === "path");
    const queryParams = paramsIn.filter((p) => p.in === "query");
    const hasBody = Boolean(op.requestBody);
    const opId = camelCase(op.operationId);
    const args = [];
    for (const param of pathParams) args.push(`${parameterName(param)}: string`);
    if (hasBody) args.push("body: unknown");
    if (queryParams.length > 0) args.push(`query: { ${queryParams.map((p) => `${parameterName(p)}?: string | number`).join("; ")} }`);
    args.push("options: RequestOptions = {}");
    const urlExpression = (() => {
      let url = path;
      for (const param of pathParams) {
        url = url.replace(`{${param.name}}`, `\${encodeURIComponent(${parameterName(param)})}`);
      }
      return url.startsWith("/") ? url : `/${url}`;
    })();
    const querySuffix = queryParams.length > 0
      ? ` + toQuery(query)`
      : "";
    operations.push({ opId, method: method.toUpperCase(), urlExpression, querySuffix, args, operationId: op.operationId, summary: op.summary ?? "" });
  }
}

const clientMethods = operations
  .map(
    (op) => `  /** ${op.summary || op.operationId} */
  ${op.opId}(${op.args.join(", ")}): Promise<unknown> {
    return this.request("${op.method}", \`${op.urlExpression}${op.querySuffix}\`${
      op.args.some((a) => a.startsWith("body:")) ? ", body" : ""
    }, options);
  }`,
  )
  .join("\n\n");

const output = `/* eslint-disable */
/**
 * GENERATED FILE — do not edit.
 * Generated from contracts/openapi.yaml@${version} by scripts/gen-sdk.mjs.
 * Regenerate with: npm run gen:sdk
 */

export const CONTRACT_VERSION = "${version}";

export interface RequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
  ifMatch?: string;
}

export class ApiError extends Error {
  status: number;
  code: string;
  issues?: unknown;

  constructor(status: number, code: string, message: string, issues?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

export interface WorkflowSdkOptions {
  baseUrl?: string;
  token?: string;
  fetch?: typeof fetch;
}

function toQuery(query?: Record<string, string | number>): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? \`?\${text}\` : "";
}

export class WorkflowClient {
  private readonly baseUrl: string;
  private token: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WorkflowSdkOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.token) headers.authorization = \`Bearer \${this.token}\`;
    if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
    if (options.ifMatch) headers["if-match"] = options.ifMatch;
    let payload: string | undefined;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await this.fetchImpl(\`\${this.baseUrl}\${path}\`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      signal: options.signal,
    });
    const text = await response.text();
    const parsed = text.length > 0 ? JSON.parse(text) : null;
    if (!response.ok) {
      const problem = (parsed ?? {}) as { code?: string; message?: string; detail?: string; errors?: unknown };
      throw new ApiError(
        response.status,
        problem.code ?? \`HTTP_\${response.status}\`,
        problem.message ?? problem.detail ?? \`HTTP \${response.status}\`,
        problem.errors,
      );
    }
    return parsed;
  }

${clientMethods}
}

${typeBlocks}
`;

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "index.ts"), `${output}\n`);
console.log(`sdk generated: packages/sdk/src/index.ts (${operations.length} operations, contract ${version})`);
