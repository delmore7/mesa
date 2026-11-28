/**
 * Small JSON Schema 2020-12 subset used by runtime forms.
 *
 * Covered: required, top-level property types, enum/const, numeric and string
 * bounds, date format, array bounds and primitive item types, and
 * additionalProperties: false. The server remains authoritative; the renderer
 * only needs fast, local UX feedback.
 */

import type { JsonSchema, ValidationIssue, WorkflowForm } from "./types.ts";

export interface ValidateOptions {
  /** Extra required fields, e.g. from field permissions or rules. */
  required?: Iterable<string>;
  /** Human labels shown in messages. */
  labels?: Record<string, string>;
}

export function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function isDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function matchesType(value: unknown, type: JsonSchema["type"]): boolean {
  const candidates = Array.isArray(type) ? type : [type];
  return candidates.some((candidate) => {
    switch (candidate) {
      case "object":
        return typeof value === "object" && value !== null && !Array.isArray(value);
      case "array":
        return Array.isArray(value);
      case "string":
        return typeof value === "string";
      case "number":
        return typeof value === "number" && Number.isFinite(value);
      case "integer":
        return typeof value === "number" && Number.isInteger(value);
      case "boolean":
        return typeof value === "boolean";
      case "null":
        return value === null;
      default:
        return true;
    }
  });
}

function typeLabel(type: JsonSchema["type"]): string {
  const value = Array.isArray(type) ? type[0] : type;
  switch (value) {
    case "integer":
    case "number":
      return "数字";
    case "string":
      return "文本";
    case "boolean":
      return "布尔值";
    case "array":
      return "列表";
    case "object":
      return "对象";
    default:
      return "有效值";
  }
}

function enumMatches(value: unknown, candidates: unknown[]): boolean {
  return candidates.some((candidate) => {
    if (candidate === value) return true;
    if (candidate !== null && value !== null && typeof candidate === "object") {
      try {
        return JSON.stringify(candidate) === JSON.stringify(value);
      } catch {
        return false;
      }
    }
    return false;
  });
}

function validateValue(
  value: unknown,
  schema: JsonSchema,
  path: string,
  label: string,
  issues: ValidationIssue[],
): void {
  if (schema.type && !matchesType(value, schema.type)) {
    issues.push({
      path,
      code: "type",
      message: `${label}应为${typeLabel(schema.type)}`,
    });
    return;
  }

  if (schema.enum && !enumMatches(value, schema.enum)) {
    issues.push({
      path,
      code: "enum",
      message: `${label}的取值不在允许范围内`,
    });
  }

  if (schema.const !== undefined && !enumMatches(value, [schema.const])) {
    issues.push({ path, code: "const", message: `${label}的值不符合要求` });
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      issues.push({
        path,
        code: "min_length",
        message: `${label}不能少于 ${schema.minLength} 个字符`,
      });
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      issues.push({
        path,
        code: "max_length",
        message: `${label}不能超过 ${schema.maxLength} 个字符`,
      });
    }
    if (schema.format === "date" && !isDateString(value)) {
      issues.push({ path, code: "format", message: `${label}不是有效的日期` });
    }
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({ path, code: "pattern", message: `${label}格式不正确` });
        }
      } catch {
        // Invalid patterns are a contract problem; do not block the user.
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({
        path,
        code: "minimum",
        message: `${label}不能小于 ${schema.minimum}`,
      });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({
        path,
        code: "maximum",
        message: `${label}不能大于 ${schema.maximum}`,
      });
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      issues.push({
        path,
        code: "exclusive_minimum",
        message: `${label}必须大于 ${schema.exclusiveMinimum}`,
      });
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      issues.push({
        path,
        code: "exclusive_maximum",
        message: `${label}必须小于 ${schema.exclusiveMaximum}`,
      });
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push({
        path,
        code: "min_items",
        message: `${label}至少需要 ${schema.minItems} 项`,
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({
        path,
        code: "max_items",
        message: `${label}最多允许 ${schema.maxItems} 项`,
      });
    }
    if (schema.uniqueItems) {
      const encoded = value.map((item) => {
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      });
      if (new Set(encoded).size !== encoded.length) {
        issues.push({ path, code: "unique_items", message: `${label}包含重复项` });
      }
    }
    if (schema.items) {
      value.forEach((item, index) => {
        validateValue(item, schema.items as JsonSchema, `${path}[${index}]`, label, issues);
      });
    }
  }
}

function labelsFor(form: WorkflowForm): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [key, property] of Object.entries(form.jsonSchema.properties ?? {})) {
    labels[key] = property["x-wf"]?.label ?? property.title ?? key;
  }
  return labels;
}

/** Validate the complete form values object. Hidden fields should be removed first. */
export function validateFormValues(
  data: Record<string, unknown>,
  form: WorkflowForm,
  options: ValidateOptions = {},
): ValidationIssue[] {
  const schema = form.jsonSchema;
  const issues: ValidationIssue[] = [];
  const labels = { ...labelsFor(form), ...options.labels };
  const required = new Set([...(schema.required ?? []), ...(options.required ?? [])]);
  const properties = schema.properties ?? {};

  for (const key of required) {
    if (!(key in properties)) continue;
    if (isEmptyValue(data[key])) {
      issues.push({
        path: key,
        code: "required",
        message: `请填写${labels[key] ?? key}`,
      });
    }
  }

  for (const [key, value] of Object.entries(data)) {
    if (isEmptyValue(value)) continue;
    const property = properties[key];
    if (!property) {
      if (schema.additionalProperties === false) {
        issues.push({
          path: key,
          code: "additional_property",
          message: `不允许提交未定义的字段：${key}`,
        });
      }
      continue;
    }
    validateValue(value, property, key, labels[key] ?? key, issues);
  }

  return issues;
}

/** Group issues by the first path segment for field-level rendering. */
export function issuesByField(issues: ValidationIssue[]): Record<string, ValidationIssue[]> {
  const map: Record<string, ValidationIssue[]> = {};
  for (const issue of issues) {
    const key = issue.path.split(/[.[]/)[0] || issue.path;
    (map[key] ??= []).push(issue);
  }
  return map;
}
